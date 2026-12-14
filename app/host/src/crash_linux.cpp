// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: last-chance crash reporter on Linux (D529). Same contract as crash.cpp (see crash.h): one TEXT
// report per process in <logs>/<prefix><UTC time>-p<pid>.txt, one line on stderr, at most kMaxReports files kept and
// reports older than kKeepDays deleted at install. NO core dump content, no register values, no memory contents:
// the report names the signal, the faulting address only when it is the null page or code in a loaded module
// (module base name + offset), and the stack of the crashing thread as module+offset, then the exported symbol name
// where the dynamic loader knows one.
//
// How: sigaction for SIGSEGV, SIGBUS, SIGFPE, SIGILL and SIGABRT on an alternate signal stack (so a stack overflow is
// reported too). The handler writes with open/write from fixed buffers. backtrace() is primed at install so the crash
// path does not load libgcc; dladdr() reads the loader's module list (not on the POSIX async-signal-safe list, but it
// takes no lock that the crashing code can hold in practice; the module+offset lines are written frame by frame, so
// what is on disk survives if it fails). Afterwards the default action is restored and the signal raised again, so
// the exit status (and a core dump, if the user's system makes one) are as without the reporter.
#include "crash.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <dirent.h>
#include <dlfcn.h>
#include <execinfo.h>
#include <fcntl.h>
#include <stdexcept>
#include <string>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace crash {
namespace {

constexpr int kMaxFrames = 64;
constexpr size_t kAltStack = 256 * 1024;

char g_dir[4096]; // logs folder with a trailing slash
size_t g_dir_len = 0;
char g_version[64];
char g_log_name[260];
char g_prefix[32];
char g_program[32];
char g_log_label[32];
pid_t g_pid = 0, g_main_tid = 0;
bool g_writing = false;
std::atomic<int> g_claimed{0};
const int kSignals[] = {SIGSEGV, SIGBUS, SIGFPE, SIGILL, SIGABRT};

struct Out {
	int fd = -1;
	char line[1024];
	size_t n = 0;
};

void flush(Out &o)
{
	if (o.fd >= 0 && o.n) {
		ssize_t w = write(o.fd, o.line, o.n);
		(void)w;
	}
	o.n = 0;
}

void put(Out &o, const char *s)
{
	for (; s && *s; s++) {
		if (o.n + 2 >= sizeof(o.line))
			flush(o);
		o.line[o.n++] = *s;
	}
}

void put_dec(Out &o, uint64_t v, int digits = 1)
{
	char b[24];
	int i = 0;
	do {
		b[i++] = (char)('0' + v % 10);
		v /= 10;
	} while (v && i < 20);
	while (i < digits && i < 20)
		b[i++] = '0';
	char s[24];
	int k = 0;
	while (i)
		s[k++] = b[--i];
	s[k] = 0;
	put(o, s);
}

void put_hex(Out &o, uint64_t v)
{
	char s[24] = "0x";
	char b[17];
	int i = 0;
	do {
		b[i++] = "0123456789abcdef"[v & 15];
		v >>= 4;
	} while (v);
	int k = 2;
	while (i)
		s[k++] = b[--i];
	s[k] = 0;
	put(o, s);
}

void endl(Out &o)
{
	put(o, "\n");
	flush(o);
}

const char *base_name(const char *p)
{
	const char *b = p;
	for (; p && *p; p++)
		if (*p == '/')
			b = p + 1;
	return b;
}

// UTC time from CLOCK_REALTIME without the C library's time zone code (civil-from-days).
void put_time(Out &o, bool for_file)
{
	timespec ts = {};
	clock_gettime(CLOCK_REALTIME, &ts);
	int64_t secs = ts.tv_sec, days = secs / 86400, rem = secs % 86400;
	days += 719468;
	const int64_t era = days / 146097, doe = days - era * 146097;
	const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
	const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100), mp = (5 * doy + 2) / 153;
	const int64_t d = doy - (153 * mp + 2) / 5 + 1, m = mp < 10 ? mp + 3 : mp - 9, y = yoe + era * 400 + (m <= 2);
	put_dec(o, (uint64_t)y, 4);
	put(o, "-");
	put_dec(o, (uint64_t)m, 2);
	put(o, "-");
	put_dec(o, (uint64_t)d, 2);
	put(o, "T");
	put_dec(o, (uint64_t)(rem / 3600), 2);
	put(o, for_file ? "-" : ":");
	put_dec(o, (uint64_t)(rem / 60 % 60), 2);
	put(o, for_file ? "-" : ":");
	put_dec(o, (uint64_t)(rem % 60), 2);
	put(o, for_file ? "-" : ".");
	put_dec(o, (uint64_t)(ts.tv_nsec / 1000000), 3);
	put(o, "Z");
}

