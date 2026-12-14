# SPDX-License-Identifier: GPL-3.0-or-later
"""Staged processing speed for post-stream clip jobs (2026-11-29, D462, docs/plan/2026-11-29-staged-processing-speed.md).

Stages are data (data/clip/speed-stages.json). This module holds the pure parts (loading and checking the stages,
choosing a stage from the user's state, time estimates from this PC's history, bottleneck prediction, the reserved-room
watcher, leak detection) and the Windows parts (job-object CPU hard cap, job memory limit, EcoQoS, memory sampling).
Every Windows call is a no-op elsewhere."""

import json
import os
import shutil
import subprocess
import time

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
STAGES_FILE = os.path.join(REPO_ROOT, "data", "clip", "speed-stages.json")
HISTORY_FILE = os.path.join("clips", "speed-history.json")  # under the data dir
HOLDS = ("hold-paused", "hold-fullscreen", "hold-presentation", "hold-busy", "hold-battery")
NO_WINDOW = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}  # D191: no console window
_ID_OK = set("abcdefghijklmnopqrstuvwxyz0123456789-")
# A stage's threads, and so the clipper's --threads (the studio passes the stage's value; clipper.py parser). 2026-12-06:
# the parser still allowed only 1-4, so every job at Fast, Very fast or Full (6 and 8 threads) stopped at once.
MAX_THREADS = 64


class StageError(ValueError):
    pass


def _num(v, lo, hi):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi


def check_stages(j):
    """Problems with a speed-stages document ([] when fine)."""
    out = []
    if not isinstance(j, dict):
        return ["not an object"]
    st = j.get("stages")
    if not isinstance(st, list) or not st:
        return ["stages must be a non-empty list"]
    ids, last = [], -1
    for i, s in enumerate(st):
        if not isinstance(s, dict):
            out.append(f"stage {i} is not an object")
            continue
        sid = s.get("id")
        if not isinstance(sid, str) or not sid or len(sid) > 32 or set(sid) - _ID_OK:
            out.append(f"stage {i}: bad id")
        elif sid in ids:
            out.append(f"stage {i}: duplicate id {sid}")
        ids.append(sid)
        if not isinstance(s.get("name"), str) or not 0 < len(s["name"]) <= 40:
            out.append(f"stage {i}: bad name")
        if not _num(s.get("cpuPercent"), 0, 100):
            out.append(f"stage {i}: cpuPercent must be 0-100")
        elif s["cpuPercent"] < last:
            out.append(f"stage {i}: stages must go from slow to fast")
        else:
            last = s["cpuPercent"]
        if not isinstance(s.get("threads"), int) or isinstance(s.get("threads"), bool) or not 1 <= s["threads"] <= MAX_THREADS:
            out.append(f"stage {i}: threads must be 1-{MAX_THREADS}")
        if not isinstance(s.get("cost"), str) or not 0 < len(s["cost"]) <= 120:
            out.append(f"stage {i}: bad cost line")
    for k in ("defaultStage", "defaultGamingStage", "awayStage"):
        if j.get(k) not in ids:
            out.append(f"{k} must be a stage id")
    if not isinstance(j.get("awayOnly", []), list) or any(x not in ids for x in j.get("awayOnly", [])):
        out.append("awayOnly must list stage ids")
    if not _num(j.get("awaySec"), 10, 86400):
        out.append("awaySec must be 10-86400")
    b = j.get("battery")
    if not isinstance(b, dict) or not isinstance(b.get("hold"), bool) or not _num(b.get("belowPercent"), 0, 101):
        out.append("battery must be {hold, belowPercent}")
    h = j.get("holdOn")
    if not isinstance(h, list) or any(x not in ("fullscreen", "presentation", "busy") for x in h):
        out.append("holdOn must list fullscreen/presentation/busy")
    r = j.get("reserve")
    if not isinstance(r, dict) or not _num(r.get("cores"), 0, 64) or not _num(r.get("ramGB"), 0, 256) or \
            not _num(r.get("vramMB"), 0, 65536) or not _num(r.get("steadySec"), 1, 3600):
        out.append("reserve must be {cores, ramGB, vramMB, steadySec}")
    m = j.get("memory")
    if not isinstance(m, dict) or not _num(m.get("maxGB"), 0.1, 1024) or not _num(m.get("fractionOfRam"), 0.05, 1) or \
            not _num(m.get("sampleSec"), 1, 3600) or not isinstance(m.get("leakSamples"), int) or \
            not 3 <= m["leakSamples"] <= 1000 or not _num(m.get("leakMBPerMin"), 0, 100000):
        out.append("memory must be {maxGB, fractionOfRam, sampleSec, leakSamples, leakMBPerMin}")
    return out


