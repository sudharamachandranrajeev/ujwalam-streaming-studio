# SPDX-License-Identifier: GPL-3.0-or-later
"""D511 BRB: is the game picture still? (picture-still detector; evidence docs/evidence/2026-12-11-d511-brb-idle.md).

The live clipper (live_worker.py) already grabs the game layer's own picture about once a second (frames.grab: the
shared capture source, never the composed canvas). This module turns each grab into a tiny grey thumbnail (block means
on a GRID grid from about 5 x 5 pixels per cell, CPU, numpy only, about 1 ms) and compares it with the previous one:
the mean absolute
difference of the cells, 0..255 (mad). No new GPU work, no new grab.

  thumb(img_bgr)          -> float32 [GRID_H, GRID_W] luma block means (BT.601 weights on the 0..255 BGR values)
  mad(a, b)               -> mean |a - b| over the cells
  StillMeter(cfg)         .feed(t_sec, thumb) -> {"mad", "moving", "stillSec"}: stillSec = seconds since the last
                          moving sample (0 while moving; None until two samples exist or after a gap)
  write_state(data_dir, state, now_ms)   <data>/live/picture-still.state.json for the studio UI server (auto-scenes.mjs)

Rule (values in data/live/picture-still.json, from the measurement, never in code): a sample is moving when its mad is
diffMax or more; stillness is broken only when at least movingMin of the samples within movingWindowSec are moving
(a lone blip such as a lobby banner tick does not count when movingMin > 1). A gap between samples longer than
maxGapSec (the worker paused or the host did not answer) starts over: stillness is never carried across a gap.

Measurement CLI (off air, one heavy job at a time under the clip heavy-job lock, below-normal priority, 4 ffmpeg
threads; reads the video only, writes only the --out file):
  picture_still.py series <video> --out <series.json> [--fps 1] [--start S] [--dur S]
    -> {"video", "fps", "grid", "n", "t": [...], "mad": [...]} (mad of each sample against the one before)
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:  # run isolated (python -I), like clipper.py
    sys.path.insert(0, _HERE)

import clip_common as cc  # noqa: E402

GRID_W, GRID_H = 64, 36
CONFIG_FILE = os.path.join(cc.REPO_ROOT, "data", "live", "picture-still.json")
STATE_FILE = os.path.join("live", "picture-still.state.json")  # never the committed data/live/picture-still.json
MEASURE_W, MEASURE_H = 320, 180  # the measurement's ffmpeg size: 5 x 5 pixels per cell, same cells as the live grab


CELL_SAMPLES = 5  # rows and columns read per cell: the measurement's 5 x 5 pixels per cell (MEASURE_W x MEASURE_H)


def thumb(img):
    """BGR uint8 [h, w, 3] -> float32 [GRID_H, GRID_W] cell means of the luma. The frame is cut to a whole number of
    cells (at most GRID-1 pixels lost on the right and bottom edges); a frame smaller than the grid is refused.
    A big frame is thinned first: each cell reads about CELL_SAMPLES x CELL_SAMPLES evenly spaced pixels (a strided
    view, no copy), so only those pixels are converted (about 1 ms for 1080p or 4K instead of 30-100 ms for every
    pixel). At the measurement size (5 x 5 pixels per cell) every pixel is read."""
    import numpy as np
    h, w = img.shape[:2]
    ch, cw = h // GRID_H, w // GRID_W
    if ch < 1 or cw < 1:
        raise ValueError("frame smaller than the grid")
    sy, sx = max(1, ch // CELL_SAMPLES), max(1, cw // CELL_SAMPLES)
    cells = img[: ch * GRID_H, : cw * GRID_W, :3].reshape(GRID_H, ch, GRID_W, cw, 3)[:, ::sy, :, ::sx, :]
    f = cells.astype(np.float32)
    y = f[..., 0] * 0.114 + f[..., 1] * 0.587 + f[..., 2] * 0.299
    return y.mean(axis=(1, 3))


def mad(a, b):
    import numpy as np
    return float(np.abs(a - b).mean())


ACCENT_GRID_W, ACCENT_GRID_H = 64, 36  # about 2300 evenly spaced pixels per grab
ACCENT_MIN_CHROMA = 48  # agent default 2026-12-13 (theme packs TP4): below this the picture counts as grey (no accent)


def accent(img):
    """BGR uint8 [h, w, 3] -> "#rrggbb", the game picture's main colour for the automatic stream theme (theme packs TP4,
    services/studio-ui/auto-theme.mjs): the mean of the most colourful tenth of a thinned sample (max - min channel),
    or None for a grey or tiny picture. A strided view, no copy of the frame; numbers only, the picture is never kept."""
    import numpy as np
    h, w = img.shape[:2]
    px = img[:: max(1, h // ACCENT_GRID_H), :: max(1, w // ACCENT_GRID_W), :3].reshape(-1, 3).astype(np.int16)
    if px.shape[0] < 16:
        return None
    chroma = px.max(axis=1) - px.min(axis=1)
    k = max(1, px.shape[0] // 10)
    top = np.argpartition(chroma, -k)[-k:]
    if float(chroma[top].mean()) < ACCENT_MIN_CHROMA:
        return None
    b, g, r = (int(round(float(v))) for v in px[top].mean(axis=0))
    return "#%02x%02x%02x" % (r, g, b)


def load_config(path=None):
    """data/live/picture-still.json -> dict with the checked numbers; raises ValueError on a bad file."""
    with open(path or CONFIG_FILE, encoding="utf-8") as f:
        j = json.load(f)
    out = {}
    for k, lo, hi in (("diffMax", 0.01, 255.0), ("movingWindowSec", 0.0, 600.0), ("maxGapSec", 1.0, 600.0)):
        v = j.get(k)
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not lo <= v <= hi:
            raise ValueError(f"picture-still: {k} must be {lo}..{hi}")
        out[k] = float(v)
    m = j.get("movingMin")
    if not isinstance(m, int) or isinstance(m, bool) or not 1 <= m <= 600:
        raise ValueError("picture-still: movingMin must be 1..600")
    out["movingMin"] = m
    out["status"] = str(j.get("status", ""))
    return out


class StillMeter:
    """One meter per game layer. feed() never raises on a normal thumbnail."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.prev = None      # (t, thumb)
        self.moving_at = []   # times of moving samples inside movingWindowSec
        self.still_since = None

    def reset(self):
        self.prev, self.moving_at, self.still_since = None, [], None

    def feed(self, t, th):
        c = self.cfg
        prev, self.prev = self.prev, (t, th)
        if prev is None or t - prev[0] > c["maxGapSec"] or t <= prev[0]:
            self.moving_at, self.still_since = [], None  # a first sample or a gap: start over
            return {"mad": None, "moving": None, "stillSec": None}
        d = mad(th, prev[1])
        moving = d >= c["diffMax"]
        if moving:
            self.moving_at.append(t)
        self.moving_at = [x for x in self.moving_at if t - x <= c["movingWindowSec"]]
        if len(self.moving_at) >= c["movingMin"]:
            self.still_since = None
        elif self.still_since is None:
            self.still_since = prev[0]  # still since the sample before this one
        still = None if self.still_since is None else round(t - self.still_since, 3)
        return {"mad": round(d, 3), "moving": moving, "stillSec": 0.0 if still is None else still}


