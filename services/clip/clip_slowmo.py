# SPDX-License-Identifier: GPL-3.0-or-later
"""D459 slow motion on every edit type (user 2026-11-29): one half-speed moment on the first kill, then the piece
catches up and keeps its length (the speed-ramp core function, registry/functions/speed-ramp.json; rendered by
clip_montage._ramp_video/_ramp_audio).

  Settings > Clips > Slow motion, per edit type, in <data>/settings.json
  clips.slowMotion = {"byType": {<type>: {"on": true | false, "factor": 0.5 .. 0.9}}}
    on      false = no slow motion on that type at all (a reel style's own slow motion included)
    factor  the playback speed of the slow part (0.5 = half speed)
  Nothing saved for a type = data/clip/reel-edit-defaults.json slowMotion (on, factor 0.5, about 0.5 s). A saved type
  that breaks the rules falls back to that default (logged). services/studio-ui/user-settings.mjs checks the same
  value with the same rules (slowMotionProblems).

  Precedence (ramp_spec): the user's off wins over everything; else a reel style that brings its own slow motion keeps
  its ramp (its factor and length); else the default ramp at the user's factor.
  Where: reel, impact, montage (clipper._style_render_plan: the first kill the ramp fits around), beatdrop (the
  ragdoll slow motion: its own rhythm, on/off and factor from here), long (the first kill of each segment, at most
  longMaxPerVideo per video). countdown has none of its own: its entries already carry their type's slow motion.
  With burned-in captions no ramp is added (the words would fall out of step with the slowed picture and sound).

  problems(v) / effective(data_dir) / for_type(data_dir, type) / ramp_spec(setting, style_ramp)
"""

from __future__ import annotations

import os
import sys

from clip_common import SETTINGS_FILE, ClipError, load_json
import clip_realism as rreal

SETTINGS_KEY = "slowMotion"


def defaults():
    return rreal.load_defaults()


def types(d=None):
    return tuple((d or defaults())["slowMotionTypes"])


def _range(d):
    r = d["slowMotion"]["factorRange"]
    return float(r["min"]), float(r["max"])


def problems(v, d=None):
    """Problems with a clips.slowMotion value; [] when fine."""
    d = d or defaults()
    if not isinstance(v, dict):
        return ["clips.slowMotion must be an object"]
    out = [f"unknown clips.slowMotion setting {k}" for k in v if k != "byType"]
    bt = v.get("byType", {})
    if not isinstance(bt, dict):
        return out + ["clips.slowMotion.byType must be an object"]
    lo, hi = _range(d)
    for t, x in bt.items():
        w = f"clips.slowMotion.byType.{t}"
        if t not in types(d):
            out.append(f"clips.slowMotion.byType: unknown edit type {t}")
            continue
        if not isinstance(x, dict):
            out.append(f"{w} must be an object")
            continue
        out += [f"unknown {w} setting {k}" for k in x if k not in ("on", "factor")]
        if "on" in x and not isinstance(x["on"], bool):
            out.append(f"{w}.on must be true or false")
        if "factor" in x:
            f = x["factor"]
            if isinstance(f, bool) or not isinstance(f, (int, float)) or not lo <= float(f) <= hi:
                out.append(f"{w}.factor must be a number from {lo:g} to {hi:g}")
    return out


def default_for(d=None):
    s = (d or defaults())["slowMotion"]
    return {"on": bool(s["on"]), "factor": float(s["factor"]), "sec": float(s["sec"]),
            "catchUp": float(s["catchUp"]), "audio": s["audio"], "preset": s["preset"]}


def effective(data_dir, d=None):
    """{type: {"on", "factor", "sec", "catchUp", "audio", "preset"}} for every slow-motion type; a type with nothing
    (valid) saved has the default; a saved type with a problem falls back to the default (logged)."""
    d = d or defaults()
    out = {t: default_for(d) for t in types(d)}
    if not data_dir:
        return out
    try:
        j = load_json(os.path.join(data_dir, SETTINGS_FILE))
    except (OSError, ClipError, ValueError):
        return out
    c = j.get("clips") if isinstance(j, dict) else None
    v = c.get(SETTINGS_KEY) if isinstance(c, dict) else None
    if v is None:
        return out
    if not isinstance(v, dict) or not isinstance(v.get("byType", {}), dict):
        print("slow motion: the saved setting is not readable; every type uses its default", file=sys.stderr)
        return out
    for t, x in (v.get("byType") or {}).items():
        if t not in out:
            continue
        bad = problems({"byType": {t: x}}, d)
        if bad:
            print(f"slow motion: {t}: the saved setting is not usable ({bad[0]}); the default is used", file=sys.stderr)
            continue
        out[t] = dict(out[t], **{k: (bool(x[k]) if k == "on" else float(x[k])) for k in ("on", "factor") if k in x})
    return out


