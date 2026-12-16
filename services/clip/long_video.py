# SPDX-License-Identifier: GPL-3.0-or-later
"""Long highlights video (D406, user 2026-11-20): one horizontal (16:9) video per recorded session, cut from its H
recording. Data: data/clip/long-video.json. Flag: long-highlights-video (on by default, user-requested).

1. Moments: every kill group of the recording (clip_montage.groups over the detector hits, end screens dropped, never
   across a match start or end screen), as one window from its first piece to its last, plus the result screen of each
   won match (clip_montage._result_piece). Score: kills * perKill, + streakBonus * the medal score for a streak, and
   `win` for a won match.
2. Merge: each window is padded by padSec (inside the recording); windows that touch or overlap are merged into one
   segment, so no second of footage is used twice. A segment's score is the sum of its moments.
3. Length: the video is the segments joined, minus the cross-fade overlap of each join. Longer than maxSec: the
   lowest-scored segment is dropped first (ties: the shorter, then the later one) until it fits. Shorter than minSec
   (before or after): no video; the reason says how many minutes there were, in plain words.
4. Render: the segments in time order, from the H recording, scaled into the H frame; a cross fade between moments
   (reel_transition: the user's choice when its flag is on, else data defaultTransition; a fade, never a flash). The
   segments are rendered in batches of batchPieces with clip_montage.render_argv (one ffmpeg input per piece), then
   joined without re-encoding the picture (concat demuxer, -c:v copy); the sound is encoded once, at the join.
   2026-12-10: the joins between batches get the same transition as the joins inside one (they were a hard cut).
   Each batch is made frame-exact and saves the frames it shares with its neighbours (head, tail) losslessly; one
   short render per batch join cross-fades a tail into the next head, and the join list is part, join, part, ...

Status (DIR/long/long.json): {"status": made|skipped|off|failed, "reason", ...}.
"""

from __future__ import annotations

import os
import shutil

import clip_montage as mont
import clip_slowmo as slowmo
from clip_common import CLIP_DATA, flag_on, load_json, safe_path

CONFIG_FILE = os.path.join(CLIP_DATA, "long-video.json")
FLAG = "long-highlights-video"
SUBDIR = "long"
STATUS = "long.json"
CLIP_ID = "X1"
LAYOUT = "long-h"
FILE = "long-h.mp4"
TOOL = "clipper.long"


def load_config(path=None):
    return load_json(path or CONFIG_FILE)


def on(data_dir):
    return flag_on(data_dir, FLAG)


def transition(data_dir, cfg, rt):
    """The join between moments: with the reel-transitions flag on, the user's choice (a cut stays a cut); else the
    data default (a short cross fade). -> {"kind", "xfade", "ms"} or None for a cut."""
    if flag_on(data_dir, rt.FLAG):
        return rt.active(data_dir)
    d = cfg.get("defaultTransition") or None
    return dict(d) if d and d.get("xfade") else None


def mode_at(t, matches):
    """The game family (match "mode", e.g. mp or br) of the match that time t falls in, or None (D438)."""
    best = None
    for m in matches or []:
        try:
            if float(m["start"]) <= t and (best is None or float(m["start"]) >= float(best["start"])):
                best = m
        except (KeyError, TypeError, ValueError):
            continue
    v = (best or {}).get("mode")
    return v if isinstance(v, str) and v else None


def moments(hits, ranking, mcfg, duration, matches, cfg):
    """[{start, end, score, kills, kind}] in recording seconds (unpadded): kill groups and won-match result screens."""
    sc = cfg["score"]
    gs, deaths = mont.groups(mont.drop_end_screens(hits, matches), ranking, mcfg, mont._bounds(matches),
                             mont.hud_kills(matches))
    out = []
    for u in mont._units(gs, deaths, ranking, mcfg, float(duration), matches):
        ps = u["pieces"]
        score = float(sc["perKill"]) * u["kills"] + (float(sc["streakBonus"]) * float(u["score"]) if u["streak"] else 0.0)
        out.append({"start": float(ps[0]["start"]), "end": float(ps[-1]["end"]), "score": round(score, 3),
                    "kills": int(u["kills"]), "kind": "streak" if u["streak"] else "kills",
                    "medals": sorted(float(md["t"]) for md in u.get("medals") or []),  # LV1b callouts (D422)
                    # LV1c paths (D423): the moment's last kill (a merged segment keeps one per moment)
                    "lastKills": [max(float(k) for k in u["peaks"])] if u.get("peaks") else [],
                    # D438: the match family, so a callout never frames a HUD region of another family
                    "modes": [x for x in [mode_at(float(ps[0]["start"]), matches)] if x]})
    wins = {str(x).upper() for x in cfg.get("winResults") or []}
    for mt in matches or []:
        if str(mt.get("result") or "").upper() in wins:
            p = mont._result_piece(mt, mcfg, float(duration))
            if p:
                out.append({"start": float(p["start"]), "end": float(p["end"]), "score": float(sc["win"]), "kills": 0,
                            "kind": "win", "medals": [], "lastKills": [], "modes": [x for x in [mt.get("mode")] if isinstance(x, str) and x]})
    return sorted(out, key=lambda m: (m["start"], m["end"]))