def write_state(data_dir, state, now_ms, layer=None, accent_hex=None):
    """<data>/live/picture-still.state.json {v, atMs, stillMs, mad, moving, layer?, accent?}: numbers only (no picture; accent
    is the picture's main colour as "#rrggbb", theme packs TP4). The UI server
    reads it on its status tick and treats a file older than its own limit as "no measure". Atomic replace; a failed
    write returns False (the next sample tries again)."""
    if not data_dir:
        return False
    still = state.get("stillSec")
    row = {"v": 1, "atMs": int(now_ms), "stillMs": None if still is None else int(round(still * 1000)),
           "mad": state.get("mad"), "moving": state.get("moving")}
    if isinstance(layer, str) and layer:
        row["layer"] = layer[:64]
    if isinstance(accent_hex, str) and len(accent_hex) == 7 and accent_hex[0] == "#" and all(c in "0123456789abcdef" for c in accent_hex[1:]):
        row["accent"] = accent_hex
    path = os.path.join(data_dir, STATE_FILE)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(row) + "\n")
        os.replace(tmp, path)
        return True
    except OSError:
        return False


# ---------------------------------------------------------------- measurement (off air)

def frames_from_video(video, fps=1.0, start=None, dur=None, ffmpeg="ffmpeg"):
    """Yields (t_sec, bgr uint8 [MEASURE_H, MEASURE_W, 3]) at `fps` from the video (CPU decode, 4 threads, no window)."""
    import numpy as np
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-threads", str(cc.FFMPEG_THREADS)]
    if start:
        cmd += ["-ss", f"{float(start):.3f}"]
    cmd += ["-i", video]
    if dur:
        cmd += ["-t", f"{float(dur):.3f}"]
    cmd += ["-an", "-sn", "-filter_threads", "1",
            "-vf", f"fps={fps},scale={MEASURE_W}:{MEASURE_H}:flags=area,format=bgr24", "-f", "rawvideo", "pipe:1"]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags)
    size = MEASURE_W * MEASURE_H * 3
    i = 0
    try:
        while True:
            buf = p.stdout.read(size)
            if len(buf) < size:
                break
            yield (float(start or 0.0) + i / fps, np.frombuffer(buf, np.uint8).reshape(MEASURE_H, MEASURE_W, 3))
            i += 1
    finally:
        p.stdout.close()
        err = p.stderr.read().decode("utf-8", "replace")[-400:]
        if p.wait() != 0:
            raise cc.ClipError(f"ffmpeg failed: {err.strip()}")


