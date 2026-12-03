# SPDX-License-Identifier: GPL-3.0-or-later
"""Pack skip-match rules (D476, data/games/codm/match-reels.json skipMatches): Battle Royale on Krai is skipped for
clips, live saves and reels. A rule applies only when mode and map were both read. Synthetic matches, no names."""
import os
import sys
import unittest
from datetime import datetime

_REPO = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
sys.path.insert(0, os.path.join(_REPO, "services", "clip"))

import game_pack  # noqa: E402
import match_gate as mg  # noqa: E402

PACK = game_pack.load_pack(os.path.join(_REPO, "data", "games", "codm"))
SKIPS = mg.skip_rules(PACK)
GATE_ON = {"top3": True, "minKills": None}


def match(mode="battle royale", map_="KRAI", rank=1, end=True, index=1):
    return {"index": index, "start": 0.0, "end": 100.0, "endSeen": end, "gameMode": mode, "map": map_,
            "ownRank": rank, "top3Seen": True, "ownKills": 5, "killsSource": "hud", "result": "VICTORY",
            "resultConfirmed": True, "startUtc": "2026-12-03T10:00:00Z", "endUtc": "2026-12-03T10:01:40Z"}


def parse_iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


class SkipRules(unittest.TestCase):
    def test_pack_rule_and_map_read(self):
        self.assertEqual([r["id"] for r in SKIPS], ["br-krai"])
        stats = PACK["detectors"]
        s2 = next(d for d in stats if d["id"] == "S2")
        self.assertIn("KRAI", s2["stats"]["mapNames"])

    def test_br_krai_skipped_even_in_top3_and_gate_off(self):
        for gate in (GATE_ON, {"top3": False, "minKills": None}):
            g = dict(gate, skipMatches=SKIPS)
            ok, why = mg.decide(match(rank=1), g)
            self.assertFalse(ok)
            self.assertEqual(why, "skipped: Battle Royale on Krai (mostly bots) (pack rule br-krai)")

    def test_skipped_even_without_end_screen(self):
        ok, _ = mg.decide(match(end=False), dict(GATE_ON, skipMatches=SKIPS))
        self.assertFalse(ok)

    def test_verdansk_unchanged(self):
        g = dict(GATE_ON, skipMatches=SKIPS)
        self.assertEqual(mg.decide(match(map_="VERDANSK"), g), mg.decide(match(map_="VERDANSK"), GATE_ON))
        self.assertTrue(mg.decide(match(map_="VERDANSK", rank=1), g)[0])

    def test_unread_map_or_mode_not_skipped(self):
        g = dict(GATE_ON, skipMatches=SKIPS)
        self.assertTrue(mg.decide(match(map_=None), g)[0])
        self.assertTrue(mg.decide(match(mode=None), g)[0])

    def test_other_mode_on_krai_unchanged(self):
        g = dict(GATE_ON, skipMatches=SKIPS)
        self.assertTrue(mg.decide(match(mode="hardpoint"), g)[0])

    def test_no_skip_rules_identical(self):
        m = match()
        self.assertEqual(mg.decide(m, GATE_ON), (True, "in the top 3 (#1)"))
        self.assertIs(mg.gate_with_skips(GATE_ON, {}), GATE_ON)
        self.assertEqual(mg.gate_with_skips(GATE_ON, PACK)["skipMatches"], SKIPS)

    def test_saves_dropped_in_skipped_match(self):
        rows = [{"at": "2026-12-03T10:00:50Z", "startBack": 0, "endBack": 0}]
        kept, dropped = mg.gate_saves(rows, [match()], dict(GATE_ON, skipMatches=SKIPS), parse_iso)
        self.assertEqual(kept, [])
        self.assertIn("pack rule br-krai", dropped[0]["reason"])
        kept, _ = mg.gate_saves(rows, [match(map_="VERDANSK")], dict(GATE_ON, skipMatches=SKIPS), parse_iso)
        self.assertEqual(len(kept), 1)

    def test_candidates_dropped(self):
        ms = [match()]
        cands = [{"id": "c1", "anchor": 50.0}]
        kept, dropped = mg.gate_candidates(cands, ms, dict(GATE_ON, skipMatches=SKIPS))
        self.assertEqual(kept, [])
        self.assertFalse(ms[0]["passed"])

    def test_reel_no_reel_on_skipped_match(self):
        rules = mg.reel_rules(PACK)
        d = mg.reel_decide(match(), rules, SKIPS)
        self.assertFalse(d["qualifies"])
        self.assertIn("pack rule br-krai", d["reason"])
        self.assertEqual(mg.reel_decide(match(map_="VERDANSK"), rules, SKIPS), mg.reel_decide(match(map_="VERDANSK"), rules))


if __name__ == "__main__":
    unittest.main()
