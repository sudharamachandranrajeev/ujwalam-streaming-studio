# SPDX-License-Identifier: GPL-3.0-or-later
"""Background job pacing (2026-11-27, docs/plan/2026-11-27-background-job-pacing.md; speed stages D462): the stage
PaceGate and running-time clock, enable_pacing, and
run_tool with a small Python child (no ffmpeg): a held child is not killed as stalled, stop() still wins, the child is
resumed before it is ended."""

import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import speed_stages as ss  # noqa: E402

PY = sys.executable
STAGES = ss.load_stages()


def sig(idle=None, state=None, battery=None, pct=None):
    return {"idleSec": idle, "state": state, "onBattery": battery, "batteryPercent": pct}


def pacing(read, speed="balanced", gaming="gentle", **kw):
    return dict({"cfg": STAGES, "speed": speed, "gaming": gaming, "read": read}, **kw)


class PaceGateTests(unittest.TestCase):
    def test_at_pc_runs_capped_not_suspended(self):
        g = cc.PaceGate(pacing(lambda: sig(idle=1, battery=False)), t0=0.0, cores=16)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.percent), ("balanced", 50.0))

    def test_hold_freezes_running_time_and_away_resumes(self):
        s = {"v": sig(idle=1, state="presentation")}
        g = cc.PaceGate(pacing(lambda: s["v"]), t0=0.0, cores=16)
        g.set_suspended(g.step(0.0), 0.0)
        self.assertTrue(g.suspended)
        g.set_suspended(g.step(100.0), 100.0)
        self.assertAlmostEqual(g.run_time(100.0), 0.0)
        s["v"] = sig(idle=999, battery=False)
        g.set_suspended(g.step(101.0), 101.0)
        self.assertFalse(g.suspended)
        self.assertEqual(g.pace, "full")
        self.assertAlmostEqual(g.percent, 87.5)  # 16 cores, 2 reserved
        self.assertAlmostEqual(g.run_time(111.0), 10.0)

    def test_fullscreen_game_runs_gentle(self):
        g = cc.PaceGate(pacing(lambda: sig(idle=1, state="fullscreen")), t0=0.0, cores=8)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.percent), ("gentle", 25.0))

    def test_the_game_is_named_and_a_player_changes_nothing(self):
        """D532: the gate keeps the game's program for the task's words; a full-screen video player is not a game."""
        g = cc.PaceGate(pacing(lambda: dict(sig(idle=1, state="busy"), app="game.exe", appKind="game")), t0=0.0, cores=8)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.app), ("gentle", "game.exe"))
        g = cc.PaceGate(pacing(lambda: dict(sig(idle=1, state="busy"), app="player.exe", appKind="app")), t0=0.0, cores=8)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.app), ("balanced", None))
        g = cc.PaceGate(pacing(lambda: dict(sig(idle=1, state="busy"), app="game.exe", appKind="game"), gaming="paused"), t0=0.0)
        self.assertTrue(g.step(0.0))
        self.assertEqual((g.pace, g.app), ("hold-fullscreen", "game.exe"))

    def test_room_offset_steps_down(self):
        g = cc.PaceGate(pacing(lambda: sig(idle=1, battery=False)), t0=0.0, cores=8)
        g.offset = -1
        g.step(0.0)
        self.assertEqual(g.pace, "gentle")

    def test_unreadable_signals_count_as_a_full_screen_game(self):
        # D496 review: a signal that cannot be read is the cautious case, the gaming speed (never a stop)
        def boom():
            raise OSError("no")
        g = cc.PaceGate(pacing(boom, speed="fast"), t0=0.0)
        self.assertFalse(g.step(0.0))
        self.assertEqual(g.pace, "gentle")


class SwitchTests(unittest.TestCase):
    def test_enable_pacing_reads_the_speed_setting(self):
        d = tempfile.mkdtemp(prefix="ujw-pace-")
        with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"goEasy": False, "speed": "fast", "gamingSpeed": "paused"}}, f)
        self.assertFalse(cc.pacing_on(d))  # the old switch is still read for old files, but no longer decides
        on = cc.enable_pacing(d)
        self.assertEqual(on, os.name == "nt")
        if on:
            self.assertEqual((cc._PACING["speed"], cc._PACING["gaming"]), ("fast", "gentle"))
        cc._PACING = None


@unittest.skipUnless(os.name == "nt", "pacing suspends children on Windows only")
class RunToolPacingTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ujw-pace-")
        cc._LAST_PACE = None

    def test_held_child_is_not_stalled_and_finishes_when_hold_ends(self):
        s = {"v": sig(idle=1, state="presentation")}
        t0 = time.monotonic()

        def read():
            if time.monotonic() - t0 > 2.5:
                s["v"] = sig(idle=999, battery=False)
            return s["v"]
        body = "import time\nf=open('out.part','wb')\nfor i in range(4):\n f.write(b'x'); f.flush(); time.sleep(0.2)\nprint('done')"
        r = cc.run_tool([PY, "-I", "-c", body], cwd=self.dir, timeout=60, watch="out.part", stall_sec=1.0, setup_sec=1.0,
                        poll_sec=0.2, pacing=pacing(read))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("done", r.stdout)
        self.assertGreater(time.monotonic() - t0, 2.5, "held while presenting")

    def test_stop_wins_while_held(self):
        r = cc.run_tool([PY, "-I", "-c", "import time; time.sleep(60)"], cwd=self.dir, timeout=60, poll_sec=0.2,
                        stop=lambda: True, pacing=pacing(lambda: sig(state="busy")))
        self.assertEqual(r.returncode, cc.STOPPED_RC)

    def test_capped_child_still_finishes(self):
        body = "import time\nfor i in range(5): time.sleep(0.1)\nprint('ok')"
        r = cc.run_tool([PY, "-I", "-c", body], cwd=self.dir, timeout=60, poll_sec=0.2,
                        pacing=pacing(lambda: sig(idle=1, battery=False), speed="gentle"))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_pace_line_once_per_change(self):
        self.assertIsNotNone(cc.pace_line("gentle"))
        self.assertIsNone(cc.pace_line("gentle"))
        self.assertIsNone(cc.pace_line("bogus"))
        self.assertIsNotNone(cc.pace_line("balanced", 50, None, STAGES))
        self.assertIsNotNone(cc.pace_line("balanced", 50, "Balanced: about 35 min", STAGES))

    def test_pace_line_has_its_time_and_the_game(self):
        """D532: each pace line carries when it changed (the log shows how long a hold lasted) and the game that set
        it; the time is not part of the once-per-change check."""
        cc._LAST_PACE = None
        line = cc.pace_line("gentle", 25, None, STAGES, "game.exe")
        body = json.loads(line[len(cc.PACE_PREFIX):])
        self.assertEqual((body["pace"], body["game"]), ("gentle", "game.exe"))
        self.assertRegex(body["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertIsNone(cc.pace_line("gentle", 25, None, STAGES, "game.exe"), "same pace a second later: no line")
        self.assertIsNotNone(cc.pace_line("gentle", 25, None, STAGES, "other.exe"), "another game: a line")


if __name__ == "__main__":
    unittest.main()
