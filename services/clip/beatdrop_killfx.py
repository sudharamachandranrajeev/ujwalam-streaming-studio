# SPDX-License-Identifier: GPL-3.0-or-later
"""D479 (user 2026-12-04: "a slight addition to beatdrop: particle effects, slight screen shake effects, realistic
smoke effects"): the BeatDrop kill effects kill-particles (a short spark, ember and debris burst round the kill) and
kill-smoke (a soft smoke puff drifting up low beside the kill). The shake was already there (shot-shake-tight).

The planner (beatdrop._Planner._on_anchor) puts them on on-beat kill anchors as effects {"fn", "at", "params",
"variant", "side"}; beatdrop_fx.graph() does not draw them. Here each one becomes a short straight-alpha RGBA PNG
sequence laid over the joined picture by the montage render (clip_montage.render_argv sprites=), after the BD4 effects
and before the titles, in the H and the V cut alike (each cut its own positions; the renders are shared).

Render: the local Blender (services/clip/blender/killfx.py; background mode, Eevee, transparent film, nothing loaded
from disk), driven by a JSON job (job_for, pure data). The title-3d Blender settings are reused (data/clip/beatdrop.json
titles.blender: the exe relative to the app folder, timeLimitSec, threads). Renders are cached in the job's work folder
(beatdrop-killfx/<key>) by (job, Blender version); a preset has `variants` seeded renders that alternate per kill, so a
montage renders at most variants x 2 sequences, and a retake none. D534: with a data folder the cache is shared by
every run (<data>/clips/cache/beatdrop-killfx, capped at killFx.cacheMaxMB; the key counts the Blender script and this
module by content), and the sequences a cut needs render in one Blender process.

Fallback: Blender missing, failing or over its time limit -> a light 2D version drawn here with numpy and OpenCV
(draw_2d, cached the same way); that failing too -> the effect is skipped. Each case leaves a plan log line; the clip
always renders. On air (stop()) nothing starts and a running Blender is stopped (beatdrop.OnAir, as the titles).

Flash safety (AGENTS.md): every sequence is measured before use (window_swing): the largest swing of the mean relative
luminance it can cause in a one-third window of the frame (the flash checker's smallest window), over flat grey
backgrounds from black to white. Above maxSwing (default 0.04, under half the checker's 0.1 transition) the opacity is
lowered until it fits, or the effect is skipped. The smoke is lit, never emissive; the sparks are small. The rendered
montage is still measured as a whole by the flash check (beatdrop.make).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import random
import shutil

from clip_common import ClipError

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "blender", "killfx.py")
FUNCTIONS = ("kill-particles", "kill-smoke")
KIND = {"kill-particles": "particles", "kill-smoke": "smoke"}
FLAG = "beatdrop-kill-fx"  # data/flags.json, a Settings toggle (Settings > Clips), on by default (user request)
CACHE_DIR = "beatdrop-killfx"  # in the job's work folder: kept between runs (retakes, the V cut)
PATTERN = "f_%04d.png"
DONE = "done.json"


class Fallback(Exception):
    """Blender cannot render this sequence now; the 2D version is drawn instead (plan log line)."""


# ------------------------------------------------------------------------------------------------ data
def settings(cfg):
    """The Blender settings of the 3D titles (exe, timeLimitSec, threads) plus killFx.cacheKeep."""
    import beatdrop_title3d as t3d  # noqa: PLC0415
    st = t3d.settings(cfg)
    kf = cfg.get("killFx") or {}
    st["cacheKeep"] = int(kf.get("cacheKeep") or 8)
    st["killfxRoot"] = t3d.shared_cache(cfg, CACHE_DIR)  # D534: None = the job folder's own cache
    st["cacheMaxMB"] = float(kf.get("cacheMaxMB") or 256)
    return st


def box_px(p, frame):
    """The square box (px, even) an effect is drawn in: sizeOfShort x the frame's shorter side (H and V: the same)."""
    s = float(p["sizeOfShort"]) * min(int(frame["width"]), int(frame["height"]))
    return max(16, int(round(s)) // 2 * 2)


def frames_of(p, fps=60):
    return max(2, int(round(float(p["durationMs"]) / 1000.0 * fps)))


def _lin(hexs):
    import beatdrop_title3d as t3d  # noqa: PLC0415
    return t3d._rgb(hexs)


def job_for(fn, p, size, fps=60, variant=0, threads=4):
    """The Blender job (pure data) for one sequence of core function fn with params p."""
    if fn not in KIND:
        raise ClipError(f"kill fx: unknown function {fn}")
    job = {"kind": KIND[fn], "frames": frames_of(p, fps), "size": int(size), "fps": int(fps),
           "samples": int(p["samples"]), "threads": int(threads), "seed": 4790 + 101 * int(variant),
           "shutter": float(p.get("shutter", 0.0))}
    if fn == "kill-particles":
        job["particles"] = {k: float(p[k]) for k in ("startRadius", "speed", "gravity", "drag", "lifeMin",
                                                     "sparkSize", "glow", "hotShare", "upBias")}
        job["particles"].update(count=int(p["count"]), debris=int(p["debris"]), colour=_lin(p["colour"]),
                                hotColour=_lin(p["hotColour"]), debrisColour=_lin(p["debrisColour"]))
    else:
        job["smoke"] = {k: float(p[k]) for k in ("density", "noiseScale", "drift", "sideDrift", "radiusStart",
                                                 "radiusEnd", "evolve", "fadeIn", "light")}
        job["smoke"].update(volumeSamples=int(p["volumeSamples"]), colour=_lin(p["colour"]))
    return job


def cache_key(job, version):
    """Same job (kind, look, size, frames, seed) + same renderer version -> same key (the out folder and the thread
    count are not part of it). D534 (shared cache): the Blender script and this module (the 2D drawing, the baked
    glow) count by their content, so changed code never reuses an old render."""
    import beatdrop_title3d as t3d  # noqa: PLC0415
    j = dict(job)
    j.pop("out", None)
    j.pop("threads", None)
    raw = json.dumps([j, str(version), t3d.file_hash(SCRIPT), t3d.file_hash(os.path.abspath(__file__))],
                     sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


def cache_root(wd, st=None):
    """The render cache: the shared one (st["killfxRoot"], D534) or the job folder's own."""
    return (st or {}).get("killfxRoot") or os.path.join(wd, CACHE_DIR)


def _frames_ok(d, n):
    return all(os.path.isfile(os.path.join(d, PATTERN % i)) for i in range(1, n + 1))


def cached(wd, key, n, root=None):
    d = os.path.join(root or os.path.join(wd, CACHE_DIR), key)
    if os.path.isfile(os.path.join(d, DONE)) and _frames_ok(d, n):
        os.utime(d)  # most recently used: kept by the cache trim
        return d
    return None


def _finish(d, n, backend, version, glow):
    if glow:
        bake_glow(d, n)
    with open(os.path.join(d, DONE), "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"frames": n, "backend": backend, "version": version}, fh)


# ------------------------------------------------------------------------------------------------ Blender
def render_blender(exe, version, job, wd, st, stop=None, run=None):
    """Renders one sequence with Blender into the cache (cache_root) -> the folder. Raises Fallback (missing, not
    starting, failing, over the time limit); beatdrop.OnAir when a stream or recording starts."""
    done, why = render_many(exe, version, [job], wd, st, stop=stop, run=run)
    if done[0] is None:
        raise Fallback(why)
    return done[0]


def render_many(exe, version, jobs, wd, st, stop=None, run=None):
    """D534: renders jobs with ONE Blender process (beatdrop_title3d.run_batch; before, one process per sequence)
    -> ([folder or None per job], the reason for the ones not made or None). Raises beatdrop.OnAir when a stream or
    recording starts (before or during the run)."""
    import beatdrop_title3d as t3d  # noqa: PLC0415
    if not exe or not os.path.isfile(exe):
        return [None] * len(jobs), "Blender not found"
    if not version:
        return [None] * len(jobs), "Blender does not start (no version)"
    from beatdrop import OnAir  # noqa: PLC0415
    if stop is not None and stop():
        raise OnAir("on air: the kill effects render only off air")
    root = cache_root(wd, st)
    todo = [(job, os.path.join(root, cache_key(job, version))) for job in jobs]
    made, why = t3d.run_batch(exe, todo, st, stop=stop, run=run, script=SCRIPT, root=root, label="kill fx")
    out = []
    for job, d in todo:
        if d in made:
            if job["kind"] == "particles":
                bake_glow(d, int(job["frames"]))
            t3d.finish(d, int(job["frames"]), version, backend="blender")
            out.append(d)
        else:
            shutil.rmtree(d, ignore_errors=True)
            out.append(None)
    if why == "stopped":
        raise OnAir("on air: Blender stopped")
    if why == "timeout":
        why = f"Blender took longer than {st['timeLimitSec']:g} s a sequence"
    elif why:
        why = f"Blender {why}"
    elif None in out:
        why = "Blender failed (frames missing)"
    return out, why


# ------------------------------------------------------------------------------------------------ 2D fallback
def _srgb8(lin):
    """Linear RGB floats -> sRGB 0..1 (the inverse of title3d._rgb)."""
    out = []
    for c in lin:
        c = max(0.0, min(1.0, float(c)))
        out.append(12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055)
    return out


def _write_rgba(path, rgb, a):
    """Premultiplied float rgb (sRGB, RGB order) and alpha -> straight-alpha BGRA PNG."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    aa = np.clip(a, 0.0, 1.0)
    st = np.where(aa[:, :, None] > 1e-4, rgb / np.maximum(aa[:, :, None], 1e-4), 0.0)
    bgra = np.dstack([np.clip(st[:, :, ::-1], 0.0, 1.0), aa])
    cv2.imwrite(path, (bgra * 255.0 + 0.5).astype(np.uint8), [cv2.IMWRITE_PNG_COMPRESSION, 3])


def _particles_2d(job, d):
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    p, n, s, fps = job["particles"], int(job["frames"]), int(job["size"]), float(job["fps"])
    rng = random.Random(int(job["seed"]))
    hot, warm, chip = _srgb8(p["hotColour"]), _srgb8(p["colour"]), _srgb8(p["debrisColour"])
    items = []
    for kind in ["spark"] * int(p["count"]) + ["chip"] * int(p["debris"]):
        ang = rng.uniform(0.0, 2.0 * math.pi)
        if p.get("upBias", 0.0) > 0:
            ang = math.atan2(math.sin(ang) + float(p["upBias"]), math.cos(ang))
        items.append({"kind": kind, "ang": ang, "r0": float(p["startRadius"]) * rng.uniform(0.4, 1.2),
                      "sp": float(p["speed"]) * rng.uniform(0.55, 1.0) * (0.6 if kind == "chip" else 1.0),
                      "life": max(3, int(round(n * rng.uniform(float(p["lifeMin"]), 1.0)))),
                      "size": float(p["sparkSize"]) * rng.uniform(0.6, 1.2) * (1.8 if kind == "chip" else 1.0),
                      "col": chip if kind == "chip" else (hot if rng.random() < float(p["hotShare"]) else warm)})
    g, drag = float(p["gravity"]), float(p["drag"])

    def pos(it, k):  # box units (-0.5..0.5, z up) -> px
        t = k / fps
        dk = (1.0 - math.exp(-drag * t)) / drag if drag > 0 else t
        x = it["r0"] * math.cos(it["ang"]) + it["sp"] * math.cos(it["ang"]) * dk
        z = it["r0"] * math.sin(it["ang"]) + it["sp"] * math.sin(it["ang"]) * dk - 0.5 * g * t * t
        return (0.5 + x) * s, (0.5 - z) * s

    for k in range(n):
        rgb = np.zeros((s, s, 3), np.float32)
        a = np.zeros((s, s), np.float32)
        for it in items:
            if k >= it["life"]:
                continue
            sz = it["size"] * max(0.0, 1.0 - (k / it["life"]) ** 1.5)
            w = max(1, int(round(sz * s * 2)))
            x0, y0 = pos(it, max(0, k - 0.6 * float(job["shutter"])))
            x1, y1 = pos(it, k)
            m = np.zeros((s, s), np.float32)
            cv2.line(m, (int(round(x0)), int(round(y0))), (int(round(x1)), int(round(y1))), 1.0, w, cv2.LINE_AA)
            col = np.asarray(it["col"], np.float32)
            rgb = rgb * (1.0 - m[:, :, None]) + col[None, None, :] * m[:, :, None]
            a = np.maximum(a, m)
        _write_rgba(os.path.join(d, PATTERN % (k + 1)), rgb, a)


def _smoke_2d(job, d):
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    p, n, s = job["smoke"], int(job["frames"]), int(job["size"])
    rs = np.random.RandomState(int(job["seed"]) % (2 ** 31))
    col = np.asarray(_srgb8(p["colour"]), np.float32)
    big = 2 * s

    def field(cells):
        f = cv2.resize(rs.rand(cells, cells).astype(np.float32), (big, big), interpolation=cv2.INTER_CUBIC)
        return cv2.GaussianBlur(f, (0, 0), big / cells / 2.0)

    fa, fb = field(int(2 + p["noiseScale"])), field(int(4 + 2 * p["noiseScale"]))
    yy, xx = np.mgrid[0:s, 0:s].astype(np.float32) / s - 0.5  # box units, y down
    side = rs.uniform(-1.0, 1.0) * float(p["sideDrift"])
    fin = max(1, int(round(n * float(p["fadeIn"]))))
    shade = (1.05 - 0.35 * (yy + 0.5))[:, :, None]  # lit from above
    for k in range(n):
        u = k / max(1, n)
        e = 1.0 - (1.0 - u) ** 2
        cx, cz = side * e, -0.12 + float(p["drift"]) * e
        r = float(p["radiusStart"]) + (float(p["radiusEnd"]) - float(p["radiusStart"])) * e
        dist = np.sqrt((xx - cx) ** 2 + (yy + cz) ** 2) / r
        fall = np.clip((1.0 - dist) / 0.65, 0.0, 1.0)
        off = int(round(float(p["evolve"]) * u * s * 0.25))  # the noise rises through the puff
        nz = 0.6 * fa[off:off + s, :s] + 0.4 * fb[s // 2 - off // 2:s // 2 - off // 2 + s, s // 3:s // 3 + s]
        shape = np.clip((nz - 0.38) / 0.37, 0.0, 1.0)
        fade = min(1.0, k / fin) * (1.0 - max(0.0, (u - 0.45) / 0.55)) ** 1.5
        dens = shape * fall * fade * float(p["density"]) * 0.12
        a = 1.0 - np.exp(-dens)
        _write_rgba(os.path.join(d, PATTERN % (k + 1)), np.clip(col[None, None, :] * shade, 0, 1) * a[:, :, None], a)


def draw_2d(job, wd, root=None):
    """The light 2D version of a sequence (no Blender) -> its folder (cached under the key of version "2d")."""
    key = cache_key(job, "2d")
    d = os.path.join(root or os.path.join(wd, CACHE_DIR), key)
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d, exist_ok=True)
    try:
        (_particles_2d if job["kind"] == "particles" else _smoke_2d)(job, d)
    except Exception:
        shutil.rmtree(d, ignore_errors=True)
        raise
    _finish(d, int(job["frames"]), "2d", "2d", job["kind"] == "particles")
    return d


# ------------------------------------------------------------------------------------------------ the look and flashes
def bake_glow(d, n, sigma_of=0.012, k=0.6):
    """A soft glow round the sparks baked into the frames (Eevee has no bloom): the premultiplied colour blurred and
    added under, alpha widened the same way."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    for i in range(1, n + 1):
        f = os.path.join(d, PATTERN % i)
        im = cv2.imread(f, cv2.IMREAD_UNCHANGED)
        if im is None or im.ndim != 3 or im.shape[2] != 4:
            raise ClipError("kill fx: a rendered frame is missing or not RGBA")
        x = im.astype(np.float32) / 255.0
        a = x[:, :, 3]
        if a.max() <= 0:
            continue
        pre = x[:, :, :3] * a[:, :, None]
        sg = max(0.8, sigma_of * im.shape[0])
        gp = cv2.GaussianBlur(pre, (0, 0), sg) * k
        ga = cv2.GaussianBlur(a, (0, 0), sg) * k
        rest = (1.0 - a)[:, :, None]
        pre2 = pre + gp * rest
        a2 = np.clip(a + ga * (1.0 - a), 0.0, 1.0)
        st = np.where(a2[:, :, None] > 1e-4, pre2 / np.maximum(a2[:, :, None], 1e-4), 0.0)
        cv2.imwrite(f, (np.dstack([np.clip(st, 0, 1), a2]) * 255.0 + 0.5).astype(np.uint8),
                    [cv2.IMWRITE_PNG_COMPRESSION, 3])


def _rel_lum(rgb):
    """sRGB 0..1 (B, G, R order: OpenCV) -> relative luminance (WCAG)."""
    import numpy as np  # noqa: PLC0415
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    return 0.0722 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.2126 * lin[..., 2]


def load_frames(d, n, q=4):
    """The sequence at 1/q size as float32 BGRA (for the flash measure)."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    out = []
    for i in range(1, n + 1):
        im = cv2.imread(os.path.join(d, PATTERN % i), cv2.IMREAD_UNCHANGED)
        if im is None or im.ndim != 3 or im.shape[2] != 4:
            raise ClipError("kill fx: a rendered frame is missing or not RGBA")
        h, w = im.shape[:2]
        out.append(cv2.resize(im, (max(1, w // q), max(1, h // q)), interpolation=cv2.INTER_AREA)
                   .astype(np.float32) / 255.0)
    return out, q


def window_swing(frames, q, frame, opacity, greys=(0.0, 0.25, 0.5, 0.75, 1.0)):
    """The largest swing (max - min over the sequence, its empty start and end included) of the mean relative
    luminance of a one-third window (the flash checker's smallest, W/3 x H/3) that the sequence at `opacity` causes
    over a flat grey background, the worst of `greys`. The whole sprite is counted in one window (an upper bound when
    it is larger than one)."""
    import numpy as np  # noqa: PLC0415
    area = (int(frame["width"]) / 3.0) * (int(frame["height"]) / 3.0)
    worst = 0.0
    for g in greys:
        lb = float(_rel_lum(np.full((1, 1, 3), g, np.float32))[0, 0])
        means = [0.0]
        for f in frames:
            a = f[:, :, 3] * float(opacity)
            comp = f[:, :, :3] * a[:, :, None] + g * (1.0 - a[:, :, None])
            means.append(float(np.sum(_rel_lum(comp) - lb)) * q * q / area)
        means.append(0.0)
        worst = max(worst, max(means) - min(means))
    return worst


def fit_opacity(frames, q, frame, opacity, max_swing, steps=8):
    """-> (opacity, swing): the asked opacity when its swing is within max_swing, else the largest that is (binary
    search); (0.0, swing at 0) when none is."""
    s = window_swing(frames, q, frame, opacity)
    if s <= max_swing:
        return float(opacity), s
    lo, hi = 0.0, float(opacity)
    for _ in range(steps):
        mid = (lo + hi) / 2.0
        if window_swing(frames, q, frame, mid) <= max_swing:
            lo = mid
        else:
            hi = mid
    return round(lo, 3), window_swing(frames, q, frame, lo)


# ------------------------------------------------------------------------------------------------ placement
def place(e, p, frame, size):
    """Top-left (x, y) px of effect e's box in the frame. Particles: centred at posX, posY (posYV in V) - the kill
    (the crosshair). Smoke: posX from the side edge (side -1 left, +1 right), posY down (posYV in V)."""
    w, h = int(frame["width"]), int(frame["height"])
    vert = h > w
    py = float(p["posYV"] if vert else p["posY"])
    if e["fn"] == "kill-smoke":
        px = float(p["posX"]) if int(e.get("side", 1)) < 0 else 1.0 - float(p["posX"])
    else:
        px = float(p["posX"])
    return int(round(px * w - size / 2.0)), int(round(py * h - size / 2.0))


def trim_cache(wd, keep, protect=(), root=None, max_bytes=None):
    """The job folder's cache: the `keep` most recently used; the shared one (root, D534): max_bytes."""
    import beatdrop_title3d as t3d  # noqa: PLC0415
    return t3d.trim_cache(None, keep, protect=protect, cache_root=root or os.path.join(wd, CACHE_DIR),
                          max_bytes=max_bytes)


# ------------------------------------------------------------------------------------------------ the step
def prepare(wd, pl, frame, cfg, stop=None, run=None, version=None):
    """The plan's kill effects for one cut (frame: its output size) -> (sprites, log lines). sprites: [{"pattern"
    (wd-relative; absolute with the shared cache, D534), "from" (output frame), "x", "y", "opacity", "frames", "fn"}] for clip_montage.render_argv sprites=.
    Each distinct sequence is rendered (or found in the cache) once; Blender failing -> the 2D version; that failing
    or a swing over maxSwing at any opacity -> the effect is skipped. A stream starting raises beatdrop.OnAir."""
    import time  # noqa: PLC0415
    import beatdrop_title3d as t3d  # noqa: PLC0415
    effs = [e for e in pl.get("effects") or [] if e.get("fn") in FUNCTIONS]
    if not effs:
        return [], []
    st = settings(cfg)
    exe = st["exe"]
    fps = int(pl.get("fps") or 60)
    total = int(round(float(pl.get("total") or 0) * fps)) or None
    if version is None:
        version = t3d.blender_version(exe) if exe and os.path.isfile(exe) else None
    root = cache_root(wd, st)
    if st.get("killfxRoot"):  # the job folder's old cache (before D534) is not read any more
        shutil.rmtree(os.path.join(wd, CACHE_DIR), ignore_errors=True)
    log, sprites, keys, seqs = [], [], set(), {}
    effs = sorted(effs, key=lambda x: x["at"])
    jobs = {}  # D534: every distinct sequence of the cut first, the missing ones then in one Blender run
    for e in effs:
        p = e["params"]
        variant = int(e.get("variant", 0)) % max(1, int(p.get("variants", 1)))
        job = job_for(e["fn"], p, box_px(p, frame), fps=fps, variant=variant, threads=st["threads"])
        jobs.setdefault(json.dumps(job, sort_keys=True), job)
    t0 = time.monotonic()
    found = {jk: cached(wd, cache_key(j, version), int(j["frames"]), root) if version else None
             for jk, j in jobs.items()}
    todo = [jk for jk, d in found.items() if d is None]
    blender_down, made = None, {}  # a Blender failure: those not made go 2D (no 10 minutes per sequence)
    if todo:
        got, blender_down = render_many(exe, version, [jobs[jk] for jk in todo], wd, st, stop=stop, run=run)
        made = {jk: d for jk, d in zip(todo, got) if d is not None}
        if blender_down:
            log.append(f"kill fx: {blender_down}: the 2D version instead")
        if made:
            gpu = f"; Blender drew on {t3d.LAST_GPU['line']}" if t3d.LAST_GPU["line"] else ""
            log.append(f"kill fx: {len(made)} sequence(s) rendered in one Blender run "
                       f"({time.monotonic() - t0:.1f} s{gpu})")
    for e in effs:
        p = e["params"]
        size = box_px(p, frame)
        variant = int(e.get("variant", 0)) % max(1, int(p.get("variants", 1)))
        job = job_for(e["fn"], p, size, fps=fps, variant=variant, threads=st["threads"])
        n = int(job["frames"])
        jk = json.dumps(job, sort_keys=True)
        if jk not in seqs:
            d, how = found.get(jk), "from the cache"
            if d is None and jk in made:
                d, how = made[jk], "rendered in Blender"
            if d is None:
                d = cached(wd, cache_key(job, "2d"), n, root)
                how = "2D from the cache"
                if d is None:
                    try:
                        d = draw_2d(job, wd, root)
                        how = "drawn in 2D"
                    except Exception as x:  # noqa: BLE001 - the clip must render: the effect is skipped
                        log.append(f"kill fx: {e['fn']} not drawn ({type(x).__name__}: {x}): skipped")
                        seqs[jk] = None
                        continue
            fr, q = load_frames(d, n)
            op, sw = fit_opacity(fr, q, frame, float(p["opacity"]), float(p["maxSwing"]))
            seqs[jk] = (d, op)
            note = "" if op >= float(p["opacity"]) - 1e-9 else f", opacity lowered to {op:g} for the flash limit"
            log.append(f"kill fx: {e['fn']} variant {variant} {how} ({n} frames at {size} px; "
                       f"window swing {sw:.3f}{note})")
        if seqs[jk] is None:
            continue
        d, op = seqs[jk]
        if op < 0.05:
            log.append(f"kill fx: {e['fn']} at {e['at']:.2f} s skipped: too bright a change for the flash limit")
            continue
        f0 = int(round(float(e["at"]) * fps))
        if total is not None and f0 >= total:
            continue
        x, y = place(e, p, frame, size)
        keys.add(os.path.basename(d))
        # D534: the shared cache is outside the job folder (the render's working folder): an absolute pattern
        pat = (os.path.join(root, os.path.basename(d), PATTERN) if st.get("killfxRoot")
               else f"{CACHE_DIR}/{os.path.basename(d)}/{PATTERN}")
        sprites.append({"fn": e["fn"], "pattern": pat, "from": f0, "x": x, "y": y, "opacity": round(op, 3),
                        "frames": n})
    if st.get("killfxRoot"):
        trim_cache(wd, None, protect=keys, root=root, max_bytes=int(st["cacheMaxMB"] * 1024 * 1024))
    else:
        trim_cache(wd, max(st["cacheKeep"], len(keys)), protect=keys)
    return sprites, log
