// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: health numbers. See stats.h.
#include "stats.h"
#include "log.h"

#include <obs.h>
#include <util/platform.h>

#ifdef _WIN32
#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#else
// Linux (D529): NVML from libnvidia-ml.so.1 (the NVIDIA driver package), process numbers from /proc.
#include "compat_win32.h"
#include <dirent.h>
#include <dlfcn.h>
#include <fstream>
#include <sstream>
#include <unistd.h>
typedef void *HMODULE;
#define GetProcAddress dlsym
#define FreeLibrary dlclose
#endif

#include <algorithm>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace stats {

namespace {

// NVML subset (nvml.h is not vendored; these signatures are the stable public NVML C API).
typedef int nvmlReturn_t;
typedef struct nvmlDevice_st *nvmlDevice_t;
struct nvmlUtilization_t {
	unsigned int gpu;
	unsigned int memory;
};
struct nvmlMemory_t {
	unsigned long long total;
	unsigned long long free;
	unsigned long long used;
};

struct Nvml {
	HMODULE dll = nullptr;
	nvmlReturn_t (*Init)() = nullptr;
	nvmlReturn_t (*Shutdown)() = nullptr;
	nvmlReturn_t (*GetHandleByIndex)(unsigned int, nvmlDevice_t *) = nullptr;
	nvmlReturn_t (*GetName)(nvmlDevice_t, char *, unsigned int) = nullptr;
	nvmlReturn_t (*GetUtilization)(nvmlDevice_t, nvmlUtilization_t *) = nullptr;
	nvmlReturn_t (*GetEncoderUtilization)(nvmlDevice_t, unsigned int *, unsigned int *) = nullptr;
	nvmlReturn_t (*GetEncoderStats)(nvmlDevice_t, unsigned int *, unsigned int *, unsigned int *) = nullptr;
	nvmlReturn_t (*GetMemoryInfo)(nvmlDevice_t, nvmlMemory_t *) = nullptr;
	nvmlDevice_t dev = nullptr;
	std::string name;
	bool inited = false; // nvmlInit succeeded (Shutdown owed)
	bool ok = false;     // device handle valid
};

// D488 review: NVML is called only by the sampler thread (and encoder_sessions for encoders.probe), under g_nvml_m.
// host.status and host.processes read the cached answer under g_cache_m, so an NVML stall (a driver reset) can never
// hold the RPC workers. g_m guards the CPU counter only.
Nvml g_nvml;
std::mutex g_nvml_m;
std::mutex g_cache_m;
json::Value g_cache;      // the last gpu() answer
bool g_cache_set = false; // false until the first sample
std::mutex g_m;
os_cpu_usage_info_t *g_cpu = nullptr;
double g_cpu_last = -1;
uint64_t g_cpu_last_ns = 0;

constexpr int kSampleMs = 1000;       // host.status polls at most a few times a second; NVML updates about 6x/s
constexpr int kRetryMinMs = 1000;     // device setup retry after a failure: 1 s, doubling ...
constexpr int kRetryMaxMs = 60000;    // ... up to 60 s
constexpr DWORD kStopWaitMs = 3000;   // shutdown waits this long for a sampler stuck in NVML, then leaves it

std::mutex g_thr_m;
std::condition_variable g_thr_cv;
bool g_stop = false;
std::thread g_thread;
HANDLE g_done = nullptr; // set by the sampler when it returns

template <class F> bool load_fn(HMODULE m, const char *name, F &out)
{
	out = reinterpret_cast<F>(GetProcAddress(m, name));
	return out != nullptr;
}

// Under g_nvml_m. nvmlInit + device 0; false (and nothing held) on failure.
bool setup_device()
{
	Nvml &v = g_nvml;
	if (!v.inited) {
		if (v.Init() != 0)
			return false;
		v.inited = true;
	}
	if (v.GetHandleByIndex(0, &v.dev) != 0) {
		v.dev = nullptr;
		v.Shutdown();
		v.inited = false;
		return false;
	}
	char name[96] = {};
	if (v.GetName(v.dev, name, sizeof(name)) == 0)
		v.name = name;
	v.ok = true;
	return true;
}

// Under g_nvml_m. Drops the device after a failed sample (setup is retried with a backoff).
void drop_device()
{
	Nvml &v = g_nvml;
	if (v.inited && v.Shutdown)
		v.Shutdown();
	v.inited = false;
	v.ok = false;
	v.dev = nullptr;
}

// Under g_nvml_m. One sample; false when every query failed (the device is lost: driver reset).
bool sample(json::Value &o)
{
	Nvml &v = g_nvml;
	o = json::Value::object();
	o.set("available", true);
	o.set("index", 0);
	o.set("name", v.name);
	int good = 0;
	nvmlUtilization_t u = {};
	if (v.GetUtilization(v.dev, &u) == 0) {
		o.set("gpuPct", (int)u.gpu);
		o.set("memPct", (int)u.memory);
		good++;
	}
	unsigned int enc = 0, period = 0;
	if (v.GetEncoderUtilization(v.dev, &enc, &period) == 0) {
		o.set("encoderPct", (int)enc);
		good++;
	}
	unsigned int sessions = 0, avg_fps = 0, avg_lat = 0;
	if (v.GetEncoderStats(v.dev, &sessions, &avg_fps, &avg_lat) == 0) {
		o.set("encoderSessions", (int)sessions);
		o.set("encoderAvgFps", (int)avg_fps);
		o.set("encoderAvgLatencyUs", (int)avg_lat);
		good++;
	}
	nvmlMemory_t mem = {};
	if (v.GetMemoryInfo(v.dev, &mem) == 0) {
		o.set("memUsedMB", (double)mem.used / (1024.0 * 1024.0));
		o.set("memTotalMB", (double)mem.total / (1024.0 * 1024.0));
		good++;
	}
	return good > 0;
}

void store(json::Value o)
{
	std::lock_guard<std::mutex> l(g_cache_m);
	g_cache = std::move(o);
	g_cache_set = true;
}

json::Value unavailable()
{
	json::Value o = json::Value::object();
	o.set("available", false);
	return o;
}

void sampler()
{
	int retry_ms = kRetryMinMs;
	bool was_ok = true; // log the first loss and each recovery once
	for (;;) {
		int wait_ms = kSampleMs;
		{
			std::lock_guard<std::mutex> l(g_nvml_m);
			if (!g_nvml.ok && setup_device()) {
				if (!was_ok)
					hlog::info("stats: NVML device 0 back: %s", g_nvml.name.c_str());
				was_ok = true;
				retry_ms = kRetryMinMs;
			}
			json::Value o;
			if (g_nvml.ok && sample(o)) {
				store(std::move(o));
			} else {
				if (g_nvml.ok || was_ok)
					hlog::warn("stats: NVML not answering; GPU fields null, retrying in %d ms", retry_ms);
				drop_device();
				was_ok = false;
				store(unavailable());
				wait_ms = retry_ms;
				retry_ms = (std::min)(retry_ms * 2, kRetryMaxMs);
			}
		}
		std::unique_lock<std::mutex> l(g_thr_m);
		if (g_thr_cv.wait_for(l, std::chrono::milliseconds(wait_ms), [] { return g_stop; }))
			break;
	}
	SetEvent(g_done);
}

} // namespace

