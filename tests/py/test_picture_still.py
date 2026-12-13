# SPDX-License-Identifier: GPL-3.0-or-later
"""D511 BRB picture-still meter (services/clip/picture_still.py): thumbnail, the still/moving rule, gaps, the state file,
the shipped data file and the live worker's hook. No video, no GPU."""

import json
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

try:
    import numpy as np
    HAVE_NP = True
except ImportError:  # CI's plain Python has no OCR venv packages
    HAVE_NP = False

import picture_still as ps  # noqa: E402

CFG = {"diffMax": 2.0, "movingWindowSec": 10.0, "maxGapSec": 5.0, "movingMin": 2, "status": "test"}


def frame(level, w=128, h=72):
    return np.full((h, w, 3), level, np.uint8)


@unittest.skipUnless(HAVE_NP, "numpy (OCR venv) not installed")
class ThumbTests(unittest.TestCase):
    def test_thumb_is_the_grid_of_luma_means(self):
        img = np.zeros((72, 128, 3), np.uint8)
        img[:, :, 2] = 200  # red only: luma 0.299 * 200
        th = ps.thumb(img)
        self.assertEqual(th.shape, (ps.GRID_H, ps.GRID_W))
        self.assertAlmostEqual(float(th.mean()), 0.299 * 200, places=3)

    def test_frame_cut_to_whole_cells_and_tiny_frames_refused(self):
        self.assertEqual(ps.thumb(frame(10, 1920, 1080)).shape, (36, 64))
        self.assertEqual(ps.thumb(frame(10, 130, 75)).shape, (36, 64))
        with self.assertRaises(ValueError):
            ps.thumb(frame(10, 32, 18))

    def test_mad(self):
        self.assertAlmostEqual(ps.mad(ps.thumb(frame(10)), ps.thumb(frame(13))), 3.0, places=4)

    def test_big_frames_are_thinned_first_and_stay_close_to_the_full_mean(self):
        rng = np.random.default_rng(3)
        img = rng.integers(0, 256, (1080, 1920, 3), dtype=np.uint8)
        img[:540] //= 4  # a darker top half: cells differ
        f = img.astype(np.float32)
        full = (f[..., 0] * 0.114 + f[..., 1] * 0.587 + f[..., 2] * 0.299).reshape(36, 30, 64, 30).mean(axis=(1, 3))
        th = ps.thumb(img)
        self.assertLess(float(np.abs(th - full).mean()), 12.0, "sampled cells are near the full cell means")
        self.assertLess(ps.mad(th, ps.thumb(img.copy())), 1e-6, "the same picture: no difference")
        small = rng.integers(0, 256, (180, 320, 3), dtype=np.uint8)
        g = small.astype(np.float32)
        exact = (g[..., 0] * 0.114 + g[..., 1] * 0.587 + g[..., 2] * 0.299).reshape(36, 5, 64, 5).mean(axis=(1, 3))
        np.testing.assert_allclose(ps.thumb(small), exact, atol=1e-3, err_msg="the measurement size reads every pixel")

    def test_accent_is_the_most_colourful_tenth_and_none_for_grey(self):
        img = np.full((72, 128, 3), 40, np.uint8)
        img[:, :20] = (28, 159, 255)  # BGR of #ff9f1c on about 16 % of the picture
        self.assertEqual(ps.accent(img), "#ff9f1c")
        self.assertIsNone(ps.accent(np.full((72, 128, 3), 90, np.uint8)), "grey picture: no accent")
        self.assertIsNone(ps.accent(np.zeros((2, 2, 3), np.uint8)), "tiny picture: no accent")
        big = np.zeros((1080, 1920, 3), np.uint8)
        big[:, :400] = (182, 196, 46)  # #2ec4b6
        self.assertEqual(ps.accent(big), "#2ec4b6")

    def test_state_file_is_never_the_committed_config(self):
        self.assertNotEqual(os.path.basename(ps.STATE_FILE), os.path.basename(ps.CONFIG_FILE))
        self.assertEqual(ps.STATE_FILE, os.path.join("live", "picture-still.state.json"))


@unittest.skipUnless(HAVE_NP, "numpy (OCR venv) not installed")
class MeterTests(unittest.TestCase):
    def feed(self, m, seq):
        return [m.feed(t, ps.thumb(frame(v))) for t, v in seq]

    def test_first_sample_has_no_measure_then_stillness_grows(self):
        m = ps.StillMeter(CFG)
        out = self.feed(m, [(0, 50), (1, 50), (2, 50), (3, 51)])
        self.assertEqual(out[0], {"mad": None, "moving": None, "stillSec": None})
        self.assertEqual([o["stillSec"] for o in out[1:]], [1.0, 2.0, 3.0])
        self.assertFalse(out[3]["moving"], "a change under diffMax is still")

    def test_one_blip_is_not_enough_movingmin_samples_break_stillness(self):
        m = ps.StillMeter(CFG)
        out = self.feed(m, [(0, 50), (1, 50), (2, 60), (3, 60), (4, 70), (5, 70)])
        self.assertTrue(out[2]["moving"])
        self.assertEqual(out[2]["stillSec"], 2.0, "one moving sample in the window: still holds (movingMin 2)")
        self.assertEqual(out[4]["stillSec"], 0.0, "second moving sample in the window: moving")
        self.assertEqual(out[5]["stillSec"], 0.0, "still 2 moving samples in the window")

    def test_moving_samples_age_out_of_the_window(self):
        m = ps.StillMeter(CFG)
        out = self.feed(m, [(0, 50), (1, 60), (2, 70)] + [(t, 70) for t in range(3, 15)])
        self.assertEqual(out[2]["stillSec"], 0.0)
        self.assertEqual(out[11]["stillSec"], 0.0, "t=11: the sample at t=2 is still inside 10 s")
        self.assertEqual(out[12]["stillSec"], 1.0, "t=12: one moving sample left in the window, still since t=11")

    def test_gap_starts_over(self):
        m = ps.StillMeter(CFG)
        self.feed(m, [(0, 50), (1, 50), (2, 50)])
        self.assertEqual(m.feed(20, ps.thumb(frame(50)))["stillSec"], None, "a gap over maxGapSec: no measure")
        self.assertEqual(m.feed(21, ps.thumb(frame(50)))["stillSec"], 1.0, "stillness is not carried across the gap")
        self.assertEqual(m.feed(21, ps.thumb(frame(50)))["stillSec"], None, "a sample not after the last one: start over")


class ConfigAndStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, doc):
        p = os.path.join(self.tmp.name, "c.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        return p

    def test_shipped_config_loads_with_evidence(self):
        cfg = ps.load_config()
        with open(ps.CONFIG_FILE, encoding="utf-8") as f:
            raw = json.load(f)
        self.assertIn(cfg["status"], ("unverified", "verified"))
        self.assertIn("2026-12-11-d511-brb-idle.md", raw.get("evidence", ""))
        self.assertGreaterEqual(cfg["movingMin"], 1)

    def test_bad_config_refused(self):
        good = {"diffMax": 2, "movingWindowSec": 10, "maxGapSec": 5, "movingMin": 2}
        self.assertEqual(ps.load_config(self.write(good))["movingMin"], 2)
        for k, v in (("diffMax", 0), ("diffMax", "2"), ("movingWindowSec", -1), ("maxGapSec", 0.5), ("movingMin", 0), ("movingMin", 1.5), ("movingMin", True)):
            with self.assertRaises(ValueError, msg=f"{k}={v!r}"):
                ps.load_config(self.write({**good, k: v}))

    def test_state_file_numbers_only_atomic(self):
        self.assertTrue(ps.write_state(self.tmp.name, {"mad": 0.4, "moving": False, "stillSec": 12.3456}, 1_700_000_000_123, "Game"))
        with open(os.path.join(self.tmp.name, "live", "picture-still.state.json"), encoding="utf-8") as f:
            j = json.load(f)
        self.assertEqual(j, {"v": 1, "atMs": 1_700_000_000_123, "stillMs": 12346, "mad": 0.4, "moving": False, "layer": "Game"})
        ps.write_state(self.tmp.name, {"mad": None, "moving": None, "stillSec": None}, 5)
        with open(os.path.join(self.tmp.name, "live", "picture-still.state.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["stillMs"], None)
        self.assertEqual([n for n in os.listdir(os.path.join(self.tmp.name, "live")) if n.endswith(".tmp")], [])
        self.assertFalse(ps.write_state(None, {"stillSec": 1}, 5))

    def test_state_file_carries_a_checked_accent_only(self):
        ps.write_state(self.tmp.name, {"mad": 1.0, "moving": True, "stillSec": 0}, 9, None, "#ff9f1c")
        with open(os.path.join(self.tmp.name, "live", "picture-still.state.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["accent"], "#ff9f1c")
        for bad in ("red", "#FF9F1C", "#ff9f1", "#ff9f1c;x", 5):
            ps.write_state(self.tmp.name, {"mad": 1.0, "moving": True, "stillSec": 0}, 9, None, bad)
            with open(os.path.join(self.tmp.name, "live", "picture-still.state.json"), encoding="utf-8") as f:
                self.assertNotIn("accent", json.load(f), bad)


@unittest.skipUnless(HAVE_NP, "numpy (OCR venv) not installed")
class WorkerHookTests(unittest.TestCase):
    def test_worker_feeds_the_meter_and_never_raises(self):
        import live_worker as lw
        with tempfile.TemporaryDirectory() as d:
            w = object.__new__(lw.Worker)
            w.a = SimpleNamespace(data_dir=d, layer="Game")
            w.log = lambda m: None
            w.still = ps.StillMeter(CFG)
            w.still_state = None
            w._still(0.0, frame(50), 1000)
            st = w._still(1.0, frame(50), 2000)
            self.assertEqual(st["stillSec"], 1.0)
            with open(os.path.join(d, "live", "picture-still.state.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f)["stillMs"], 1000)
            self.assertIsNone(w._still(2.0, np.zeros((4, 4, 3), np.uint8), 3000), "a bad frame is skipped, no raise")
            w.still = None
            self.assertIsNone(w._still(3.0, frame(50), 4000), "meter off: nothing happens")

    def test_a_failing_state_write_is_logged_once_and_its_return_once(self):
        import live_worker as lw
        with tempfile.TemporaryDirectory() as d:
            logs = []
            w = object.__new__(lw.Worker)
            w.a = SimpleNamespace(data_dir=d, layer="Game")
            w.log = logs.append
            w.still = ps.StillMeter(CFG)
            w.still_state = None
            real = ps.write_state
            try:
                ps.write_state = lambda *a, **k: False
                for t in range(3):
                    w._still(float(t), frame(50), 1000 * t)
                ps.write_state = real
                for t in range(3, 5):
                    w._still(float(t), frame(50), 1000 * t)
            finally:
                ps.write_state = real
            self.assertEqual(len(logs), 2, logs)
            self.assertIn("not written", logs[0])
            self.assertIn("written again", logs[1])


if __name__ == "__main__":
    unittest.main()
