# SPDX-License-Identifier: GPL-3.0-or-later
"""Reel music settings (services/clip/reel_music.py, D363, D370, D476): the flag and the duck, the filter graph that
mixes a song under the studio mix, and a real render (ffmpeg cases skip without ffmpeg): a song is heard where the reel
is quiet, is ducked under loud game sound, and never changes the length or the other audio tracks. D476: the made-here
synth bed is gone (tests/py/test_no_synth_bed.py); the WAV here is a plain test tone. Synthetic audio only."""

import array
import math
import os
import shutil
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clip_montage as mont  # noqa: E402
import reel_music as rm  # noqa: E402

CFG = rm.load_config()
HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
FRAME = {"width": 180, "height": 320}


def piece(a, b, **kw):
    return dict({"start": float(a), "end": float(b), "kills": 1}, **kw)


def rms_db(samples):
    if not samples:
        return -120.0
    r = math.sqrt(sum(float(v) * v for v in samples) / len(samples)) / 32768.0
    return 20 * math.log10(r) if r > 0 else -120.0


class DataTests(unittest.TestCase):
    def test_flag_is_on_by_default(self):  # D411: the user asked for reel music; it also gates the clip look's music
        flags = {f["id"]: f for f in cc.load_json(cc.FLAGS_FILE)["flags"]}
        self.assertIs(flags[rm.FLAG]["default"], True)
        self.assertEqual(CFG["flag"], rm.FLAG)

    def test_bad_config_is_refused(self):
        for patch in ({"duck": None}, {"duck": {"threshold": 0.05}}):
            d = tempfile.mkdtemp(prefix="rp3-")
            p = os.path.join(d, "m.json")
            cc.write_json_atomic(p, dict(CFG, **patch))
            with self.assertRaises(cc.ClipError, msg=str(patch)):
                rm.load_config(p)
            shutil.rmtree(d, ignore_errors=True)

    def test_seed_is_stable_and_per_reel(self):
        self.assertEqual(rm.seed_for("M01", "a.mkv"), rm.seed_for("M01", "a.mkv"))
        self.assertNotEqual(rm.seed_for("M01", "a.mkv"), rm.seed_for("M02", "a.mkv"))


def write_tone(path, seconds, db=-20.0, sr=48000):
    """A plain stereo test tone (220 Hz) as long as the reel: stands in for a song from the music folder."""
    amp = 10 ** (db / 20.0)
    n = int(seconds * sr)
    pcm = array.array("h", (int(32767 * amp * math.sin(2 * math.pi * 220 * i / sr)) for i in range(n) for _ in (0, 1)))
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


class ArgvTests(unittest.TestCase):
    def graph(self, **kw):
        a = mont.render_argv("ffmpeg", "s.mp4", [piece(1, 4), piece(5, 9)], FRAME, [], [], 80, "o.mp4",
                             music={"file": "music.wav", "duck": CFG["duck"]}, **kw)
        return a, a[a.index("-filter_complex") + 1]

    def test_track_one_only_ducked(self):
        a, g = self.graph(audio_tracks=2)
        self.assertIn("music.wav", a)
        self.assertIn("[4:a]aresample=48000[mbed]", g)  # D455: 2 picture + 2 sound inputs first
        self.assertIn("[amus0]asplit=2[mgame][mkey]", g)
        self.assertIn("sidechaincompress=threshold=0.05:ratio=6", g)
        self.assertIn("amix=inputs=2:duration=first:normalize=0,aresample=192000,alimiter=", g)
        self.assertIn(",aresample=48000[aout0]", g)  # D411: one final true-peak limiter
        self.assertIn("[aout1]", g)
        self.assertNotIn("[amus1]", g)

    def test_with_the_start_frame_the_input_index_moves(self):
        _, g = self.graph(thumbnail="t.png")
        self.assertIn("[5:a]aresample=48000[mbed]", g)
        self.assertIn(",aresample=48000[ab0]", g)

    def test_picture_only_has_no_music(self):
        a, g = self.graph(audio_tracks=0)
        self.assertNotIn("music.wav", a)
        self.assertNotIn("mbed", g)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe not on PATH")
class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="rp3-")
        cls.src = os.path.join(cls.tmp, "src.mp4")
        # 0-10 s silent, 10-20 s a loud tone (game sound)
        r = cc.run_tool(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=gray:s=180x320:r=30:d=20",
                         "-f", "lavfi", "-i", "aevalsrc=if(gte(t\\,10)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=20",
                         "-c:v", "libopenh264", "-c:a", "aac", "-shortest", cls.src], timeout=300)
        assert r.returncode == 0, r.stderr

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name, ps, song):
        d = None
        if song:
            write_tone(os.path.join(self.tmp, rm.WAV), sum(p["end"] - p["start"] for p in ps))
            d = {"file": rm.WAV, "duck": CFG["duck"]}
        argv = mont.render_argv("ffmpeg", self.src, ps, FRAME, ["-c:v", "libopenh264"], ["-c:a", "pcm_s16le"], 80,
                                name, music=d)
        argv[argv.index("-f", len(argv) - 4) + 1] = "mov"
        res = cc.run_tool(argv, cwd=self.tmp, timeout=600)
        rm.cleanup(self.tmp)
        self.assertEqual(res.returncode, 0, res.stderr)

    def level(self, name, s, e):
        r = cc.run_tool(["ffmpeg", "-v", "error", "-nostdin", "-ss", f"{s:.3f}", "-t", f"{e - s:.3f}", "-i", name,
                         "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "48000", "pcm.raw", "-y"], cwd=self.tmp, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        a = array.array("h")
        with open(os.path.join(self.tmp, "pcm.raw"), "rb") as f:
            a.frombytes(f.read())
        return rms_db(a)

    def test_heard_on_quiet_ducked_on_loud_same_length(self):
        ps = [piece(0, 10)]
        self.render("plain.mov", ps, False)
        self.render("music.mov", ps, True)
        a, b = (cc.media_info("ffprobe", os.path.join(self.tmp, n)) for n in ("plain.mov", "music.mov"))
        self.assertAlmostEqual(a["duration"], b["duration"], delta=0.05, msg="music never changes the length")
        self.assertLess(self.level("plain.mov", 0.5, 2.5), -60, "the source is silent at the start")
        self.assertGreater(self.level("music.mov", 0.5, 2.5), -45, "the song is heard where the reel is quiet")
        # loud game sound: the ducked song adds almost nothing on top of it
        ps2 = [piece(10, 20)]
        self.render("plain2.mov", ps2, False)
        self.render("music2.mov", ps2, True)
        self.assertLess(abs(self.level("music2.mov", 0.5, 2.5) - self.level("plain2.mov", 0.5, 2.5)), 1.0,
                        "under loud game sound the song stays under it")


if __name__ == "__main__":
    unittest.main()