def merge(moms, pad, duration):
    """Padded windows merged where they touch or overlap: [{start, end, score, kills, kinds, moments, medals,
    lastKills}] in time order (medals: the medal times inside; lastKills: each merged moment's last kill; recording seconds). Segments never
    overlap, so no footage is used twice."""
    segs = []
    for m in sorted(moms, key=lambda x: x["start"]):
        s, e = max(0.0, m["start"] - pad), min(float(duration), m["end"] + pad)
        if e <= s:
            continue
        if segs and s <= segs[-1]["end"]:
            g = segs[-1]
            g["end"] = max(g["end"], e)
            g["score"] = round(g["score"] + m["score"], 3)
            g["kills"] += m["kills"]
            g["kinds"] = sorted(set(g["kinds"]) | {m["kind"]})
            g["moments"] += 1
            g["medals"] = sorted(set(g["medals"]) | set(m.get("medals") or []))
            g["lastKills"] = sorted(set(g["lastKills"]) | set(m.get("lastKills") or []))
            g["modes"] = sorted(set(g["modes"]) | set(m.get("modes") or []))
        else:
            segs.append({"start": s, "end": e, "score": m["score"], "kills": m["kills"], "kinds": [m["kind"]],
                         "moments": 1, "medals": sorted(set(m.get("medals") or [])),
                         "lastKills": sorted(set(m.get("lastKills") or [])), "modes": sorted(set(m.get("modes") or []))})
    return [dict(g, start=round(g["start"], 3), end=round(g["end"], 3)) for g in segs]


def _batch_seconds(chunk, tr):
    """One batch's own length: its pieces, minus the cross fade of each join inside it."""
    xd = mont.crossfade_sec(chunk, tr)
    return sum(g["end"] - g["start"] for g in chunk) - xd * (len(chunk) - 1)


FPS = 60


def join_frames(prev, nxt, tr):
    """2026-12-10: the cross fade between two render batches in whole frames (0 = a cut): the same transition as the
    joins inside a batch (tr's ms, at most half of each touching piece: crossfade_sec), and under half of each touching
    piece by one frame, so a one-piece batch with a join at both ends keeps frames of its own between them."""
    if not prev or not nxt or not tr or not tr.get("xfade"):
        return 0
    a, b = prev[-1], nxt[0]
    f = int(round(mont.crossfade_sec([a, b], tr) * FPS))
    cap = int(min(a["end"] - a["start"], b["end"] - b["start"]) * FPS / 2 + 1e-6) - 1
    return max(0, min(f, cap))


def batch_layout(segs, batch_pieces, tr):
    """The render batches on the video's timeline: [{"chunk", "seconds" (the batch's own length), "frames" (its exact
    frame count, or None), "head", "tail" (frames shared with the previous and the next batch by the join's cross
    fade), "start" (where the batch starts in the video, seconds)}]. 2026-12-10 (was a hard cut at every batch join):
    with a cross fade between batches, every batch is made exactly frames = round(seconds * 60) long and the next one
    starts frames - tail later, so the picture, the sound, the music bed and the captions share one frame-exact
    timeline. With no cross-faded batch join (a cut, or one batch) frames is None and the batches follow end to end,
    as before."""
    chunks = batches(segs, len(segs) if batch_pieces is None else batch_pieces) if segs else []
    joins = [join_frames(chunks[i], chunks[i + 1], tr) for i in range(len(chunks) - 1)]
    exact = any(joins)
    out, start = [], 0.0
    for i, c in enumerate(chunks):
        s = _batch_seconds(c, tr)
        frames = int(round(s * FPS)) if exact else None
        tail = joins[i] if i < len(joins) else 0
        out.append({"chunk": c, "seconds": s, "frames": frames, "head": joins[i - 1] if i else 0, "tail": tail,
                    "start": start})
        start = (round(start * FPS) + frames - tail) / FPS if exact else start + s
    return out


def video_seconds(segs, tr, batch_pieces=None):
    """Length of the joined video. Each join is cross-faded (it shortens the video), the joins inside a render batch
    and, since 2026-12-10, the joins between batches too (batch_layout: frame-exact batches, each batch join one
    cross fade of join_frames). batch_pieces None = one batch."""
    lay = batch_layout(segs, batch_pieces, tr)
    if not lay:
        return 0.0
    last = lay[-1]
    return last["start"] + (last["frames"] / FPS if last["frames"] is not None else last["seconds"])


def batch_starts(segs, batch_pieces, tr):
    """Where each render batch starts in the video (seconds): its caption lines move there (C1)."""
    return [x["start"] for x in batch_layout(segs, batch_pieces, tr)]