def load_stages(path=STAGES_FILE):
    """The checked speed-stages document. Raises StageError when it is missing or wrong (a new stage needs no code)."""
    try:
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError) as e:
        raise StageError(f"speed stages cannot be read: {e}") from e
    p = check_stages(j)
    if p:
        raise StageError("speed stages: " + "; ".join(p))
    return j


def stage_by_id(cfg, sid):
    return next((s for s in cfg["stages"] if s["id"] == sid), None)


def stage_index(cfg, sid):
    return next((i for i, s in enumerate(cfg["stages"]) if s["id"] == sid), -1)


# D502 Part 2: migrate older 8-stage ids to the 4 user-pickable levels (paused / gentle / balanced / fast).
SPEED_MIGRATION = {
    "very-quiet": "gentle",
    "quiet": "gentle",
    "light": "gentle",
    "steady": "balanced",
    "very-fast": "fast",
}


def migrate_speed(cfg, sid):
    """Map an older saved stage id to a current pickable stage id, or None when unknown/away-only."""
    if not isinstance(sid, str):
        return None
    sid = SPEED_MIGRATION.get(sid, sid)
    if stage_by_id(cfg, sid) and sid not in cfg.get("awayOnly", []):
        return sid
    return None


def migrate_go_easy(clips, default):
    """D462/D502 migration of the old switch while clips.speed is unset: goEasy false (full speed wanted) -> "fast",
    goEasy true -> the default (Balanced). The studio does the same (user-settings.mjs) and the first Save stores
    clips.speed, after which goEasy is ignored."""
    if "speed" in clips or not isinstance(clips.get("goEasy"), bool):
        return default
    return "fast" if clips["goEasy"] is False else default


def user_choice(cfg, data_dir):
    """Settings > Clips universal speed (D502 Part 2): (speed, gamingSpeed) from <data>/settings.json clips.speed.
    Older saved stage ids and goEasy are migrated; a missing or unknown id (or an away-only stage) keeps the default.
    Full-screen games always use defaultGamingStage ("gentle")."""
    sp, gs = cfg["defaultStage"], cfg["defaultGamingStage"]
    try:
        with open(os.path.join(data_dir, "settings.json"), encoding="utf-8") as f:
            c = json.load(f).get("clips") or {}
    except (OSError, ValueError, AttributeError, TypeError):
        c = {}
    if isinstance(c, dict):
        sp = migrate_go_easy(c, sp)
        m = migrate_speed(cfg, c.get("speed"))
        if m is not None:
            sp = m
    return sp, gs


def read_speed_live(cfg, data_dir, last):
    """D502 Part 2: re-read clips.speed from <data>/settings.json while a job runs so a speed change in Settings or
    the task panel takes effect immediately. A missing, partial or unreadable file keeps `last` (never flickers)."""
    if not data_dir:
        return last
    try:
        with open(os.path.join(data_dir, "settings.json"), encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError):
        return last
    c = j.get("clips") if isinstance(j, dict) else None
    if not isinstance(c, dict):
        return cfg["defaultStage"]
    m = migrate_speed(cfg, c.get("speed"))
    if m is not None:
        return m
    return migrate_go_easy(c, cfg["defaultStage"])


APPS_FILE = os.path.join(REPO_ROOT, "data", "clip", "fullscreen-apps.json")
_APPS = {}


def load_fullscreen_apps(path=APPS_FILE):
    """D532: {"games": set, "notGames": set, "gpu3dPercent": number} from data/clip/fullscreen-apps.json (program file
    names in lower case). Read once per file; a missing or wrong file gives empty lists (every program is then classed
    by its GPU use)."""
    if path in _APPS:
        return _APPS[path]
    out = {"games": set(), "notGames": set(), "gpu3dPercent": 15.0}
    try:
        with open(path, encoding="utf-8") as f:
            j = json.load(f)
        for k in ("games", "notGames"):
            out[k] = {str(x).lower() for x in j.get(k, []) if isinstance(x, str) and x}
        if _num(j.get("gpu3dPercent"), 0, 100):
            out["gpu3dPercent"] = float(j["gpu3dPercent"])
    except (OSError, ValueError, AttributeError):
        pass
    _APPS[path] = out
    return out


