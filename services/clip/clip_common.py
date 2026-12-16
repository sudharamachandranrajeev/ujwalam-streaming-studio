# SPDX-License-Identifier: GPL-3.0-or-later
"""Shared helpers for the F6 post-stream clip pipeline (docs/plan/2026-11-03-f6-clip-pipeline-plan.md).

Stdlib only. Covers:
  - the feature flag gate (same rules as services/flags/index.mjs: an id missing from data/flags.json is off;
    <dataDir>/flags.local.json overrides the committed default; only booleans count),
  - data-dir resolution (--data-dir, else paths.event_core_data in data/profile.local.json),
  - ffmpeg / ffprobe lookup (explicit path, else PATH; never downloaded),
  - laptop budget: children at below-normal priority on Windows, ffmpeg threads capped,
  - output safety: never inside the clips corpus; inside the repository only when gitignored.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from typing import Any
from datetime import datetime, timedelta, timezone

if os.path.dirname(os.path.abspath(__file__)) not in sys.path:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import speed_stages  # noqa: E402 - speed stages (D462): data, estimates, job-object CPU cap
import install_root  # noqa: E402 - where the installed app lives (2026-12-04, Inno installer)

# No console window on Windows (D191): every subprocess call passes **NO_WINDOW.
NO_WINDOW: dict[str, Any] = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}

PARENT_PIPE_ENV = "UJWALAM_PARENT_PIPE"
_JOB = None  # the kill-on-close job of contain_children(); held (never closed) for the life of this process


def contain_children():
    """Windows (user 2026-11-09, D311 proposed): puts this process in a new job object that kills every member when
    its last handle closes. Children started from now on (ffmpeg) are members too, so however this process ends
    (finished, crashed, or killed by the launcher: a plain kill ends only this process) none of them runs on unseen.
    Returns True when the job is in place; False elsewhere or when Windows refused (the parent pipe still applies)."""
    global _JOB
    if os.name != "nt":
        return False
    if _JOB is not None:
        return True
    import ctypes
    job = kill_on_close_job(ctypes.WinDLL("kernel32").GetCurrentProcess())
    if job is None:
        return False
    _JOB = job
    return True


def _k32():
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    return k32


def kill_on_close_job(process_handle):
    """Windows: a new job object that kills every member when its last handle closes, with the process (a handle)
    in it; children it starts later are members too. Returns the job handle, or None elsewhere or when Windows
    refused. end_job() ends every member at once (the whole tree, also when the first process already exited)."""
    if os.name != "nt" or not process_handle:
        return None
    import ctypes
    from ctypes import wintypes
    from ctypes import wintypes

    class BASIC(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

    class IO(ctypes.Structure):
        _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOps", "WriteOps", "OtherOps", "ReadBytes", "WriteBytes", "OtherBytes")]

    class EXTENDED(ctypes.Structure):
        _fields_ = [("Basic", BASIC), ("Io", IO), ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    k32 = _k32()
    job = k32.CreateJobObjectW(None, None)
    if not job:
        return None
    info = EXTENDED()
    info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)) or \
            not k32.AssignProcessToJobObject(job, wintypes.HANDLE(int(process_handle))):  # 9: extended limits
        k32.CloseHandle(job)
        return None
    return job


def end_job_members(job):
    """End every process of a kill_on_close_job() job now; the job stays open. No-op for None."""
    if job is not None:
        _k32().TerminateJobObject(job, 1)


def end_job(job):
    """End every process of a kill_on_close_job() job and close it. No-op for None."""
    if job is None:
        return
    k32 = _k32()
    k32.TerminateJobObject(job, 1)
    k32.CloseHandle(job)


def end_own_tree(pid=None, run=None):
    """Ends this process and every process it started (ffmpeg, workers). Windows: taskkill /T /F from System32, no
    console window (D191); elsewhere SIGKILL to the process. Never returns when it works."""
    pid = os.getpid() if pid is None else pid
    try:
        if os.name == "nt":
            root = os.environ.get("SystemRoot", "")
            exe = os.path.join(root, "System32", "taskkill.exe") if root else ""
            if exe and os.path.isfile(exe):
                (run or subprocess.run)([exe, "/T", "/F", "/PID", str(pid)], capture_output=True, timeout=15, **NO_WINDOW)
    finally:
        # Always: taskkill missing, timing out or failing must not leave the job running unseen. The kill-on-close
        # job (contain_children) then ends ffmpeg with us.
        os._exit(1)


def _take_stdin_pipe():
    """The watcher's own copy of the parent pipe; fd 0 (and the Windows standard input handle) become NUL.
    Windows: a blocking read on a synchronous pipe blocks every other call on that handle, and subprocess duplicates
    the standard input handle for each child it starts. With the watcher reading stdin, the first ffprobe/ffmpeg
    start hung forever (2026-11-10: live-review stuck 38+ min before its first frame). The copy is not inheritable,
    so children never see the pipe."""
    fd = os.dup(0)
    nul = os.open(os.devnull, os.O_RDONLY)
    try:
        os.dup2(nul, 0)
    finally:
        os.close(nul)
    try:
        sys.stdin = open(os.devnull, encoding="utf-8")
    except OSError:
        pass
    return os.fdopen(fd, "rb", buffering=0)


def end_tree_when_parent_gone(env=None, stdin=None, on_gone=None):
    """Parent pipe (D234; user 2026-11-09, D311 proposed): with UJWALAM_PARENT_PIPE=1 the launcher holds our stdin as
    a pipe. End-of-file means Ujwalam is gone (closed, crashed or hard-killed); the clip job then ends itself and its
    ffmpeg children, so nothing runs on unseen. Returns the watcher thread, or None without the env marker."""
    import threading
    if (env if env is not None else os.environ).get(PARENT_PIPE_ENV) != "1":
        return None
    src = stdin if stdin is not None else _take_stdin_pipe()
    gone = on_gone or end_own_tree

    def read():
        try:
            while src.read(64):
                pass
        except (OSError, ValueError):
            pass
        gone()

    t = threading.Thread(target=read, name="parent-pipe", daemon=True)
    t.start()
    return t

_HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.normpath(os.path.join(_HERE, "..", ".."))
FLAGS_FILE = os.path.join(REPO_ROOT, "data", "flags.json")
CLIP_DATA = os.path.join(REPO_ROOT, "data", "clip")
PROFILE_FILE = os.path.join(REPO_ROOT, "data", "profile.local.json")
FLAG_ID = re.compile(r"^[a-z][a-z0-9-]{0,47}$")
FLAG = "clip-pipeline"
LOCAL_FLAGS = "flags.local.json"

# Laptop budget (user instruction 2026-10-27): about 4 threads, below-normal priority, one heavy job at a time.
FFMPEG_THREADS = 4

EXIT_FLAG_OFF = 3
EXIT_ON_AIR = 4  # a job stopped because a stream or recording started (or that could not be told): run it again later
EXIT_NOT_STARTED = 5  # a job could not start its child safely (NO_JOB_RC): nothing written, run it again later


def synth_bed(music):
    """D476: True for a render record of the made-here synth bed (reel_music RP3 beds, scene_music theme loops):
    source "made-here" without a generator (an ACE-Step track carries generator "ace-step-1.5" and stays allowed), or
    the oldest RP3 shape (no source, a seed, no track). That bed is never rendered again in any clip; posting still
    reads old records that name it (clip_publish.music_provenance)."""
    if not isinstance(music, dict):
        return False
    src = music.get("source")
    return (src == "made-here" and not music.get("generator")) or (src is None and "track" not in music
                                                                    and "seed" in music)


class ClipError(Exception):
    """A user-facing failure (bad input, missing tool). The CLI prints the message and exits 1."""


# ---------------------------------------------------------------- json

def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        raise ClipError(f"missing file: {os.path.basename(path)}") from None
    except ValueError:
        raise ClipError(f"not valid JSON: {os.path.basename(path)}") from None


def write_json_atomic(path, obj):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def load_config(name, path=None):
    """Loads data/clip/<name>.json (or an explicit path)."""
    return load_json(path or os.path.join(CLIP_DATA, f"{name}.json"))


# ---------------------------------------------------------------- flags

def flag_definitions(defs_file=FLAGS_FILE):
    j = load_json(defs_file)
    if not isinstance(j, dict) or not isinstance(j.get("flags"), list):
        raise ClipError("flags: bad definitions file")
    out = {}
    for f in j["flags"]:
        if not isinstance(f, dict) or not isinstance(f.get("id"), str) or not FLAG_ID.match(f["id"]):
            raise ClipError("flags: bad id")
        if not isinstance(f.get("default"), bool):
            raise ClipError(f"flags: bad entry {f['id']}")
        out[f["id"]] = f["default"]
    return out


def setting_flags(defs_file=FLAGS_FILE):
    """The ids marked "setting": true in data/flags.json (finished features with a Settings toggle, 2026-11-26)."""
    j = load_json(defs_file)
    fl = j.get("flags") if isinstance(j, dict) else None
    return {f["id"] for f in (fl or []) if isinstance(f, dict) and f.get("setting") is True and isinstance(f.get("id"), str)}


SETTINGS_FILE = "settings.json"
CLIP_MODES = ("ask", "after", "while", "off")
WORKER_FILE = os.path.join("clips", "live-worker.json")
WORKER_FRESH_SEC = 30.0


def clip_settings(data_dir):
    """The user's clip choices from <data>/settings.json (D284): {"recording": mode, "live": mode}; "ask" when unset."""
    out = {"recording": "ask", "live": "ask"}
    if not data_dir:
        return out
    try:
        j = load_json(os.path.join(data_dir, SETTINGS_FILE))
    except (OSError, ClipError):
        return out
    c = j.get("clips") if isinstance(j, dict) else None
    if isinstance(c, dict):
        for k in out:
            if c.get(k) in CLIP_MODES:
                out[k] = c[k]
    return out


MATCH_GATE_DEFAULTS = {"top3": True, "minKills": None}
MIN_KILLS_RANGE = (1, 200)


