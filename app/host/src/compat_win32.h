// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: the Win32 header for shared host code (Linux port, D529).
//
// Windows: exactly <windows.h>, nothing else (the Windows build is unchanged).
// Linux: the small part of the Win32 API the shared host files use (events, sleeps, clocks, environment, UTF-8 <->
// wchar_t, a few file calls), written on POSIX. Windows-only subsystems (DirectShow, WASAPI sessions, Credential
// Manager, Win32 windows, D3D11, named pipes, job objects) never come through here: they have their own *_linux.cpp
// files (see docs/plan/2026-12-13-linux-arch-port.md). wchar_t is 32 bits on Linux: every wide string here is UTF-32,
// converted to and from UTF-8 by the helpers below; nothing relies on a locale.
#pragma once

#ifdef _WIN32
#include <windows.h>
#else

#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <cwchar>
#include <mutex>
#include <string>
#include <thread>

#include <pthread.h>
#include <sched.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <unistd.h>

typedef unsigned long DWORD; // as wide as the %lu the shared code prints it with (Windows long is 32 bits; values stay below 2^32)
typedef int BOOL;
typedef uint16_t WORD;
typedef uint8_t BYTE;
typedef unsigned long ULONG;
typedef unsigned int UINT;
typedef long HRESULT;
typedef long long LONGLONG;
typedef void *HANDLE;
typedef void *PVOID;
typedef void *LPVOID;
typedef wchar_t *LPWSTR;
typedef const wchar_t *LPCWSTR;

#ifndef TRUE
#define TRUE 1
#endif
#ifndef FALSE
#define FALSE 0
#endif
#define WINAPI
#define CALLBACK
#define INFINITE 0xFFFFFFFFu
#define WAIT_OBJECT_0 0u
#define WAIT_TIMEOUT 258u
#define WAIT_FAILED 0xFFFFFFFFu
#ifndef MAX_PATH
#define MAX_PATH 4096
#endif
#define S_OK ((HRESULT)0)
#define S_FALSE ((HRESULT)1)
#define E_FAIL ((HRESULT)0x80004005L)
#define E_NOTIMPL ((HRESULT)0x80004001L)
#define RPC_E_CHANGED_MODE ((HRESULT)0x80010106L)
#define SUCCEEDED(hr) (((HRESULT)(hr)) >= 0)
#define FAILED(hr) (((HRESULT)(hr)) < 0)
#define COINIT_MULTITHREADED 0x0
#define COINIT_APARTMENTTHREADED 0x2
#define ERROR_SUCCESS 0u
#define ERROR_FILE_NOT_FOUND 2u
#define ERROR_ACCESS_DENIED 5u
#define ERROR_ALREADY_EXISTS 183u
#define INVALID_HANDLE_VALUE ((HANDLE)(intptr_t)-1)
#define CP_UTF8 65001u
#define MOVEFILE_REPLACE_EXISTING 0x1u
#define MOVEFILE_WRITE_THROUGH 0x8u

struct FILETIME {
	DWORD dwLowDateTime;
	DWORD dwHighDateTime;
};
struct SYSTEMTIME {
	WORD wYear, wMonth, wDayOfWeek, wDay, wHour, wMinute, wSecond, wMilliseconds;
};
union ULARGE_INTEGER {
	struct {
		DWORD LowPart;
		DWORD HighPart;
	};
	uint64_t QuadPart;
};