def classify_app(app, gpu3d, apps, known_only=False):
    """Pure (D532, user 2026-12-14 "Games only"): "game" or "app" for the program covering the screen. The lists come
    first (a known video player or browser is never a game); then the GPU: 3D engine use at or over gpu3dPercent is a
    game, under it is not. A program that cannot be classed (no GPU reading) counts as a game: the careful side (it
    slows clip work to the gaming speed, it never holds it). known_only: None unless a list names the program."""
    a = str(app or "").lower()
    if a in apps["notGames"]:
        return "app"
    if a in apps["games"]:
        return "game"
    if known_only:
        return None
    if gpu3d is None:
        return "game"
    return "game" if gpu3d >= apps["gpu3dPercent"] else "app"


def fullscreen_game(signals):
    """Pure (D532): is a full-screen game running? Windows' D3D full screen (QUNS 3) or "busy" (QUNS 2: any full-screen
    window) counts only when the program is not classed as a plain app (unknown = a game, the careful side)."""
    return signals.get("state") in ("fullscreen", "busy") and signals.get("appKind") != "app"


def choose_stage(signals, cfg, speed, gaming):
    """Pure: the stage id (or a hold) for the user's state. Battery and presentation hold as before; a full-screen
    game uses the gaming speed (D462: "Very quiet" by default rather than a freeze; "Paused" holds as before); away
    gives the away stage, except that a user who chose Paused stays paused. Unknown idle = at the PC.
    D532 (user 2026-12-14, "Games only"): a full-screen window that is not a game (a video player, a browser) changes
    nothing; "busy" holds only when holdOn lists it."""
    b = cfg["battery"]
    if b["hold"] and signals.get("onBattery") is True:
        pct = signals.get("batteryPercent")
        if pct is None or pct < b["belowPercent"]:
            return "hold-battery"
    st = signals.get("state")
    if st in cfg["holdOn"]:
        return "hold-" + st
    if speed == "paused" or stage_by_id(cfg, speed)["cpuPercent"] <= 0:
        return "hold-paused"
    if fullscreen_game(signals):
        return gaming if stage_by_id(cfg, gaming)["cpuPercent"] > 0 else "hold-fullscreen"
    idle = signals.get("idleSec")
    if isinstance(idle, (int, float)) and idle >= cfg["awaySec"]:
        return cfg["awayStage"]
    return speed


def reserve_cap(cfg, cores):
    """The highest CPU share (percent of the whole PC) any stage may use: the reserved cores stay free."""
    cores = max(1, int(cores or 1))
    keep = min(cfg["reserve"]["cores"], cores - 1)
    return max(1.0, 100.0 * (cores - keep) / cores)


def effective_percent(cfg, sid, cores):
    s = stage_by_id(cfg, sid)
    return 0.0 if s is None else min(float(s["cpuPercent"]), reserve_cap(cfg, cores))


def step_down(cfg, sid, steps=1):
    """The stage `steps` slower than sid, never below the slowest running stage (a step never pauses the job)."""
    i = stage_index(cfg, sid)
    if i < 0:
        return sid
    floor = next((k for k, s in enumerate(cfg["stages"]) if s["cpuPercent"] > 0), i)
    return cfg["stages"][max(floor, min(i, i - steps))]["id"]


# Video quality in Settings > Clips (D502 Part 2): Standard / High (default) / Best.
# Migrates older clips.taskQuality values (fast -> standard, balanced -> high, best -> best).
QUALITIES = ("standard", "high", "best")
DEFAULT_QUALITY = "high"
QUALITY_MIGRATION = {
    "fast": "standard",
    "balanced": "high",
    "best": "best",
    "standard": "standard",
    "high": "high",
}


def migrate_quality(q, default=DEFAULT_QUALITY):
    """Map an older or current quality id to standard | high | best, else default."""
    return QUALITY_MIGRATION.get(q, default) if isinstance(q, str) else default


# ---------------------------------------------------------------- history and estimates

def read_history(data_dir):
    try:
        with open(os.path.join(data_dir, HISTORY_FILE), encoding="utf-8") as f:
            j = json.load(f)
        return j if isinstance(j, dict) and isinstance(j.get("types"), dict) else {"version": 1, "types": {}}
    except (OSError, ValueError):
        return {"version": 1, "types": {}}


