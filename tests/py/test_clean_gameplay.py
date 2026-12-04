# SPDX-License-Identifier: GPL-3.0-or-later
"""D413 item 1, clean gameplay recording, clip side (services/clip/clipper.py): the clean file of a session is found
next to its H recording by the host's name (g_name / g_recording), and an H montage cuts from it only when it fits
(video, the H recording's shape, as long as the H recording), else from the H recording, with the reason (render.json
"source"). Names and numbers only: no footage."""

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO, "services", "clip"))

import clipper  # noqa: E402

H = {"width": 1920, "height": 1080, "duration": 600.0}
SYNC = {"kind": "ujwalam-clean-gameplay-sync", "offsetSec": 0.0}


class CleanGameplayNames(unittest.TestCase):
    def test_host_names(self):
        self.assertEqual(clipper.g_name("alpha-20261204-200000.mkv"), "alpha-g-20261204-200000.mkv")
        self.assertEqual(clipper.g_name("practice-h-20261204-200000.mkv"), "practice-g-20261204-200000.mkv")
        for n in ("alpha-v-20261204-200000.mkv", "alpha-g-20261204-200000.mkv", "practice.mkv", "clip.mp4"):
            self.assertIsNone(clipper.g_name(n), n)

    def test_sibling_found_only_when_it_exists(self):
        with tempfile.TemporaryDirectory() as d:
            h = os.path.join(d, "alpha-20261204-200000.mkv")
            open(h, "wb").close()
            self.assertIsNone(clipper.g_recording(h))
            g = os.path.join(d, "alpha-g-20261204-200000.mkv")
            open(g, "wb").close()
            self.assertEqual(clipper.g_recording(h), g)
            self.assertIsNone(clipper.g_recording(h, os.path.join(d, "missing.mkv")), "a given file must exist")
            self.assertEqual(clipper.g_recording(h, h), h, "a given file wins")


