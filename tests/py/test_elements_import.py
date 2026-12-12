# SPDX-License-Identifier: GPL-3.0-or-later
"""Imported elements (D517, L0): synthetic green-screen fixtures made here (no real assets). A sheet of three graphics
on green becomes three alpha PNGs, a single graphic one PNG, a green video an alpha WebM, a tone an audio item; each
file is processed once (hash), originals are never changed, the suggested category follows kind and length."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

try:  # numpy, Pillow and OpenCV: the project venv (services/clip/requirements-*.lock.txt); a plain Python skips
    import cv2  # noqa: F401
    import numpy as np
    from PIL import Image

    import elements_import as ei
    HAVE_LIBS = True
except ImportError:
    HAVE_LIBS = False

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
NO_WINDOW_FLAG = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
GREEN = (0, 255, 0)


def sheet(path, boxes, size=(400, 200)):
    a = np.zeros((size[1], size[0], 3), np.uint8)
    a[...] = GREEN
    for (x0, y0, x1, y1), col in boxes:
        a[y0:y1, x0:x1] = col
    Image.fromarray(a).save(path)


def digest(p):
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


@unittest.skipUnless(HAVE_LIBS, "numpy, Pillow or OpenCV missing (use the project venv)")
class Pure(unittest.TestCase):
    def test_suggest(self):
        self.assertEqual(ei.suggest("video", 1.5), "transitions")
        self.assertEqual(ei.suggest("video", 6), "alerts")
        self.assertEqual(ei.suggest("video", 30), "overlays")
        self.assertEqual(ei.suggest("image", None), "overlays")
        self.assertEqual(ei.suggest("audio", 100), "music")

    def test_key_and_pieces(self):
        a = np.zeros((100, 300, 3), np.uint8)
        a[...] = GREEN
        a[10:60, 10:80] = (200, 30, 30)
        a[20:90, 150:260] = (30, 30, 220)
        self.assertTrue(ei.on_green(a))
        rgba = ei.key_green(a)
        self.assertEqual(rgba[0, 0, 3], 0, "green becomes clear")
        self.assertEqual(rgba[30, 30, 3], 255, "the graphic stays solid")
        self.assertEqual(len(ei.pieces(rgba)), 2)

    def test_key_colour_is_the_measured_screen_green(self):
        a = np.zeros((60, 80, 3), np.uint8)
        a[...] = (25, 215, 35)  # a real screen green (pack 2 frames), not 0x00FF00
        a[20:40, 20:60] = (200, 30, 30)
        self.assertEqual(ei.key_colour(a), "0x19D723")
        self.assertIn("chromakey=0x19D723:0.17:0.03,despill=type=green", ei.key_filter(ei.key_colour(a)))
        self.assertEqual(ei.key_colour(np.full((10, 10, 3), 128, np.uint8)), "0x00FF00", "no screen green: the old default")

    def test_flash_count(self):
        self.assertEqual(ei.flash_count([0.2] * 40), 0)
        blink = ([0.1] * 2 + [0.6] * 2) * 10  # 5 on/off pairs a second at 20 fps
        self.assertEqual(ei.flash_count(blink), 5)
        self.assertEqual(ei.flash_count([0.1, 0.15, 0.18, 0.12] * 10), 0, "swings below 10 % are not flashes")
        self.assertEqual(ei.flash_count([0.1] * 10 + [0.6] * 10 + [0.1] * 10), 1, "one up and one down within a second: one flash")

    def test_flash_count_long_series_is_linear(self):
        # D521 review MED 5: an hour at 20 fps counts in well under a second (the old pair loop was quadratic)
        blink = ([0.1] * 2 + [0.6] * 2) * (20 * 3600 // 4)
        t = time.monotonic()
        self.assertEqual(ei.flash_count(blink), 5)
        self.assertLess(time.monotonic() - t, 2.0)
        self.assertEqual(ei.flash_count([0.1] * 40 + ([0.1] * 2 + [0.6] * 2) * 3 + [0.1] * 40), 3, "the worst second only")

    def test_not_green(self):
        a = np.full((50, 50, 3), 128, np.uint8)
        self.assertFalse(ei.on_green(a))


@unittest.skipUnless(HAVE_LIBS and FFMPEG and FFPROBE, "the project venv and ffmpeg/ffprobe on PATH")
class Import(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-elem-")
        self.drop = os.path.join(self.tmp, "drop")
        self.out = os.path.join(self.tmp, "lib")
        os.makedirs(os.path.join(self.drop, "sub"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ff(self, *args):
        assert FFMPEG
        r = subprocess.run([FFMPEG, "-v", "error", "-y", *args], capture_output=True, timeout=120, creationflags=NO_WINDOW_FLAG)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_import_all_kinds_once(self):
        sheet(os.path.join(self.drop, "badges.png"), [((10, 10, 110, 110), (220, 40, 40)), ((150, 20, 250, 120), (40, 40, 220)), ((290, 60, 380, 180), (240, 200, 40))])
        sheet(os.path.join(self.drop, "sub", "logo.png"), [((100, 50, 300, 150), (250, 250, 250))])
        self.ff("-f", "lavfi", "-i", "color=c=0x00FF00:s=160x90:d=1.5:r=15", "-vf", "drawbox=x=40:y=20:w=60:h=40:c=red:t=fill",
                "-c:v", "mpeg4", "-q:v", "3", "-pix_fmt", "yuv420p", os.path.join(self.drop, "swoosh.mp4"))
        self.ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", os.path.join(self.drop, "sub", "tone.wav"))
        before = {p: digest(os.path.join(self.drop, p)) for p in ("badges.png", "sub/logo.png", "swoosh.mp4", "sub/tone.wav")}
        assert FFMPEG and FFPROBE
        r = ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        self.assertEqual(r["failed"], 0, json.dumps(ei.read_library(self.out)["sources"]))
        lib = ei.read_library(self.out)
        by_src = {}
        for it in lib["items"]:
            by_src.setdefault(it["source"], []).append(it)
        self.assertEqual(len(by_src["badges.png"]), 3, "a sheet of three graphics: three PNGs")
        self.assertEqual(len(by_src["sub/logo.png"]), 1)
        logo = by_src["sub/logo.png"][0]
        with Image.open(os.path.join(self.out, logo["file"])) as im:
            self.assertEqual(im.mode, "RGBA")
            self.assertLess(abs(im.size[0] - 200), 12, "cropped to the graphic")
        vid = by_src["swoosh.mp4"][0]
        self.assertTrue(vid["file"].endswith(".webm"))
        self.assertTrue(vid["greenRemoved"])
        self.assertEqual(vid["flashPerSec"], 0.0, "a still box does not flash")
        self.assertEqual(ei.flash_rate(FFMPEG, os.path.join(self.out, vid["file"]), chunk_frames=1), 0.0, "read frame by frame: the same answer")
        self.assertEqual(vid["suggested"], "transitions")
        info = ei.probe(FFPROBE, os.path.join(self.out, vid["file"]), "matroska")
        self.assertEqual(info["codec"], "vp9")
        tone = by_src["sub/tone.wav"][0]
        self.assertEqual((tone["kind"], tone["suggested"], tone["file"]), ("audio", "music", None))
        self.assertTrue(all(it["category"] is None for it in lib["items"]), "the category waits for the user")
        for p, h in before.items():
            self.assertEqual(digest(os.path.join(self.drop, p)), h, f"{p} unchanged")
        # second run: nothing again; a copy of a known file is not processed twice
        shutil.copy(os.path.join(self.drop, "badges.png"), os.path.join(self.drop, "copy.png"))
        r2 = ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        self.assertEqual((r2["added"], r2["failed"]), (0, 0))
        self.assertEqual(len(ei.read_library(self.out)["items"]), len(lib["items"]))
        # a video keyed with the old values (key 1) is keyed again once, under the same id; the rest stays skipped
        old = ei.read_library(self.out)
        old["sources"]["swoosh.mp4"].pop("key")
        ei.write_library(self.out, old)
        r3 = ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        self.assertEqual((r3["added"], r3["failed"]), (1, 0))
        lib3 = ei.read_library(self.out)
        self.assertEqual(lib3["sources"]["swoosh.mp4"]["key"], ei.KEY_VERSION)
        self.assertEqual([x["id"] for x in lib3["items"] if x["source"] == "swoosh.mp4"], [vid["id"]])
        self.assertEqual(ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)["added"], 0)

    def test_hostile_files_refused_before_ffmpeg(self):
        """Security review 2026-12-11: a text playlist named .mp4 (HLS), a concat list and a link out of the folder are
        refused with a plain reason; ffmpeg and ffprobe are never started for them, so nothing beyond them is read."""
        secret = os.path.join(self.tmp, "outside.txt")
        with open(secret, "w", encoding="utf-8") as f:
            f.write("not for import")
        with open(os.path.join(self.drop, "clip.mp4"), "w", encoding="utf-8") as f:
            f.write("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:" + secret.replace("\\", "/") + "\n#EXT-X-ENDLIST\n")
        with open(os.path.join(self.drop, "sub", "list.mkv"), "w", encoding="utf-8") as f:
            f.write("ffconcat version 1.0\nfile '" + secret.replace("\\", "/") + "'\n")
        with open(os.path.join(self.drop, "song.mp3"), "w", encoding="utf-8") as f:
            f.write("http://127.0.0.1:9/stream.mp3\n")
        linked = False
        try:
            os.symlink(secret, os.path.join(self.drop, "linked.mp4"))
            linked = True
        except OSError:
            pass  # symlinks need developer mode on Windows; the other cases still run
        calls = []
        real = ei.subprocess.run
        ei.subprocess.run = lambda *a, **k: calls.append(a) or real(*a, **k)
        try:
            assert FFMPEG and FFPROBE
            r = ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        finally:
            ei.subprocess.run = real
        self.assertEqual(calls, [], "no ffmpeg or ffprobe for refused files")
        src = ei.read_library(self.out)["sources"]
        self.assertEqual(src["clip.mp4"]["note"], "it is not a real video file")
        self.assertEqual(src["sub/list.mkv"]["note"], "it is not a real video file")
        self.assertEqual(src["song.mp3"]["note"], "it is not a real audio file")
        if linked:
            self.assertEqual(src["linked.mp4"]["note"], "it is a link to somewhere else, so it is not read")
        self.assertEqual(r["added"], 0)
        self.assertEqual(ei.read_library(self.out)["items"], [])

    def test_sniff(self):
        p = os.path.join(self.tmp, "x.bin")
        for head, want in ((b"\x00\x00\x00\x18ftypisom" + b"\x00" * 8, "mov"), (b"\x1a\x45\xdf\xa3" + b"\x00" * 12, "matroska"),
                           (b"RIFF\x00\x00\x00\x00WAVEfmt ", "wav"), (b"#EXTM3U\n#EXT-X-", None), (b"ffconcat version", None)):
            with open(p, "wb") as f:
                f.write(head)
            self.assertEqual(ei.sniff(p), want, head)
    def test_oversized_pictures_refused_from_the_header(self):
        """Security review 2026-12-11: a picture past 8192 px a side or past 40 MP is refused from its header, before any
        pixel is decoded (Pillow's warning band between 40 and 80 MP counts as refused). Header-only PNGs, no big buffers."""
        import struct
        import zlib

        def png_header(path, w, h):
            ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
            chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)  # noqa: E731
            with open(path, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b""))

        png_header(os.path.join(self.drop, "wide.png"), 9000, 10)
        png_header(os.path.join(self.drop, "bomb.png"), 8000, 6250)  # 50 MP: inside Pillow's warning-only band
        assert FFMPEG and FFPROBE
        r = ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        src = ei.read_library(self.out)["sources"]
        self.assertEqual(r["added"], 0)
        self.assertIn("too big", src["wide.png"]["note"])
        self.assertIn("too big", src["bomb.png"]["note"])

    def test_oversized_video_refused_before_ffmpeg(self):
        """Security review 2026-12-11: a video past 8192 px a side is refused after ffprobe, before ffmpeg decodes it."""
        self.ff("-f", "lavfi", "-i", "color=c=red:s=8200x16:d=0.2:r=5", "-c:v", "ffv1", os.path.join(self.drop, "wide.mkv"))
        calls = []
        real = ei.subprocess.run
        ei.subprocess.run = lambda *a, **k: calls.append(os.path.basename(a[0][0]).lower()) or real(*a, **k)
        try:
            assert FFMPEG and FFPROBE
            ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        finally:
            ei.subprocess.run = real
        self.assertIn("too big", ei.read_library(self.out)["sources"]["wide.mkv"]["note"])
        self.assertEqual([c for c in calls if c.startswith("ffmpeg")], [], "only ffprobe ran")
    def test_two_videos_refused_and_one_stream_mapped(self):
        """Security review 2026-12-11: a file with two video streams is refused after ffprobe (ffmpeg could decode the other
        one); a normal video is encoded with only its first video and audio mapped, the decoder capped at 40 MP, every
        frame held to 8192 px a side and the length capped."""
        self.ff("-f", "lavfi", "-i", "color=c=red:s=64x36:d=0.4:r=5", "-f", "lavfi", "-i", "color=c=blue:s=64x36:d=0.4:r=5",
                "-map", "0:v", "-map", "1:v", "-c:v", "ffv1", os.path.join(self.drop, "two.mkv"))
        self.ff("-f", "lavfi", "-i", "color=c=red:s=64x36:d=0.4:r=5", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
                "-c:v", "ffv1", "-c:a", "pcm_s16le", "-shortest", os.path.join(self.drop, "one.mkv"))
        calls = []
        real = ei.subprocess.run
        ei.subprocess.run = lambda *a, **k: calls.append(list(a[0])) or real(*a, **k)
        try:
            assert FFMPEG and FFPROBE
            ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        finally:
            ei.subprocess.run = real
        src = ei.read_library(self.out)["sources"]
        self.assertEqual(src["two.mkv"]["note"], "the file holds more than one video, so it is not imported")
        self.assertEqual(src["one.mkv"]["state"], "done")
        enc = [c for c in calls if os.path.basename(c[0]).lower().startswith("ffmpeg") and c[-1].endswith(".part.webm")]
        self.assertEqual(len(enc), 1)
        a = enc[0]
        for want in (["-map", "0:v:0"], ["-map", "0:a:0?"], ["-max_pixels", "40000000"], ["-t", str(ei.MAX_SECONDS["video"])], ["-protocol_whitelist", "file"]):
            self.assertTrue(any(a[i:i + 2] == want for i in range(len(a) - 1)), want)
        self.assertTrue(a[a.index("-vf") + 1].startswith(ei.SIDE_CAP))
        self.assertEqual([f for f in os.listdir(os.path.join(self.out, "items")) if f.endswith(".part.webm")], [])

    def test_failed_encode_leaves_no_half_file(self):
        self.ff("-f", "lavfi", "-i", "color=c=red:s=64x36:d=0.4:r=5", "-c:v", "ffv1", os.path.join(self.drop, "v.mkv"))
        real = ei.subprocess.run

        def broken(argv, *a, **k):
            if str(argv[-1]).endswith(".part.webm"):
                with open(argv[-1], "wb") as f:
                    f.write(b"half")
                return subprocess.CompletedProcess(argv, 1, b"", b"")
            return real(argv, *a, **k)
        ei.subprocess.run = broken
        try:
            assert FFMPEG and FFPROBE
            ei.run(self.drop, self.out, FFMPEG, FFPROBE, threads=2)
        finally:
            ei.subprocess.run = real
        self.assertEqual(ei.read_library(self.out)["sources"]["v.mkv"]["note"], "the WebM could not be made")
        self.assertEqual(os.listdir(os.path.join(self.out, "items")), [])

if __name__ == "__main__":
    unittest.main()