def record_job(data_dir, job_type, m, now=None):
    """Adds one finished job's measurements to <data>/clips/speed-history.json. m: {cpuSec, wallSec, outSec?,
    peakPrivateMB, peakVramMB?, diskMB}. Averages are moving (newest weighs 1/3), peaks keep the highest."""
    if not data_dir or not isinstance(job_type, str) or not job_type or not _num(m.get("cpuSec"), 0, 1e9):
        return None
    h = read_history(data_dir)
    t = h["types"].get(job_type) if isinstance(h["types"].get(job_type), dict) else {}
    n = int(t.get("jobs", 0)) if _num(t.get("jobs"), 0, 1e9) else 0
    avg = lambda old, new: new if not _num(old, 0, 1e12) or n == 0 else round(old + (new - old) / min(n + 1, 3), 3)  # noqa: E731
    t["cpuSecPerJob"] = avg(t.get("cpuSecPerJob"), float(m["cpuSec"]))
    if _num(m.get("outSec"), 0.001, 1e9):
        t["cpuSecPerOutSec"] = avg(t.get("cpuSecPerOutSec"), float(m["cpuSec"]) / m["outSec"])
    for k in ("peakPrivateMB", "peakVramMB", "diskMB"):
        if _num(m.get(k), 0, 1e9):
            t[k] = max(float(t.get(k, 0) if _num(t.get(k), 0, 1e9) else 0), round(float(m[k]), 1))
    if _num(m.get("wallSec"), 0, 1e9):
        t["lastWallSec"] = round(float(m["wallSec"]), 1)
    t["jobs"] = n + 1
    t["updated"] = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now))
    h["types"][job_type] = t
    path = os.path.join(data_dir, HISTORY_FILE)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(h, f, indent=2)
    os.replace(tmp, path)
    return h


def estimate_minutes(cpu_sec, percent, cores):
    """Minutes a job of cpu_sec processor-seconds takes at `percent` of a `cores`-core PC (CPU-bound estimate; the
    studio shows the same formula, services/studio-ui/speed-stages.mjs). None when it cannot run (0 %) or no history."""
    if not _num(cpu_sec, 0, 1e12) or not _num(percent, 0.001, 100) or not cores:
        return None
    return cpu_sec / (cores * percent / 100.0) / 60.0


def estimate_line(cfg, sid, cpu_sec, cores):
    """'Balanced: about 35 min' (plain words), or just the name when there is no history yet."""
    s = stage_by_id(cfg, sid)
    mins = estimate_minutes(cpu_sec, effective_percent(cfg, sid, cores), cores) if s else None
    if s is None:
        return ""
    if mins is None:
        return s["name"]
    return f"{s['name']}: about {max(1, round(mins))} min" if mins < 90 else f"{s['name']}: about {mins / 60:.1f} h"


# ---------------------------------------------------------------- bottleneck prediction

def predict_bottlenecks(probe, peaks, cfg, sid):
    """Pure. probe: {freeRamMB, freeVramMB?, freeDiskMB, live}; peaks: the job type's history entry. -> list of
    {"what", "text"} plus a suggested slower stage (or None) as (warnings, suggest)."""
    warn = []
    r = cfg["reserve"]
    need_ram = float(peaks.get("peakPrivateMB") or 0) + r["ramGB"] * 1024
    if _num(probe.get("freeRamMB"), 0, 1e9) and peaks.get("peakPrivateMB") and probe["freeRamMB"] < need_ram:
        warn.append({"what": "ram", "text": f"Memory is tight: this job used up to {peaks['peakPrivateMB'] / 1024:.1f} GB "
                     f"and only {probe['freeRamMB'] / 1024:.1f} GB is free. Close a browser or a game, or pick a slower speed."})
    if _num(probe.get("freeVramMB"), 0, 1e9) and peaks.get("peakVramMB") and \
            probe["freeVramMB"] < float(peaks["peakVramMB"]) + r["vramMB"]:
        warn.append({"what": "vram", "text": "Graphics memory is tight: the game or the studio may stutter while this runs."})
    if _num(probe.get("freeDiskMB"), 0, 1e12) and peaks.get("diskMB") and probe["freeDiskMB"] < float(peaks["diskMB"]) * 1.5:
        warn.append({"what": "disk", "text": f"The clips drive is nearly full: this job writes about {peaks['diskMB'] / 1024:.1f} GB "
                     f"and {probe['freeDiskMB'] / 1024:.1f} GB is free. Free some space first."})
    if probe.get("live"):
        warn.append({"what": "nvenc", "text": "The stream uses the video encoder now: clip work waits until it ends."})
    suggest = None
    if any(w["what"] in ("ram", "vram") for w in warn):
        down = step_down(cfg, sid, 2)
        suggest = down if down != sid else None
    return warn, suggest


