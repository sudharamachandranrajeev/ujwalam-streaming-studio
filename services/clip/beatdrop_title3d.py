# SPDX-License-Identifier: GPL-3.0-or-later
"""D476 track D (user 2026-12-03: the title text effects look "outdated and janky"; design the text in 3D like the
reference videos): the "blender-3d" title backend for the BeatDrop intro title (beatdrop_titles).

Each title line ("<brand> presents", the song title) is rendered by Blender (background mode, Eevee, transparent film,
motion blur) as straight-alpha RGBA PNG frames: an extruded, bevelled 3D text with the look of the title-3d preset
(ice by default, chrome as the other preset), a short camera orbit past it and a slam entrance (pop -> 1 over inMs,
under 600 ms). Blender is driven by a JSON job file (job_for) read by services/clip/blender/title3d.py; no Python is
built from strings. Renders are cached in the job's work folder by (job, Blender version), so a retake with the same
text, look, size and length does not render again.

compose() then lays the lines out on the output timeline: each frame is moved to the title anchor and warped with the
per-frame homography the pin tracked (beatdrop_titles.pin: segment "hom"), so the text sits on the tracked surface;
a piece without a track gets the text in screen space (as the ASS title). A soft glow in the look's colour goes under
the text, the exit is a fade over outMs (under 400 ms). The result is a PNG sequence that the montage render overlays
(clip_montage.render_argv title["overlay"]) before the ASS burn (the hero name stays ASS).

Fallback: Blender missing, failing, over its time limit, or a stream or recording starting (stop()) -> that line is
drawn by the ASS backend as before, with a plan log line. Blender runs only off air (stop() is asked before it starts
and while it runs), at below-normal priority with a capped thread count (clip_common.run_tool).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess

from clip_common import REPO_ROOT, STOPPED_RC, ClipError, run_tool, step_detail

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "blender", "title3d.py")
CACHE_DIR = "beatdrop-title3d"  # in the job's work folder: kept between runs (retakes)
COMP_DIR = "beatdrop-title3d-comp"  # the composited PNG sequence for one render; removed after it
COMP_PATTERN = "c_%05d.png"
DONE = "done.json"
RENDERED = "rendered.json"  # D534: the Blender script's marker for a finished job of a shared run (blender/title3d.py)
SHARED_KEY = "sharedCacheDir"  # D534: cfg key (set at run time by beatdrop.make): <data folder>/clips/cache
GPU_TAG = "ujwalam-gpu: "  # D534: the Blender scripts' line naming the GPU they drew with
LAST_GPU = {"line": None}  # the last line read from a Blender run (plan log evidence)


class Fallback(Exception):
    """This line cannot be rendered in 3D now; the reason goes in the plan log and the ASS title draws it."""


class TimedOut(Fallback):
    """Blender ran over its time limit (D514 review: the reel names stop trying Blender for the rest of the run)."""


# ------------------------------------------------------------------------------------------------ data
def settings(cfg, env=None):
    """cfg["titles"] -> {"backend", "exe" (absolute or None), "timeLimitSec", "cacheKeep", "threads"}.
    D499: the exe is UJWALAM_BLENDER when set (the studio sets it for each clip job from the one lookup order,
    services/common/blender.mjs: the copy Settings downloaded, the repo's .vendor, Program Files); else the data's path
    relative to the app folder (a clip run started by hand in a checkout)."""
    env = os.environ if env is None else env
    tc = cfg.get("titles") or {}
    bl = tc.get("blender") or {}
    rel = bl.get("exe")
    exe = None
    given = env.get("UJWALAM_BLENDER")
    if (isinstance(given, str) and os.path.isabs(given) and os.path.basename(given).lower() == "blender.exe"
            and os.path.isfile(given)):  # removed since the job started: the data's path instead
        exe = os.path.normpath(given)
    elif (isinstance(rel, str) and rel and not os.path.isabs(rel) and rel[0] not in "/\\"
            and ".." not in rel.replace("\\", "/").split("/")):
        exe = os.path.normpath(os.path.join(REPO_ROOT, rel))
    return {"backend": tc.get("backend") or "ass", "exe": exe,
            "timeLimitSec": float(bl.get("timeLimitSec") or 900), "cacheKeep": int(bl.get("cacheKeep") or 6),
            "threads": int(bl.get("threads") or 4), "cacheRoot": shared_cache(cfg, CACHE_DIR),
            "cacheMaxMB": float(bl.get("cacheMaxMB") or 1024)}


def shared_cache(cfg, name):
    """D534: <data folder>/clips/cache/<name> when the run has a data folder (beatdrop.make puts it in cfg under
    SHARED_KEY), shared by every BeatDrop run (a retake, the next session, the V cut); None: the job folder's own cache
    as before (tests, a run without a data folder)."""
    d = cfg.get(SHARED_KEY)
    return os.path.join(d, name) if isinstance(d, str) and os.path.isabs(d) else None


def _rgb(hexs):
    """'#RRGGBB' -> linear RGB floats for Blender's colour inputs (sRGB transfer undone)."""
    h = str(hexs).lstrip("#")
    if len(h) != 6:
        raise ClipError(f"title-3d: bad colour {hexs!r}")

    def lin(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return [round(lin(int(h[i:i + 2], 16)), 5) for i in (0, 2, 4)]


def _bgr8(hexs):
    h = str(hexs).lstrip("#")
    return [int(h[4:6], 16), int(h[2:4], 16), int(h[0:2], 16)]


def job_for(text, role, font, p, frame, frames, fps=60, threads=4):
    """The Blender job (pure data) for one title line. p: title-3d params; frame: the output size of the cut."""
    return {
        "text": text.upper() if p.get("allCaps", True) else text, "font": font, "frames": int(frames), "width": int(frame["width"]), "height": int(frame["height"]),
        "fps": int(fps), "samples": int(p["samples"]), "shutter": float(p["shutter"]),
        "viewTransform": p["viewTransform"], "threads": int(threads),
        "geometry": {"extrude": float(p["extrude"]), "bevel": float(p["bevel"]),
                     "bevelResolution": int(p["bevelResolution"]), "spacing": float(p["spacing"]),
                     "wordSpacing": float(p["wordSpacing"])},
        "material": {"base": _rgb(p["baseColour"]), "side": _rgb(p["sideColour"]), "metallic": float(p["metallic"]), "roughness": float(p["roughness"]),
                     "emission": _rgb(p["emissionColour"]), "emissionStrength": float(p["emissionStrength"]),
                     "coat": float(p["coat"])},
        "world": {"sky": _rgb(p["skyColour"]), "ground": _rgb(p["groundColour"]), "strength": float(p["worldStrength"])},
        "lights": {"key": float(p["keyLight"]), "rim": float(p["rimLight"])},
        "camera": {"lensMm": float(p["lensMm"]), "azimuthDeg": [float(p["azimuthStartDeg"]), float(p["azimuthEndDeg"])],
                   "elevationDeg": [float(p["elevationStartDeg"]), float(p["elevationEndDeg"])],
                   "distance": [float(p["distanceStart"]), float(p["distanceEnd"])]},
        "entrance": {"inFrames": max(1, int(round(float(p["inMs"]) / 1000.0 * fps))), "pop": float(p["pop"]),
                     "settleDeg": float(p["settleDeg"])},
        "fit": {"widthOfFrame": float(p["widthOfFrame"]), "heightOfFrame": float(p["heightOfFrame"]),
                "scale": float(p["presentsScale"]) if role == "presents" else 1.0},
    }


_HASHES = {}


def file_hash(path):
    """SHA-256 (first 16 hex) of a file's bytes, cached per path, size and mtime; None when it cannot be read."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    k = (path, st.st_size, st.st_mtime_ns)
    if k not in _HASHES:
        h = hashlib.sha256()
        try:
            with open(path, "rb") as fh:
                for b in iter(lambda: fh.read(1 << 20), b""):
                    h.update(b)
        except OSError:
            return None
        _HASHES[k] = h.hexdigest()[:16]
    return _HASHES[k]


def cache_key(job, version, script=SCRIPT):
    """Same job (text, font file, look, preset, size, frames, camera) + same Blender version + same Blender script ->
    same key. The output folder is not part of it. D534 (one cache shared by every run): the font and the script count
    by their content (SHA-256), so a changed font or script never reuses an old render."""
    j = dict(job)
    j.pop("out", None)
    j.pop("threads", None)
    f = j.get("font") or ""
    j["font"] = [os.path.basename(f), file_hash(f)]
    raw = json.dumps([j, str(version), file_hash(script)], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


_VERSIONS = {}


def blender_version(exe, timeout=120):
    """'Blender 5.3.0 (hash ...)' from blender --version (cached per exe, size and mtime); None when it cannot run
    (D514 review: also when it cannot start at all, e.g. not a valid program)."""
    try:
        st = os.stat(exe)
    except OSError:
        return None
    k = (exe, st.st_size, st.st_mtime_ns)
    if k not in _VERSIONS:
        try:
            r = run_tool([exe, "-b", "--factory-startup", "--version"], timeout=timeout, pacing=False)
        except (OSError, subprocess.SubprocessError):
            return None
        lines = [x.strip() for x in (r.stdout or "").splitlines() if x.strip().startswith("Blender ")]
        _VERSIONS[k] = lines[0] if r.returncode == 0 and lines else None
    return _VERSIONS[k]


# ------------------------------------------------------------------------------------------------ Blender
def _frames_ok(d, n):
    return all(os.path.isfile(os.path.join(d, f"f_{i:04d}.png")) for i in range(1, n + 1))


def _frames_made(d):
    """How many frames Blender has written into d so far (D532: the task's count while it renders)."""
    try:
        return sum(1 for x in os.listdir(d) if x.startswith("f_") and x.endswith(".png"))
    except OSError:
        return 0


def render_line(exe, version, job, wd, set_, stop=None, run=None, script=SCRIPT, cache_root=None, env=None):
    """Renders one line (or finds it in the cache) -> the folder holding f_0001.png ... f_<frames>.png.
    Raises Fallback (missing Blender, on air, failure, time limit). run: run_tool stand-in (tests).
    D514 (reel 3D names): script = the Blender script, cache_root = the cache folder (default wd/beatdrop-title3d),
    env = extra environment for the Blender child only."""
    if not exe or not os.path.isfile(exe):
        raise Fallback("Blender not found")
    if not version:
        raise Fallback("Blender does not start (no version)")
    key = cache_key(job, version, script)
    root = cache_root or os.path.join(wd, CACHE_DIR)
    d = os.path.join(root, key)
    n = int(job["frames"])
    if is_cached(d, n):
        os.utime(d)  # most recently used: kept by the cache trim
        return d, True
    if stop is not None and stop():
        raise Fallback("on air: Blender runs only off air")
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d, exist_ok=True)
    jf = os.path.join(d, "job.json")
    with open(jf, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(dict(job, out=d), fh, indent=1)
    argv = [exe, "-b", "--factory-startup", "-noaudio", "-t", str(int(set_["threads"])), "--python-exit-code", "1",
            "-P", script, "--", jf]
    kw = {"env": env} if env else {}
    if run is None:  # D532: the frames written so far are the step's count ("3D title frame 12 of 30"), never silence
        kw["on_poll"] = lambda: step_detail(f"3D title frame {_frames_made(d)} of {n}")
    try:
        r = (run or run_tool)(argv, cwd=d, timeout=float(set_["timeLimitSec"]), stop=stop, poll_sec=0.5, **kw)
    except subprocess.TimeoutExpired:
        shutil.rmtree(d, ignore_errors=True)
        raise TimedOut(f"Blender took longer than {set_['timeLimitSec']:g} s") from None
    read_gpu(r)
    if r.returncode == STOPPED_RC:
        shutil.rmtree(d, ignore_errors=True)
        raise Fallback("on air: Blender stopped")
    if r.returncode != 0 or not _frames_ok(d, n):
        tail = ((r.stderr or "") + (r.stdout or ""))[-200:].replace("\n", " ")
        shutil.rmtree(d, ignore_errors=True)
        raise Fallback(f"Blender failed (exit {r.returncode}): {tail}")
    finish(d, n, version)
    os.remove(jf)  # the job holds the line's text; the frames are all a retake needs
    return d, False


def is_cached(d, n):
    """A finished render of n frames in d (marked most recently used: kept by the cache trim)."""
    if os.path.isfile(os.path.join(d, DONE)) and _frames_ok(d, n):
        os.utime(d)
        return True
    return False


def finish(d, n, version, **extra):
    """Marks a render folder done (the Blender script's per-job marker goes)."""
    try:
        os.remove(os.path.join(d, RENDERED))
    except OSError:
        pass
    with open(os.path.join(d, DONE), "w", encoding="utf-8", newline="\n") as fh:
        json.dump(dict({"frames": n, "version": version}, **extra), fh)


def read_gpu(r):
    """D534: the Blender script's 'ujwalam-gpu: vendor | renderer | backend' line -> LAST_GPU (None when absent)."""
    for x in (getattr(r, "stdout", None) or "").splitlines():
        if x.startswith(GPU_TAG):
            LAST_GPU["line"] = x[len(GPU_TAG):].strip()
            return LAST_GPU["line"]
    return None


def run_batch(exe, todo, set_, stop=None, run=None, script=SCRIPT, root=".", env=None, label="3D title"):
    """D534: renders todo [(job, folder)] in ONE Blender process (the script's run_jobs: each job from factory
    settings, so each result is the same as from a process of its own) instead of one process per job: Blender's start
    (about 2-5 s) and its shader compile are paid once. Every folder is emptied first. -> (finished folders,
    "timeout" | "stopped" | "failed: <tail>" | None). A finished folder has all its frames and the script's marker;
    it is marked DONE by the caller. The time limit is timeLimitSec per job."""
    os.makedirs(root, exist_ok=True)
    for job, d in todo:
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d, exist_ok=True)
    jf = os.path.join(root, f"batch-{os.getpid()}.json")  # a file: never taken for a render by the trim
    with open(jf, "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"jobs": [dict(job, out=d) for job, d in todo]}, fh, indent=1)
    total = sum(int(job["frames"]) for job, _ in todo)
    argv = [exe, "-b", "--factory-startup", "-noaudio", "-t", str(int(set_["threads"])), "--python-exit-code", "1",
            "-P", script, "--", jf]
    kw = {"env": env} if env else {}
    if run is None:
        kw["on_poll"] = lambda: step_detail(f"{label} frame {sum(_frames_made(d) for _, d in todo)} of {total}")
    why = None
    try:
        r = (run or run_tool)(argv, cwd=root, timeout=float(set_["timeLimitSec"]) * len(todo), stop=stop,
                              poll_sec=0.5, **kw)
        read_gpu(r)
        if r.returncode == STOPPED_RC:
            why = "stopped"
        elif r.returncode != 0:
            why = "failed: " + ((r.stderr or "") + (r.stdout or ""))[-200:].replace("\n", " ")
    except subprocess.TimeoutExpired:
        why = "timeout"
    finally:
        try:
            os.remove(jf)  # it holds the lines' text
        except OSError:
            pass
    done = {d for job, d in todo
            if os.path.isfile(os.path.join(d, RENDERED)) and _frames_ok(d, int(job["frames"]))}
    return done, why


def render_lines(exe, version, jobs, wd, set_, stop=None, run=None, script=SCRIPT, cache_root=None, env=None):
    """D534: render_line for many jobs, with one Blender process for all that are not in the cache -> per job
    (folder, cached) or the Fallback that says why it cannot be drawn. A job the shared run did not finish (a crash on
    another line) is tried again on its own (render_line), so one bad line never costs the others; a time limit or a
    stream starting is not retried."""
    if not exe or not os.path.isfile(exe):
        return [Fallback("Blender not found")] * len(jobs)
    if not version:
        return [Fallback("Blender does not start (no version)")] * len(jobs)
    root = cache_root or os.path.join(wd, CACHE_DIR)
    out, todo = [None] * len(jobs), {}
    for i, job in enumerate(jobs):
        d = os.path.join(root, cache_key(job, version, script))
        if d in todo:
            todo[d][1].append(i)
        elif is_cached(d, int(job["frames"])):
            out[i] = (d, True)
        else:
            todo[d] = (job, [i])
    if len(todo) == 1:  # one render: as before
        job, idx = next(iter(todo.values()))
        try:
            got = render_line(exe, version, job, wd, set_, stop=stop, run=run, script=script, cache_root=root, env=env)
        except Fallback as e:
            got = e
        for i in idx:
            out[i] = got
        return out
    if todo and stop is not None and stop():
        for _, idx in todo.values():
            for i in idx:
                out[i] = Fallback("on air: Blender runs only off air")
        return out
    if todo:
        done, why = run_batch(exe, [(job, d) for d, (job, _) in todo.items()], set_, stop=stop, run=run,
                              script=script, root=root, env=env)
        for d, (job, idx) in todo.items():
            if d in done:
                finish(d, int(job["frames"]), version)
                got = (d, False)
            else:
                shutil.rmtree(d, ignore_errors=True)
                if why == "timeout":
                    got = TimedOut(f"Blender took longer than {set_['timeLimitSec']:g} s a line")
                elif why == "stopped":
                    got = Fallback("on air: Blender stopped")
                else:
                    try:
                        got = render_line(exe, version, job, wd, set_, stop=stop, run=run, script=script,
                                          cache_root=root, env=env)
                    except Fallback as e:
                        got = e
            for i in idx:
                out[i] = got
    return out


def _bytes(d):
    n = 0
    for base, _, files in os.walk(d):
        for f in files:
            try:
                n += os.path.getsize(os.path.join(base, f))
            except OSError:
                pass
    return n


def trim_cache(wd, keep, protect=(), cache_root=None, max_bytes=None):
    """Keeps the `keep` most recently used renders in wd/beatdrop-title3d or cache_root (and every one in protect).
    D534: keep None = no count limit; max_bytes = a size cap (the shared cache): the most recently used are kept while
    they fit, the protected ones always."""
    root = cache_root or os.path.join(wd, CACHE_DIR)
    try:
        ds = [os.path.join(root, x) for x in os.listdir(root)]
    except OSError:
        return []
    ds = sorted((x for x in ds if os.path.isdir(x)), key=os.path.getmtime, reverse=True)
    gone, total = [], 0
    for i, x in enumerate(ds):
        size = _bytes(x) if max_bytes is not None else 0
        if os.path.basename(x) in protect:
            total += size
        elif (keep is not None and i >= keep) or (max_bytes is not None and total + size > max_bytes):
            shutil.rmtree(x, ignore_errors=True)
            gone.append(os.path.basename(x))
        else:
            total += size
    return gone


# ------------------------------------------------------------------------------------------------ compositing
def anchor_matrix(frame, anchor):
    """Moves the render's centre (the text centre) onto the anchor (x, y) in output px."""
    import numpy as np  # noqa: PLC0415
    ow, oh = int(frame["width"]), int(frame["height"])
    return np.array([[1.0, 0.0, anchor[0] - ow / 2.0], [0.0, 1.0, anchor[1] - oh / 2.0], [0.0, 0.0, 1.0]])


def hom_out(hm, k):
    """A homography in tracking px -> the same in output px (tracking px x k = output px)."""
    import numpy as np  # noqa: PLC0415
    s = np.diag([k, k, 1.0])
    si = np.diag([1.0 / k, 1.0 / k, 1.0])
    return s @ np.asarray(hm, float) @ si


def place(rgba, m, size):
    """Straight-alpha RGBA (uint8, HxWx4) warped by 3x3 m into size (w, h) -> premultiplied float32 (rgb, a)."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    f = rgba.astype(np.float32) / 255.0
    pre = np.dstack([f[:, :, :3] * f[:, :, 3:4], f[:, :, 3:4]])
    if not (np.allclose(m, np.eye(3)) and pre.shape[1] == size[0] and pre.shape[0] == size[1]):
        pre = cv2.warpPerspective(pre, np.asarray(m, np.float64), size, flags=cv2.INTER_LINEAR,
                                  borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    return pre[:, :, :3], pre[:, :, 3]


def glow_under(rgb, a, colour_bgr, alpha, sigma):
    """A soft glow of the text's alpha in the look's colour under the text (premultiplied, 'over')."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    if alpha <= 0 or sigma <= 0:
        return rgb, a
    h, w = a.shape
    q = 4  # blurred at a quarter size: same look, a fraction of the time
    small = cv2.resize(a, (max(1, w // q), max(1, h // q)), interpolation=cv2.INTER_AREA)
    small = cv2.GaussianBlur(small, (0, 0), max(0.5, sigma / q))
    g = np.clip(cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR) * alpha, 0.0, 1.0)
    c = np.asarray(colour_bgr, np.float32) / 255.0
    rest = (1.0 - a)[:, :, None]
    return rgb + c[None, None, :] * (g[:, :, None] * rest), a + g * (1.0 - a)


def _under(rgb, a, colour_bgr, la):
    """A flat colour layer with alpha la under the premultiplied (rgb, a)."""
    import numpy as np  # noqa: PLC0415
    c = np.asarray(colour_bgr, np.float32) / 255.0
    rest = (1.0 - a)
    return rgb + c[None, None, :] * (la * rest)[:, :, None], a + la * rest


def outline_and_shadow(rgb, a, p, oh):
    """Track D contrast: a thin dark rim round the text and a soft drop shadow under it (premultiplied, 'over'), so
    the ice text reads on a bright sky as well as on dark footage. Sizes are fractions of the frame height."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    r = float(p["outlineOfHeight"]) * oh
    if float(p["outlineAlpha"]) > 0 and r > 0:
        k = max(1, int(round(r)))
        ring = cv2.dilate(a, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1)))
        rgb, a = _under(rgb, a, _bgr8(p["outlineColour"]), ring * float(p["outlineAlpha"]))
    sa = float(p["shadowAlpha"])
    if sa > 0:
        off = float(p["shadowOffsetOfHeight"]) * oh
        sh = cv2.warpAffine(a, np.float32([[1, 0, off], [0, 1, off]]), (a.shape[1], a.shape[0]),
                            flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        bl = float(p["shadowBlurOfHeight"]) * oh
        if bl > 0:
            sh = cv2.GaussianBlur(sh, (0, 0), bl)
        return rgb, a, _bgr8(p["shadowColour"]), np.clip(sh * sa, 0.0, 1.0)
    return rgb, a, None, None


def to_png_rgba(rgb, a):
    """Premultiplied float -> straight-alpha BGRA uint8 (cv2.imwrite order)."""
    import numpy as np  # noqa: PLC0415
    aa = np.clip(a, 0.0, 1.0)
    straight = np.where(aa[:, :, None] > 1e-4, rgb / np.maximum(aa[:, :, None], 1e-4), 0.0)
    out = np.dstack([np.clip(straight, 0.0, 1.0), aa])
    return (out * 255.0 + 0.5).astype(np.uint8)


def roi(alpha, m, size, pad):
    """The output box (x0, y0, x1, y1) that holds the drawn part of a render (alpha > 0) after m, padded for the glow
    and clipped to size; None when nothing lands in the frame."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    x, y, w, h = cv2.boundingRect((alpha > 0).astype(np.uint8))
    if w == 0 or h == 0:
        return None
    c = np.array([[x, y, 1.0], [x + w, y, 1.0], [x, y + h, 1.0], [x + w, y + h, 1.0]]) @ np.asarray(m, float).T
    if np.any(c[:, 2] <= 1e-6):  # a corner behind the plane: the whole frame
        return 0, 0, int(size[0]), int(size[1])
    px, py = c[:, 0] / c[:, 2], c[:, 1] / c[:, 2]
    x0, y0 = max(0, int(np.floor(px.min() - pad))), max(0, int(np.floor(py.min() - pad)))
    x1, y1 = min(int(size[0]), int(np.ceil(px.max() + pad))), min(int(size[1]), int(np.ceil(py.max() + pad)))
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None


def line_matrix(ln, k, frame, anchor):
    """The 3x3 that places line ln's render at output frame k: anchor move, then the segment's tracked homography
    (pin: "hom", output px, from the segment's first frame) or nothing (screen)."""
    import numpy as np  # noqa: PLC0415
    t = anchor_matrix(frame, anchor)
    for sg in ln.get("segments") or []:
        if sg["from"] <= k < sg["to"]:
            if sg.get("place") == "pin" and sg.get("hom"):
                hm = np.asarray(sg["hom"][k - sg["from"]], float).reshape(3, 3)
                return hm @ t
            break
    return t


def compose(wd, lines, frame, p, anchor_y, fps=60, stop=None):
    """lines: [(line, render folder)] -> writes wd/beatdrop-title3d-comp/c_00000.png ... one per output frame from
    the first line's start to the last line's end; -> {"overlay": pattern (relative to wd), "overlayFrom": frame}.
    Exit fade over outMs (the entrance is in the render); under the text: a dark rim, the glow, a soft drop shadow."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    from beatdrop_titles import _env  # noqa: PLC0415
    ow, oh = int(frame["width"]), int(frame["height"])
    f0 = min(ln["from"] for ln, _ in lines)
    f1 = max(ln["to"] for ln, _ in lines)
    out = os.path.join(wd, COMP_DIR)
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    anchor = (0.5 * ow, float(anchor_y))
    glow_c = _bgr8(p["glowColour"])
    sigma = float(p["glowOfHeight"]) * oh
    # room round the text for the glow, the rim and the offset, blurred shadow
    pad = 3.0 * sigma + (float(p["outlineOfHeight"]) + float(p["shadowOffsetOfHeight"])
                         + 3.0 * float(p["shadowBlurOfHeight"])) * oh + 2.0
    empty = None
    for k in range(f0, f1):
        if stop is not None and stop():
            from beatdrop import OnAir  # noqa: PLC0415
            raise OnAir("a stream or recording started while the 3D title was composited")
        rgb = np.zeros((oh, ow, 3), np.float32)
        a = np.zeros((oh, ow), np.float32)
        hit, ub = False, None
        for ln, d in lines:
            if not ln["from"] <= k < ln["to"]:
                continue
            _, op = _env(k, ln["from"], ln["to"], float(p["inMs"]), float(p["outMs"]), fps)
            if op <= 0.0:
                continue
            src = cv2.imread(os.path.join(d, f"f_{k - ln['from'] + 1:04d}.png"), cv2.IMREAD_UNCHANGED)
            if src is None or src.ndim != 3 or src.shape[2] != 4:
                raise ClipError("title-3d: a rendered frame is missing or not RGBA")
            if src.shape[1] != ow or src.shape[0] != oh:
                src = cv2.resize(src, (ow, oh), interpolation=cv2.INTER_AREA)
            sx, sy, sw, sh = cv2.boundingRect((src[:, :, 3] > 0).astype(np.uint8))
            if sw == 0 or sh == 0:
                continue
            # only the text's own area is warped and blurred (same result, much faster): the render cropped to its
            # drawn part, placed into the output box it lands in (padded for the glow)
            src = src[sy:sy + sh, sx:sx + sw]
            m = line_matrix(ln, k, frame, anchor) @ np.array([[1.0, 0.0, sx], [0.0, 1.0, sy], [0.0, 0.0, 1.0]])
            box = roi(src[:, :, 3], m, (ow, oh), pad)
            if box is None:
                continue
            x0, y0, x1, y1 = box
            mr = np.array([[1.0, 0.0, -x0], [0.0, 1.0, -y0], [0.0, 0.0, 1.0]]) @ m
            lrgb, la = place(src, mr, (x1 - x0, y1 - y0))
            ub = box if ub is None else (min(ub[0], x0), min(ub[1], y0), max(ub[2], x1), max(ub[3], y1))
            lrgb, la, sc_, sh = outline_and_shadow(lrgb, la, p, oh)
            lrgb, la = glow_under(lrgb, la, glow_c, float(p["glowAlpha"]), sigma)
            if sh is not None:
                lrgb, la = _under(lrgb, la, sc_, sh)
            lrgb, la = lrgb * op, la * op
            rgb[y0:y1, x0:x1] = lrgb + rgb[y0:y1, x0:x1] * (1.0 - la)[:, :, None]
            a[y0:y1, x0:x1] = la + a[y0:y1, x0:x1] * (1.0 - la)
            hit = True
        name = os.path.join(out, COMP_PATTERN % (k - f0))
        if not hit:
            if empty is None:
                empty = np.zeros((oh, ow, 4), np.uint8)
            cv2.imwrite(name, empty, [cv2.IMWRITE_PNG_COMPRESSION, 1])
        else:
            png = np.zeros((oh, ow, 4), np.uint8)
            x0, y0, x1, y1 = ub
            png[y0:y1, x0:x1] = to_png_rgba(rgb[y0:y1, x0:x1], a[y0:y1, x0:x1])
            cv2.imwrite(name, png, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    return {"overlay": f"{COMP_DIR}/{COMP_PATTERN}", "overlayFrom": int(f0), "overlayFrames": int(f1 - f0)}


def cleanup(wd):
    """The composited sequence goes after every render; the render cache stays (retakes)."""
    shutil.rmtree(os.path.join(wd, COMP_DIR), ignore_errors=True)


# ------------------------------------------------------------------------------------------------ the backend
def line_jobs(lines, frame, p, font, cfg, fps=60):
    """The Blender job of each title line that has frames -> [(line index, line, job)]."""
    th = settings(cfg)["threads"]
    out = []
    for i, ln in enumerate(lines):
        n = int(ln["to"]) - int(ln["from"])
        if n > 0:
            out.append((i, ln, job_for(ln["text"], ln.get("role"), font, p, frame, n, fps=fps, threads=th)))
    return out


def prepare(wd, lines, frame, p, font, anchor_y, cfg, fps=60, stop=None, run=None, version=None, also=()):
    """lines: the plan's title lines. -> (overlay dict or None, set of line indices drawn in 3D, log lines).
    A line that cannot be rendered stays for the ASS title (its index is not in the set) with a log line.
    D534: all lines render in one Blender process (render_lines), with also (more jobs: the V cut's lines) rendered
    in the same process into the cache only, so the V cut finds them there. With a data folder the cache is the shared
    one (<data>/clips/cache/beatdrop-title3d, capped at titles.blender.cacheMaxMB)."""
    import time  # noqa: PLC0415
    st = settings(cfg)
    log, done, ok = [], set(), []
    exe = st["exe"]
    root = st["cacheRoot"]
    if root:  # the job folder's old cache (before D534) is not read any more
        shutil.rmtree(os.path.join(wd, CACHE_DIR), ignore_errors=True)
    if version is None:
        version = blender_version(exe) if exe and os.path.isfile(exe) else None
    keys = set()
    items = line_jobs(lines, frame, p, font, cfg, fps=fps)
    t0 = time.monotonic()
    LAST_GPU["line"] = None
    got = render_lines(exe, version, [j for _, _, j in items] + list(also), wd, st, stop=stop, run=run,
                       cache_root=root)
    made = 0
    for (i, ln, job), g in zip(items, got):
        if isinstance(g, Fallback):
            log.append(f"title 3D: line {i + 1} ({ln.get('role')}): {g}: ASS title instead")
            continue
        d, cached = g
        made += not cached
        keys.add(os.path.basename(d))
        log.append(f"title 3D: line {i + 1} ({ln.get('role')}) {'from the cache' if cached else 'rendered'} "
                   f"({job['frames']} frames at {job['width']}x{job['height']})")
        ok.append((ln, d))
        done.add(i)
    extra = sum(1 for g in got[len(items):] if not isinstance(g, Fallback) and not g[1])
    if made or extra:
        gpu = f"; Blender drew on {LAST_GPU['line']}" if LAST_GPU["line"] else ""
        log.append(f"title 3D: {made + extra} line(s) rendered in one Blender run "
                   f"({extra} for the V cut, {time.monotonic() - t0:.1f} s{gpu})")
    keys |= {os.path.basename(g[0]) for g in got[len(items):] if not isinstance(g, Fallback)}
    if root:
        trim_cache(None, None, protect=keys, cache_root=root, max_bytes=int(st["cacheMaxMB"] * 1024 * 1024))
    else:
        trim_cache(wd, max(st["cacheKeep"], len(keys)), protect=keys)
    if not ok:
        return None, done, log
    t0 = time.monotonic()
    ov = compose(wd, ok, frame, p, anchor_y, fps=fps, stop=stop)
    log.append(f"title 3D: composited {ov['overlayFrames']} frames ({time.monotonic() - t0:.1f} s)")
    return ov, done, log

