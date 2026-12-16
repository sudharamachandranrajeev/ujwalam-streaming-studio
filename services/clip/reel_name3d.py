# SPDX-License-Identifier: GPL-3.0-or-later
"""D514 (user 2026-12-11: the reel name display is "too basic, very dated"): the FX2 name of a reel as real 3D text.

The 2D name (reel_title: style, size, place and times) stays the plan; this module swaps how it is drawn. Each reel gets
one look (registry presets name-3d-*, pool name-3d: ice, pink chrome, green glass, steel blue, holographic, molten
orange, glitch), picked weighted and seeded by the reel, never one of the pool's last noRepeatLastN (history group
"name3d"), with the weights raised for looks whose hue stands far from the reel's own dominant hue (sampled from the
footage at the name's time). A look that may be tinted turns its body towards the opposite of that hue (steps of
colour.hueStepDeg, so renders stay cached) and its glow takes the reel's accent hue.

Blender (services/clip/blender/name3d.py, Cycles on the CPU with the GPU hidden from the child) renders the entrance
and one rest frame at a small size matched to the name (cached by text, look, tint, size and Blender version, in
<data>/clips/name3d-cache). compose() lays them out at 60 fps in a box: entrance frames, the rest frame held (one PNG,
repeated by the montage render's loop filter), corner-tag dims after dimAfterMs, the glitch look's short slice-shift and
colour-split bursts (never over flashesPerSec; no brightness change), and a fade-and-scale exit under exitMs. Dark rim,
glow and drop shadow as the BeatDrop 3D title (beatdrop_title3d). clip_montage.render_argv overlays the box at the
2D name's anchor over the same frames the 2D name would show.

Fallback (the reel never fails for its name): no Blender, Blender failing or over render.timeLimitSec, the studio on
air (or its state unknown), another heavy clip job holding the machine-wide lock (busy), a compose error, or any other
error -> the 2D name, and the record says why (rec["look3d"]["fallback"]). After Blender is found missing, does not
start or runs over its time, the rest of the run skips it (one reason, logged once). A new render takes the heavy-job
lock without waiting (clip_common.HeavyJobLock); a name from the cache needs no lock.

  load_config(path=None)                       -> data/clip/name-looks.json
  looks(cfg)                                    -> [(look id, weight, params)] from the pool, checked
  palette_from_hsv(hsv, cfg) / sample_palette() -> {"hue", "accent", "share"}
  pick(looks, palette, seed_parts, recent, n, cfg) -> (look id, shift)
  apply(wd, rec, ttl, ...)                      -> the render_argv title dict (3D) or ttl (2D)
"""

from __future__ import annotations

import colorsys
import os
import shutil
import subprocess
import time

import beatdrop_title3d as t3d
import clip_look as look
from clip_common import CLIP_DATA, REPO_ROOT, ClipError, HeavyJobLock, load_json, on_air, run_tool
from reel_title import NAME3D_DIR

CONFIG_FILE = os.path.join(CLIP_DATA, "name-looks.json")
BEATDROP_FILE = os.path.join(CLIP_DATA, "beatdrop.json")  # the one Blender path (titles.blender.exe)
SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "blender", "name3d.py")
FONTS_DIR = os.path.join(REPO_ROOT, "data", "fonts")
REGISTRY = os.path.join(REPO_ROOT, "registry")
CACHE_SUB = os.path.join("clips", "name3d-cache")
CACHE_DIR = "name3d-cache"  # with no data folder: next to the run's reel folders (shared by its reels)
VERSION_TIMEOUT = 30  # s, blender --version (D514 review: a hung Blender never holds a reel for 2 minutes)
SAMPLE_BUDGET = 30  # s, every palette sample frame of one reel together
COMP_PATTERN = "n_%05d.png"
HISTORY = "name3d"
FPS = 60
_COLOUR_KEYS = ("baseColour", "sideColour", "emissionColour", "rimColour", "keyColour", "glowColour")
_DOWN = {"reason": None}  # Blender missing, not starting or over its time: skipped for the rest of the run


def load_config(path=None):
    cfg = load_json(path or CONFIG_FILE)
    lim = cfg["limits"]
    if int(lim["entranceMs"]) > 600 or int(lim["exitMs"]) > 400 or float(lim["flashesPerSec"]) > 3:
        raise ClipError("name-looks.json: limits above the overlay rules (600 ms in, 400 ms out, 3 flashes/s)")
    return cfg