def fit(segs, max_sec, tr, batch_pieces=None, penalty=None):
    """Drops the lowest-scored segment first (ties: shorter, then later) until the video, as it is rendered (batches of
    batch_pieces), fits max_sec. -> (kept segments in time order, dropped segments).
    penalty (6h D2, D466; footage_ledger): seg -> (score weight, overlap weight, maxOverlap with footage short videos
    already use); then the lowest gain = ws * score/maxScore - wo * maxOverlap goes first. With no overlap the order is
    the score order, as without it."""
    keep = sorted(segs, key=lambda g: g["start"])
    dropped = []
    top = max((float(g["score"]) for g in keep), default=0.0) or 1.0

    def value(g):
        if penalty is None:
            return g["score"]
        ws, wo, mo = penalty(g)
        return ws * float(g["score"]) / top - wo * mo
    while keep and video_seconds(keep, tr, batch_pieces) > float(max_sec):
        worst = min(keep, key=lambda g: (value(g), g["end"] - g["start"], -g["start"]))
        keep.remove(worst)
        dropped.append(worst)
    return keep, dropped

# Codex D406: the plan stays this far under maxSec, so frame and join rounding never push a correct render over the cap;
# the probed file is checked against maxSec itself (over_cap) and never published over it.
CAP_MARGIN_SEC = 2.0


def recording_identity(rec):
    """Codex D406: binds long.json to the recording file (the studio's fileIdentity without dev, which Python and Node
    report differently on Windows (measured 2026-11-21): size, ino, mtimeNs as strings, plus the resolved path); the recording cleanup takes it as proof only when all of it matches the file now."""
    try:
        st = os.stat(rec) if rec else None
    except OSError:
        st = None
    if st is None:
        return {"recordingPath": None, "recordingId": None}
    return {"recordingPath": os.path.abspath(rec),
            "recordingId": {"size": str(st.st_size), "ino": str(st.st_ino), "mtimeNs": str(st.st_mtime_ns)}}


def over_cap(actual, cfg):
    return float(actual) > float(cfg["maxSec"])


def _minutes(sec):
    m = sec / 60.0
    return f"{m:.0f} minute{'' if round(m) == 1 else 's'}" if m >= 1 else f"{sec:.0f} seconds"


def plan(hits, ranking, mcfg, duration, matches, cfg, tr, penalty=None, limit=None):
    """-> {"status": "planned", "segments", "seconds", "dropped", "moments"} or {"status": "skipped", "reason"}.
    6h (D466): penalty -> fit(); limit(segments) -> (kept, dropped): the hard limit on footage from posted short videos,
    applied after the fit (then the minimum length is checked again)."""
    moms = moments(hits, ranking, mcfg, duration, matches, cfg)
    if not moms:
        return {"status": "skipped", "reason": "no kills or wins were found in the recording", "moments": 0}
    segs = merge(moms, float(cfg["padSec"]), duration)
    bp = cfg.get("batchPieces")
    total = video_seconds(segs, tr, bp)
    lo, hi = float(cfg["minSec"]), float(cfg["maxSec"])
    if total < lo:
        return {"status": "skipped", "moments": len(moms), "seconds": round(total, 3),
                "reason": f"the session had only about {_minutes(total)} of highlights; a long video needs at least "
                          f"{_minutes(lo)}"}
    keep, dropped = fit(segs, hi - CAP_MARGIN_SEC, tr, bp, penalty)
    reused = 0
    if limit is not None:
        keep, out = limit(keep)
        reused = len(out)
        dropped = dropped + out
        if video_seconds(keep, tr, bp) < lo:
            return {"status": "skipped", "moments": len(moms), "seconds": round(video_seconds(keep, tr, bp), 3),
                    "reason": f"most of the best moments are already in posted short videos; what is left fits only "
                              f"about {_minutes(video_seconds(keep, tr, bp))} (a long video needs at least {_minutes(lo)})"}
    secs = video_seconds(keep, tr, bp)
    if secs < lo:  # cannot happen with segments shorter than the band, but never ship below the minimum
        return {"status": "skipped", "moments": len(moms), "seconds": round(secs, 3),
                "reason": f"the best moments fit only about {_minutes(secs)}; a long video needs at least {_minutes(lo)}"}
    out = {"status": "planned", "segments": keep, "seconds": round(secs, 3), "dropped": len(dropped),
           "moments": len(moms)}
    if limit is not None:
        out["droppedAsPosted"] = reused
    return out


def plan_ramps(segs, spec, max_n):
    """D459 slow motion on the long video: one ramp (reel_style.ramp_for with spec, the clip_slowmo.ramp_spec result) on
    the first kill of a segment, on the best-scored segments first, at most max_n per video. A ramp keeps its piece's
    length (slow part, then catch-up), so the video's length and every batch timeline stay as planned.
    -> segments (copies) in the same order, a ramped one with "ramp" (piece-relative times)."""
    import reel_style as rstyle  # noqa: PLC0415
    out = [dict(g) for g in segs]
    if not spec or int(max_n) <= 0:
        return out
    n = 0
    for g in sorted(out, key=lambda x: (-float(x.get("score") or 0), x["start"])):
        ks = sorted(float(k) for k in g.get("lastKills") or [] if g["start"] <= float(k) < g["end"])
        r = rstyle.ramp_for(spec, g, ks[0]) if ks else None
        if r:
            g["ramp"] = r
            n += 1
            if n >= int(max_n):
                break
    return out