# ---------------------------------------------------------------- reserved room watcher

class RoomWatcher:
    """Lowers the running stage one step when the reserved room is crossed (too little free memory, or other programs
    need the reserved cores) and raises it back one step after steadySec of room. step() -> (offset, reason|None):
    offset is how many steps below the chosen stage the job runs now (0 or negative)."""

    def __init__(self, cfg, cores):
        self.cfg, self.cores = cfg, max(1, int(cores or 1))
        self.offset, self.ok_since, self.last_change = 0, None, None

    def crossed(self, sample):
        r = self.cfg["reserve"]
        if _num(sample.get("freeRamMB"), 0, 1e9) and sample["freeRamMB"] < r["ramGB"] * 1024:
            return "ram"
        other = sample.get("otherBusyCores")  # cores busy with work outside the clip job
        if _num(other, 0, 1024) and self.cores - other - (sample.get("jobCores") or 0) < min(r["cores"], self.cores - 1):
            return "cpu"
        return None

    def step(self, sample, now, max_steps):
        why = self.crossed(sample)
        if why:
            self.ok_since = None
            if (self.last_change is None or now - self.last_change >= 5.0) and -self.offset < max_steps:
                self.offset -= 1
                self.last_change = now
                return self.offset, why
            return self.offset, None
        if self.offset < 0:
            if self.ok_since is None:
                self.ok_since = now
            elif now - self.ok_since >= self.cfg["reserve"]["steadySec"]:
                self.offset += 1
                self.ok_since, self.last_change = now, now
                return self.offset, "raised"
        return self.offset, None


ROOM_TEXT = {"ram": "the PC is short of memory", "cpu": "other programs need the processor"}


# ---------------------------------------------------------------- leak detection

def slope_mb_per_min(samples):
    """Least-squares slope of [(t_sec, mb), ...] in MB per minute (None for < 2 samples)."""
    if len(samples) < 2:
        return None
    n = len(samples)
    mt = sum(t for t, _ in samples) / n
    mm = sum(m for _, m in samples) / n
    den = sum((t - mt) ** 2 for t, _ in samples)
    if den <= 0:
        return None
    return sum((t - mt) * (m - mm) for t, m in samples) / den * 60.0