def looks(cfg, registry=REGISTRY):
    """[(look id, pool weight, params)] of the pool; each preset checked against the limits and its font present."""
    import beatdrop_fx as bfx  # noqa: PLC0415
    pool = load_json(os.path.join(registry, "pools", f"{cfg['pool']}.json"))
    out = []
    lim = cfg["limits"]
    for it in pool["presets"]:
        pid = it["preset"]
        p = bfx.params_for(cfg["function"], preset_id=pid, registry=registry)
        if int(p["inMs"]) >= int(lim["entranceMs"]) or int(p["outMs"]) >= int(lim["exitMs"]):
            raise ClipError(f"{pid}: must enter under {lim['entranceMs']} ms and leave under {lim['exitMs']} ms")
        g = p.get("glitch")
        if g and float(g["burstsPerSec"]) > float(lim["flashesPerSec"]):
            raise ClipError(f"{pid}: glitch bursts above {lim['flashesPerSec']} per second")
        if not os.path.isfile(os.path.join(FONTS_DIR, p["font"])):
            raise ClipError(f"{pid}: font {p['font']} is not in data/fonts")
        out.append((pid.removeprefix("name-3d-"), float(it["weight"]), p))
    # D517 L5: the 3D name looks chosen on Settings > Reel looks ("Always this one" keeps one, "Random" the ticked)
    import reel_looks as rl  # noqa: PLC0415
    ch = rl.preset_choice(rl.read(), "name3d", ["name-3d-" + lid for lid, _, _ in out])
    if ch:
        keep = [x for x in out if "name-3d-" + x[0] in ch["ids"]]
        out = keep[:1] if ch["mode"] == "fixed" else keep
    return out, int(pool.get("noRepeatLastN") or 0)


# ------------------------------------------------------------------------------------------------ colour
def _hue_dist(a, b):
    d = abs(float(a) - float(b)) % 360.0
    return min(d, 360.0 - d)


def palette_from_hsv(hsv, cfg):
    """hsv: float array (..., 3), hue in degrees 0-360, saturation and value 0-1 -> {"hue", "accent", "share"}: the
    dominant and the accent hue (steps of hueStepDeg; None for a grey reel or no clear second colour)."""
    import numpy as np  # noqa: PLC0415
    c = cfg["colour"]
    x = np.asarray(hsv, np.float32).reshape(-1, 3)
    if not len(x):
        return {"hue": None, "accent": None, "share": 0.0}
    m = (x[:, 1] >= float(c["minSat"])) & (x[:, 2] >= float(c["minValue"]))
    share = float(m.mean())
    if share < float(c["minShare"]):
        return {"hue": None, "accent": None, "share": round(share, 3)}
    step = int(c["hueStepDeg"])
    nb = 360 // step
    bins = (np.round(x[m, 0] / step).astype(int)) % nb
    w = np.bincount(bins, weights=x[m, 1] * x[m, 2], minlength=nb)
    top = int(np.argmax(w))
    acc = None
    for b in np.argsort(-w):
        b = int(b)
        if w[b] <= 0 or w[b] < 0.25 * w[top]:
            break
        if _hue_dist(b * step, top * step) >= 60:
            acc = b * step
            break
    return {"hue": top * step, "accent": acc, "share": round(share, 3)}


def reel_to_source(pieces, xd, t):
    """A reel time -> (piece index, source time) on the joined timeline (each join cross-fades xd)."""
    off = 0.0
    hit = None
    for i, p in enumerate(pieces):
        d = float(p["end"]) - float(p["start"])
        if off <= t < off + d:
            hit = (i, float(p["start"]) + (t - off))
        off += d - xd
    if hit is None and pieces:
        p = pieces[-1]
        hit = (len(pieces) - 1, max(float(p["start"]), float(p["end"]) - 0.05))
    return hit


