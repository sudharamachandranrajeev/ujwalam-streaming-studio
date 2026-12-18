// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-posting.exe: the posting monitor's tray icon (D540 M1, user 2026-12-15: posting keeps running when the studio
// is closed). Started at Windows sign-in (this user's Run key, value "Ujwalam posting", written by the installer and by
// Settings > Posting & growth > "Keep posting when Ujwalam is closed"). Win32 only: no Qt, static C++ runtime, as
// ujwalam-start.exe (start_stub.cpp), whose install-root rules it shares (app/common/install_root.h).
//
//   - one copy per data folder (a named mutex in this Windows session, named after the data folder): a second start
//     waits up to 30 s for the first to end (Settings turned off and on again: the old tray is still closing), then
//     runs; if the first still runs then, it ends;
//   - started by the Settings toggle from the studio's UI server (services/posting/start-detached.mjs), it is a
//     descendant of the studio's processes; the launcher's tree kill leaves this program and its descendants alone
//     (services/common/kill-tree.mjs, by program path);
//   - runs  node.exe <build>\services\posting\monitor.mjs  with CREATE_NO_WINDOW (D191), stdin and stdout as pipes (the
//     line protocol in monitor.mjs), stderr to <data root>\core\logs\posting-monitor-<UTC time>-p<pid>.log;
//   - the icon's menu: Open dashboard (M1: opens the studio, through the monitor), Pause posting / Resume posting, Quit;
//     the tooltip says what the monitor does (on, paused, waiting while a stream is live);
//   - Quit, a polite close (taskkill without /F, as Setup does before an update: WM_CLOSE to this hidden top-level
//     window) and the end of the Windows session all send "quit" and wait up to 10 s for the monitor to end;
//   - memory (budget: under 80 MB working set for both, docs/evidence/2026-12-15-d540-posting-monitor-m1.md): an idle
//     Node.js keeps about 70 MB of start-up pages in its working set; 60 s after the start and every 10 minutes this
//     program hands the pages neither process is using back to Windows (SetProcessWorkingSetSize -1, -1, as Windows
//     itself does when memory runs short). Pages still in use come back at once; nothing is lost or slowed in use;
//   - the monitor ending with exit 0 (quit, another monitor, the setting off, Setup busy) ends this program too; a
//     crash (any other exit) is restarted after 30 s, at most 3 times in 10 minutes. With no monitor the studio posts;
//   - its end is seen on the process handle itself (RegisterWaitForSingleObject), not on the end of its stdout pipe
//     (a program it started could keep that open); Node inherits only its two pipes and the log file
//     (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), never another handle of this program;
//   - every 10 s it lists the running ujwalam-host.exe processes (pid, start time, program path) for the monitor
//     ("hosts @<UTC ms of the scan> ..." on its stdin): the monitor holds posting while any other Ujwalam host runs (only a repo checkout's
//     host is left out: services/posting/monitor-owner.mjs otherHosts); with no fresh list it holds.
// No network, no registry, no message box, no visible window; with UJWALAM_HEADLESS=1 (tests) no tray icon either.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <psapi.h>
#include <shlobj.h>
#include <tlhelp32.h>

#include <string>
#include <vector>

#include "../../common/install_root.h"