namespace ujwcompat {

inline thread_local DWORD last_error = 0;

inline DWORD from_errno(int e)
{
	switch (e) {
	case 0:
		return ERROR_SUCCESS;
	case ENOENT:
		return ERROR_FILE_NOT_FOUND;
	case EACCES:
	case EPERM:
		return ERROR_ACCESS_DENIED;
	case EEXIST:
		return ERROR_ALREADY_EXISTS;
	default:
		return 0x20000000u | (DWORD)e; // customer bit: a plain errno, never a real Win32 code
	}
}

// UTF-32 (wchar_t on Linux) -> UTF-8. Invalid code points become U+FFFD.
inline std::string to_utf8(const wchar_t *w, size_t n)
{
	std::string s;
	s.reserve(n);
	for (size_t i = 0; i < n; i++) {
		uint32_t c = (uint32_t)w[i];
		if (c > 0x10FFFF || (c >= 0xD800 && c <= 0xDFFF))
			c = 0xFFFD;
		if (c < 0x80) {
			s += (char)c;
		} else if (c < 0x800) {
			s += (char)(0xC0 | (c >> 6));
			s += (char)(0x80 | (c & 0x3F));
		} else if (c < 0x10000) {
			s += (char)(0xE0 | (c >> 12));
			s += (char)(0x80 | ((c >> 6) & 0x3F));
			s += (char)(0x80 | (c & 0x3F));
		} else {
			s += (char)(0xF0 | (c >> 18));
			s += (char)(0x80 | ((c >> 12) & 0x3F));
			s += (char)(0x80 | ((c >> 6) & 0x3F));
			s += (char)(0x80 | (c & 0x3F));
		}
	}
	return s;
}
inline std::string to_utf8(const wchar_t *w)
{
	return w ? to_utf8(w, wcslen(w)) : std::string();
}
inline std::string to_utf8(const std::wstring &w)
{
	return to_utf8(w.data(), w.size());
}

// UTF-8 -> UTF-32. A bad byte becomes U+FFFD.
inline std::wstring from_utf8(const char *s, size_t n)
{
	std::wstring w;
	w.reserve(n);
	const unsigned char *p = (const unsigned char *)s, *e = p + n;
	while (p < e) {
		uint32_t c = *p++;
		int more = 0;
		if (c < 0x80) {
			more = 0;
		} else if ((c & 0xE0) == 0xC0) {
			c &= 0x1F;
			more = 1;
		} else if ((c & 0xF0) == 0xE0) {
			c &= 0x0F;
			more = 2;
		} else if ((c & 0xF8) == 0xF0) {
			c &= 0x07;
			more = 3;
		} else {
			w += (wchar_t)0xFFFD;
			continue;
		}
		bool bad = false;
		for (int i = 0; i < more; i++) {
			if (p >= e || (*p & 0xC0) != 0x80) {
				bad = true;
				break;
			}
			c = (c << 6) | (*p++ & 0x3F);
		}
		w += bad ? (wchar_t)0xFFFD : (wchar_t)c;
	}
	return w;
}
inline std::wstring from_utf8(const std::string &s)
{
	return from_utf8(s.data(), s.size());
}

// Win32 events on one process-wide mutex and condition variable (only a handful of waits exist; one cv keeps
// WaitForMultipleObjects simple and correct).
struct Event {
	bool manual = true;
	bool set = false;
};
inline std::mutex &ev_mutex()
{
	static std::mutex m;
	return m;
}
inline std::condition_variable &ev_cv()
{
	static std::condition_variable cv;
	return cv;
}

inline uint64_t filetime_now()
{
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	// 100 ns intervals since 1601-01-01 (11644473600 s before the Unix epoch)
	return ((uint64_t)ts.tv_sec + 11644473600ull) * 10000000ull + (uint64_t)ts.tv_nsec / 100u;
}

inline void tm_to_systemtime(const struct tm &t, int ms, SYSTEMTIME *st)
{
	st->wYear = (WORD)(t.tm_year + 1900);
	st->wMonth = (WORD)(t.tm_mon + 1);
	st->wDayOfWeek = (WORD)t.tm_wday;
	st->wDay = (WORD)t.tm_mday;
	st->wHour = (WORD)t.tm_hour;
	st->wMinute = (WORD)t.tm_min;
	st->wSecond = (WORD)t.tm_sec;
	st->wMilliseconds = (WORD)ms;
}

} // namespace ujwcompat

inline DWORD GetLastError()
{
	return ujwcompat::last_error;
}

