# SPDX-License-Identifier: GPL-3.0-or-later
"""Imported elements (D517, L0): the user's elements drop folder (profile paths.elements) is scanned, subfolders
included, and each new file is processed once, offline:
  video on green     -> VP9 WebM with alpha (ffmpeg chromakey + despill)
  video not on green -> VP9 WebM (alpha kept when it has one)
  image sheet on green (several graphics) -> one alpha PNG per graphic (connected components)
  single image (green or not)             -> one alpha PNG, cropped to the graphic
  audio              -> registered as a music track (the file itself is used)
Originals are never changed. Outputs and <out>/library.json stay in the given local folder (the studio's data folder,
never the repo). A file is known by its content hash, so it is never processed twice. Each item gets kind, length,
size and a suggested category (transitions, alerts, overlays, music) that the user confirms in Settings > Looks.
Resource rules: below-normal priority and background I/O, ffmpeg at --threads (4), one file at a time.
Progress: one JSON line per step on stdout {"v":1,"type":"progress","done":n,"total":m}; the end: {"v":1,"type":"end",...}.

  python elements_import.py --folder <drop folder> --out <library folder> [--ffmpeg exe] [--ffprobe exe] [--threads 4]
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import warnings

import numpy as np
from PIL import Image

VIDEO_EXT = {".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi", ".gif"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
AUDIO_EXT = {".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"}
LIBRARY = "library.json"
LIB_VERSION = 1
# every ffmpeg child: no console window, below-normal priority (AGENTS.md, D191)
CHILD_FLAGS = (subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS) if os.name == "nt" else 0
MIN_PIECE_FRACTION = 0.002  # a graphic on a sheet is at least 0.2 % of the sheet (smaller = noise or a stray spot)
MIN_PIECE_PX = 400
PAD = 4


def emit(**ev):
    print(json.dumps({"v": 1, **ev}), flush=True)


def lower_priority():
    try:
        sys.path.insert(0, os.path.dirname(__file__))
        from clip_common import lower_own_priority  # noqa: PLC0415
        lower_own_priority(background_io=True)
    except Exception:  # noqa: BLE001 - priority is best effort; the work still runs
        pass


def file_hash(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def kind_of(path):
    ext = os.path.splitext(path)[1].lower()
    return "video" if ext in VIDEO_EXT else "image" if ext in IMAGE_EXT else "audio" if ext in AUDIO_EXT else None


# ---- untrusted input (security review 2026-12-11): files in the drop folder may be crafted. A text file named .mp4
# can be an HLS or concat playlist that makes ffmpeg read other local files or open network addresses. So: the real
# container is read from the file's first bytes before ffmpeg sees it; ffmpeg and ffprobe get that demuxer forced
# (-f) and the file protocol only (-protocol_whitelist file); probe must agree; symlinks, junctions and paths that
# resolve outside the drop folder are refused; size, duration and picture size are capped. Never "-safe 0".
PROTO = ["-protocol_whitelist", "file"]
# demuxer -> ffprobe format_name values that may come back for it
DEMUXERS = {"mov": {"mov,mp4,m4a,3gp,3g2,mj2"}, "matroska": {"matroska,webm"}, "avi": {"avi"}, "gif": {"gif"},
            "wav": {"wav"}, "mp3": {"mp3"}, "flac": {"flac"}, "ogg": {"ogg"}, "aac": {"aac"}}
VIDEO_DEMUXERS = {"mov", "matroska", "avi", "gif"}
AUDIO_DEMUXERS = {"wav", "mp3", "flac", "ogg", "aac", "mov", "matroska"}
IMAGE_FORMATS = ["PNG", "JPEG", "WEBP", "BMP"]
MAX_BYTES = {"video": 2 << 30, "image": 200 << 20, "audio": 500 << 20}
MAX_SECONDS = {"video": 600.0, "audio": 1800.0}
MAX_PIXELS = 40_000_000
MAX_SIDE = 8192
Image.MAX_IMAGE_PIXELS = MAX_PIXELS  # larger pictures raise instead of decoding (a decompression bomb)


class Refused(Exception):
    """A file that is not imported, with a plain reason for the user."""


def sniff(path):
    """The demuxer for a file from its first bytes, or None when it is not a known real media container."""
    with open(path, "rb") as f:
        head = f.read(16)
    if len(head) < 12:
        return None
    if head[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip"):
        return "mov"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "matroska"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return "avi"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "wav"
    if head[:4] in (b"GIF8",):
        return "gif"
    if head[:4] == b"fLaC":
        return "flac"
    if head[:4] == b"OggS":
        return "ogg"
    if head[:3] == b"ID3" or (head[0] == 0xFF and head[1] & 0xE0 == 0xE0 and head[1] & 0x06 != 0):
        return "mp3"
    if head[0] == 0xFF and head[1] & 0xF6 == 0xF0:
        return "aac"
    return None


def is_link(path):
    return os.path.islink(path) or bool(getattr(os.path, "isjunction", lambda _p: False)(path))


def inside(path, folder):
    real, root = os.path.realpath(path), os.path.realpath(folder)
    return os.path.commonpath([real, root]) == root and real != root


def check_file(path, folder, kind):
    """The demuxer for a media file that may be imported (None for images); raises Refused with a plain reason."""
    if is_link(path) or not inside(path, folder):
        raise Refused("it is a link to somewhere else, so it is not read")
    if os.path.getsize(path) > MAX_BYTES[kind]:
        raise Refused("the file is too big to import")
    if kind == "image":
        return None
    d = sniff(path)
    if d is None or d not in (VIDEO_DEMUXERS if kind == "video" else AUDIO_DEMUXERS):
        raise Refused(f"it is not a real {kind} file")
    return d


def suggest(kind, duration):
    """The suggested category: the user confirms it. Short clips are transitions, a few seconds alerts, longer overlays."""
    if kind == "audio":
        return "music"
    if kind == "video" and duration is not None:
        return "transitions" if duration <= 3.0 else "alerts" if duration <= 10.0 else "overlays"
    return "overlays"


# ---- green detection and keying (numpy) ----
def green_mask(rgb):
    """True where a pixel is screen green: green clearly above red and blue."""
    r, g, b = (rgb[..., i].astype(np.int16) for i in range(3))
    return (g > 90) & (g > r + 40) & (g > b + 40)


def on_green(rgb, share=0.6):
    """The picture stands on a green screen: more than `share` of its border is screen green. Videos pass 0.4: a burst
    whose rays reach the edge still shows the screen on about half of the border (pack 2, measured 0.50)."""
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    return bool(green_mask(border[None, ...]).mean() > share)


# Video key (elements pack 2, measured 2026-12-11 on 34 green-screen clips): the screens are not pure 0x00FF00 but
# about (15-60, 180-237, 25-52), so the key colour is the median screen green of the first frame's border. With it,
# similarity 0.17 / blend 0.03 left <= 2.3 % of the screen visible and <= 3 % holes in the graphic on every checked
# frame (pure green at 0.16 / 0.08 left 17-100 % of the screen as grey). Evidence: docs/evidence/2026-12-11-elements-pack-2.md
KEY_SIMILARITY = 0.17
KEY_BLEND = 0.03
KEY_VERSION = 2  # 1: pure green 0.16/0.08 (before 2026-12-11)


def key_colour(rgb):
    """The screen green as ffmpeg hex (0xRRGGBB): the median of the border pixels that are screen green."""
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    g = green_mask(border[None, ...])[0]
    if not g.any():
        return "0x00FF00"
    r, gg, b = (int(v) for v in np.median(border[g], axis=0))
    return f"0x{r:02X}{gg:02X}{b:02X}"


def key_filter(colour):
    return f"chromakey={colour}:{KEY_SIMILARITY}:{KEY_BLEND},despill=type=green,"


def key_green(rgb):
    """RGBA with the green screen removed: alpha from how far a pixel is from green, green spill pulled down."""
    f = rgb.astype(np.float32)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    spill = g - np.maximum(r, b)  # > 0: greener than it should be
    alpha = np.clip(1.0 - (spill - 30.0) / 60.0, 0.0, 1.0)  # spill <= 30: solid, >= 90: clear, soft between
    g2 = np.where(spill > 0, np.maximum(r, b), g)  # despill
    out = np.dstack([r, g2, b, alpha * 255.0])
    return np.clip(out, 0, 255).astype(np.uint8)


def pieces(rgba):
    """Bounding boxes (x0, y0, x1, y1) of the separate graphics on a keyed sheet, top-left first."""
    import cv2  # noqa: PLC0415 - only needed for images
    mask = (rgba[..., 3] > 24).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))  # glow and thin gaps stay one graphic
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    h, w = mask.shape
    floor = max(MIN_PIECE_PX, MIN_PIECE_FRACTION * w * h)
    boxes = []
    for i in range(1, n):
        x, y, bw, bh, area = (int(v) for v in stats[i])
        if area >= floor:
            boxes.append((max(0, x - PAD), max(0, y - PAD), min(w, x + bw + PAD), min(h, y + bh + PAD)))
    boxes.sort(key=lambda bx: (bx[1] // 40, bx[0]))
    return boxes


def process_image(src, out_dir, stem):
    """[(file name, w, h)] of the alpha PNGs made from one image."""
    with warnings.catch_warnings():
        # Pillow only warns between MAX_IMAGE_PIXELS and twice it: a warning is an error here (decompression bomb)
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            im0 = Image.open(src, formats=IMAGE_FORMATS)  # pictures only: no other reader is tried
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise Refused("the picture is too big to import") from None
        with im0:
            too_big(im0.size[0], im0.size[1], "picture")  # from the header, before any pixel is decoded
            arr, has_alpha = _rgba(im0)
    return _cut(arr, has_alpha, out_dir, stem)


def too_big(w, h, what):
    if not w or not h or w * h > MAX_PIXELS or w > MAX_SIDE or h > MAX_SIDE:
        raise Refused(f"the {what} is too big to import ({MAX_SIDE} pixels a side, 40 megapixels at most)")


def _rgba(im0):
    has_alpha = im0.mode in ("RGBA", "LA") or "transparency" in im0.info
    return np.array(im0.convert("RGBA")), has_alpha


def _cut(arr, has_alpha, out_dir, stem):
    """Keys a green sheet and cuts it into graphics (or crops a single one); writes the PNGs."""
    if not has_alpha and on_green(arr[..., :3]):
        arr = key_green(arr[..., :3])
        boxes = pieces(arr)
    else:
        a = arr[..., 3] > 0
        ys, xs = np.nonzero(a)
        boxes = [(int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)] if len(xs) else []
    if not boxes:
        return []
    made = []
    for i, (x0, y0, x1, y1) in enumerate(boxes, 1):
        name = f"{stem}-{i}.png" if len(boxes) > 1 else f"{stem}.png"
        Image.fromarray(arr[y0:y1, x0:x1]).save(os.path.join(out_dir, name), optimize=True)
        made.append((name, x1 - x0, y1 - y0))
    return made


# ---- ffmpeg ----
def probe(ffprobe: str, src: str, demuxer: str):
    """Stream facts of a file read with the given demuxer only (file protocol only). None when ffprobe cannot read it
    as that container."""
    r = subprocess.run([ffprobe, "-v", "error", *PROTO, "-f", demuxer, "-show_entries",
                        "format=duration,format_name:stream=codec_type,width,height,codec_name", "-of", "json", "-i", src],
                       capture_output=True, text=True, timeout=120, creationflags=CHILD_FLAGS)
    if r.returncode != 0:
        return None
    j = json.loads(r.stdout or "{}")
    if j.get("format", {}).get("format_name") not in DEMUXERS[demuxer]:
        return None
    vs = [s for s in j.get("streams", []) if s.get("codec_type") == "video"]
    if len(vs) > 1:  # ffmpeg could pick another picture than the one checked here: refused (security review 2026-12-11)
        raise Refused("the file holds more than one video, so it is not imported")
    for s in vs:
        too_big(s.get("width"), s.get("height"), "video")
    v = vs[0] if vs else None
    try:
        dur = float(j.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        dur = None
    return {"demuxer": demuxer, "duration": dur, "width": v and v.get("width"), "height": v and v.get("height"), "codec": v and v.get("codec_name"),
            "audio": any(s.get("codec_type") == "audio" for s in j.get("streams", []))}


def input_args(src, info):
    """ffmpeg input options: file protocol only, the checked demuxer forced, the decoder refuses frames past MAX_PIXELS
    (a size change mid-stream is not seen by ffprobe), and libvpx for VP9 (the built-in decoder drops the alpha)."""
    return [*PROTO, "-f", info["demuxer"], "-max_pixels", str(MAX_PIXELS),
            *(["-c:v", "libvpx-vp9"] if info.get("codec") == "vp9" else [])]


# every frame held to MAX_SIDE a side before keying, whatever size it turns up at mid-stream
SIDE_CAP = f"scale=w='min(iw,{MAX_SIDE})':h='min(ih,{MAX_SIDE})':force_original_aspect_ratio=decrease"


def first_frame(ffmpeg, src, info, tmp, at=None):
    png = os.path.join(tmp, "frame.png")
    if at is None:
        at = "0.1" if (info.get("duration") or 0) > 0.2 else "0"
    r = subprocess.run([ffmpeg, "-v", "error", "-y", "-ss", at, *input_args(src, info), "-i", src, "-map", "0:v:0", "-vf", SIDE_CAP, "-frames:v", "1", png],
                       capture_output=True, timeout=120, creationflags=CHILD_FLAGS)
    return png if r.returncode == 0 and os.path.isfile(png) else None


def process_video(ffmpeg, ffprobe, src, out_dir, stem, threads, demuxer):
    info = probe(ffprobe, src, demuxer)
    if not info or not info.get("width"):
        raise Refused("the video could not be read")
    too_big(info["width"], info["height"], "video")  # before any ffmpeg run decodes a frame
    if info["duration"] is None or info["duration"] > MAX_SECONDS["video"]:
        raise Refused("the video is too long to import (10 minutes at most)")
    with tempfile.TemporaryDirectory() as tmp:
        green = False
        colour = None
        # the first frame can be a full-frame flash or burst: a later frame on the screen green counts too (pack 2:
        # two clips showed no green border at 0.1 s; at 25 % and 50 % they stand on green)
        dur = info.get("duration") or 0
        for at in ([None, f"{dur * 0.25:.2f}", f"{dur * 0.5:.2f}"] if dur > 0.8 else [None]):
            fr = first_frame(ffmpeg, src, info, tmp, at)
            if not fr:
                continue
            with Image.open(fr) as im0:
                rgb = np.array(im0.convert("RGB"))
            if on_green(rgb, 0.4):
                green, colour = True, key_colour(rgb)
                break
    vf = SIDE_CAP + "," + (key_filter(colour) if green else "") + "format=yuva420p"
    name = f"{stem}.webm"
    tmp_out = os.path.join(out_dir, name + ".part.webm")
    argv = [ffmpeg, "-v", "error", "-y", *input_args(src, info), "-i", src, "-map", "0:v:0", *(["-map", "0:a:0?"] if info.get("audio") else []),
            "-t", str(MAX_SECONDS["video"]), "-vf", vf, "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
            "-b:v", "0", "-crf", "32", "-deadline", "good", "-cpu-used", "4", "-row-mt", "1", "-threads", str(threads),
            "-auto-alt-ref", "0", *(["-c:a", "libopus", "-b:a", "128k"] if info.get("audio") else ["-an"]), tmp_out]
    try:
        r = subprocess.run(argv, capture_output=True, timeout=3600, creationflags=CHILD_FLAGS)
        if r.returncode != 0 or not os.path.isfile(tmp_out):
            raise Refused("the WebM could not be made")
        os.replace(tmp_out, os.path.join(out_dir, name))
    finally:
        if os.path.exists(tmp_out):  # a failed or stopped encode leaves no half file
            os.remove(tmp_out)
    return name, info, green


FLASH_FPS = 20
FLASH_SWING = 0.1  # WCAG 2.3.1 general flash: a pair of opposing changes of 10 % relative luminance


def flash_count(lum, fps=FLASH_FPS, swing=FLASH_SWING):
    """Most flashes in any one second of a luminance series (0..1 a frame). A flash is a pair of opposing swings of at
    least `swing` (one up and one down), counted from the turning points of the series."""
    if not lum:
        return 0
    changes, d, lo, hi, ext = [], 0, lum[0], lum[0], lum[0]  # changes: frame of each swing; ext: the extreme since it
    for i, v in enumerate(lum[1:], 1):
        if d == 0:
            lo, hi = min(lo, v), max(hi, v)
            if v - lo >= swing:
                changes.append(i); d, ext = 1, v
            elif hi - v >= swing:
                changes.append(i); d, ext = -1, v
        elif d == 1:
            if v > ext:
                ext = v
            elif ext - v >= swing:
                changes.append(i); d, ext = -1, v
        else:
            if v < ext:
                ext = v
            elif v - ext >= swing:
                changes.append(i); d, ext = 1, v
    best, j = 0, 0  # sliding one-second window over the swing frames (linear, not a pair loop)
    for i, t in enumerate(changes):
        while changes[j] <= t - fps:
            j += 1
        best = max(best, (i - j + 1) // 2)
    return best


def flash_rate(ffmpeg, webm, chunk_frames=256):
    """Flashes per second (the worst second) of a made WebM drawn over mid grey, or None when it cannot be read.
    Whole-frame mean luminance: a flash in a small part of the picture counts less, as in the WCAG area rule.
    The frames are read in chunks and only one number a frame is kept, so a long video stays small in memory."""
    frame = 96 * 54 * 4
    lum = []
    deadline = time.monotonic() + 600
    try:
        p = subprocess.Popen([ffmpeg, "-v", "error", *PROTO, "-c:v", "libvpx-vp9", "-i", webm, "-vf", f"fps={FLASH_FPS},scale=96:54,format=rgba",
                              "-f", "rawvideo", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=CHILD_FLAGS)
    except OSError:
        return None
    try:
        while True:
            if time.monotonic() > deadline:
                p.kill()
                return None
            buf = p.stdout.read(frame * chunk_frames)
            if not buf:
                break
            n = len(buf) // frame
            if n == 0:
                continue
            px = np.frombuffer(buf[: n * frame], np.uint8).reshape(n, 54, 96, 4).astype(np.float32) / 255.0
            a = px[..., 3:4]
            comp = px[..., :3] * a + 0.5 * (1 - a)  # over mid grey
            lin = np.where(comp <= 0.04045, comp / 12.92, ((comp + 0.055) / 1.055) ** 2.4)
            lum.extend((0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2]).mean(axis=(1, 2)).tolist())
        code = p.wait(timeout=max(1, deadline - time.monotonic()))
    except (OSError, subprocess.TimeoutExpired):
        p.kill()
        return None
    finally:
        p.stdout.close()
    if code != 0 or not lum:
        return None
    return float(flash_count(lum))


# ---- library ----
def read_library(out):
    try:
        with open(os.path.join(out, LIBRARY), encoding="utf-8") as f:
            j = json.load(f)
        if isinstance(j, dict) and isinstance(j.get("items"), list) and isinstance(j.get("sources"), dict):
            return j
    except (OSError, ValueError):
        pass
    return {"version": LIB_VERSION, "sources": {}, "items": []}


def write_library(out, lib):
    p = os.path.join(out, LIBRARY)
    with open(p + ".tmp", "w", encoding="utf-8") as f:
        json.dump(lib, f, indent=1)
    os.replace(p + ".tmp", p)


def scan(folder):
    found = []
    for root, dirs, files in os.walk(folder):
        # links and junctions to other folders are not followed (os.walk follows junctions on Windows)
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and not is_link(os.path.join(root, d)))
        for n in sorted(files):
            p = os.path.join(root, n)
            if kind_of(p) and os.path.isfile(p):
                found.append(p)
    return found


def run(folder: str, out: str, ffmpeg: str, ffprobe: str, threads: int = 4):
    """Process every new file of folder into out. Returns {"added": n, "failed": n, "skipped": n}."""
    os.makedirs(os.path.join(out, "items"), exist_ok=True)
    lib = read_library(out)
    files = scan(folder)
    added = failed = skipped = 0
    emit(type="progress", stage="scan", done=0, total=len(files))
    for i, src in enumerate(files, 1):
        rel = os.path.relpath(src, folder).replace("\\", "/")
        kind = kind_of(src)
        try:
            st = os.stat(src, follow_symlinks=False)
            known = lib["sources"].get(rel)
            if known and known.get("size") == st.st_size and known.get("mtime") == int(st.st_mtime) \
                    and (kind != "video" or known.get("state") != "done" or known.get("key", 1) >= KEY_VERSION):  # videos keyed with the old values are keyed again
                skipped += 1
                emit(type="progress", stage="scan", done=i, total=len(files))
                continue
            demuxer = check_file(src, folder, kind)  # before anything reads the file (hash included)
            h = file_hash(src)
            check_file(src, folder, kind)  # again: the file could have been swapped for a link while it was hashed
        except Refused as e:
            lib["sources"][rel] = {"hash": None, "size": st.st_size, "mtime": int(st.st_mtime), "state": "failed", "note": str(e)}
            failed += 1
            write_library(out, lib)
            emit(type="progress", stage="scan", done=i, total=len(files))
            continue
        except OSError:
            failed += 1
            continue
        if any(k != rel and s.get("hash") == h for k, s in lib["sources"].items()):  # the same file again (copied or renamed): done once
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "same-as-other"}
            skipped += 1
            emit(type="progress", stage="scan", done=i, total=len(files))
            continue
        stem = "imp-" + h[:12]
        base = {"source": rel, "sourceHash": h, "kind": kind, "sizeBytes": st.st_size, "category": None, "addedAt": int(time.time())}
        try:
            items = []
            if kind == "image":
                for n, (name, w, hh) in enumerate(process_image(src, os.path.join(out, "items"), stem), 1):
                    items.append({**base, "id": f"{stem}-{n}", "name": f"{os.path.splitext(os.path.basename(src))[0]} {n}",
                                  "file": "items/" + name, "width": w, "height": hh, "durationSec": None, "suggested": suggest("image", None)})
                if len(items) == 1:
                    items[0]["name"] = os.path.splitext(os.path.basename(src))[0]
            elif kind == "video":
                name, info, green = process_video(ffmpeg, ffprobe, src, os.path.join(out, "items"), stem, threads, demuxer)
                items.append({**base, "id": f"{stem}-1", "name": os.path.splitext(os.path.basename(src))[0], "file": "items/" + name,
                              "width": info["width"], "height": info["height"], "durationSec": info["duration"], "greenRemoved": green,
                              "flashPerSec": flash_rate(ffmpeg, os.path.join(out, "items", name)),
                              "suggested": suggest("video", info["duration"])})
            else:
                info = probe(ffprobe, src, demuxer)
                if not info:
                    raise Refused("the sound file could not be read")
                if info["duration"] is not None and info["duration"] > MAX_SECONDS["audio"]:
                    raise Refused("the sound file is too long to import (30 minutes at most)")
                items.append({**base, "id": f"{stem}-1", "name": os.path.splitext(os.path.basename(src))[0], "file": None, "original": True,
                              "width": None, "height": None, "durationSec": info.get("duration"), "suggested": "music"})
            if not items:
                raise Refused("no graphic was found in the picture")
            lib["items"] = [x for x in lib["items"] if x.get("sourceHash") != h] + items
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "done", "items": len(items), "key": KEY_VERSION}
            added += len(items)
        except Exception as e:  # noqa: BLE001 - one bad file never stops the others; it is not tried again until it changes
            note = str(e)[:160] if isinstance(e, Refused) else "the file could not be read"
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "failed", "note": note}
            failed += 1
        write_library(out, lib)  # after each file: a stop keeps the finished ones
        emit(type="progress", stage="scan", done=i, total=len(files))
    write_library(out, lib)
    return {"added": added, "failed": failed, "skipped": skipped}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--folder", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--ffmpeg", default=None)
    ap.add_argument("--ffprobe", default=None)
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args(argv)
    lower_priority()
    if not os.path.isdir(a.folder):
        emit(type="end", code="no-folder")
        return 2
    ffmpeg = a.ffmpeg or shutil.which("ffmpeg")
    ffprobe = a.ffprobe or shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        emit(type="end", code="no-ffmpeg")
        return 2
    r = run(a.folder, a.out, ffmpeg, ffprobe, max(1, min(8, a.threads)))
    emit(type="end", code="done", **r)
    return 0


if __name__ == "__main__":
    sys.exit(main())
