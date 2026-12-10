# SPDX-License-Identifier: GPL-3.0-or-later
"""D406 long highlights video: moments merged once (no footage twice), the length cap drops the lowest-scored moments
first, a too-short session gets none with a plain reason, the render batches pieces and joins them without
re-encoding (audio encoded once), and the published file is named long-highlights ... _h.mp4. Synthetic hits and fake
ffmpeg runs, plus (2026-12-10, RealBatchJoin) one small real CPU render of a synthetic recording across a batch join."""
import array
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clip_names as names  # noqa: E402
import clip_publish as pub  # noqa: E402
import long_video as lv  # noqa: E402
import reel_transition as rt  # noqa: E402

RANKING = cc.load_config("ranking")
MCFG = cc.load_config("montage")
CFG = lv.load_config()
FADE = {"kind": "fade", "xfade": "fade", "ms": 250}


def write_outputs(argv, wd, data=b"x"):
    """A fake ffmpeg run: writes every output file of argv (the names ending in .part: the part, and since 2026-12-10
    its head and tail frames)."""
    for x in argv:
        if isinstance(x, str) and x.endswith(".part"):
            with open(os.path.join(wd, x), "wb") as f:
                f.write(data)


def m(start, end, score, kills=1, kind="kills"):
    return {"start": float(start), "end": float(end), "score": float(score), "kills": kills, "kind": kind}


def used_seconds(segs):
    """Every covered second, counted once per segment: equal to the union only when no two segments overlap."""
    return sum(g["end"] - g["start"] for g in segs)


def union_seconds(segs):
    tot, last = 0.0, None
    for g in sorted(segs, key=lambda x: x["start"]):
        s, e = g["start"], g["end"]
        if last is not None and s < last:
            s = last
        if e > s:
            tot += e - s
        last = max(last or e, e)
    return tot


class Config(unittest.TestCase):
    def test_band_and_flag(self):
        self.assertEqual((CFG["minSec"], CFG["maxSec"]), (480, 1200))  # about 8-20 minutes (user 2026-11-20)
        self.assertEqual(CFG["flag"], lv.FLAG)
        self.assertEqual(lv.FLAG, "long-highlights-video")

    def test_flag_default_on(self):
        with open(os.path.join(os.path.dirname(__file__), "..", "..", "data", "flags.json"), encoding="utf-8") as f:
            row = next(x for x in json.load(f)["flags"] if x["id"] == lv.FLAG)
        self.assertIs(row["default"], True)
        self.assertEqual(row["page"], "clips")
        with tempfile.TemporaryDirectory() as d:
            self.assertTrue(lv.on(d))
            with open(os.path.join(d, cc.LOCAL_FLAGS), "w", encoding="utf-8") as f:
                json.dump({"flags": {lv.FLAG: False}}, f)
            self.assertFalse(lv.on(d))

    def test_transition_is_a_fade_or_cut_never_a_flash(self):
        with tempfile.TemporaryDirectory() as d:
            tr = lv.transition(d, CFG, rt)  # reel-transitions off by default: the data default
            self.assertEqual(tr["xfade"], "fade")
            self.assertLessEqual(tr["ms"], 500)
            with open(os.path.join(d, cc.LOCAL_FLAGS), "w", encoding="utf-8") as f:
                json.dump({"flags": {rt.FLAG: True}}, f)
            with open(os.path.join(d, cc.SETTINGS_FILE), "w", encoding="utf-8") as f:
                json.dump({"clips": {"reelTransition": {"kind": "cut", "ms": 0}}}, f)
            self.assertIsNone(lv.transition(d, CFG, rt))  # the user's Cut stays a cut


class Merge(unittest.TestCase):
    def test_overlapping_windows_merge_once(self):
        moms = [m(100, 110, 2), m(108, 120, 3), m(119, 125, 1), m(300, 310, 4)]
        segs = lv.merge(moms, 2.0, 3600)
        self.assertEqual([(g["start"], g["end"]) for g in segs], [(98.0, 127.0), (298.0, 312.0)])
        self.assertEqual(segs[0]["score"], 6.0)
        self.assertEqual(segs[0]["moments"], 3)
        self.assertAlmostEqual(used_seconds(segs), union_seconds(segs))  # no second is used twice

    def test_padding_that_touches_merges_and_stays_inside_the_recording(self):
        segs = lv.merge([m(1, 5, 1), m(8, 12, 1), m(95, 99, 1)], 2.0, 100)
        self.assertEqual([(g["start"], g["end"]) for g in segs], [(0.0, 14.0), (93.0, 100.0)])

    def test_unsorted_input_comes_out_in_time_order(self):
        segs = lv.merge([m(500, 510, 1), m(10, 20, 1), m(200, 210, 1)], 1.0, 3600)
        self.assertEqual([g["start"] for g in segs], sorted(g["start"] for g in segs))


