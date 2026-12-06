# SPDX-License-Identifier: GPL-3.0-or-later
"""Per-task options (D496, docs/plan/2026-12-06-creation-menu-and-task-speed.md): a task's own priority (Run now / Normal /
Background) moves the stage it runs at and never lifts a hold; its quality (Fast / Balanced / Best) changes the encoder's
speed and size settings only, Balanced being the old table. A running job reads its options file again at every step."""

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


def gate(opts, read=None, speed="balanced"):
    p = {"cfg": STAGES, "speed": speed, "gaming": "very-quiet", "read": read or (lambda: sig()), "options": opts}
    return cc.PaceGate(p, t0=0.0, cores=16)


class PriorityStageTests(unittest.TestCase):
    def test_normal_keeps_the_users_stage(self):
        self.assertEqual(ss.apply_priority(STAGES, "balanced", "normal"), "balanced")

    def test_run_now_is_one_stage_faster_and_never_full(self):
        self.assertEqual(ss.apply_priority(STAGES, "balanced", "run-now"), "steady")
        self.assertEqual(ss.apply_priority(STAGES, "very-fast", "run-now"), "very-fast")  # Full is away only

    def test_background_is_two_stages_slower_and_never_paused(self):
        self.assertEqual(ss.apply_priority(STAGES, "balanced", "background"), "quiet")
        self.assertEqual(ss.apply_priority(STAGES, "very-quiet", "background"), "very-quiet")

    def test_holds_stay_holds(self):
        for h in ss.HOLDS:
            for pr in ss.PRIORITIES:
                self.assertEqual(ss.apply_priority(STAGES, h, pr), h)

    def test_run_now_never_lifts_a_full_screen_game_or_the_away_stage(self):
        self.assertEqual(ss.apply_priority(STAGES, "very-quiet", "run-now", fullscreen=True), "very-quiet")
        self.assertEqual(ss.apply_priority(STAGES, STAGES["awayStage"], "run-now"), STAGES["awayStage"])


class GateTests(unittest.TestCase):
    def test_priority_changes_the_running_cap_at_the_next_step(self):
        o = {"priority": "normal", "quality": "balanced"}
        g = gate(lambda: o)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.percent), ("balanced", 50.0))
        o["priority"] = "background"
        g.step(1.0)
        self.assertEqual((g.pace, g.percent), ("quiet", 25.0))
        o["priority"] = "run-now"
        g.step(2.0)
        self.assertEqual((g.pace, g.percent), ("steady", 60.0))

    def test_a_hold_beats_run_now(self):
        g = gate(lambda: {"priority": "run-now"}, read=lambda: sig(state="presentation"))
        self.assertTrue(g.step(0.0))
        self.assertEqual(g.pace, "hold-presentation")
        g = gate(lambda: {"priority": "run-now"}, read=lambda: sig(battery=True))
        self.assertTrue(g.step(0.0))

    def test_paused_stays_paused_for_run_now(self):
        g = gate(lambda: {"priority": "run-now"}, speed="paused")
        self.assertTrue(g.step(0.0))
        self.assertEqual(g.pace, "hold-paused")


class OptionsFileTests(unittest.TestCase):
    def write(self, d, doc):
        p = os.path.join(d, "o.json")
        with open(p, "w", encoding="utf-8") as f:
            f.write(doc if isinstance(doc, str) else json.dumps(doc))
        return p

    def test_default_when_missing_or_wrong(self):
        with tempfile.TemporaryDirectory() as d:
            want = {"priority": "normal", "quality": "balanced"}
            self.assertEqual(cc.job_options(os.path.join(d, "none.json")), want)
            self.assertEqual(cc.job_options(self.write(d, "{not json")), want)
            self.assertEqual(cc.job_options(self.write(d, {"priority": "turbo", "quality": 3})), want)

    def test_read_again_when_the_file_changes(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, {"priority": "background", "quality": "fast"})
            self.assertEqual(cc.job_options(p), {"priority": "background", "quality": "fast"})
            p = self.write(d, {"priority": "run-now", "quality": "best", "pad": "x"})
            self.assertEqual(cc.job_options(p), {"priority": "run-now", "quality": "best"})


class QualityTests(unittest.TestCase):
    def test_balanced_is_the_old_table(self):
        self.assertEqual(rnd.quality_args("h264_nvenc", "balanced"), rnd._BASE_ENCODERS["h264_nvenc"])
        self.assertEqual(rnd.quality_args("libopenh264", "balanced"), rnd._BASE_ENCODERS["libopenh264"])
        self.assertEqual(rnd.quality_args("h264_nvenc", "nonsense"), rnd._BASE_ENCODERS["h264_nvenc"])

    def test_fast_and_best_change_only_speed_and_size_settings(self):
        base = rnd._BASE_ENCODERS["h264_nvenc"]
        for q, preset, cq in (("fast", "p3", "25"), ("best", "p7", "18")):
            a = rnd.quality_args("h264_nvenc", q)
            self.assertEqual(len(a), len(base))
            self.assertEqual(a[a.index("-preset") + 1], preset)
            self.assertEqual(a[a.index("-cq") + 1], cq)
            self.assertEqual(a[a.index("-g") + 1], "120")  # the frame structure is the same
        f, b = rnd.quality_args("libopenh264", "fast"), rnd.quality_args("libopenh264", "best")
        self.assertLess(int(f[f.index("-b:v") + 1][:-1]), 8000)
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