def for_type(data_dir, t):
    """This type's slow motion, or None for a type without one (countdown, unknown)."""
    return effective(data_dir).get(t)


# ---------------------------------------------------------------- D476 smooth slow motion

# D476 (user 2026-12-03: "the slow motion right now looks like stuttering"; "needs motion blurred slow motion"):
# slowing a piece by f and then taking 60 fps repeats each source frame about 1/f times (measured 54 % repeated frames
# on a slowed span). The smooth step makes the slowed span's in-between frames by motion interpolation, optionally at
# oversample x 60 fps blended back to 60 fps (a film shutter's motion blur), in a pre-pass per span; render_argv
# splices the span file in (clip_montage._smooth_splice). Everything outside the span is today's chain.
#   slowMotion.smooth in data/clip/reel-edit-defaults.json:
#     on                    false = today's path (frames repeated)
#     backend               "minterpolate" (ffmpeg, CPU). interpolate_span is the one place a later backend goes.
#                           D534: "rife-ncnn-vulkan" (RIFE motion interpolation on the graphics card, Vulkan), chosen
#                           at run time by with_rife() when the Settings > Clips switch beatdrop-rife-slowmo is on and
#                           the program is there (Settings > Downloads, or the checkout's .vendor); else minterpolate.
#     rife                  {"model", "gpu" ("auto" | a device number), "timeoutSec"}: the RIFE backend's options
#     minterpolate          the minterpolate options after fps=
#     oversample            1..4: frames made per output frame (1 = no blur)
#     blur                  0..1: the share of those frames blended into one (shutter: 0 none, 0.5 = 180 deg, 1 = 360)
#     maxSourceSecPerClip   the slowed source seconds made smooth per render (render time; key moments first)
#     timeoutSec            one span's pre-pass time limit; over it the span keeps today's path (recorded)
SMOOTH_PREFIX = "slowmo-smooth-"
RIFE = "rife-ncnn-vulkan"
SMOOTH_BACKENDS = ("minterpolate", RIFE)
RIFE_FLAG = "beatdrop-rife-slowmo"  # data/flags.json: a Settings > Clips switch, off by default (D534)
RIFE_ITEM = "rife-slowmo"  # data/downloads/rife-slowmo.json: where the program is unpacked
SPAN_CACHE = "slowmo-span-cache"  # D534: smooth spans kept in the job folder for the flash replan of the same job


def smooth_settings(d=None):
    """The smooth slow-motion settings (defaults file), checked; a broken value -> {"on": False, "reason"}."""
    try:
        s = dict((d or defaults())["slowMotion"]["smooth"])
        s["on"] = bool(s["on"])
        s["oversample"] = int(s["oversample"])
        s["blur"] = float(s["blur"])
        s["maxSourceSecPerClip"] = float(s["maxSourceSecPerClip"])
        s["timeoutSec"] = float(s["timeoutSec"])
        if (s["backend"] not in SMOOTH_BACKENDS or not 1 <= s["oversample"] <= 4 or not 0.0 <= s["blur"] <= 1.0
                or s["maxSourceSecPerClip"] < 0 or s["timeoutSec"] <= 0 or not isinstance(s["minterpolate"], str)):
            raise ValueError("out of range")
        return s
    except (KeyError, TypeError, ValueError, OSError, ClipError) as e:
        return {"on": False, "reason": f"smooth slow motion settings not usable ({type(e).__name__}: {e})"}