def sample_palette(ffmpeg, src, pieces, xd, rec, wd, cfg, run=None):
    """The reel's colours at the name's time: sampleFrames frames from src, small, HSV -> palette_from_hsv."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    c = cfg["colour"]
    n = max(1, int(c["sampleFrames"]))
    a, b = float(rec["start"]), min(float(rec["end"]), float(rec["start"]) + 3.0)
    px = []
    end = time.monotonic() + SAMPLE_BUDGET
    for k in range(n):
        hit = reel_to_source(pieces, xd, a + (k + 0.5) / n * (b - a))
        if hit is None:
            continue
        left = end - time.monotonic()
        if left <= 1:
            break  # over the budget: the frames read so far are the palette
        out = os.path.join(wd, f"name3d-sample-{k}.png")
        argv = [ffmpeg, "-v", "error", "-y", "-ss", f"{hit[1]:.3f}", "-i", src, "-frames:v", "1",
                "-vf", f"scale={int(c['sampleWidth'])}:-2", out]
        try:
            try:
                r = (run or run_tool)(argv, cwd=wd, timeout=left)
            except subprocess.TimeoutExpired:
                break
            img = cv2.imread(out, cv2.IMREAD_COLOR) if r.returncode == 0 else None
        finally:
            try:
                os.remove(out)
            except OSError:
                pass
        if img is not None:
            hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV_FULL).astype(np.float32)
            hsv[..., 0] *= 360.0 / 256.0
            hsv[..., 1:] /= 255.0
            px.append(hsv.reshape(-1, 3))
    if not px:
        return {"hue": None, "accent": None, "share": 0.0, "note": "no frame read"}
    return palette_from_hsv(np.concatenate(px), cfg)


def tint_shift(p, pal, cfg):
    """Degrees a tintable look's body turns towards the opposite of the reel's dominant hue (whole hueStepDeg steps,
    at most maxShiftDeg); 0 for a fixed look or a grey reel."""
    if not p.get("tintBody") or p.get("hue") is None or pal.get("hue") is None:
        return 0
    want = ((float(pal["hue"]) + 180.0 - float(p["hue"]) + 540.0) % 360.0) - 180.0
    lim = float(p.get("maxShiftDeg") or 0.0)
    want = max(-lim, min(lim, want))
    step = int(cfg["colour"]["hueStepDeg"])
    return int(want / step) * step


def weight_for(p, base, pal, shift, cfg):
    c = cfg["colour"]
    if pal.get("hue") is None:
        return base
    if p.get("hue") is None:
        return base * float(c["neutralWeight"])
    f = float(c["contrastFloor"])
    return base * (f + (1.0 - f) * _hue_dist(float(p["hue"]) + shift, pal["hue"]) / 180.0)


def pick(items, pal, seed_parts, recent, n, cfg):
    """items: looks() -> (look id, shift): a weighted, seeded pick, not one of the last n while another is free."""
    ids, ws, shifts = [], [], {}
    for lid, w, p in items:
        shifts[lid] = tint_shift(p, pal, cfg)
        ids.append(lid)
        ws.append(weight_for(p, w, pal, shifts[lid], cfg))
    avoid = list(recent or [])[-n:] if n > 0 else []
    lid = look.weighted_pick(look._rng(seed_parts, HISTORY), ids, ws, avoid)
    return lid, shifts[lid]


def _turn(hexs, deg, hue=None):
    """'#RRGGBB' with its hue turned by deg (or set to hue), saturation and value kept."""
    h = str(hexs).lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    hh, s, v = colorsys.rgb_to_hsv(r, g, b)
    hh = (float(hue) / 360.0) % 1.0 if hue is not None else (hh + deg / 360.0) % 1.0
    r, g, b = colorsys.hsv_to_rgb(hh, s, v)
    return "#" + "".join(f"{int(round(x * 255)):02X}" for x in (r, g, b))


def tinted(p, shift, glow_hue=None):
    """The look's params with its tintKeys colours turned by shift degrees and the glow set to glow_hue (if any)."""
    q = dict(p)
    if shift:
        for k in p.get("tintKeys") or []:
            if k == "layers":
                q["layers"] = [dict(ly, stops=[[s[0], _turn(s[1], shift)] for s in ly["stops"]]) for ly in p.get("layers") or []]
            elif k in _COLOUR_KEYS:
                q[k] = _turn(p[k], shift)
        if "glowColour" not in (p.get("tintKeys") or []):
            q["glowColour"] = _turn(p["glowColour"], shift)
    if glow_hue is not None:
        q["glowColour"] = _turn(q["glowColour"], 0, hue=glow_hue)
    return q


def glow_hue_for(p, pal):
    """A tintable look's glow takes the reel's accent hue (a second colour well apart from the dominant one)."""
    return pal.get("accent") if p.get("tintBody") else None