def batch_pieces_of(chunk, captions=False):
    """The render pieces of one batch; a segment's D459 ramp is left out when the batch burns captions (the words
    would fall out of step with the slowed picture and sound)."""
    return [dict({"start": g["start"], "end": g["end"], "kills": g["kills"]},
                 **({"ramp": g["ramp"]} if g.get("ramp") and not captions else {})) for g in chunk]


def batches(segs, n):
    n = max(1, int(n))
    return [segs[i:i + n] for i in range(0, len(segs), n)]


def _render_batches(segs, n, tr, music):
    """-> (chunk, seconds, music bed, batch_layout entry) per batch. The bed of a batch starts where the batch starts
    in the video, so across a cross-faded batch join both sides carry the same stretch of the song (one continuous
    song under the join)."""
    for lay in batch_layout(segs, n, tr):
        bed = dict(music, offsetSec=lay["start"], durationSec=lay["seconds"]) if music else None
        yield lay["chunk"], lay["seconds"], bed, lay


# The batch parts carry their sound as PCM in MOV (MP4 takes PCM only from FFmpeg 6.1; Codex); the join encodes it
# to AAC once. AAC parts joined by stream copy kept each part's 1024-sample encoder delay: a ~21 ms near-silent gap at
# every batch join and the sound drifting later by that much per join (measured 2026-11-23, ffmpeg n8.1.3;
# docs/evidence/2026-11-23-astra-review-fixes.md).
PART_AUDIO = ["-c:a", "pcm_s24le", "-ar", "48000", "-ac", "2"]
PART_CONTAINER = "mov"
# Codex: the concat demuxer starts each part at the previous part's container duration (its longest stream). A
# track that ends a few ms short of the picture leaves a timestamp gap there; hard compensation fills any gap over
# 1 ms with silence so every track stays on the picture's timeline across all joins.
JOIN_AUDIO_SYNC = ["-af", "aresample=async=1:min_hard_comp=0.001:first_pts=0"]


# 2026-12-10 batch joins: a batch's head and tail frames (the stretches the batch join cross-fades) are saved
# losslessly (FFV1 picture, PCM sound, Matroska) next to its part, so the join's short render encodes them only once.
JOIN_LOSSLESS = ["-c:v", "ffv1", *PART_AUDIO, "-f", "matroska"]
HEAD_SUFFIX = ".head.mkv"
TAIL_SUFFIX = ".tail.mkv"


def _split_of(lay, name):
    """The render_argv split of one batch (None when it is not made frame-exact: no cross-faded batch join)."""
    if lay["frames"] is None:
        return None
    return {"frames": lay["frames"], "head": lay["head"], "tail": lay["tail"], "lossless": JOIN_LOSSLESS,
            "headOut": name + HEAD_SUFFIX + ".part", "tailOut": name + TAIL_SUFFIX + ".part"}


def _extras_of(lay, name):
    """The batch's saved head and tail files, besides its part (bound by the part's manifest, D442)."""
    return ([name + HEAD_SUFFIX] if lay["frames"] is not None and lay["head"] else []) \
        + ([name + TAIL_SUFFIX] if lay["frames"] is not None and lay["tail"] else [])


def concat_argv(ffmpeg, list_name, out_name, audio):
    """Joins the batch files: the picture copied (encoded once in its part), each PCM track encoded once with audio."""
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", list_name, "-map", "0",
            "-c:v", "copy", *JOIN_AUDIO_SYNC, *audio, "-movflags", "+faststart", "-f", "mp4", out_name]


def concat_encode_argv(ffmpeg, files, out_name, enc_args, audio, audio_tracks):
    """Review HIGH-1, the fallback join: the parts and joins whose pictures cannot be copied together (another
    encoder or stream header) each decoded on its own (concat filter, one input per file) and the picture encoded
    once more with enc_args; each PCM track encoded once with audio, as in concat_argv."""
    argv = [ffmpeg, "-v", "error", "-nostdin", "-y"]
    for f in files:
        argv += ["-i", f]
    ins = "".join(f"[{i}:v]" + "".join(f"[{i}:a:{k}]" for k in range(audio_tracks)) for i in range(len(files)))
    outs = "[vj]" + "".join(f"[aj{k}]" for k in range(audio_tracks))
    graph = f"{ins}concat=n={len(files)}:v=1:a={audio_tracks}{outs};[vj]format=yuv420p[vout]"
    maps = ["-map", "[vout]"] + [x for k in range(audio_tracks) for x in ("-map", f"[aj{k}]")]
    return argv + ["-filter_complex", graph, *maps, *enc_args, *(audio if audio_tracks else ["-an"]),
                   "-movflags", "+faststart", "-f", "mp4", out_name]


def video_facts(ffprobe, path, run=None):
    """Review HIGH-1: [codec, profile, pixel format, width, height] of the first picture stream, or None."""
    import json  # noqa: PLC0415
    from clip_common import run_tool as _run  # noqa: PLC0415
    r = (run or _run)([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
                       "stream=codec_name,profile,pix_fmt,width,height", "-of", "json", path], timeout=120)
    if r.returncode != 0:
        return None
    try:
        s = json.loads(r.stdout)["streams"][0]
    except (ValueError, KeyError, IndexError, TypeError):
        return None
    return [s.get(k) for k in ("codec_name", "profile", "pix_fmt", "width", "height")]


