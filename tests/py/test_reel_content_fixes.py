# SPDX-License-Identifier: GPL-3.0-or-later
"""Reel content fixes A and B (user-approved 2026-12-10, D513), on small synthetic rows (no OCR, no footage).

A: a detector signals only on frames of a mode its pack `modes` lists (why "wrong_mode"; an unknown mode keeps the old
   behaviour); the M3 medal text must be the whole OCR box ("Nuclear Plant", a BR map label, is never the Nuclear
   medal; "NUCLEAR +300" still is).
B: BR own-kill times include the HUD kill counter's rises, replayed with the live count rules (match_gate.count_step,
   shared with live_events); a rise within killLineHoldSec of a kill-feed kill is that kill.
The montage side (a medal alone is never a kill, a short result outro, no won reel under 2 kills) is in
test_clip_montage.py; BeatDrop (fix C) in test_beatdrop_own_kills.py."""

import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_CLIP = os.path.normpath(os.path.join(_HERE, "..", "..", "services", "clip"))
if _CLIP not in sys.path:
    sys.path.insert(0, _CLIP)

import detector_pass as dp  # noqa: E402
import g1_text as gt  # noqa: E402
import game_pack  # noqa: E402
import match_gate as mg  # noqa: E402

GID, SETTINGS, _CONFIG = dp.load_settings()
PACK = game_pack.load_pack(dp.pack_path(SETTINGS))
NAMES = ["Zorbo~QX"]  # invented
M3 = next(d for d in PACK["detectors"] if d["id"] == "M3")


def box(text, x0, y0, x1, y1, score=0.95):
    return {"text": text, "score": score, "g": [x0, y0, x1, y1]}


def m3_rows(text, mode):
    return [r for r in dp.frame_hits([box(text, 0.44, 0.22, 0.56, 0.27)], PACK, NAMES, SETTINGS, mode)
            if r["detector"] == "M3"]


class ModeGateTests(unittest.TestCase):
    def test_m3_is_mp_only(self):
        self.assertEqual(M3["modes"], ["mp"])

    def test_medal_on_a_br_frame_never_signals(self):
        rows = m3_rows("TRIPLE KILL", "br")
        self.assertEqual(len(rows), 1)
        self.assertFalse(rows[0]["signal"])
        self.assertIn("wrong_mode", rows[0]["why"])

    def test_medal_on_an_mp_frame_signals(self):
        rows = m3_rows("TRIPLE KILL", "mp")
        self.assertEqual([(r["signal"], r["why"]) for r in rows], [(True, [])])

    def test_unknown_mode_keeps_the_old_behaviour(self):
        rows = m3_rows("TRIPLE KILL", None)
        self.assertEqual([(r["signal"], r["why"]) for r in rows], [(True, [])])

    def test_both_mode_detectors_are_not_gated(self):
        for d in PACK["detectors"]:
            if not d.get("modes"):
                continue
            self.assertTrue(set(d["modes"]) <= {"mp", "br"}, d["id"])


class WholeBoxMedalTests(unittest.TestCase):
    def test_pack_asks_for_whole_box_text(self):
        self.assertEqual(M3.get("textMatch"), "whole")
        self.assertIn("Nuclear Plant", M3.get("ignoreTexts") or [])

    def test_map_label_is_not_the_nuclear_medal(self):
        medals = [x["text"] for x in M3["medals"]]
        self.assertEqual(gt.match_medal("NUCLEAR PLANT", medals, whole=False)["medal"], "Nuclear",
                         "the old partial match (the bug)")
        self.assertIsNone(gt.match_medal("NUCLEAR PLANT", medals, whole=True))
        self.assertIsNone(gt.match_medal("NUCLEARPLANT", medals, whole=True))
        self.assertEqual(m3_rows("NUCLEAR PLANT", "mp"), [], "no M3 row at all for the map label")

    def test_whole_medal_with_points_still_reads(self):
        medals = [x["text"] for x in M3["medals"]]
        self.assertEqual(gt.match_medal("NUCLEAR +300", medals, whole=True)["medal"], "Nuclear")
        self.assertEqual(gt.match_medal("Nuclear", medals, whole=True)["medal"], "Nuclear")
        self.assertEqual(gt.match_medal("TRIPLE KILL", medals, whole=True)["medal"], "Triple Kill")


def hud(t, v):
    return {"t": float(t), "kind": "br_hud", "ownKills": v, "playersLeft": 50}


# counter 0 (baseline), +1 at 20 s, +1 at 30 s, +2 at 40 s (confirmed on the second frame, 42 s), a teammate's 7 while
# spectating (Waiting for Revival Flight 50-60 s), back on own 4, the end screen (reset), +1 in the next match at 80 s
READINGS = [hud(10, 0), hud(12, 0), hud(20, 1), hud(22, 1), hud(30, 2), hud(32, 2), hud(40, 4), hud(42, 4),
            hud(55, 7), hud(62, 4), hud(64, 4), {"t": 70.0, "kind": "br_end", "ownRank": 1}, hud(80, 1), hud(82, 1)]
DEAD = [{"detector": "N2", "label": "Waiting for Revival Flight", "t": 50.0, "tEnd": 60.0, "signal": True,
         "mode": "br"}]


