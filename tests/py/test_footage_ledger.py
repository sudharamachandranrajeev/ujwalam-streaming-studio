# SPDX-License-Identifier: GPL-3.0-or-later
"""6h D1+D2 (D466): no repeated footage across uploads. Overlap math, the allocator's choices and hard limits, the
ledger write from a render plan, posted state read from the post store, the long video's 30 % limit, BeatDrop's ledger
order, and that an empty ledger picks the same moments as before where nothing overlaps. Synthetic data only."""
import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import footage_ledger as fl  # noqa: E402
import long_video as lv  # noqa: E402

CFG = fl.load_config()
REC = "rec-20261130-120000.mkv"


def sp(t0, t1, rec=REC, wall0=None):
    return fl.span(rec, t0, t1, wall0)


def cand(cid, kind, score, *pieces):
    return {"id": cid, "kind": kind, "score": score, "spans": [sp(a, b) for a, b in pieces]}


class OverlapMath(unittest.TestCase):
    def test_overlap_same_recording(self):
        self.assertEqual(fl.overlap(sp(0, 10), sp(5, 20)), 5.0)
        self.assertEqual(fl.overlap(sp(0, 10), sp(10, 20)), 0.0)

    def test_other_recording_uses_wall_clock_or_nothing(self):
        a = fl.span("replay-1.mkv", 10, 20, wall0=1000.0)  # wall 1010..1020
        b = fl.span(REC, 15, 30, wall0=1000.0)  # wall 1015..1030
        self.assertEqual(fl.overlap(a, b), 5.0)
        self.assertEqual(fl.overlap(fl.span("x.mkv", 0, 10), fl.span("y.mkv", 0, 10)), 0.0)

    def test_iou(self):
        self.assertAlmostEqual(fl.iou(sp(0, 10), sp(5, 15)), 5 / 15)
        self.assertEqual(fl.iou(sp(0, 10), sp(0, 10)), 1.0)
        self.assertEqual(fl.iou(sp(0, 10), sp(20, 30)), 0.0)

    def test_shared_counts_each_second_once(self):
        a = [sp(0, 10), sp(5, 12)]  # merged 0..12
        self.assertEqual(fl.seconds(a), 12.0)
        self.assertEqual(fl.shared(a, [sp(8, 20)]), 4.0)
        self.assertAlmostEqual(fl.shared_share(a, [sp(8, 20)]), 4 / 12)

    def test_gain(self):
        self.assertAlmostEqual(fl.gain(1.0, 0.0, CFG), 0.7)
        self.assertAlmostEqual(fl.gain(1.0, 1.0, CFG), 0.4)

    def test_config_is_data_and_unverified(self):
        self.assertEqual(CFG["status"], "unverified")
        self.assertTrue(CFG["source"])
        self.assertEqual(CFG["weights"], {"score": 0.7, "overlap": 0.3})
        self.assertEqual(CFG["windowDays"], 30)