void init()
{
	{
		std::lock_guard<std::mutex> l(g_m);
		if (!g_cpu)
			g_cpu = os_cpu_usage_info_start();
	}
	std::lock_guard<std::mutex> l(g_nvml_m);
	if (g_nvml.dll)
		return;
#ifndef _WIN32
	// The soname only, resolved by the dynamic loader from the system library paths (the driver installs it).
	HMODULE m = dlopen("libnvidia-ml.so.1", RTLD_NOW | RTLD_LOCAL);
	if (!m) {
		hlog::info("stats: NVML not available (no libnvidia-ml.so.1; NVIDIA driver not installed); GPU fields will be null");
		store(unavailable());
		return;
	}
#else
	wchar_t sys[MAX_PATH];
	UINT n = GetSystemDirectoryW(sys, MAX_PATH);
	if (!n || n >= MAX_PATH)
		return;
	std::wstring path = std::wstring(sys) + L"\\nvml.dll"; // System32 only, never the search path
	HMODULE m = LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
	if (!m) {
		hlog::info("stats: NVML not available (no nvml.dll in System32); GPU fields will be null");
		store(unavailable());
		return;
	}
#endif
	Nvml &v = g_nvml;
	v.dll = m;
	bool ok = load_fn(m, "nvmlInit_v2", v.Init) && load_fn(m, "nvmlShutdown", v.Shutdown) &&
		  load_fn(m, "nvmlDeviceGetHandleByIndex_v2", v.GetHandleByIndex) &&
		  load_fn(m, "nvmlDeviceGetName", v.GetName) &&
		  load_fn(m, "nvmlDeviceGetUtilizationRates", v.GetUtilization) &&
		  load_fn(m, "nvmlDeviceGetEncoderUtilization", v.GetEncoderUtilization) &&
		  load_fn(m, "nvmlDeviceGetEncoderStats", v.GetEncoderStats) &&
		  load_fn(m, "nvmlDeviceGetMemoryInfo", v.GetMemoryInfo);
	if (!ok) {
		hlog::warn("stats: NVML present but its functions are missing; GPU fields will be null");
		FreeLibrary(m);
		v = Nvml{};
		store(unavailable());
		return;
	}
	if (setup_device()) {
		hlog::info("stats: NVML device 0: %s", v.name.c_str());
		json::Value o;
		if (sample(o))
			store(std::move(o)); // the first answer is there before the RPC server starts
	} else {
		hlog::warn("stats: NVML present but could not be initialised; retrying in the background");
	}
	if (!g_cache_set)
		store(unavailable());
	g_done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
	g_stop = false;
	g_thread = std::thread(sampler);
}