def match_gate_settings(data_dir):
    """The match gate (D286 proposed) from <data>/settings.json clips.matchGate: {"top3": bool, "minKills": int 1..200
    or None}. Missing or invalid values fall back to the defaults (top3 on, kills rule off), as user-settings.mjs."""
    out = dict(MATCH_GATE_DEFAULTS)
    if not data_dir:
        return out
    try:
        j = load_json(os.path.join(data_dir, SETTINGS_FILE))
    except (OSError, ClipError):
        return out
    c = j.get("clips") if isinstance(j, dict) else None
    g = c.get("matchGate") if isinstance(c, dict) else None
    if not isinstance(g, dict):
        return out
    if isinstance(g.get("top3"), bool):
        out["top3"] = g["top3"]
    k = g.get("minKills")
    if k is None or (isinstance(k, int) and not isinstance(k, bool) and MIN_KILLS_RANGE[0] <= k <= MIN_KILLS_RANGE[1]):
        out["minKills"] = k
    return out


PROGRESS_PREFIX = "ujwalam-progress "
# publish writes one line when it starts and none while it works (unmeasured: the studio's stall warning does not count
# its silence; services/studio-ui/record-clips.mjs STAGE_TEXT, 2026-11-10). The kill montage step writes one line per
# reel (done = reels finished, total = reels planned) since 2026-12-06 and is measured (a BeatDrop montage is one
# reel: unmeasured).
PROGRESS_STAGES = ("detect", "candidates", "render", "validate", "review", "gate", "publish", "montage", "long",
                   "moments")  # long: D406; moments: the BeatDrop moment finder (moments.py, D502)


SAFEPOINT_PREFIX = "ujwalam-safepoint "
SAFEPOINT_STAGES = ("detect", "render", "review", "long", "montage")  # montage: after a reel's done-row (2026-12-06)


def safepoint_line(stage, done):
    """D442 (Codex review): the job may be ended here and a re-run keeps what is done so far. Printed only AFTER the
    work's durable record is committed (detect checkpoint, a clip's done-row manifest, a long-video part manifest);
    the studio pauses a job only on this line, never on a progress line.
    ujwalam-safepoint {"stage":"<stage>","done":<int>}"""
    if stage not in SAFEPOINT_STAGES:
        raise ValueError(f"unknown safe point stage {stage}")
    print(SAFEPOINT_PREFIX + json.dumps({"stage": stage, "done": int(done)}, separators=(",", ":")), file=sys.stderr,
          flush=True)


# D502: the job watchdog's retry after a stall (the studio sets it): CPU decode, CPU encoder. The argv stays the same,
# so the resume keys (which name the requested encoder) still match the finished rows.
SAFE_PATH_ENV = "UJWALAM_SAFE_PATH"
# D502: what a progress count counts when it is not the stage's usual unit (the studio's allowlist, record-clips.mjs)
PROGRESS_UNITS = ("frame", "clip", "reel", "second", "file", "match", "step", "part")


def safe_path():
    """True in the watchdog's retry run (UJWALAM_SAFE_PATH=1): GPU decode and encode are not used."""
    return os.environ.get(SAFE_PATH_ENV) == "1"


def progress_line(stage, done, total, note="", unit=None, beat=False):
    """One progress line for the UI (contract shared with the studio): on stderr,
    ujwalam-progress {"stage":"<stage>","done":<int>,"total":<int>,"note":"<short plain text, no names>"[,"unit":"<unit>"][,"beat":true]}
    unit (D502): what done/total count when it is not the stage's usual unit (e.g. seconds of one reel).
    total 0 (D532): the step has started and how much work it has is not known yet (never a made-up "0 of 1").
    beat (D532): a heartbeat (run_tool): the job is alive, but no new work is done; the studio keeps "Last progress"
    at the last real line and only the stall watchdog counts it."""
    if stage not in PROGRESS_STAGES:
        raise ValueError(f"unknown progress stage {stage}")
    if unit is not None and unit not in PROGRESS_UNITS:
        raise ValueError(f"unknown progress unit {unit}")
    note = " ".join(str(note or "").split())[:120]
    row = {"stage": stage, "done": int(done), "total": int(total), "note": note}
    if unit:
        row["unit"] = unit
    line = PROGRESS_PREFIX + json.dumps(dict(row, beat=True) if beat else row, separators=(",", ":"), ensure_ascii=True)
    print(line, file=sys.stderr, flush=True)
    _LAST_PROGRESS.clear()
    _LAST_PROGRESS.update(row)
    return line


class Steps:
    """D532: a job's own named steps as progress lines (unit "step"), so a job that plans for minutes before its render
    says what it does: done = the steps finished before this one, total = all of them, note = the step's plain words
    and, while it works, what it has done so far ("Planning the cuts: brightness check 37"). detail() lines are new
    work (each names a count that rose) and are sent at most every `every_sec` (force=True: always). Created once per
    job; the newest one is the one step_detail() reports to (a module deep inside the step needs no handle)."""

    def __init__(self, stage, steps, every_sec=2.0, clock=None):
        if stage not in PROGRESS_STAGES:
            raise ValueError(f"unknown progress stage {stage}")
        self.stage, self.keys, self.words = stage, [k for k, _ in steps], dict(steps)
        self.every, self.clock = float(every_sec), clock or time.monotonic
        self.key, self.last_at, self.step_at = None, None, None
        global _STEPS_NOW
        _STEPS_NOW = self

    def go(self, key, detail=""):
        """Step `key` starts (or starts again): its progress line now. The step it ends gets a plain timing line in
        the job's log (how long it took, with the time), so each step's duration is known after the run."""
        if key not in self.words:
            raise ValueError(f"unknown step {key}")
        if key != self.key:
            now = self.clock()
            if self.key is not None:
                sec = int(max(0.0, now - self.step_at))
                at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                print(f'clipper: step "{self.words[self.key]}" took {sec // 60} min {sec % 60} s (ended {at})', file=sys.stderr, flush=True)
            self.step_at = now
        self.key = key
        return self._emit(detail)

    def detail(self, text, force=False):
        """What the current step has done so far (throttled); None when nothing was sent."""
        if self.key is None:
            return None
        if not force and self.last_at is not None and self.clock() - self.last_at < self.every:
            return None
        return self._emit(text)

    def note(self, detail=""):
        words = self.words.get(self.key, "")
        return f"{words}: {detail}" if detail and words else (words or str(detail or ""))

    def close(self):
        global _STEPS_NOW
        if _STEPS_NOW is self:
            _STEPS_NOW = None

    def _emit(self, detail):
        self.last_at = self.clock()
        return progress_line(self.stage, self.keys.index(self.key), len(self.keys), self.note(detail), unit="step")


class _NoSteps:
    """current_steps() when the job has none (a test or another caller): every call does nothing."""
    key = None

    def go(self, key, detail=""):
        return None

    def detail(self, text, force=False):
        return None

    def note(self, detail=""):
        return str(detail or "")

    def close(self):
        return None


_STEPS_NOW = None


def current_steps():
    """The job's Steps (D532), or a stand-in that does nothing."""
    return _STEPS_NOW or _NoSteps()


def step_detail(text, force=False):
    """D532: what the current step has done so far, from deep inside it (a probe, a scan piece); throttled."""
    return current_steps().detail(text, force=force)


# D502 review 3: a child that runs for minutes without its own progress (smooth slow motion, music, loudness, speech)
# still shows it is working: run_tool repeats the step's last progress line with what it is doing and the minutes so
# far, but only while the child is alive and its processor time keeps rising (real work, never a bare timer).
_LAST_PROGRESS = {}
_DOING = []
HEARTBEAT_SEC = 60.0
# A run_tool child's first STARTUP_CPU_SEC processor seconds are its start-up (loading its program), never heartbeat
# work. Counted in processor time, not wall time: on a busy PC a start-up takes longer on the clock but about the same
# processor time (a bare Python child: 0.03 s, measured 2026-12-14), so a slow start is never taken for work (D530).
STARTUP_CPU_SEC = 1.0


class doing:  # noqa: N801  (used as `with doing("Smoothing slow motion: span 2 of 3"):`)
    """What the next run_tool children do, in plain words (the heartbeat's note)."""

    def __init__(self, text):
        self.text = " ".join(str(text or "").split())[:90]

    def __enter__(self):
        _DOING.append(self.text)
        return self

    def __exit__(self, *exc):
        if _DOING:
            _DOING.pop()
        return False