class Fit(unittest.TestCase):
    def test_lowest_scored_dropped_first_until_it_fits(self):
        segs = [dict(m(i * 100, i * 100 + 60, s), kinds=["kills"], moments=1) for i, s in enumerate([5, 1, 9, 2, 7])]
        keep, dropped = lv.fit(segs, 200, None)  # 5 x 60 s = 300 s; cut: 200 s
        self.assertEqual([g["score"] for g in dropped], [1.0, 2.0])
        self.assertEqual([g["score"] for g in keep], [5.0, 9.0, 7.0])  # time order kept
        self.assertLessEqual(lv.video_seconds(keep, None), 200)

    def test_crossfade_shortens_the_video(self):
        segs = [dict(m(i * 100, i * 100 + 10, 1), kinds=["kills"], moments=1) for i in range(4)]
        self.assertAlmostEqual(lv.video_seconds(segs, FADE), 40 - 3 * 0.25)

    def test_batch_joins_are_cross_faded_and_counted_frame_exact(self):
        # 2026-12-10 (was Codex D406 P2: batch joins were a hard cut, so 13 pieces in batches of 12 had 11 cross-faded
        # joins): every join is cross-faded now, the batch join too, and each batch is a whole number of frames
        segs = [dict(m(i * 1000, i * 1000 + 1203 / 13, 1), kinds=["kills"], moments=1) for i in range(13)]
        lay = lv.batch_layout(segs, 12, FADE)
        self.assertEqual([(x["head"], x["tail"]) for x in lay], [(0, 15), (15, 0)])  # 250 ms = 15 frames at 60 fps
        frames = [round(lv._batch_seconds(x["chunk"], FADE) * 60) for x in lay]
        self.assertEqual([x["frames"] for x in lay], frames)
        self.assertAlmostEqual(lay[1]["start"], (frames[0] - 15) / 60)
        self.assertAlmostEqual(lv.video_seconds(segs, FADE, 12), (sum(frames) - 15) / 60)
        self.assertAlmostEqual(lv.video_seconds(segs, FADE, 12), sum(g["end"] - g["start"] for g in segs) - 12 * 0.25,
                               delta=2 / 60)  # what one batch would give, within the frame rounding of each batch
        keep, _ = lv.fit(segs, 1200, FADE, 12)
        self.assertLessEqual(lv.video_seconds(keep, FADE, 12), 1200)
        # a cut stays a cut: no frame-exact batches, the batches follow end to end as before
        cut = lv.batch_layout(segs, 12, None)
        self.assertEqual([(x["frames"], x["head"], x["tail"]) for x in cut], [(None, 0, 0), (None, 0, 0)])
        self.assertAlmostEqual(lv.video_seconds(segs, None, 12), sum(g["end"] - g["start"] for g in segs))

    def test_batch_join_is_under_half_of_each_touching_piece(self):
        a, b = m(0, 0.3, 1), m(10, 20, 1)  # a 0.3 s piece: half is 9 frames, less one so its middle keeps a frame
        self.assertEqual(lv.join_frames([a], [b], FADE), 8)
        self.assertEqual(lv.join_frames([b], [b], FADE), 15)
        self.assertEqual(lv.join_frames([b], [b], None), 0)
        self.assertEqual(lv.join_frames([b], [b], {"kind": "cut", "xfade": None, "ms": 0}), 0)


class Plan(unittest.TestCase):
    def _cfg(self, **kw):
        return dict(CFG, **kw)

    def test_too_short_session_gets_none_with_a_plain_reason(self):
        hits = [{"t": 600.0, "detector": "M5", "label": "x", "signal": True}]
        p = lv.plan(hits, RANKING, MCFG, 3600, [], CFG, FADE)
        self.assertEqual(p["status"], "skipped")
        self.assertIn("a long video needs at least 8 minutes", p["reason"])

    def test_no_moments(self):
        p = lv.plan([], RANKING, MCFG, 3600, [], CFG, FADE)
        self.assertEqual(p, {"status": "skipped", "reason": "no kills or wins were found in the recording", "moments": 0})

    def test_kills_and_a_win_planned_in_time_order_and_capped(self):
        # kill groups every 60 s (each ~4.5 s + pads) and one won match whose result screen is a moment
        hits = [{"t": 30.0 + 60 * i, "detector": "M5", "label": "x", "signal": True} for i in range(200)]
        matches = [{"index": 0, "start": 0.0, "end": 12100.0, "endScreenAt": 12050.0, "resultAt": 12051.0,
                    "result": "VICTORY"}]
        cfg = self._cfg(minSec=60, maxSec=300)
        p = lv.plan(hits, RANKING, MCFG, 12100, matches, cfg, FADE)
        self.assertEqual(p["status"], "planned")
        self.assertLessEqual(p["seconds"], 300)
        self.assertGreater(p["dropped"], 0)
        starts = [g["start"] for g in p["segments"]]
        self.assertEqual(starts, sorted(starts))
        self.assertIn("win", p["segments"][-1]["kinds"])  # the win scores highest: never dropped first
        self.assertAlmostEqual(used_seconds(p["segments"]), union_seconds(p["segments"]))