def looks_like_leak(samples, cfg):
    """Steady growth: the last leakSamples samples rise (at most one dip) with a slope over leakMBPerMin. A filter that
    buffers on purpose rises then levels off; a leak keeps rising."""
    m = cfg["memory"]
    tail = samples[-m["leakSamples"]:]
    if len(tail) < m["leakSamples"]:
        return False
    dips = sum(1 for a, b in zip(tail, tail[1:]) if b[1] < a[1])
    s = slope_mb_per_min(tail)
    late = slope_mb_per_min(tail[len(tail) // 2:])  # still rising at the end: not a one-off jump that levelled off
    return dips <= 1 and s is not None and late is not None and min(s, late) >= m["leakMBPerMin"]


def app_floor_rise(samples, cfg):
    """D533: the studio and host leak check. Their memory swings by hundreds of MB on purpose (replay buffer, browser
    layers), so a few minutes of rise says nothing. [(t_sec, mb)] covering at least app.minSpanMin minutes is cut in
    three equal time thirds; a leak is a floor (the lowest value of each third) that rises third by third, at
    app.floorMBPerMin or more from the first third to the last. -> the floor's rise in MB per minute, or None."""
    a = cfg["memory"]["app"]
    if len(samples) < 3:
        return None
    t0, t1 = samples[0][0], samples[-1][0]
    span = t1 - t0
    if span < float(a["minSpanMin"]) * 60.0:
        return None
    floors, mids = [], []
    for k in range(3):
        lo, hi = t0 + span * k / 3.0, t0 + span * (k + 1) / 3.0
        part = [m for t, m in samples if lo <= t < hi or (k == 2 and t == hi)]
        if not part:
            return None
        floors.append(min(part))
        mids.append((lo + hi) / 2.0)
    if not floors[0] < floors[1] < floors[2]:
        return None
    rate = (floors[2] - floors[0]) / ((mids[2] - mids[0]) / 60.0)
    return rate if rate >= float(a["floorMBPerMin"]) else None


def job_memory_limit(cfg, total_ram_bytes):
    """min(maxGB, fractionOfRam x RAM) in bytes (generous: it only stops a runaway job)."""
    m = cfg["memory"]
    cap = int(m["maxGB"] * 1024 ** 3)
    return min(cap, int(total_ram_bytes * m["fractionOfRam"])) if total_ram_bytes else cap


# ---------------------------------------------------------------- Windows: job object, EcoQoS, memory, probes

_CPU_ENABLE, _CPU_HARD_CAP = 0x1, 0x4
_JOB_CPU_RATE = 15  # JobObjectCpuRateControlInformation
_JOB_EXTENDED = 9
_JOB_BASIC_ACCOUNTING = 1
_JOB_PID_LIST = 3
_LIMIT_KILL_ON_CLOSE, _LIMIT_JOB_MEMORY = 0x2000, 0x200


def _api():
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p]
    return ctypes, wintypes, k


def _structs():
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class CPU(ctypes.Structure):
        _fields_ = [("ControlFlags", wintypes.DWORD), ("CpuRate", wintypes.DWORD)]

    class BASIC(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

    class IO(ctypes.Structure):
        _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOps", "WriteOps", "OtherOps", "ReadBytes", "WriteBytes", "OtherBytes")]

    class EXT(ctypes.Structure):
        _fields_ = [("Basic", BASIC), ("Io", IO), ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    class ACCT(ctypes.Structure):
        _fields_ = [("TotalUserTime", ctypes.c_int64), ("TotalKernelTime", ctypes.c_int64),
                    ("ThisPeriodTotalUserTime", ctypes.c_int64), ("ThisPeriodTotalKernelTime", ctypes.c_int64),
                    ("TotalPageFaultCount", wintypes.DWORD), ("TotalProcesses", wintypes.DWORD),
                    ("ActiveProcesses", wintypes.DWORD), ("TotalTerminatedProcesses", wintypes.DWORD)]
    return CPU, EXT, ACCT


def set_cpu_cap(job, percent):
    """Hard cap of the job's CPU use at `percent` of the whole PC (JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, hard cap);
    100 or more removes the cap. Changes live. -> True when Windows took it; False elsewhere or on refusal."""
    if os.name != "nt" or job is None:
        return False
    ctypes, _w, k = _api()
    CPU, _e, _a = _structs()
    info = CPU()
    if percent < 100:
        info.ControlFlags = _CPU_ENABLE | _CPU_HARD_CAP
        info.CpuRate = max(1, min(10000, int(round(percent * 100))))  # in 1/100 of a percent
    return bool(k.SetInformationJobObject(job, _JOB_CPU_RATE, ctypes.byref(info), ctypes.sizeof(info)))


def query_cpu_cap(job):
    """(ControlFlags, CpuRate) of the job, or None."""
    if os.name != "nt" or job is None:
        return None
    ctypes, _w, k = _api()
    CPU, _e, _a = _structs()
    info = CPU()
    if not k.QueryInformationJobObject(job, _JOB_CPU_RATE, ctypes.byref(info), ctypes.sizeof(info), None):
        return None
    return info.ControlFlags, info.CpuRate


def set_job_memory_limit(job, limit_bytes):
    """Kill-on-close stays on; adds JOB_OBJECT_LIMIT_JOB_MEMORY (the job's committed memory cannot pass limit_bytes:
    an allocation over it fails, so a runaway child ends instead of freezing the PC). -> True when taken."""
    if os.name != "nt" or job is None or not limit_bytes:
        return False
    ctypes, _w, k = _api()
    _c, EXT, _a = _structs()
    info = EXT()
    info.Basic.LimitFlags = _LIMIT_KILL_ON_CLOSE | _LIMIT_JOB_MEMORY
    info.JobMemoryLimit = int(limit_bytes)
    return bool(k.SetInformationJobObject(job, _JOB_EXTENDED, ctypes.byref(info), ctypes.sizeof(info)))


def job_stats(job):
    """{cpuSec, peakJobMB, limitMB, writeMB} of the job, or None."""
    if os.name != "nt" or job is None:
        return None
    ctypes, _w, k = _api()
    _c, EXT, ACCT = _structs()
    e, a = EXT(), ACCT()
    if not k.QueryInformationJobObject(job, _JOB_EXTENDED, ctypes.byref(e), ctypes.sizeof(e), None) or \
            not k.QueryInformationJobObject(job, _JOB_BASIC_ACCOUNTING, ctypes.byref(a), ctypes.sizeof(a), None):
        return None
    mb = 1024.0 * 1024.0
    return {"cpuSec": (a.TotalUserTime + a.TotalKernelTime) / 1e7, "peakJobMB": e.PeakJobMemoryUsed / mb,
            "limitMB": e.JobMemoryLimit / mb if e.Basic.LimitFlags & _LIMIT_JOB_MEMORY else None,
            "writeMB": e.Io.WriteBytes / mb}


def job_pids(job):
    if os.name != "nt" or job is None:
        return []
    ctypes, wintypes, k = _api()

    class PIDS(ctypes.Structure):
        _fields_ = [("Assigned", wintypes.DWORD), ("InList", wintypes.DWORD), ("Ids", ctypes.c_size_t * 256)]
    p = PIDS()
    if not k.QueryInformationJobObject(job, _JOB_PID_LIST, ctypes.byref(p), ctypes.sizeof(p), None):
        return []
    return [int(p.Ids[i]) for i in range(min(p.InList, 256))]


def eco_qos(process_handle, on=True):
    """EcoQoS (Efficiency mode: PROCESS_POWER_THROTTLING_EXECUTION_SPEED) for one process. -> True when taken."""
    if os.name != "nt" or not process_handle:
        return False
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class PT(ctypes.Structure):
        _fields_ = [("Version", wintypes.ULONG), ("ControlMask", wintypes.ULONG), ("StateMask", wintypes.ULONG)]
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.SetProcessInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    pt = PT(1, 0x1, 0x1 if on else 0x0)  # PROCESS_POWER_THROTTLING_CURRENT_VERSION, EXECUTION_SPEED
    try:
        return bool(k.SetProcessInformation(wintypes.HANDLE(int(process_handle)), 4, ctypes.byref(pt), ctypes.sizeof(pt)))
    except (OSError, AttributeError):
        return False


_DLLS = {}


def _dll(name):
    """Cached WinDLL handles (the memory watch runs for hours)."""
    if name not in _DLLS:
        import ctypes  # noqa: PLC0415
        from ctypes import wintypes  # noqa: PLC0415
        d = ctypes.WinDLL(name, use_last_error=True)
        if name == "kernel32":
            d.OpenProcess.restype = wintypes.HANDLE
            d.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        _DLLS[name] = d
    return _DLLS[name]


def _open(pid, access=0x1000):  # PROCESS_QUERY_LIMITED_INFORMATION only (enough for memory info on Windows 8.1+)
    k = _dll("kernel32")
    return k, k.OpenProcess(access, False, pid)


def eco_qos_pid(pid):
    """EcoQoS for a process by pid (PROCESS_SET_INFORMATION 0x0200). -> True when taken."""
    if os.name != "nt":
        return False
    from ctypes import wintypes  # noqa: PLC0415
    k, h = _open(pid, 0x0200)
    if not h:
        return False
    try:
        return eco_qos(h)
    finally:
        k.CloseHandle(wintypes.HANDLE(h))


def priority_class_pid(pid, idle):
    """D496: Idle (a task set to Background) or Below normal (any other) for one process by pid; never higher than Below
    normal, so a clip task never competes with the stream. -> True when taken."""
    if os.name != "nt":
        return False
    from ctypes import wintypes  # noqa: PLC0415
    k, h = _open(pid, 0x0200)
    if not h:
        return False
    try:
        k.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        return bool(k.SetPriorityClass(wintypes.HANDLE(h), 0x40 if idle else 0x4000))
    finally:
        k.CloseHandle(wintypes.HANDLE(h))


def private_mb(pid):
    """Private bytes (commit) of one process in MB, or None. Read only."""
    if os.name != "nt":
        return None
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class PMC(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + \
                   [(n, ctypes.c_size_t) for n in ("PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage",
                    "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage",
                    "PeakPagefileUsage", "PrivateUsage")]
    k, h = _open(pid)
    if not h:
        return None
    try:
        ps = _dll("psapi")
        ps.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
        c = PMC()
        c.cb = ctypes.sizeof(c)
        return c.PrivateUsage / 1048576.0 if ps.GetProcessMemoryInfo(h, ctypes.byref(c), c.cb) else None
    finally:
        k.CloseHandle(wintypes.HANDLE(h))


_APP_PIDS = {"at": None, "pids": []}


def app_pids(root=None, now=None, every=300.0):
    """PIDs of the studio and host processes of the installed app, matched by their exe path under a known install
    root (install_root.install_roots: the folder the installer recorded and the old %LOCALAPPDATA%\\Ujwalam; or the
    given root) - never by name; read only. Rescanned at most every 5 min."""
    if os.name != "nt":
        return []
    now = time.monotonic() if now is None else now
    if _APP_PIDS["at"] is not None and now - _APP_PIDS["at"] < every:
        return list(_APP_PIDS["pids"])
    import install_root  # noqa: PLC0415 - sibling module (services/clip on sys.path)
    roots = [root] if root else install_root.install_roots()
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415
    ps = _dll("psapi")
    arr, need = (wintypes.DWORD * 4096)(), wintypes.DWORD()
    if not ps.EnumProcesses(arr, ctypes.sizeof(arr), ctypes.byref(need)):
        return []
    out = []
    for pid in arr[:need.value // 4]:
        k, h = _open(pid, 0x1000)
        if not h:
            continue
        try:
            buf, n = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
            k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.c_void_p]
            if k.QueryFullProcessImageNameW(wintypes.HANDLE(h), 0, buf, ctypes.byref(n)):
                if install_root.root_of(buf.value, roots) and buf.value.lower().endswith(".exe"):
                    out.append(int(pid))
        finally:
            k.CloseHandle(wintypes.HANDLE(h))
    _APP_PIDS.update(at=now, pids=out)
    return out


def ram_mb():
    """(freeMB, totalMB) of physical memory, or (None, None)."""
    if os.name != "nt":
        return None, None
    import ctypes  # noqa: PLC0415
    from ctypes import wintypes  # noqa: PLC0415

    class MS(ctypes.Structure):
        _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD)] + \
                   [(n, ctypes.c_uint64) for n in ("ullTotalPhys", "ullAvailPhys", "ullTotalPageFile", "ullAvailPageFile",
                                                   "ullTotalVirtual", "ullAvailVirtual", "ullAvailExtendedVirtual")]
    m = MS()
    m.dwLength = ctypes.sizeof(m)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)):
        return None, None
    return m.ullAvailPhys / 1048576.0, m.ullTotalPhys / 1048576.0


