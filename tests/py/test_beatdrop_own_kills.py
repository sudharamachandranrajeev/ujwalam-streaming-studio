# SPDX-License-Identifier: GPL-3.0-or-later
"""Fix C (user-approved 2026-12-10, D513): BeatDrop pieces only around verified own kills.

Synthetic data only (no footage, no music): a moments doc with gunshots, flicks, third-person moments and kill moments
of its own (which the own kills replace), the own kills of two matches (match_gate.segment ownKillTimes) and a song map
on a 120 bpm grid. Checks: streak grouping, every anchor an own kill (best streak first on the drop), each kill piece
1.5-3 s with the kill on its last beat but one, moves never their own piece, the intro the build-up to the best streak
(one stretch inside its match, before its first kill), the outro a slow replay of the drop's kill, no calm breakdown
shots, and no BeatDrop from fewer than 4 own kills (a plain reason, nothing written)."""

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO, "services", "clip"))

import beatdrop as bd  # noqa: E402

FPS = 60
REC_SEC = 130.0
# match 0 (BR, 5-75 s): a 4-kill streak 40-49 s and one kill at 70 s (21 s later: same streak in BR, gap 30)
# match 1 (MP, 80-128 s): kills at 95 and 110 s (15 s apart: two singles, gap 12)
MATCHES = [{"start": 5.0, "end": 75.0, "mode": "br", "ownKillTimes": [40.0, 43.0, 46.5, 49.0, 70.0]},
           {"start": 80.0, "end": 128.0, "mode": "mp", "ownKillTimes": [95.0, 110.0]}]
MCFG = {"chainGapSec": 12.0, "chainGapSecByMode": {"br": 30.0}}
MOMENT_KILLS = [20.0, 60.0, 100.0]  # the moment finder's kills: replaced by the own kills


def moments_doc():
    ms = []
    for t in range(6, 128, 2):  # gunfire all through
        ms.append({"kind": "gunshot", "frame": int(t * FPS), "strength": 0.6})
    for t in range(7, 128, 3):  # moves all through
        ms.append({"kind": "flick", "frame": int(t * FPS), "strength": 0.9})
    for t in (8.0, 30.0, 85.0):
        ms.append({"kind": "third-person", "frame": int(t * FPS), "strength": 0.7})
    for t in MOMENT_KILLS:
        ms.append({"kind": "kill", "frame": int(t * FPS), "strength": 1.0})
    ms.sort(key=lambda m: m["frame"])
    return {"version": 1, "game": "codm", "fps": FPS, "frames": int(REC_SEC * FPS), "seconds": REC_SEC, "moments": ms}


def smap(layout=(("intro", 4), ("drop", 8), ("breakdown", 2), ("drop", 8), ("outro", 4))):
    phase = 0.25
    n = 4 * sum(b for _, b in layout)
    beats = [round(phase + k * 0.5, 4) for k in range(n)]
    secs, t = [], phase
    for kind, bars in layout:
        secs.append({"kind": kind, "start": round(t, 4), "end": round(t + bars * 2.0, 4), "energyDb": -10.0})
        t += bars * 2.0
    return {"version": 1, "duration": round(t + 1.0, 3), "bpm": 120.0, "period": 0.5, "phase": phase, "beatsPerBar": 4,
            "beats": beats, "downbeats": beats[::4], "sections": secs,
            "drops": [s["start"] for s in secs if s["kind"] == "drop"], "transients": []}


def own_doc(matches=MATCHES):
    return dict(moments_doc(), ownKills=bd.own_kills_from_matches(matches, MCFG))


class OwnKillTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = own_doc()
        cls.own_ts = [k["t"] for k in cls.doc["ownKills"]]
        cls.pl = bd.plan(cls.doc, smap(), max_sec=60)

    def test_streaks_by_match_and_mode(self):
        own = self.doc["ownKills"]
        self.assertEqual([k["t"] for k in own], [40.0, 43.0, 46.5, 49.0, 70.0, 95.0, 110.0])
        self.assertEqual([k["streak"] for k in own], [5, 5, 5, 5, 5, 1, 1], "BR gap 30 s: 70 s joins; MP gap 12 s")
        self.assertEqual({k["streakAt"] for k in own[:5]}, {40.0})
        self.assertEqual([k["from"] for k in own], [5.0] * 5 + [80.0] * 2)
        self.assertEqual(bd.own_kills_from_matches([{"start": 0, "ownKillTimes": None}], MCFG), [])

    def test_br_chain_gap_by_family_when_the_game_mode_was_read(self):
        # review MED-1: a BR match whose S2 end screen named the game mode has mode "battle royale", family "br"
        m = {"start": 5.0, "mode": "battle royale", "family": "br", "ownKillTimes": [40.0, 60.0, 85.0]}
        self.assertEqual([k["streak"] for k in bd.own_kills_from_matches([m], MCFG)], [3, 3, 3], "BR gap 30 s")
        m = dict(m, family="mp", mode="team deathmatch")
        self.assertEqual([k["streak"] for k in bd.own_kills_from_matches([m], MCFG)], [1, 1, 1], "MP gap 12 s")

    def test_every_anchor_is_an_own_kill_best_streak_first(self):
        anchors = [p["anchor"] for p in self.pl["pieces"] if p.get("anchor")]
        self.assertGreaterEqual(len(anchors), 4)
        for a in anchors:
            self.assertEqual(a["kind"], "kill")
            self.assertTrue(a["onBeat"])
            self.assertTrue(any(abs(a["srcT"] - t) < 1.0 / FPS for t in self.own_ts), a)
            self.assertFalse(any(abs(a["srcT"] - t) < 0.1 for t in MOMENT_KILLS), "a moment-finder kill is never used")
        drop = next(p for p in self.pl["pieces"] if p["part"] == "drop")
        self.assertAlmostEqual(drop["anchor"]["srcT"], 40.0, places=2)
        body = [p["anchor"]["srcT"] for p in self.pl["pieces"] if p["part"] == "body" and p.get("anchor")]
        self.assertEqual(body[:4], [43.0, 46.5, 49.0, 70.0], "the best streak's kills before the single kills")
        self.assertEqual(self.pl["ownKills"], 7)

    def test_kill_pieces_show_the_lead_up(self):
        for p in self.pl["pieces"]:
            if not p.get("anchor"):
                continue
            sec = p["outFrames"] / FPS
            self.assertGreaterEqual(sec, 1.5 - 1e-6, p)
            self.assertLessEqual(sec, 3.0 + 1e-6, p)
            lead = (p["anchor"]["outFrame"] - p["outStart"]) / FPS
            after = (p["outStart"] + p["outFrames"] - p["anchor"]["outFrame"]) / FPS
            if p["part"] == "body":  # the drop's lead-up is the intro's build-up (test_intro_is_the_build_up...)
                self.assertGreater(lead, after - 1e-6, f"the lead-up is the longer part {p}")
            self.assertGreaterEqual(p["speed"], 0.5)

    def test_moves_and_calm_shots_are_never_their_own_piece(self):
        for p in self.pl["pieces"]:
            if p.get("anchor"):
                continue
            self.assertIn(p.get("near"), ("build-up", "replay"), f"an unanchored piece is a build-up or a replay {p}")
        self.assertNotIn("breakdown", [p["part"] for p in self.pl["pieces"]])

    def test_intro_is_the_build_up_to_the_best_streak(self):
        co = [p for p in self.pl["pieces"] if p["part"] == "cold-open"]
        self.assertTrue(co)
        for a, b in zip(co, co[1:]):
            self.assertAlmostEqual(a["src"]["end"], b["src"]["start"], places=3)  # one stretch
        self.assertGreaterEqual(co[0]["src"]["start"], 5.0, "inside the streak's match")
        self.assertLessEqual(co[-1]["src"]["end"], 40.0)
        drop = next(p for p in self.pl["pieces"] if p["part"] == "drop")
        self.assertAlmostEqual(co[-1]["src"]["end"], drop["src"]["start"], places=3, msg="the drop continues it")

    def test_outro_is_a_slow_replay_of_the_drop_kill(self):
        out = [p for p in self.pl["pieces"] if p["part"] == "outro"]
        self.assertTrue(out)
        self.assertTrue(all(p.get("near") == "replay" and p["speed"] < 1.0 for p in out))
        self.assertTrue(out[0]["src"]["start"] <= 40.0 <= out[-1]["src"]["end"])
        self.assertIn("outro: a slow replay of the best kill", bd.summary(self.pl))
        self.assertIn("intro: the build-up to the best streak", bd.summary(self.pl))

    def test_joins_cover_the_reel_and_schema(self):
        f = 0
        for p in self.pl["pieces"]:
            self.assertEqual(p["outStart"], f)
            f += p["outFrames"]
        self.assertEqual(f, self.pl["frames"])
        import reel_style as rs  # noqa: PLC0415
        with open(os.path.join(REPO, "data", "schemas", "beatdrop-plan.schema.json"), encoding="utf-8") as fh:
            self.assertEqual(rs.schema_problems(self.pl, json.load(fh), "plan"), [])

    def test_a_quick_double_kill_is_one_piece(self):
        doc = own_doc([{"start": 5.0, "mode": "br", "ownKillTimes": [40.0, 40.6, 44.0, 47.0, 50.0]}])
        pl = bd.plan(doc, smap(), max_sec=60)
        anchors = [p["anchor"]["srcT"] for p in pl["pieces"] if p.get("anchor")]
        self.assertNotIn(40.0, anchors, "the first of a quick double is in the lead-up, not its own piece")
        self.assertEqual(anchors[0], 40.6)
        shown = [(p["src"]["start"], p["src"]["end"]) for p in pl["pieces"] if p["part"] != "outro"]
        for t in (40.0, 40.6, 44.0, 47.0, 50.0):
            self.assertTrue(any(a - 1e-3 <= t <= b + 1e-3 for a, b in shown), f"kill {t} is shown")

    def test_retake_another_take_keeps_own_kills(self):
        out = bd.retake(self.pl, "another-take", self.doc)
        for p in out["pieces"]:
            if p.get("anchor"):
                self.assertTrue(any(abs(p["anchor"]["srcT"] - t) < 1.0 / FPS for t in self.own_ts), p)
        # review MED-3: the build-up and the replay stay exactly as they were (never turned into calm footage)
        keep = [(i, p) for i, p in enumerate(self.pl["pieces"]) if p.get("near") in ("build-up", "replay")]
        self.assertTrue(keep)
        for i, p in keep:
            self.assertEqual(out["pieces"][i], p)
        self.assertFalse(any(p.get("near") not in ("build-up", "replay") and not p.get("anchor") for p in out["pieces"]),
                         "no unanchored calm piece")

    @staticmethod
    def _posted_plan(posted, second_start):
        """Match 0's streak (the best: 4 kills from 40 s, the earliest) lies in posted footage, so the drop is match 1's
        first kill (95 s); match 1 starts at second_start."""
        cfg = bd.load_config()
        cfg["footage"] = {"posted": posted, "used": [], "momentSec": 1.0, "weights": {"score": 1.0, "overlap": 0.5}}
        doc = own_doc([{"start": 5.0, "mode": "br", "ownKillTimes": [40.0, 43.0, 46.5, 49.0]},
                       {"start": second_start, "mode": "mp", "ownKillTimes": [95.0, 100.0, 105.0, 110.0]}])
        return bd.plan(doc, smap(), cfg=cfg, max_sec=60)

    @staticmethod
    def _build_up(pl):
        return [p for p in pl["pieces"] if p.get("near") == "build-up"]

    def test_build_up_stays_in_the_drop_kills_own_match(self):
        """D513 review: the build-up is bounded by the drop kill's match start, not the best streak's (5 s here)."""
        pl = self._posted_plan([[38.0, 50.0]], 90.0)
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")
        self.assertAlmostEqual(drop["anchor"]["srcT"], 95.0, places=2, msg="the best streak is posted: the next kill")
        bu = self._build_up(pl)
        self.assertTrue(bu)
        self.assertGreaterEqual(bu[0]["src"]["start"], 90.0 - 1e-6, "never before the drop kill's own match")
        self.assertAlmostEqual(bu[-1]["src"]["end"], drop["src"]["start"], places=3)
        self.assertLess(bu[0]["speed"], bd.load_config()["coldOpen"]["speed"], "slowed to fit the shorter stretch")

    def test_build_up_skips_posted_footage(self):
        """D513 review: posted footage between the match start and the drop is never in the build-up (the hard ledger
        rule of every other piece); the build-up starts after it."""
        pl = self._posted_plan([[38.0, 50.0], [88.0, 90.5]], 80.0)
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")
        self.assertAlmostEqual(drop["anchor"]["srcT"], 95.0, places=2)
        bu = self._build_up(pl)
        self.assertTrue(bu)
        self.assertGreaterEqual(bu[0]["src"]["start"], 90.5 - 1e-6)
        for p in pl["pieces"]:
            if p["part"] != "outro":  # the replay of the drop kill is footage used again on purpose
                for a, b in ([38.0, 50.0], [88.0, 90.5]):
                    self.assertFalse(min(b, p["src"]["end"]) > max(a, p["src"]["start"]), f"posted footage in {p}")

    def test_swap_of_the_build_up_is_refused(self):
        i = next(i for i, p in enumerate(self.pl["pieces"]) if p.get("near") == "build-up")
        with self.assertRaisesRegex(bd.ClipError, "build-up of the best streak"):
            bd.retake(self.pl, "swap", self.doc, piece=i + 1)

    def test_a_retake_is_never_refused_for_few_kills(self):
        """D513 review: the retake of an own-kill plan passes the kill check and reaches the render step
        (_make_locked, stubbed: no music, probe or render runs) with the retake it was given."""
        from unittest import mock  # noqa: PLC0415
        calls = []

        def stub(res, *a, **kw):
            calls.append(kw.get("retake"))
            res.update(status="stub: render step reached", reason=None)
        retake = {"plan": self.pl, "op": "another-take", "music": None}
        with tempfile.TemporaryDirectory() as td, mock.patch.object(bd, "_make_locked", stub):
            doc = own_doc([{"start": 0.0, "mode": "mp", "ownKillTimes": [10.0, 30.0]}])
            self.assertIsNotNone(bd.few_kills(doc, bd.load_config()), "the doc alone is too few kills")
            res = bd.make(os.path.join(td, "none.mkv"), doc, os.path.join(td, "B1"), td, "ffmpeg-not-run", [], [],
                          live=lambda: False, lock_dir=td, retake=retake)
        self.assertEqual(res["status"], "stub: render step reached", res["reason"])
        self.assertEqual(calls, [retake], "the render step ran once, with the retake")

    def test_a_retake_of_a_plan_from_before_own_kills_gets_the_kill_check(self):
        """Review 2026-12-11: a plan saved before fix C (no ownKills, maybe built on false medals) is never
        re-published from fewer than minKills verified own kills."""
        old = {k: v for k, v in self.pl.items() if k != "ownKills"}
        with tempfile.TemporaryDirectory() as td:
            doc = own_doc([{"start": 0.0, "mode": "mp", "ownKillTimes": [10.0, 30.0]}])
            res = bd.make(os.path.join(td, "none.mkv"), doc, os.path.join(td, "B1"), td, "ffmpeg-not-run", [], [],
                          live=lambda: False, lock_dir=td, retake={"plan": old, "op": "slower-intro", "music": None})
            self.assertEqual(res["status"], bd.FEW_KILLS)
            self.assertFalse(os.path.exists(os.path.join(td, "B1")), "nothing written")

    def test_without_own_kills_the_plan_is_as_before(self):
        pl = bd.plan(moments_doc(), smap(), max_sec=60)
        self.assertNotIn("ownKills", pl)
        self.assertTrue(any(p.get("anchor") and p["anchor"]["kind"] != "kill" for p in pl["pieces"]))