def series(video, fps=1.0, start=None, dur=None, keep_every=0):
    """keep_every N > 0: also returns every Nth sample's frame (half size, BGR) for a contact sheet to label by eye."""
    ts, ds, prev, kept = [], [], None, []
    for i, (t, img) in enumerate(frames_from_video(video, fps, start, dur)):
        th = thumb(img)
        ts.append(round(t, 3))
        ds.append(None if prev is None else round(mad(th, prev), 3))
        prev = th
        if keep_every and i % keep_every == 0:
            kept.append((t, img[::2, ::2].copy()))
    res = {"video": os.path.basename(video), "fps": fps, "grid": [GRID_W, GRID_H], "n": len(ts), "t": ts, "mad": ds}
    return (res, kept) if keep_every else res


def main(argv=None):
    p = argparse.ArgumentParser(prog="picture_still")
    sub = p.add_subparsers(dest="op", required=True)
    s = sub.add_parser("series")
    s.add_argument("video")
    s.add_argument("--out", required=True)
    s.add_argument("--fps", type=float, default=1.0)
    s.add_argument("--start", type=float)
    s.add_argument("--dur", type=float)
    s.add_argument("--lock-dir", help="folder of the clip heavy-job lock (default: the clipper's)")
    s.add_argument("--keep-every", type=int, default=0,
                   help="also save every Nth frame (160x90) to <out>.frames.npz for labelling by eye")
    a = p.parse_args(argv)
    cc.lower_own_priority(background_io=True)
    t0 = time.monotonic()
    with cc.HeavyJobLock(a.lock_dir, job="brb-picture-measure"):
        r = series(a.video, a.fps, a.start, a.dur, a.keep_every)
    res, kept = r if a.keep_every else (r, [])
    res["seconds"] = round(time.monotonic() - t0, 1)
    if kept:
        import numpy as np
        np.savez_compressed(f"{a.out}.frames.npz", t=np.array([k[0] for k in kept]), img=np.stack([k[1] for k in kept]))
    cc.write_json_atomic(a.out, res)
    print(json.dumps({"n": res["n"], "seconds": res["seconds"]}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except cc.ClipError as e:
        cc.eprint(f"picture_still: {e}")
        sys.exit(1)
