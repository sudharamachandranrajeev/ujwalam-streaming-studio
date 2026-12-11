# SPDX-License-Identifier: GPL-3.0-or-later
"""BD4 BeatDrop effects (D415, plan docs/plan/2026-11-21-beatdrop-montages.md section 5): the core functions
scope-zoom-transition, whip-pan, impact-flash, rgb-split, shot-shake, letterbox, ragdoll-slowmo and bloom-grade, as one
ffmpeg filter graph fragment run once on the joined montage picture (clip_montage.render_argv(fx=)).

An effect is data: {"fn": core function id, "at": reel seconds, "params": {...}} (letterbox also "end"); the params
come from the function's registry manifest defaults (registry/functions/<id>.json), a preset's params, then the plan's
own values, each clamped to the manifest's safeRanges. ragdoll-slowmo is a speed-ramp on the piece (the planner) plus
the zoom pulse here.

Flash safety (AGENTS.md): impact flashes are re-spaced on the final (beat-synced) timeline by space_flashes(): at most
maxFlashesPerSec in any 1 s window and at least minGapSec apart; a flash that does not fit becomes a colour pulse
(a low-alpha tint, below the flash threshold). Hard cuts with a big luminance jump count in the same budget (the
planner measures each cut edge; "cut-soften" is the dissolve over a cut that is over budget, a safety element, not a
registry effect). Every rendered montage is measured from frame luminance by the same analyser as `fx test`
(services/overlay-server/flash-detect.mjs) before it may be published (beatdrop.make).
"""

from __future__ import annotations

import json
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
REGISTRY = os.path.normpath(os.path.join(_HERE, "..", "..", "registry"))
FUNCTIONS = ("scope-zoom-transition", "whip-pan", "impact-flash", "rgb-split", "shot-shake", "letterbox",
             "ragdoll-slowmo", "bloom-grade")


def manifest(fn, registry=REGISTRY):
    with open(os.path.join(registry, "functions", f"{fn}.json"), encoding="utf-8") as f:
        return json.load(f)


def preset(pid, registry=REGISTRY):
    with open(os.path.join(registry, "presets", f"{pid}.json"), encoding="utf-8") as f:
        return json.load(f)


def params_for(fn, over=None, preset_id=None, registry=REGISTRY):
    """Manifest defaults, then a preset's params, then over; numbers clamped to the manifest's safeRanges."""
    m = manifest(fn, registry)
    p = dict(m["params"]["defaults"])
    if preset_id:
        pr = preset(preset_id, registry)
        if pr["function"] != fn:
            raise ValueError(f"preset {preset_id} is not a {fn} preset")
        p.update(pr["params"])
        import reel_looks as rl  # noqa: PLC0415 - D517 L5: the user's Reel looks values for this preset
        p = rl.override(preset_id, m, p)
    p.update(over or {})
    for k, (lo, hi) in (m["params"].get("safeRanges") or {}).items():
        if isinstance(p.get(k), (int, float)) and not isinstance(p.get(k), bool):
            p[k] = min(max(p[k], lo), hi)
    return p


def window_peak(frames, fps=60, only=None):
    """The flash checker's count (flash-detect.mjs maxPerWindow): the most transitions (frame indices) inside any
    window of round(fps) frames that starts at a transition. only: count only windows that hold one of these frames."""
    s = sorted(frames)
    w = max(1, int(round(fps)))
    best = 0
    for i, a in enumerate(s):
        if only is not None and not any(a <= f < a + w for f in only):
            continue
        best = max(best, sum(1 for b in s[i:] if b < a + w))
    return best