ATTEMPT_PREFIX = "attempt-"


def only_pixel_format(issues):
    """D531: the check failed only for the pixel format ("pixel format yuv444p (want yuv420p)", clip_validate)."""
    return bool(issues) and all(str(i).startswith("pixel format ") for i in issues)


def pixel_format_argv(ffmpeg, src, out_name, threads=1, enc_args=None):
    """D531: the picture encoded once more as 4:2:0 on the CPU, every sound track copied as it is. The encoder is the
    clip maker's own CPU encoder (clip_render libopenh264, the one every Ujwalam ffmpeg has; libx264 is not in it)."""
    if enc_args is None:
        import clip_render  # noqa: PLC0415 - only on this fallback path
        enc_args = clip_render.quality_args("libopenh264", "high")
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-i", src, "-map", "0", *enc_args, "-pix_fmt", "yuv420p",
            "-threads", str(max(1, int(threads))), "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", out_name]


def fix_pixel_format(ffmpeg, path, threads=1, run=None, timeout=3600):
    """D531 (2026-11-24: the long video was thrown away after a full render for "pixel format yuv444p"): converts the
    finished file to 4:2:0 in place. The work file has this process's id and a random part in its name (never shared
    with another run); it replaces the file only when ffmpeg ended well. -> (ok, None) or (False, plain reason)."""
    import secrets  # noqa: PLC0415
    from clip_common import run_tool as _run  # noqa: PLC0415
    tmp = f"{path}.yuv420p-{os.getpid()}-{secrets.token_hex(4)}.part"
    try:
        r = (run or _run)(pixel_format_argv(ffmpeg, path, tmp, threads), timeout=timeout)
        if r.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) <= 0:
            return False, (getattr(r, "stderr", "") or f"exit {r.returncode}").strip()[-160:] or f"exit {r.returncode}"
        os.replace(tmp, path)
        return True, None
    except Exception as e:  # noqa: BLE001 - the caller reports the check failure with this reason
        return False, f"{type(e).__name__}: {str(e)[-120:]}"
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def clear_attempts(wd):
    """Removes the work folders of earlier attempts (a kill at stream start, a crash) so no part file is left behind."""
    try:
        names = os.listdir(wd)
    except OSError:
        return
    for n in names:
        p = os.path.join(wd, n)
        if n.startswith(ATTEMPT_PREFIX) and os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)


