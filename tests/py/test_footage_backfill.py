# SPDX-License-Identifier: GPL-3.0-or-later
"""6h D3 (D466): the footage ledger backfill from older render.json files. Idempotent, never deletes, origin "backfill"
with the evidence path, missing recordings still recorded, dry run writes nothing, bounded time resumes, off air only,
posted state of a backfilled reel read from the post store. Synthetic temp data dirs only."""
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import footage_ledger as fl  # noqa: E402

CFG = fl.load_config()
REC = "rec-20261120-200000.mkv"  # never exists on disk: the footage must still be recorded


def write(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f)


class Backfill(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = self.tmp.name
        self.runs = os.path.join(self.data, "clips", "runs")
        created = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 86400))
        # run A: a montage with pieces and a plain short clip
        a = os.path.join(self.runs, "run-a")
        self.video = os.path.join(a, "montage", "clips", "M01", "montage-v.mp4")
        os.makedirs(os.path.dirname(self.video))
        with open(self.video, "wb") as f:
            f.write(b"fake montage")
        write(os.path.join(a, "montage", "render.json"), {"createdAt": created, "recording": REC, "clips": [
            {"id": "M01", "start": 10, "end": 60, "pieces": [{"start": 10, "end": 20}, {"start": 40, "end": 60}],
             "files": [{"layout": "v", "file": "montage-v.mp4"}]},
            {"id": "M02", "start": 0, "end": 5, "pieces": [{"start": 0, "end": 5}], "files": []}]})  # nothing made
        write(os.path.join(a, "render.json"), {"createdAt": created, "recording": REC, "clips": [
            {"id": "C01", "start": 100, "end": 130, "files": [{"layout": "v", "file": "v.mp4"}]}]})
        # run B: a long video
        write(os.path.join(self.runs, "run-b", "long", "render.json"), {"createdAt": created, "recording": REC, "clips": [
            {"id": "X01", "start": 0, "end": 300, "pieces": [{"start": 200, "end": 260}],
             "files": [{"layout": "h", "file": "long-h.mp4"}]}]})
        # run C: no render.json (the fallback case)
        os.makedirs(os.path.join(self.runs, "run-c"))
        write(os.path.join(self.data, "clips", "uploads.json"), {"version": 1, "files": [
            {"file": "x.mp4", "run": os.path.join(self.runs, "run-a", "montage"), "posted": []},
            {"file": "y.mp4", "run": os.path.join(self.runs, "run-c"), "posted": []}]})

    def tearDown(self):
        self.tmp.cleanup()

    def rows(self, sql):
        con = sqlite3.connect(fl.db_path(self.data))
        try:
            return con.execute(sql).fetchall()
        finally:
            con.close()

    def test_backfill_records_once_with_origin_and_evidence(self):
        s = fl.backfill(self.data, cfg=CFG)
        self.assertTrue(s["complete"])
        self.assertEqual((s["runs"], s["renderFiles"], s["withPieces"], s["runsWithoutRender"]), (3, 3, 3, 1))
        self.assertEqual((s["uploads"], s["uploadsUnknownRun"]), (2, 1))
        self.assertEqual(s["outputs"], 3)
        outs = self.rows("SELECT out_id, kind, form, origin, evidence, recording FROM output ORDER BY out_id")
        self.assertEqual([o[:4] for o in outs], [("C01", "short", "short", "backfill"),
                                                 ("M01", "montage", "short", "backfill"),
                                                 ("X01", "long", "long", "backfill")])
        self.assertEqual(outs[1][4], "clips/runs/run-a/montage/render.json")
        self.assertEqual({o[5] for o in outs}, {REC})  # the recording is gone, its name and times stay
        segs = self.rows("SELECT t0, t1 FROM segment JOIN output ON output.id = segment.output_id "
                         "WHERE out_id = 'M01' ORDER BY t0")
        self.assertEqual(segs, [(10.0, 20.0), (40.0, 60.0)])
        sha = self.rows("SELECT sha256 FROM file JOIN output ON output.id = file.output_id WHERE out_id = 'M01'")[0][0]
        self.assertEqual(sha, fl.sha256_file(self.video))
        # again: nothing added, nothing removed
        s2 = fl.backfill(self.data, cfg=CFG)
        self.assertEqual((s2["added"], s2["outputs"], s2["alreadyDone"]), (0, 0, 3))
        self.assertEqual(len(self.rows("SELECT id FROM output")), 3)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM output WHERE superseded = 1")[0][0], 0)

    def test_run_recorded_at_render_time_is_left_alone(self):
        doc = {"recording": REC, "clips": [{"id": "C01", "start": 1, "end": 2, "files": [{"layout": "v", "file": "v"}]}]}
        fl.record_render(self.data, "run-a", "", os.path.join(self.runs, "run-a"), doc, cfg=CFG)
        s = fl.backfill(self.data, cfg=CFG)
        self.assertEqual(s["skippedRecorded"], 1)
        self.assertEqual(self.rows("SELECT origin, t0 FROM output JOIN segment ON output.id = segment.output_id "
                                   "WHERE run = 'run-a' AND scope = ''"), [("render", 1.0)])

    def test_dry_run_writes_nothing(self):
        s = fl.backfill(self.data, dry_run=True, cfg=CFG)
        self.assertEqual((s["added"], s["outputs"]), (3, 3))
        self.assertFalse(os.path.exists(fl.db_path(self.data)))

    def test_time_bound_resumes(self):
        ticks = iter([0.0, 0.0, 100.0, 100.0, 100.0, 100.0])
        s = fl.backfill(self.data, max_sec=10, cfg=CFG, clock=lambda: next(ticks, 100.0))
        self.assertFalse(s["complete"])
        self.assertEqual((s["added"], s["stopped"]), (1, "time"))
        s2 = fl.backfill(self.data, cfg=CFG)
        self.assertTrue(s2["complete"])
        self.assertEqual((s2["added"], s2["alreadyDone"]), (2, 1))
        self.assertEqual(len(self.rows("SELECT id FROM output")), 3)

    def test_backfill_once_only_off_air_and_only_once(self):
        self.assertTrue(fl.on(self.data))  # on by default (user-requested)
        self.assertIsNone(fl.backfill_once(self.data, CFG, live=lambda: True))
        self.assertIsNone(fl.backfill_once(self.data, CFG, live=lambda: None))  # unknown counts as on air
        self.assertFalse(os.path.exists(fl.db_path(self.data)))
        s = fl.backfill_once(self.data, CFG, live=lambda: False)
        self.assertTrue(s["complete"])
        self.assertIsNone(fl.backfill_once(self.data, CFG, live=lambda: False))  # done once: not again

    def test_backfilled_reel_counts_as_posted(self):
        fl.backfill(self.data, cfg=CFG)
        sha = fl.sha256_file(self.video)
        iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
        write(os.path.join(self.data, "posting", "ledger.json"), {"entries": [
            {"sha256": sha, "target": "youtube-shorts", "status": "posted", "publishAt": iso}]})
        v = fl.View.load(self.data, CFG)
        self.assertEqual(sorted((p["t0"], p["t1"]) for p in v.posted_short), [(10.0, 20.0), (40.0, 60.0)])


if __name__ == "__main__":
    unittest.main()
