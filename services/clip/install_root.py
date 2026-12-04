# SPDX-License-Identifier: GPL-3.0-or-later
"""Where an installed Ujwalam lives (Inno Setup installer, 2026-12-04). The one place in Python that knows it; the same
rules as services/common/install-root.mjs (JavaScript) and app/common/install_root.h (C++), keep them in step.

An install root holds current.txt, the version folders <root>\\<version>\\ and data\\. The user picks it in the
installer, which records it in HKCU\\...\\Uninstall\\<APP_ID>_is1, value InstallLocation (read here, never written).
%LOCALAPPDATA%\\Ujwalam is the old setup's root (1.0.1 and older). Stdlib only."""
from __future__ import annotations

import os

APP_ID = "{5846DED5-EBCD-485F-80F5-D54947A72EB1}"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall" + "\\" + APP_ID + "_is1"


def legacy_root(env=None):
    """%LOCALAPPDATA%\\Ujwalam, or None when LOCALAPPDATA is not set."""
    env = os.environ if env is None else env
    base = env.get("LOCALAPPDATA")
    return os.path.join(os.path.abspath(base), "Ujwalam") if base else None


def _read_registry():
    if os.name != "nt":
        return None
    import winreg  # noqa: PLC0415
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY, 0, winreg.KEY_READ) as k:
            v, _ = winreg.QueryValueEx(k, "InstallLocation")
    except OSError:
        return None
    return v if isinstance(v, str) else None


def registered_root(read=None):
    """The folder the Inno installer recorded (no trailing separator), or None."""
    try:
        v = (read or _read_registry)()
    except OSError:
        return None
    if not v:
        return None
    v = v.rstrip("\\/")
    return os.path.abspath(v) if os.path.isabs(v) else None


def install_roots(env=None, read=None):
    """Every root an installed Ujwalam may run from: the registered one, then the old default. Unique."""
    out = []
    for r in (registered_root(read), legacy_root(env)):
        if r and os.path.normcase(r) not in [os.path.normcase(o) for o in out]:
            out.append(r)
    return out


def root_of(path, roots):
    """The root of roots that contains path (by path, case-insensitive on Windows), or None."""
    if not path:
        return None
    p = os.path.normcase(os.path.abspath(path))
    for r in roots:
        if p.startswith(os.path.normcase(os.path.abspath(r)) + os.sep):
            return r
    return None
