# SPDX-License-Identifier: GPL-3.0-or-later
"""Long-video theme selection, batch continuity and posting provenance at the shared long-job entry point."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clip_loudness as loud  # noqa: E402
import clip_publish  # noqa: E402
import clipper  # noqa: E402
import detector_pass as detector  # noqa: E402
import long_teaching  # noqa: E402
import long_theme  # noqa: E402
import long_video as lv  # noqa: E402
import scene_music  # noqa: E402


class Theme(unittest.TestCase):
    def test_no_override_uses_the_old_path(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertIsNone(long_theme.active(d, {}))
            self.assertEqual(os.listdir(d), [])

    def test_long_job_uses_one_theme_for_the_edit_and_all_audio_passes(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            rec = root / "example.mkv"
            rec.touch()
            out = root / "run"
            out.mkdir()
            (root / cc.LOCAL_FLAGS).write_text(json.dumps({"flags": {long_theme.FLAG: True}}), encoding="utf-8")
            (out / detector.SUMMARY).write_text(json.dumps({"recording": rec.name}), encoding="utf-8")
            hits = [{"t": t, "detector": "M5", "label": "x", "signal": True} for t in (20, 50, 80)]
            (out / detector.HITS).write_text("\n".join(map(json.dumps, hits)), encoding="utf-8")
            a = argparse.Namespace(out=str(out), recording=str(rec), data_dir=d, ranking=None, encoder="libopenh264")
            cfg = dict(lv.load_config(), minSec=2, maxSec=60, batchPieces=2, theme="cyberpunk")
            theme = long_theme.active(d, cfg, rec.name)
            matches, _ = clipper._reel_matches(a, str(out / detector.HITS), 100)
            planned = lv.plan(hits, cc.load_config("ranking"), cc.load_config("montage"), 100,
                              matches, dict(cfg, padSec=theme["padSec"]), theme["transition"])
            expected = planned["seconds"]
            probes, renders, cards, tools = [], [], [], []

            def fake_job(builder, encoder, folder, name, what, progress=None):  # D502: seconds of the part made
                assert progress is None or progress["stage"] == "long", progress
                argv = builder(encoder)
                renders.append(argv)
                cards.append((Path(folder) / "captions.ass").read_text(encoding="utf-8"))
                for x in argv:  # every output: the part, and (2026-12-10) its head and tail frames for the batch join
                    if x.endswith(".part"):
                        (Path(folder) / x).touch()
                return subprocess.CompletedProcess(argv, 0, "", ""), encoder

            def fake_run(argv, cwd, timeout):
                if argv[-1] == "-":
                    probes.append(argv)
                    lufs = -14 if "volume=26.00dB,aresample" in " ".join(argv) else -40
                    return subprocess.CompletedProcess(argv, 0, "", f"Integrated loudness:\n I: {lufs} LUFS\n")
                tools.append(argv)
                (Path(cwd) / argv[-1]).touch()
                return subprocess.CompletedProcess(argv, 0, "", "")

            info = {"duration": 100, "width": 1920, "height": 1080, "has_audio": True, "audio_tracks": 2}
            check = {"ok": True, "issues": [], "facts": {"duration": expected}}
            with (patch.object(scene_music, "generate", side_effect=AssertionError("D476: no theme music is made")),
                  patch.object(lv, "load_config", return_value=cfg), patch.object(clipper, "_tools", return_value=("ffmpeg", "ffprobe")),
                  patch.object(clipper, "media_info", return_value=info), patch.object(clipper, "_render_job", fake_job),
                  patch.object(clipper.rnd, "run_tool", fake_run), patch.object(clipper.val, "validate_file", return_value=check),
                  patch.object(clipper, "_loud_check", side_effect=lambda ffmpeg, path, entry, kind: entry),
                  patch.object(lv, "video_facts", return_value=["h264", "High", "yuv420p", 1920, 1080]),
                  patch.dict(os.environ, {"UJWALAM_REEL_CAPTIONS": "off"})):
                self.assertEqual(clipper.cmd_long(a), 0)
            doc = cc.load_json(str(out / lv.SUBDIR / clipper.RENDER))
            self.assertEqual(doc["theme"], {"id": theme["id"], "version": theme["version"]})
            self.assertEqual(doc["transition"], theme["transition"])
            clip = doc["clips"][0]
            self.assertEqual(clip["pieces"], planned["segments"])
            # D476: no theme music loop (a made-here synth bed): game sound only, and the record says so
            self.assertIsNone(clip["music"])
            self.assertIn("game sound only", clip["musicNote"])
            self.assertEqual(clip_publish.music_provenance(clip, records=True)["source"], "none")
            self.assertEqual(len(clip["cardStyles"]), 3)
            self.assertTrue(set(clip["cardStyles"]).issubset(theme["cardStyles"]))
            self.assertEqual(len(renders), 2)  # two batches; their join with the theme's slide (2026-12-10) is
            self.assertIn("xfade=transition=slideleft", " ".join(renders[0]))  # made with the parts' encoder (HIGH-1)
            joins = [t for t in tools if t[-1] == "join-000.mov.part"]
            self.assertEqual(len(joins), 1)
            self.assertIn("xfade=transition=slideleft:duration=", " ".join(joins[0]))
            final = [t for t in tools if t[-1] == lv.FILE + ".part"]
            self.assertEqual(final[0][final[0].index("-c:v") + 1], "copy")  # one encoder, one stream header
            for argv, ass in zip(renders[:2], cards):
                g = " ".join(argv)
                # the theme's grade, or the D459 default realism look (clip_realism: its chain ends in yuv420p)
                self.assertRegex(g, r"(colorbalance=[^\[]*:pl=1|format=yuv444p[^\[]*),format=yuv420p\[",
                                 "graded picture back to 4:2:0")
                self.assertIn("alimiter=", g)
                self.assertIn(":latency=1,", g, "no look-ahead delay at the batch joins")
                self.assertIn("[acutb1]", argv)  # track 2 kept (the part's body cut of [aout1], 2026-12-10)
                self.assertIn(long_teaching._colour(theme["palette"]["accent"]), ass)
                self.assertIn(loud.probe_argv(argv), probes)
            for argv in renders:  # D476: no theme music loop is mixed into any batch
                self.assertNotIn("soundtrack.wav", " ".join(argv))
            self.assertFalse(list((out / lv.SUBDIR).glob(lv.ATTEMPT_PREFIX + "*")))


class Looks(unittest.TestCase):
    """The four long-video looks (user request 2026-11-22): each loads, validates and has its own song settings."""

    def test_every_listed_theme_loads_with_a_valid_song(self):
        ids = lv.load_config()["theme"]
        self.assertEqual(ids, ["cyberpunk", "nuclear-wasteland", "hellish-underground", "romance-pink"])
        with tempfile.TemporaryDirectory() as d:
            Path(d, cc.LOCAL_FLAGS).write_text(json.dumps({"flags": {long_theme.FLAG: True}}), encoding="utf-8")
            themes = [long_theme.active(d, {"theme": i}) for i in ids]
        self.assertEqual([t["id"] for t in themes], ids)
        self.assertEqual(len({t["palette"]["accent"] for t in themes}), 4, "each look has its own colour")
        for t in themes:
            self.assertTrue(set(t["cardStyles"]) <= set(long_teaching.KO_STYLES), t["id"])
            self.assertLess(t["transition"]["ms"], 600, "entrance rule")
        own = {f[:-5] for f in os.listdir(long_theme.THEME_MOODS_DIR)}
        self.assertFalse(own & set(scene_music.load_moods()), "theme songs stay out of the scene-music library")

    def test_one_theme_per_recording_kept_on_a_re_render(self):
        cfg = {"theme": ["cyberpunk", "nuclear-wasteland", "hellish-underground", "romance-pink"]}
        picks = {long_theme.pick(cfg, f"rec-{i}.mkv") for i in range(40)}
        self.assertEqual(len(picks), 4, "every look gets used")
        self.assertEqual(long_theme.pick(cfg, "a.mkv"), long_theme.pick(cfg, "a.mkv"))
        self.assertEqual(long_theme.pick({"theme": "cyberpunk"}, "a.mkv"), "cyberpunk")
        for bad in ([], ["Bad Id"], [3]):
            with self.assertRaises(cc.ClipError):
                long_theme.pick({"theme": bad}, "a.mkv")


class AstraReview(unittest.TestCase):
    def test_card_styles_merge_in_video_order_and_a_dropped_overlay_has_none(self):
        infos = [{"status": "off", "cards": 2, "chapters": 2, "cardStyles": ["a", "b"]},
                 {"status": "off", "cards": 1, "chapters": 1, "cardStyles": ["c"]},
                 {"status": "failed", "cards": 0, "chapters": 0}]  # a batch with no overlay at all
        self.assertEqual(long_teaching.merge_info(infos)["cardStyles"], ["a", "b", "c"])
        self.assertEqual(long_teaching.merge_info([])["cardStyles"], [])

    def test_a_second_long_render_leaves_the_running_one_alone(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / lv.SUBDIR
            out.mkdir()
            busy = out / (lv.ATTEMPT_PREFIX + "running")
            busy.mkdir()
            a = argparse.Namespace(out=d, recording=None, data_dir=d)
            with cc.HeavyJobLock(str(out), job="long video"):
                with patch.object(clipper, "_long_video_steps", side_effect=AssertionError("must not start")):
                    status = clipper._long_video(a)
            self.assertEqual(status["status"], "failed")
            self.assertIn("another long video", status["reason"])
            self.assertTrue(busy.is_dir(), "the running render's soundtrack folder is kept")
            self.assertFalse((out / lv.STATUS).exists(), "the running render owns long.json")


class LongRetryCauses(unittest.TestCase):
    """D503: the three long videos that were never made (2026-11-24 to 2026-12-05) each failed for a cause fixed since;
    the automatic long-video retry (record-clips.mjs) only helps if each stays fixed."""

    def test_the_long_job_takes_every_speed_stage_thread_count(self):
        # 2026-12-05: "clipper long: error: argument --threads: invalid choice: '8' (choose from '1', '2', '3', '4')"
        p = clipper.build_parser()
        for n in ("1", "4", "8", "16"):
            a = p.parse_args(["long", "--threads", n, "--recording", "r.mkv", "--out", "o"])
            self.assertEqual(a.threads, int(n))

    def test_no_soundtrack_file_is_written_or_cleaned_by_the_long_job(self):
        # 2026-11-29: PermissionError removing attempt-*/soundtrack.wav (a player held it); D476 removed the soundtrack
        src = Path(clipper.__file__).read_text(encoding="utf-8") + Path(lv.__file__).read_text(encoding="utf-8")
        self.assertNotIn("soundtrack.wav", src)
