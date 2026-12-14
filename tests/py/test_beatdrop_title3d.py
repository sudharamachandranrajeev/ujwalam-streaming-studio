# SPDX-License-Identifier: GPL-3.0-or-later
"""D476 track D: the "blender-3d" BeatDrop title backend (services/clip/beatdrop_title3d.py, blender/title3d.py).

Synthetic fixtures made here (placeholder text only, no real footage): hand-made RGBA "renders" (a white square on
transparent), a stand-in for the Blender run that writes such frames, a tiny colour clip made with ffmpeg lavfi.

Covers: the job file (pure data, sizes, entrance, colours), the cache key, the fallback to the ASS title when Blender
is missing, fails, runs over its time limit or a stream starts, the cache (a second run renders nothing), the
compositor maths (a known homography and the screen-space anchor, measured on the composited frames), the montage
render's overlay input (the title appears from overlayFrom, not before), and one small real Blender render (skipped
when Blender is not there: CI has none).
Needs numpy and OpenCV (the project venv); the render test needs ffmpeg with libopenh264."""

import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
CLIP = os.path.join(REPO, "services", "clip")
sys.path.insert(0, CLIP)

try:
    import cv2
    import numpy as np
except ImportError:
    np = None

NOWIN = 0x08000000 if os.name == "nt" else 0
HAVE_FFMPEG = bool(shutil.which("ffmpeg"))
W, H, FPS = 320, 180, 60


def _mods():
    import beatdrop  # noqa: PLC0415
    import beatdrop_title3d as t3d  # noqa: PLC0415
    import beatdrop_titles as bt  # noqa: PLC0415
    return beatdrop, bt, t3d


def square_rgba(w=W, h=H, half=10):
    """A white opaque square centred in the frame on transparent (the render's text sits at the frame centre)."""
    a = np.zeros((h, w, 4), np.uint8)
    cx, cy = w // 2, h // 2
    a[cy - half:cy + half, cx - half:cx + half] = 255
    return a


def fake_run(writes=True, rc=0, frames_from_job=True, calls=None):
    """A stand-in for clip_common.run_tool: reads the job file and writes its frames as white squares."""
    def run(argv, cwd=None, timeout=None, stop=None, poll_sec=None):
        if calls is not None:
            calls.append(argv)
        with open(argv[-1], encoding="utf-8") as fh:
            doc = json.load(fh)
        for job in doc["jobs"] if "jobs" in doc else [doc]:  # D534: one job or a shared run of many
            if writes:
                img = square_rgba(job["width"], job["height"])
                for i in range(1, int(job["frames"]) + 1):
                    cv2.imwrite(os.path.join(job["out"], f"f_{i:04d}.png"), img)
                with open(os.path.join(job["out"], "rendered.json"), "w", encoding="utf-8") as fh:
                    fh.write("{}")
        return subprocess.CompletedProcess(argv, rc, "", "boom" if rc else "")
    return run


def _one(job, tmp):
    """A job file holding one job (for a stand-in run that finishes only that job of a shared run)."""
    f = os.path.join(tmp, "one-job.json")
    with open(f, "w", encoding="utf-8") as fh:
        json.dump(job, fh)
    return f


