# SPDX-License-Identifier: GPL-3.0-or-later
"""Unit tests for custom save folders in services/clip:
--publish-beatdrop, --publish-long, and custom replay_dir in drop_used_saves / live-review."""
import argparse
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import beatdrop as real_bd  # noqa: E402
import clip_publish as pub  # noqa: E402
import clipper  # noqa: E402


class ParserTests(unittest.TestCase):
    def test_publish_long_and_beatdrop_flags(self):
        parser = clipper.build_parser()
        bd_default = parser.parse_args(["beatdrop", "--out", "o", "--recording", "r.mkv", "--publish", "P"])
        self.assertIsNone(bd_default.publish_beatdrop)

        bd_custom = parser.parse_args(["beatdrop", "--out", "o", "--recording", "r.mkv", "--publish", "P", "--publish-beatdrop", "BD"])
        self.assertEqual(bd_custom.publish_beatdrop, os.path.abspath("BD"))

        for cmd_argv in [
            ["run", "--recording", "r.mkv", "--out", "o", "--publish", "P", "--publish-long", "L"],
            ["long", "--recording", "r.mkv", "--out", "o", "--publish", "P", "--publish-long", "L"],
            ["live-review", "--saves", "s", "--out", "o", "--publish", "P", "--publish-long", "L"],
        ]:
            parsed = parser.parse_args(cmd_argv)
            self.assertEqual(parsed.publish_long, os.path.abspath("L"), cmd_argv[0])

        run_default = parser.parse_args(["run", "--recording", "r.mkv", "--out", "o", "--publish", "P"])
        self.assertIsNone(run_default.publish_long)


