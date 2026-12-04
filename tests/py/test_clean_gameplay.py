# SPDX-License-Identifier: GPL-3.0-or-later
"""D413 item 1, clean gameplay recording, clip side (services/clip/clipper.py): the clean file of a session is found
next to its H recording by the host's name (g_name / g_recording), and an H montage cuts from it only when it fits
(video, the H recording's shape, as long as the H recording), else from the H recording, with the reason (render.json
"source"). Names and numbers only: no footage."""

import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO, "services", "clip"))

import clipper  # noqa: E402

H = {"width": 1920, "height": 1080, "duration": 600.0}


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
    def pick(self, g_path, g_info):
        return clipper.pick_h_source("/r/alpha-20261204-200000.mkv", H, g_path, g_info)

    def test_prefers_the_clean_file_when_it_fits(self):
        p, s = self.pick("/r/alpha-g-20261204-200000.mkv", {"width": 1920, "height": 1080, "duration": 599.9})
        self.assertEqual(p, "/r/alpha-g-20261204-200000.mkv")
        self.assertEqual(s, {"h": "clean", "file": "alpha-g-20261204-200000.mkv", "reason": "the game alone, no overlays"})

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

    def test_same_shape_at_another_size_is_fine(self):
        p, s = self.pick("/r/alpha-g-20261204-200000.mkv", {"width": 2560, "height": 1440, "duration": 600.0})
        self.assertEqual(s["h"], "clean")


if __name__ == "__main__":
    unittest.main()