class FewKillsTests(unittest.TestCase):
    def test_reason(self):
        cfg = bd.load_config()
        self.assertEqual(cfg["ownKills"]["minKills"], 4)
        three = own_doc([{"start": 0.0, "mode": "mp", "ownKillTimes": [10.0, 30.0, 50.0]}])
        self.assertEqual(bd.few_kills(three, cfg),
                         "only 3 own kills found in this recording; a BeatDrop needs at least 4")
        one = own_doc([{"start": 0.0, "mode": "mp", "ownKillTimes": [10.0]}])
        self.assertIn("only 1 own kill found", bd.few_kills(one, cfg))
        self.assertIsNone(bd.few_kills(own_doc(), cfg))
        self.assertIsNone(bd.few_kills(moments_doc(), cfg), "older callers (no ownKills) are not checked")
        why = dict(moments_doc(), ownKills=[], ownKillsWhy="your kills could not be read (no detector pass)")
        self.assertEqual(bd.few_kills(why, cfg), "your kills could not be read (no detector pass); a BeatDrop needs "
                                                 "at least 4 of your own kills")

    def test_make_writes_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            wd = os.path.join(td, "B1")
            doc = own_doc([{"start": 0.0, "mode": "mp", "ownKillTimes": [10.0, 30.0]}])
            res = bd.make(os.path.join(td, "none.mkv"), doc, wd, td, "ffmpeg-not-run", [], [], live=lambda: False,
                          lock_dir=td)
            self.assertEqual(res["status"], bd.FEW_KILLS)
            self.assertIn("only 2 own kills", res["reason"])
            self.assertIsNone(res["file"])
            self.assertFalse(os.path.exists(wd))


if __name__ == "__main__":
    unittest.main()
