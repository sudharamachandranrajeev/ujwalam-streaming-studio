# SPDX-License-Identifier: GPL-3.0-or-later
"""Fix D (user 2026-12-10, D513: crop and scale, no blur fill): the clean gameplay recording's black bars.

The clean file holds the game picture unscaled in the middle of a 1920x1080 frame (measured 2026-12-10: bars 176 px
left and right). Synthetic grey frames only (no footage, no render): the bar finder, the 16:9 crop of the picture, the
H render graph and the title tracker's decode using the same crop."""

import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO, "services", "clip"))

import beatdrop as bd  # noqa: E402
import clip_render as crnd  # noqa: E402

try:
    import numpy  # noqa: F401
    HAVE_NP = True
except ImportError:
    HAVE_NP = False

W, H = 480, 270


def frame(left=44, right=44, top=0, bottom=0, level=120):
    """A grey W x H frame: black bars of the given widths, the picture at `level` with a little texture."""
    out = bytearray(W * H)
    for y in range(top, H - bottom):
        for x in range(left, W - right):
            out[y * W + x] = level + (x * 7 + y * 3) % 40
    return bytes(out)


class BarsTests(unittest.TestCase):
    def test_pillar_bars_found(self):
        box = bd.bars_box([frame(), frame(level=60)], W, H, 1920, 1080)
        self.assertEqual(box, [176, 0, 1568, 1080])

    def test_no_bars_dark_scene_or_one_dark_side_is_none(self):
        self.assertIsNone(bd.bars_box([frame(0, 0)], W, H, 1920, 1080))
        self.assertIsNone(bd.bars_box([bytes(W * H)], W, H, 1920, 1080), "an all-dark frame is not a bar")
        self.assertIsNone(bd.bars_box([frame(60, 0)], W, H, 1920, 1080), "a dark side alone is no bar")
        self.assertIsNone(bd.bars_box([frame(4, 4)], W, H, 1920, 1080), "under minBarFrac")
        self.assertIsNone(bd.bars_box([], W, H, 1920, 1080))

    def test_a_bright_frame_in_a_bar_column_means_no_bar_there(self):
        # a column is a bar only when it is dark on every sampled frame
        self.assertIsNone(bd.bars_box([frame(), frame(0, 0)], W, H, 1920, 1080))

    def test_letterbox_rows_found(self):
        self.assertEqual(bd.bars_box([frame(0, 0, 30, 30)], W, H, 1920, 1080), [0, 120, 1920, 840])


class CropTests(unittest.TestCase):
    def test_measured_clean_picture_fills_16_9(self):
        self.assertEqual(crnd.fill_crop([176, 0, 1568, 1080], 1920, 1080), (1568, 882, 176, 98))
        self.assertEqual(crnd.fill_crop([176, 0, 1568, 1080], 1920, 1080, 0.0), (1568, 882, 176, 0))
        self.assertEqual(crnd.fill_crop([176, 0, 1568, 1080], 1920, 1080, 1.0), (1568, 882, 176, 198))

    def test_wider_picture_loses_columns(self):
        self.assertEqual(crnd.fill_crop([0, 120, 1920, 840], 1920, 1080), (1492, 840, 214, 120))

    def test_layout_graph_crops_then_scales(self):
        g = crnd.layout_graph({"kind": "fill-crop", "box": [176, 0, 1568, 1080], "centerY": 0.5}, 1920, 1080, 1920, 1080)
        self.assertEqual(g, "[0:v]crop=1568:882:176:98,scale=1920:1080:flags=lanczos,setsar=1[vout]")
        self.assertNotIn("pad=", g)
        self.assertNotIn("gblur", g, "no blur fill (user 2026-12-10)")


class CleanFillTests(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, HERE)
        import test_beatdrop_own_kills as ok  # noqa: PLC0415
        self.pl = bd.plan(ok.own_doc(), ok.smap(), max_sec=60)
        self.cfg = bd.load_config()
        self.frame = dict(self.cfg["frame"])
        self._pb = bd.picture_box

    def tearDown(self):
        bd.picture_box = self._pb

    def test_config_is_on_and_centred(self):
        cf = self.cfg["cleanFill"]
        self.assertTrue(cf["on"])
        self.assertEqual(cf["centerY"], 0.5)

    def test_layout_and_record(self):
        seen = {}

        def fake(ffmpeg, src, times, size, wd, cfg, stop=None):
            seen.update(times=times, size=size)
            return [176, 0, 1568, 1080]
        bd.picture_box = fake
        layout, rec = bd.clean_fill(self.pl, "ffmpeg", "g.mkv", (1920, 1080), "wd", self.cfg, self.frame)
        self.assertEqual(rec, {"box": [176, 0, 1568, 1080], "crop": [1568, 882, 176, 98], "centerY": 0.5})
        self.assertEqual(layout["layout"]["kind"], "fill-crop")
        self.assertEqual(len(seen["times"]), 5)
        argv = bd.render_argv(self.pl, "ffmpeg", "g.mkv", self.frame, ["-c:v", "x"], ["-c:a", "aac"], None, "o.mp4",
                              fx=False, layout=layout)
        graph = argv[argv.index("-filter_complex") + 1]
        self.assertIn("crop=1568:882:176:98,scale=1920:1080", graph)
        self.assertNotIn("force_original_aspect_ratio=decrease", graph, "no piece is padded")

    def test_no_bars_off_or_no_size_changes_nothing(self):
        bd.picture_box = lambda *a, **k: None
        self.assertEqual(bd.clean_fill(self.pl, "ffmpeg", "g.mkv", (1920, 1080), "wd", self.cfg, self.frame),
                         (None, None))
        bd.picture_box = lambda *a, **k: [176, 0, 1568, 1080]
        off = dict(self.cfg, cleanFill=dict(self.cfg["cleanFill"], on=False))
        self.assertEqual(bd.clean_fill(self.pl, "ffmpeg", "g.mkv", (1920, 1080), "wd", off, self.frame), (None, None))
        self.assertEqual(bd.clean_fill(self.pl, "ffmpeg", "g.mkv", None, "wd", self.cfg, self.frame), (None, None))

    @unittest.skipUnless(HAVE_NP, "numpy missing (use the project venv)")
    def test_title_tracking_decodes_the_same_crop(self):
        import beatdrop_titles as bt  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        got = {}

        class R:
            returncode, stderr = 1, "x"

        def fake_run(argv, **kw):
            got["argv"] = argv
            return R()
        old = cc.run_tool
        cc.run_tool = fake_run
        try:
            with self.assertRaises(cc.ClipError):
                bt.decode_piece("ffmpeg", "g.mkv", self.pl["pieces"][0], 10, (64, 36), ".", crop=(1568, 882, 176, 98))
        finally:
            cc.run_tool = old
        vf = got["argv"][got["argv"].index("-vf") + 1]
        self.assertTrue(vf.startswith("crop=1568:882:176:98,scale=64:36"), vf)


if __name__ == "__main__":
    unittest.main()
