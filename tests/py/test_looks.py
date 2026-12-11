# SPDX-License-Identifier: GPL-3.0-or-later
"""Looks (D517, L0): the Python twin of services/looks/overrides.mjs reads settings.json looks and resolves a look the
same way: merge, clamping to the schema, safe ranges and flash guard, unknown ids, no override = the preset."""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import looks  # noqa: E402

GUARDS = {"maxFlashPerSecond": 3}
FAKE_FN = {"params": {"schema": {"properties": {
    "showMs": {"type": "integer", "minimum": 100, "maximum": 5000}, "flashesPerSec": {"type": "integer", "minimum": 0, "maximum": 10},
    "on": {"type": "boolean"}, "mode": {"enum": ["a", "b"]}, "tint": {"type": "string", "pattern": "^#[0-9A-Fa-f]{6}$"},
    "caption": {"type": "string", "maxLength": 8}, "style": {"$ref": "x.json"}}}, "safeRanges": {"showMs": [200, 3000]}}}
FAKE = {"category": "game-effects", "id": "fake-item", "fn": FAKE_FN,
        "preset": {"params": {"showMs": 1000, "flashesPerSec": 8, "on": True, "mode": "a", "tint": "#112233", "caption": "HI"}}}


class Resolve(unittest.TestCase):
    def test_controls_match_node(self):
        self.assertEqual([(c["key"], c["kind"]) for c in looks.schema_controls(FAKE_FN)],
                         [("showMs", "number"), ("flashesPerSec", "number"), ("on", "boolean"), ("mode", "enum"), ("tint", "colour"), ("caption", "string")])

    def test_merge_and_clamp(self):
        lk = {"game-effects": {"fake-item": {"params": {"showMs": 99999, "mode": "zzz", "caption": "GG", "gone": 1}}}}
        r = looks.resolve_look(FAKE, lk, GUARDS)
        self.assertEqual(r["params"]["showMs"], 3000)
        self.assertEqual(r["params"]["mode"], "a")
        self.assertEqual(r["params"]["caption"], "GG")
        self.assertEqual(r["params"]["flashesPerSec"], 3)
        self.assertNotIn("gone", r["params"])
        self.assertEqual(sorted(r["overridden"]), ["caption", "showMs"])

    def test_no_override_is_preset(self):
        self.assertEqual(looks.resolve_look(FAKE, {}, GUARDS)["params"]["showMs"], 1000)

    def test_unknown_ids(self):
        reg = looks.load_registry()
        self.assertIsNone(looks.item_of(reg, "nope", "lfx-kill-slam"))
        self.assertIsNone(looks.item_of(reg, "game-effects", "no-such"))
        self.assertIsNone(looks.item_of(reg, "music", "lfx-kill-slam"))
        self.assertIsNone(looks.resolve_look(None, {}))
        self.assertIsNotNone(looks.item_of(reg, "game-effects", "lfx-kill-slam"))

    def test_reads_settings_file(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
                json.dump({"clips": {}, "looks": {"game-effects": {"lfx-kill-slam": {"params": {"showMs": 2000, "caption": "WOW"}}},
                                                  "bad id!": {}, "x": {"choice": {"mode": "random", "ticked": ["a", 3, "a"]}}}}, f)
            self.assertEqual(looks.read_looks(d)["x"], {"choice": {"mode": "random", "ticked": ["a"]}})
            self.assertNotIn("bad id!", looks.read_looks(d))
            r = looks.look_params(d, "game-effects", "lfx-kill-slam")
            self.assertEqual(r["params"], {"showMs": 2000, "caption": "WOW"})
            self.assertEqual(looks.read_looks(os.path.join(d, "missing")), {})

    def test_choice_per_canvas(self):  # L1: choice-h / choice-v, as overrides.mjs CHOICE_KEY_RE
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
                json.dump({"looks": {"transitions": {"choice-h": {"mode": "random", "ticked": ["fade", "fade"]},
                                                     "choice-toolongscopename12345": {"mode": "fixed", "ticked": []},
                                                     "choicex": {"mode": "fixed", "ticked": []},
                                                     "choice-v\n": {"mode": "fixed", "ticked": []}}}}, f)
            self.assertEqual(looks.read_looks(d), {"transitions": {"choice-h": {"mode": "random", "ticked": ["fade"]}}})

    def test_parity_with_node(self):
        """The shared cases of tests/fixtures/looks-parity.json, as overrides.mjs clampValue treats them."""
        with open(os.path.join(os.path.dirname(__file__), "..", "fixtures", "looks-parity.json"), encoding="utf-8") as f:
            fx = json.load(f)
        for ctl, v, want in fx["cases"]:
            got = looks.clamp_value(fx["controls"][ctl], v, GUARDS)
            self.assertEqual((got, type(got) is bool), (want, type(want) is bool), f"{ctl} {v!r}")

if __name__ == "__main__":
    unittest.main()