def alpha_centroid(path):
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    a = img[:, :, 3].astype(np.float64)
    m = a > 128
    ys, xs = np.nonzero(m)
    return (xs.mean(), ys.mean(), int(m.sum())) if len(xs) else (None, None, 0)


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class JobAndCacheTests(unittest.TestCase):
    def setUp(self):
        bd, self.bt, self.t3d = _mods()
        self.cfg = bd.load_config()
        self.p = self.bt.params(self.cfg)["title-3d"]

    def test_config_default_is_blender_ice_with_relative_exe(self):
        tc = self.cfg["titles"]
        self.assertEqual(tc["backend"], "blender-3d")
        self.assertEqual(tc["presets"]["title-3d"], "title-3d-ice")
        self.assertFalse(os.path.isabs(tc["blender"]["exe"]), "never an absolute path in data")
        st = self.t3d.settings(self.cfg, env={})
        self.assertTrue(st["exe"].startswith(os.path.normpath(REPO)))
        self.assertLess(self.p["inMs"], 600)
        self.assertLess(self.p["outMs"], 400)

    def test_settings_refuse_absolute_or_escaping_paths(self):
        for bad in ("C:/x/blender.exe", "/usr/bin/blender", "../outside/blender.exe"):
            c = dict(self.cfg, titles=dict(self.cfg["titles"], blender={"exe": bad}))
            self.assertIsNone(self.t3d.settings(c, env={})["exe"], bad)

    def test_settings_take_the_studios_blender_first(self):
        """D499: UJWALAM_BLENDER (set by the studio from services/common/blender.mjs) wins over the data path; only an
        absolute path to a blender.exe that is there counts (removed since the job started: the data path)."""
        with tempfile.TemporaryDirectory() as d:
            got = os.path.join(d, "blender-5.3.0-windows-x64", "blender.exe")
            os.makedirs(os.path.dirname(got))
            with open(got, "wb") as f:
                f.write(b"not run")
            self.assertEqual(self.t3d.settings(self.cfg, env={"UJWALAM_BLENDER": got})["exe"], os.path.normpath(got))
        gone = os.path.join(REPO, "x", "models", "blender", "blender-5.3.0-windows-x64", "blender.exe")
        for bad in ("blender.exe", "rel/blender.exe", os.path.join(REPO, "x", "evil.exe"), gone):
            st = self.t3d.settings(self.cfg, env={"UJWALAM_BLENDER": bad})
            self.assertTrue(st["exe"].startswith(os.path.normpath(REPO)) and st["exe"].endswith("blender.exe"), bad)
            self.assertNotEqual(st["exe"], os.path.normpath(bad))

    def test_job_file_is_data_sized_to_the_cut(self):
        font = os.path.join(REPO, "data", "fonts", "Anton-Regular.ttf")
        j = self.t3d.job_for("Song Title", "title", font, self.p, {"width": 1080, "height": 1920}, 90)
        self.assertEqual(j["text"], "SONG TITLE", "allCaps (default): block capitals like the references")
        plain = self.t3d.job_for("Ab", "title", font, dict(self.p, allCaps=False), {"width": 8, "height": 8}, 1)
        self.assertEqual(plain["text"], "Ab")
        self.assertEqual((j["width"], j["height"], j["frames"], j["fps"]), (1080, 1920, 90, 60))
        self.assertEqual(j["entrance"]["inFrames"], round(self.p["inMs"] / 1000 * 60))
        self.assertEqual(j["fit"]["scale"], 1.0)
        jp = self.t3d.job_for("X PRESENTS", "presents", font, self.p, {"width": 1920, "height": 1080}, 30)
        self.assertEqual(jp["fit"]["scale"], self.p["presentsScale"])
        for c in j["material"]["base"] + j["world"]["sky"]:
            self.assertTrue(0.0 <= c <= 1.0)
        self.assertEqual(json.loads(json.dumps(j)), j, "plain JSON, no code")
        self.assertEqual(self.t3d._rgb("#FFFFFF"), [1.0, 1.0, 1.0])
        self.assertAlmostEqual(self.t3d._rgb("#808080")[0], 0.21586, places=4)  # sRGB -> linear

    def test_default_spacing_clears_the_extrude_sides(self):
        # The outer glyph is seen at the camera azimuth plus the perspective angle to the line's edge (the line fills
        # widthOfFrame x pop of the 36 mm-wide view at the entrance). From there an extrude side shows
        # extrude x tan(angle) wide; it must fit in the extra letter gap, (spacing - 1) x an advance of about 0.5 em
        # (Anton capitals), less a bevel on each glyph. 35 mm with spacing 1.05 failed this and touched on the
        # 2026-12-04 real check.
        p = self.p
        edge = math.atan(p["widthOfFrame"] * p["pop"] * 18.0 / p["lensMm"])
        az = math.radians(max(abs(p["azimuthStartDeg"]), abs(p["azimuthEndDeg"])))
        side = p["extrude"] * math.tan(az + edge)
        gap = (p["spacing"] - 1.0) * 0.5 - 2.0 * p["bevel"]
        self.assertLess(side, gap, f"extrude side {side:.3f} em would cover the next glyph (gap {gap:.3f} em)")
        self.assertGreater(p["wordSpacing"], p["spacing"])

    def test_cache_key(self):
        font = os.path.join(REPO, "data", "fonts", "Anton-Regular.ttf")
        fr = {"width": 1920, "height": 1080}
        j = self.t3d.job_for("ABC", "title", font, self.p, fr, 60)
        k = self.t3d.cache_key(j, "Blender 5.3.0")
        self.assertEqual(k, self.t3d.cache_key(dict(j, out="elsewhere", threads=2), "Blender 5.3.0"))
        others = [self.t3d.job_for("ABD", "title", font, self.p, fr, 60),
                  self.t3d.job_for("ABC", "title", font, self.p, fr, 61),
                  self.t3d.job_for("ABC", "title", font, self.p, {"width": 1080, "height": 1920}, 60),
                  self.t3d.job_for("ABC", "title", font, dict(self.p, baseColour="#E6EAF2"), fr, 60),
                  self.t3d.job_for("ABC", "presents", font, self.p, fr, 60)]
        keys = {self.t3d.cache_key(o, "Blender 5.3.0") for o in others}
        self.assertEqual(len(keys), len(others))
        self.assertNotIn(k, keys)
        self.assertNotEqual(k, self.t3d.cache_key(j, "Blender 5.4.0"))


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class FallbackAndCacheTests(unittest.TestCase):
    def setUp(self):
        bd, self.bt, self.t3d = _mods()
        self.cfg = bd.load_config()
        self.game = bd.load_game("codm")
        self.p = self.bt.params(self.cfg)["title-3d"]
        self.tmp = tempfile.mkdtemp(prefix="ujw-t3d-")
        self.st = dict(self.t3d.settings(self.cfg), exe=sys.executable)  # any existing file stands in for Blender
        self.job = self.t3d.job_for("ABC", "title", "font.ttf", self.p, {"width": W, "height": H}, 6)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _plan(self):
        sys.path.insert(0, HERE)
        from test_beatdrop_titles import RECORD, mini_plan  # noqa: PLC0415
        pl = mini_plan()
        self.bt.fill(pl, RECORD, "Test Brand", "TestPlayer", self.cfg, self.game)
        return pl

    def test_missing_failing_slow_or_on_air_falls_back(self):
        F = self.t3d.Fallback
        with self.assertRaisesRegex(F, "not found"):
            self.t3d.render_line(os.path.join(self.tmp, "nope.exe"), "v", self.job, self.tmp, self.st)
        with self.assertRaisesRegex(F, "failed"):
            self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=fake_run(rc=1))
        with self.assertRaisesRegex(F, "failed"):  # exit 0 but no frames
            self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=fake_run(writes=False))

        def slow(argv, **kw):
            raise subprocess.TimeoutExpired(argv, kw.get("timeout"))
        with self.assertRaisesRegex(F, "longer than"):
            self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=slow)
        with self.assertRaisesRegex(F, "on air"):
            self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=lambda argv, **kw:
                                 subprocess.CompletedProcess(argv, self.t3d.STOPPED_RC, "", "stopped"))
        calls = []
        with self.assertRaisesRegex(F, "off air"):
            self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, stop=lambda: True,
                                 run=fake_run(calls=calls))
        self.assertEqual(calls, [], "Blender never starts on air")
        root = os.path.join(self.tmp, self.t3d.CACHE_DIR)
        self.assertEqual(os.listdir(root) if os.path.isdir(root) else [], [], "no half render left")

    def test_cached_render_is_not_run_again(self):
        calls = []
        d1, c1 = self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=fake_run(calls=calls))
        d2, c2 = self.t3d.render_line(sys.executable, "v", self.job, self.tmp, self.st, run=fake_run(calls=calls))
        self.assertEqual((d1, c1, c2, len(calls)), (d2, False, True, 1))
        self.assertFalse(os.path.exists(os.path.join(d1, "job.json")), "the job (it holds the text) is removed")
        argv = calls[0]
        self.assertIn("--factory-startup", argv)
        self.assertEqual(argv[argv.index("-P") + 1], self.t3d.SCRIPT)

    def test_cache_trim_keeps_the_newest(self):
        root = os.path.join(self.tmp, self.t3d.CACHE_DIR)
        for i in range(5):
            os.makedirs(os.path.join(root, f"k{i}"))
            os.utime(os.path.join(root, f"k{i}"), (1000 + i, 1000 + i))
        gone = self.t3d.trim_cache(self.tmp, 2, protect={"k0"})
        self.assertEqual(sorted(os.listdir(root)), ["k0", "k3", "k4"])
        self.assertEqual(sorted(gone), ["k1", "k2"])

    def test_cache_key_counts_font_and_script_content(self):
        """D534 (one cache for every run): a changed font file or Blender script never reuses an old render."""
        font = os.path.join(self.tmp, "f.ttf")
        script = os.path.join(self.tmp, "s.py")
        for f, b in ((font, b"font one"), (script, b"script one")):
            with open(f, "wb") as fh:
                fh.write(b)
        j = self.t3d.job_for("ABC", "title", font, self.p, {"width": W, "height": H}, 6)
        k = self.t3d.cache_key(j, "v", script)
        with open(font, "wb") as fh:
            fh.write(b"font two")  # same size, other bytes
        os.utime(font, (2000, 2000))
        k2 = self.t3d.cache_key(j, "v", script)
        with open(script, "wb") as fh:
            fh.write(b"script two")
        os.utime(script, (2000, 2000))
        self.assertEqual(len({k, k2, self.t3d.cache_key(j, "v", script)}), 3)

    def test_lines_render_in_one_blender_run(self):
        """D534: three lines (one twice) not in the cache -> one Blender process; then all from the cache."""
        jobs = [self.t3d.job_for(t, "title", "font.ttf", self.p, {"width": W, "height": H}, 6)
                for t in ("ABC", "DEF", "ABC", "GHI")]
        calls = []
        got = self.t3d.render_lines(sys.executable, "v", jobs, self.tmp, self.st, run=fake_run(calls=calls))
        self.assertEqual(len(calls), 1)
        self.assertEqual([c for _, c in got], [False] * 4)
        self.assertEqual(got[0][0], got[2][0], "the same line is rendered once")
        self.assertEqual(len({d for d, _ in got}), 3)
        for d, _ in got:
            self.assertTrue(os.path.isfile(os.path.join(d, self.t3d.DONE)))
            self.assertFalse(os.path.exists(os.path.join(d, self.t3d.RENDERED)))
        root = os.path.join(self.tmp, self.t3d.CACHE_DIR)
        self.assertEqual(sorted(x for x in os.listdir(root) if not os.path.isdir(os.path.join(root, x))), [],
                         "the batch job file (it holds the text) is removed")
        again = self.t3d.render_lines(sys.executable, "v", jobs, self.tmp, self.st, run=fake_run(calls=calls))
        self.assertEqual((len(calls), [c for _, c in again]), (1, [True] * 4))

    def test_a_crash_in_the_shared_run_costs_only_the_unfinished_lines(self):
        jobs = [self.t3d.job_for(t, "title", "font.ttf", self.p, {"width": W, "height": H}, 6) for t in ("A", "B")]
        calls = []

        def crash_on_second(argv, **kw):
            calls.append(argv)
            with open(argv[-1], encoding="utf-8") as fh:
                doc = json.load(fh)
            if "jobs" not in doc:  # the retry on its own: works
                return fake_run()(argv, **kw)
            fake_run()(argv[:-1] + [_one(doc["jobs"][0], self.tmp)], **kw)
            return subprocess.CompletedProcess(argv, 1, "", "crash")
        got = self.t3d.render_lines(sys.executable, "v", jobs, self.tmp, self.st, run=crash_on_second)
        self.assertEqual(len(calls), 2, "the shared run, then the unfinished line on its own")
        self.assertEqual([c for _, c in got], [False, False])
        F = self.t3d.Fallback

        def slow(argv, **kw):
            raise subprocess.TimeoutExpired(argv, kw.get("timeout"))
        jobs2 = [self.t3d.job_for(t, "title", "font.ttf", self.p, {"width": W, "height": H}, 6) for t in ("C", "D")]
        got = self.t3d.render_lines(sys.executable, "v", jobs2, self.tmp, self.st, run=slow)
        self.assertTrue(all(isinstance(g, self.t3d.TimedOut) for g in got), "a time limit is not retried")
        got = self.t3d.render_lines(sys.executable, "v", jobs2, self.tmp, self.st, stop=lambda: True, run=slow)
        self.assertTrue(all(isinstance(g, F) and "off air" in str(g) for g in got))

    def test_shared_cache_holds_both_cuts_and_is_capped(self):
        """D534: with a data folder the renders go to <data>/clips/cache/beatdrop-title3d; the V lines (also=) render
        in the H run; the job folder's old cache goes; the cache is trimmed to cacheMaxMB."""
        pl = self._plan()
        shared = os.path.join(self.tmp, "data", "clips", "cache")
        cfg = dict(self.cfg, **{self.t3d.SHARED_KEY: shared})
        real = self.t3d.settings
        patch = mock.patch.object(self.t3d, "settings", lambda c, env=None: dict(real(c, env), exe=sys.executable))
        patch.start()
        self.addCleanup(patch.stop)
        wd = os.path.join(self.tmp, "wd")
        os.makedirs(os.path.join(wd, self.t3d.CACHE_DIR, "old"))
        vframe = {"width": H, "height": W}
        also = self.bt.title3d_jobs(pl, vframe, cfg, self.game)
        self.assertTrue(also)
        calls = []
        out = self.bt.prepare(wd, pl, {"width": W, "height": H}, cfg, self.game, run=fake_run(calls=calls),
                              version="Blender test", also=also)
        self.assertIn("overlay", out)
        self.assertEqual(len(calls), 1, "H and V lines in one Blender run")
        self.assertFalse(os.path.exists(os.path.join(wd, self.t3d.CACHE_DIR)), "the old job-folder cache is gone")
        root = os.path.join(shared, self.t3d.CACHE_DIR)
        n = len(os.listdir(root))
        self.assertEqual(n, len(also) * 2)
        self.assertTrue(any("in one Blender run" in x for x in pl["log"]), pl["log"])
        self.bt.cleanup(wd)
        vp = self._plan()
        self.bt.prepare(wd, vp, vframe, cfg, self.game, run=fake_run(calls=calls), version="Blender test")
        self.assertEqual(len(calls), 1, "the V cut found its lines in the cache")
        self.bt.cleanup(wd)
        gone = self.t3d.trim_cache(None, None, protect={sorted(os.listdir(root))[0]}, cache_root=root, max_bytes=1)
        self.assertEqual(len(gone), n - 1, "over the cap: all but the protected one go")

    def test_prepare_without_blender_draws_the_ass_title(self):
        pl = self._plan()
        cfg = dict(self.cfg, titles=dict(self.cfg["titles"], blender={"exe": "no-such-folder/blender.exe"}))
        out = self.bt.prepare(self.tmp, pl, {"width": W, "height": H}, cfg, self.game)
        self.assertNotIn("overlay", out)
        with open(os.path.join(self.tmp, out["ass"]), encoding="utf-8") as f:
            ass = f.read()
        self.assertIn("Test Brand presents", ass)
        self.assertTrue(any("Blender not found" in x and "ASS title instead" in x for x in pl["log"]), pl["log"])
        self.bt.cleanup(self.tmp)

    def test_prepare_with_blender_overlays_and_keeps_the_hero_in_ass(self):
        pl = self._plan()
        cfg = dict(self.cfg, titles=dict(self.cfg["titles"], blender={"exe": os.path.relpath(sys.executable, REPO)}))
        if os.path.isabs(cfg["titles"]["blender"]["exe"]) or cfg["titles"]["blender"]["exe"].startswith(".."):
            self.skipTest("the interpreter is outside the app folder: no relative stand-in exe")
        out = self.bt.prepare(self.tmp, pl, {"width": W, "height": H}, cfg, self.game, run=fake_run(),
                              version="Blender test")
        lines = pl["slots"]["title"]["content"]["lines"]
        self.assertEqual(out["overlayFrom"], lines[0]["from"])
        self.assertEqual(out["overlayFrames"], lines[-1]["to"] - lines[0]["from"])
        n = len(os.listdir(os.path.join(self.tmp, self.t3d.COMP_DIR)))
        self.assertEqual(n, out["overlayFrames"])
        with open(os.path.join(self.tmp, out["ass"]), encoding="utf-8") as f:
            ass = f.read()
        self.assertNotIn("presents", ass, "3D lines are not drawn twice")
        self.assertIn("TestPlayer", ass, "the hero name stays ASS")
        self.bt.cleanup(self.tmp)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, self.t3d.COMP_DIR)))
        self.assertTrue(os.listdir(os.path.join(self.tmp, self.t3d.CACHE_DIR)), "the render cache stays for retakes")


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class CompositorTests(unittest.TestCase):
    """A white square at the render centre must land on the anchor (screen) or on H(anchor) (pin)."""

    def setUp(self):
        bd, self.bt, self.t3d = _mods()
        self.p = dict(self.bt.params(bd.load_config())["title-3d"], glowAlpha=0.0, outlineAlpha=0.0, shadowAlpha=0.0)
        self.tmp = tempfile.mkdtemp(prefix="ujw-t3dc-")
        self.rd = os.path.join(self.tmp, "render")
        os.makedirs(self.rd)
        for i in range(1, 31):
            cv2.imwrite(os.path.join(self.rd, f"f_{i:04d}.png"), square_rgba())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_screen_and_pinned_placement(self):
        ay = 0.3 * H
        hs = []
        for j in range(15):  # moves right/down, grows, with a little perspective
            hs.append([1.0 + 0.01 * j, 0.0, 2.0 * j, 0.0, 1.0 + 0.01 * j, 1.0 * j, 0.0, 0.0002 * j, 1.0])
        ln = {"role": "title", "text": "ABC", "from": 10, "to": 40,
              "segments": [{"from": 10, "to": 25, "place": "pin", "hom": hs}, {"from": 25, "to": 40, "place": "screen"}]}
        ov = self.t3d.compose(self.tmp, [(ln, self.rd)], {"width": W, "height": H}, self.p, ay)
        self.assertEqual((ov["overlayFrom"], ov["overlayFrames"]), (10, 30))
        comp = os.path.join(self.tmp, self.t3d.COMP_DIR)
        for k in (10, 14, 24):
            hm = np.array(hs[k - 10]).reshape(3, 3)
            v = hm @ [W / 2, ay, 1.0]
            x, y, n = alpha_centroid(os.path.join(comp, self.t3d.COMP_PATTERN % (k - 10)))
            self.assertGreater(n, 100)
            self.assertAlmostEqual(x, v[0] / v[2], delta=1.0, msg=f"frame {k}")
            self.assertAlmostEqual(y, v[1] / v[2], delta=1.0, msg=f"frame {k}")
        x, y, _ = alpha_centroid(os.path.join(comp, self.t3d.COMP_PATTERN % 16))  # frame 26: screen, on the anchor
        self.assertAlmostEqual(x, W / 2, delta=1.0)
        self.assertAlmostEqual(y, ay, delta=1.0)
        last = cv2.imread(os.path.join(comp, self.t3d.COMP_PATTERN % 29), cv2.IMREAD_UNCHANGED)
        self.assertLess(int(last[:, :, 3].max()), 255, "fading out on the last frame")

    def test_glow_goes_under_and_outside_the_text(self):
        p = dict(self.p, glowAlpha=0.6, glowOfHeight=0.03)
        ln = {"role": "title", "text": "ABC", "from": 0, "to": 30}
        self.t3d.compose(self.tmp, [(ln, self.rd)], {"width": W, "height": H}, p, H / 2)
        img = cv2.imread(os.path.join(self.tmp, self.t3d.COMP_DIR, self.t3d.COMP_PATTERN % 5), cv2.IMREAD_UNCHANGED)
        self.assertEqual(int(img[H // 2, W // 2, 3]), 255)
        self.assertTrue(0 < int(img[H // 2, W // 2 + 14, 3]) < 255, "a soft halo just outside the square")
        self.assertGreater(int(img[H // 2, W // 2 + 14, 0]), int(img[H // 2, W // 2 + 14, 2]), "in the glow colour (cyan)")

    def test_dark_rim_and_drop_shadow_for_bright_backgrounds(self):
        # rim 0.02 x 180 = 4 px round the square (x 150..169), shadow offset 0.05 x 180 = 9 px down-right
        p = dict(self.p, outlineAlpha=1.0, outlineOfHeight=0.02, outlineColour="#000000",
                 shadowAlpha=0.6, shadowOffsetOfHeight=0.05, shadowBlurOfHeight=0.002, shadowColour="#000000")
        ln = {"role": "title", "text": "ABC", "from": 0, "to": 30}
        self.t3d.compose(self.tmp, [(ln, self.rd)], {"width": W, "height": H}, p, H / 2)
        img = cv2.imread(os.path.join(self.tmp, self.t3d.COMP_DIR, self.t3d.COMP_PATTERN % 5), cv2.IMREAD_UNCHANGED)
        cx, cy = W // 2, H // 2
        self.assertEqual(int(img[cy, cx, 3]), 255)
        self.assertGreater(int(img[cy, cx, :3].min()), 240, "the text itself stays bright")
        rim = img[cy, cx + 12]
        self.assertGreater(int(rim[3]), 200, "an opaque rim just outside the text")
        self.assertLess(int(rim[:3].max()), 40, "in the dark rim colour")
        sh, other = img[cy + 16, cx + 16], img[cy - 16, cx - 16]
        self.assertTrue(80 < int(sh[3]) < 200 and int(sh[:3].max()) < 40, "a soft dark shadow down-right")
        self.assertEqual(int(other[3]), 0, "no shadow up-left")
        self.assertEqual(self.t3d.job_for("A B", "title", os.path.join(REPO, "data", "fonts", "Anton-Regular.ttf"),
                                          dict(self.p, wordSpacing=1.7), {"width": 8, "height": 8}, 1)
                         ["geometry"]["wordSpacing"], 1.7)


@unittest.skipIf(np is None or not HAVE_FFMPEG, "numpy / OpenCV / ffmpeg not available")
class OverlayRenderTests(unittest.TestCase):
    """clip_montage.render_argv with title["overlay"]: the PNG sequence is laid over from overlayFrom."""

    def test_overlay_appears_from_its_frame(self):
        import clip_montage as mont  # noqa: PLC0415
        import clip_render as rnd  # noqa: PLC0415
        _, _, t3d = _mods()
        tmp = tempfile.mkdtemp(prefix="ujw-t3do-")
        try:
            src = os.path.join(tmp, "src.mkv")
            r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                                f"color=c=0x203040:s={W}x{H}:r=60:d=2", "-c:v", "ffv1", src],
                               capture_output=True, text=True, timeout=120, creationflags=NOWIN)
            self.assertEqual(r.returncode, 0, r.stderr)
            comp = os.path.join(tmp, t3d.COMP_DIR)
            os.makedirs(comp)
            for i in range(20):
                cv2.imwrite(os.path.join(comp, t3d.COMP_PATTERN % i), square_rgba())
            title = {"overlay": f"{t3d.COMP_DIR}/{t3d.COMP_PATTERN}", "overlayFrom": 30}
            argv = mont.render_argv("ffmpeg", src, [{"start": 0.0, "end": 2.0}], {"width": W, "height": H},
                                    rnd.ENCODERS["libopenh264"], rnd.AUDIO, 8, "out.mp4", audio_tracks=0, title=title)
            r = subprocess.run(argv, cwd=tmp, capture_output=True, text=True, timeout=300, creationflags=NOWIN)
            self.assertEqual(r.returncode, 0, r.stderr[-800:])
            cap = cv2.VideoCapture(os.path.join(tmp, "out.mp4"))
            lum = []
            while True:
                ok, f = cap.read()
                if not ok:
                    break
                lum.append(float(f[H // 2 - 5:H // 2 + 5, W // 2 - 5:W // 2 + 5].mean()))
            cap.release()
            self.assertGreaterEqual(len(lum), 110)
            self.assertLess(lum[29], 100, "not before overlayFrom")
            self.assertGreater(lum[30], 200, "from overlayFrom")
            self.assertGreater(lum[49], 200)
            self.assertLess(lum[50], 100, "gone after the sequence ends (eof_action=pass)")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


def _blender():
    try:
        bd, _, t3d = _mods()
        exe = t3d.settings(bd.load_config())["exe"]
    except Exception:  # noqa: BLE001
        return None
    return exe if exe and os.path.isfile(exe) else None


@unittest.skipIf(np is None or _blender() is None, "Blender not installed (CI has none)")
class RealBlenderTests(unittest.TestCase):
    """One small real render: low resolution, few frames, placeholder text."""

    def test_small_render_and_cache(self):
        bd, bt, t3d = _mods()
        cfg = bd.load_config()
        p = dict(bt.params(cfg)["title-3d"], samples=4)
        exe = _blender()
        ver = t3d.blender_version(exe)
        self.assertTrue(ver and ver.startswith("Blender "), ver)
        tmp = tempfile.mkdtemp(prefix="ujw-t3db-")
        try:
            job = t3d.job_for("AB", "title", os.path.join(REPO, "data", "fonts", "Anton-Regular.ttf"), p,
                              {"width": 160, "height": 90}, 6)
            st = t3d.settings(cfg)
            d, cached = t3d.render_line(exe, ver, job, tmp, st)
            self.assertFalse(cached)
            for i in range(1, 7):
                img = cv2.imread(os.path.join(d, f"f_{i:04d}.png"), cv2.IMREAD_UNCHANGED)
                self.assertEqual(img.shape, (90, 160, 4))
                x, y, n = alpha_centroid(os.path.join(d, f"f_{i:04d}.png"))
                self.assertGreater(n, 50, "text drawn")
                self.assertAlmostEqual(x, 80, delta=16, msg="centred")
                self.assertEqual(int(img[0, 0, 3]), 0, "transparent film")
            self.assertTrue(t3d.render_line(exe, ver, job, tmp, st)[1], "from the cache the second time")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