# ------------------------------------------------------------------------------------------------ the render
def _even(x):
    x = int(round(x))
    return x + (x % 2)


def box_for(rec, cfg, safe):
    """{"textW", "textH", "w", "h"}: the text's size at rest (px) and the render frame round it."""
    st = cfg["styles"][rec["style"]]
    fw, fh = int(rec["width"]), int(rec["height"])
    safe_w = fw - int((safe or {}).get("left", 0)) - int((safe or {}).get("right", 0))
    n, gw = max(1, len(rec["text"])), float(cfg["glyphWidthOfHeight"])
    th = max(16.0, float(st["heightOfSize"]) * int(rec["size"]))
    tw = n * th * gw
    if tw > float(st["maxWidthOfSafe"]) * safe_w:  # a long name: narrower and lower, never past the safe width
        tw = float(st["maxWidthOfSafe"]) * safe_w
        th = max(12.0, tw / (n * gw))
    w = min(_even(tw * float(cfg["margin"]["width"])), fw - fw % 2)
    h = min(_even(th * float(cfg["margin"]["height"])), fh - fh % 2)
    return {"textW": int(round(tw)), "textH": int(round(th)), "w": int(w), "h": int(h)}


def _stops(stops):
    return [[float(s[0]), t3d._rgb(s[1])] for s in stops]


_SCRIPT_ID = {}


def script_id():
    """The Blender script's content hash (12 hex)."""
    if "id" not in _SCRIPT_ID:
        import hashlib  # noqa: PLC0415
        with open(SCRIPT, "rb") as f:
            _SCRIPT_ID["id"] = hashlib.sha256(f.read()).hexdigest()[:12]
    return _SCRIPT_ID["id"]


def job_for(text, p, box, cfg):
    """The Blender job (pure data) of one name in one look."""
    r = cfg["render"]
    fps = int(r["renderFps"])
    in_f = max(1, int(round(float(p["inMs"]) / 1000.0 * fps)))
    return {
        "script": script_id(),  # a changed Blender script renders again (the cache key is the job)
        "text": text.upper() if p.get("allCaps", True) else text, "font": os.path.join(FONTS_DIR, p["font"]),
        "frames": in_f + 1, "width": int(box["w"]), "height": int(box["h"]), "fps": fps,
        "samples": int(p["samples"]), "threads": int(r["threads"]), "shutter": float(r["shutter"]),
        "viewTransform": p["viewTransform"], "denoise": bool(r["denoise"]), "noiseThreshold": float(r["noiseThreshold"]),
        "bounces": dict(r["bounces"]), "motion": {"scale": float(p["motionScale"]), "samples": int(p["motionSamples"])},
        "geometry": {"extrude": float(p["extrude"]), "bevel": float(p["bevel"]), "bevelResolution": int(p["bevelResolution"]),
                     "offset": float(p["offset"]), "spacing": float(p["spacing"]), "wordSpacing": float(p["wordSpacing"])},
        "material": {"base": t3d._rgb(p["baseColour"]), "side": t3d._rgb(p["sideColour"]), "metallic": float(p["metallic"]),
                     "roughness": float(p["roughness"]), "ior": float(p["ior"]), "transmission": float(p["transmission"]),
                     "thinFilm": float(p["thinFilm"]), "thinFilmIor": float(p["thinFilmIor"]),
                     "emission": t3d._rgb(p["emissionColour"]), "emissionStrength": float(p["emissionStrength"]),
                     "coat": float(p["coat"]), "specular": float(p["specular"]),
                     "layers": [dict(ly, stops=_stops(ly["stops"])) for ly in p.get("layers") or []],
                     "bump": dict(p.get("bump") or {})},
        "world": {"stops": _stops(p["worldStops"]), "strength": float(p["worldStrength"])},
        "lights": {"key": float(p["keyLight"]), "rim": float(p["rimLight"]), "keyColour": t3d._rgb(p["keyColour"]),
                   "rimColour": t3d._rgb(p["rimColour"])},
        "camera": {"lensMm": float(p["lensMm"]), "azimuthDeg": float(p["azimuthDeg"]), "elevationDeg": float(p["elevationDeg"])},
        "entrance": {"inFrames": in_f, "pop": float(p["pop"]), "overshoot": float(p["overshoot"]), "yawDeg": float(p["yawDeg"]),
                     "pitchDeg": float(p["pitchDeg"]), "rollDeg": float(p["rollDeg"]), "rise": float(p["rise"])},
        "fit": {"textWidthPx": int(box["textW"]), "textHeightPx": int(box["textH"])},
    }