namespace {

constexpr UINT WM_TRAY = WM_APP + 1;
constexpr UINT WM_CHILD_LINE = WM_APP + 2; // wParam: the child's number; lParam: std::string* (owned by the receiver)
constexpr UINT WM_CHILD_EXIT = WM_APP + 3; // wParam: the child's number
constexpr UINT ID_OPEN = 1;
constexpr UINT ID_PAUSE = 2;
constexpr UINT ID_QUIT = 3;
constexpr UINT_PTR TIMER_RESTART = 1;
constexpr UINT_PTR TIMER_TRIM = 2;
constexpr UINT_PTR TIMER_HOSTS = 3;
constexpr DWORD HOSTS_EVERY_MS = 10 * 1000;
constexpr DWORD ONE_COPY_WAIT_MS = 30 * 1000;
constexpr DWORD READER_END_WAIT_MS = 100; // per try; the reader's blocked read is cancelled until it ends (at most 50 tries)
constexpr DWORD TRIM_FIRST_MS = 60 * 1000;
constexpr DWORD TRIM_EVERY_MS = 10 * 60 * 1000;
constexpr DWORD RESTART_DELAY_MS = 30 * 1000;
constexpr int MAX_RESTARTS = 3;
constexpr ULONGLONG RESTART_WINDOW_MS = 10 * 60 * 1000;
constexpr DWORD QUIT_WAIT_MS = 10 * 1000;

struct State {
	HINSTANCE inst = nullptr;
	HWND wnd = nullptr;
	UINT taskbarCreated = 0;
	NOTIFYICONDATAW nid{};
	std::wstring build, nodeExe, script;
	HANDLE log = INVALID_HANDLE_VALUE;
	HANDLE child = nullptr;
	HANDLE childIn = nullptr;
	HANDLE childWait = nullptr; // RegisterWaitForSingleObject on child
	HANDLE readerThread = nullptr;
	UINT gen = 0; // the current child's number: lines and exits of an older child are ignored
	bool paused = false;
	bool headless = false; // UJWALAM_HEADLESS=1 (tests): no tray icon
	bool quitting = false;
	bool trimLogged = false;
	ULONGLONG restarts[MAX_RESTARTS] = {};
	int restartCount = 0;
} g;

std::wstring dirOf(const std::wstring &p)
{
	const size_t cut = p.find_last_of(L"\\/");
	return cut == std::wstring::npos ? std::wstring() : p.substr(0, cut);
}

bool isFile(const std::wstring &p)
{
	const DWORD a = GetFileAttributesW(p.c_str());
	return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

std::string utf8(const std::wstring &w)
{
	if (w.empty())
		return {};
	const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr);
	std::string s(size_t(n), '\0');
	WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), s.data(), n, nullptr, nullptr);
	return s;
}

std::wstring wide(const std::string &s)
{
	if (s.empty())
		return {};
	const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), nullptr, 0);
	std::wstring w(size_t(n), L'\0');
	MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), w.data(), n);
	return w;
}

void say(const std::string &s)
{
	if (g.log == INVALID_HANDLE_VALUE)
		return;
	const std::string line = "[ujwalam-posting] " + s + "\n";
	DWORD w = 0;
	WriteFile(g.log, line.data(), DWORD(line.size()), &w, nullptr);
}

void copyInto(wchar_t *dst, size_t cap, const std::wstring &src)
{
	const size_t n = src.size() < cap - 1 ? src.size() : cap - 1;
	for (size_t i = 0; i < n; i++)
		dst[i] = src[i];
	dst[n] = L'\0';
}

void setTip(const std::wstring &tip)
{
	g.nid.uFlags = NIF_TIP | NIF_SHOWTIP;
	copyInto(g.nid.szTip, ARRAYSIZE(g.nid.szTip), tip);
	Shell_NotifyIconW(NIM_MODIFY, &g.nid);
}

void notice(const std::wstring &text)
{
	g.nid.uFlags = NIF_INFO;
	g.nid.dwInfoFlags = NIIF_INFO | NIIF_RESPECT_QUIET_TIME;
	copyInto(g.nid.szInfoTitle, ARRAYSIZE(g.nid.szInfoTitle), L"Ujwalam posting");
	copyInto(g.nid.szInfo, ARRAYSIZE(g.nid.szInfo), text);
	Shell_NotifyIconW(NIM_MODIFY, &g.nid);
}

void addIcon()
{
	if (g.headless)
		return;
	g.nid.cbSize = sizeof(g.nid);
	g.nid.hWnd = g.wnd;
	g.nid.uID = 1;
	g.nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
	g.nid.uCallbackMessage = WM_TRAY;
	g.nid.hIcon = static_cast<HICON>(LoadImageW(g.inst, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR));
	if (!g.nid.hIcon)
		g.nid.hIcon = LoadIconW(nullptr, MAKEINTRESOURCEW(32512)); // IDI_APPLICATION
	if (g.nid.szTip[0] == L'\0')
		copyInto(g.nid.szTip, ARRAYSIZE(g.nid.szTip), L"Ujwalam posting: starting");
	Shell_NotifyIconW(NIM_ADD, &g.nid);
	g.nid.uVersion = NOTIFYICON_VERSION_4;
	Shell_NotifyIconW(NIM_SETVERSION, &g.nid);
}