void shutdown()
{
	bool clean = true;
	if (g_thread.joinable()) {
		{
			std::lock_guard<std::mutex> l(g_thr_m);
			g_stop = true;
		}
		g_thr_cv.notify_all();
		if (WaitForSingleObject(g_done, kStopWaitMs) == WAIT_OBJECT_0) {
			g_thread.join();
		} else {
			// stuck inside NVML (driver reset): leave it; the process is ending, and freeing nvml.dll under it
			// would crash
			hlog::warn("stats: NVML sampler did not stop in %lu ms; left running at exit", kStopWaitMs);
			g_thread.detach();
			clean = false;
		}
	}
	if (g_done) {
		if (clean)
			CloseHandle(g_done);
		g_done = nullptr;
	}
	if (clean) {
		std::lock_guard<std::mutex> l(g_nvml_m);
		drop_device();
		if (g_nvml.dll)
			FreeLibrary(g_nvml.dll);
		g_nvml = Nvml{};
	}
	std::lock_guard<std::mutex> l(g_m);
	if (g_cpu)
		os_cpu_usage_info_destroy(g_cpu);
	g_cpu = nullptr;
}

json::Value render()
{
	json::Value o = json::Value::object();
	struct obs_video_info ovi = {};
	bool have = obs_get_video_info(&ovi);
	o.set("fps", obs_get_active_fps());
	o.set("targetFps", have && ovi.fps_den ? (double)ovi.fps_num / ovi.fps_den : 0.0);
	o.set("avgFrameTimeMs", (double)obs_get_average_frame_time_ns() / 1e6);
	o.set("renderLagged", (uint64_t)obs_get_lagged_frames());
	o.set("renderTotal", (uint64_t)obs_get_total_frames());
	video_t *v = obs_get_video();
	o.set("encodeSkipped", v ? (uint64_t)video_output_get_skipped_frames(v) : (uint64_t)0);
	o.set("encodeTotal", v ? (uint64_t)video_output_get_total_frames(v) : (uint64_t)0);
	return o;
}