def space_flashes(effects, max_per_sec=3, min_gap=0.34, cuts=(), soften_frames=3, fps=60, budget=None, fixed=()):
    """Impact flashes on the final timeline, budgeted the way the flash checker counts (R1 phase 6b, D455).

    The checker (services/overlay-server/flash-detect.mjs) counts transitions, not effects: a change in relative
    luminance of 0.1 or more, darker side below 0.8, in the whole frame or any one-third window; a flash is two
    transitions and a 1 s window with more than 2 x max_per_sec transitions fails. So here a white hit flash counts two
    transitions (on and off, `frames` apart) and a hard cut with a big jump counts one. budget: the transitions this
    plan may place in any 1 s window (default 2 x max_per_sec; beatdrop.json flash.plannedTransitionsPerSec keeps
    headroom for the footage's own flashes, which the plan cannot see). Every cut is placed first (a cut cannot be
    demoted); then, in time order, an impact flash stays a flash only when it is at least min_gap from every counted
    event and its two transitions keep every window it touches within budget; the rest become colour pulses (mode
    "pulse", too faint to be a transition). -> new list (others unchanged).

    fixed: the montage's own transitions on the output timeline, the cuts included, one frame list per checker window
    (beatdrop footage_scan); a flash must fit in every window together with them and the flashes already kept (the
    cut list is then not counted again).

    cuts (D415 review): {"at", "from", "to"} (relative luminance 0..1 at each side). A cut closer than min_gap to the
    cut before it, or in a window that the cuts alone put over budget, gets a soften_frames luma-matched dissolve (a
    "cut-soften" entry) and is marked "softened" in place. A dissolve is still a transition to the checker, so it is
    counted the same. The rendered file is measured afterwards (beatdrop.make): planning never stands in for that."""
    budget = 2 * int(max_per_sec) if budget is None else int(budget)
    F = lambda t: int(round(t * fps))  # noqa: E731
    cut_frames = [F(c["at"]) for c in cuts]
    trans = list(cut_frames)
    times = sorted(c["at"] for c in cuts)
    prev = None
    for c in sorted(cuts, key=lambda c: c["at"]):
        f = F(c["at"])
        over = window_peak(cut_frames, fps, only=[f]) > budget
        c["softened"] = (prev is not None and c["at"] - prev < min_gap) or over
        prev = c["at"]
    out = []
    kept = []
    fixed = [list(r) for r in fixed]
    for e in sorted(effects, key=lambda e: e["at"]):
        if e["fn"] != "impact-flash":
            out.append(e)
            continue
        t = e["at"]
        f0 = F(t)
        new = [f0, f0 + max(1, int((e.get("params") or {}).get("frames", 2)))]
        ok = (all(abs(t - k) >= min_gap - 1e-9 for k in times)
              and all(window_peak(base + new, fps, only=new) <= budget
                      for base in ([kept + r for r in fixed] if fixed else [trans])))
        if ok:
            trans += new
            kept += new
            times.append(t)
        out.append(dict(e, mode="flash" if ok else "pulse"))
    for c in cuts:
        if c["softened"]:
            out.append({"fn": "cut-soften", "at": round(c["at"], 4),
                        "params": soften_params(c["from"], c["to"], soften_frames)})
    return out


def soften_params(l_from, l_to, frames=3):
    """A dissolve from the outgoing shot's luminance to the incoming one over `frames` frames, drawn as a black (incoming
    brighter) or white (incoming darker) veil over the first frames of the incoming shot. alpha matches the outgoing
    level on the first frame (sRGB approximation, gamma 2.2) and falls linearly to 0."""
    sa, sb = max(l_from, 0.0) ** (1 / 2.2), max(l_to, 0.0) ** (1 / 2.2)
    if sb > sa:
        colour, alpha = "black", 1.0 - sa / sb
    else:
        colour, alpha = "white", (sa - sb) / (1.0 - sb) if sb < 1 else 0.0
    return {"frames": int(frames), "colour": colour, "alpha": round(min(max(alpha, 0.0), 1.0), 4)}


def _between(a, b):
    return f"between(t,{a:.4f},{b:.4f})"


def mix_weights(n):
    """D464 update: centre-heavy (triangular) tmix weights over n frames, e.g. 3 -> [1, 2, 1], 6 -> [1, 2, 3, 3, 2, 1]:
    the middle frames carry the picture and the outer ones only soften flicker, so fast action ghosts less than with
    equal weights."""
    n = int(n)
    return [min(i + 1, n - i) for i in range(n)]