class CpuMeter:
    """Busy cores of the whole PC between two calls (GetSystemTimes)."""

    def __init__(self):
        self.prev = self._read()

    @staticmethod
    def _read():
        if os.name != "nt":
            return None
        import ctypes  # noqa: PLC0415
        i, k, u = ctypes.c_uint64(), ctypes.c_uint64(), ctypes.c_uint64()
        if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(i), ctypes.byref(k), ctypes.byref(u)):
            return None
        return i.value, k.value + u.value  # kernel time includes idle

    def busy_cores(self, cores):
        cur = self._read()
        prev, self.prev = self.prev, cur
        if not cur or not prev or cur[1] <= prev[1]:
            return None
        idle, total = cur[0] - prev[0], cur[1] - prev[1]
        return max(0.0, cores * (1.0 - idle / total))


def free_vram_mb():
    """Free memory of the first NVIDIA GPU (nvidia-smi, as music_gen uses it; no window), or None."""
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True,
                           text=True, timeout=10, stdin=subprocess.DEVNULL, **NO_WINDOW)
        return int(r.stdout.strip().splitlines()[0]) if r.returncode == 0 else None
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def probe_system(out_dir=None, live=False, vram=True):
    free, _t = ram_mb()
    disk = None
    try:
        disk = shutil.disk_usage(out_dir).free / 1048576.0 if out_dir else None
    except OSError:
        disk = None
    return {"freeRamMB": free, "freeVramMB": free_vram_mb() if vram else None, "freeDiskMB": disk, "live": bool(live)}