double cpu_pct()
{
	std::lock_guard<std::mutex> l(g_m);
	if (!g_cpu)
		return -1;
	// os_cpu_usage_info_query measures since the previous call; sample at most every 500 ms so concurrent
	// status calls do not shrink the window to nothing.
	uint64_t now = os_gettime_ns();
	if (g_cpu_last < 0 || now - g_cpu_last_ns >= 500000000ULL) {
		g_cpu_last = os_cpu_usage_info_query(g_cpu);
		g_cpu_last_ns = now;
	}
	return g_cpu_last;
}

#ifndef _WIN32
namespace {

// Resident and private (anonymous) memory in MB from /proc/<pid>/status; false if the file cannot be read.
bool proc_mem(const std::string &pid, double &rss_mb, double &private_mb)
{
	std::ifstream f("/proc/" + pid + "/status");
	if (!f)
		return false;
	bool got = false;
	for (std::string line; std::getline(f, line);) {
		unsigned long kb = 0;
		if (sscanf(line.c_str(), "VmRSS: %lu kB", &kb) == 1) {
			rss_mb = kb / 1024.0;
			got = true;
		} else if (sscanf(line.c_str(), "RssAnon: %lu kB", &kb) == 1) {
			private_mb = kb / 1024.0;
		}
	}
	return got;
}

} // namespace
#endif

json::Value memory()
{
	json::Value o = json::Value::object();
#ifndef _WIN32
	double rss = 0, priv = 0;
	if (proc_mem("self", rss, priv)) {
		o.set("workingSetMB", rss);
		o.set("privateMB", priv);
	}
	return o;
#else
	PROCESS_MEMORY_COUNTERS_EX pmc = {};
	pmc.cb = sizeof(pmc);
	if (GetProcessMemoryInfo(GetCurrentProcess(), (PROCESS_MEMORY_COUNTERS *)&pmc, sizeof(pmc))) {
		o.set("workingSetMB", (double)pmc.WorkingSetSize / (1024.0 * 1024.0));
		o.set("privateMB", (double)pmc.PrivateUsage / (1024.0 * 1024.0));
	}
	return o;
#endif
}

json::Value gpu()
{
	std::lock_guard<std::mutex> l(g_cache_m); // the sampler's last answer; never NVML on the caller's thread
	return g_cache_set ? g_cache : unavailable();
}

int encoder_sessions()
{
	// encoders.probe counts sessions before and during its test encoders, so it asks NVML now. It waits for the
	// sampler's lock at most once per probe (user action, not polled).
	std::lock_guard<std::mutex> l(g_nvml_m);
	if (!g_nvml.ok)
		return -1;
	unsigned int sessions = 0, avg_fps = 0, avg_lat = 0;
	if (g_nvml.GetEncoderStats(g_nvml.dev, &sessions, &avg_fps, &avg_lat) != 0)
		return -1;
	return (int)sessions;
}

static std::string narrow(const std::wstring &w)
{
	if (w.empty())
		return {};
	int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
	std::string s((size_t)n, '\0');
	WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
	return s;
}