class ReplayCleanupTests(unittest.TestCase):
    def test_is_replay_save_and_drop_used_saves_custom_replay_dir(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            custom_rep = os.path.join(tmp_dir, "fast-replays")
            other_dir = os.path.join(tmp_dir, "recordings")
            std_rep = os.path.join(other_dir, "replay")
            os.makedirs(custom_rep, exist_ok=True)
            os.makedirs(std_rep, exist_ok=True)

            rep_file = os.path.join(custom_rep, "replay-H-20261208-120000.mkv")
            outside_file = os.path.join(other_dir, "rec-20261208-120000.mkv")
            std_file = os.path.join(std_rep, "replay-H-20261208-120000.mkv")
            for fpath in (rep_file, outside_file, std_file):
                with open(fpath, "wb") as handle:
                    handle.write(b"data")

            self.assertTrue(pub.is_replay_save(std_file))
            self.assertFalse(pub.is_replay_save(rep_file))
            self.assertTrue(pub.is_replay_save(rep_file, replay_dir=custom_rep))
            self.assertFalse(pub.is_replay_save(outside_file, replay_dir=custom_rep))

            deleted = pub.drop_used_saves([rep_file, outside_file], replay_dir=custom_rep)
            self.assertEqual(deleted, [rep_file])
            self.assertFalse(os.path.exists(rep_file))
            self.assertTrue(os.path.exists(outside_file))


class PublishTargetRoutingTests(unittest.TestCase):
    def test_long_video_steps_uses_publish_long_else_publish(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            out_dir = os.path.join(tmp_dir, "run")
            long_dir = os.path.join(out_dir, "long")
            work_dir = os.path.join(long_dir, "clips", "L1")
            os.makedirs(work_dir, exist_ok=True)
            with open(os.path.join(out_dir, "detector-hits.jsonl"), "w", encoding="utf-8") as fh:
                fh.write("{}\n")
            with open(os.path.join(out_dir, "detect-summary.json"), "w", encoding="utf-8") as fh:
                fh.write('{"recording": "match-h.mkv"}')
            rec_path = os.path.join(tmp_dir, "match-h.mkv")
            with open(rec_path, "wb") as fh:
                fh.write(b"rec")
            with open(os.path.join(work_dir, "long-highlights.mp4"), "wb") as fh:
                fh.write(b"mp4")

            fake_lv = mock.MagicMock()
            fake_lv.FLAG = "long-highlights-video"
            fake_lv.CLIP_ID = "L1"
            fake_lv.LAYOUT = "canvas"
            fake_lv.FILE = "long-highlights.mp4"
            fake_lv.TOOL = "clipper.long"
            fake_lv.SUBDIR = "long"
            fake_lv.PARTS_DIR = "parts"
            fake_lv.on.return_value = True
            fake_lv.load_config.return_value = {"frame": {"width": 1920, "height": 1080, "fps": 60}, "batchPieces": 4, "maxSec": 1200}
            fake_lv.transition.return_value = {"kind": "fade", "xfade": "fade", "ms": 250}
            fake_lv.plan.return_value = {
                "status": "planned", "moments": 2, "seconds": 600.0,
                "segments": [{"start": 10.0, "end": 310.0, "score": 1.0, "kills": 2}], "dropped": 0,
            }
            fake_lv.plan_ramps.return_value = [{"start": 10.0, "end": 310.0, "score": 1.0, "kills": 2}]
            fake_lv.batches.return_value = [[{"start": 10.0, "end": 310.0}]]
            fake_lv.render.return_value = (True, 600.0, None)
            fake_lv.duration_ok.return_value = True
            fake_lv.over_cap.return_value = False

            fake_ltheme = mock.MagicMock()
            fake_ltheme.active.return_value = None
            fake_lt = mock.MagicMock()
            fake_lt.context.return_value = None
            fake_lt.merge_info.return_value = {"captions": {"status": "off"}, "chapters": 0, "cardStyles": [], "callouts": 0, "paths": 0}
            fake_dp = mock.MagicMock()
            fake_dp.HITS = "detector-hits.jsonl"
            fake_dp.SUMMARY = "detect-summary.json"

            seen = []

            def fake_pub(sub_ns, scope_out, **kwargs):
                seen.append((sub_ns.publish, scope_out, kwargs.get("run_name")))
                return ["pub.mp4"]

            with mock.patch.dict(sys.modules, {"long_theme": fake_ltheme, "long_teaching": fake_lt, "detector_pass": fake_dp}), \
                 mock.patch.object(clipper, "_tools", return_value=("ffmpeg", "ffprobe")), \
                 mock.patch.object(clipper, "media_info", return_value={"width": 1920, "height": 1080, "fps": 60, "duration": 900.0, "has_audio": True, "audio_tracks": 1}), \
                 mock.patch.object(clipper.sig, "read_hits", return_value=([], {})), \
                 mock.patch.object(clipper, "load_config", return_value={"audioFadeMs": 200}), \
                 mock.patch.object(clipper, "_reel_matches", return_value=([], {})), \
                 mock.patch.object(clipper, "_footage_view", return_value=None), \
                 mock.patch.object(clipper, "_footage_record"), \
                 mock.patch.object(clipper.rreal, "for_render", return_value=(None, None, None)), \
                 mock.patch.object(clipper, "_loud_plan", return_value=(0.0, {})), \
                 mock.patch.object(clipper, "_loud_check", side_effect=lambda _ff, _f, rec, _w: rec), \
                 mock.patch.object(clipper.val, "validate_file", return_value={"ok": True, "issues": [], "facts": {"duration": 600.0}}), \
                 mock.patch.object(clipper.rnd, "pick_encoder", return_value="libopenh264"), \
                 mock.patch.object(clipper, "_publish", side_effect=fake_pub):
                args_custom = argparse.Namespace(
                    out=out_dir, recording=rec_path, publish=os.path.join(tmp_dir, "clips"),
                    publish_long=os.path.join(tmp_dir, "long-out"), data_dir=tmp_dir,
                    ranking=None, threads=1, encoder="libx264", no_captions=True, whisper_bin=None, whisper_model=None, targets=None,
                )
                status1 = clipper._long_video_steps(args_custom, fake_lv, long_dir)
                self.assertEqual(status1["status"], "made", status1)
                self.assertEqual(seen[-1][0], os.path.join(tmp_dir, "long-out"))

                args_fallback = argparse.Namespace(**{**vars(args_custom), "publish_long": None})
                status2 = clipper._long_video_steps(args_fallback, fake_lv, long_dir)
                self.assertEqual(status2["status"], "made", status2)
                self.assertEqual(seen[-1][0], os.path.join(tmp_dir, "clips"))

    def test_beatdrop_uses_publish_beatdrop_else_publish(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            out_dir = os.path.join(tmp_dir, "run")
            bd_work = os.path.join(out_dir, "beatdrop", "clips", "B1")
            os.makedirs(bd_work, exist_ok=True)
            mom_path = os.path.join(out_dir, "moments.json")
            with open(mom_path, "w", encoding="utf-8") as fh:
                fh.write("{}")
            rec_path = os.path.join(tmp_dir, "rec.mkv")
            with open(rec_path, "wb") as fh:
                fh.write(b"rec")
            vid_path = os.path.join(bd_work, "beatdrop-h.mp4")
            with open(vid_path, "wb") as fh:
                fh.write(b"mp4")

            res_doc = {
                "status": "ok",
                "file": "beatdrop-h.mp4",
                "v": None,
                "plan": {"total": 10.0, "stats": {"pieces": 2, "kills": 1}, "song": {"dropAt": 3.0}, "pieces": []},
                "flash": {"peakFlashesPerSecond": 0.5},
                "music": {"source": "none"},
                "summary": ["test"],
            }
            fake_bd_mod = mock.MagicMock()
            fake_bd_mod.FLAG = "beatdrop"
            fake_bd_mod.PLAN = "beatdrop-plan.json"
            fake_bd_mod.STOPPED_ON_AIR = "stopped-on-air"
            fake_bd_mod.NOT_STARTED = "not-started"
            fake_bd_mod.NO_MUSIC = "no-music"
            fake_bd_mod.NotStarted = RuntimeError
            fake_bd_mod.MAKE_STEPS = real_bd.MAKE_STEPS  # D532: cmd_beatdrop reports its real named steps
            fake_bd_mod.load_config.return_value = {"flag": "beatdrop", "version": 1, "status": "ok", "frame": {"width": 1920, "height": 1080, "fps": 60}, "vertical": {"on": False}}
            fake_bd_mod.vertical_source.return_value = None
            fake_bd_mod.make.return_value = res_doc

            seen_pub = []

            def fake_pub(sub_ns, scope_out, **kwargs):
                seen_pub.append((sub_ns.publish, scope_out))
                return ["pub.mp4"]

            with mock.patch.dict(sys.modules, {"beatdrop": fake_bd_mod}), \
                 mock.patch.object(clipper, "flag_on", return_value=True), \
                 mock.patch.object(clipper, "_tools", return_value=("ffmpeg", "ffprobe")), \
                 mock.patch.object(clipper, "media_info", return_value={"width": 1920, "height": 1080, "fps": 60, "duration": 100.0, "has_audio": True}), \
                 mock.patch.object(clipper.rstyle, "on", return_value=False), \
                 mock.patch.object(clipper.rnd, "pick_encoder", return_value="libopenh264"), \
                 mock.patch.object(clipper, "g_recording", return_value=None), \
                 mock.patch.object(clipper, "pick_h_source", side_effect=lambda r, *_args: (r, {"h": "stream", "file": os.path.basename(r), "reason": "test"})), \
                 mock.patch.object(clipper, "v_recording", return_value=None), \
                 mock.patch.object(clipper, "load_config", return_value={}), \
                 mock.patch.object(clipper, "_footage_view", return_value=None), \
                 mock.patch.object(clipper, "cmd_validate", return_value=0) as val_mock, \
                 mock.patch.object(clipper, "_publish", side_effect=fake_pub):
                args_bd = argparse.Namespace(
                    data_dir=tmp_dir, out=out_dir, recording=rec_path, v_recording=None, g_recording=None,
                    moments=mom_path, layouts_file=None, profile=None, max_sec=None, width=None, height=None,
                    encoder="libx264", publish=os.path.join(tmp_dir, "clips"),
                    publish_beatdrop=os.path.join(tmp_dir, "beatdrop-out"),
                    retake=None, piece=None,
                )
                rc = clipper.cmd_beatdrop(args_bd)
                self.assertEqual(rc, 0)
                self.assertEqual(seen_pub[-1][0], os.path.join(tmp_dir, "beatdrop-out"))
                self.assertEqual(val_mock.call_args[0][0].publish, os.path.join(tmp_dir, "beatdrop-out"))

                args_def = argparse.Namespace(**{**vars(args_bd), "publish_beatdrop": None})
                rc2 = clipper.cmd_beatdrop(args_def)
                self.assertEqual(rc2, 0)
                self.assertEqual(seen_pub[-1][0], os.path.join(tmp_dir, "clips"))


if __name__ == "__main__":
    unittest.main()