def heartbeat_line(started, now):
    """The heartbeat progress line (the last one's stage and count, a note saying what runs and for how long), or
    None when no step has shown progress yet."""
    last = dict(_LAST_PROGRESS)
    if not last.get("stage"):
        return None
    what = _DOING[-1] if _DOING else (last.get("note") or "Working")
    mins = int(max(0.0, now - started) // 60)
    note = f"{what}, {mins} min so far" if mins else f"{what}, under a minute so far"
    # D532: marked as a heartbeat: alive, not new work (the studio's "Last progress" stays at the last real line)
    line = progress_line(last["stage"], last["done"], last["total"], note, unit=last.get("unit"), beat=True)
    _LAST_PROGRESS["note"] = last.get("note", "")  # the step's own note stays the base of the next heartbeat
    return line


def child_cpu_sec(job, pid):
    """Processor seconds of a run_tool child (its whole job on Windows), or None when unknown."""
    if os.name == "nt":
        s = speed_stages.job_stats(job)
        return None if s is None else s["cpuSec"]
    try:
        with open(f"/proc/{int(pid)}/stat", encoding="ascii") as f:
            parts = f.read().rsplit(")", 1)[1].split()
        return (int(parts[11]) + int(parts[12])) / float(os.sysconf("SC_CLK_TCK"))
    except (OSError, ValueError, IndexError):
        return None


WARN_PREFIX = "ujwalam-warn "


def warn_line(code, reason):
    """D502: a backup method was used (CPU encoder after the GPU one failed, repeated frames after smooth slow motion
    failed, ...). Never silent: one line on stderr the studio shows on the task ("Made with the slower backup method:
    <reason>"). ujwalam-warn {"code":"<id>","reason":"<short plain text, no names or paths>"}"""
    reason = " ".join(str(reason or "").split())[:140]
    line = WARN_PREFIX + json.dumps({"code": str(code)[:32], "reason": reason}, separators=(",", ":"), ensure_ascii=True)
    print(line, file=sys.stderr, flush=True)
    return line


def clips_allowed(data_dir):
    """The clipper may run when the developer flag is on or the user chose any clip mode other than off (D284)."""
    return flag_on(data_dir, FLAG) or any(v != "off" for v in clip_settings(data_dir).values())


def worker_wanted(data_dir, now=None):
    """True while the launcher asks the live clipper to watch (the user chose "while recording" or "while live" and
    that is happening now): <data>/clips/live-worker.json {"on": true, "atMs": ...}, ignored when older than 30 s."""
    try:
        j = load_json(os.path.join(data_dir, WORKER_FILE))
    except (OSError, ClipError):
        return False
    if not isinstance(j, dict) or j.get("on") is not True or not isinstance(j.get("atMs"), (int, float)):
        return False
    now = time.time() if now is None else now
    return abs(now - j["atMs"] / 1000.0) <= WORKER_FRESH_SEC


def flag_on(data_dir, flag_id=FLAG, defs_file=FLAGS_FILE):
    """True when the flag is on: the local override if it is a boolean, else the committed default."""
    defs = flag_definitions(defs_file)
    if flag_id not in defs:
        return False
    if data_dir and flag_id in setting_flags(defs_file):
        # 2026-11-26: a finished feature with a Settings toggle: <data>/settings.json features.<id> first (same order as
        # services/flags/index.mjs isOn: settings, then the old flags.local.json value, then the default)
        try:
            s = load_json(os.path.join(data_dir, SETTINGS_FILE))
        except (OSError, ClipError):
            s = None
        f = s.get("features") if isinstance(s, dict) else None
        v = f.get(flag_id) if isinstance(f, dict) else None
        if isinstance(v, bool):
            return v
    if data_dir:
        try:
            j = load_json(os.path.join(data_dir, LOCAL_FLAGS))
        except (OSError, ClipError):
            j = None
        v = j.get("flags", {}).get(flag_id) if isinstance(j, dict) and isinstance(j.get("flags"), dict) else None
        if isinstance(v, bool):
            return v
    return defs[flag_id]


def resolve_data_dir(arg=None, profile=PROFILE_FILE):
    """--data-dir, else paths.event_core_data from the local profile (the studio and event core share it)."""
    if arg:
        return os.path.abspath(arg)
    try:
        v = load_json(profile).get("paths", {}).get("event_core_data")
    except (OSError, ClipError, AttributeError):
        v = None
    if isinstance(v, str) and v and not (v.startswith("<") and v.endswith(">")):
        return os.path.abspath(os.path.join(REPO_ROOT, v))
    return None


def corpus_dir(profile=PROFILE_FILE):
    try:
        v = load_json(profile).get("paths", {}).get("clips_corpus")
    except (OSError, ClipError, AttributeError):
        return None
    if isinstance(v, str) and v and not (v.startswith("<") and v.endswith(">")):
        return v
    return None


# ---------------------------------------------------------------- safety

def _real(p):
    return os.path.normcase(os.path.realpath(os.path.abspath(p)))


def is_inside(path, root):
    return bool(root) and (_real(path) + os.sep).startswith(_real(root) + os.sep)


def check_out_dir(path, corpus=None):
    """The output folder must not be inside the clips corpus; inside the repository it must be gitignored
    (clips are media and captions hold speech)."""
    if is_inside(path, corpus) or (corpus and _real(path) == _real(corpus)):
        raise ClipError("refusing to write inside the clips corpus")
    if is_inside(path, REPO_ROOT) or _real(path) == _real(REPO_ROOT):
        probe = os.path.join(path, "probe.mp4.txt")
        r = subprocess.run(["git", "-C", REPO_ROOT, "check-ignore", "-q", probe], capture_output=True, **NO_WINDOW)
        if r.returncode != 0:
            raise ClipError("refusing: the output folder is inside the repository and not gitignored")


# ---------------------------------------------------------------- tools

def find_tool(name, explicit=None):
    """Explicit path, else PATH. Returns an absolute path or raises ClipError. Never downloads."""
    if explicit:
        if os.path.isfile(explicit):
            return os.path.abspath(explicit)
        raise ClipError(f"{name} not found at the given path")
    p = shutil.which(name)
    if not p:
        raise ClipError(f"{name} not found on PATH (pass --{name})")
    return p


def child_kwargs(creationflags=0):
    """subprocess kwargs: below-normal priority on Windows (never competes with the stream or the user's clicks)."""
    if os.name == "nt":
        return {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS | creationflags}
    return {}


PROCESS_MODE_BACKGROUND_BEGIN = 0x00100000


def lower_own_priority(background_io=False):
    """Below-normal CPU priority. background_io=True (post-stream jobs only, 2026-11-26: the user's clicks come first)
    also enters Windows background mode: low disk and memory priority, so a clip job never makes the studio stutter.
    The live clipper does not use it (it must keep up with the stream)."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        k = ctypes.windll.kernel32
        k.GetCurrentProcess.restype = wintypes.HANDLE
        k.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k.SetPriorityClass(k.GetCurrentProcess(), subprocess.BELOW_NORMAL_PRIORITY_CLASS)
        if background_io:
            k.SetPriorityClass(k.GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN)
    else:
        try:
            os.nice(10)
        except OSError:
            pass


STALLED_RC = -2  # run_tool(watch=...): the child wrote nothing for stall_sec and was stopped
STOPPED_RC = -3  # run_tool(stop=...): stop() said stop (a stream or recording started); the child was stopped
NO_JOB_RC = -4  # run_tool: Windows refused the child's kill-on-close job (or it could not resume); nothing was run
_CREATE_SUSPENDED = 0x00000004


def _resume(process_handle):
    """Resumes a process started with CREATE_SUSPENDED (all its threads; ntdll NtResumeProcess). -> True on success."""
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415
    nt = ctypes.WinDLL("ntdll")
    nt.NtResumeProcess.argtypes = [wintypes.HANDLE]
    nt.NtResumeProcess.restype = ctypes.c_long
    return nt.NtResumeProcess(wintypes.HANDLE(int(process_handle))) == 0


def _suspend(process_handle):
    """Suspends every thread of a process (ntdll NtSuspendProcess). -> True on success. Pacing only (2026-11-27)."""
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415
    nt = ctypes.WinDLL("ntdll")
    nt.NtSuspendProcess.argtypes = [wintypes.HANDLE]
    nt.NtSuspendProcess.restype = ctypes.c_long
    return nt.NtSuspendProcess(wintypes.HANDLE(int(process_handle))) == 0


# ---------------------------------------------------------------- pacing (2026-11-27, docs/plan/2026-11-27-background-job-pacing.md)
# Post-stream clip children give the PC back to the user. Since D462 the speed comes from the user's stage in
# data/clip/speed-stages.json (services/clip/speed_stages.py, PaceGate below); the old pacing.json duty cycle and
# choose_pace were removed 2026-11-30 with the user's yes. The live clipper never calls enable_pacing, so it is never
# paced.

PACE_PREFIX = "ujwalam-pace "
PACES = ("full", "gentle", "hold-fullscreen", "hold-presentation", "hold-busy", "hold-battery")
_QUNS = {2: "busy", 3: "fullscreen", 4: "presentation"}  # SHQueryUserNotificationState: BUSY, RUNNING_D3D_FULL_SCREEN, PRESENTATION_MODE


def read_user_signals():
    """The user's state from three cheap Win32 calls (no process, no WMI). Anything that fails is None."""
    out = {"idleSec": None, "state": None, "onBattery": None, "batteryPercent": None}
    if os.name != "nt":
        return out
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class LASTINPUTINFO(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]

    class SYSTEM_POWER_STATUS(ctypes.Structure):
        _fields_ = [("ACLineStatus", ctypes.c_ubyte), ("BatteryFlag", ctypes.c_ubyte), ("BatteryLifePercent", ctypes.c_ubyte),
                    ("SystemStatusFlag", ctypes.c_ubyte), ("BatteryLifeTime", wintypes.DWORD), ("BatteryFullLifeTime", wintypes.DWORD)]
    try:
        lii = LASTINPUTINFO(ctypes.sizeof(LASTINPUTINFO), 0)
        u = ctypes.windll.user32
        if u.GetLastInputInfo(ctypes.byref(lii)):
            k = ctypes.windll.kernel32
            k.GetTickCount.restype = wintypes.DWORD
            out["idleSec"] = ((k.GetTickCount() - lii.dwTime) & 0xFFFFFFFF) / 1000.0
    except (OSError, AttributeError):
        pass
    try:
        q = ctypes.c_int(0)
        if ctypes.windll.shell32.SHQueryUserNotificationState(ctypes.byref(q)) == 0:
            out["state"] = _QUNS.get(q.value)
    except (OSError, AttributeError):
        pass
    if out["state"] in ("busy", "fullscreen"):  # D532: which program covers the screen, and is it a game
        out["app"], out["appKind"] = fullscreen_kind()
    try:
        ps = SYSTEM_POWER_STATUS()
        if ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(ps)):
            out["onBattery"] = {0: True, 1: False}.get(ps.ACLineStatus)
            out["batteryPercent"] = None if ps.BatteryLifePercent == 255 else int(ps.BatteryLifePercent)
    except (OSError, AttributeError):
        pass
    return out


# D532 (user decision 2026-12-14, "Games only"): Windows says "busy" (QUNS 2) for any full-screen window, a video
# player as much as a game. Only a game slows clip work, so the full-screen window's program is found and classed by
# data/clip/fullscreen-apps.json, else by its use of the GPU's 3D engine (speed_stages.classify_app).
_FS_SKIP_CLASSES = {"Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"}
_FS_CACHE = {"pid": None, "at": 0.0, "app": None, "kind": None}
FS_RECHECK_SEC = 30.0  # one program's class is kept this long (the GPU sample takes half a second)