void send(const std::string &cmd)
{
	if (!g.childIn)
		return;
	const std::string line = cmd + "\n";
	DWORD w = 0;
	WriteFile(g.childIn, line.data(), DWORD(line.size()), &w, nullptr);
}

struct ReaderArgs {
	HANDLE out;
	HWND wnd;
	UINT gen;
};

// Reads the monitor's stdout lines ("@tray ..." only) until the pipe ends or the read is cancelled (onExit). Its exit is
// reported by the wait on the process handle (onProcessEnd), never by this thread.
DWORD WINAPI reader(LPVOID p)
{
	ReaderArgs *a = static_cast<ReaderArgs *>(p);
	std::string buf;
	char chunk[1024];
	DWORD got = 0;
	while (ReadFile(a->out, chunk, sizeof(chunk), &got, nullptr) && got > 0) {
		buf.append(chunk, got);
		size_t nl;
		while ((nl = buf.find('\n')) != std::string::npos) {
			std::string line = buf.substr(0, nl);
			buf.erase(0, nl + 1);
			if (!line.empty() && line.back() == '\r')
				line.pop_back();
			if (line.rfind("@tray ", 0) == 0 && line.size() < 2048)
				PostMessageW(a->wnd, WM_CHILD_LINE, a->gen, reinterpret_cast<LPARAM>(new std::string(line.substr(6))));
		}
		if (buf.size() > 8192)
			buf.clear(); // a line without an end is not ours
	}
	CloseHandle(a->out);
	delete a;
	return 0;
}

VOID CALLBACK onProcessEnd(PVOID ctx, BOOLEAN)
{
	PostMessageW(g.wnd, WM_CHILD_EXIT, static_cast<WPARAM>(reinterpret_cast<UINT_PTR>(ctx)), 0);
}

void send(const std::string &line);