class HudKillTests(unittest.TestCase):
    def setUp(self):
        self.cfg = mg.stats_config(PACK)

    def test_count_source_is_the_live_one(self):
        s = self.cfg["hudCount"]
        self.assertEqual((s["detector"], s["count"]), ("H1", "ownKills"))
        self.assertEqual([d["detector"] for d in s["resetWhen"]], ["S2"])

    def test_rises_follow_the_live_rules(self):
        self.assertEqual(mg.hud_kill_rises(READINGS, DEAD, self.cfg["hudCount"]), [20.0, 30.0, 42.0, 42.0, 80.0])
        self.assertEqual(mg.hud_kill_rises(READINGS, DEAD, None), [])

    def test_a_single_misread_jump_is_not_a_kill(self):
        r = [hud(10, 0), hud(12, 0), hud(20, 3), hud(22, 0), hud(24, 0)]
        self.assertEqual(mg.hud_kill_rises(r, [], self.cfg["hudCount"]), [])
        r = [hud(10, 2), hud(12, 2), hud(20, 9), hud(22, 9)]
        self.assertEqual(mg.hud_kill_rises(r, [], self.cfg["hudCount"]), [], "above maxJump: never the user's")

    def test_a_killcam_between_two_readings_makes_the_user_dead(self):
        # review MED-2: the HUD is hidden in the killcam, so no reading falls inside the N1 row (23-26 s); the next
        # readings show a spectated teammate's counter (3), which must not count as 2 own kills
        kc = [{"detector": "N1", "label": "killcam", "t": 23.0, "tEnd": 26.0, "signal": True, "mode": "br"}]
        r = [hud(10, 0), hud(12, 0), hud(20, 1), hud(22, 1), hud(30, 3), hud(32, 3)]
        self.assertEqual(mg.hud_kill_rises(r, kc, self.cfg["hudCount"]), [20.0])
        self.assertEqual(mg.hud_kill_rises(r, [], self.cfg["hudCount"]), [20.0, 32.0, 32.0], "without it: 2 kills")

    def test_a_rise_on_the_reset_frame_counts_from_zero(self):
        # review LOW-7: an end-screen reading and a new counter value on one frame: the rise counts from 0, not from
        # the last match's count
        r = [hud(10, 0), hud(12, 0), hud(20, 2), hud(22, 2), {"t": 40.0, "kind": "br_end", "ownRank": 3}, hud(40, 1)]
        out = mg.hud_kill_rises(r, [], self.cfg["hudCount"])
        self.assertEqual(out[:2], [22.0, 22.0])
        self.assertEqual(out[2:], [40.0], "1 kill after the reset, never max(1, 1 - 2)")

    def test_merge_pairs_one_feed_line_with_one_rise(self):
        self.assertEqual(mg.merge_kill_times([100.0, 200.0], [100.5, 150.0], 6.0), [100.0, 150.0, 200.0])
        self.assertEqual(mg.merge_kill_times([100.0], [100.5, 101.0], 6.0), [100.0, 101.0])
        self.assertEqual(mg.merge_kill_times([], [], 6.0), [])
        # review 2026-12-11: a rise with no line of its own (100 s) never takes the next kill's line (104 s)
        self.assertEqual(mg.merge_kill_times([104.0], [100.0, 104.0], 6.0), [100.0, 104.0])
        self.assertEqual(mg.unpaired_rises([104.0], [100.0, 104.0], 6.0), [100.0])

    def test_segment_gives_br_matches_hud_kill_times(self):
        ms = mg.segment(DEAD, {"readings": READINGS}, 300.0, self.cfg)
        self.assertEqual(len(ms), 1)
        self.assertEqual(ms[0]["mode"], "br")
        self.assertEqual(ms[0]["hudKillTimes"], [20.0, 30.0, 42.0, 42.0, 80.0])
        self.assertEqual(ms[0]["ownKillTimes"], [20.0, 30.0, 42.0, 42.0, 80.0])

    def test_mp_match_has_no_hud_kill_times(self):
        hits = [{"t": 100.0, "detector": "M5", "label": "MP kill feed", "signal": True, "role": "positive", "mode": "mp"}]
        ms = mg.segment(hits, None, 300.0, self.cfg)
        self.assertIsNone(ms[0]["hudKillTimes"])
        self.assertEqual(ms[0]["ownKillTimes"], [100.0])


class CheckpointKeyTests(unittest.TestCase):
    def test_live_event_edits_keep_the_detector_checkpoint(self):
        # review LOW-10: the pass never reads liveEvents, so editing them must not throw away a resumable pass
        import tempfile  # noqa: PLC0415
        with tempfile.TemporaryDirectory() as td:
            rec = os.path.join(td, "r.mkv")
            open(rec, "wb").close()
            key = lambda p: dp.checkpoint_key(rec, (0, 0, 1, 1), SETTINGS, p, NAMES, None, None, None)  # noqa: E731
            self.assertIn("liveEvents", PACK)
            edited = dict(PACK, liveEvents=dict(PACK["liveEvents"], version="9.9.9"))
            self.assertEqual(key(PACK), key(edited))
            self.assertNotEqual(key(PACK), key(dict(PACK, version="9.9.9")), "any other pack edit still counts")


if __name__ == "__main__":
    unittest.main()
