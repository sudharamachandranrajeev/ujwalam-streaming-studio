// SPDX-License-Identifier: GPL-3.0-or-later
// Where an installed Ujwalam keeps its data (Inno Setup installer, 2026-12-04). The one place in C++ that knows it;
// the same rules as services/common/install-root.mjs (JavaScript) and services/clip/install_root.py (Python).
//
// An install root (from 1.0.4, D481: one folder, updated in place) holds ujwalam-install.json (kInstallMarker, written
// by the setup), the program in <root>\program\ (kProgramDir) and data\. 1.0.2 and 1.0.3 used current.txt and version
// folders <root>\<version>\; such a root is still found until a 1.0.4 setup has changed it. The user picks the root in
// the installer; a program finds it from its own folder: that folder when it is an install root (ujwalam-start.exe in
// the root), else its parent when that is one (a program in <root>\program or a version folder). %LOCALAPPDATA%\Ujwalam
// is only the old setup's default, used for a build that is not in an install root (an unzipped build). Win32 only, no
// CRT beyond the basics.
#pragma once

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <string>

namespace ujwroot {

inline bool isFile(const std::wstring &p)
{
	const DWORD a = GetFileAttributesW(p.c_str());
	return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

inline std::wstring parentOf(const std::wstring &p)
{
	std::wstring s = p;
	while (!s.empty() && (s.back() == L'\\' || s.back() == L'/'))
		s.pop_back();
	const size_t cut = s.find_last_of(L"\\/");
	return cut == std::wstring::npos ? std::wstring() : s.substr(0, cut);
}

inline std::wstring envVar(const wchar_t *name)
{
	wchar_t buf[32768];
	const DWORD n = GetEnvironmentVariableW(name, buf, 32768);
	return n > 0 && n < 32768 ? std::wstring(buf, n) : std::wstring();
}

constexpr const wchar_t *kInstallMarker = L"ujwalam-install.json";
constexpr const wchar_t *kProgramDir = L"program";

// A one-folder install root (1.0.4 on): the setup's marker is there.
inline bool isSingleRoot(const std::wstring &dir)
{
	return !dir.empty() && isFile(dir + L"\\" + kInstallMarker);
}

// An install root of either layout: the marker, or current.txt (1.0.2/1.0.3 not yet changed).
inline bool isInstallRoot(const std::wstring &dir)
{
	return isSingleRoot(dir) || (!dir.empty() && isFile(dir + L"\\current.txt"));
}

// The install root of a program in dir: dir itself or its parent, whichever is an install root; empty when neither.
inline std::wstring installRootOf(const std::wstring &dir)
{
	if (isInstallRoot(dir))
		return dir;
	const std::wstring up = parentOf(dir);
	if (isInstallRoot(up))
		return up;
	return {};
}

// The data root for a program in dir: UJWALAM_DATA_ROOT; else <install root>\data; else %LOCALAPPDATA%\Ujwalam\data;
// empty when none can be named.
inline std::wstring dataRootFor(const std::wstring &dir)
{
	std::wstring r = envVar(L"UJWALAM_DATA_ROOT");
	if (!r.empty())
		return r;
	const std::wstring root = installRootOf(dir);
	if (!root.empty())
		return root + L"\\data";
	const std::wstring la = envVar(L"LOCALAPPDATA");
	return la.empty() ? std::wstring() : la + L"\\Ujwalam\\data";
}

} // namespace ujwroot