def fullscreen_window():
    """(pid, program file name in lower case) of the window that covers a whole screen: the foreground window when it
    does, else the top-most visible one that does. (None, None) when there is none or it cannot be read."""
    if os.name != "nt":
        return None, None
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class MONITORINFO(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT), ("rcWork", wintypes.RECT), ("dwFlags", wintypes.DWORD)]
    u = ctypes.windll.user32
    u.GetForegroundWindow.restype = wintypes.HWND
    u.MonitorFromWindow.restype = wintypes.HMONITOR
    u.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]

    def covers(h):
        if not h or not u.IsWindowVisible(h) or u.IsIconic(h):
            return False
        name = ctypes.create_unicode_buffer(64)
        u.GetClassNameW(h, name, 64)
        if name.value in _FS_SKIP_CLASSES:
            return False
        cloaked = wintypes.DWORD(0)  # DWMWA_CLOAKED: a hidden store app window or one on another desktop
        try:
            if ctypes.windll.dwmapi.DwmGetWindowAttribute(h, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked)) == 0 and cloaked.value:
                return False
        except OSError:
            pass
        r, mi = wintypes.RECT(), MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        mon = u.MonitorFromWindow(h, 0)  # MONITOR_DEFAULTTONULL
        if not mon or not u.GetWindowRect(h, ctypes.byref(r)) or not u.GetMonitorInfoW(mon, ctypes.byref(mi)):
            return False
        m = mi.rcMonitor
        return r.left <= m.left and r.top <= m.top and r.right >= m.right and r.bottom >= m.bottom

    found = []
    fg = u.GetForegroundWindow()
    if covers(fg):
        found.append(fg)
    else:
        proto = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def each(h, _l):
            if covers(h):
                found.append(h)
                return False  # top-most first: the first one is the one on top
            return True
        u.EnumWindows(proto(each), 0)
    if not found:
        return None, None
    pid = wintypes.DWORD(0)
    u.GetWindowThreadProcessId(found[0], ctypes.byref(pid))
    return (pid.value or None), process_name(pid.value)


def process_name(pid):
    """A process's program file name in lower case ("player.exe"), or None."""
    if os.name != "nt" or not pid:
        return None
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415
    k = ctypes.windll.kernel32
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None
    try:
        buf, n = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
        if not k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
            return None
        return os.path.basename(buf.value).lower() or None
    finally:
        k.CloseHandle(h)


def gpu3d_percent(pid, sample_sec=0.5):
    """How busy the GPU's 3D engines are for one process, in percent (the Windows "GPU Engine" counters, summed over
    its engtype_3D instances over sample_sec), or None when it cannot be read."""
    if os.name != "nt" or not pid:
        return None
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class FMT(ctypes.Structure):
        _fields_ = [("CStatus", wintypes.DWORD), ("doubleValue", ctypes.c_double)]

    class ITEM(ctypes.Structure):
        _fields_ = [("szName", wintypes.LPWSTR), ("FmtValue", FMT)]
    pdh = ctypes.windll.pdh
    q, c = wintypes.HANDLE(), wintypes.HANDLE()
    if pdh.PdhOpenQueryW(None, None, ctypes.byref(q)) != 0:
        return None
    try:
        if pdh.PdhAddEnglishCounterW(q, "\\GPU Engine(*)\\Utilization Percentage", None, ctypes.byref(c)) != 0:
            return None
        if pdh.PdhCollectQueryData(q) != 0:
            return None
        time.sleep(sample_sec)
        if pdh.PdhCollectQueryData(q) != 0:
            return None
        size, count = wintypes.DWORD(0), wintypes.DWORD(0)
        pdh.PdhGetFormattedCounterArrayW(c, 0x200, ctypes.byref(size), ctypes.byref(count), None)  # PDH_FMT_DOUBLE
        if not size.value:
            return None
        buf = (ctypes.c_byte * size.value)()
        if pdh.PdhGetFormattedCounterArrayW(c, 0x200, ctypes.byref(size), ctypes.byref(count), buf) != 0:
            return None
        items = ctypes.cast(buf, ctypes.POINTER(ITEM))
        tag, total = f"pid_{int(pid)}_", 0.0
        for i in range(count.value):
            name = items[i].szName or ""
            if name.startswith(tag) and name.endswith("engtype_3D") and items[i].FmtValue.CStatus in (0, 1):
                total += items[i].FmtValue.doubleValue
        return round(total, 1)
    except OSError:
        return None
    finally:
        pdh.PdhCloseQuery(q)


def fullscreen_kind(now=None, find=None, gpu=None, apps=None):
    """(program, "game" | "app") of the full-screen window, or (None, None) when none is found. find/gpu/apps:
    stand-ins (tests). A program keeps its class for FS_RECHECK_SEC (the GPU check takes a sample)."""
    now = time.monotonic() if now is None else now
    pid, app = (find or fullscreen_window)()
    if not pid or not app:
        return None, None
    if _FS_CACHE["pid"] == pid and _FS_CACHE["app"] == app and now - _FS_CACHE["at"] < FS_RECHECK_SEC:
        return app, _FS_CACHE["kind"]
    lists = apps if apps is not None else speed_stages.load_fullscreen_apps()
    known = speed_stages.classify_app(app, None, lists, known_only=True)
    kind = known or speed_stages.classify_app(app, (gpu or gpu3d_percent)(pid), lists)
    _FS_CACHE.update(pid=pid, app=app, at=now, kind=kind)
    return app, kind


JOB_OPTIONS_ENV = "UJWALAM_JOB_OPTIONS"
_LAST_OPTIONS = {"quality": speed_stages.DEFAULT_QUALITY, "heavyWaitSec": 0}


def job_options(path=None):
    """This job's video quality (D502 Part 2), written by the launcher in the file named by UJWALAM_JOB_OPTIONS:
    {"quality": standard|high|best}. Migrates older fast/balanced values cleanly. Read from the file each time (a few
    bytes; no (mtime, size) cache). A missing, partial or unreadable file keeps the last good value; never an error."""
    path = path or os.environ.get(JOB_OPTIONS_ENV)
    if not path:
        return {"quality": speed_stages.DEFAULT_QUALITY, "heavyWaitSec": 0}
    try:
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError):
        return dict(_LAST_OPTIONS)
    if isinstance(j, dict) and j.get("quality") in speed_stages.QUALITY_MIGRATION:
        _LAST_OPTIONS["quality"] = speed_stages.migrate_quality(j["quality"])
    # D531: how long a detector pass of this job may wait for the heavy job lock (0..2 h; anything else: no wait)
    w = j.get("heavyWaitSec") if isinstance(j, dict) else None
    if isinstance(w, (int, float)) and not isinstance(w, bool) and 0 <= w <= 7200:
        _LAST_OPTIONS["heavyWaitSec"] = float(w)
    return dict(_LAST_OPTIONS)


class PaceGate:
    """Speed stage and running-time clock for one child (D462, D502 Part 2).
    step(now) -> True when the child should be suspended now (Paused or a hold); otherwise `percent` is the CPU hard
    cap to set on its job (speed_stages.set_cpu_cap). The caller suspends/resumes and then calls set_suspended(flag,
    now). run_time(now) counts only time the child was not suspended (the stall watchdog and the timeout use it, so a
    held child is never killed as hung). pacing: {"cfg": speed stages, "speed", "gaming", "read", "data_dir"?,
    "read_speed"?}; `offset` is the reserved-room watcher's steps below the chosen stage. On every step, when data_dir
    or read_speed is given, clips.speed is re-read so a universal speed change takes effect live on running jobs."""

    def __init__(self, pacing, t0=0.0, cores=None):
        self.cfg, self.read_signals = pacing["cfg"], pacing.get("read") or read_user_signals
        self.speed = pacing.get("speed") or self.cfg["defaultStage"]
        self.gaming = pacing.get("gaming") or self.cfg["defaultGamingStage"]
        self.data_dir = pacing.get("data_dir")
        self.read_speed = pacing.get("read_speed")
        self.max_speed = self.speed if pacing.get("retried") else None  # memory-limit retry: never speed back up above slower
        self.cores = cores or os.cpu_count() or 1
        self.t0, self.suspended, self.susp_since, self.susp_total = t0, False, None, 0.0
        self.pace, self.chosen, self.percent, self.offset, self.app = None, None, None, 0, None

    def run_time(self, now):
        held = (now - self.susp_since) if self.suspended and self.susp_since is not None else 0.0
        return now - self.t0 - self.susp_total - held

    def set_suspended(self, flag, now):
        if flag and not self.suspended:
            self.suspended, self.susp_since = True, now
        elif not flag and self.suspended:
            self.susp_total += now - self.susp_since
            self.suspended, self.susp_since = False, None

    def _refresh_speed(self):
        live = None
        if self.read_speed is not None:
            try:
                live = speed_stages.migrate_speed(self.cfg, self.read_speed())
            except Exception:  # noqa: BLE001
                live = None
        elif self.data_dir:
            live = speed_stages.read_speed_live(self.cfg, self.data_dir, self.speed)
        if live is None:
            return
        if self.max_speed is not None and speed_stages.stage_index(self.cfg, live) > speed_stages.stage_index(self.cfg, self.max_speed):
            self.speed = self.max_speed
        else:
            self.speed = live

    def step(self, now=None):
        self._refresh_speed()
        self.app = None
        try:
            sg = self.read_signals()
            chosen = speed_stages.choose_stage(sg, self.cfg, self.speed, self.gaming)
            # D532: the game that set the gaming speed (or its hold) is named on the task ("Gentle: a game is full
            # screen (<program>)")
            if chosen in (self.gaming, "hold-fullscreen") and speed_stages.fullscreen_game(sg):
                self.app = str(sg.get("app") or "")[:60] or None
        except Exception:  # noqa: BLE001 - a signal that cannot be read never stops the job; it is treated as a full screen game: the gaming speed
            st = speed_stages.stage_by_id(self.cfg, self.gaming)
            chosen = self.gaming if st and st["cpuPercent"] > 0 else "hold-paused"
        self.chosen = chosen
        if chosen in speed_stages.HOLDS:
            self.pace, self.percent = chosen, 0.0
            return True
        self.pace = speed_stages.step_down(self.cfg, chosen, -self.offset) if self.offset else chosen
        self.percent = speed_stages.effective_percent(self.cfg, self.pace, self.cores)
        return False

    def next_wake(self, now):  # no duty cycle any more (kept for the run_tool loop)
        return None