def smooth_lines(spans, src, dst, tag="bdS", fps=60):
    """Footage smoothing (tmix) only inside time spans, as filter graph lines from src to dst.
    spans: [(frames, start, end)]. Per span, a copy of the picture is trimmed to the span plus an n-frame lead-in (so
    the first frame in the span already mixes n frames), mixed by tmix, the lead-in trimmed off again (trim keeps the
    timestamps), and laid over the picture by an overlay that passes the picture through outside the span. tmix only
    runs over the span. Never `tmix=...:enable=`: in ffmpeg 8.1 tmix with a timeline window drops frames and outputs
    posterised green garbage (chroma near 20 instead of 128) once the window opens; it turned 0.7 s of the 25 Nov
    BeatDrop render green (D461)."""
    # D464: one mixed copy per frame count over the whole picture, laid over only inside its spans. The copy is never
    # trimmed: a trimmed copy has no frame until its span starts, so the overlay held every frame of the picture before
    # it in memory (ffmpeg grew 0.6-1.4 GB/min and the 25 Nov run4 render stalled; run3 took 2138 s instead of 718 s).
    by = {}
    for n, a, b in spans:
        by.setdefault(int(n), []).append((float(a), float(b)))
    lines, cur = [], src
    for k, n in enumerate(sorted(by)):
        out = dst if k == len(by) - 1 else f"[{tag}{k}o]"
        en = "+".join(_between(a, b) for a, b in sorted(by[n]))
        lines.append(f"{cur}split=2[{tag}{k}a][{tag}{k}b]")
        w = " ".join(str(x) for x in mix_weights(n))
        lines.append(f"[{tag}{k}b]tmix=frames={n}:weights='{w}'[{tag}{k}m]")
        lines.append(f"[{tag}{k}a][{tag}{k}m]overlay=eof_action=pass:repeatlast=0:format=yuv420:"
                     f"enable='{en}',format=yuv420p{out}")
        cur = out
    return lines


def _ease_window(a, ti, b, to):
    """0..1: up over [a, a+ti], 1 until b-to, down to 0 at b (linear; t-based)."""
    return (f"(between(t,{a:.4f},{b:.4f})*min(1,min((t-{a:.4f})/{ti:.4f},({b:.4f}-t)/{to:.4f})))")


def moving_windows(effects, fps=60):
    """[(fn, start s, end s)] of the effects that move the picture (zoom, slide), the same windows graph() draws them
    in. Codex BD5 review: a title pinned to the footage cannot follow these (it is tracked before the effects)."""
    out = []
    for e in effects:
        p, t = e["params"], e["at"]
        if e["fn"] == "scope-zoom-transition":
            out.append((e["fn"], t - p["inFrames"] / fps, t + p["outFrames"] / fps))
        elif e["fn"] == "ragdoll-slowmo":
            out.append((e["fn"], t, t + (p["zoomInMs"] + p["zoomOutMs"]) / 1000.0))
        elif e["fn"] == "hero-bw":
            out.append((e["fn"], t, e["end"]))
        elif e["fn"] == "whip-pan":
            out.append((e["fn"], t - p["frames"] / fps / 2.0, t + p["frames"] / fps / 2.0))
        elif e["fn"] == "shot-shake":
            out.append((e["fn"], t, t + p["frames"] / fps))
    return out