class Allocator(unittest.TestCase):
    def test_empty_ledger_keeps_everything_in_order(self):
        cs = [cand("c01", "short", 3, (0, 20)), cand("c02", "short", 9, (40, 60)), cand("c03", "short", 1, (100, 115))]
        kept, dec = fl.allocate(cs, fl.View.empty(), CFG)
        self.assertEqual([c["id"] for c in kept], ["c01", "c02", "c03"])  # same moments, same order as before
        self.assertTrue(all(d["kept"] for d in dec))
        # inside a type the best gain is decided first (MMR greedy)
        self.assertEqual(dec[0]["id"], "c02")

    def test_posted_seconds_block_short_form(self):
        view = fl.View(posted_short=[sp(10, 30)])
        cs = [cand("c01", "short", 5, (0, 20)), cand("c02", "short", 4, (29.5, 50))]
        kept, dec = fl.allocate(cs, view, CFG)
        self.assertEqual([c["id"] for c in kept], ["c02"])  # 0.5 s touch is inside the tolerance
        self.assertIn("already posted", next(d for d in dec if d["id"] == "c01")["reason"])

    def test_half_shared_blocks_the_later_in_fill_order(self):
        reel = cand("W01", "match-reel", 10, (0, 60))
        mont = cand("M01", "montage", 99, (10, 40))  # 100 % of the shorter one inside the reel
        kept, dec = fl.allocate([mont, reel], fl.View.empty(), CFG)
        self.assertEqual([c["id"] for c in kept], ["W01"])  # match reels fill before montages
        self.assertIn("shares 100 %", next(d for d in dec if d["id"] == "M01")["reason"])

    def test_below_half_is_penalised_not_blocked(self):
        a = cand("M01", "montage", 10, (0, 20))
        b = cand("M02", "montage", 10, (15, 35))  # shares 5 of 20 s
        kept, dec = fl.allocate([a, b], fl.View.empty(), CFG)
        self.assertEqual(len(kept), 2)
        self.assertGreater(next(d for d in dec if d["id"] == "M02")["maxOverlap"], 0)

    def test_overlap_penalty_changes_the_pick_order(self):
        view = fl.View(rendered_short=[{"key": "x", "spans": [sp(0, 20)]}])
        a = cand("M01", "montage", 10, (0, 9))      # best score, but its footage is in a made video
        b = cand("M02", "montage", 9, (100, 109))
        _, dec = fl.allocate([a, b], view, CFG)
        self.assertEqual(dec[0]["id"], "M02")

    def test_rendered_unposted_video_blocks_at_half(self):
        view = fl.View(rendered_short=[{"key": "x", "spans": [sp(0, 30)]}])
        kept, _ = fl.allocate([cand("c01", "short", 1, (5, 25))], view, CFG)
        self.assertEqual(kept, [])

    def test_long_form_is_not_blocked_by_shared_footage(self):
        view = fl.View(rendered_short=[{"key": "x", "spans": [sp(0, 30)]}])
        kept, _ = fl.allocate([cand("X1", "long", 1, (0, 600))], view, CFG)
        self.assertEqual(len(kept), 1)


class LongVideoLimit(unittest.TestCase):
    def seg(self, a, b, score):
        return {"start": float(a), "end": float(b), "score": float(score)}

    def test_at_most_30_percent_from_posted_shorts(self):
        segs = [self.seg(0, 100, 10), self.seg(200, 300, 9), self.seg(400, 500, 8), self.seg(600, 700, 1)]
        view = fl.View(posted_short=[sp(0, 100), sp(200, 250)])  # 150 of 400 s = 37.5 %
        keep, dropped = fl.long_limit(segs, lambda g: sp(g["start"], g["end"]), view, CFG)
        self.assertEqual([g["start"] for g in dropped], [0.0])  # most posted seconds first
        tot = sum(g["end"] - g["start"] for g in keep)
        self.assertLessEqual(50 / tot, 0.3)

    def test_fit_with_no_overlap_drops_as_before(self):
        segs = [self.seg(0, 100, 5), self.seg(200, 300, 1), self.seg(400, 500, 9)]
        plain = lv.fit(segs, 250, None)
        pen = lv.fit(segs, 250, None, penalty=lambda g: (0.7, 0.3, 0.0))
        self.assertEqual(plain, pen)

    def test_fit_penalty_drops_reused_footage_first(self):
        segs = [self.seg(0, 100, 5), self.seg(200, 300, 4), self.seg(400, 500, 9)]
        pen = lv.fit(segs, 250, None, penalty=lambda g: (0.7, 0.3, 1.0 if g["start"] == 0 else 0.0))
        self.assertEqual([g["start"] for g in pen[1]], [0.0])


class LedgerStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = self.tmp.name
        self.run = os.path.join(self.data, "clips", "runs", "alpha-20261130-120000")
        os.makedirs(os.path.join(self.run, "montage", "clips", "M01"))
        self.video = os.path.join(self.run, "montage", "clips", "M01", "montage-v.mp4")
        with open(self.video, "wb") as f:
            f.write(b"not a real video")

    def tearDown(self):
        self.tmp.cleanup()

    def doc(self):
        return {"recording": REC, "clips": [
            {"id": "M01", "start": 0.0, "end": 30.0, "score": 4,
             "pieces": [{"start": 100.0, "end": 110.0, "kills": 2}, {"start": 200.0, "end": 215.0, "kills": 1}],
             "files": [{"layout": "montage-v", "file": "montage-v.mp4"}]},
            {"id": "M02", "start": 0.0, "end": 20.0, "pieces": [{"start": 1.0, "end": 2.0}], "files": []}]}

    def test_write_from_render_plan(self):
        n = fl.record_render(self.data, "alpha-20261130-120000", "montage", os.path.join(self.run, "montage"),
                             self.doc(), kind="montage", wall0=1000.0)
        self.assertEqual(n, 1)  # a row without a file made nothing
        import sqlite3
        con = sqlite3.connect(fl.db_path(self.data))
        try:
            outs = con.execute("SELECT out_id, kind, form, superseded FROM output").fetchall()
            segs = con.execute("SELECT rec, t0, t1, w0, w1 FROM segment ORDER BY t0").fetchall()
            sha = con.execute("SELECT sha256 FROM file").fetchone()[0]
        finally:
            con.close()
        self.assertEqual(outs, [("M01", "montage", "short", 0)])
        self.assertEqual(segs, [(REC, 100.0, 110.0, 1100.0, 1110.0), (REC, 200.0, 215.0, 1200.0, 1215.0)])
        self.assertEqual(sha, fl.sha256_file(self.video))
        view = fl.View.load(self.data, CFG)
        self.assertEqual(len(view.rendered_short), 1)
        self.assertEqual(view.posted_short, [])
        # the same run folder made again: excluded from its own selection, then superseded by the new rows
        self.assertEqual(fl.View.load(self.data, CFG, exclude=("alpha-20261130-120000", "montage")).rendered_short, [])
        fl.record_render(self.data, "alpha-20261130-120000", "montage", os.path.join(self.run, "montage"), self.doc(),
                         kind="montage")
        self.assertEqual(len(fl.View.load(self.data, CFG).rendered_short), 1)

    def test_posted_state_from_the_post_store(self):
        fl.record_render(self.data, "alpha-20261130-120000", "montage", os.path.join(self.run, "montage"), self.doc(),
                         kind="montage")
        sha = fl.sha256_file(self.video)
        os.makedirs(os.path.join(self.data, "posting"))
        now = time.time()
        iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now - 3600))
        with open(os.path.join(self.data, "posting", "ledger.json"), "w", encoding="utf-8") as f:
            json.dump({"version": 1, "entries": {f"{sha}:youtube-shorts": {
                "sha256": sha, "target": "youtube-shorts", "status": "uploaded", "updatedAt": iso}}}, f)
        view = fl.View.load(self.data, CFG, now=now)
        self.assertEqual(len(view.posted_short), 2)
        self.assertEqual(view.rendered_short, [])
        # older than the window: no longer counts
        old = fl.View.load(self.data, CFG, now=now + 31 * fl.DAY)
        self.assertEqual(old.posted_short, [])
        # a draft is not posted
        with open(os.path.join(self.data, "posting", "ledger.json"), "w", encoding="utf-8") as f:
            json.dump({"version": 1, "entries": {f"{sha}:youtube-shorts": {
                "sha256": sha, "target": "youtube-shorts", "status": "draft", "updatedAt": iso}}}, f)
        self.assertEqual(fl.View.load(self.data, CFG, now=now).posted_short, [])

    def test_instagram_queue_counts_as_posted(self):
        fl.record_render(self.data, "alpha-20261130-120000", "montage", os.path.join(self.run, "montage"), self.doc(),
                         kind="montage")
        sha = fl.sha256_file(self.video)
        os.makedirs(os.path.join(self.data, "posting"))
        iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
        with open(os.path.join(self.data, "posting", "instagram-queue.json"), "w", encoding="utf-8") as f:
            json.dump({"version": 1, "items": {f"{sha[:16]}.youtube-shorts": {
                "id": f"{sha[:16]}.youtube-shorts", "state": "done", "postedAt": iso}}}, f)
        self.assertEqual(len(fl.View.load(self.data, CFG).posted_short), 2)

    def test_live_clip_rows_use_their_save_and_wall_clock(self):
        row = {"id": "L01", "start": 11.0, "end": 41.0, "wallStart": 5011.0, "source": "replay-V-1.mkv"}
        s = fl.row_spans(row, "live-saves", None)
        self.assertEqual((s[0]["rec"], s[0]["w0"], s[0]["w1"]), ("replay-V-1.mkv", 5011.0, 5041.0))
        self.assertEqual(fl.kind_of(row, "short", CFG), "live-clip")
        self.assertEqual(fl.kind_of({"id": "c01"}, "short", CFG), "short")

    def test_flag_off_or_no_ledger_gives_no_view_or_empty(self):
        v = fl.View.load(self.data, CFG)
        self.assertEqual((v.posted_short, v.rendered_short), ([], []))