_PACING = None  # {"cfg", "speed", "gaming"} while enabled (enable_pacing), else None
_LAST_PACE = None  # the last pace line written (one ujwalam-pace line per change, not per child)
_RUN_STATS = {"cpuSec": 0.0, "peakPrivateMB": 0.0, "diskMB": 0.0, "t0": None}  # this clipper run's children


def pacing_on(data_dir):
    """The old "Go easy while I use the PC" switch (clips.goEasy, 2026-11-27). Superseded by the speed stages (D462):
    kept for old settings files; enable_pacing no longer reads it."""
    if not data_dir:
        return True
    try:
        j = load_json(os.path.join(data_dir, SETTINGS_FILE))
    except (OSError, ClipError):
        return True
    c = j.get("clips") if isinstance(j, dict) else None
    v = c.get("goEasy") if isinstance(c, dict) else None
    return v if isinstance(v, bool) else True


def enable_pacing(data_dir, path=None):
    """Post-stream jobs only (clipper.py main): run_tool runs its children at the user's speed stage from now on
    (Settings > Clips "Processing speed", D462; on by default). Windows only; bad stage data = not paced (said on
    stderr). -> True when pacing is on."""
    global _PACING
    _PACING = None
    if os.name != "nt":
        return False
    try:
        cfg = speed_stages.load_stages(path or speed_stages.STAGES_FILE)
    except speed_stages.StageError as e:
        print(f"clipper: {e}; running without speed stages", file=sys.stderr, flush=True)
        return False
    sp, gs = speed_stages.user_choice(cfg, data_dir) if data_dir else (cfg["defaultStage"], cfg["defaultGamingStage"])
    _PACING = {"cfg": cfg, "speed": sp, "gaming": gs, "data_dir": data_dir}
    _RUN_STATS.update(cpuSec=0.0, peakPrivateMB=0.0, diskMB=0.0, t0=time.monotonic())
    return True