def smooth_spans(pieces, s, fps=60):
    """The slowed spans of a render's pieces, key moments first -> [span]. A ramp (the slow part of a speed-ramp, on a
    piece at speed 1) comes before a piece slowed whole (speed below 1: BeatDrop's calm pieces). Each span: {"piece",
    "kind" ramp|speed, "srcAt" (piece seconds), "srcSec", "factor", "n0", "n1" (the piece's output frames it covers),
    "tail" (frames of the piece follow it)} plus "status": "planned" while it fits maxSourceSecPerClip, else
    "skipped" with the reason."""
    out = []
    for i, p in enumerate(pieces):
        sp = float(p.get("speed") or 1.0)
        r = p.get("ramp")
        if r and sp == 1.0 and 0.0 < float(r["factor"]) < 1.0:
            a, f = float(r["at"]), float(r["factor"])
            sec = float(r["sec"])
            n0, n1 = round(a * fps), round((a + sec / f) * fps)
            if n1 > n0:
                out.append({"piece": i, "kind": "ramp", "srcAt": round(a, 4), "srcSec": round(sec, 4), "factor": f,
                            "n0": n0, "n1": n1, "tail": True})
        elif 0.0 < sp < 1.0 and not r:
            n1 = int(p["outFrames"]) if p.get("outFrames") else round((p["end"] - p["start"]) / sp * fps)
            if n1 > 0:
                out.append({"piece": i, "kind": "speed", "srcAt": 0.0, "srcSec": round(n1 / fps * sp, 4), "factor": sp,
                            "n0": 0, "n1": n1, "tail": False})
    out.sort(key=lambda x: (x["kind"] != "ramp", x["piece"]))
    left = float(s.get("maxSourceSecPerClip", 0.0))
    for x in out:
        if x["srcSec"] <= left + 1e-9:
            x["status"] = "planned"
            left -= x["srcSec"]
        else:
            x["status"] = "skipped"
            x["reason"] = "over the smooth slow-motion budget of this render (maxSourceSecPerClip): frames repeated"
    return out


def interp_filters(s, fps=60):
    """The minterpolate backend's filters after the slowed picture: frames made at oversample x fps, the shutter
    blend (tmix of round(oversample x blur) frames), back to fps."""
    m = int(s["oversample"])
    k = max(1, round(m * float(s["blur"])))
    # copy first: minterpolate (ffmpeg 8.1) crashed (access violation) on frames straight from pad (the fit chain);
    # a fresh copy of each frame avoids it (measured 2026-12-03 on a 1080x1920 test pattern)
    f = f"copy,minterpolate=fps={fps * m}:{s['minterpolate']}"
    if m > 1:
        f += (f",tmix=frames={k}" if k > 1 else "") + f",fps={fps}"
    return f


def span_argv(ffmpeg, src, piece, span, frame, s, out_name, layout=None, threads=4, fps=60):
    """The pre-pass of one span (minterpolate backend): the span's source (plus three frames so the last made frames
    have a frame after them), framed like the piece (clip_montage.fit_chain), slowed by the factor, interpolated and
    blended, exactly n1 - n0 frames at fps -> out_name (FFV1 in NUT: lossless, exact time stamps)."""
    import clip_montage as mont  # noqa: PLC0415
    ow, oh = int(frame["width"]), int(frame["height"])
    pre, fit = mont.fit_chain("[0:v]", ow, oh, layout, 0)
    n = int(span["n1"]) - int(span["n0"])
    f = float(span["factor"])
    if span["kind"] == "speed":
        dur = float(piece["end"]) - float(piece["start"])
    else:
        dur = float(span["srcSec"]) + 3.0 / fps
    graph = ";".join(pre + [f"{fit}setpts=PTS-STARTPTS,setpts=PTS/{f:.6f},{interp_filters(s, fps)},format=yuv420p,"
                            f"tpad=stop_mode=clone:stop={fps},trim=end_frame={n},setpts=PTS-STARTPTS,setsar=1[o]"])
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", str(threads),
            "-ss", f"{float(piece['start']) + float(span['srcAt']):.3f}", "-t", f"{dur:.3f}", "-an", "-sn", "-i", src,
            "-filter_complex", graph, "-map", "[o]", "-c:v", "ffv1", "-f", "nut", out_name]