inline HANDLE CreateEventW(void *, BOOL manual_reset, BOOL initial_state, const wchar_t *)
{
	auto *e = new ujwcompat::Event;
	e->manual = manual_reset != 0;
	e->set = initial_state != 0;
	return e;
}
inline BOOL SetEvent(HANDLE h)
{
	if (!h)
		return FALSE;
	{
		std::lock_guard<std::mutex> lk(ujwcompat::ev_mutex());
		static_cast<ujwcompat::Event *>(h)->set = true;
	}
	ujwcompat::ev_cv().notify_all();
	return TRUE;
}
inline BOOL ResetEvent(HANDLE h)
{
	if (!h)
		return FALSE;
	std::lock_guard<std::mutex> lk(ujwcompat::ev_mutex());
	static_cast<ujwcompat::Event *>(h)->set = false;
	return TRUE;
}
inline DWORD WaitForMultipleObjects(DWORD n, const HANDLE *hs, BOOL wait_all, DWORD ms)
{
	std::unique_lock<std::mutex> lk(ujwcompat::ev_mutex());
	auto ready = [&]() -> long {
		if (wait_all) {
			for (DWORD i = 0; i < n; i++)
				if (!static_cast<ujwcompat::Event *>(hs[i])->set)
					return -1;
			return 0;
		}
		for (DWORD i = 0; i < n; i++)
			if (hs[i] && static_cast<ujwcompat::Event *>(hs[i])->set)
				return (long)i;
		return -1;
	};
	auto consume = [&](long i) {
		if (wait_all) {
			for (DWORD k = 0; k < n; k++)
				if (!static_cast<ujwcompat::Event *>(hs[k])->manual)
					static_cast<ujwcompat::Event *>(hs[k])->set = false;
		} else if (!static_cast<ujwcompat::Event *>(hs[i])->manual) {
			static_cast<ujwcompat::Event *>(hs[i])->set = false;
		}
	};
	long hit = ready();
	if (hit < 0) {
		if (ms == INFINITE) {
			ujwcompat::ev_cv().wait(lk, [&] { return (hit = ready()) >= 0; });
		} else if (!ujwcompat::ev_cv().wait_for(lk, std::chrono::milliseconds(ms), [&] { return (hit = ready()) >= 0; })) {
			return WAIT_TIMEOUT;
		}
	}
	consume(hit);
	return WAIT_OBJECT_0 + (DWORD)hit;
}
inline DWORD WaitForSingleObject(HANDLE h, DWORD ms)
{
	if (!h)
		return WAIT_FAILED;
	return WaitForMultipleObjects(1, &h, FALSE, ms);
}
inline BOOL CloseHandle(HANDLE h)
{
	if (!h || h == INVALID_HANDLE_VALUE)
		return FALSE;
	delete static_cast<ujwcompat::Event *>(h);
	return TRUE;
}

// Sleep(INFINITE) blocks the thread for good without using the CPU (a wait on a condition that never comes true).
inline void Sleep(DWORD ms)
{
	if (ms == INFINITE) {
		std::mutex m;
		std::condition_variable cv;
		std::unique_lock<std::mutex> lk(m);
		cv.wait(lk, [] { return false; });
	}
	std::this_thread::sleep_for(std::chrono::milliseconds(ms));
}

inline uint64_t GetTickCount64()
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)ts.tv_nsec / 1000000ull;
}

inline void GetSystemTimeAsFileTime(FILETIME *ft)
{
	const uint64_t v = ujwcompat::filetime_now();
	ft->dwLowDateTime = (DWORD)(v & 0xffffffffu);
	ft->dwHighDateTime = (DWORD)(v >> 32);
}
inline void GetSystemTimePreciseAsFileTime(FILETIME *ft)
{
	GetSystemTimeAsFileTime(ft);
}
inline BOOL FileTimeToSystemTime(const FILETIME *ft, SYSTEMTIME *st)
{
	const uint64_t v = ((uint64_t)ft->dwHighDateTime << 32) | ft->dwLowDateTime;
	if (v < 116444736000000000ull)
		return FALSE;
	const uint64_t unix100 = v - 116444736000000000ull;
	time_t secs = (time_t)(unix100 / 10000000ull);
	struct tm t;
	if (!gmtime_r(&secs, &t))
		return FALSE;
	ujwcompat::tm_to_systemtime(t, (int)((unix100 / 10000ull) % 1000ull), st);
	return TRUE;
}
inline void GetLocalTime(SYSTEMTIME *st)
{
	struct timeval tv;
	gettimeofday(&tv, nullptr);
	struct tm t;
	time_t s = tv.tv_sec;
	localtime_r(&s, &t);
	ujwcompat::tm_to_systemtime(t, (int)(tv.tv_usec / 1000), st);
}
inline void GetSystemTime(SYSTEMTIME *st)
{
	struct timeval tv;
	gettimeofday(&tv, nullptr);
	struct tm t;
	time_t s = tv.tv_sec;
	gmtime_r(&s, &t);
	ujwcompat::tm_to_systemtime(t, (int)(tv.tv_usec / 1000), st);
}