def graph(effects, frame, fps=60):
    """effects -> (filter graph fragment reading [fxin] and writing [fxout]) or None when there is nothing to draw.
    Order: zoom (scope push, ragdoll pulse), offsets (whip, shake), directional blur, RGB split, bloom, letterbox,
    flashes and colour pulses last (so a flash is never blurred or split)."""
    ow, oh = int(frame["width"]), int(frame["height"])
    by = {}
    for e in effects:
        by.setdefault(e["fn"], []).append(e)
    chain = []
    # zoom: scope push into the lens before the join, the next piece starts inside it; ragdoll pulses on kills
    zterms = []
    for e in by.get("scope-zoom-transition", []):
        p, j = e["params"], e["at"]
        ti, to, s = p["inFrames"] / fps, p["outFrames"] / fps, p["scale"] - 1.0
        zterms.append(f"{s:.4f}*(between(it,{j - ti:.4f},{j:.4f})*(it-{j - ti:.4f})/{ti:.4f}"
                      f"+gt(it,{j:.4f})*lte(it,{j + to:.4f})*(1-(it-{j:.4f})/{to:.4f}))")
    for e in by.get("ragdoll-slowmo", []):
        p, t = e["params"], e["at"]
        ti, to, s = p["zoomInMs"] / 1000.0, p["zoomOutMs"] / 1000.0, p["zoom"] - 1.0
        zterms.append(f"{s:.4f}*(between(it,{t:.4f},{t + ti:.4f})*sin(PI/2*(it-{t:.4f})/{ti:.4f})"
                      f"+gt(it,{t + ti:.4f})*lte(it,{t + ti + to:.4f})*cos(PI/2*(it-{t + ti:.4f})/{to:.4f}))")
    for e in by.get("hero-bw", []):  # BD5 (D416): slow linear push-in, eased back to 1 over outMs (no snap at the end)
        p, a, b = e["params"], e["at"], e["end"]
        to = min(p["outMs"] / 1000.0, (b - a) / 2)
        m = b - to
        zterms.append(f"{p['push'] - 1.0:.4f}*(between(it,{a:.4f},{m:.4f})*(it-{a:.4f})/{max(m - a, 0.001):.4f}"
                      f"+gt(it,{m:.4f})*lte(it,{b:.4f})*cos(PI/2*(it-{m:.4f})/{max(to, 0.001):.4f}))")
    # R1 phase 6b (D455): footage flicker (gun fire) smoothed only inside the spans the footage scan found over the
    # limit; first, so the effects drawn after it stay sharp (smooth_lines: never tmix with enable=, D461)
    smooth = [(e["params"]["frames"], e["at"], e["end"]) for e in by.get("footage-smooth", [])]
    if zterms:
        chain.append(f"zoompan=z='min(3,1+{'+'.join(zterms)})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
                     f":s={ow}x{oh}:fps={fps}")
    # offsets: the picture slides inside a padded frame (outside the windows it is exactly where it was)
    xt, yt, blur = [], [], []
    for e in by.get("whip-pan", []):
        p, j = e["params"], e["at"]
        h = p["frames"] / fps / 2.0
        a, b = j - h, j + h
        xt.append(f"{_between(a, b)}*{p['direction'] * p['offset'] * ow:.2f}*sin(PI*(t-{a:.4f})/{b - a:.4f})")
        blur.append((a, b))
    for e in by.get("shot-shake", []):
        p, a = e["params"], e["at"]
        d = p["frames"] / fps
        amp = p["amplitude"] * oh
        xt.append(f"{_between(a, a + d)}*{amp:.2f}*sin(2*PI*{p['hz']:.2f}*(t-{a:.4f}))*(1-(t-{a:.4f})/{d:.4f})")
        yt.append(f"{_between(a, a + d)}*{amp * 0.6:.2f}*cos(2*PI*{p['hz']:.2f}*(t-{a:.4f}))*(1-(t-{a:.4f})/{d:.4f})")
    if xt or yt:
        mx = max(8, int(0.15 * ow)) // 2 * 2
        my = max(8, int(0.05 * oh)) // 2 * 2
        cx = f"{mx}+clip({'+'.join(xt) or 0},-{mx},{mx})"
        cy = f"{my}+clip({'+'.join(yt) or 0},-{my},{my})"
        # R1 phase 6b (D455): the margin mirrors the picture's edge instead of black, so a whip or shake never slides
        # a black edge into one third of the frame (the V file measured 3.5 flashes/s from that alone)
        chain.append(f"pad=iw+{2 * mx}:ih+{2 * my}:{mx}:{my}:color=black,"
                     f"fillborders=left={mx}:right={mx}:top={my}:bottom={my}:mode=mirror,"
                     f"crop={ow}:{oh}:x='{cx}':y='{cy}'")
    if blur:
        r = int(max(e["params"]["blur"] for e in by["whip-pan"]))
        chain.append(f"dblur=angle=0:radius={r}:enable='{'+'.join(_between(a, b) for a, b in blur)}'")
    if by.get("rgb-split"):
        en = "+".join(_between(e["at"], e["at"] + e["params"]["frames"] / fps) for e in by["rgb-split"])
        px = int(max(e["params"]["shift"] for e in by["rgb-split"]) * ow)
        chain.append(f"format=gbrp,rgbashift=rh=-{px}:bh={px}:enable='{en}',format=yuv420p")
    if by.get("hero-bw"):  # BD5: saturation to 0 over inMs, back over outMs (no luminance change, no flash)
        k = "+".join(_ease_window(e["at"], e["params"]["inMs"] / 1000.0, e["end"], e["params"]["outMs"] / 1000.0)
                     for e in by["hero-bw"])
        chain.append(f"hue=s='max(0,1-min(1,{k}))'")
    pre = ",".join(chain) if chain else "null"
    bloom = by.get("bloom-grade")
    lines = smooth_lines(smooth, "[fxin]", "[bdSm]", fps=fps) if smooth else []
    fin = "[bdSm]" if smooth else "[fxin]"
    if bloom:
        p = bloom[0]["params"]
        lines.append(f"{fin}{pre},split[bdA][bdB]")
        lines.append(f"[bdB]gblur=sigma={p['sigma']:.2f}[bdG]")
        lines.append(f"[bdA][bdG]blend=all_mode=screen:all_opacity={p['glow']:.3f},hue=s={p['saturation']:.3f}[bdP]")
        cur = "[bdP]"
    else:
        lines.append(f"{fin}{pre}[bdP]")
        cur = "[bdP]"
    post = []
    for e in by.get("letterbox", []):
        p = e["params"]
        a, b = e["at"], e["end"]
        # R1 phase 6b (D455): drawbox has no time variable (its `t` is the line thickness, so a t-based height drew
        # the whole frame black for the bars' whole window); the ease is one fixed-height box per output frame
        # Steps are output frame numbers (drawbox `n`), not times: time windows a frame wide missed or doubled frames,
        # so the bars blinked on and off every few frames while they eased out (a 5 flashes/s strobe in the 25 Nov
        # H file)
        fa, fb = int(round(a * fps)), int(round(b * fps))
        n_in = max(1, int(round(p["inMs"] / 1000.0 * fps)))
        n_out = max(1, int(round(p["outMs"] / 1000.0 * fps)))
        n_in, n_out = min(n_in, max(1, (fb - fa) // 2)), min(n_out, max(1, (fb - fa) // 2))
        steps = [(fa + k, fa + k, (k + 1) / n_in) for k in range(n_in)]  # the bars grow
        if fb - n_out > fa + n_in:
            steps.append((fa + n_in, fb - n_out - 1, 1.0))
        steps += [(fb - n_out + k, fb - n_out + k, 1.0 - k / n_out) for k in range(n_out)]  # and shrink away
        for f0, f1, f in steps:
            h = max(2, int(round(oh * p["bar"] * f)) // 2 * 2)
            en = f"between(n,{f0},{f1})"
            post.append(f"drawbox=x=0:y=0:w=iw:h={h}:color=black:t=fill:enable='{en}'")
            post.append(f"drawbox=x=0:y=ih-{h}:w=iw:h={h}:color=black:t=fill:enable='{en}'")
    for e in by.get("cut-soften", []):  # luma-matched dissolve over a hard cut (space_flashes)
        p, fa, n = e["params"], int(round(e["at"] * fps)), int(e["params"]["frames"])
        for k in range(n):  # one output frame each (drawbox `n`), as the letterbox steps
            al = p["alpha"] * (1.0 - k / n)
            if al > 0.001:
                post.append(f"drawbox=x=0:y=0:w=iw:h=ih:color={p['colour']}@{al:.3f}:t=fill"
                            f":enable='eq(n,{fa + k})'")
    for e in by.get("impact-flash", []):
        p, a = e["params"], e["at"]
        if e.get("mode", "flash") == "flash":
            b = a + p["frames"] / fps - 0.001
            post.append(f"drawbox=x=0:y=0:w=iw:h=ih:color={p['colour']}@{p['alpha']:.3f}:t=fill:enable='{_between(a, b)}'")
        else:
            b = a + p["pulseMs"] / 1000.0
            post.append(f"drawbox=x=0:y=0:w=iw:h=ih:color={p['pulseColour']}@{p['pulseAlpha']:.3f}:t=fill"
                        f":enable='{_between(a, b)}'")
    if not chain and not bloom and not post and not smooth:
        return None
    lines.append(f"{cur}{','.join(post) if post else 'null'}[fxout]")
    return ";".join(lines)