def render(ffmpeg, src, segs, frame, encoder, wd, audio_tracks, fade_ms, tr, batch_pieces, render_job, run_tool, encoders,
           audio, overlay=None, overlay_failed=None, gain_db=None, music=None, grade=None, on_part=None, part_ok=None,
           realism=None, smooth_out=None, progress_stage=None, stream_facts=None):
    """Renders the segments into wd/long-h.mp4. render_job(mk_argv, encoder, wd, part, what) -> (CompletedProcess,
    encoder) (clipper._render_job: stall watch, CPU retry). The parts and their list live in a per-attempt folder that
    is removed in finally (and by the next start, after a kill). overlay (LV1a/LV1b, D421/D422): overlay(chunk, first
    number, folder) -> {"ass", "fontsdir", "fx"} (each may be None): the ASS burned over that batch, fx a render_argv
    graph fragment ([fxin] -> [fxout], the callout cards); a batch that fails with it is rendered once more without it
    (overlay_failed(batch index, stderr) is told), so an overlay never stops the video. gain_db (D440): the one loudness
    gain of the whole video (batch_parts + clip_loudness), the same in every batch. on_part(n) (D442): told after batch n
    (1-based) is saved with its manifest (never for a batch made without its overlay); the studio may pause there.
    realism (D459): a clip_realism.filter_graph fragment, once per batch on its joined picture (the same look and grain
    seed in every batch); the caller leaves grade out when it is set (one grade only). A segment's "ramp" (plan_ramps)
    is rendered unless the batch burns captions. smooth_out (D476): a list told one clip_slowmo smooth record per batch
    with slowed spans (the spans made smooth, or why one kept its repeated frames). progress_stage (D502): render_job
    is given progress={stage, total: the batch's seconds, note: "part i of n"} (seconds of the part made, from ffmpeg).
    stream_facts (review HIGH-1): path -> the picture stream's facts (video_facts) or None; the parts and joins are
    joined by copying the picture only when all of them match (and were made with one encoder), else it is encoded
    again. A join that fails keeps the saved parts for the next run.
    -> (ok, expected seconds, error or None)."""
    clear_attempts(wd)
    # D442 resume: the parts live in a fixed folder (not an attempt folder), each with the key of its inputs, so a run
    # paused or stopped between batches keeps the batches it saved; a part whose key, size or duration is wrong is
    # made again. The folder goes once the video is joined (or the render failed).
    adir = os.path.join(wd, PARTS_DIR)
    os.makedirs(adir, exist_ok=True)
    finished = False
    try:
        parts, lays, encs, first = [], [], [], 1  # encs: the encoder each part was made with (review HIGH-1)
        n_parts = sum(1 for _ in batches(segs, batch_pieces))
        render_plain = render_job
        for i, (chunk, seconds, bed, lay) in enumerate(_render_batches(segs, batch_pieces, tr, music)):
            name = f"part-{i:03d}.{PART_CONTAINER}"
            ov = (overlay(chunk, first, adir) if overlay else None) or {}
            pieces = batch_pieces_of(chunk, captions=bool(ov.get("ass")))
            first += len(chunk)
            split, extras = _split_of(lay, name), _extras_of(lay, name)
            edges = (not lay["head"], not lay["tail"])  # a cross-faded batch edge is not faded (as inside a batch)
            key = part_key(pieces, frame, audio_tracks, fade_ms, tr, gain_db, bed, [grade, realism], ov, src=src,
                           encoder=encoder, base=adir,
                           join=[lay["frames"], lay["head"], lay["tail"], JOIN_LOSSLESS] if split else None)
            # Codex round 3: a degraded overlay is checked first: its batch never reuses a manifest and is no safe point
            if ov.get("degraded") is not True and part_done(adir, name, key, part_ok, extras):
                parts.append(name)
                lays.append(lay)
                encs.append(part_encoder(adir, name))  # as saved (a safe-path retry may use another encoder now)
                if on_part:
                    on_part(i + 1)
                continue

            drop_part(adir, name)  # Codex review: the manifest and the old media go before this batch is made again

            # D476: the batch's slow moments made smooth first (motion interpolation, shutter blur); a failure keeps
            # today's repeated frames (recorded in smooth_out)
            spans, srec = slowmo.smooth_prepare(ffmpeg, src, pieces, frame, adir, tag=f"{i:03d}-")

            def mk(enc, pieces=pieces, name=name, ov=ov, bed=bed, spans=spans, split=split, edges=edges):
                return mont.render_argv(ffmpeg, src, pieces, frame, encoders[enc], PART_AUDIO, fade_ms, name + ".part",
                                        audio_tracks=audio_tracks, transition=tr, captions=ov.get("ass"),
                                        fontsdir=ov.get("fontsdir"), fx=ov.get("fx"), gain_db=gain_db, music=bed, grade=grade,
                                        container=PART_CONTAINER, realism=realism, smooth=spans or None,
                                        edge_fade=edges, split=split)
            if progress_stage:  # D502: seconds of this part made, every 2 s
                def render_job(*a, _rj=render_plain, _p={"stage": progress_stage, "total": seconds, "note": f"part {i + 1} of {n_parts}"}):
                    return _rj(*a, progress=_p)
            try:
                r, encoder = render_job(mk, encoder, adir, name + ".part", f"long video part {i + 1}")
                if r.returncode != 0 and spans:
                    srec = slowmo.smooth_failed(srec, r.stderr or "")
                    spans = None
                    r, encoder = render_job(lambda enc, mk=mk: mk(enc, spans=None), encoder, adir, name + ".part",
                                            f"long video part {i + 1} with frames repeated")
            finally:
                slowmo.smooth_cleanup(adir)
            if srec and smooth_out is not None:
                smooth_out.append(dict(srec, batch=i + 1))
            fallback = ov.get("degraded") is True  # Codex round 2: the overlay's preparation failed in part
            if r.returncode != 0 and (ov.get("ass") or ov.get("fx")):
                fallback = True  # Codex review: a batch made without its overlay is never kept for a resume
                if overlay_failed:
                    overlay_failed(i, r.stderr)
                r, encoder = render_job(lambda enc, mk=mk: mk(enc, ov={}, spans=None), encoder, adir, name + ".part",
                                        f"long video part {i + 1} without captions")
            if r.returncode != 0:
                finished = True
                return False, 0.0, f"part {i + 1} did not render: {r.stderr.strip()[-200:]}"
            missing = [x for x in extras if not os.path.isfile(os.path.join(adir, x + ".part"))]
            if missing:
                finished = True
                return False, 0.0, f"part {i + 1} did not save its join frames ({', '.join(missing)})"
            for x in [name] + extras:  # the media, then the head and tail frames its manifest binds with it
                os.replace(os.path.join(adir, x + ".part"), os.path.join(adir, x))
            parts.append(name)
            lays.append(lay)
            encs.append(encoder)  # the encoder render_job used in the end (its CPU retry included)
            if not fallback:  # D442: only a committed part is a safe point (a fallback part is made again on resume)
                commit_part(adir, name, key, extras, encoder=encoder)
                if on_part:
                    on_part(i + 1)
        # 2026-12-10: each cross-faded batch join is one short render, the tail of a part into the head of the next
        # with the transition of the joins inside a batch; made on every run (under a second of video), never resumed.
        # Review HIGH-1: the picture is copied only when every file of the join list has one encoder (the concat keeps
        # the first file's stream header): the joins use the parts' own encoder with no CPU retry; when that cannot
        # be (the parts differ, the safe path asks for the CPU, a join fails on it, or the probed streams differ),
        # the final join encodes the picture again instead of copying it.
        part_enc = encs[0] if len(set(encs)) == 1 and encs[0] and not safe_path() else None
        seq, seq_encs = [], []
        for i, (name, lay) in enumerate(zip(parts, lays)):
            seq.append(name)
            seq_encs.append(encs[i])
            if lay["frames"] is None or not lay["tail"]:
                continue
            jname = f"join-{i:03d}.{PART_CONTAINER}"

            def mkj(enc, name=name, nxt=parts[i + 1], jname=jname, t=lay["tail"]):
                return mont.join_argv(ffmpeg, name + TAIL_SUFFIX, nxt + HEAD_SUFFIX, t, tr["xfade"], encoders[enc],
                                      PART_AUDIO, audio_tracks, jname + ".part", container=PART_CONTAINER)
            r, jenc = None, part_enc
            if part_enc:
                r = run_tool(mkj(part_enc), cwd=adir, timeout=1800)
            if r is None or r.returncode != 0:  # another encoder: the final join then encodes the picture again
                r, jenc = render_plain(mkj, encoder, adir, jname + ".part", f"long video join {i + 1}")
            if r.returncode != 0:  # Review LOW-6: the saved parts stay for the next run (a join is cheap to make)
                return False, 0.0, f"join {i + 1} did not render: {(r.stderr or '').strip()[-200:]}"
            os.replace(os.path.join(adir, jname + ".part"), os.path.join(adir, jname))
            seq.append(jname)
            seq_encs.append(jenc)
        copy = len(set(seq_encs)) == 1 and seq_encs[0] is not None
        if copy and stream_facts:  # the files as they are: one codec, profile, pixel format and size
            facts = [stream_facts(os.path.join(adir, p)) for p in seq]
            copy = facts[0] is not None and all(f == facts[0] for f in facts)
        if copy:
            with open(os.path.join(adir, "parts.txt"), "w", encoding="utf-8") as f:
                f.write("".join(f"file '{p}'\n" for p in seq))
            r = run_tool(concat_argv(ffmpeg, "parts.txt", FILE + ".part", audio), cwd=adir, timeout=1800)
            # D531: a copy join the muxer refuses ("Non-monotonic DTS", a stream header it cannot join) is not the end:
            # the picture is encoded again below, as when the parts differ
            copy = r.returncode == 0
        if not copy:
            r, encoder = render_plain(lambda enc: concat_encode_argv(ffmpeg, seq, FILE + ".part", encoders[enc], audio,
                                                                     audio_tracks),
                                      encoder, adir, FILE + ".part", "long video join (picture encoded again)")
        finished = True
        if r.returncode != 0:
            return False, 0.0, f"the parts did not join: {r.stderr.strip()[-200:]}"
        os.replace(os.path.join(adir, FILE + ".part"), os.path.join(wd, FILE))
        return True, round(video_seconds(segs, tr, batch_pieces), 3), None
    finally:
        if finished:  # a kill or an error mid-way keeps the saved parts for the next run
            shutil.rmtree(adir, ignore_errors=True)