def interpolate_span(ffmpeg, src, piece, span, frame, wd, s, out_name, layout=None, run=None, stop=None, threads=4):
    """THE backend step (D476): one slowed span -> wd/out_name with exactly n1 - n0 smooth frames at 60 fps, framed like
    the piece. -> (ok, reason or None). "minterpolate" (ffmpeg, CPU) or, D534, "rife-ncnn-vulkan" (rife_span: the same
    contract, the in-between frames made by RIFE on the graphics card)."""
    import subprocess  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    if s["backend"] == RIFE:
        ok, why = rife_span(ffmpeg, src, piece, span, frame, wd, s, out_name, layout=layout, run=run, stop=stop,
                            threads=threads)
        if ok or why == "stopped: on air":
            return ok, why
        # RIFE failing (graphics card, driver, program): this span the processor way, as before D534
        print(f"slow motion: {why}; this span with minterpolate", file=sys.stderr)
        s["rifeFailed"] = str(why)[:200]
        s = dict(s, backend="minterpolate")
    if s["backend"] != "minterpolate":
        return False, f"unknown smooth backend {s['backend']}"
    run = run or run_tool
    try:
        r = run(span_argv(ffmpeg, src, piece, span, frame, s, out_name, layout=layout, threads=threads), cwd=wd,
                timeout=float(s["timeoutSec"]), stop=stop)
    except subprocess.TimeoutExpired:
        return False, f"the smooth pre-pass took longer than {float(s['timeoutSec']):g} s"
    if r.returncode == STOPPED_RC:
        return False, "stopped: on air"
    if r.returncode != 0 or not os.path.isfile(os.path.join(wd, out_name)):
        return False, f"the smooth pre-pass failed (exit {r.returncode}): {(r.stderr or '').strip()[-160:]}"
    return True, None


# ---------------------------------------------------------------- D534 the RIFE backend
# rife-ncnn-vulkan (MIT, nihui/rife-ncnn-vulkan release 20221029; data/downloads/rife-slowmo.json has the URL, size and
# SHA-256): a program that reads a folder of frames and writes -n frames spread evenly over them (output frame i sits at
# input position i x N / n), each in-between frame made by the RIFE model on the graphics card through Vulkan.
# rife_span: the span's source frames, framed like the piece, as PNG (ffmpeg, the source's own colour matrix and range
# both ways, source_color, so the YUV values come back as they went in); RIFE makes round(N x oversample / factor) frames, so frame j sits at source
# frame j x factor / oversample, the same times minterpolate's frames have (setpts=PTS/factor, fps=60 x oversample);
# then the same shutter blend (tmix), fps=60 and exactly n1 - n0 frames into FFV1/NUT as the minterpolate pre-pass.

def rife_exe(models_dir=None, repo=None):
    """The RIFE program: the copy Settings > Downloads unpacked (<UJWALAM_MODELS_DIR>/<dest>/<root>/<exe>), else the
    checkout's .vendor/<root>/<exe> -> absolute path or None. Folder names from data/downloads/rife-slowmo.json."""
    from clip_common import REPO_ROOT  # noqa: PLC0415
    repo = repo or REPO_ROOT
    try:
        item = next(x for x in load_json(os.path.join(repo, "data", "downloads", RIFE_ITEM + ".json"))["items"]
                    if x["id"] == RIFE_ITEM)
        root, exe = item["unpack"]["root"], item["unpack"]["exe"]
        dest = item["dest"].split("/", 1)[1]  # "models/<x>": <x> under the models folder
    except (OSError, ClipError, ValueError, KeyError, IndexError, StopIteration):
        return None
    models_dir = models_dir if models_dir is not None else os.environ.get("UJWALAM_MODELS_DIR")
    for d in ([os.path.join(models_dir, dest, root)] if models_dir else []) + [os.path.join(repo, ".vendor", root)]:
        f = os.path.join(d, exe)
        if os.path.isfile(f):
            return os.path.abspath(f)
    return None


def with_rife(s, data_dir, exe=None):
    """D534: the smooth settings with backend rife-ncnn-vulkan when the Settings > Clips switch is on and the program
    and its model are there; else s unchanged, with "rifeNote" saying why when the switch is on (minterpolate)."""
    if not s.get("on"):
        return s
    from clip_common import flag_on  # noqa: PLC0415
    try:
        on = bool(flag_on(data_dir, RIFE_FLAG)) if data_dir else False
    except (OSError, ValueError, KeyError, TypeError, ClipError):
        on = False
    if not on:
        return s
    exe = exe or rife_exe()
    r = s.get("rife") or {}
    if not exe:
        return dict(s, rifeNote="RIFE is on but not downloaded (Settings > Downloads): minterpolate")
    if not os.path.isdir(os.path.join(os.path.dirname(exe), str(r.get("model") or ""))):
        return dict(s, rifeNote=f"RIFE model {r.get('model')} not found next to the program: minterpolate")
    return dict(s, backend=RIFE, rifeExe=exe)