json::Value gpu_preference(const std::wstring &exe_path)
{
	json::Value o = json::Value::object();
#ifndef _WIN32
	// Linux has no per-app GPU registry key: the launcher asks for the NVIDIA GPU (PRIME render offload).
	o.set("key", nullptr);
	o.set("exe", narrow(exe_path));
	o.set("set", false);
	o.set("gpuPreference", nullptr);
	o.set("note", "Windows only: on Linux the launcher selects the NVIDIA GPU");
	return o;
#else
	o.set("key", "HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences");
	o.set("exe", narrow(exe_path));
	HKEY k = nullptr;
	if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Microsoft\\DirectX\\UserGpuPreferences", 0, KEY_QUERY_VALUE,
			  &k) != ERROR_SUCCESS) {
		o.set("set", false);
		o.set("gpuPreference", nullptr);
		return o;
	}
	wchar_t buf[256] = {};
	DWORD type = 0, size = sizeof(buf) - sizeof(wchar_t);
	LSTATUS rc = RegQueryValueExW(k, exe_path.c_str(), nullptr, &type, (LPBYTE)buf, &size);
	RegCloseKey(k);
	if (rc != ERROR_SUCCESS || type != REG_SZ) {
		o.set("set", false);
		o.set("gpuPreference", nullptr);
		return o;
	}
	std::wstring val(buf);
	o.set("set", true);
	o.set("value", narrow(val));
	// Value format: "GpuPreference=N;" (other key=value pairs may follow).
	size_t p = val.find(L"GpuPreference=");
	if (p != std::wstring::npos && p + 14 < val.size() && iswdigit(val[p + 14]))
		o.set("gpuPreference", (int)(val[p + 14] - L'0'));
	else
		o.set("gpuPreference", nullptr);
	return o;
#endif
}