const char *sig_name(int s)
{
	switch (s) {
	case SIGSEGV: return "SIGSEGV (invalid memory access)";
	case SIGBUS: return "SIGBUS (bad memory access)";
	case SIGFPE: return "SIGFPE (arithmetic error)";
	case SIGILL: return "SIGILL (illegal instruction)";
	case SIGABRT: return "SIGABRT (abort)";
	}
	return "signal";
}

// Code addresses as module+offset; the null page as is; anything else withheld (it could point at secrets).
void describe(Out &o, uintptr_t a, bool symbol)
{
	if (a < 0x10000) {
		put_hex(o, a);
		put(o, " (null page)");
		return;
	}
	Dl_info di = {};
	if (dladdr((void *)a, &di) && di.dli_fname && di.dli_fbase) {
		put(o, base_name(di.dli_fname));
		put(o, "+");
		put_hex(o, a - (uintptr_t)di.dli_fbase);
		if (symbol && di.dli_sname && di.dli_saddr) {
			put(o, " ");
			put(o, di.dli_sname);
			put(o, "+");
			put_hex(o, a - (uintptr_t)di.dli_saddr);
		}
		return;
	}
	put(o, "<withheld> (not code in a loaded module)");
}

void on_signal(int sig, siginfo_t *si, void *)
{
	if (g_claimed.fetch_add(1) == 0) {
		const pid_t tid = (pid_t)syscall(SYS_gettid);
		Out name;
		put(name, g_prefix);
		put_time(name, true);
		put(name, "-p");
		put_dec(name, (uint64_t)g_pid);
		put(name, ".txt");
		name.line[name.n] = 0;
		Out o;
		if (g_writing && g_dir_len + name.n + 1 < sizeof(g_dir)) {
			char path[sizeof(g_dir)];
			memcpy(path, g_dir, g_dir_len);
			memcpy(path + g_dir_len, name.line, name.n + 1);
			o.fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
		}
		Out e;
		e.fd = 2;
		put(e, g_program);
		put(e, ": CRASH (");
		put(e, sig_name(sig));
		put(e, ") on thread ");
		put_dec(e, (uint64_t)tid);
		if (o.fd >= 0) {
			put(e, "; report: logs/");
			put(e, name.line);
		} else if (!g_writing) {
			put(e, "; report not written: ");
			put_dec(e, kMaxReports);
			put(e, " old reports are in logs/");
		} else {
			put(e, "; report file could not be created");
		}
		endl(e);
		if (o.fd >= 0) {
			put(o, g_program);
			put(o, " crash report (text only: no memory dump, no register values, no memory contents)");
			endl(o);
			put(o, "version: ");
			put(o, g_version);
			endl(o);
			put(o, "time: ");
			put_time(o, false);
			endl(o);
			put(o, "pid: ");
			put_dec(o, (uint64_t)g_pid);
			endl(o);
			put(o, "thread: ");
			put_dec(o, (uint64_t)tid);
			put(o, tid == g_main_tid ? " (main thread)" : " (not the main thread)");
			endl(o);
			put(o, "kind: ");
			put(o, sig_name(sig));
			endl(o);
			put(o, g_log_label);
			put(o, ": ");
			put(o, g_log_name[0] ? g_log_name : "-");
			endl(o);
			if (sig != SIGABRT && si) {
				put(o, "address: ");
				describe(o, (uintptr_t)si->si_addr, false);
				endl(o);
			}
			put(o, "stack (module+offset, exported symbol when known):");
			endl(o);
			void *pcs[kMaxFrames];
			const int n = backtrace(pcs, kMaxFrames);
			for (int i = 0; i < n; i++) {
				put(o, "  #");
				put_dec(o, (uint64_t)i, 2);
				put(o, " ");
				describe(o, (uintptr_t)pcs[i], true);
				endl(o);
			}
			close(o.fd);
		}
	} else {
		// A second crashing thread: give the first report time to finish, then end as without the reporter.
		struct timespec ts = {5, 0};
		nanosleep(&ts, nullptr);
	}
	signal(sig, SIG_DFL);
	raise(sig);
}