PARTS_DIR = "long-parts"  # D442: not an attempt folder (clear_attempts keeps it)


MANIFEST_SUFFIX = ".done.json"  # D442: written after the part's media; binds its key to that file's size and mtime
FINGERPRINT_BYTES = 1 << 20


def fingerprint(p, mtime=False):
    """D442: a stable identity of a file's content that does not depend on where it is: size + SHA-256 of its first
    and last MB (a file up to 2 MB: all of it). mtime (Codex round 2, the recording): its mtime in ns too, so an
    in-place edit is seen; the full file is not hashed (hours of video). Residual: an edit inside the middle that keeps
    the size, both end MBs and the mtime is not seen. None when it is not a readable file."""
    import hashlib  # noqa: PLC0415
    try:
        size = os.path.getsize(p)
        mt = os.stat(p).st_mtime_ns if mtime else None
        h = hashlib.sha256()
        with open(p, "rb") as f:
            h.update(f.read(FINGERPRINT_BYTES))
            if size > FINGERPRINT_BYTES:
                f.seek(max(FINGERPRINT_BYTES, size - FINGERPRINT_BYTES))
                h.update(f.read(FINGERPRINT_BYTES))
        return [size, h.hexdigest()] + ([mt] if mtime else [])
    except (OSError, TypeError, ValueError):
        return None


def _stable(v, base=None):
    """Values for a key with every file or folder path replaced by its content (a temp soundtrack path changes per
    run; the song does not). Codex round 2: a relative path is the batch folder's (base), where ffmpeg runs; a
    folder (the fonts) is keyed by each file's name and content."""
    if isinstance(v, dict):
        return {k: _stable(x, base) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_stable(x, base) for x in v]
    if isinstance(v, str) and 0 < len(v) < 1024:
        p = v if os.path.isabs(v) or not base else os.path.join(base, v)
        if os.path.isfile(p):
            return {"file": fingerprint(p)}
        if os.path.isdir(p):
            files = []
            for root, dirs, names in os.walk(p):
                dirs.sort()
                files += [[os.path.relpath(os.path.join(root, n), p).replace(os.sep, "/"), fingerprint(os.path.join(root, n))]
                          for n in sorted(names)]
            return {"dir": files}
    return v