class Render(unittest.TestCase):
    def test_batches_then_join_with_one_audio_encode(self):
        segs = [{"start": i * 100.0, "end": i * 100.0 + 20, "kills": 1} for i in range(30)]
        calls = []

        def render_job(mk, enc, wd, part, what):
            argv = mk(enc)
            calls.append(argv)
            write_outputs(argv, wd)
            return subprocess.CompletedProcess(argv, 0, "", ""), enc

        lists = []

        def run_tool(argv, cwd=None, timeout=None):
            calls.append(argv)
            if "concat" in argv:  # the final join (the batch joins come here too: the parts' encoder, no CPU retry)
                with open(os.path.join(cwd, "parts.txt"), encoding="utf-8") as f:
                    lists.append(f.read())
            open(os.path.join(cwd, argv[-1]), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", "")
        enc = {"h264_nvenc": ["-c:v", "h264_nvenc"]}
        with tempfile.TemporaryDirectory() as wd:
            ok, exp, err = lv.render("ffmpeg", "C:/rec/h.mkv", segs, CFG["frame"], "h264_nvenc", wd, 2, 80, FADE, 12,
                                     render_job, run_tool, enc, ["-c:a", "aac"])
            self.assertTrue(ok, err)
            self.assertEqual(os.listdir(wd), [lv.FILE])  # parts and the list removed
        self.assertEqual(len(calls), 6)  # 12 + 12 + 6 pieces, the two batch joins, then the join of them all
        for i, argv in enumerate(calls[:3]):
            self.assertIn("h264_nvenc", argv)
            self.assertEqual(argv[argv.index("-c:a") + 1], "pcm_s24le")  # the parts keep their sound as PCM ...
            self.assertNotIn("aac", argv)
            self.assertEqual(argv[argv.index("-f") + 1], "mov")  # PCM in MOV: MP4 takes PCM only from FFmpeg 6.1
            self.assertEqual(argv[argv.index("-f") + 2], f"part-{i:03d}.mov.part")
            self.assertIn("scale=1920:1080:force_original_aspect_ratio=decrease", " ".join(argv))
            self.assertIn("xfade=transition=fade", " ".join(argv))
            # 2026-12-10: exactly N frames; the frames a batch join shares go to lossless files beside the part
            g = argv[argv.index("-filter_complex") + 1]
            self.assertIn(f"trim=end_frame={14235 if i < 2 else 7125},", g)
            outs = [x for x in argv if x.endswith(".mkv.part")]
            self.assertEqual(outs, {0: ["part-000.mov.tail.mkv.part"],
                                    1: ["part-001.mov.head.mkv.part", "part-001.mov.tail.mkv.part"],
                                    2: ["part-002.mov.head.mkv.part"]}[i])
            for o in outs:
                self.assertEqual(argv[argv.index(o) - len(lv.JOIN_LOSSLESS):argv.index(o)], lv.JOIN_LOSSLESS)
            # the sound of a cross-faded batch edge is not faded in or out (as at a join inside a batch)
            self.assertEqual(g.count("afade=t=in"), 2 if i == 0 else 0)  # two tracks: the video's first piece only
            self.assertEqual(g.count("afade=t=out"), 2 if i == 2 else 0)
        for i, argv in enumerate(calls[3:5]):  # the batch joins: the tail into the next head, the same fade
            self.assertEqual(argv[argv.index("-i") + 1], f"part-{i:03d}.mov.tail.mkv")
            self.assertEqual(argv[argv.index("-i") + 3], f"part-{i + 1:03d}.mov.head.mkv")
            g = argv[argv.index("-filter_complex") + 1]
            self.assertIn("xfade=transition=fade:duration=0.250000:offset=0", g)
            self.assertEqual(g.count("acrossfade=ns=12000:c1=tri:c2=tri"), 2)
            self.assertIn("h264_nvenc", argv)
            self.assertEqual(argv[argv.index("-c:a") + 1], "pcm_s24le")
            self.assertEqual(argv[-1], f"join-{i:03d}.mov.part")
        self.assertEqual(lists, ["file 'part-000.mov'\nfile 'join-000.mov'\nfile 'part-001.mov'\nfile 'join-001.mov'\n"
                                 "file 'part-002.mov'\n"])
        join = calls[5]
        self.assertEqual(join[join.index("-c:v") + 1], "copy")  # the picture is copied when joined ...
        self.assertEqual(join[join.index("-c:a") + 1], "aac")  # ... and the sound encoded once (no AAC delay per join)
        self.assertIn("aresample=async=1:min_hard_comp=0.001:first_pts=0", join)  # tracks stay on the picture's timeline
        self.assertEqual(join[join.index("-f", join.index("-movflags")) + 1], "mp4")
        self.assertAlmostEqual(exp, 600 - 0.25 * 29)  # all 29 joins cross-faded (the batch joins too)
        self.assertAlmostEqual(exp, (14235 * 2 + 7125 - 2 * 15) / 60)

    def test_a_cut_keeps_the_batches_end_to_end(self):
        segs = [{"start": i * 100.0, "end": i * 100.0 + 20, "kills": 1} for i in range(30)]
        calls = []

        def render_job(mk, enc, wd, part, what):
            argv = mk(enc)
            calls.append(argv)
            write_outputs(argv, wd)
            return subprocess.CompletedProcess(argv, 0, "", ""), enc

        def run_tool(argv, cwd=None, timeout=None):
            calls.append(argv)
            open(os.path.join(cwd, argv[-1]), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", "")
        with tempfile.TemporaryDirectory() as wd:
            ok, exp, err = lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "e", wd, 1, 80, None, 12, render_job,
                                     run_tool, {"e": []}, [])
            self.assertTrue(ok, err)
        self.assertEqual(len(calls), 4)  # three parts and the join, as before
        for argv in calls[:3]:
            self.assertEqual(argv[-1], argv[argv.index("-f") + 2])  # one output each
            self.assertNotIn("tpad=stop=-1", " ".join(argv))
        self.assertAlmostEqual(exp, 600)

    def test_failed_part_leaves_nothing(self):
        def render_job(mk, enc, wd, part, what):
            return subprocess.CompletedProcess([], 1, "", "boom"), enc
        with tempfile.TemporaryDirectory() as wd:
            ok, _, err = lv.render("ffmpeg", "x.mkv", [{"start": 0, "end": 10, "kills": 1}], CFG["frame"], "e", wd, 1,
                                   80, None, 12, render_job, None, {"e": []}, [])
            self.assertFalse(ok)
            self.assertIn("did not render", err)
            self.assertEqual(os.listdir(wd), [])

    def test_an_exception_keeps_saved_parts_and_old_attempt_folders_go(self):
        # Codex D406 P2: an old attempt folder goes at the next start. D442: the fixed parts folder stays after a kill
        # or an error, so a resumed run reuses the batches it saved; nothing half-written is in it (".part" names).
        def render_job(mk, enc, wd, part, what):
            open(os.path.join(wd, part), "wb").close()
            raise RuntimeError("killed")
        with tempfile.TemporaryDirectory() as wd:
            os.makedirs(os.path.join(wd, lv.ATTEMPT_PREFIX + "old"))
            open(os.path.join(wd, lv.ATTEMPT_PREFIX + "old", "part-000.mp4"), "wb").close()
            with self.assertRaises(RuntimeError):
                lv.render("ffmpeg", "x.mkv", [{"start": 0, "end": 10, "kills": 1}], CFG["frame"], "e", wd, 1,
                          80, None, 12, render_job, None, {"e": []}, [])
            self.assertEqual(os.listdir(wd), [lv.PARTS_DIR])
            self.assertFalse([n for n in os.listdir(os.path.join(wd, lv.PARTS_DIR)) if n.endswith(".key")])

    def test_resume_reuses_saved_batches_and_redoes_bad_ones(self):
        # D442: a run stopped after batch 1 of 3: the next run renders only batches 2 and 3, and each batch is told
        segs = [m(i * 40, i * 40 + 20, 1) for i in range(30)]
        renders, told = [], []

        def render_job(mk, enc, wd, part, what):
            renders.append(part)
            if len(renders) == 2 and stop[0]:
                raise RuntimeError("paused")
            write_outputs(mk(enc), wd)
            return subprocess.CompletedProcess([], 0, "", ""), enc

        def run_tool(argv, cwd=None, timeout=None):
            open(os.path.join(cwd, argv[-1]), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", "")
        enc = {"h264_nvenc": ["-c:v", "h264_nvenc"]}
        with tempfile.TemporaryDirectory() as wd:
            stop = [True]
            with self.assertRaises(RuntimeError):
                lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "h264_nvenc", wd, 2, 80, FADE, 12, render_job,
                          run_tool, enc, ["-c:a", "aac"], on_part=told.append)
            self.assertEqual(told, [1])
            stop[0] = False
            renders.clear(); told.clear()
            ok, _, err = lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "h264_nvenc", wd, 2, 80, FADE, 12, render_job,
                                   run_tool, enc, ["-c:a", "aac"], on_part=told.append, part_ok=lambda p: True)
            self.assertTrue(ok, err)
            # batch 1 kept with its tail frames; the batch joins (under a second each) are made on every run, with the
            # parts' encoder straight through run_tool (no CPU retry: review HIGH-1)
            self.assertEqual(renders, ["part-001.mov.part", "part-002.mov.part"])
            self.assertEqual(told, [1, 2, 3])
            self.assertEqual(os.listdir(wd), [lv.FILE])  # joined: the parts folder goes
        # a saved part that fails the check (part_ok) or whose inputs changed is made again
        with tempfile.TemporaryDirectory() as wd:
            stop[0] = False
            renders.clear()
            adir = os.path.join(wd, lv.PARTS_DIR)
            os.makedirs(adir)
            with open(os.path.join(adir, "part-000.mov"), "wb") as f:
                f.write(b"x")
            with open(os.path.join(adir, "part-000.mov.key"), "w", encoding="utf-8") as f:
                f.write("other inputs")
            lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "h264_nvenc", wd, 2, 80, FADE, 12, render_job, run_tool,
                      enc, ["-c:a", "aac"], part_ok=lambda p: False)
            self.assertEqual(len(renders), 3)  # three parts (the two batch joins go through run_tool)

    def test_resume_redoes_a_part_whose_join_frames_changed(self):
        # 2026-12-10: the manifest binds a part's head and tail frames too; one that is gone or rewritten makes it again
        segs = [m(i * 40, i * 40 + 20, 1) for i in range(30)]
        renders = []

        def render_job(mk, enc, wd, part, what):
            renders.append(part)
            write_outputs(mk(enc), wd)
            return subprocess.CompletedProcess([], 0, "", ""), enc

        def fail_join(argv, cwd=None, timeout=None):  # the final join fails: the parts stay for the next run
            return subprocess.CompletedProcess(argv, 1, "", "x")
        enc = {"e": ["-c:v", "e"]}
        with tempfile.TemporaryDirectory() as wd:
            adir = os.path.join(wd, lv.PARTS_DIR)
            saved = {}

            def keep(argv, cwd=None, timeout=None):  # copy the parts folder before render() removes it
                for n in os.listdir(cwd):
                    with open(os.path.join(cwd, n), "rb") as f:
                        saved[n] = f.read()
                return fail_join(argv)
            lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "e", wd, 1, 80, FADE, 12, render_job, keep, enc, [])
            self.assertIn("part-000.mov.tail.mkv", saved)
            self.assertIn("part-001.mov.head.mkv", saved)
            for variant in ("same", "tail rewritten", "tail gone"):
                os.makedirs(adir, exist_ok=True)
                for n, b in saved.items():
                    with open(os.path.join(adir, n), "wb") as f:
                        f.write(b)
                    st = os.stat(os.path.join(adir, n))
                    man = saved.get(n.split(".mov")[0] + ".mov" + lv.MANIFEST_SUFFIX)
                    if man and not n.endswith(lv.MANIFEST_SUFFIX):  # put back the mtime the manifest recorded
                        rec = json.loads(man)
                        ns = rec["mtimeNs"] if n.endswith(".mov") else rec["extras"][n]["mtimeNs"]
                        os.utime(os.path.join(adir, n), ns=(st.st_atime_ns, ns))
                tail = os.path.join(adir, "part-000.mov.tail.mkv")
                if variant == "tail rewritten":
                    with open(tail, "wb") as f:
                        f.write(b"other frames")
                elif variant == "tail gone":
                    os.remove(tail)
                renders.clear()
                lv.render("ffmpeg", "h.mkv", segs, CFG["frame"], "e", wd, 1, 80, FADE, 12, render_job, fail_join, enc, [],
                          part_ok=lambda p: True)
                parts = [r for r in renders if r.startswith("part-")]
                self.assertEqual(parts, [] if variant == "same" else ["part-000.mov.part"], variant)

    def test_cap_is_enforced_on_the_probed_file_and_planned_with_a_margin(self):
        # Codex D406 re-review: the tolerance never lets a file over maxSec through; the plan leaves room for rounding
        cfg = dict(CFG, maxSec=1200)
        self.assertTrue(lv.duration_ok(1201, 1200))  # inside the duration tolerance ...
        self.assertTrue(lv.over_cap(1201, cfg))  # ... but over the cap: failed, not published
        self.assertFalse(lv.over_cap(1200, cfg))
        segs = [dict(m(i * 1000, i * 1000 + 100, 1), kinds=["kills"], moments=1) for i in range(13)]  # 1300 s
        keep, _ = lv.fit(segs, cfg["maxSec"] - lv.CAP_MARGIN_SEC, FADE, 12)
        self.assertLessEqual(lv.video_seconds(keep, FADE, 12), 1200 - lv.CAP_MARGIN_SEC)

    def test_duration_tolerance(self):
        self.assertTrue(lv.duration_ok(900.9, 900))
        self.assertFalse(lv.duration_ok(890, 900))