class CleanGameplayPick(unittest.TestCase):
    def pick(self, g_path, g_info, sync=SYNC, h=H):
        return clipper.pick_h_source("/r/alpha-20261204-200000.mkv", h, g_path, g_info, sync)

    def test_prefers_the_clean_file_when_it_fits(self):
        p, s = self.pick("/r/alpha-g-20261204-200000.mkv", {"width": 1920, "height": 1080, "duration": 599.9})
        self.assertEqual(p, "/r/alpha-g-20261204-200000.mkv")
        self.assertEqual(s, {"h": "clean", "file": "alpha-g-20261204-200000.mkv", "reason": "the game alone, no overlays",
                             "offsetSec": 0.0})

    def test_falls_back_to_the_h_recording_with_the_reason(self):
        g = "/r/alpha-g-20261204-200000.mkv"
        for g_path, g_info, why in [
            (None, None, "no clean gameplay recording"),
            (g, OSError("unreadable"), "cannot be read"),
            (g, {"width": 0, "height": 0, "duration": 600.0}, "has no video"),
            (g, {"width": 1080, "height": 1920, "duration": 600.0}, "is 1080x1920"),
            (g, {"width": 1920, "height": 1080, "duration": 590.0}, "is shorter"),
        ]:
            p, s = self.pick(g_path, g_info)
            self.assertEqual(p, "/r/alpha-20261204-200000.mkv", why)
            self.assertEqual((s["h"], s["file"]), ("stream", "alpha-20261204-200000.mkv"))
            self.assertIn(why, s["reason"])
        G = {"width": 1920, "height": 1080, "duration": 600.0}
        for sync, why in [(None, "no time-base file"), (FileNotFoundError("x"), "no time-base file"),
                          (dict(SYNC, offsetSec=3.5), "time base is +3.50 s"), (dict(SYNC, offsetSec=-2.6), "time base is -2.60 s")]:
            p, s = self.pick(g, G, sync)
            self.assertEqual(p, "/r/alpha-20261204-200000.mkv", why)
            self.assertEqual((s["h"], s["file"]), ("stream", "alpha-20261204-200000.mkv"))
            self.assertIn(why, s["reason"])

    def test_a_late_clean_start_is_usable(self):
        """Third review 2: the host starts the clean file up to 1.5 s after H when the studio was busy (plus its
        encoder start): offsets down to -2.5 s keep the clean file; the reason names the usable range."""
        g = "/r/alpha-g-20261204-200000.mkv"
        G = {"width": 1920, "height": 1080, "duration": 598.0}
        p, s = self.pick(g, G, dict(SYNC, offsetSec=-2.0))
        self.assertEqual((p, s["h"], s["offsetSec"]), (g, "clean", -2.0))
        p, s = self.pick(g, G, dict(SYNC, offsetSec=-2.6))
        self.assertEqual(s["h"], "stream")
        self.assertIn("usable -2.5..+3.0 s", s["reason"])

    def test_offset_from_the_sync_file_and_the_start_times(self):
        """review H3: the seconds to add to an H time = the host's measured gap + H's container start - G's; the clean
        file must also cover the H recording shifted by it."""
        g = "/r/alpha-g-20261204-200000.mkv"
        p, s = self.pick(g, {"width": 1920, "height": 1080, "duration": 602.0, "start": 0.02},
                         dict(SYNC, offsetSec=1.25), dict(H, start=0.05))
        self.assertEqual((p, s["h"]), (g, "clean"))
        self.assertAlmostEqual(s["offsetSec"], 1.28, places=4)
        p, s = self.pick(g, {"width": 1920, "height": 1080, "duration": 599.0}, dict(SYNC, offsetSec=2.0))
        self.assertEqual(s["h"], "stream", "599 s does not cover 600 s shifted by 2 s")
        self.assertIn("is shorter", s["reason"])

    def test_sync_file_next_to_the_clean_file(self):
        with tempfile.TemporaryDirectory() as d:
            g = os.path.join(d, "alpha-g-20261204-200000.mkv")
            self.assertEqual(clipper.g_sync_path(g), os.path.join(d, "alpha-g-20261204-200000.sync.json"))
            h = os.path.join(d, "alpha-20261204-200000.mkv")
            self.assertIsInstance(clipper.read_g_sync(g, h), Exception, "missing")
            with open(clipper.g_sync_path(g), "w", encoding="utf-8") as f:
                f.write('{"kind": "other", "offsetSec": 1}')
            self.assertIsInstance(clipper.read_g_sync(g, h), Exception, "not ours")
            with open(clipper.g_sync_path(g), "w", encoding="utf-8") as f:
                json.dump({"kind": "ujwalam-clean-gameplay-sync", "version": 1, "offsetSec": 0.75,
                           "h": {"file": "alpha-20261204-200000.mkv"}, "g": {"file": "alpha-g-20261204-200000.mkv"}}, f)
            self.assertEqual(clipper.read_g_sync(g, h)["offsetSec"], 0.75)
            # final review L-c: a sync file about another H recording (or another clean file) is not used
            other = clipper.read_g_sync(g, os.path.join(d, "alpha-20261204-210000.mkv"))
            self.assertIsInstance(other, Exception)
            self.assertIn("not alpha-20261204-210000.mkv", str(other))
            with open(clipper.g_sync_path(g), "w", encoding="utf-8") as f:
                json.dump({"kind": "ujwalam-clean-gameplay-sync", "version": 1, "offsetSec": 0.75,
                           "h": {"file": "alpha-20261204-200000.mkv"}, "g": {"file": "beta-g-20261204-200000.mkv"}}, f)
            self.assertIsInstance(clipper.read_g_sync(g, h), Exception, "another clean file's")
            with open(clipper.g_sync_path(g), "w", encoding="utf-8") as f:
                f.write('{"kind": "ujwalam-clean-gameplay-sync", "version": 1, "offsetSec": 0.75}')
            self.assertIsInstance(clipper.read_g_sync(g, h), Exception, "no file names")
            # with the fallback: the H recording is used
            p, s = self.pick(g, {"width": 1920, "height": 1080, "duration": 600.0}, other)
            self.assertEqual(s["h"], "stream")

    def test_shift_src_keeps_the_plan_in_h_time(self):
        import beatdrop  # noqa: PLC0415
        pl = {"pieces": [{"src": {"start": 0.2, "end": 1.2}, "speed": 1}, {"src": {"start": 10.0, "end": 11.5}}],
              "slots": {"title": None}, "effects": []}
        sh = beatdrop.shift_src(pl, 0.5)
        self.assertEqual([p["src"] for p in sh["pieces"]], [{"start": 0.7, "end": 1.7}, {"start": 10.5, "end": 12.0}])
        self.assertEqual(pl["pieces"][0]["src"], {"start": 0.2, "end": 1.2}, "the plan itself is unchanged")
        self.assertIs(sh["slots"], pl["slots"]); self.assertIs(sh["log"], pl["log"])
        neg = beatdrop.shift_src(pl, -0.5)
        self.assertEqual(neg["pieces"][0]["src"], {"start": 0.0, "end": 1.0}, "never before the file start, same length")
        self.assertIs(beatdrop.shift_src(pl, 0), pl)

    def test_a_piece_before_the_clean_start_uses_the_h_recording(self):
        """Final review L-b: the clean file started 0.5 s after H (offset -0.5 s); a piece at 0.2 s in H time has no
        clean footage for its start, so the whole render uses the H recording (never footage pinned to 0)."""
        import beatdrop  # noqa: PLC0415
        pl = {"pieces": [{"src": {"start": 0.2, "end": 1.2}}, {"src": {"start": 10.0, "end": 11.5}}]}
        self.assertIsNone(beatdrop.clean_misfit(pl, 0.5))
        self.assertIsNone(beatdrop.clean_misfit(pl, -0.2), "exactly at the clean file's start is fine")
        why = beatdrop.clean_misfit(pl, -0.5)
        self.assertIn("the H recording is used", why)
        self.assertIsNone(beatdrop.clean_misfit({"pieces": pl["pieces"][1:]}, -2.5), "later pieces fit")

    def test_same_shape_at_another_size_is_fine(self):
        p, s = self.pick("/r/alpha-g-20261204-200000.mkv", {"width": 2560, "height": 1440, "duration": 600.0})
        self.assertEqual(s["h"], "clean")


if __name__ == "__main__":
    unittest.main()