json::Value processes(const std::vector<std::string> &names)
{
	auto t0 = std::chrono::steady_clock::now();
	json::Value o = json::Value::object();
	json::Value list = json::Value::array();
#ifndef _WIN32
	// Same fields as the Windows snapshot. A process matches by its executable's file name, with or without the
	// ".exe" the launcher's Windows names carry; the reported name is the one asked for.
	o.set("cpus", (int64_t)sysconf(_SC_NPROCESSORS_ONLN));
	const double hz = (double)sysconf(_SC_CLK_TCK);
	unsigned long long btime = 0;
	{
		std::ifstream st("/proc/stat");
		for (std::string line; std::getline(st, line);)
			if (sscanf(line.c_str(), "btime %llu", &btime) == 1)
				break;
	}
	if (DIR *d = opendir("/proc")) {
		size_t n = 0;
		for (dirent *e = readdir(d); e && n < 512; e = readdir(d)) {
			const std::string pid = e->d_name;
			if (pid.empty() || !std::all_of(pid.begin(), pid.end(), [](char c) { return c >= '0' && c <= '9'; }))
				continue;
			std::string stat_line;
			{
				std::ifstream st("/proc/" + pid + "/stat");
				if (!st || !std::getline(st, stat_line))
					continue;
			}
			const size_t lp = stat_line.find('('), rp = stat_line.rfind(')');
			if (lp == std::string::npos || rp == std::string::npos || rp < lp)
				continue;
			std::string exe = stat_line.substr(lp + 1, rp - lp - 1); // comm: 15 characters at most
			char link[4096];
			const ssize_t ln = readlink(("/proc/" + pid + "/exe").c_str(), link, sizeof(link) - 1);
			if (ln > 0) {
				std::string full(link, (size_t)ln);
				const size_t sl = full.rfind('/');
				exe = full.substr(sl == std::string::npos ? 0 : sl + 1);
				const std::string del = " (deleted)";
				if (exe.size() > del.size() && exe.compare(exe.size() - del.size(), del.size(), del) == 0)
					exe.resize(exe.size() - del.size());
			}
			std::transform(exe.begin(), exe.end(), exe.begin(), [](unsigned char c) { return (char)std::tolower(c); });
			auto it = std::find(names.begin(), names.end(), exe);
			if (it == names.end())
				it = std::find(names.begin(), names.end(), exe + ".exe");
			if (it == names.end())
				continue;
			// Fields after the command: state(3) ppid(4) ... utime(14) stime(15) ... starttime(22).
			std::istringstream rest(stat_line.substr(rp + 2));
			std::vector<std::string> fl;
			for (std::string t; rest >> t;)
				fl.push_back(t);
			json::Value p = json::Value::object();
			p.set("name", *it);
			p.set("pid", (int64_t)std::stoll(pid));
			if (fl.size() > 19) {
				p.set("ppid", (int64_t)std::stoll(fl[1]));
				const double ticks = std::stod(fl[11]) + std::stod(fl[12]);
				const double start_s = (double)btime + std::stod(fl[19]) / hz;
				p.set("startMs", (double)(uint64_t)((start_s + 11644473600.0) * 1000.0)); // ms since 1601, as Windows
				p.set("cpuMs", ticks / hz * 1000.0);
			}
			double rss = 0, priv = 0;
			if (proc_mem(pid, rss, priv)) {
				p.set("wsMB", rss);
				p.set("privateMB", priv);
			}
			list.push(std::move(p));
			n++;
		}
		closedir(d);
	}
#else
	o.set("cpus", (int64_t)GetActiveProcessorCount(ALL_PROCESSOR_GROUPS));
	HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
	if (snap != INVALID_HANDLE_VALUE) {
		auto ft = [](const FILETIME &f) { return ((uint64_t)f.dwHighDateTime << 32) | f.dwLowDateTime; };
		PROCESSENTRY32W pe = {};
		pe.dwSize = sizeof(pe);
		size_t n = 0;
		for (BOOL ok = Process32FirstW(snap, &pe); ok && n < 512; ok = Process32NextW(snap, &pe)) {
			std::string name = narrow(pe.szExeFile);
			std::transform(name.begin(), name.end(), name.begin(),
				       [](unsigned char c) { return (char)std::tolower(c); });
			if (std::find(names.begin(), names.end(), name) == names.end())
				continue;
			json::Value p = json::Value::object();
			p.set("name", name);
			p.set("pid", (int64_t)pe.th32ProcessID);
			p.set("ppid", (int64_t)pe.th32ParentProcessID);
			HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, pe.th32ProcessID);
			if (!h)
				h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
			if (h) {
				FILETIME c = {}, e = {}, k = {}, u = {};
				if (GetProcessTimes(h, &c, &e, &k, &u)) {
					p.set("startMs", (double)(ft(c) / 10000ULL)); // ms since 1601: with the pid, one process
					p.set("cpuMs", (double)(ft(k) + ft(u)) / 10000.0);
				}
				PROCESS_MEMORY_COUNTERS_EX pmc = {};
				pmc.cb = sizeof(pmc);
				if (GetProcessMemoryInfo(h, (PROCESS_MEMORY_COUNTERS *)&pmc, sizeof(pmc))) {
					p.set("wsMB", (double)pmc.WorkingSetSize / (1024.0 * 1024.0));
					p.set("privateMB", (double)pmc.PrivateUsage / (1024.0 * 1024.0));
				}
				CloseHandle(h);
			}
			list.push(std::move(p));
			n++;
		}
		CloseHandle(snap);
	}
#endif
	o.set("processes", std::move(list));
	o.set("tookUs", (int64_t)std::chrono::duration_cast<std::chrono::microseconds>(
					  std::chrono::steady_clock::now() - t0)
				  .count());
	return o;
}

json::Value hags()
{
	json::Value o = json::Value::object();
#ifndef _WIN32
	o.set("state", "unset"); // hardware GPU scheduling is a Windows setting
	o.set("value", nullptr);
	return o;
#else
	DWORD v = 0, size = sizeof(v);
	LSTATUS rc = RegGetValueW(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers",
				  L"HwSchMode", RRF_RT_REG_DWORD, nullptr, &v, &size);
	if (rc != ERROR_SUCCESS) {
		o.set("state", "unset");
		o.set("value", nullptr);
		return o;
	}
	o.set("value", (int64_t)v);
	o.set("state", v == 2 ? "on" : v == 1 ? "off" : "unknown");
	return o;
#endif
}

} // namespace stats