def pace_line(pace, percent=None, note=None, cfg=None, app=None):
    """ujwalam-pace {"pace":"<stage id or hold>","cpu":<percent>,"note":"...","game":"<program>","at":"<UTC time>"}
    on stderr (the studio shows it in plain words on the task). Once per change. D532: game = the full-screen game that
    set this pace (named on the task); at = when it changed, so a job's log shows how long each pace lasted (it is not
    part of the change check)."""
    global _LAST_PACE
    known = pace in PACES or pace in speed_stages.HOLDS or (cfg is not None and speed_stages.stage_by_id(cfg, pace))
    if not known:
        return None
    body = {"pace": pace}
    if percent is not None:
        body["cpu"] = round(float(percent))
    if note:
        body["note"] = str(note)[:200]
    if app:
        body["game"] = str(app)[:60]
    key = PACE_PREFIX + json.dumps(body, separators=(",", ":"))
    if key == _LAST_PACE:
        return None
    _LAST_PACE = key
    body["at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    line = PACE_PREFIX + json.dumps(body, separators=(",", ":"))
    print(line, file=sys.stderr, flush=True)
    return line


def speed_preflight(data_dir, job_type, out_dir=None, live=False):
    """Before a post-stream job: the estimate for the chosen stage from this PC's history and the bottleneck warnings
    (plain words on the task). -> the note written, or None when not paced or nothing to say."""
    if _PACING is None:
        return None
    cfg, sp = _PACING["cfg"], _PACING["speed"]
    peaks = speed_stages.read_history(data_dir).get("types", {}).get(job_type, {}) if data_dir else {}
    cores = os.cpu_count() or 1
    parts = []
    if peaks.get("cpuSecPerJob"):
        parts.append(speed_stages.estimate_line(cfg, sp, peaks["cpuSecPerJob"], cores))
    probe = speed_stages.probe_system(out_dir, live, vram=bool(peaks.get("peakVramMB")))
    warn, suggest = speed_stages.predict_bottlenecks(probe, peaks, cfg, sp)
    parts += [w["text"] for w in warn]
    if suggest:
        parts.append(f"Try {speed_stages.stage_by_id(cfg, suggest)['name']}.")
    note = " ".join(p for p in parts if p) or None
    if note:
        pace_line(sp, speed_stages.effective_percent(cfg, sp, cores), note, cfg)
    return note


def record_run(data_dir, job_type, out_sec=None):
    """After a post-stream job: this run's children's CPU seconds, peak memory and bytes written go into the speed
    history (estimates for next time). No-op when not paced or nothing ran."""
    if _PACING is None or not data_dir or _RUN_STATS["cpuSec"] <= 0:
        return None
    wall = time.monotonic() - _RUN_STATS["t0"] if _RUN_STATS["t0"] else None
    try:
        return speed_stages.record_job(data_dir, job_type, {"cpuSec": _RUN_STATS["cpuSec"], "wallSec": wall, "outSec": out_sec,
                                                            "peakPrivateMB": _RUN_STATS["peakPrivateMB"],
                                                            "diskMB": _RUN_STATS["diskMB"]})
    except OSError:
        return None


_APP_MEM = {}  # pid -> [(t, MB)]: the studio and host, sampled read-only while clip work runs (D462 memory watch)
_APP_MEM_SAID = {}  # pid -> when its last leak note was printed (D533: at most once per memory.app.repeatMin)


def watch_app_memory(now, cfg, pids=None, read=None):
    """Samples the studio and host processes (by exe path, read only) and says on stderr when one's memory floor keeps
    rising over at least memory.app.minSpanMin minutes (D533, speed_stages.app_floor_rise; the old 3-minute slope
    flagged the host's normal buffering as a leak every few minutes). -> the pids flagged this time."""
    flagged = []
    read = read or speed_stages.private_mb
    a = cfg["memory"]["app"]
    for pid in (pids if pids is not None else speed_stages.app_pids()):
        mb = read(pid)
        if not mb:
            continue
        s = _APP_MEM.setdefault(pid, [])
        s.append((now, mb))
        cut = now - float(a["windowMin"]) * 60.0
        while s and s[0][0] < cut:
            s.pop(0)
        rate = speed_stages.app_floor_rise(s, cfg)
        if rate is None:
            continue
        said = _APP_MEM_SAID.get(pid)
        if said is not None and now - said < float(a["repeatMin"]) * 60.0:
            continue
        _APP_MEM_SAID[pid] = now
        flagged.append(pid)
        mins = (s[-1][0] - s[0][0]) / 60.0
        print(f"clipper: Ujwalam process {pid} memory floor rose about {rate:.0f} MB/min over {mins:.0f} min "
              f"({mb:.0f} MB now): may be a leak", file=sys.stderr, flush=True)
    return flagged


_OOM_RCS = (0xC0000017, -1073741801)  # STATUS_NO_MEMORY as an exit code (unsigned / signed)


def memory_limit_hit(rc, err, stats):
    """D462: did a child end because of its job's memory limit? Peak at the limit, or an out-of-memory exit
    (0xC0000017, MemoryError, "out of memory", "Cannot allocate memory") while a limit was set."""
    if rc == 0 or not stats or not stats.get("limitMB"):
        return False
    if rc in _OOM_RCS or stats["peakJobMB"] >= 0.97 * stats["limitMB"]:
        return True
    tail = (err or "")[-2000:].lower()
    return any(w in tail for w in ("memoryerror", "out of memory", "cannot allocate memory"))


def with_threads(argv, n):
    """argv with every `-threads <k>` / `--threads <k>` value set to n; None when argv has none (cannot lower)."""
    out, found = list(argv), False
    for i, a in enumerate(out[:-1]):
        if a in ("-threads", "--threads"):
            out[i + 1], found = str(n), True
    return out if found else None


def stall_limit(stall_sec, percent):
    """D462: a capped child writes more slowly; its stall time scales by 100 / percent (at most x20)."""
    if not percent or percent >= 100:
        return stall_sec
    return stall_sec * min(20.0, 100.0 / max(1.0, percent))


def _emit_ffmpeg_progress(prog):
    """One progress line when the ffmpeg -progress file shows a new whole second of output (D502)."""
    try:
        with open(prog["path"], "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4096))
            sec = ffmpeg_out_sec(f.read().decode("utf-8", "replace"))
    except OSError:
        return
    total = max(1, int(round(float(prog["total"]))))
    if sec is None or int(sec) == prog["last"]:
        return
    prog["last"] = int(sec)
    progress_line(prog["stage"], min(int(sec), total), total, prog.get("note", ""), unit="second")


MEMORY_RC = -5  # run_tool: the child passed its job's memory limit and was ended (retried once at a slower stage)


def ffmpeg_out_sec(text):
    """D502: the newest out_time of an ffmpeg -progress file (seconds), or None. out_time_us and out_time_ms are both
    microseconds (ffmpeg names the second one wrongly); N/A before the first frame."""
    for line in reversed(str(text or "").splitlines()):
        k, _, v = line.partition("=")
        if k in ("out_time_us", "out_time_ms") and v.strip().isdigit():
            return int(v.strip()) / 1e6
    return None


PROGRESS_FILE_PREFIX = "ujw-progress-"


def remove_file(path, tries=20, wait=0.1):
    """Removes one of a job's own files. On Windows a file that a just-ended child had open (or a scanner is reading)
    can refuse the delete for a moment: retried for up to tries*wait seconds. -> True when the file is gone."""
    for i in range(tries):
        try:
            os.remove(path)
            return True
        except FileNotFoundError:
            return True
        except OSError:
            if i == tries - 1:
                return False
            time.sleep(wait)
    return False


def sweep_progress_files(folder=None, older_sec=3600, now=None):
    """D502 review 11: removes ffmpeg progress files (run_tool progress=) older than an hour from the temp folder (a
    run killed by the watchdog or a crash cannot remove its own). -> how many were removed."""
    import tempfile  # noqa: PLC0415
    folder = folder or tempfile.gettempdir()
    now = time.time() if now is None else now
    gone = 0
    try:
        names = os.listdir(folder)
    except OSError:
        return 0
    for n in names:
        if not (n.startswith(PROGRESS_FILE_PREFIX) and n.endswith(".txt")):
            continue
        f = os.path.join(folder, n)
        try:
            if now - os.path.getmtime(f) > older_sec:
                os.remove(f)
                gone += 1
        except OSError:
            pass
    return gone


def with_progress(argv, path):
    """argv of an ffmpeg run with -progress <path> -stats_period 2 (global options, right after the program)."""
    return [argv[0], "-progress", path, "-stats_period", "2", *argv[1:]]


def run_tool(argv, cwd=None, timeout=None, watch=None, stall_sec=None, poll_sec=2.0, setup_sec=300.0, stop=None,
             pacing=None, progress=None, heartbeat_sec=None, env=None, cpu_sec=None, on_poll=None):
    """Runs a child at below-normal priority; returns CompletedProcess (text, utf-8, errors replaced).

    on_poll (D532): a callable asked every poll_sec while the child runs, to report what the child has made so far
    (e.g. a Blender render's frames written: step_detail); an error in it never stops the child.

    env (D514): extra environment variables for this child only, over this process's own (e.g. the GPU hidden from a
    Blender render while the studio is open); this process's environment is never changed.

    watch + stall_sec (2026-11-12, a render hung for 30 min after a GPU driver reset): the child is stopped when the
    file `watch` (its output; relative to cwd) has not grown for stall_sec seconds; before its first byte the child
    gets max(stall_sec, setup_sec) (a long seek or filter set-up writes nothing yet). The result then has returncode
    STALLED_RC and says so in stderr. timeout still raises subprocess.TimeoutExpired.

    stop (2026-11-21, D415 review): a callable asked every poll_sec while the child runs; when it returns True the
    child is killed and the result has returncode STOPPED_RC ("stopped: on air" in stderr). A caller that treats an
    unknown live state as on air passes e.g. lambda: live() is not False.

    Process tree (D415 review): every child runs in its own kill-on-close job on Windows, assigned while it is still
    suspended (CREATE_SUSPENDED, then resumed), so nothing it starts escapes; every stop path ends the whole job. When
    Windows refuses the job, the run runs nothing and returns NO_JOB_RC (guarded or not: there is no job-less path).
    Elsewhere the child gets its own session and the group is killed, also after the child's normal exit, so no
    descendant outlives run_tool. timeout: a child that finishes after the deadline counts as timed out.

    pacing (2026-11-27, speed stages D462): None = as enable_pacing set it (post-stream jobs), False = never, or
    {"cfg": speed_stages.load_stages(), "speed", "gaming", "read": callable -> signals, "sample"?: callable -> room
    sample, "memLimit"?: bytes} (tests). While paced (Windows only) the child's job has a CPU hard cap at the stage's
    share (changed live), a memory limit (over it: MEMORY_RC, retried once a stage slower) and the child runs in
    Efficiency mode; Paused and holds suspend it. The stall watchdog and timeout count only its running time; stop()
    still wins; the child is always resumed before any kill.

    progress (D502, 2026-12-06: a reel render showed no progress for its whole run): {"stage", "total" (seconds of
    output), "note"?} for an ffmpeg child: ffmpeg writes its -progress file every 2 s and each new out_time becomes a
    progress line (seconds of the output made of total), so the task shows "41 s of 56 s" while one reel renders.

    heartbeat (D502 review 3): a child without its own progress repeats the step's last progress line every
    heartbeat_sec (HEARTBEAT_SEC) with what it does (`with doing(...)`) and the minutes so far, while it is alive and
    its processor time rose since the last one and is past its start-up (STARTUP_CPU_SEC). cpu_sec: the reader of the
    child's processor seconds, called as cpu_sec(job, pid) (default child_cpu_sec; tests pass a scripted one)."""
    import tempfile  # noqa: PLC0415
    prog = None
    if progress and os.path.basename(str(argv[0])).lower().startswith("ffmpeg"):
        # D502 review 11: in the job's work folder when there is one (it goes with the job); a file left in the temp
        # folder by a killed run is swept by sweep_progress_files at the clipper's start
        fd, prog_path = tempfile.mkstemp(prefix=PROGRESS_FILE_PREFIX, suffix=".txt",
                                         dir=cwd if cwd and os.path.isdir(cwd) else None)
        os.close(fd)
        prog = {"path": prog_path, "last": -1, **progress}
        argv = with_progress(argv, prog_path)
    if pacing is None:
        pacing = dict(_PACING, read=read_user_signals) if _PACING is not None else False
    if pacing and os.name != "nt":
        pacing = False
    stats = None
    path = None if watch is None or not stall_sec else (watch if os.path.isabs(watch) or not cwd else os.path.join(cwd, watch))
    with tempfile.TemporaryFile() as fo, tempfile.TemporaryFile() as fe:  # files, not pipes: no pipe can fill and block
        nt = os.name == "nt"
        # Windows: no console, below-normal, suspended until the job holds it; elsewhere: its own session (group kill)
        try:
            p = subprocess.Popen(argv, cwd=cwd, stdout=fo, stderr=fe, stdin=subprocess.DEVNULL, start_new_session=not nt,
                                 env=None if not env else {**os.environ, **{str(k): str(v) for k, v in env.items()}},
                                 **child_kwargs(creationflags=NO_WINDOW.get("creationflags", 0) | (_CREATE_SUSPENDED if nt else 0)))
        except OSError:
            if prog is not None:  # D502 review 11: no progress file is left behind by a child that never started
                try:
                    os.remove(prog["path"])
                except OSError:
                    pass
            raise
        job = None
        if nt:
            try:
                job = kill_on_close_job(p._handle)
            except OSError:
                job = None
            if job is None:
                p.kill()
                p.wait()
                return subprocess.CompletedProcess(argv, NO_JOB_RC, "", "no process job (Windows refused it): not run")
            if pacing:  # D462: memory limit and Efficiency mode before the child runs a single instruction
                mem_limit = pacing.get("memLimit") or speed_stages.job_memory_limit(
                    pacing["cfg"], int((speed_stages.ram_mb()[1] or 0) * 1048576))
                speed_stages.set_job_memory_limit(job, mem_limit)
                speed_stages.eco_qos(p._handle)
            if not _resume(p._handle):
                end_job(job)
                if p.poll() is None:
                    p.kill()
                p.wait()
                return subprocess.CompletedProcess(argv, NO_JOB_RC, "", "the child could not be resumed: not run")

        def kill_group():
            if not nt:
                import signal  # noqa: PLC0415
                try:
                    os.killpg(p.pid, signal.SIGKILL)  # the session's group outlives its leader; ends what it left
                except OSError:
                    pass

        gate = PaceGate(pacing, t0=time.monotonic()) if pacing else None
        cfg = pacing["cfg"] if pacing else None
        cores = os.cpu_count() or 1
        watcher = speed_stages.RoomWatcher(cfg, cores) if pacing else None
        meter = speed_stages.CpuMeter() if pacing else None
        mem = {"samples": [], "next": 0.0, "room": 0.0, "note": None, "applied": None}

        def set_pace(want, now):
            if gate is None or p.poll() is not None:
                return
            if not want and gate.percent != mem["applied"]:  # the CPU hard cap changes live (D462)
                if speed_stages.set_cpu_cap(job, gate.percent):
                    mem["applied"] = gate.percent
            if want == gate.suspended:
                return
            if (_suspend if want else _resume)(p._handle):
                gate.set_suspended(want, now)

        def watch_room(now):
            """Reserved room (every 5 s) and memory (every sampleSec): steps the stage down/up, flags steady growth."""
            if gate is None or gate.suspended:
                return
            if now >= mem["room"]:
                mem["room"] = now + 5.0
                for pid in speed_stages.job_pids(job):  # Efficiency mode for grandchildren too, once per new pid
                    if pid not in mem.setdefault("eco", {p.pid}):
                        mem["eco"].add(pid)
                        speed_stages.eco_qos_pid(pid)
                s = pacing["sample"]() if pacing.get("sample") else None
                if s is None:
                    free, _t = speed_stages.ram_mb()
                    busy = meter.busy_cores(cores)
                    jc = (gate.percent or 0.0) * cores / 100.0
                    s = {"freeRamMB": free, "otherBusyCores": None if busy is None else max(0.0, busy - jc), "jobCores": jc}
                most = max(0, speed_stages.stage_index(cfg, gate.chosen) -
                           next(i for i, x in enumerate(cfg["stages"]) if x["cpuPercent"] > 0))
                off, why = watcher.step(s, now, most)
                gate.offset = off
                if why == "raised":
                    mem["note"] = None
                elif why:
                    gate.step(now)
                    mem["note"] = f"Slowed to {speed_stages.stage_by_id(cfg, gate.pace)['name']}: {speed_stages.ROOM_TEXT[why]}"
            if now >= mem["next"]:
                mem["next"] = now + cfg["memory"]["sampleSec"]
                mb = sum(x for x in (speed_stages.private_mb(pid) for pid in speed_stages.job_pids(job)) if x)
                if mb:
                    _RUN_STATS["peakPrivateMB"] = max(_RUN_STATS["peakPrivateMB"], mb)
                    mem["samples"].append((now, mb))
                    if speed_stages.looks_like_leak(mem["samples"], cfg):
                        print(f"clipper: memory of {os.path.basename(str(argv[0]))} keeps rising "
                              f"({speed_stages.slope_mb_per_min(mem['samples'][-cfg['memory']['leakSamples']:]):.0f} MB/min): "
                              "likely a leak", file=sys.stderr, flush=True)
                        mem["samples"].clear()
                watch_app_memory(now, cfg)

        def kill():
            if gate is not None and gate.suspended:
                try:
                    _resume(p._handle)  # never end (or leave) a suspended child
                except OSError:
                    pass
                gate.set_suspended(False, time.monotonic())
            try:
                end_job_members(job)
            except OSError:
                pass
            kill_group()
            if p.poll() is None:
                p.kill()
            p.wait()
        # clock(): the child's running time (wall time when not paced); stall and timeout use it
        clock = (lambda: gate.run_time(time.monotonic())) if gate is not None else time.monotonic
        t0 = last = clock()
        size, stalled, grew, stopped = -1, False, False, False
        beat_every = HEARTBEAT_SEC if heartbeat_sec is None else float(heartbeat_sec)
        # the first look only sets the base, and the child's start-up (loading its program) is not work of the step: a
        # rise counts only past STARTUP_CPU_SEC processor seconds (a start-up that spans several looks on a busy PC is
        # still start-up, D530)
        beat = {"at": time.monotonic(), "cpu": None, "t0": time.monotonic()}
        read_cpu = child_cpu_sec if cpu_sec is None else cpu_sec
        if gate is not None:
            set_pace(gate.step(time.monotonic()), time.monotonic())
            pace_line(gate.pace, gate.percent, None, cfg, gate.app)
        try:
            while True:
                wait = poll_sec if timeout is None else max(0.0, min(poll_sec, t0 + timeout - clock()))
                if gate is not None and gate.next_wake(time.monotonic()) is not None:
                    wait = max(0.05, min(wait, gate.next_wake(time.monotonic())))
                try:
                    p.wait(timeout=wait)
                    if timeout is not None and clock() - t0 > timeout:
                        raise subprocess.TimeoutExpired(argv, timeout)  # finished after the deadline: timed out
                    break
                except subprocess.TimeoutExpired:
                    if p.poll() is not None and timeout is not None and clock() - t0 > timeout:
                        raise
                if stop is not None and stop() and p.poll() is None:
                    stopped = True
                    kill()
                    break
                if gate is not None:
                    set_pace(gate.step(time.monotonic()), time.monotonic())
                    watch_room(time.monotonic())
                    set_pace(gate.suspended, time.monotonic())
                    pace_line(gate.pace, gate.percent, mem["note"], cfg, gate.app)
                if on_poll is not None:
                    try:
                        on_poll()
                    except Exception:  # noqa: BLE001 - a report never stops the child
                        pass
                if prog is not None:
                    _emit_ffmpeg_progress(prog)
                elif beat_every > 0 and time.monotonic() - beat["at"] >= beat_every and p.poll() is None \
                        and not (gate is not None and gate.suspended):
                    cpu = read_cpu(job, p.pid)
                    if cpu is not None and beat["cpu"] is not None and cpu > max(beat["cpu"], STARTUP_CPU_SEC):
                        heartbeat_line(beat["t0"], time.monotonic())
                    beat["at"], beat["cpu"] = time.monotonic(), cpu
                now = clock()
                if path is not None:
                    try:
                        s = os.path.getsize(path)
                    except OSError:
                        s = -1
                    if s != size:
                        grew = grew or size >= 0 or s > 0
                        size, last = s, now
                st = stall_limit(stall_sec, gate.percent if gate is not None else None) if path is not None else None
                if path is not None and now - last >= (st if grew else max(st, setup_sec)):
                    if p.poll() is not None:  # it ended between the wait and this check: its own exit code counts
                        break
                    stalled = True
                    kill()
                    break
                if timeout is not None and now - t0 >= timeout:
                    kill()
                    raise subprocess.TimeoutExpired(argv, timeout)
        finally:
            if p.poll() is None:
                kill()
            stats = speed_stages.job_stats(job) if pacing else None
            if stats:
                _RUN_STATS["cpuSec"] += stats["cpuSec"]
                _RUN_STATS["diskMB"] += stats["writeMB"]
                _RUN_STATS["peakPrivateMB"] = max(_RUN_STATS["peakPrivateMB"], stats["peakJobMB"])
            try:
                end_job(job)  # also ends anything the child left behind after it exited
            except OSError:
                pass
            kill_group()
            if prog is not None:
                _emit_ffmpeg_progress(prog)
                remove_file(prog["path"])  # a just-killed ffmpeg can hold it for a moment (2026-12-14)
        fo.seek(0)
        fe.seek(0)
        out = fo.read().decode("utf-8", errors="replace")
        err = fe.read().decode("utf-8", errors="replace")
    # a stream can start between the last look and the child's exit: one more look after it ended; on air (or unknown,
    # the caller's stop() decides) = stopped, its output discarded (D415 review)
    if not stopped and not stalled and stop is not None and stop():
        stopped, out = True, ""
    if stopped:
        return subprocess.CompletedProcess(argv, STOPPED_RC, "", err + "\nstopped: on air")
    # D462: a child that ran into its job's memory limit failed an allocation and ended; retried once a stage slower
    if not stalled and memory_limit_hit(p.returncode, err, stats):
        msg = f"\nmemory limit reached ({stats['limitMB'] / 1024:.1f} GB): the job was ended"
        slower = speed_stages.step_down(cfg, gate.pace if gate.pace in [s["id"] for s in cfg["stages"]] else gate.speed, 1)
        argv2 = with_threads(argv, speed_stages.stage_by_id(cfg, slower)["threads"])
        if not pacing.get("retried") and argv2 is not None:  # fewer threads = less memory; no -threads: no retry
            print(f"clipper: memory limit reached; trying once more at {speed_stages.stage_by_id(cfg, slower)['name']}",
                  file=sys.stderr, flush=True)
            if path is not None:
                try:
                    os.remove(path)  # the partial output (ffmpeg rewrites its other outputs with -y)
                except OSError:
                    pass
            r = run_tool(argv2, cwd=cwd, timeout=timeout, watch=watch, stall_sec=stall_sec, poll_sec=poll_sec,
                         setup_sec=setup_sec, stop=stop, pacing=dict(pacing, speed=slower, retried=True), env=env)
            if r.returncode != MEMORY_RC:
                return r
            err, msg = r.stderr, ""
        return subprocess.CompletedProcess(argv, MEMORY_RC, out, err + msg)
    if stalled:
        return subprocess.CompletedProcess(argv, STALLED_RC, out,
                                           err + f"\nstalled: no output for {stall_sec:g} s; stopped")
    return subprocess.CompletedProcess(argv, p.returncode, out, err)


def host_running(name="ujwalam-host.exe"):
    """True when a ujwalam-host process runs (a live stream or soak may own the GPU). Windows only. Unknown (tasklist
    could not run, exited nonzero, NO_JOB_RC, or wrote nothing but an error) counts as running: stay on the CPU. A
    clean run that does not list the host is False."""
    if os.name != "nt":
        return False
    try:
        r = run_tool(["tasklist", "/FI", f"IMAGENAME eq {name}", "/NH", "/FO", "CSV"], timeout=20)
    except (OSError, subprocess.SubprocessError):
        return True  # unknown: assume busy, stay on the CPU
    if r.returncode != 0 or (not (r.stdout or "").strip() and (r.stderr or "").strip()):
        return True
    return name.lower() in (r.stdout or "").lower()


_SINK_LINE = re.compile(rb"\[host\] sink (\S+) (live|stopped|failed|dropped)\b")
_EXIT_LINE = re.compile(rb"\[host\] exit\b")


def host_logs_dir(root=None):
    """The host log folder <root>\\data\\host\\logs of an install root (default: the first known one,
    install_root.install_roots: the folder the installer recorded, else %LOCALAPPDATA%\\Ujwalam), or None."""
    if root is None:
        roots = install_root.install_roots()
        root = roots[0] if roots else None
    return os.path.join(root, "data", "host", "logs") if root else None


HOST_EXE = "ujwalam-host.exe"
LOG_BIND_SEC = 120  # a host's log is named after its start (UTC): the name lies within this of the start
_LOG_NAME = re.compile(r"^host-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)\.log$")


def installed_hosts(base=None, with_root=False):
    """Start times (UTC, timezone-aware datetime) of the running installed hosts: every ujwalam-host.exe whose image is
    under a known install root (install_root.install_roots: the folder the installer recorded and the old
    %LOCALAPPDATA%\\Ujwalam; base: only <base>\\Ujwalam) - by path, never by name alone: agents' test hosts run from
    the repo. with_root: (start, root) pairs. [] when none runs. None when it cannot be told: the process list fails,
    or a process named ujwalam-host.exe whose path or start time cannot be read (an elevated host, say) - it may be
    the user's."""
    roots = [os.path.join(base, "Ujwalam")] if base else install_root.install_roots()
    if os.name != "nt" or not roots:
        return None
    import ctypes
    from ctypes import wintypes

    class _Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_void_p), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]
    k = ctypes.WinDLL("kernel32")  # its own instance: argtypes below name this call's _Entry class
    k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Entry)]
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                             ctypes.POINTER(wintypes.DWORD)]
    k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    snap = k.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS: names without opening the processes
    if not snap or snap == wintypes.HANDLE(-1).value:
        return None
    pids = []
    try:
        e = _Entry()
        e.dwSize = ctypes.sizeof(_Entry)
        ok = k.Process32FirstW(snap, ctypes.byref(e))
        if not ok:
            return None
        while ok:
            if e.szExeFile.lower() == HOST_EXE:
                pids.append(e.th32ProcessID)
            ok = k.Process32NextW(snap, ctypes.byref(e))
    finally:
        k.CloseHandle(snap)
    out = []
    buf = ctypes.create_unicode_buffer(1024)
    for pid in pids:
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return None
        try:
            n = wintypes.DWORD(len(buf))
            if not k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)) or not buf.value:
                return None
            root = install_root.root_of(buf.value, roots)
            if root is None:
                continue  # a dev or test host from a repo checkout
            t = [wintypes.FILETIME() for _ in range(4)]
            if not k.GetProcessTimes(h, *[ctypes.byref(x) for x in t]):
                return None
            ft = (t[0].dwHighDateTime << 32) | t[0].dwLowDateTime
            utc = datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=ft // 10)
            out.append((utc, root) if with_root else utc)  # Codex: UTC throughout; a local clock repeats an hour each autumn
        finally:
            k.CloseHandle(h)
    return out