def rife_frames_needed(n_in, factor, oversample):
    """RIFE's -n: output frame j at input position j x n_in / n, wanted at j x factor / oversample."""
    return max(1, int(round(n_in * int(oversample) / float(factor))))


# the RIFE frames' trip through RGB: exact rounding and full chroma (a BT.709 1920x1080 test pattern there and back:
# luma PSNR 56.5 dB against 50.6 dB with the default flags, mean colour within 0.7 of 255 levels; 2026-12-14)
RGB_FLAGS = "accurate_rnd+full_chroma_int"


def source_color(src):
    """The source's colour matrix and range as the scale filter names them -> (matrix, range). The RIFE frames go
    through RGB: the same matrix both ways keeps the picture's values; the source's own one clips the fewest colours.
    Untagged: bt601, ffmpeg's own default for untagged video. Measured 2026-12-14 (synthetic testsrc2, untagged): a
    fixed bt709 shifted the mean colour by up to 1.7 of 255 levels, the source's own matrix by at most 0.6."""
    try:
        import av  # noqa: PLC0415
        with av.open(src) as c:
            st = c.streams.video[0]
            fr = next(c.decode(st))
            cs, cr = int(getattr(fr, "colorspace", 2) or 2), int(getattr(fr, "color_range", 0) or 0)
    except Exception:  # noqa: BLE001 - unreadable here: ffmpeg's defaults
        cs, cr = 2, 0
    matrix = {1: "bt709", 9: "bt2020", 10: "bt2020", 7: "smpte240m", 4: "fcc"}.get(cs, "bt601")
    return matrix, "pc" if cr == 2 else "tv"


def rife_extract_argv(ffmpeg, src, piece, span, frame, layout, in_dir, threads=4, fps=60, color=("bt601", "tv")):
    import clip_montage as mont  # noqa: PLC0415
    ow, oh = int(frame["width"]), int(frame["height"])
    pre, fit = mont.fit_chain("[0:v]", ow, oh, layout, 0)
    if span["kind"] == "speed":
        dur = float(piece["end"]) - float(piece["start"])
    else:
        dur = float(span["srcSec"]) + 3.0 / fps
    graph = ";".join(pre + [f"{fit}setpts=PTS-STARTPTS,fps={fps},scale=in_color_matrix={color[0]}:"
                            f"in_range={color[1]}:flags={RGB_FLAGS},format=rgb24[o]"])
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", str(threads),
            "-ss", f"{float(piece['start']) + float(span['srcAt']):.3f}", "-t", f"{dur:.3f}", "-an", "-sn", "-i", src,
            "-filter_complex", graph, "-map", "[o]", "-start_number", "1", os.path.join(in_dir, "%08d.png")]


def rife_argv(exe, in_dir, out_dir, n_out, r):
    g = str(r.get("gpu", "auto"))
    return ([exe, "-i", in_dir, "-o", out_dir, "-n", str(int(n_out)), "-m",
             os.path.join(os.path.dirname(exe), str(r["model"])), "-f", "%08d.png"]
            + ([] if g == "auto" else ["-g", g]))


def rife_assemble_argv(ffmpeg, out_dir, s, n, out_name, threads=4, fps=60, color=("bt601", "tv")):
    m = int(s["oversample"])
    k = max(1, round(m * float(s["blur"])))
    blend = ((f"tmix=frames={k}," if k > 1 else "") + f"fps={fps},") if m > 1 else ""
    graph = (f"[0:v]{blend}scale=out_color_matrix={color[0]}:out_range={color[1]}:flags={RGB_FLAGS},format=yuv420p,"
             f"tpad=stop_mode=clone:stop={fps},trim=end_frame={n},setpts=PTS-STARTPTS,setsar=1[o]")
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", str(threads), "-framerate", str(fps * m),
            "-start_number", "1", "-i", os.path.join(out_dir, "%08d.png"), "-filter_complex", graph, "-map", "[o]",
            "-c:v", "ffv1", "-f", "nut", out_name]


