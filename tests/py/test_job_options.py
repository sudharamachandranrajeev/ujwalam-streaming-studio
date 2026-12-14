# SPDX-License-Identifier: GPL-3.0-or-later
"""Universal speed live updates and Video quality (D502 Part 2): PaceGate picks up clips.speed changes from
settings.json immediately on running jobs (never lifting holds or gaming slow-down); Video quality (Standard / High /
Best, migrating old Fast / Balanced) changes the encoder's speed and size settings only, High being the default table."""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clip_render as rnd  # noqa: E402
import speed_stages as ss  # noqa: E402

STAGES = ss.load_stages()


def sig(idle=1, state=None, battery=False):
    return {"idleSec": idle, "state": state, "onBattery": battery, "batteryPercent": None}


def gate(read=None, speed="balanced", data_dir=None, read_speed=None):
    p = {"cfg": STAGES, "speed": speed, "gaming": "gentle", "read": read or (lambda: sig()),
         "data_dir": data_dir, "read_speed": read_speed}
    return cc.PaceGate(p, t0=0.0, cores=16)


class LiveSpeedGateTests(unittest.TestCase):
    def test_speed_change_in_settings_takes_effect_immediately_on_running_job(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "settings.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": "balanced"}}, f)
            g = gate(data_dir=d)
            self.assertFalse(g.step(0.0))
            self.assertEqual((g.pace, g.percent), ("balanced", 50.0))
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": "fast"}}, f)
            self.assertFalse(g.step(1.0))
            self.assertEqual((g.pace, g.percent), ("fast", 75.0))
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": "paused"}}, f)
            self.assertTrue(g.step(2.0))
            self.assertEqual((g.pace, g.percent), ("hold-paused", 0.0))
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": "gentle"}}, f)
            self.assertFalse(g.step(3.0))
            self.assertEqual((g.pace, g.percent), ("gentle", 25.0))

    def test_partial_settings_file_keeps_last_speed(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "settings.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": "fast"}}, f)
            g = gate(data_dir=d)
            g.step(0.0)
            self.assertEqual(g.pace, "fast")
            with open(p, "w", encoding="utf-8") as f:
                f.write('{"clips": {"speed": ')  # mid-write
            g.step(1.0)
            self.assertEqual(g.pace, "fast")

    def test_holds_and_fullscreen_game_still_win_over_fast(self):
        g = gate(read=lambda: sig(state="presentation"), speed="fast")
        self.assertTrue(g.step(0.0))
        self.assertEqual(g.pace, "hold-presentation")
        g = gate(read=lambda: sig(battery=True), speed="fast")
        self.assertTrue(g.step(0.0))
        self.assertEqual(g.pace, "hold-battery")
        g = gate(read=lambda: sig(state="fullscreen"), speed="fast")
        self.assertFalse(g.step(0.0))
        self.assertEqual(g.pace, "gentle")


class ChildClassTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows process classes")
    def test_child_always_below_normal(self):
        import subprocess
        self.assertEqual(cc.child_kwargs()["creationflags"], subprocess.BELOW_NORMAL_PRIORITY_CLASS)


class SignalTests(unittest.TestCase):
    def test_unreadable_signals_count_as_a_full_screen_game(self):
        def broken():
            raise OSError("no signals")
        g = gate(read=broken, speed="fast")
        self.assertFalse(g.step(0.0))
        self.assertEqual(g.pace, "gentle")