def ctypes_error():
    import ctypes
    return ctypes.ArgumentError


def installed_host_running(base=None):
    """True when an installed host runs, False when none does, None when it cannot be told (installed_hosts)."""
    hosts = installed_hosts(base)
    return None if hosts is None else bool(hosts)


def log_for_start(names, start):
    """The host log of the host started at `start` (UTC, timezone-aware datetime): the newest log whose name time lies
    within LOG_BIND_SEC around the start. None when no log belongs to it. The host names its log in UTC
    (app/host/src/main.cpp, hlog::utc_now) and both sides are compared in UTC (Astra review: a local reading missed
    every log by an hour in summer time; Codex: local times are ambiguous in the repeated autumn hour)."""
    best = None
    for f in names:
        m = _LOG_NAME.match(f)
        if not m:
            continue
        t = datetime(*map(int, m.groups()), tzinfo=timezone.utc)
        if abs((t - start).total_seconds()) <= LOG_BIND_SEC and (best is None or t > best[0]):
            best = (t, f)
    return best and best[1]


_LOG_CACHE = {}  # path -> [file identity, bytes read, {sink: state}, exited, partial line]; reads only new bytes


def _log_state(path):
    """(sink states, exited) of a host log, read incrementally. The file's identity (volume, file index, creation
    time) is kept with the offset: a replaced, rotated or truncated file is read again from the start."""
    with open(path, "rb") as f:
        s = os.fstat(f.fileno())
        ident = (s.st_dev, s.st_ino, getattr(s, "st_birthtime_ns", None) or s.st_ctime_ns)
        st = _LOG_CACHE.get(path)
        if st is None or st[0] != ident or s.st_size < st[1]:
            st = _LOG_CACHE[path] = [ident, 0, {}, False, b""]
        if s.st_size > st[1]:
            f.seek(st[1])
            data = st[4] + f.read(s.st_size - st[1])
            st[1] = s.st_size
            cut = data.rfind(b"\n") + 1
            done, st[4] = data[:cut], data[cut:]
            for m in _SINK_LINE.finditer(done):
                st[2][m.group(1)] = m.group(2)
            st[3] = st[3] or bool(_EXIT_LINE.search(done))
    return st[2], st[3]