class JoinEncoder(unittest.TestCase):
    """Review HIGH-1 (2026-12-10): the final join copies the picture only when every part and batch join was made
    with one encoder (and, when probed, has one stream header); else it encodes the picture again. LOW-6: a failed
    batch join keeps the saved parts."""

    SEGS = [{"start": i * 40.0, "end": i * 40.0 + 20, "kills": 1} for i in range(6)]
    ENC = {"h264_nvenc": ["-c:v", "h264_nvenc"], "libopenh264": ["-c:v", "libopenh264"]}

    def _job(self, renders, force=None, fail=()):
        """A fake clipper._render_job: force = the encoder it switches to (the safe path or a CPU retry)."""
        def render_job(mk, enc, wd, part, what):
            used = force or enc
            argv = mk(used)
            renders.append((part, used, argv))
            if any(part.startswith(f) for f in fail):
                return subprocess.CompletedProcess(argv, 1, "", "boom"), used
            write_outputs(argv, wd)
            return subprocess.CompletedProcess(argv, 0, "", ""), used
        return render_job

    def _tool(self, tools, fail_joins=False, kill_joins=False):
        def run_tool(argv, cwd=None, timeout=None):
            tools.append(argv)
            if argv[-1].startswith("join-"):
                if kill_joins:
                    raise RuntimeError("watchdog kill")
                if fail_joins:
                    return subprocess.CompletedProcess(argv, 1, "", "nvenc: no session")
            write_outputs(argv, cwd)
            open(os.path.join(cwd, argv[-1]), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", "")
        return run_tool

    def _render(self, wd, renders, tools, enc="h264_nvenc", **kw):
        force, fail = kw.pop("force", None), kw.pop("fail", ())
        fail_joins, kill_joins = kw.pop("fail_joins", False), kw.pop("kill_joins", False)
        return lv.render("ffmpeg", "h.mkv", self.SEGS, CFG["frame"], enc, wd, 1, 80, FADE, 2,
                         self._job(renders, force, fail), self._tool(tools, fail_joins, kill_joins), self.ENC,
                         ["-c:a", "aac"], part_ok=lambda p: True, **kw)

    @staticmethod
    def _final(tools, renders):
        last = [a for a in tools if a[-1] == lv.FILE + ".part"] + [a for _, _, a in renders if a[-1] == lv.FILE + ".part"]
        assert len(last) == 1, last
        return last[0]

    def test_one_encoder_joins_through_run_tool_and_copies(self):
        renders, tools = [], []
        with tempfile.TemporaryDirectory() as wd:
            ok, _, err = self._render(wd, renders, tools)
            self.assertTrue(ok, err)
        joins = [a for a in tools if a[-1].startswith("join-")]
        self.assertEqual(len(joins), 2)
        for a in joins:
            self.assertEqual(a[a.index("-c:v") + 1], "h264_nvenc")  # the parts' encoder, no CPU retry
        final = self._final(tools, renders)
        self.assertEqual(final[final.index("-c:v") + 1], "copy")

    def test_safe_path_retry_with_saved_nvenc_parts_encodes_the_picture_again(self):
        from unittest import mock  # noqa: PLC0415
        renders, tools = [], []
        with tempfile.TemporaryDirectory() as wd:
            with self.assertRaises(RuntimeError):  # run 1: all parts saved with NVENC, killed at the first join
                self._render(wd, renders, tools, kill_joins=True)
            adir = os.path.join(wd, lv.PARTS_DIR)
            self.assertEqual([lv.part_encoder(adir, f"part-{i:03d}.mov") for i in range(3)], ["h264_nvenc"] * 3)
            renders.clear(); tools.clear()
            with mock.patch.dict(os.environ, {cc.SAFE_PATH_ENV: "1"}):  # run 2: the watchdog's CPU-only retry
                ok, _, err = self._render(wd, renders, tools, force="libopenh264")
            self.assertTrue(ok, err)
        self.assertFalse([p for p, _, _ in renders if p.startswith("part-")], "the saved parts are used again")
        self.assertFalse([a for a in tools if "h264_nvenc" in a], "no GPU encode on the safe path")
        final = self._final(tools, renders)
        self.assertNotIn("copy", final, "NVENC bodies and CPU joins are never copied into one stream")
        self.assertEqual(final[final.index("-c:v") + 1], "libopenh264")
        self.assertIn("concat=n=5:v=1:a=1", final[final.index("-filter_complex") + 1])  # 3 parts + 2 joins, decoded

    def test_a_join_that_fails_on_the_gpu_is_made_on_the_cpu_and_the_picture_encoded_again(self):
        renders2, tools2 = [], []

        def cpu_job(mk, enc, wd, part, what):  # parts on NVENC, every later call (joins, final) on the CPU
            used = "h264_nvenc" if part.startswith("part-") else "libopenh264"
            argv = mk(used)
            renders2.append((part, used, argv))
            write_outputs(argv, wd)
            return subprocess.CompletedProcess(argv, 0, "", ""), used
        with tempfile.TemporaryDirectory() as wd:
            ok, _, err = lv.render("ffmpeg", "h.mkv", self.SEGS, CFG["frame"], "h264_nvenc", wd, 1, 80, FADE, 2, cpu_job,
                                   self._tool(tools2, fail_joins=True), self.ENC, ["-c:a", "aac"])
            self.assertTrue(ok, err)
        self.assertEqual(sorted(p for p, _, _ in renders2 if p.startswith("join-")),
                         ["join-000.mov.part", "join-001.mov.part"])  # made again after the GPU try failed
        final = self._final(tools2, renders2)
        self.assertNotIn("copy", final)
        self.assertEqual(final[final.index("-c:v") + 1], "libopenh264")

    def test_probed_streams_that_differ_are_encoded_again(self):
        for facts, copied in ((lambda p: ["h264", "High", "yuv420p", 1920, 1080], True),
                              (lambda p: ["h264", "Constrained Baseline" if "join-" in p else "High", "yuv420p", 1920,
                                          1080], False),
                              (lambda p: None, False)):
            renders, tools = [], []
            with tempfile.TemporaryDirectory() as wd:
                ok, _, err = self._render(wd, renders, tools, stream_facts=facts)
                self.assertTrue(ok, err)
            final = self._final(tools, renders)
            self.assertEqual(final[final.index("-c:v") + 1] == "copy", copied)

    def test_a_failed_join_keeps_the_saved_parts(self):
        renders, tools = [], []
        with tempfile.TemporaryDirectory() as wd:
            ok, _, err = self._render(wd, renders, tools, fail_joins=True, fail=("join-",))
            self.assertFalse(ok)
            self.assertIn("join 1 did not render", err)
            adir = os.path.join(wd, lv.PARTS_DIR)
            self.assertTrue(all(os.path.exists(os.path.join(adir, f"part-{i:03d}.mov" + lv.MANIFEST_SUFFIX))
                                for i in range(3)), "the parts stay for the next run")
            renders.clear(); tools.clear()
            ok, _, err = self._render(wd, renders, tools)  # the next run makes only the joins
            self.assertTrue(ok, err)
            self.assertFalse([p for p, _, _ in renders if p.startswith("part-")])


HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
SIZE = {"width": 320, "height": 180}
COLOURS = ["red", "blue", "lime", "yellow"]  # 6 s of the synthetic recording each


def _run(argv, cwd):
    r = cc.run_tool(argv, cwd=cwd, timeout=300)
    if r.returncode != 0:
        raise AssertionError(f"{argv[:4]}: {r.stderr[-400:]}")
    return r


def _pcm(path, wd, track, name):
    """Track `track` of path as 48 kHz mono float samples."""
    _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, "-map", f"0:a:{track}", "-ac", "1", "-ar", "48000",
          "-f", "f32le", name], wd)
    with open(os.path.join(wd, name), "rb") as f:
        return array.array("f", f.read())