// Now as ms since 1970 (UTC).
unsigned long long utcMs()
{
	FILETIME ft;
	GetSystemTimeAsFileTime(&ft);
	const unsigned long long t = (static_cast<unsigned long long>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
	return t > 116444736000000000ULL ? (t - 116444736000000000ULL) / 10000ULL : 0;
}

// The running ujwalam-host.exe processes, for the monitor: "hosts @<scan ms since 1970> <pid>*<start ms since
// 1970>*<program path>|...", "hosts @<ms>" (none), "hosts @<ms> ?" (the process list could not be read). The time is
// taken before the scan (UTC), so a host that started after it may be missing. The path is empty when it cannot be
// read (an elevated host); the monitor then holds posting.
void sendHosts()
{
	if (!g.childIn)
		return;
	const std::string head = "hosts @" + std::to_string(utcMs());
	HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
	if (snap == INVALID_HANDLE_VALUE) {
		send(head + " ?");
		return;
	}
	std::string line = head;
	bool first = true;
	PROCESSENTRY32W pe{};
	pe.dwSize = sizeof(pe);
	for (BOOL more = Process32FirstW(snap, &pe); more; more = Process32NextW(snap, &pe)) {
		if (lstrcmpiW(pe.szExeFile, L"ujwalam-host.exe") != 0)
			continue;
		std::string exe;
		unsigned long long startMs = 0;
		HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
		if (h) {
			wchar_t path[MAX_PATH * 2];
			DWORD n = MAX_PATH * 2;
			if (QueryFullProcessImageNameW(h, 0, path, &n))
				exe = utf8(std::wstring(path, n));
			FILETIME created{}, ended{}, kernel{}, user{};
			if (GetProcessTimes(h, &created, &ended, &kernel, &user)) {
				const unsigned long long t = (static_cast<unsigned long long>(created.dwHighDateTime) << 32) | created.dwLowDateTime;
				if (t > 116444736000000000ULL)
					startMs = (t - 116444736000000000ULL) / 10000ULL; // FILETIME (100 ns since 1601) -> ms since 1970
			}
			CloseHandle(h);
		}
		line += first ? " " : "|";
		first = false;
		line += std::to_string(pe.th32ProcessID) + "*" + (startMs ? std::to_string(startMs) : std::string()) + "*" + exe;
	}
	const DWORD err = GetLastError();
	CloseHandle(snap);
	if (err != ERROR_NO_MORE_FILES && err != ERROR_SUCCESS) {
		send(head + " ?");
		return;
	}
	send(line);
}

bool startChild()
{
	SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
	HANDLE outR = nullptr, outW = nullptr, inR = nullptr, inW = nullptr;
	if (!CreatePipe(&outR, &outW, &sa, 0) || !CreatePipe(&inR, &inW, &sa, 0)) {
		say("pipes could not be made (error " + std::to_string(GetLastError()) + ")");
		return false;
	}
	SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0);
	SetHandleInformation(inW, HANDLE_FLAG_INHERIT, 0);
	// Only these handles reach Node (never another inheritable handle this program holds).
	HANDLE pass[3];
	DWORD passN = 0;
	pass[passN++] = inR;
	pass[passN++] = outW;
	if (g.log != INVALID_HANDLE_VALUE)
		pass[passN++] = g.log;
	SIZE_T attrSize = 0;
	InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
	std::vector<unsigned char> attrBuf(attrSize);
	auto *attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
	const bool attrOk = attrSize && InitializeProcThreadAttributeList(attrs, 1, 0, &attrSize)
		&& UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, pass, passN * sizeof(HANDLE), nullptr, nullptr);
	STARTUPINFOEXW si{};
	si.StartupInfo.cb = sizeof(si);
	si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
	si.StartupInfo.hStdInput = inR;
	si.StartupInfo.hStdOutput = outW;
	si.StartupInfo.hStdError = g.log != INVALID_HANDLE_VALUE ? g.log : outW;
	si.lpAttributeList = attrs;
	PROCESS_INFORMATION pi{};
	std::wstring line = L"\"" + g.nodeExe + L"\" \"" + g.script + L"\"";
	BOOL ok = FALSE;
	DWORD err = 0;
	if (attrOk) {
		ok = CreateProcessW(nullptr, line.data(), nullptr, nullptr, TRUE,
				    EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | BELOW_NORMAL_PRIORITY_CLASS, nullptr, g.build.c_str(),
				    &si.StartupInfo, &pi);
		err = ok ? 0 : GetLastError();
		DeleteProcThreadAttributeList(attrs);
	} else {
		err = GetLastError();
	}
	CloseHandle(outW);
	CloseHandle(inR);
	if (!ok) {
		say("Node.js could not be started (error " + std::to_string(err) + ")");
		CloseHandle(outR);
		CloseHandle(inW);
		return false;
	}
	CloseHandle(pi.hThread);
	g.gen++;
	g.child = pi.hProcess;
	g.childIn = inW;
	say("monitor started (pid " + std::to_string(pi.dwProcessId) + ")");
	if (!RegisterWaitForSingleObject(&g.childWait, pi.hProcess, onProcessEnd, reinterpret_cast<PVOID>(static_cast<UINT_PTR>(g.gen)), INFINITE, WT_EXECUTEONLYONCE)) {
		say("the monitor's end could not be watched (error " + std::to_string(GetLastError()) + "); stopped");
		g.childWait = nullptr;
		TerminateProcess(pi.hProcess, 1);
		CloseHandle(pi.hProcess);
		CloseHandle(inW);
		CloseHandle(outR);
		g.child = nullptr;
		g.childIn = nullptr;
		return false;
	}
	SetTimer(g.wnd, TIMER_TRIM, TRIM_FIRST_MS, nullptr);
	ReaderArgs *a = new ReaderArgs{outR, g.wnd, g.gen};
	g.readerThread = CreateThread(nullptr, 0, reader, a, 0, nullptr);
	if (!g.readerThread) {
		CloseHandle(outR);
		delete a;
	}
	sendHosts();
	SetTimer(g.wnd, TIMER_HOSTS, HOSTS_EVERY_MS, nullptr);
	return true;
}

void quit()
{
	if (g.quitting)
		return;
	g.quitting = true;
	KillTimer(g.wnd, TIMER_RESTART);
	KillTimer(g.wnd, TIMER_TRIM);
	KillTimer(g.wnd, TIMER_HOSTS);
	if (g.child) {
		send("quit");
		if (WaitForSingleObject(g.child, QUIT_WAIT_MS) != WAIT_OBJECT_0) {
			say("the monitor did not end within 10 s; ended");
			TerminateProcess(g.child, 1);
		}
	}
	DestroyWindow(g.wnd);
}