def on_air(logs_dir=None, hosts=None):
    """Is the user's studio live or recording right now? Same rule as tools/live-check.mjs. No installed host
    process: off air. For each running installed host, its own log (named after its start, log_for_start): each
    sink's last live / stopped / failed / dropped line; a live or dropped sink counts however old the log is (a long
    stream can log nothing for minutes) until the host's exit line. True = on air, False = off air, None = unknown
    (callers treat it as on air): the process check failed, or a running host's log is missing or unreadable.
    logs_dir / hosts (tests): one log folder for every host; without them each host reads <its install root>\\data\\
    host\\logs (the root it runs from: the folder picked in the installer, or the old %LOCALAPPDATA%\\Ujwalam)."""
    try:
        if hosts is None and logs_dir is None:
            running = installed_hosts(with_root=True)
        else:
            running = (hosts or installed_hosts)()
            running = None if running is None else [(s, None) for s in running]
    except (OSError, ValueError, TypeError, AttributeError, ctypes_error()):
        running = None  # the check itself failed: unknown
    if running is None:
        return None
    if not running:
        return False
    result = False
    for start, root in running:
        d = logs_dir if logs_dir is not None else host_logs_dir(root)
        try:
            names = os.listdir(d) if d else None
        except OSError:
            return None
        if not names:
            return None
        f = log_for_start(names, start)
        if f is None:
            return None
        try:
            states, exited = _log_state(os.path.join(d, f))
        except OSError:
            return None  # replaced or removed between the listing and the read
        if not exited and any(s in (b"live", b"dropped") for s in states.values()):
            result = True
    return result


class NotStarted(ClipError):
    """A child could not be started safely (run_tool NO_JOB_RC): the job ends "not started" (EXIT_NOT_STARTED),
    nothing is written or swept; it runs again later."""


def probe(ffprobe, path):
    """ffprobe JSON (format + streams). Raises ClipError on failure; NotStarted when ffprobe could not be started
    safely (NO_JOB_RC)."""
    r = run_tool([ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], timeout=120)
    if r.returncode == NO_JOB_RC:
        raise NotStarted(f"ffprobe not started on {os.path.basename(path)}: {r.stderr.strip()[:200]}")
    if r.returncode != 0:
        raise ClipError(f"ffprobe failed on {os.path.basename(path)}: {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)


def media_info(ffprobe, path):
    j = probe(ffprobe, path)
    v = next((s for s in j.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in j.get("streams", []) if s.get("codec_type") == "audio"), None)
    dur = float(j.get("format", {}).get("duration") or 0.0)
    fps = 0.0
    if v:
        num, _, den = (v.get("avg_frame_rate") or v.get("r_frame_rate") or "0/1").partition("/")
        try:
            fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        except ValueError:
            fps = 0.0
    return {
        "duration": dur,
        "width": int(v["width"]) if v else 0,
        "height": int(v["height"]) if v else 0,
        "fps": fps,
        "vcodec": v.get("codec_name") if v else None,
        "pix_fmt": v.get("pix_fmt") if v else None,
        "acodec": a.get("codec_name") if a else None,
        "has_audio": a is not None,
        "audio_tracks": sum(1 for s in j.get("streams", []) if s.get("codec_type") == "audio"),
        "size": int(j.get("format", {}).get("size") or 0),
        "start": float(j.get("format", {}).get("start_time") or 0.0),  # D413 review H3: where ffmpeg -ss counts from
    }


def eprint(*a):
    print(*a, file=sys.stderr)


LOCK_NAME = "ujwalam-clip-heavy.lock"
PROVENANCE_FILE = ("clips", "music-provenance.json")  # services/posting/post-text.mjs PROVENANCE_FILE (keep in step)


def ensure_provenance_since(data_dir):
    """Codex verify (D414): the moment music records started, written once (temp file, flushed, linked into place so
    the first writer wins) and never moved; only a clip older than it can be a legacy clip in posting. Best effort:
    returns the ISO time or None."""
    if not data_dir:
        return None
    path = os.path.join(data_dir, *PROVENANCE_FILE)
    def read():
        try:
            with open(path, encoding="utf-8") as fh:
                v = json.load(fh).get("since")
            return v if isinstance(v, str) else None
        except (OSError, ValueError, AttributeError):
            return None
    have = read()
    if have:
        return have
    tmp = f"{path}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"version": 1, "since": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"}, fh)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            pass
    except OSError:
        return None
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass
    return read()


# ---------------------------------------------------------------- one heavy job

def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        ok = k.GetExitCodeProcess(h, ctypes.byref(code))
        k.CloseHandle(h)
        return bool(ok) and code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


LOCK_BYTE = 1 << 20  # Windows: the locked byte sits past the owner text, so a busy reader can still read who holds it


class HeavyJobLock:
    """One heavy clip job at a time across processes (user limit 2026-10-27): the detector pass, the BD1 moment
    finder, the BD2 song map and the montage-music scan share this one lock. Codex verify: an OS-held lock on a lock
    file that is never deleted (msvcrt.locking LK_NBLCK on Windows, fcntl.flock LOCK_EX|LOCK_NB elsewhere), held for
    the job's life; the kernel frees it when the process ends, however it ends, so there is no staleness rule. The
    owner text in the file (pid, job, time) is written after locking and is for the busy message only."""

    def __init__(self, folder=None, job="detector-pass", wait_s=0.0, on_wait=None, poll_s=5.0):
        self.job = job
        self.path = os.path.join(folder or tempfile.gettempdir(), LOCK_NAME)
        self.held = False
        self.fh = None
        # D531 (2026-11-29: a live review found the lock busy, kept every save and made no reels): a caller may wait up
        # to wait_s for the lock (polled every poll_s; on_wait() is told each time, e.g. a progress line so the studio
        # never calls the job stuck). 0 = the old answer at once.
        self.wait_s = max(0.0, float(wait_s or 0.0))
        self.on_wait = on_wait
        self.poll_s = max(0.01, float(poll_s))

    def _owner(self):
        try:
            with open(self.path, encoding="utf-8") as fh:
                rec = json.loads(fh.read(4096).split("\n", 1)[0] or "{}")
            return rec if isinstance(rec, dict) else {}
        except (OSError, ValueError):
            return {}

    def _try_lock(self, fh):
        if os.name == "nt":
            import msvcrt  # noqa: PLC0415
            fh.seek(LOCK_BYTE)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl  # noqa: PLC0415
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def __enter__(self):
        fh = open(self.path, "a+b")  # created when missing, never truncated before the lock is ours, never deleted
        end = time.monotonic() + self.wait_s
        while True:
            try:
                self._try_lock(fh)
                break
            except OSError:
                left = end - time.monotonic()
                if left > 0:
                    if self.on_wait:
                        try:
                            self.on_wait()
                        except Exception:  # noqa: BLE001 - a progress line never stops the wait
                            pass
                    time.sleep(min(self.poll_s, left))
                    continue
            fh.close()
            o = self._owner()
            since = time.strftime("%H:%M:%S", time.localtime(o["at"])) if isinstance(o.get("at"), (int, float)) else "?"
            raise ClipError(f"another heavy clip job is running ({o.get('job', 'unknown job')} since {since}, "
                            f"pid {o.get('pid', '?')}); one at a time") from None
        try:
            fh.seek(0)
            fh.truncate()
            fh.write((json.dumps({"pid": os.getpid(), "job": self.job, "at": time.time()}) + "\n").encode("utf-8"))
            fh.flush()
        except OSError:
            pass  # the owner text is display only
        self.fh, self.held = fh, True
        return self

    def __exit__(self, *exc):
        if self.held:
            try:
                if os.name == "nt":
                    import msvcrt  # noqa: PLC0415
                    self.fh.seek(LOCK_BYTE)
                    msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl  # noqa: PLC0415
                    fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            finally:
                self.fh.close()
                self.fh, self.held = None, False
        return False