class OptionsFileTests(unittest.TestCase):
    def write(self, d, doc):
        p = os.path.join(d, "o.json")
        with open(p, "w", encoding="utf-8") as f:
            f.write(doc if isinstance(doc, str) else json.dumps(doc))
        return p

    def setUp(self):
        cc._LAST_OPTIONS.update({"quality": "high", "heavyWaitSec": 0})

    def tearDown(self):
        self.setUp()

    def test_a_missing_or_partial_file_keeps_the_last_good_value(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, {"quality": "best"})
            want = {"quality": "best", "heavyWaitSec": 0}
            self.assertEqual(cc.job_options(p), want)
            with open(p, "w", encoding="utf-8") as f:
                f.write('{"quality": "stan')  # a write caught half way
            self.assertEqual(cc.job_options(p), want)
            os.remove(p)
            self.assertEqual(cc.job_options(p), want)

    def test_same_size_rewrite_and_migration(self):
        with tempfile.TemporaryDirectory() as d:
            for raw, want in (("standard", "standard"), ("high", "high"), ("best", "best"), ("fast", "standard"), ("balanced", "high")):
                self.assertEqual(cc.job_options(self.write(d, {"quality": raw}))["quality"], want)

    def test_default_when_missing_or_wrong(self):
        with tempfile.TemporaryDirectory() as d:
            want = {"quality": "high", "heavyWaitSec": 0}
            self.assertEqual(cc.job_options(os.path.join(d, "none.json")), want)
            self.assertEqual(cc.job_options(self.write(d, "{not json")), want)
            self.assertEqual(cc.job_options(self.write(d, {"quality": 3})), want)

    def test_heavy_wait_comes_from_the_launcher_only(self):
        """D531: the detector pass waits for the heavy job lock only as long as the launcher's job options say
        (heavyWaitSec, 0..2 h). Without them, or with a wrong value, it does not wait (a run by hand, a test)."""
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(cc.job_options(self.write(d, {"quality": "high", "heavyWaitSec": 1800}))["heavyWaitSec"], 1800)
            for bad in (-1, 99999, "1800", True, None):
                cc._LAST_OPTIONS.update({"heavyWaitSec": 0})
                self.assertEqual(cc.job_options(self.write(d, {"quality": "high", "heavyWaitSec": bad}))["heavyWaitSec"], 0)


class QualityTests(unittest.TestCase):
    def test_high_and_legacy_balanced_are_the_default_table(self):
        for q in ("high", "balanced", "nonsense", None):
            self.assertEqual(rnd.quality_args("h264_nvenc", q), rnd._BASE_ENCODERS["h264_nvenc"])
            self.assertEqual(rnd.quality_args("libopenh264", q), rnd._BASE_ENCODERS["libopenh264"])

    def test_standard_and_best_change_only_speed_and_size_settings(self):
        base = rnd._BASE_ENCODERS["h264_nvenc"]
        for q, preset, cq in (("standard", "p3", "25"), ("fast", "p3", "25"), ("best", "p7", "18")):
            a = rnd.quality_args("h264_nvenc", q)
            self.assertEqual(len(a), len(base))
            self.assertEqual(a[a.index("-preset") + 1], preset)
            self.assertEqual(a[a.index("-cq") + 1], cq)
            self.assertEqual(a[a.index("-g") + 1], "120")  # the frame structure is the same
        s, b = rnd.quality_args("libopenh264", "standard"), rnd.quality_args("libopenh264", "best")
        self.assertLess(int(s[s.index("-b:v") + 1][:-1]), 8000)
        self.assertGreater(int(b[b.index("-b:v") + 1][:-1]), 8000)

    def test_encoders_follow_the_options_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "o.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"quality": "best"}, f)
            old = os.environ.get(cc.JOB_OPTIONS_ENV)
            os.environ[cc.JOB_OPTIONS_ENV] = p
            try:
                a = rnd.ENCODERS["h264_nvenc"]
                self.assertEqual(a[a.index("-preset") + 1], "p7")
            finally:
                if old is None:
                    del os.environ[cc.JOB_OPTIONS_ENV]
                else:
                    os.environ[cc.JOB_OPTIONS_ENV] = old
            self.assertEqual(rnd.ENCODERS["h264_nvenc"], rnd._BASE_ENCODERS["h264_nvenc"])


if __name__ == "__main__":
    unittest.main()