void showMenu()
{
	HMENU m = CreatePopupMenu();
	AppendMenuW(m, MF_STRING, ID_OPEN, L"Open dashboard");
	AppendMenuW(m, MF_STRING | (g.child ? 0 : MF_GRAYED), ID_PAUSE, g.paused ? L"Resume posting" : L"Pause posting");
	AppendMenuW(m, MF_SEPARATOR, 0, nullptr);
	AppendMenuW(m, MF_STRING, ID_QUIT, L"Quit");
	POINT pt;
	GetCursorPos(&pt);
	SetForegroundWindow(g.wnd); // the menu closes when the user clicks elsewhere
	TrackPopupMenu(m, TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, pt.x, pt.y, 0, g.wnd, nullptr);
	PostMessageW(g.wnd, WM_NULL, 0, 0);
	DestroyMenu(m);
}

bool isDashboardUrl(const std::string &u)
{
	const std::string pre = "http://127.0.0.1:";
	if (u.rfind(pre, 0) != 0)
		return false;
	size_t i = pre.size();
	unsigned long port = 0;
	size_t digits = 0;
	while (i < u.size() && u[i] >= '0' && u[i] <= '9') {
		if (digits == 0 && u[i] == '0')
			return false;
		port = port * 10 + static_cast<unsigned long>(u[i] - '0');
		i++;
		digits++;
		if (digits > 5)
			return false;
	}
	if (digits == 0 || port == 0 || port > 65535)
		return false;
	const std::string mid = "/open?c=";
	if (u.compare(i, mid.size(), mid) != 0)
		return false;
	i += mid.size();
	const size_t n = u.size() - i;
	if (n < 32 || n > 64)
		return false;
	for (; i < u.size(); i++) {
		const char c = u[i];
		if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
			return false;
	}
	return true;
}

void onLine(const std::string &line)
{
	if (line.rfind("state paused=", 0) == 0 && line.size() >= 14) {
		g.paused = line[13] == '1';
		setTip(wide(line.size() > 15 ? line.substr(15) : std::string()));
	} else if (line.rfind("open-url ", 0) == 0) {
		const std::string url = line.substr(9);
		if (!isDashboardUrl(url)) {
			say("ignored a bad dashboard link");
			return;
		}
		if (g.headless)
			return; // tests: never open a browser window
		const std::wstring wurl = wide(url);
		SHELLEXECUTEINFOW sei{};
		sei.cbSize = sizeof(sei);
		sei.fMask = SEE_MASK_FLAG_NO_UI; // never pop up a Windows modal error/Open-with dialog; fall back to studio
		sei.lpVerb = L"open";
		sei.lpFile = wurl.c_str();
		sei.nShow = SW_SHOWNORMAL;
		if (!ShellExecuteExW(&sei) || reinterpret_cast<INT_PTR>(sei.hInstApp) <= 32) {
			say("dashboard link could not be opened in the browser (error " + std::to_string(GetLastError()) + ")");
			send("open-studio");
		}
	} else if (line.rfind("notice ", 0) == 0) {
		notice(wide(line.substr(7)));
	} else if (line.rfind("exit ", 0) == 0) {
		say("monitor: " + line);
	}
}

void onExit(UINT gen)
{
	if (gen != g.gen || !g.child)
		return; // an older child's end (already handled)
	DWORD code = 1;
	GetExitCodeProcess(g.child, &code);
	if (g.childWait) {
		UnregisterWaitEx(g.childWait, nullptr); // a one-shot wait that has fired: frees it, never blocks
		g.childWait = nullptr;
	}
	if (g.readerThread) {
		// A program the monitor started may still hold its stdout open: the blocked read is cancelled until the thread
		// ends (a cancel that lands between two reads is repeated).
		for (int i = 0; i < 50 && WaitForSingleObject(g.readerThread, 0) == WAIT_TIMEOUT; i++) {
			CancelSynchronousIo(g.readerThread);
			if (WaitForSingleObject(g.readerThread, READER_END_WAIT_MS) != WAIT_TIMEOUT)
				break;
		}
		CloseHandle(g.readerThread);
		g.readerThread = nullptr;
	}
	KillTimer(g.wnd, TIMER_HOSTS);
	CloseHandle(g.child);
	g.child = nullptr;
	if (g.childIn) {
		CloseHandle(g.childIn);
		g.childIn = nullptr;
	}
	say("monitor ended (exit " + std::to_string(code) + ")");
	if (g.quitting)
		return;
	if (code == 0) {
		DestroyWindow(g.wnd);
		return;
	}
	const ULONGLONG now = GetTickCount64();
	int recent = 0;
	for (int i = 0; i < g.restartCount; i++)
		if (now - g.restarts[i] < RESTART_WINDOW_MS)
			recent++;
	if (recent >= MAX_RESTARTS) {
		say("the monitor ended with an error 3 times in 10 minutes; not started again (Ujwalam posts while the studio is open)");
		DestroyWindow(g.wnd);
		return;
	}
	g.restarts[g.restartCount % MAX_RESTARTS] = now;
	if (g.restartCount < MAX_RESTARTS)
		g.restartCount++;
	setTip(L"Ujwalam posting: restarting in 30 s after an error");
	SetTimer(g.wnd, TIMER_RESTART, RESTART_DELAY_MS, nullptr);
}