def rife_span(ffmpeg, src, piece, span, frame, wd, s, out_name, layout=None, run=None, stop=None, threads=4, fps=60):
    """The RIFE backend of interpolate_span (same contract). The frames go in a folder next to out_name (removed here,
    and by smooth_cleanup on any path). Never on air: nothing starts when stop() says so and a running step is stopped
    (run_tool). -> (ok, reason or None); s["rifeGpu"] gets the graphics card RIFE named (evidence)."""
    import shutil  # noqa: PLC0415
    import subprocess  # noqa: PLC0415
    import time  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    run = run or run_tool
    r = s.get("rife") or {}
    exe = s.get("rifeExe")
    if not exe or not os.path.isfile(exe):
        return False, "the RIFE program is not there"
    if stop is not None and stop():
        return False, "stopped: on air"
    n = int(span["n1"]) - int(span["n0"])
    tmp = os.path.join(wd, out_name + ".frames")
    in_dir, out_dir = os.path.join(tmp, "in"), os.path.join(tmp, "out")
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(in_dir)
    os.makedirs(out_dir)
    limit = float(r.get("timeoutSec") or s["timeoutSec"])
    t_end = time.monotonic() + limit
    color = source_color(src)
    steps = [("frame extract", lambda: rife_extract_argv(ffmpeg, src, piece, span, frame, layout, in_dir,
                                                          threads=threads, fps=fps, color=color)),
             ("RIFE", lambda: rife_argv(exe, in_dir, out_dir, rife_frames_needed(
                 len(os.listdir(in_dir)), span["factor"], s["oversample"]), r)),
             ("assemble", lambda: rife_assemble_argv(ffmpeg, out_dir, s, n, out_name, threads=threads, fps=fps,
                                                     color=color))]
    try:
        for what, argv in steps:
            if what == "RIFE" and len(os.listdir(in_dir)) < 2:
                return False, "RIFE: fewer than two source frames"
            left = t_end - time.monotonic()
            if left <= 0:
                raise subprocess.TimeoutExpired(what, 0)
            res = run(argv(), cwd=wd, timeout=left, stop=stop)
            if res.returncode == STOPPED_RC:
                return False, "stopped: on air"
            if res.returncode != 0:
                return False, (f"RIFE pre-pass: {what} step failed (exit {res.returncode}): "
                               f"{(res.stderr or '').strip()[-160:]}")
            if what == "RIFE":
                gpu = [x.strip() for x in (res.stderr or "").splitlines() if x.strip().startswith("[0 ")]
                s["rifeGpu"] = gpu[0][1:].split("]")[0].split(" ", 1)[-1][:80] if gpu else None  # "[0 <name>]  queue.."
        if not os.path.isfile(os.path.join(wd, out_name)):
            return False, "RIFE assemble wrote nothing"
        return True, None
    except subprocess.TimeoutExpired:
        return False, f"the RIFE pre-pass took longer than {limit:g} s"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _span_key(src, piece, span, frame, layout, s):
    """D534: what makes a smooth span file: the source file (name, size, mtime), the piece's source times, the span,
    the frame, the layout and the smooth settings with the backend."""
    import hashlib  # noqa: PLC0415
    import json  # noqa: PLC0415
    try:
        st = os.stat(src)
        ident = [os.path.basename(src), st.st_size, int(st.st_mtime)]
    except OSError:
        return None
    keep = {k: s.get(k) for k in ("backend", "minterpolate", "oversample", "blur", "rife")}
    raw = json.dumps([ident, [piece.get("start"), piece.get("end")],
                      {k: span.get(k) for k in ("kind", "srcAt", "srcSec", "factor", "n0", "n1", "tail")},
                      frame, layout, keep], sort_keys=True, default=str)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:24]


def _link(a, b):
    import shutil  # noqa: PLC0415
    _drop(b)
    try:
        os.link(a, b)
    except OSError:
        shutil.copyfile(a, b)


def span_cache_clear(wd):
    """D534: the smooth spans kept for the flash replan of this job go when the job ends."""
    import shutil  # noqa: PLC0415
    shutil.rmtree(os.path.join(wd, SPAN_CACHE), ignore_errors=True)