def blender():
    """(exe or None, version or None): the one Blender lookup (UJWALAM_BLENDER, else beatdrop.json's path)."""
    exe = t3d.settings(load_json(BEATDROP_FILE))["exe"]
    if not exe or not os.path.isfile(exe):
        return None, None
    return exe, t3d.blender_version(exe, timeout=VERSION_TIMEOUT)


# ------------------------------------------------------------------------------------------------ compositing
def frame_plan(rec, p, cfg, n_render):
    """The name's output frames (60 fps, from its start to its end) as keys: ("in", render frame, opacity),
    ("hold", opacity), ("g", burst, step, render frame, opacity), ("out", step, opacity). Same times as the 2D name: start to end."""
    total = max(1, int(round((float(rec["end"]) - float(rec["start"])) * FPS)))
    rf = int(cfg["render"]["renderFps"])
    n_in = min(int(round(float(p["inMs"]) * FPS / 1000.0)), total // 2)
    n_out = min(max(1, int(round(float(p["outMs"]) * FPS / 1000.0))), max(1, total - n_in))
    fade = int(cfg["entranceFadeFrames"])
    st = cfg["styles"][rec["style"]]
    dim_at = dim_n = None
    if rec["style"] == "corner-tag" and st.get("dimAfterMs") is not None:
        a, d = int(round(float(st["dimAfterMs"]) * FPS / 1000.0)), max(1, int(round(float(st["dimMs"]) * FPS / 1000.0)))
        if total > a + d + n_out:
            dim_at, dim_n = a, d
    dim_to = float(st.get("dimTo", 1.0))
    bursts = {}
    g = p.get("glitch")
    hold0, hold1 = n_in, total - n_out
    if g and float(g["burstsPerSec"]) > 0:
        span = max(1, int(round(float(g["burstMs"]) * FPS / 1000.0)))
        gap = int(round(FPS / float(g["burstsPerSec"])))
        starts = []
        if g.get("inEntrance") and n_in > span:
            starts.append(max(0, n_in // 2 - span // 2))
        t = hold0 + (gap // 2 if starts else 0)
        while t + span <= min(hold1, hold0 + int(round(float(g["holdSec"]) * FPS))):
            if not starts or t - starts[-1] >= gap:
                starts.append(t)
            t += gap
        for b, s0 in enumerate(starts):
            for k in range(span):
                bursts[s0 + k] = (b, k // 2)
    keys = []
    for i in range(total):
        op = 1.0
        if i < fade:
            op = (i + 1) / (fade + 1.0)
        if dim_at is not None and i >= dim_at:
            op *= 1.0 - (1.0 - dim_to) * min(1.0, (i - dim_at + 1) / dim_n)
        op = round(op, 3)
        if i >= hold1:
            keys.append(("out", i - hold1, op))
        elif i in bursts:  # the glitch over the frame shown then (an entrance frame or the rest frame)
            src = min(n_render, 1 + int(round(i * rf / FPS))) if i < n_in else n_render
            keys.append(("g", bursts[i][0], bursts[i][1], src, op))
        elif i < n_in:
            keys.append(("in", min(n_render, 1 + int(round(i * rf / FPS))), op))
        else:
            keys.append(("hold", op))
    return keys, {"inFrames": n_in, "outFrames": n_out, "bursts": sorted({b for b, _ in bursts.values()}), "total": total}


def runs(keys):
    """Run-length: [(key, count)] of consecutive equal keys."""
    out = []
    for k in keys:
        if out and out[-1][0] == k:
            out[-1][1] += 1
        else:
            out.append([k, 1])
    return [(k, n) for k, n in out]


def _glitch(rgb, a, g, rng, text_h, band):
    """Slice shift and colour split of a premultiplied layer: bands of the text (rows band = (y0, y1)) moved sideways,
    red and blue apart. Moves pixels only (no brightness added), so the flash measure sees no new light."""
    import numpy as np  # noqa: PLC0415
    h, w = a.shape
    lo, hi = int(band[0]), int(band[1])
    k = min(int(g["slices"]) - 1, max(0, hi - lo - 1))
    edges = [0, *sorted(rng.sample(range(lo + 1, hi), k)), h] if k > 0 else [0, h]
    sh = float(g["shiftOfWidth"]) * w
    rgb2, a2 = rgb.copy(), a.copy()
    for y0, y1 in zip(edges, edges[1:]):
        if rng.random() < 0.5:
            dx = int(round(rng.uniform(-sh, sh)))
            rgb2[y0:y1] = np.roll(rgb[y0:y1], dx, axis=1)
            a2[y0:y1] = np.roll(a[y0:y1], dx, axis=1)
    sp = max(1, int(round(float(g["splitOfHeight"]) * text_h)))
    out = np.zeros_like(rgb2)
    al = np.zeros_like(a2)
    for c, dx in ((0, -sp), (1, 0), (2, sp)):  # BGR: blue left, red right
        out[:, :, c] = np.roll(rgb2[:, :, c], dx, axis=1)
        al = np.maximum(al, np.roll(a2, dx, axis=1))
    return out, al


def compose(wd, d, n_render, rec, p, box, cfg, seed_parts, frame):
    """The render folder d -> wd/name3d-comp/n_00000.png ... (one PNG per run of equal frames, box-sized) ->
    the render_argv title dict {overlay, overlayFrom, overlayX, overlayY, overlayLoops, ...}."""
    import cv2  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415
    th = float(box["textH"])
    sigma = float(p["glowOfHeight"]) * th
    pad = int(np.ceil(3.0 * sigma + (float(p["outlineOfHeight"]) + float(p["shadowOffsetOfHeight"])
                                      + 3.0 * float(p["shadowBlurOfHeight"])) * th + 2.0))
    bw, bh = int(box["w"]) + 2 * pad, int(box["h"]) + 2 * pad
    glow_c = t3d._bgr8(p["glowColour"])

    def load(i):
        src = cv2.imread(os.path.join(d, f"f_{i:04d}.png"), cv2.IMREAD_UNCHANGED)
        if src is None or src.ndim != 3 or src.shape[2] != 4:
            raise ClipError("name 3D: a rendered frame is missing or not RGBA")
        if src.shape[1] != int(box["w"]) or src.shape[0] != int(box["h"]):
            src = cv2.resize(src, (int(box["w"]), int(box["h"])), interpolation=cv2.INTER_LINEAR)
        f = src.astype(np.float32) / 255.0
        rgb = np.zeros((bh, bw, 3), np.float32)
        a = np.zeros((bh, bw), np.float32)
        a[pad:pad + src.shape[0], pad:pad + src.shape[1]] = f[:, :, 3]
        rgb[pad:pad + src.shape[0], pad:pad + src.shape[1]] = f[:, :, :3] * f[:, :, 3:4]
        return rgb, a

    rest = load(n_render)
    bx, by, bw_, bh_ = cv2.boundingRect((rest[1] > 0.02).astype(np.uint8))
    if bw_ == 0 or bh_ == 0:
        raise ClipError("name 3D: the rest frame is empty")
    cx, cy = bx + bw_ / 2.0, by + bh_ / 2.0

    def dress(rgb, a, op=1.0, scale=1.0):
        if scale != 1.0:
            m = np.float32([[scale, 0, (1 - scale) * cx], [0, scale, (1 - scale) * cy]])
            rgb = cv2.warpAffine(rgb, m, (bw, bh), flags=cv2.INTER_LINEAR, borderValue=0)
            a = cv2.warpAffine(a, m, (bw, bh), flags=cv2.INTER_LINEAR, borderValue=0)
        rgb, a, sc_, sh = t3d.outline_and_shadow(rgb, a, p, th)
        rgb, a = t3d.glow_under(rgb, a, glow_c, float(p["glowAlpha"]), sigma)
        if sh is not None:
            rgb, a = t3d._under(rgb, a, sc_, sh)
        return rgb * op, a * op

    keys, info = frame_plan(rec, p, cfg, n_render)
    rl = runs(keys)
    out = os.path.join(wd, NAME3D_DIR)
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    rng = look._rng(seed_parts, "name3d-glitch")
    g = p.get("glitch")
    n_out = info["outFrames"]
    loops, cache = [], {}
    for r, (k, n) in enumerate(rl):
        if k[0] in ("in", "g"):
            i = k[1] if k[0] == "in" else k[3]
            if i not in cache:
                cache[i] = rest if i == n_render else load(i)
            if k[0] == "in":
                rgb, a = dress(*cache[i], op=k[2])
            else:
                grgb, ga = _glitch(cache[i][0], cache[i][1], g, rng, th, (by, by + bh_))
                rgb, a = dress(grgb, ga, op=k[4])
        elif k[0] == "out":
            q = (k[1] + 1) / float(n_out)
            rgb, a = dress(*rest, op=k[2] * (1.0 - q), scale=1.0 + (float(p["exitScale"]) - 1.0) * q)
        else:
            rgb, a = dress(*rest, op=k[1])
        fn = os.path.join(out, COMP_PATTERN % r)
        if not cv2.imwrite(fn, t3d.to_png_rgba(rgb, a), [cv2.IMWRITE_PNG_COMPRESSION, 1]):
            raise OSError(f"could not write {os.path.basename(fn)}")
        if n > 1:
            loops.append([r, n - 1])
    # the rest frame's text box lands on the 2D name's anchor (ASS alignment: 1-3 bottom, 7-9 top; 1/4/7 left,
    # 3/6/9 right), kept inside the frame
    an, x, y = int(rec["align"]), int(rec["x"]), int(rec["y"])
    ox = x - bx if an in (1, 4, 7) else (x - (bx + bw_) if an in (3, 6, 9) else x - int(round(cx)))
    oy = y - by if an in (7, 8, 9) else (y - (by + bh_) if an in (1, 2, 3) else y - int(round(cy)))
    fw, fh = int(frame["width"]), int(frame["height"])
    ox = min(max(ox, -bx), fw - (bx + bw_))
    oy = min(max(oy, -by), fh - (by + bh_))
    return {"overlay": f"{NAME3D_DIR}/{COMP_PATTERN}", "overlayFrom": int(round(float(rec["start"]) * FPS)),
            "overlayX": int(ox), "overlayY": int(oy), "overlayLoops": loops, "overlayFrames": info["total"],
            "pngs": len(rl), "style": rec["style"], "start": rec["start"], "end": rec["end"],
            "plan": {k: v for k, v in info.items() if k != "total"}}


# ------------------------------------------------------------------------------------------------ the backend
def apply(wd, rec, ttl, *, safe, seed_parts, frame, data_dir=None, recent=(), ffmpeg=None, src=None, pieces=None,
          xd=0.0, keep=None, cfg=None, live=on_air, run=None, exe_version=None, log=None, lock_dir=None):
    """The 3D name of one reel, or the 2D one. rec: reel_title's record (gets rec["look3d"]); ttl: reel_title.prepare's
    dict (the fallback). keep: a stored rec["look3d"] (recaption: the same look, tint and glow). lock_dir: the heavy-job
    lock's folder (None: the shared one). Never raises (D514 review H1): any error is the 2D name. -> title dict."""
    say = log or (lambda s: None)

    def fallback(why):
        rec["look3d"] = {"fallback": why}
        say(f"name 3D: {why}: the flat name instead")
        return ttl

    try:
        if _DOWN["reason"]:
            return fallback(_DOWN["reason"])
        if live() is not False:
            return fallback("on air (or the studio's state is unknown): Blender runs only off air")
        return _apply(wd, rec, safe, seed_parts, frame, data_dir, recent, ffmpeg, src, pieces, xd, keep, cfg, live,
                      run, exe_version, say, lock_dir, fallback)
    except Exception as e:  # noqa: BLE001 - D514 review H1: a 3D name error never stops the reel or the run
        shutil.rmtree(os.path.join(wd, NAME3D_DIR), ignore_errors=True)
        return fallback(f"3D name failed ({type(e).__name__}: {str(e)[-120:]})")


def _apply(wd, rec, safe, seed_parts, frame, data_dir, recent, ffmpeg, src, pieces, xd, keep, cfg, live, run,
           exe_version, say, lock_dir, fallback):
    t0 = time.monotonic()
    try:
        cfg = cfg or load_config()
        items, n_last = looks(cfg)
    except (OSError, ClipError, KeyError, ValueError) as e:
        return fallback(f"look data not readable ({str(e)[-100:]})")
    by = {lid: p for lid, _, p in items}
    if keep and keep.get("look") in by:
        lid, shift, pal = keep["look"], int(keep.get("shift") or 0), dict(keep.get("palette") or {})
        glow = keep.get("glowHue")
    else:
        pal = {"hue": None, "accent": None, "share": 0.0}
        if ffmpeg and src and pieces:
            try:
                pal = sample_palette(ffmpeg, src, pieces, xd, rec, wd, cfg, run=run)
            except Exception as e:  # noqa: BLE001 - no palette: the pick goes on without colour matching
                pal = dict(pal, note=f"not read ({str(e)[-80:]})")
        lid, shift = pick(items, pal, seed_parts, recent, n_last, cfg)
        glow = glow_hue_for(by[lid], pal)
    p = tinted(by[lid], shift, glow)
    exe, version = exe_version if exe_version is not None else blender()
    if not exe:
        _DOWN["reason"] = "Blender not found"
        return fallback(_DOWN["reason"])
    if not version:
        _DOWN["reason"] = "Blender does not start (no version)"
        return fallback(_DOWN["reason"])
    box = box_for(rec, cfg, safe)
    job = job_for(rec["text"], p, box, cfg)
    r = cfg["render"]
    # D514 review: with no data folder the cache sits next to the run's reel folders (shared), not in each reel's own
    root = os.path.join(data_dir, CACHE_SUB) if data_dir else os.path.join(os.path.dirname(os.path.abspath(wd)), CACHE_DIR)
    entry = os.path.join(root, t3d.cache_key(job, version, SCRIPT))  # D534: the key counts the script too
    lock = None
    if not (os.path.isfile(os.path.join(entry, t3d.DONE)) and t3d._frames_ok(entry, int(job["frames"]))):
        # a new render is a heavy job: the machine-wide lock, taken without waiting; held elsewhere = the flat name.
        # Never a deadlock: the lock never waits, and no caller holds it while reel names are drawn.
        lock = HeavyJobLock(lock_dir, job="name 3D")
        try:
            lock.__enter__()
        except ClipError as e:
            return fallback(f"busy ({str(e)[-160:]})")
    t1 = time.monotonic()
    try:
        d, cached = t3d.render_line(exe, version, job, wd, {"threads": int(r["threads"]), "timeLimitSec": float(r["timeLimitSec"])},
                                    stop=lambda: live() is not False, run=run, script=SCRIPT, cache_root=root,
                                    env=dict(r.get("hideGpu") or {}))
    except t3d.TimedOut as e:
        _DOWN["reason"] = f"{e} (Blender skipped for the rest of the run)"
        return fallback(_DOWN["reason"])
    except t3d.Fallback as e:
        return fallback(str(e))
    except OSError as e:  # Blender cannot start, or the cache cannot be written: the same for every reel of the run
        shutil.rmtree(entry, ignore_errors=True)
        _DOWN["reason"] = f"Blender could not run ({type(e).__name__}: {str(e)[:160]})"
        return fallback(_DOWN["reason"])
    finally:
        if lock is not None:
            lock.__exit__(None, None, None)
    render_sec = time.monotonic() - t1
    t3d.trim_cache(None, int(r["cacheKeep"]), protect={os.path.basename(d)}, cache_root=root)
    t2 = time.monotonic()
    try:
        ov = compose(wd, d, int(job["frames"]), rec, p, box, cfg, seed_parts, frame)
    except Exception as e:  # noqa: BLE001 - incl. cv2.error; the cache entry may be what is broken: gone too
        shutil.rmtree(os.path.join(wd, NAME3D_DIR), ignore_errors=True)
        shutil.rmtree(d, ignore_errors=True)
        return fallback(f"compose failed ({type(e).__name__}: {str(e)[-100:]})")
    rec["look3d"] = {"look": lid, "shift": shift, "glowHue": glow, "font": p["font"], "palette": pal, "cached": cached,
                     "renderSec": round(render_sec, 1), "composeSec": round(time.monotonic() - t2, 1),
                     "totalSec": round(time.monotonic() - t0, 1), "box": [box["w"], box["h"]], "pngs": ov["pngs"],
                     "plan": ov["plan"], "engine": "cycles-cpu"}
    say(f"name 3D: {lid} ({'from the cache' if cached else f'rendered in {render_sec:.1f} s'}), "
        f"{ov['pngs']} frames composited")
    return {k: v for k, v in ov.items() if k not in ("pngs", "plan")}