LRESULT CALLBACK proc(HWND w, UINT msg, WPARAM wp, LPARAM lp)
{
	if (msg == g.taskbarCreated && g.taskbarCreated) {
		addIcon(); // Explorer restarted
		return 0;
	}
	switch (msg) {
	case WM_TRAY:
		switch (LOWORD(lp)) {
		case WM_CONTEXTMENU:
		case NIN_SELECT:
		case NIN_KEYSELECT:
			showMenu();
			break;
		default:
			break;
		}
		return 0;
	case WM_COMMAND:
		switch (LOWORD(wp)) {
		case ID_OPEN:
			if (g.child)
				send("open");
			break;
		case ID_PAUSE:
			send(g.paused ? "resume" : "pause");
			break;
		case ID_QUIT:
			quit();
			break;
		default:
			break;
		}
		return 0;
	case WM_CHILD_LINE: {
		std::string *s = reinterpret_cast<std::string *>(lp);
		if (UINT(wp) == g.gen)
			onLine(*s);
		delete s;
		return 0;
	}
	case WM_CHILD_EXIT:
		onExit(UINT(wp));
		return 0;
	case WM_TIMER:
		if (wp == TIMER_TRIM) {
			// Idle pages back to Windows (they return on use): the monitor's and this program's own.
			if (g.child) {
				PROCESS_MEMORY_COUNTERS before{}, after{};
				GetProcessMemoryInfo(g.child, &before, sizeof(before));
				const BOOL ok = SetProcessWorkingSetSize(g.child, static_cast<SIZE_T>(-1), static_cast<SIZE_T>(-1));
				const DWORD err = ok ? 0 : GetLastError();
				GetProcessMemoryInfo(g.child, &after, sizeof(after));
				if (!ok)
					say("could not hand the monitor's idle memory back (error " + std::to_string(err) + ")");
				else if (!g.trimLogged)
					say("idle memory handed back: monitor working set " + std::to_string(before.WorkingSetSize >> 20) + " MB -> " + std::to_string(after.WorkingSetSize >> 20) + " MB");
				g.trimLogged = g.trimLogged || ok;
			}
			SetProcessWorkingSetSize(GetCurrentProcess(), static_cast<SIZE_T>(-1), static_cast<SIZE_T>(-1));
			SetTimer(w, TIMER_TRIM, TRIM_EVERY_MS, nullptr);
		}
		if (wp == TIMER_HOSTS)
			sendHosts();
		if (wp == TIMER_RESTART) {
			KillTimer(w, TIMER_RESTART);
			if (!g.quitting && !startChild())
				DestroyWindow(w);
		}
		return 0;
	case WM_CLOSE:
		quit();
		return 0;
	case WM_ENDSESSION:
		if (wp)
			quit();
		return 0;
	case WM_DESTROY:
		Shell_NotifyIconW(NIM_DELETE, &g.nid);
		PostQuitMessage(0);
		return 0;
	default:
		return DefWindowProcW(w, msg, wp, lp);
	}
}

