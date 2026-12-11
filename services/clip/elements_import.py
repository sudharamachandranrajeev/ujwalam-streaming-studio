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


def on_green(rgb):
    """The picture stands on a green screen: most of its border is screen green."""
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    return bool(green_mask(border[None, ...]).mean() > 0.6)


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
    with Image.open(src) as im0:
        has_alpha = im0.mode in ("RGBA", "LA") or "transparency" in im0.info
        arr = np.array(im0.convert("RGBA"))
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
def probe(ffprobe: str, src: str):
    r = subprocess.run([ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height,codec_name",
                        "-of", "json", src], capture_output=True, text=True, timeout=120, creationflags=CHILD_FLAGS)
    if r.returncode != 0:
        return None
    j = json.loads(r.stdout or "{}")
    v = next((s for s in j.get("streams", []) if s.get("codec_type") == "video"), None)
    try:
        dur = float(j.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        dur = None
    return {"duration": dur, "width": v and v.get("width"), "height": v and v.get("height"), "codec": v and v.get("codec_name"),
            "audio": any(s.get("codec_type") == "audio" for s in j.get("streams", []))}


def decoder_args(src, info):
    # VP9 alpha is only read by libvpx (the built-in decoder drops it)
    return ["-c:v", "libvpx-vp9"] if src.lower().endswith(".webm") and info and info.get("codec") == "vp9" else []


def first_frame(ffmpeg, src, info, tmp):
    png = os.path.join(tmp, "frame.png")
    at = "0.1" if (info.get("duration") or 0) > 0.2 else "0"
    r = subprocess.run([ffmpeg, "-v", "error", "-y", *decoder_args(src, info), "-ss", at, "-i", src, "-frames:v", "1", png],
                       capture_output=True, timeout=120, creationflags=CHILD_FLAGS)
    return png if r.returncode == 0 and os.path.isfile(png) else None


def process_video(ffmpeg, ffprobe, src, out_dir, stem, threads):
    info = probe(ffprobe, src)
    if not info or not info.get("width"):
        raise RuntimeError("the video could not be read")
    with tempfile.TemporaryDirectory() as tmp:
        fr = first_frame(ffmpeg, src, info, tmp)
        green = False
        if fr:
            with Image.open(fr) as im0:
                green = on_green(np.array(im0.convert("RGB")))
    vf = ("chromakey=0x00FF00:0.16:0.08,despill=type=green," if green else "") + "format=yuva420p"
    name = f"{stem}.webm"
    tmp_out = os.path.join(out_dir, name + ".part.webm")
    argv = [ffmpeg, "-v", "error", "-y", *decoder_args(src, info), "-i", src, "-vf", vf, "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
            "-b:v", "0", "-crf", "32", "-deadline", "good", "-cpu-used", "4", "-row-mt", "1", "-threads", str(threads),
            "-auto-alt-ref", "0", *(["-c:a", "libopus", "-b:a", "128k"] if info.get("audio") else ["-an"]), tmp_out]
    r = subprocess.run(argv, capture_output=True, timeout=3600, creationflags=CHILD_FLAGS)
    if r.returncode != 0 or not os.path.isfile(tmp_out):
        raise RuntimeError("ffmpeg could not make the WebM")
    os.replace(tmp_out, os.path.join(out_dir, name))
    return name, info, green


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
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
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
        try:
            st = os.stat(src)
            known = lib["sources"].get(rel)
            if known and known.get("size") == st.st_size and known.get("mtime") == int(st.st_mtime):
                skipped += 1
                emit(type="progress", stage="scan", done=i, total=len(files))
                continue
            h = file_hash(src)
        except OSError:
            failed += 1
            continue
        if any(s.get("hash") == h for s in lib["sources"].values()):  # the same file again (copied or renamed): done once
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "same-as-other"}
            skipped += 1
            emit(type="progress", stage="scan", done=i, total=len(files))
            continue
        kind = kind_of(src)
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
                name, info, green = process_video(ffmpeg, ffprobe, src, os.path.join(out, "items"), stem, threads)
                items.append({**base, "id": f"{stem}-1", "name": os.path.splitext(os.path.basename(src))[0], "file": "items/" + name,
                              "width": info["width"], "height": info["height"], "durationSec": info["duration"], "greenRemoved": green,
                              "suggested": suggest("video", info["duration"])})
            else:
                info = probe(ffprobe, src) or {}
                items.append({**base, "id": f"{stem}-1", "name": os.path.splitext(os.path.basename(src))[0], "file": None, "original": True,
                              "width": None, "height": None, "durationSec": info.get("duration"), "suggested": "music"})
            if not items:
                raise RuntimeError("no graphic was found in the picture")
            lib["items"] = [x for x in lib["items"] if x.get("sourceHash") != h] + items
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "done", "items": len(items)}
            added += len(items)
        except Exception as e:  # noqa: BLE001 - one bad file never stops the others; it is not tried again until it changes
            lib["sources"][rel] = {"hash": h, "size": st.st_size, "mtime": int(st.st_mtime), "state": "failed", "note": str(e)[:160]}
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