inline DWORD GetCurrentProcessId()
{
	return (DWORD)getpid();
}
inline DWORD GetCurrentThreadId()
{
	return (DWORD)syscall(SYS_gettid);
}
inline HANDLE GetCurrentThread()
{
	return nullptr; // pseudo handle: SetThreadDescription below names the calling thread
}
inline HANDLE GetCurrentProcess()
{
	return INVALID_HANDLE_VALUE; // pseudo handle, as on Windows
}
// Thread names are 15 bytes on Linux: "ujw: " is dropped so the useful part fits.
inline HRESULT SetThreadDescription(HANDLE, const wchar_t *name)
{
	std::string n = ujwcompat::to_utf8(name);
	if (n.rfind("ujw: ", 0) == 0)
		n = n.substr(5);
	if (n.size() > 15)
		n.resize(15);
	pthread_setname_np(pthread_self(), n.c_str());
	return S_OK;
}
// The calling process's creation time only (kernel and user times are zero): /proc/self/stat field 22 (start, clock
// ticks after boot) plus the boot time from /proc/stat.
inline BOOL GetProcessTimes(HANDLE, FILETIME *created, FILETIME *exited, FILETIME *kernel, FILETIME *user)
{
	unsigned long long start_ticks = 0, btime = 0;
	if (FILE *f = fopen("/proc/self/stat", "r")) {
		char buf[1024];
		const size_t n = fread(buf, 1, sizeof(buf) - 1, f);
		fclose(f);
		buf[n] = '\0';
		const char *p = strrchr(buf, ')'); // the command name may hold spaces; fields restart after ')'
		for (int field = 2; p && *p && field < 22; p++)
			if (*p == ' ')
				field++;
		if (p)
			start_ticks = strtoull(p, nullptr, 10);
	}
	if (FILE *f = fopen("/proc/stat", "r")) {
		char line[256];
		while (fgets(line, sizeof(line), f))
			if (strncmp(line, "btime ", 6) == 0)
				btime = strtoull(line + 6, nullptr, 10);
		fclose(f);
	}
	const long hz = sysconf(_SC_CLK_TCK);
	if (!start_ticks || !btime || hz <= 0)
		return FALSE;
	const uint64_t unix100 = (uint64_t)btime * 10000000ull + (uint64_t)start_ticks * (10000000ull / (uint64_t)hz);
	const uint64_t v = unix100 + 116444736000000000ull;
	created->dwLowDateTime = (DWORD)(v & 0xffffffffu);
	created->dwHighDateTime = (DWORD)(v >> 32);
	*exited = *kernel = *user = FILETIME{0, 0};
	return TRUE;
}
[[noreturn]] inline void TerminateProcess(HANDLE, unsigned code)
{
	fflush(nullptr);
	_exit((int)code);
}

inline HRESULT CoInitializeEx(void *, DWORD)
{
	return S_OK; // no COM on Linux
}
inline void CoUninitialize() {}

inline DWORD GetEnvironmentVariableW(const wchar_t *name, wchar_t *buf, DWORD size)
{
	const char *v = getenv(ujwcompat::to_utf8(name).c_str());
	if (!v) {
		ujwcompat::last_error = 203; // ERROR_ENVVAR_NOT_FOUND
		return 0;
	}
	std::wstring w = ujwcompat::from_utf8(v, strlen(v));
	if (!buf || w.size() + 1 > size)
		return (DWORD)w.size() + 1;
	wmemcpy(buf, w.c_str(), w.size() + 1);
	return (DWORD)w.size();
}
inline DWORD GetEnvironmentVariableA(const char *name, char *buf, DWORD size)
{
	const char *v = getenv(name);
	if (!v)
		return 0;
	const size_t n = strlen(v);
	if (!buf || n + 1 > size)
		return (DWORD)n + 1;
	memcpy(buf, v, n + 1);
	return (DWORD)n;
}
inline BOOL SetEnvironmentVariableW(const wchar_t *name, const wchar_t *value)
{
	const std::string n = ujwcompat::to_utf8(name);
	if (!value)
		return unsetenv(n.c_str()) == 0;
	return setenv(n.c_str(), ujwcompat::to_utf8(value).c_str(), 1) == 0;
}