// The mutex name for a data folder: one tray per data folder (FNV-1a of its full path, without a trailing separator,
// in lower case), so C:\X\data, c:\x\data\ and C:\X\.\data are one folder.
std::wstring mutexName(const std::wstring &dataRoot)
{
	std::wstring full = dataRoot;
	const DWORD need = GetFullPathNameW(dataRoot.c_str(), 0, nullptr, nullptr);
	if (need) {
		std::wstring buf(need, L'\0');
		const DWORD got = GetFullPathNameW(dataRoot.c_str(), need, buf.data(), nullptr);
		if (got && got < need) {
			buf.resize(got);
			full = buf;
		}
	}
	while (full.size() > 3 && (full.back() == L'\\' || full.back() == L'/'))
		full.pop_back();
	if (!full.empty())
		CharLowerBuffW(full.data(), static_cast<DWORD>(full.size()));
	unsigned long long h = 1469598103934665603ULL;
	for (wchar_t c : full) {
		h ^= static_cast<unsigned long long>(c);
		h *= 1099511628211ULL;
	}
	wchar_t hex[17];
	wsprintfW(hex, L"%08lx%08lx", static_cast<unsigned long>(h >> 32), static_cast<unsigned long>(h & 0xffffffffULL));
	return std::wstring(L"Local\\Ujwalam.PostingTray.") + hex;
}

} // namespace

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int)
{
	g.inst = inst;
	wchar_t self[MAX_PATH * 2];
	const DWORD sn = GetModuleFileNameW(nullptr, self, MAX_PATH * 2);
	const std::wstring selfPath(self, sn);
	const std::wstring here = dirOf(selfPath);
	SetCurrentDirectoryW(here.c_str()); // never a folder Setup renames (<root>\program)

	g.headless = ujwroot::envVar(L"UJWALAM_HEADLESS") == L"1";
	const std::wstring dataRoot = ujwroot::dataRootFor(here);
	HANDLE one = CreateMutexW(nullptr, FALSE, mutexName(dataRoot).c_str());
	if (!one)
		return 0;
	const DWORD got = WaitForSingleObject(one, ONE_COPY_WAIT_MS); // WAIT_ABANDONED: the old tray ended without releasing
	if (got != WAIT_OBJECT_0 && got != WAIT_ABANDONED) {
		CloseHandle(one);
		return 0; // the other copy still runs: it posts
	}
	if (!dataRoot.empty()) {
		const std::wstring logs = dataRoot + L"\\core\\logs";
		SHCreateDirectoryExW(nullptr, logs.c_str(), nullptr);
		SYSTEMTIME t;
		GetSystemTime(&t);
		wchar_t name[96];
		wsprintfW(name, L"\\posting-monitor-%04u-%02u-%02uT%02u-%02u-%02u-p%lu.log", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, GetCurrentProcessId());
		SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE}; // inherited by node as its stderr
		g.log = CreateFileW((logs + name).c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	}

	// A one-folder install root (1.0.4 on): <root>\program. Anything else (a version folder, an unzipped build): here.
	g.build = ujwroot::isSingleRoot(here) ? here + L"\\" + ujwroot::kProgramDir : here;
	g.script = g.build + L"\\services\\posting\\monitor.mjs";
	g.nodeExe = g.build + L"\\runtime\\node\\node.exe";
	if (!isFile(g.script) || !isFile(g.nodeExe)) {
		say(utf8(g.script) + " or the build's Node.js is missing: run the Ujwalam setup again to repair it");
		return 3;
	}

	WNDCLASSW wc{};
	wc.lpfnWndProc = proc;
	wc.hInstance = inst;
	wc.lpszClassName = L"UjwalamPostingTray";
	RegisterClassW(&wc);
	// A hidden top-level window (not message-only), so a polite taskkill reaches it with WM_CLOSE.
	g.wnd = CreateWindowExW(WS_EX_TOOLWINDOW, wc.lpszClassName, L"Ujwalam posting", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, inst, nullptr);
	if (!g.wnd)
		return 4;
	g.taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
	addIcon();
	if (!startChild()) {
		Shell_NotifyIconW(NIM_DELETE, &g.nid);
		return 9;
	}
	MSG m;
	while (GetMessageW(&m, nullptr, 0, 0) > 0) {
		TranslateMessage(&m);
		DispatchMessageW(&m);
	}
	say("ended");
	if (g.log != INVALID_HANDLE_VALUE)
		CloseHandle(g.log);
	ReleaseMutex(one);
	CloseHandle(one);
	return 0;
}
