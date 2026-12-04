# SPDX-License-Identifier: GPL-3.0-or-later
"""Where an installed Ujwalam lives (Inno Setup installer, 2026-12-04). The one place in Python that knows it; the same
rules as services/common/install-root.mjs (JavaScript) and app/common/install_root.h (C++), keep them in step.

An install root (from 1.0.4, D481: one folder, updated in place) holds ujwalam-install.json (INSTALL_MARKER), the
program in <root>\\program\\ and data\\. 1.0.2 and 1.0.3 used current.txt and version folders <root>\\<version>\\;
such a root is still found until a 1.0.4 setup has changed it. The user picks the root in the installer, which
records it in HKCU\\...\\Uninstall\\<APP_ID>_is1, value InstallLocation (read here, never written).
%LOCALAPPDATA%\\Ujwalam is the old setup's root (1.0.1 and older). Stdlib only."""
from __future__ import annotations

import os

APP_ID = "{5846DED5-EBCD-485F-80F5-D54947A72EB1}"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall" + "\\" + APP_ID + "_is1"
INSTALL_MARKER = "ujwalam-install.json"
PROGRAM_DIR = "program"


def layout_of(root, is_file=os.path.isfile):
    """'single' (ujwalam-install.json), 'versions' (current.txt, 1.0.2/1.0.3 not yet changed) or None. The marker
    wins when both are there."""
    if is_file(os.path.join(root, INSTALL_MARKER)):
        return "single"
    if is_file(os.path.join(root, "current.txt")):
        return "versions"
    return None


def install_root_of(build_dir, is_file=os.path.isfile):
    """The install root the build in build_dir sits in (its parent, when that is an install root), or None."""
    parent = os.path.dirname(os.path.abspath(build_dir))
    return parent if layout_of(parent, is_file) else None


def data_root_for(build_dir, env=None, is_file=os.path.isfile):
    """UJWALAM_DATA_ROOT; else <install root>\\data; else %LOCALAPPDATA%\\Ujwalam\\data; None when none can be named
    (services/common/install-root.mjs dataRootFor throws there)."""
    env = os.environ if env is None else env
    if env.get("UJWALAM_DATA_ROOT"):
        return os.path.abspath(env["UJWALAM_DATA_ROOT"])
    root = install_root_of(build_dir, is_file)
    if root:
        return os.path.join(root, "data")
    legacy = legacy_root(env)
    return os.path.join(legacy, "data") if legacy else None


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