void copy_cut(char *dst, size_t cap, const std::string &s)
{
	size_t n = std::min(s.size(), cap - 1);
	memcpy(dst, s.data(), n);
	dst[n] = 0;
}

__attribute__((noinline)) void test_av()
{
	volatile int *p = nullptr;
	*p = 1;
}

__attribute__((noinline)) int test_recurse(volatile int d)
{
	volatile char pad[4096];
	pad[0] = (char)d;
	if (d < 0x7fffffff)
		return test_recurse(d + 1) + pad[0];
	return pad[0];
}

} // namespace

Status install(const Config &c)
{
	Status st;
	g_pid = getpid();
	g_main_tid = (pid_t)syscall(SYS_gettid);
	copy_cut(g_version, sizeof(g_version), c.version);
	copy_cut(g_log_name, sizeof(g_log_name), c.log_file);
	copy_cut(g_prefix, sizeof(g_prefix), c.file_prefix.empty() ? std::string("crash-") : c.file_prefix);
	copy_cut(g_program, sizeof(g_program), c.program.empty() ? std::string("ujwalam-host") : c.program);
	copy_cut(g_log_label, sizeof(g_log_label), c.log_label.empty() ? std::string("log") : c.log_label);

	std::string dir = c.logs_dir;
	if (!dir.empty() && dir.back() != '/')
		dir += '/';
	if (!dir.empty() && dir.size() + 100 < sizeof(g_dir)) {
		memcpy(g_dir, dir.c_str(), dir.size() + 1);
		g_dir_len = dir.size();
		// Cleanup, as on Windows: reports older than kKeepDays go, then the oldest until one new report fits.
		struct Found {
			std::string name;
			time_t written;
		};
		std::vector<Found> found;
		const std::string prefix = g_prefix;
		if (DIR *d = opendir(dir.c_str())) {
			for (dirent *e = readdir(d); e; e = readdir(d)) {
				const std::string n = e->d_name;
				if (n.size() < prefix.size() + 4 || n.compare(0, prefix.size(), prefix) != 0 ||
				    n.compare(n.size() - 4, 4, ".txt") != 0)
					continue;
				struct stat sb;
				if (stat((dir + n).c_str(), &sb) == 0 && S_ISREG(sb.st_mode))
					found.push_back({n, sb.st_mtime});
			}
			closedir(d);
		}
		std::sort(found.begin(), found.end(), [](const Found &a, const Found &b) { return a.name < b.name; });
		const time_t now = time(nullptr);
		size_t left = found.size();
		for (const Found &f : found) {
			const bool old = now > f.written && now - f.written > (time_t)kKeepDays * 24 * 3600;
			if (!old && int(left) < kMaxReports)
				break;
			if (unlink((dir + f.name).c_str()) == 0) {
				left--;
				st.removed++;
			} else if (!old) {
				break;
			}
		}
		st.existing = int(left);
		g_writing = st.existing < kMaxReports;
	}

	void *prime[2];
	backtrace(prime, 2); // loads the unwinder now, not on the crash path

	static std::vector<char> alt(kAltStack);
	stack_t ss = {};
	ss.ss_sp = alt.data();
	ss.ss_size = alt.size();
	sigaltstack(&ss, nullptr); // the main thread's; other threads report a stack overflow only as the kernel's kill

	struct sigaction sa = {};
	sa.sa_sigaction = on_signal;
	sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
	sigemptyset(&sa.sa_mask);
	for (int s : kSignals)
		sigaction(s, &sa, nullptr);
	st.on = true;
	st.writing = g_writing;
	st.symbols = true; // dladdr: exported names only (no debug-info symbols on Linux)
	return st;
}

bool reassert()
{
	struct sigaction cur = {};
	if (sigaction(SIGSEGV, nullptr, &cur) != 0)
		return false;
	if (cur.sa_sigaction == on_signal)
		return true;
	struct sigaction sa = {};
	sa.sa_sigaction = on_signal;
	sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
	sigemptyset(&sa.sa_mask);
	for (int s : kSignals)
		sigaction(s, &sa, nullptr);
	return false;
}

bool test_trigger(const std::string &kind)
{
	if (kind == "av") {
		std::thread t(test_av);
		t.join();
	} else if (kind == "abort") {
		abort();
	} else if (kind == "cxx") {
		throw std::runtime_error("test-crash cxx");
	} else if (kind == "stack-overflow") {
		test_recurse(0);
	} else {
		return false; // purecall and invalid-parameter are MSVC runtime cases
	}
	return true;
}

} // namespace crash