def part_key(pieces, frame, audio_tracks, fade_ms, tr, gain_db, bed, grade, ov, src=None, encoder=None, base=None,
             join=None):
    """D442: the inputs of one batch, hashed: the recording (content fingerprint), the pieces, the effective render
    configuration (frame, tracks, fade, transition, gain, grade, encoder asked for, part formats), the soundtrack by
    content, the overlay by its files' contents (new captions make it again). join (2026-12-10): the batch's exact
    frame count, head and tail frames and their format, when its batch joins are cross-faded (None: as before)."""
    import hashlib  # noqa: PLC0415
    import json  # noqa: PLC0415
    blob = json.dumps([fingerprint(src, mtime=True) if src else None, pieces, frame, audio_tracks, fade_ms, tr, gain_db,
                       _stable(bed), grade, _stable(ov.get("ass"), base), _stable(ov.get("fontsdir"), base),
                       _stable(ov.get("fx"), base), encoder, PART_AUDIO, PART_CONTAINER]
                      + ([join] if join is not None else []), sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def drop_part(adir, name):
    """Removes a batch's manifest first, then its media and its head and tail frames (a crash in between leaves media
    no manifest vouches for)."""
    for n in (name + MANIFEST_SUFFIX, name, name + HEAD_SUFFIX, name + TAIL_SUFFIX):
        try:
            os.remove(os.path.join(adir, n))
        except FileNotFoundError:
            pass


def _stat_of(p):
    s = os.stat(p)
    return {"size": s.st_size, "mtimeNs": s.st_mtime_ns}


def commit_part(adir, name, key, extras=(), encoder=None):
    """Writes the manifest of a saved batch atomically, after its media: { key, size, mtimeNs } and (2026-12-10) the
    size and mtime of each extra file saved with it (its head and tail frames): {"extras": {name: {size, mtimeNs}}},
    and (review HIGH-1) the encoder it was made with: {"encoder"}."""
    import json  # noqa: PLC0415
    m = os.path.join(adir, name + MANIFEST_SUFFIX)
    rec = dict(_stat_of(os.path.join(adir, name)), key=key)
    if extras:
        rec["extras"] = {x: _stat_of(os.path.join(adir, x)) for x in extras}
    if encoder:
        rec["encoder"] = encoder
    with open(m + ".tmp", "w", encoding="utf-8") as f:
        json.dump(rec, f)
    os.replace(m + ".tmp", m)


def part_encoder(adir, name):
    """Review HIGH-1: the encoder a saved batch was made with (its manifest), or None when it is not known."""
    import json  # noqa: PLC0415
    try:
        with open(os.path.join(adir, name + MANIFEST_SUFFIX), encoding="utf-8") as f:
            v = json.load(f).get("encoder")
    except (OSError, ValueError, AttributeError):
        return None
    return v if isinstance(v, str) and v else None


def part_done(adir, name, key, part_ok=None, extras=()):
    """D442: a saved batch can be used again: its manifest has this key and the same size and mtime as the media
    there now (not a file written later), the file is not empty and (part_ok) has a duration. extras (2026-12-10): the
    head and tail frames saved with it, each as its manifest recorded it and not empty."""
    import json  # noqa: PLC0415
    p = os.path.join(adir, name)
    try:
        with open(p + MANIFEST_SUFFIX, encoding="utf-8") as f:
            m = json.load(f)
        s = os.stat(p)
        xs = {x: _stat_of(os.path.join(adir, x)) for x in extras}
    except (OSError, ValueError):
        return False
    if not isinstance(m, dict) or m.get("key") != key or s.st_size <= 0 or m.get("size") != s.st_size \
            or m.get("mtimeNs") != s.st_mtime_ns:
        return False
    saved = m.get("extras") or {}
    if not isinstance(saved, dict) or any(saved.get(x) != v or v["size"] <= 0 for x, v in xs.items()):
        return False
    return part_ok(p) if part_ok else True

def batch_parts(ffmpeg, src, segs, frame, enc_args, audio, fade_ms, tr, batch_pieces, audio_tracks, music=None):
    """D440: [(argv builder(gain), seconds)] per batch, as render() cuts them (no overlay: the sound is the same), for
    the loudness pre-pass of the whole video."""
    out = []
    for chunk, seconds, bed, lay in _render_batches(segs, batch_pieces, tr, music):
        pieces = [{"start": g["start"], "end": g["end"], "kills": g["kills"]} for g in chunk]

        def b(gain, pieces=pieces, bed=bed, edges=(not lay["head"], not lay["tail"])):
            return mont.render_argv(ffmpeg, src, pieces, frame, enc_args, audio, fade_ms, "probe.mp4",
                                    audio_tracks=audio_tracks, transition=tr, gain_db=gain, music=bed, edge_fade=edges)
        out.append((b, seconds))
    return out


def duration_ok(actual, expected):
    """Each batch can round a piece by a frame and the copy join by a few audio frames: 2 s or 0.5 %, the larger."""
    return abs(float(actual) - float(expected)) <= max(2.0, 0.005 * float(expected))