class ClipperHooks(unittest.TestCase):
    LIM = {"minSec": 10, "maxSec": 60}

    def plans(self):
        return [{"pieces": [{"start": 0.0, "end": 10.0, "kills": 2}, {"start": 50.0, "end": 62.0, "kills": 1}],
                 "seconds": 22.0, "kills": 3, "score": 5, "peaks": [5.0, 60.0], "medals": [{"t": 6.0}, {"t": 61.0}]}]

    def test_trim_with_empty_ledger_changes_nothing(self):
        import clipper
        p = self.plans()
        self.assertEqual(clipper._footage_trim(fl.View.empty(), p, REC, None, self.LIM, "montage"), p)

    def test_trim_drops_posted_pieces_and_their_peaks(self):
        import clipper
        got = clipper._footage_trim(fl.View(posted_short=[sp(0, 10)]), self.plans(), REC, None, self.LIM, "montage")
        self.assertEqual(len(got), 1)
        self.assertEqual([p["start"] for p in got[0]["pieces"]], [50.0])
        self.assertEqual((got[0]["kills"], got[0]["seconds"], got[0]["peaks"]), (1, 12.0, [60.0]))
        self.assertEqual(got[0]["medals"], [{"t": 61.0}])

    def test_trim_drops_a_reel_below_its_minimum(self):
        import clipper
        got = clipper._footage_trim(fl.View(posted_short=[sp(50, 62)]), self.plans(), REC, None,
                                    {"minSec": 15, "maxSec": 60}, "montage")
        self.assertEqual(got, [])

    def test_pick_keeps_order_and_items(self):
        import clipper
        items = [{"id": "c01", "start": 0, "end": 20, "score": 1}, {"id": "c02", "start": 5, "end": 22, "score": 9}]
        got = clipper._footage_pick(fl.View.empty(), items, lambda c: "short",
                                    lambda c: [sp(c["start"], c["end"])], "render")
        self.assertEqual([c["id"] for c in got], ["c02"])  # 15 of 17 s shared: the better one is made
        far = [{"id": "c01", "start": 0, "end": 20, "score": 1}, {"id": "c02", "start": 40, "end": 60, "score": 9}]
        self.assertEqual(clipper._footage_pick(fl.View.empty(), far, lambda c: "short",
                                               lambda c: [sp(c["start"], c["end"])], "render"), far)


class BeatDropOrder(unittest.TestCase):
    def test_view_on_recording_clock(self):
        view = fl.View(posted_short=[fl.span("replay.mkv", 0, 10, wall0=1100.0)],
                       rendered_short=[{"key": "x", "spans": [sp(50, 60)]}])
        bv = fl.beatdrop_view(view, REC, 1000.0, CFG)
        self.assertEqual(bv["posted"], [(100.0, 110.0)])
        self.assertIn((50.0, 60.0), bv["used"])
        self.assertTrue(fl.inside(105.0, bv["posted"]))
        self.assertEqual(fl.uses(55, 58, bv["used"]), 1)
        self.assertEqual(fl.uses(70, 80, bv["used"]), 0)

    def test_planner_order_and_posted_kills(self):
        import beatdrop as bd
        P = bd._Planner.__new__(bd._Planner)
        P.rfps = 1.0
        P.st = lambda m: m["frame"] / P.rfps
        P.footage = {"posted": [(100.0, 110.0)], "used": [(200.0, 205.0)], "momentSec": 0.5,
                     "weights": {"score": 0.7, "overlap": 0.3}}
        q = [{"frame": 105, "strength": 9}, {"frame": 202, "strength": 8}, {"frame": 300, "strength": 7.9}]
        got = P._ledger_order(q)
        self.assertEqual([m["frame"] for m in got], [300, 202])  # posted kill gone; used one after the fresh one
        P.footage = {"posted": [], "used": [], "momentSec": 0.5, "weights": {"score": 0.7, "overlap": 0.3}}
        self.assertEqual([m["frame"] for m in P._ledger_order(q)], [105, 202, 300])  # empty ledger: strength order


if __name__ == "__main__":
    unittest.main()