def smooth_prepare(ffmpeg, src, pieces, frame, wd, layout=None, run=None, stop=None, threads=4, tag="", s=None):
    """D476: the smooth files of a render's slowed spans -> (spans for clip_montage.render_argv(smooth=), record for
    render.json or None when nothing is slowed). Never raises: a span whose pre-pass fails or runs out of time keeps
    today's path and the record says why. tag keeps the files of two renders in one folder apart (H and V)."""
    import time  # noqa: PLC0415
    s = s if s is not None else smooth_settings()
    if not pieces:
        return [], None
    spans = smooth_spans(pieces, s) if s.get("on") else []
    if not s.get("on"):
        slowed = smooth_spans(pieces, {"maxSourceSecPerClip": 0.0})
        if not slowed:
            return [], None
        return [], {"on": False, "reason": s.get("reason") or "smooth slow motion is off", "spans": len(slowed)}
    if not spans:
        return [], None
    from clip_common import doing  # noqa: PLC0415  (D502 review 3: the heartbeat says which span runs)
    rec = {"on": True, "backend": s["backend"], "oversample": s["oversample"], "blur": s["blur"], "spans": []}
    if s.get("rifeNote"):
        rec["note"] = s["rifeNote"]
    out = []
    n_planned = sum(1 for x in spans if x["status"] == "planned")
    k = 0
    for x in spans:
        row = {k: x[k] for k in ("piece", "kind", "srcSec", "factor", "n0", "n1")}
        if x["status"] != "planned":
            rec["spans"].append(dict(row, status="skipped", reason=x["reason"]))
            continue
        name = f"{SMOOTH_PREFIX}{tag}{x['piece']:03d}.nut"
        t0 = time.monotonic()
        k += 1
        key = _span_key(src, pieces[x["piece"]], x, frame, layout, s)
        kept = os.path.join(wd, SPAN_CACHE, key + ".nut") if key else None
        cached = False
        try:
            if kept and os.path.isfile(kept):  # D534: made earlier in this job (the flash replan): the same file
                _link(kept, os.path.join(wd, name))
                ok, why, cached = True, None, True
            else:
                with doing(f"Smoothing slow motion: span {k} of {n_planned}"):
                    ok, why = interpolate_span(ffmpeg, src, pieces[x["piece"]], x, frame, wd, s, name,
                                               layout=layout, run=run, stop=stop, threads=threads)
                if ok and kept and os.path.isfile(os.path.join(wd, name)):
                    os.makedirs(os.path.dirname(kept), exist_ok=True)
                    _link(os.path.join(wd, name), kept)
        except Exception as e:  # noqa: BLE001  (never stops the render: the span keeps today's path)
            ok, why = False, f"{type(e).__name__}: {str(e)[-160:]}"
        sec = round(time.monotonic() - t0, 1)
        if ok:
            out.append({"piece": x["piece"], "file": name, "n0": x["n0"], "n1": x["n1"], "tail": x["tail"]})
            rec["spans"].append(dict(row, status="smooth", sec=sec, **({"cached": True} if cached else {})))
            if s.get("rifeGpu"):
                rec["gpu"] = s["rifeGpu"]
            if s.get("rifeFailed"):
                rec["rifeFailed"] = s["rifeFailed"]
        else:
            _drop(os.path.join(wd, name))
            rec["spans"].append(dict(row, status="fallback", reason=why, sec=sec))
            print(f"slow motion: piece {x['piece']}: not smooth ({why}); frames repeated as before", file=sys.stderr)
            if why == "stopped: on air":
                break
    return out, rec


def smooth_failed(rec, reason):
    """The render with the smooth spans failed and was made again without them: every smooth span -> fallback."""
    if not rec:
        return rec
    return dict(rec, spans=[dict(x, status="fallback", reason=f"the render with it failed: {reason[-160:]}")
                            if x.get("status") == "smooth" else x for x in rec.get("spans") or []])


def smooth_cleanup(wd):
    """Removes every smooth span file in wd (after the render, on any path)."""
    try:
        names = os.listdir(wd)
    except OSError:
        return
    import shutil  # noqa: PLC0415
    for n in names:
        if n.startswith(SMOOTH_PREFIX):
            p = os.path.join(wd, n)
            if os.path.isdir(p):  # D534: a RIFE span's frame folder left by a crash
                shutil.rmtree(p, ignore_errors=True)
            else:
                _drop(p)


def _drop(path):
    try:
        os.remove(path)
    except OSError:
        pass


def ramp_spec(setting, style_ramp=None):
    """The ramp a reel gets -> {"preset", "factor", "sec"} (reel_style.ramp_for's input) or None.
    setting None (an unknown type): only the style's ramp. setting off: None, style included. Style ramp: kept as is.
    Else the default ramp at the user's factor."""
    if setting is not None and not setting.get("on"):
        return None
    if style_ramp:
        return style_ramp
    if setting is None:
        return None
    return {"preset": setting["preset"], "factor": float(setting["factor"]), "sec": float(setting["sec"]),
            "catchUp": float(setting["catchUp"]), "source": "settings"}