// CP_UTF8 only (the only code page the host uses). Same counting rules as Win32: cch -1 = NUL-terminated input,
// the NUL counted in the result; out null or size 0 = return the size needed.
inline int WideCharToMultiByte(UINT, DWORD, const wchar_t *w, int cch, char *out, int size, const char *, BOOL *)
{
	if (!w)
		return 0;
	const bool nul = cch < 0;
	const size_t n = nul ? wcslen(w) + 1 : (size_t)cch;
	const std::string s = ujwcompat::to_utf8(w, n);
	if (!out || size == 0)
		return (int)s.size();
	if ((int)s.size() > size)
		return 0;
	memcpy(out, s.data(), s.size());
	return (int)s.size();
}
inline int MultiByteToWideChar(UINT, DWORD, const char *s, int cb, wchar_t *out, int size)
{
	if (!s)
		return 0;
	const size_t n = cb < 0 ? strlen(s) + 1 : (size_t)cb;
	const std::wstring w = ujwcompat::from_utf8(s, n);
	if (!out || size == 0)
		return (int)w.size();
	if ((int)w.size() > size)
		return 0;
	wmemcpy(out, w.data(), w.size());
	return (int)w.size();
}

inline BOOL CreateDirectoryW(const wchar_t *path, void *)
{
	if (mkdir(ujwcompat::to_utf8(path).c_str(), 0700) == 0)
		return TRUE;
	ujwcompat::last_error = ujwcompat::from_errno(errno);
	return FALSE;
}
inline BOOL DeleteFileW(const wchar_t *path)
{
	if (unlink(ujwcompat::to_utf8(path).c_str()) == 0)
		return TRUE;
	ujwcompat::last_error = ujwcompat::from_errno(errno);
	return FALSE;
}
// rename(2) replaces an existing target atomically; MOVEFILE_WRITE_THROUGH adds an fsync of the file first.
inline BOOL MoveFileExW(const wchar_t *from, const wchar_t *to, DWORD flags)
{
	const std::string f = ujwcompat::to_utf8(from), t = ujwcompat::to_utf8(to);
	if (!(flags & MOVEFILE_REPLACE_EXISTING) && access(t.c_str(), F_OK) == 0) {
		ujwcompat::last_error = ERROR_ALREADY_EXISTS;
		return FALSE;
	}
	if (flags & MOVEFILE_WRITE_THROUGH) {
		if (FILE *fp = fopen(f.c_str(), "rb")) {
			fsync(fileno(fp));
			fclose(fp);
		}
	}
	if (rename(f.c_str(), t.c_str()) == 0)
		return TRUE;
	ujwcompat::last_error = ujwcompat::from_errno(errno);
	return FALSE;
}
// Share modes do not exist on Linux (no mandatory locks): _fsopen is a plain fopen.
#define _SH_DENYWR 0x20
inline FILE *_fsopen(const char *path, const char *mode, int)
{
	return fopen(path, mode);
}
inline BOOL SwitchToThread()
{
	return sched_yield() == 0;
}
// The spin-wait hint (x86 PAUSE), as the Win32 macro.
inline void YieldProcessor()
{
#if defined(__x86_64__) || defined(__i386__)
	__builtin_ia32_pause();
#endif
}
inline FILE *_wfopen(const wchar_t *path, const wchar_t *mode)
{
	return fopen(ujwcompat::to_utf8(path).c_str(), ujwcompat::to_utf8(mode).c_str());
}
inline DWORD GetModuleFileNameW(void *, wchar_t *buf, DWORD size)
{
	char p[MAX_PATH];
	const ssize_t n = readlink("/proc/self/exe", p, sizeof(p) - 1);
	if (n <= 0 || !buf || size == 0)
		return 0;
	std::wstring w = ujwcompat::from_utf8(p, (size_t)n);
	if (w.size() >= size)
		w.resize(size - 1);
	wmemcpy(buf, w.c_str(), w.size() + 1);
	return (DWORD)w.size();
}

inline void SecureZeroMemory(void *p, size_t n)
{
	explicit_bzero(p, n);
}
inline void ZeroMemory(void *p, size_t n)
{
	memset(p, 0, n);
}
inline int strcpy_s(char *dst, size_t size, const char *src)
{
	if (!dst || !size)
		return EINVAL;
	if (!src || strlen(src) >= size) {
		dst[0] = '\0';
		return ERANGE;
	}
	memcpy(dst, src, strlen(src) + 1);
	return 0;
}
template<size_t N> inline int strcpy_s(char (&dst)[N], const char *src)
{
	return strcpy_s(dst, N, src);
}

#endif // _WIN32