def _rms(x, a, b):
    seg = x[a:b]
    return math.sqrt(sum(v * v for v in seg) / max(1, len(seg)))


def _pixel(path, wd, n):
    """The mean colour of frame n (0-based) as (r, g, b)."""
    _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, "-vf", f"select=eq(n\\,{n}),scale=1:1:flags=area",
          "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", f"px{n}.rgb"], wd)
    with open(os.path.join(wd, f"px{n}.rgb"), "rb") as f:
        return tuple(f.read(3))


def _probe(path, wd):
    r = _run(["ffprobe", "-v", "error", "-count_frames", "-show_entries",
              "format=duration:stream=codec_type,codec_name,profile,pix_fmt,duration,nb_read_frames", "-of", "json", path],
             wd)
    return json.loads(r.stdout)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe missing")
class RealBatchJoin(unittest.TestCase):
    """2026-12-10: a real (CPU, libopenh264) render of a synthetic recording in two batches: the batch join is the
    same cross fade as the joins inside a batch, the length is the planned one, the sound has no gap at the join and a
    music bed runs on across it."""

    SEGS = [{"start": 1.0 + 6 * i, "end": 5.0 + 6 * i, "kills": 1} for i in range(4)]  # 4 s of each colour

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        d = cls.tmp.name
        ins = []
        for c in COLOURS:
            ins += ["-f", "lavfi", "-i", f"color=c={c}:s=320x180:r=60:d=6"]
        _run(["ffmpeg", "-v", "error", "-nostdin", "-y", *ins,
              "-f", "lavfi", "-i", "anoisesrc=a=0.3:c=white:r=48000:d=24:seed=1",
              "-f", "lavfi", "-i", "anoisesrc=a=0.3:c=white:r=48000:d=24:seed=2",
              "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,format=yuv420p[v]",
              "-map", "[v]", "-map", "4:a", "-map", "5:a", "-c:v", "libopenh264", "-b:v", "2000k", "-g", "60",
              "-c:a", "pcm_s16le", "-ac", "2", "-f", "matroska", "rec.mkv"], d)
        _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
              *ins, "-filter_complex", "[1:v][2:v][3:v][4:v]concat=n=4:v=1:a=0,format=yuv420p[v]", "-map", "[v]",
              "-map", "0:a", "-t", "24", "-c:v", "libopenh264", "-b:v", "2000k", "-g", "60", "-c:a", "pcm_s16le",
              "-f", "matroska", "quiet.mkv"], d)
        # a rising tone (no two moments of it alike): a bed copy from the wrong place would not line up under the join
        _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
              "aevalsrc=0.25*sin(2*PI*(220*t+15*t*t)):s=48000:d=20", "-ac", "2", "-c:a", "pcm_s16le", "bed.wav"], d)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _render(self, src, name, tracks, music=None, stream_facts=None):
        import clip_render as rnd  # noqa: PLC0415
        enc = {"libopenh264": rnd.quality_args("libopenh264", "high")}
        wd = os.path.join(self.tmp.name, name)
        os.makedirs(wd)
        jobs = []

        def render_job(mk, encoder, folder, part, what):
            argv = mk(encoder)
            jobs.append(argv)
            return cc.run_tool(argv, cwd=folder, timeout=600), encoder

        def run_tool(argv, cwd=None, timeout=None):
            jobs.append(argv)
            return cc.run_tool(argv, cwd=cwd, timeout=600)
        ok, exp, err = lv.render("ffmpeg", os.path.join(self.tmp.name, src), self.SEGS, SIZE, "libopenh264", wd, tracks,
                                 80, FADE, 2, render_job, run_tool, enc, rnd.AUDIO, music=music,
                                 stream_facts=stream_facts)
        self.assertTrue(ok, err)
        return os.path.join(wd, lv.FILE), exp, wd, jobs

    def test_probed_parts_and_join_match_so_the_picture_is_copied(self):
        facts = []

        def probe(p):
            facts.append(lv.video_facts("ffprobe", p))
            return facts[-1]
        out, exp, wd, jobs = self._render("rec.mkv", "probed", 1, stream_facts=probe)
        self.assertEqual(len(facts), 3)  # part, join, part
        self.assertTrue(facts[0] and all(f == facts[0] for f in facts), facts)
        final = jobs[-1]
        self.assertEqual(final[final.index("-c:v") + 1], "copy")

    def test_the_picture_encoded_again_keeps_the_length_and_the_blend(self):
        # review HIGH-1 fallback: files that cannot be copied together are decoded and encoded once more
        out, exp, wd, jobs = self._render("rec.mkv", "again", 2, stream_facts=lambda p: None)
        final = jobs[-1]
        self.assertEqual(final[final.index("-c:v") + 1], "libopenh264")
        self.assertIn("concat=n=3:v=1:a=2", final[final.index("-filter_complex") + 1])
        facts = _probe(out, wd)
        v = [s for s in facts["streams"] if s["codec_type"] == "video"][0]
        a = [s for s in facts["streams"] if s["codec_type"] == "audio"]
        self.assertEqual(int(v["nb_read_frames"]), 915)
        self.assertEqual((v["codec_name"], v["pix_fmt"]), ("h264", "yuv420p"))
        self.assertEqual(len(a), 2)
        for s in a:
            self.assertAlmostEqual(float(s["duration"]), float(v["duration"]), delta=1 / 60)
        mid = _pixel(out, wd, 457)
        self.assertTrue(mid[1] > 60 and mid[2] > 60, f"the seam is still a blend: {mid}")
        x = _pcm(out, wd, 0, "again.f32")
        self.assertAlmostEqual(len(x) / 48000, exp, delta=1 / 60)
        med = sorted(_rms(x, i, i + 480) for i in range(4800, len(x) - 4800, 480))
        seam = [_rms(x, i, i + 480) for i in range(int(7.45 * 48000), int(7.8 * 48000), 480)]
        self.assertGreater(min(seam), 0.5 * med[len(med) // 2], "no sound gap at the batch join")

    def test_batch_join_is_a_cross_fade_with_the_planned_length_and_no_sound_gap(self):
        out, exp, wd, jobs = self._render("rec.mkv", "noise", 2)
        self.assertEqual(sum(1 for a in jobs if any(str(x).startswith("join-") for x in a)), 1)  # one batch join
        # 2 batches of 2 pieces: (8 - 0.25) s = 465 frames each; the batch join takes 15 frames (250 ms) off
        self.assertAlmostEqual(exp, (465 * 2 - 15) / 60)
        self.assertAlmostEqual(exp, 16 - 3 * 0.25)  # every join cross-faded: the same as one batch
        facts = _probe(out, wd)
        v = [s for s in facts["streams"] if s["codec_type"] == "video"]
        a = [s for s in facts["streams"] if s["codec_type"] == "audio"]
        self.assertEqual(len(v), 1)
        self.assertEqual(len(a), 2)  # both tracks kept
        self.assertEqual(int(v[0]["nb_read_frames"]), 915)
        self.assertEqual((v[0]["codec_name"], v[0]["pix_fmt"]), ("h264", "yuv420p"))
        self.assertIn(v[0]["profile"], ("Main", "High", "Constrained Baseline"))
        self.assertAlmostEqual(float(facts["format"]["duration"]), exp, delta=1 / 60)
        for s in a:  # picture and sound lengths equal (within one frame)
            self.assertEqual(s["codec_name"], "aac")
            self.assertAlmostEqual(float(s["duration"]), float(v[0]["duration"]), delta=1 / 60)
        # picture: frames 450-464 are the batch join (blue into lime), cross-faded like the in-batch join (red into
        # blue, frames 225-239); just before and after it each side is pure
        self.assertEqual([c > 200 for c in _pixel(out, wd, 445)], [False, False, True])  # blue
        mid = _pixel(out, wd, 457)
        self.assertLess(mid[0], 60)
        self.assertGreater(mid[1], 60, f"the seam is a blend, not pure blue: {mid}")
        self.assertGreater(mid[2], 60, f"the seam is a blend, not pure lime: {mid}")
        self.assertEqual([c > 200 for c in _pixel(out, wd, 468)], [False, True, False])  # lime
        inner = _pixel(out, wd, 232)
        self.assertTrue(inner[0] > 60 and inner[2] > 60, f"in-batch join for comparison: {inner}")
        # sound: no gap and no dip at any join, the batch join (7.50-7.75 s) included; 10 ms windows
        for k in range(2):
            x = _pcm(out, wd, k, f"t{k}.f32")
            self.assertAlmostEqual(len(x) / 48000, exp, delta=1 / 60)
            w = 480
            rms = [_rms(x, i, i + w) for i in range(4800, len(x) - 4800, w)]  # 0.1 s in from each end (the fades)
            med = sorted(rms)[len(rms) // 2]
            self.assertGreater(min(rms), 0.4 * med, f"track {k + 1}: a quiet gap (min {min(rms):.4f}, median {med:.4f})")
            seam = [_rms(x, i, i + w) for i in range(int(7.45 * 48000), int(7.8 * 48000), w)]
            self.assertGreater(min(seam), 0.5 * med, f"track {k + 1} at the batch join")

    def test_music_bed_runs_on_across_the_batch_join(self):
        bed = os.path.join(self.tmp.name, "bed.wav")
        music = {"file": bed, "loopFrames": 20 * 48000, "gainDb": 0.0, "duck": None}
        out, exp, wd, _ = self._render("quiet.mkv", "music", 1, music=music)
        y = _pcm(out, wd, 0, "m.f32")
        self.assertAlmostEqual(len(y) / 48000, exp, delta=1 / 60)

        def ref(n):  # the bed at output sample n (one timeline from 0, the batch join included)
            t = n / 48000
            return 0.25 * math.sin(2 * math.pi * (220 * t + 15 * t * t))

        def corr(a, b):
            xs, ys = y[a:b], [ref(n) for n in range(a, b)]
            num = sum(p * q for p, q in zip(xs, ys))
            return num / math.sqrt(sum(p * p for p in xs) * sum(q * q for q in ys) or 1)
        for a, b, what in ((1.0, 2.0, "first batch"), (7.4, 7.85, "the batch join"), (12.0, 13.0, "second batch")):
            c = corr(int(a * 48000), int(b * 48000))
            self.assertGreater(c, 0.98, f"music at {what} follows the one timeline (correlation {c:.3f})")
        env = [_rms(y, i, i + 480) for i in range(int(7.3 * 48000), int(7.95 * 48000), 480)]
        self.assertGreater(min(env) / max(env), 0.9, "the bed keeps its level under the join (no dip, no doubling)")


class Step(unittest.TestCase):
    """clipper._long_video always writes DIR/long/long.json (the studio keeps the recording until it says made,
    skipped or off) and never raises."""

    def _run(self, d, **kw):
        import argparse
        import clipper  # noqa: PLC0415
        a = argparse.Namespace(out=os.path.join(d, "run"), data_dir=d, recording=None, **kw)
        os.makedirs(a.out, exist_ok=True)
        st = clipper._long_video(a)
        with open(os.path.join(a.out, lv.SUBDIR, lv.STATUS), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["status"], st["status"])
        return st

    def test_flag_off(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, cc.LOCAL_FLAGS), "w", encoding="utf-8") as f:
                json.dump({"flags": {lv.FLAG: False}}, f)
            self.assertEqual(self._run(d)["status"], "off")

    def test_abandoned_attempts_cleared_on_every_path(self):
        # Codex D406 re-review: a retry that ends early (flag off, no recording) still removes a killed attempt's folder
        for flag in (False, True):
            with tempfile.TemporaryDirectory() as d:
                with open(os.path.join(d, cc.LOCAL_FLAGS), "w", encoding="utf-8") as f:
                    json.dump({"flags": {lv.FLAG: flag}}, f)
                old = os.path.join(d, "run", lv.SUBDIR, "clips", lv.CLIP_ID, lv.ATTEMPT_PREFIX + "x")
                os.makedirs(old)
                open(os.path.join(old, "part-000.mp4"), "wb").close()
                self.assertIn(self._run(d)["status"], ("off", "skipped"))
                self.assertFalse(os.path.exists(old))

    def test_status_names_its_recording(self):
        with tempfile.TemporaryDirectory() as d:
            rec = os.path.join(d, "h.mkv")
            open(rec, "wb").close()
            import argparse
            import clipper  # noqa: PLC0415
            a = argparse.Namespace(out=os.path.join(d, "run"), data_dir=d, recording=rec, detect_ran=True)
            os.makedirs(a.out, exist_ok=True)
            st = clipper._long_video(a)
            self.assertEqual(st["recording"], "h.mkv")
            self.assertEqual(st["recordingPath"], os.path.abspath(rec))  # Codex D406: bound to the file, not its name
            self.assertEqual(sorted(st["recordingId"]), ["ino", "mtimeNs", "size"])
            self.assertEqual(st["recordingId"]["size"], "0")

    def test_no_recording(self):
        with tempfile.TemporaryDirectory() as d:
            st = self._run(d)  # one call: two calls could straddle a second and differ in their time stamp (flaky)
            self.assertEqual(st["status"], "skipped")
            self.assertEqual(st["reason"], "the stream was not recorded")

    def test_error_is_a_failed_status(self):
        with tempfile.TemporaryDirectory() as d:
            rec = os.path.join(d, "h.mkv")
            open(rec, "wb").close()
            import argparse
            import clipper  # noqa: PLC0415
            a = argparse.Namespace(out=os.path.join(d, "run"), data_dir=d, recording=rec, detect_ran=True)
            os.makedirs(a.out, exist_ok=True)
            st = clipper._long_video(a)  # no detector hits in the run folder
            self.assertEqual(st["status"], "failed")
            self.assertIn("no detector hits", st["reason"])


class Names(unittest.TestCase):
    def test_kind_and_h_canvas(self):
        self.assertEqual(pub.kind_of("X1", lv.TOOL), "long-highlights")
        rdoc = {"tool": lv.TOOL, "recording": "alpha-20261118-200000.mkv",
                "clips": [{"id": "X1", "start": 0.0, "end": 900.0, "labels": [],
                           "pieces": [{"start": 60.0, "end": 80.0, "kills": 3}, {"start": 200.0, "end": 230.0, "kills": 4}],
                           "files": [{"layout": lv.LAYOUT, "file": lv.FILE}]}]}
        (_, _, kind, when, label, canvas), = pub.name_rows(rdoc, "codm", {})
        self.assertEqual((kind, label, canvas), ("long-highlights", "kills-7", "h"))
        name = names.clip_name("codm", kind, when, label, 1, canvas)
        self.assertRegex(name, names.NAME_RE)
        self.assertTrue(name.startswith("codm_long-highlights_20261118-200100_kills-7_01_h"))


if __name__ == "__main__":
    unittest.main()
