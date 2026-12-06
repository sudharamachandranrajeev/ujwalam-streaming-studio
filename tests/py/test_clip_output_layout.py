# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 output layout (user 2026-11-08, D298 proposed): naming convention, publish to the clips folder (finished videos
only), the upload list in app data, used replay saves deleted, tidy dry run, validate audio facts."""

import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_names as names  # noqa: E402
import clip_publish as pub  # noqa: E402
import clip_validate as val  # noqa: E402

WHEN = datetime(2026, 11, 8, 18, 58, 9)
LAYOUTS = {"stream-v": {"id": "stream-v", "kind": "canvas", "input": "v"}, "full-crop": {"id": "full-crop", "kind": "crop"}}
WEIGHTS = {"M3:Triple Kill": 3, "M3:Fury Kill": 4, "X1": 5}


def write(p, data=b"x"):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb" if isinstance(data, bytes) else "w", **({} if isinstance(data, bytes) else {"encoding": "utf-8"})) as f:
        f.write(data)


def read_json(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


class NameTests(unittest.TestCase):
    def test_convention(self):
        n = names.clip_name("codm", "montage", WHEN, names.label_for("montage", kills=12), 1, "v")
        self.assertEqual(n, "codm_montage_20261108-185809_kills-12_01_v.mp4")
        self.assertRegex(n, names.NAME_RE)
        self.assertEqual(names.day_folder(WHEN), "2026-11-08")

    def test_short_label_is_the_strongest_medal(self):
        self.assertEqual(names.label_for("short", ["Triple Kill", "Fury Kill", "On a 5 killstreak"], det_weights=WEIGHTS),
                         "fury-kill")
        self.assertEqual(names.label_for("short", [], det_weights=WEIGHTS), "highlight")
        self.assertEqual(names.label_for("won-reel", ["VICTORY", "7 kill(s)"], kills=7), "victory-kills-7")
        self.assertEqual(names.label_for("won-reel", ["DEFEAT", "11 kill(s)"], kills=11), "defeat-kills-11")
        self.assertEqual(names.label_for("won-reel", kills=7), "match-kills-7", "result not read: never claims a win")

    def test_canvas_suffix(self):
        self.assertEqual(names.canvas_suffix(LAYOUTS["stream-v"]), "v")
        self.assertEqual(names.canvas_suffix(LAYOUTS["full-crop"]), "v-full-crop")
        self.assertEqual(names.canvas_suffix({"canvas": "h"}), "h")

    def test_free_name_never_overwrites(self):
        taken = {"a_01.mp4", "a_02.mp4"}
        self.assertEqual(names.free_name(lambda n: n in taken, lambda i: f"a_{i:02d}.mp4", 1), ("a_03.mp4", 3))

    def test_bad_kind(self):
        with self.assertRaises(ValueError):
            names.clip_name("codm", "reel", WHEN, "x", 1, "v")


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ujw-pub-")
        self.data = os.path.join(self.d, "data")
        self.work = os.path.join(self.data, "clips", "runs", "practice-h-20261108-185525")
        self.clips = os.path.join(self.d, "My Clips")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def _run(self, report_ok=(True, False)):
        rdoc = {"tool": "clipper", "recording": "practice-h-20261108-185525.mkv", "clips": [
            {"id": "c01", "start": 120.0, "end": 140.0, "labels": ["Triple Kill"],
             "files": [{"layout": "stream-v", "file": "stream-v.mp4"}]},
            {"id": "c02", "start": 300.0, "end": 320.0, "files": [{"layout": "stream-v", "file": "stream-v.mp4"}]}]}
        write(os.path.join(self.work, "render.json"), json.dumps(rdoc))
        write(os.path.join(self.work, "report.json"), json.dumps({"results": [
            {"id": "c01", "file": "stream-v.mp4", "ok": report_ok[0]}, {"id": "c02", "file": "stream-v.mp4", "ok": report_ok[1]}]}))
        for c in ("c01", "c02"):
            write(os.path.join(self.work, "clips", c, "stream-v.mp4"), b"video")
        write(os.path.join(self.work, "candidates.json"), "{}")

    def test_only_passing_videos_reach_the_clips_folder_by_the_convention(self):
        self._run()
        rows = pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual(len(rows), 1)
        day = os.path.join(self.clips, "2026-11-08")
        self.assertEqual(os.listdir(self.clips), ["2026-11-08"], "no run folders, no analysis files")
        self.assertEqual(os.listdir(day), ["codm_short_20261108-185725_triple-kill_01_v.mp4"])
        self.assertTrue(os.path.isfile(os.path.join(self.work, "clips", "c01", "stream-v.mp4")), "run folder keeps its copy")
        up = read_json(os.path.join(self.data, "clips", "uploads.json"))
        self.assertEqual([x["kind"] for x in up["files"]], ["short"])
        self.assertEqual(up["files"][0]["posted"], [])
        self.assertTrue(os.path.isfile(os.path.join(self.work, pub.PUBLISHED)))

    def test_publish_again_adds_nothing_and_never_overwrites(self):
        self._run((True, True))
        pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual(pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS), [], "already published")
        day = os.path.join(self.clips, "2026-11-08")
        self.assertEqual(len(os.listdir(day)), 2)
        os.remove(os.path.join(self.work, pub.PUBLISHED))  # a fresh run of the same recording: names never collide
        pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        files = os.listdir(day)
        self.assertEqual(len(files), 4)
        self.assertIn("codm_short_20261108-185725_triple-kill_02_v.mp4", files)
        up = read_json(os.path.join(self.data, "clips", "uploads.json"))
        self.assertEqual(len(up["files"]), 4)

    def test_montage_kind_label_and_time(self):
        mont = os.path.join(self.work, "montage")
        rdoc = {"tool": "clipper.montage", "recording": "practice-h-20261108-185525.mkv", "clips": [
            {"id": "M01", "start": 0.0, "end": 36.0, "pieces": [{"start": 400.0, "end": 404.5, "kills": 2},
                                                                {"start": 100.0, "end": 104.5, "kills": 1}],
             "files": [{"layout": "montage-v", "file": "montage-v.mp4"}]},
            {"id": "W01", "start": 0.0, "end": 50.0, "labels": ["VICTORY", "1 kill(s)"],
             "pieces": [{"start": 10.0, "end": 14.5, "kills": 1}],
             "files": [{"layout": "montage-v", "file": "montage-v.mp4"}]}]}
        write(os.path.join(mont, "render.json"), json.dumps(rdoc))
        write(os.path.join(mont, "report.json"), json.dumps({"results": [
            {"id": "M01", "file": "montage-v.mp4", "ok": True}, {"id": "W01", "file": "montage-v.mp4", "ok": True}]}))
        for c in ("M01", "W01"):
            write(os.path.join(mont, "clips", c, "montage-v.mp4"))
        pub.publish(mont, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual(sorted(os.listdir(os.path.join(self.clips, "2026-11-08"))),
                         ["codm_montage_20261108-185705_kills-3_01_v.mp4", "codm_won-reel_20261108-185535_victory-kills-1_01_v.mp4"])

    def test_a_file_with_its_start_frame_is_marked_for_the_cover(self):
        rdoc = {"tool": "clipper.montage", "recording": "practice-h-20261108-185525.mkv", "clips": [
            {"id": "M01", "start": 0.0, "end": 9.0, "pieces": [{"start": 400.0, "end": 409.0, "kills": 2}],
             "thumbnail": {"file": "thumbnail.png", "at": 402.3, "lines": []},
             "files": [{"layout": "montage-v", "file": "montage-v.mp4", "thumbnail": True}]},
            {"id": "M02", "start": 0.0, "end": 9.0, "pieces": [{"start": 500.0, "end": 509.0, "kills": 2}],
             "files": [{"layout": "montage-v", "file": "montage-v.mp4"}]}]}
        mont = os.path.join(self.work, "montage")
        write(os.path.join(mont, "render.json"), json.dumps(rdoc))
        write(os.path.join(mont, "report.json"), json.dumps({"results": [
            {"id": c, "file": "montage-v.mp4", "ok": True} for c in ("M01", "M02")]}))
        for c in ("M01", "M02"):
            write(os.path.join(mont, "clips", c, "montage-v.mp4"))
        rows = pub.publish(mont, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual([r.get("thumbnail") for r in rows], [True, None])
        up = read_json(os.path.join(self.data, "clips", "uploads.json"))["files"]
        self.assertEqual([r.get("thumbnail") for r in up], [True, None], "RP6: posting takes the cover from frame 0")

    def test_music_provenance_goes_to_the_row_and_the_sidecar(self):
        """Codex BD review (D414): each clip's music record from render.json reaches uploads.json and <video>.music.json;
        an older entry without the record writes neither (posting then refuses a montage)."""
        self.assertIsNone(pub.music_provenance({"id": "x"}))
        self.assertEqual(pub.music_provenance({"music": None}), {"source": "none"})
        self.assertEqual(pub.music_provenance({"music": {"seed": 1, "total": 9}}), {"source": "generated"})
        self.assertEqual(pub.music_provenance({"music": {"source": "made-here", "was": "t"}}), {"source": "generated"})
        self.assertEqual(pub.music_provenance({"music": {"source": "folder", "track": "t1"}}), {"source": "user-folder", "track": "t1"})
        self.assertEqual(pub.music_provenance({"music": {"source": "ncs", "trackId": "a", "credit": None}}),
                         {"source": "ncs", "trackId": "a", "credit": None})
        self.assertEqual(pub.music_provenance({"music": {"track": "t", "source": "other"}}), {"source": "unknown"})
        self.assertEqual(pub.music_provenance({"music": "x"}), {"source": "unknown"})
        # fail closed: a render that keeps records (musicRecords) but wrote none for a clip -> unknown, never legacy
        self.assertEqual(pub.music_provenance({"id": "x"}, True), {"source": "unknown"})
        recs = {"M01": {"source": "folder", "track": "t1"}, "M02": {"seed": 3, "total": 9.0}, "M03": None}
        clips = [{"id": c, "start": 0.0, "end": 9.0, "pieces": [{"start": 100.0 * (i + 1), "end": 100.0 * (i + 1) + 9, "kills": 2}],
                  **({"music": m} if c != "M03" else {}), "files": [{"layout": "montage-v", "file": "montage-v.mp4"}]}
                 for i, (c, m) in enumerate(recs.items())]
        mont = os.path.join(self.work, "montage")
        write(os.path.join(mont, "render.json"), json.dumps({"tool": "clipper.montage", "recording": "practice-h-20261108-185525.mkv", "clips": clips}))
        write(os.path.join(mont, "report.json"), json.dumps({"results": [{"id": c, "file": "montage-v.mp4", "ok": True} for c in recs]}))
        for c in recs:
            write(os.path.join(mont, "clips", c, "montage-v.mp4"))
        rows = pub.publish(mont, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual([r.get("music") for r in rows], [{"source": "user-folder", "track": "t1"}, {"source": "generated"}, None])
        up = read_json(os.path.join(self.data, "clips", "uploads.json"))["files"]
        self.assertEqual([r.get("music") for r in up], [r.get("music") for r in rows])
        self.assertEqual([r.get("video") for r in up], [pub.video_binding(r["file"]) for r in rows], "rows bound to their video")
        for r in rows:
            side = r["file"] + pub.MUSIC_SIDECAR
            if r.get("music"):
                self.assertEqual(read_json(side), {"version": 1, "music": r["music"], "video": pub.video_binding(r["file"])})
                self.assertEqual(set(read_json(side)["video"]), {"size", "head", "tail"})
            else:
                self.assertFalse(os.path.exists(side))
        # a new render (musicRecords set) whose clip has no record fails closed: unknown in the row and the sidecar
        live = os.path.join(self.work, "live")
        write(os.path.join(live, "render.json"), json.dumps({"tool": "clipper", "musicRecords": 1, "recording": "live-saves",
                                                             "clips": [dict(clips[2], id="L01")]}))
        write(os.path.join(live, "report.json"), json.dumps({"results": [{"id": "L01", "file": "montage-v.mp4", "ok": True}]}))
        write(os.path.join(live, "clips", "L01", "montage-v.mp4"))
        lrows = pub.publish(live, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual([r.get("music") for r in lrows], [{"source": "unknown"}])
        self.assertEqual(read_json(lrows[0]["file"] + pub.MUSIC_SIDECAR)["music"], {"source": "unknown"})
        # Codex verify: publish wrote the provenance start once, before the videos landed; it is never moved
        since = read_json(os.path.join(self.data, "clips", "music-provenance.json"))["since"]
        self.assertEqual(pub.ensure_provenance_since(self.data), since)

    def test_every_render_writer_keeps_music_records(self):
        """Codex verify (D414 item 6): every render.json clipper.py writes (plain variants, live saves, montage, long
        video) sets musicRecords and gives each clip entry its "music" record, so no new render reads as legacy."""
        import ast  # noqa: PLC0415
        src = open(os.path.join(os.path.dirname(pub.__file__), "clipper.py"), encoding="utf-8").read()
        tree = ast.parse(src)
        writers = 0

        def entry_keys(d):  # a literal entry, or a name bound to a literal dict (the countdown's `row`)
            if isinstance(d, ast.Name):
                d = next((n.value for n in ast.walk(tree) if isinstance(n, ast.Assign) and isinstance(n.value, ast.Dict)
                          and any(isinstance(t, ast.Name) and t.id == d.id for t in n.targets)
                          and "music" in [k.value for k in n.value.keys if isinstance(k, ast.Constant)]), None)
            return [k.value for k in d.keys if isinstance(k, ast.Constant)] if isinstance(d, ast.Dict) else []

        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and getattr(node.func, "id", "") == "write_json_atomic" and len(node.args) == 2):
                continue
            target, doc = node.args
            if not (isinstance(target, ast.Call) and any(isinstance(a, ast.Name) and a.id == "RENDER" for a in target.args)):
                continue
            if isinstance(doc, ast.Name):  # 6h (D466): the doc is built first, then written and passed to the ledger
                bound = [n for n in ast.walk(tree) if isinstance(n, ast.Assign) and n.lineno < node.lineno
                         and any(isinstance(t, ast.Name) and t.id == doc.id for t in n.targets)]
                last = max(bound, key=lambda n: n.lineno, default=None)  # the assignment this write uses
                doc = last.value if last is not None else doc
            if not isinstance(doc, ast.Dict):
                continue
            writers += 1
            keys = [k.value for k in doc.keys if isinstance(k, ast.Constant)]
            self.assertIn("musicRecords", keys, f"render.json writer at line {node.lineno}")
            clips = doc.values[keys.index("clips")] if "clips" in keys else None
            if isinstance(clips, ast.List):  # a literal clip entry (the long video) must carry "music"
                for d in clips.elts:
                    self.assertIn("music", entry_keys(d), f"line {node.lineno}")
        self.assertEqual(writers, 5, "plain, live saves, montage, long video, countdown (RR1)")

    def test_live_clip_uses_its_wall_time(self):
        ts = WHEN.timestamp()
        rdoc = {"tool": "clipper", "recording": "live-saves", "clips": [
            {"id": "L01", "start": 30.0, "end": 50.0, "wallStart": ts, "labels": ["Triple Kill"], "source": "replay-V-20261108-185835.mkv",
             "files": [{"layout": "stream-v", "file": "stream-v.mp4"}]}]}
        rows = pub.name_rows(rdoc, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual(rows[0][3], WHEN)

    def test_publish_needs_a_report(self):
        self._run()
        os.remove(os.path.join(self.work, "report.json"))
        with self.assertRaises(Exception):
            pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)


class PublishCutShortTests(PublishTests):
    """D502 review 9: a publish cut short leaves no half-copied video, lists every file it finished, and a retry
    reuses a name it already put in place (never a second copy of the same clip)."""

    def test_a_copy_goes_through_a_part_file(self):
        self._run((True, True))
        seen, real_link, real_copy = [], os.link, shutil.copy2

        def no_link(*a, **k):
            raise OSError("no hard links here")

        def spy(src, dst, *a, **k):
            seen.append(dst)
            return real_copy(src, dst, *a, **k)
        pub.os.link, pub.shutil.copy2 = no_link, spy
        try:
            rows = pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        finally:
            pub.os.link, pub.shutil.copy2 = real_link, real_copy
        self.assertEqual([r["how"] for r in rows], ["copy", "copy"])
        self.assertTrue(seen and all(s.endswith(".mp4.part") for s in seen if s.endswith((".mp4", ".mp4.part"))), seen)
        day = os.path.join(self.clips, "2026-11-08")
        self.assertFalse([n for n in os.listdir(day) if n.endswith(".part")])

    def test_cut_short_then_retried_lists_each_file_and_publishes_each_once(self):
        self._run((True, True))
        real = pub._publish_subtitles
        calls = []

        def stop_on_second(*a):
            calls.append(a)
            if len(calls) == 2:
                raise KeyboardInterrupt("closed")
            return real(*a)
        pub._publish_subtitles = stop_on_second
        try:
            with self.assertRaises(KeyboardInterrupt):
                pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        finally:
            pub._publish_subtitles = real
        listed = read_json(os.path.join(self.work, pub.PUBLISHED))["files"]
        self.assertEqual([r["id"] for r in listed], ["c01"], "the first file is listed at once")
        day = os.path.join(self.clips, "2026-11-08")
        self.assertEqual(len(os.listdir(day)), 2, "the second video was put in place before the stop")
        rows = pub.publish(self.work, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        self.assertEqual([(r["id"], r["how"]) for r in rows], [("c02", "kept")], "its name is reused")
        self.assertEqual(len(os.listdir(day)), 2, "never a second copy")
        self.assertEqual([r["id"] for r in read_json(os.path.join(self.work, pub.PUBLISHED))["files"]], ["c01", "c02"])

class SavesAndTidyTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ujw-tidy-")
        self.rec = os.path.join(self.d, "Recordings")
        self.clips = os.path.join(self.d, "Clips")
        self.data = os.path.join(self.d, "data")
        for n in ("practice-h-20261108-185525.mkv", "practice-v-20261108-185525.mkv", "notes.txt"):
            write(os.path.join(self.rec, n))
        self.used = [os.path.join(self.rec, "replay", f"replay-{c}-20261108-185835.mkv") for c in "HV"]
        self.pending = [os.path.join(self.rec, "replay", f"replay-{c}-20261108-190822.mkv") for c in "HV"]
        self.manual = os.path.join(self.rec, "replay", "replay-H-20261108-191627.mkv")
        for p in self.used + self.pending + [self.manual]:
            write(p)
        saves = [{"at": "2026-11-08T18:58:36.365Z", "startBack": 27.23, "endBack": 3.69, "labels": ["Triple Kill"],
                  "files": [{"canvas": c, "path": p} for c, p in zip("HV", self.used)]},
                 {"at": "2026-11-08T19:08:22.777Z", "startBack": 30.0, "endBack": 10.0,
                  "files": [{"canvas": c, "path": p} for c, p in zip("HV", self.pending)]}]
        write(os.path.join(self.data, "live-clips", "s1", "saves.jsonl"), "\n".join(json.dumps(x) for x in saves) + "\n")
        run = os.path.join(self.clips, "practice-h-20261108-185525")
        write(os.path.join(run, "render.json"), json.dumps({"tool": "clipper", "recording": "live-saves", "clips": [
            {"id": "L01", "start": 32.22, "end": 55.76, "source": "replay-V-20261108-185835.mkv", "labels": ["Triple Kill"],
             "files": [{"layout": "stream-v", "file": "stream-v.mp4"}]}]}))
        write(os.path.join(run, "clips", "L01", "stream-v.mp4"), b"video")
        write(os.path.join(run, "detector-hits.jsonl"), "")
        self.run_dir = run

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_drop_used_saves_touches_host_replay_names_only(self):
        other = os.path.join(self.rec, "practice-h-20261108-185525.mkv")
        gone = pub.drop_used_saves(self.used + [other])
        self.assertEqual(sorted(gone), sorted(self.used))
        self.assertTrue(os.path.isfile(other))

    def test_tidy_dry_run_changes_nothing_and_lists_every_action(self):
        before = sorted(os.path.join(b, f) for b, _d, fs in os.walk(self.d) for f in fs)
        plan = pub.tidy_plan(self.rec, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        after = sorted(os.path.join(b, f) for b, _d, fs in os.walk(self.d) for f in fs)
        self.assertEqual(before, after, "the plan is read-only")
        by = {os.path.basename(a["src"]): a for a in plan}
        self.assertEqual(by["stream-v.mp4"]["action"], "rename")
        # the save's wall time in local time (any time zone): date folder and stamp agree
        self.assertEqual(os.path.dirname(os.path.dirname(by["stream-v.mp4"]["dst"])), self.clips)
        day = os.path.basename(os.path.dirname(by["stream-v.mp4"]["dst"]))
        self.assertRegex(day, r"^2026-11-0[89]$")
        self.assertRegex(os.path.basename(by["stream-v.mp4"]["dst"]),
                         "^codm_short_" + day.replace("-", "") + r"-\d{6}_triple-kill_01_v\.mp4$")
        self.assertEqual(by["detector-hits.jsonl"]["action"], "move")
        self.assertTrue(by["render.json"]["dst"].startswith(os.path.join(self.data, "clips", "runs")))
        for p in self.used:
            self.assertEqual(by[os.path.basename(p)]["action"], "delete")
        for p in self.pending + [self.manual]:
            self.assertEqual(by[os.path.basename(p)]["action"], "keep")
        self.assertEqual(by["practice-h-20261108-185525.mkv"]["action"], "keep")
        self.assertEqual(by["notes.txt"]["action"], "leave")

    def test_tidy_apply(self):
        plan = pub.tidy_plan(self.rec, self.clips, self.data, "codm", LAYOUTS, WEIGHTS)
        r = pub.apply_plan(plan, self.clips)
        self.assertEqual(r["skipped"], [])
        left = os.listdir(self.clips)
        self.assertEqual(len(left), 1, "run folder emptied and removed")
        self.assertRegex(left[0], r"^2026-11-0[89]$")
        for p in self.used:
            self.assertFalse(os.path.exists(p))
        for p in self.pending + [self.manual]:
            self.assertTrue(os.path.exists(p))
        self.assertTrue(os.path.isfile(os.path.join(self.data, "clips", "runs", "practice-h-20261108-185525", "render.json")))


class ValidateAudioTests(unittest.TestCase):
    INFO = {"duration": 20.0, "width": 1080, "height": 1920, "fps": 60.0, "vcodec": "h264", "pix_fmt": "yuv420p",
            "acodec": "aac", "has_audio": True, "size": 1000, "audio_tracks": 1}

    def test_dropped_track_fails(self):
        r = val.check_file(self.INFO, 20.0, {"width": 1080, "height": 1920}, {"targets": []}, source_tracks=2)
        self.assertFalse(r["ok"])
        self.assertIn("1 audio track(s) (source has 2)", r["issues"])
        self.assertTrue(val.check_file({**self.INFO, "audio_tracks": 2}, 20.0, {"width": 1080, "height": 1920},
                                       {"targets": []}, source_tracks=2)["ok"])

    def test_loudness_summary(self):
        text = ("[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:         -19.4 LUFS\n"
                "    Threshold: -29.6 LUFS\n\n  True peak:\n    Peak:       -1.3 dBFS\n")
        self.assertEqual(val.parse_loudness_summary(text), (-19.4, -1.3))
        self.assertEqual(val.parse_loudness_summary("Integrated loudness:\n I: -inf LUFS"), (None, None))


if __name__ == "__main__":
    unittest.main()
