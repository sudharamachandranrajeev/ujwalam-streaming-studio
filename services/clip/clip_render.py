# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 vertical variants: ffmpeg filter graphs and the render call.

Layouts (data/clip/layouts.json, build plan 4.10):
  crop   full crop: a 9:16 window of the source at centerX, scaled to the output frame.
  stack  gameplay + facecam: the facecam rectangle on top (topHeight px), the game rectangle below, each cropped to
         cover its panel.
  fill   blurred fill: the whole source fitted in the frame over a blurred, cover-scaled copy (blurred at quarter
         size to keep the CPU cost low). gblur, not boxblur: boxblur is GPL-only and absent from LGPL ffmpeg builds.
  canvas the studio's V canvas recording itself (input "v"): the clip looks exactly like the vertical stream scene
         (design, overlays, blurred game layer); only fitted to the output frame (user decision 2026-11-07).
Captions are burned with the libass `subtitles` filter. ffmpeg runs with cwd = the clip folder and a bare file
name, so no Windows path ever needs filter escaping.

Encoders: libopenh264 (CPU) or h264_nvenc (GPU). 'auto' picks NVENC only when no ujwalam-host runs (a live stream
or soak owns the GPU; one GPU job at a time). Children run at below-normal priority with 4 threads.
"""

from __future__ import annotations

import os
import re

import speed_stages
from clip_common import ClipError, FFMPEG_THREADS, host_running, job_options, run_tool

_BASE_ENCODERS = {
    "libopenh264": ["-c:v", "libopenh264", "-b:v", "8000k", "-maxrate", "10000k", "-g", "120"],
    "h264_nvenc": ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "10000k",
                   "-maxrate", "14000k", "-bufsize", "20000k", "-g", "120", "-bf", "2"],
}

# D502 Part 2: Video quality in Settings > Clips (standard | high | best). High is the table above, unchanged.
# Standard and Best change only the encoder's own speed and size settings (NVENC preset and cq, or the bitrate);
# the picture format, frame rate and audio stay the same. Older fast/balanced values are migrated.
QUALITY_ENCODERS = {
    "libopenh264": {"standard": ("5000k", "7000k"), "best": ("12000k", "15000k")},
    "h264_nvenc": {"standard": ("p3", "25", "7000k", "10000k", "14000k"), "best": ("p7", "18", "14000k", "20000k", "28000k")},
}


def quality_args(name, quality):
    """The encoder arguments of `name` at a quality (standard | high | best). Unknown = high (the table above)."""
    base = list(_BASE_ENCODERS[name])
    q = QUALITY_ENCODERS.get(name, {}).get(speed_stages.migrate_quality(quality))
    if q is None:
        return base
    if name == "libopenh264":
        base[base.index("-b:v") + 1], base[base.index("-maxrate") + 1] = q
    else:
        for flag, val in zip(("-preset", "-cq", "-b:v", "-maxrate", "-bufsize"), q):
            base[base.index(flag) + 1] = val
    return base


class _QualityEncoders(dict):
    """ENCODERS[name] = the arguments at the running job's quality (its options file, clip_common.job_options), read at
    every lookup: a change applies to the next clip or stage that is rendered, never to one already running."""

    def __getitem__(self, name):
        return quality_args(name, job_options().get("quality"))


ENCODERS = _QualityEncoders(_BASE_ENCODERS)
AUDIO = ["-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2"]


def _even(x):
    return max(2, int(x) // 2 * 2)


def pick_encoder(choice):
    if choice == "auto":
        return "libopenh264" if host_running() else "h264_nvenc"
    if choice not in ENCODERS:
        raise ClipError(f"unknown encoder {choice} (use {', '.join(ENCODERS)} or auto)")
    return choice


def _rect(norm, iw, ih):
    x, y, w, h = (float(v) for v in norm)
    if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 and 0 < h <= 1 and x + w <= 1.0001 and y + h <= 1.0001):
        raise ClipError("layout rectangle out of range (normalised x, y, w, h)")
    px, py = _even(x * iw) if x > 0 else 0, _even(y * ih) if y > 0 else 0
    return min(_even(w * iw), iw - px), min(_even(h * ih), ih - py), px, py


def _cover(w, h):
    return f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=bicubic,crop={w}:{h}"


def fill_crop(box, ow, oh, center_y=0.5):
    """2026-12-10 fix D (user: crop and scale, no blur fill): the part of the picture box [x, y, w, h] (source px, the
    picture without its black bars) with the ow:oh shape, centred across, at center_y down (0 top, 0.5 middle, 1
    bottom) -> (cw, ch, x, y) for crop=. A box narrower than ow:oh loses rows (top and bottom), a wider one columns."""
    bx, by, bw, bh = (int(v) for v in box)
    if bw * oh >= bh * ow:
        cw, ch = min(_even(bh * ow / oh), _even(bw)), _even(bh)
    else:
        cw, ch = _even(bw), min(_even(bw * oh / ow), _even(bh))
    x = (bx + (bw - cw) // 2) // 2 * 2
    y = (by + int(round((bh - ch) * min(1.0, max(0.0, float(center_y)))))) // 2 * 2
    return cw, ch, x, y


def layout_graph(layout, iw, ih, ow, oh):
    """Returns the video filter graph from [0:v] to [vout] (without captions and final format)."""
    kind = layout["kind"]
    if kind == "fill-crop":  # fix D (2026-12-10): a picture with black bars cropped and scaled to fill the frame
        cw, ch, x, y = fill_crop(layout["box"], ow, oh, layout.get("centerY", 0.5))
        return f"[0:v]crop={cw}:{ch}:{x}:{y},scale={ow}:{oh}:flags=lanczos,setsar=1[vout]"
    if kind == "canvas":
        return (f"[0:v]scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos,"
                f"pad={ow}:{oh}:(ow-iw)/2:(oh-ih)/2,setsar=1[vout]")
    if kind == "crop":
        if iw * oh >= ih * ow:   # source wider than the output aspect: cut the sides
            cw, ch = _even(ih * ow / oh), _even(ih)
        else:                    # source narrower (already vertical): cut top and bottom
            cw, ch = _even(iw), _even(iw * oh / ow)
        cx = float(layout.get("centerX", 0.5)) * iw
        x = int(min(max(0, cx - cw / 2), iw - cw)) // 2 * 2
        y = (ih - ch) // 2 // 2 * 2
        return f"[0:v]crop={cw}:{ch}:{x}:{y},scale={ow}:{oh}:flags=lanczos,setsar=1[vout]"
    if kind == "fill":
        blur = max(1, int(layout.get("blur", 24)) // 4)
        qw, qh = _even(ow / 4), _even(oh / 4)
        return (f"[0:v]split=2[bg][fg];"
                f"[bg]{_cover(qw, qh)},gblur=sigma={blur}:steps=2,scale={ow}:{oh}:flags=bilinear[bgb];"
                f"[fg]scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos[fgs];"
                f"[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1[vout]")
    if kind == "stack":
        top = _even(layout.get("topHeight", 640))
        if not 0 < top < oh:
            raise ClipError("stack layout topHeight out of range")
        fw, fh, fx, fy = _rect(layout["facecam"], iw, ih)
        gw, gh, gx, gy = _rect(layout["game"], iw, ih)
        return (f"[0:v]split=2[a][b];"
                f"[a]crop={fw}:{fh}:{fx}:{fy},{_cover(ow, top)}[cam];"
                f"[b]crop={gw}:{gh}:{gx}:{gy},{_cover(ow, oh - top)}[game];"
                f"[cam][game]vstack=inputs=2,setsar=1[vout]")
    raise ClipError(f"unknown layout kind {kind}")


def layout_chain(layout, iw, ih, ow, oh, src, dst, tag):
    """BD7 (D418): layout_graph as one chain of a bigger graph: [0:v] -> src, [vout] -> dst, every inner label made
    unique with _tag (one chain per montage piece)."""
    def label(m):
        n = m.group(1)
        return src if n == "0:v" else dst if n == "vout" else f"[{n}_{tag}]"
    return re.sub(r"\[([A-Za-z0-9:_]+)\]", label, layout_graph(layout, iw, ih, ow, oh))


def render_argv(ffmpeg, src, start, dur, graph, encoder, out_name, has_audio, captions=None, lut=None, realism=None):
    """argv for one variant. captions: a bare ASS file name in the working folder, or None. Every audio track of the
    source is kept as its own track in source order (`-map 0:a`, track 1 = the studio mix); none is dropped.
    realism (RL4, D445): a clip_realism.filter_graph fragment ([rin] -> [rout]); it replaces lut (never both)."""
    tail = ",subtitles=" + captions if captions else ""
    if realism:  # RL4: the realism look on the framed picture, then the captions over it
        graph = (graph.replace("[vout]", "[vpre]", 1) + ";" + realism.replace("[rin]", "[vpre]").replace("[rout]", "[vrl]")
                 + f";[vrl]format=yuv420p{tail}[vout]")
    else:
        colour = f"lut3d=file={lut}," if lut else ""  # RS4: the reel style's colour (a bare file name in the working folder)
        graph = graph.replace("[vout]", "[vpre]", 1) + f";[vpre]{colour}format=yuv420p{tail}[vout]"
    argv = [ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", str(FFMPEG_THREADS), "-filter_threads", "2",
            "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", src]
    if not has_audio:
        argv += ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
    argv += ["-filter_complex", graph, "-map", "[vout]", "-map", "0:a" if has_audio else "1:a:0",
             "-fpsmax", "60", *ENCODERS[encoder], *AUDIO, "-movflags", "+faststart", "-shortest", "-f", "mp4",
             out_name]
    return argv


def render_variant(ffmpeg, src, info, cand, layout, frame, encoder, workdir, captions=None, timeout=1800, lut=None,
                   realism=None):
    """Renders one variant into workdir/<layout id>.mp4 (written as .part, renamed on success)."""
    ow, oh = int(frame["width"]), int(frame["height"])
    graph = layout_graph(layout, info["width"], info["height"], ow, oh)
    name = f"{layout['id']}.mp4"
    part = name + ".part"
    dur = float(cand["end"]) - float(cand["start"])
    argv = render_argv(ffmpeg, src, float(cand["start"]), dur, graph, encoder, part, info["has_audio"], captions, lut=lut,
                       realism=realism)
    r = run_tool(argv, cwd=workdir, timeout=timeout)
    if r.returncode != 0:
        try:
            os.remove(os.path.join(workdir, part))
        except OSError:
            pass
        raise ClipError(f"render {cand['id']}/{layout['id']} failed: {r.stderr.strip()[-300:]}")
    os.replace(os.path.join(workdir, part), os.path.join(workdir, name))
    return name
