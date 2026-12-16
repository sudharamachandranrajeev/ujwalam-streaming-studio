# SPDX-License-Identifier: GPL-3.0-or-later
"""D494 live gameplay events (services/clip/live_events.py) and the live worker's event and deferred-save paths.
Fixture: tests/fixtures/live-events/frames.json (hand-made scan rows, pack texts only). No OCR runs here."""

import json
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import game_pack  # noqa: E402
import live_events as lev  # noqa: E402
import live_worker as lw  # noqa: E402

PACK_DIR = os.path.join(cc.REPO_ROOT, "data", "games", "codm")
FIXTURE = os.path.join(HERE, "..", "fixtures", "live-events", "frames.json")


def pack():
    return game_pack.load_pack(PACK_DIR)


def shipped():
    p = pack()
    return lev.load_live_events(PACK_DIR, p), p


class LiveEventsTests(unittest.TestCase):
    def run_fixture(self, doc=None, p=None):
        if doc is None:
            doc, p = shipped()
        with open(FIXTURE, encoding="utf-8") as f:
            fx = json.load(f)
        le = lev.LiveEvents(doc, p)
        got = []
        for fr in fx["frames"]:
            for e in le.step(fr["t"], fr["rows"], fr["ownKillFeeds"], at_ms=1000 * fr["t"]):
                got.append((fr["t"], e))
        return fx, got

    def test_fixture_events_match(self):
        fx, got = self.run_fixture()
        want = [(x["t"], x["event"], x["detector"], x["label"], x.get("tier")) for x in fx["expected"]]
        have = [(t, e["event"], e["detector"], e.get("label"), e.get("tier")) for t, e in got]
        self.assertEqual(have, want)

    def test_every_event_carries_status_mode_time_seq(self):
        _, got = self.run_fixture()
        st = {d["id"]: d["status"] for d in pack()["detectors"]}
        for i, (t, e) in enumerate(got, 1):
            self.assertEqual(e["status"], st[e["detector"]])
            self.assertEqual(e["status"], "unverified", "every CODM detector is unverified (2026-12-06)")
            self.assertIn(e["mode"], ("mp", "br"))
            self.assertEqual((e["atMs"], e["seq"]), (1000 * t, i))

    def test_disabled_event_never_sent(self):
        doc, p = shipped()
        # the user's decision 2026-12-06 (D494): loss is on, under that name, unverified like the others
        self.assertTrue(next(e for e in doc["events"] if e["id"] == "loss")["enabled"])
        _, got = self.run_fixture(doc, p)
        self.assertIn((40, "loss", "unverified"), {(t, e["event"], e["status"]) for t, e in got})
        off = json.loads(json.dumps(doc))
        next(e for e in off["events"] if e["id"] == "loss")["enabled"] = False
        _, got = self.run_fixture(off, p)
        self.assertNotIn("loss", {e["event"] for _, e in got})
        for e in off["events"]:
            e["enabled"] = e["id"] == "loss"
        _, got = self.run_fixture(off, p)
        self.assertEqual([(t, e["event"], e.get("label")) for t, e in got], [(40, "loss", "DEFEAT")])

    def test_round_banner_is_not_a_match_end(self):
        """User 2026-12-10: Search and Destroy round wins and match wins are separate. The live check of that day
        sent win/loss (match-end FX) on every round banner; only a match-end banner may send them."""
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        row = {"detector": "W1", "signal": True, "why": [], "mode": "mp"}
        rnd = [dict(row, label=w, banner="round", subtitle="BOMB DEFUSED") for w in ("VICTORY", "DEFEAT")]
        self.assertEqual(le.step(10, rnd[:1], [], at_ms=10000), [])
        self.assertEqual(le.step(70, rnd[1:], [], at_ms=70000), [])
        self.assertEqual(le.step(130, [dict(row, label="VICTORY")], [], at_ms=130000), [], "no kind: never a match end")
        got = le.step(190, [dict(row, label="VICTORY", banner="match", subtitle=None)], [], at_ms=190000)
        self.assertEqual([(e["event"], e["label"]) for e in got], [("win", "VICTORY")])
        bad = json.loads(json.dumps(doc))
        next(e for e in bad["events"] if e["id"] == "win")["sources"][0]["banners"] = ["half"]
        with self.assertRaises(ValueError):
            lev.check_live_events(bad, p)

    def test_kill_counter_restart_counts_new_kills(self):
        """D494 review: a new scanner (size change) or match starts the kill counter again; its kills are not lost."""
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        self.assertEqual(len(le.step(1, [], ["M5", "M5", "M5"], at_ms=1000)), 3)
        got = le.step(2, [], ["M5"], at_ms=2000)  # counter restarted with one new kill
        self.assertEqual([e["event"] for e in got], ["kill"])
        self.assertEqual(le.step(3, [], ["M5"], at_ms=3000), [])
        self.assertEqual(len(le.step(4, [], ["M5", "M5"], at_ms=4000)), 1)

    def br_run(self, frames):
        """D510: frames of (t, ownKills or None, death detector or None, end screen) through the shipped BR count
        source; returns [(t, count)] of the kill events. Values follow the H1 traces of the two 2026-12-08 sessions
        (numbers and times only)."""
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        got = []
        for t, v, dead, end in frames:
            rows = [{"detector": dead[0], "label": dead[1], "signal": False, "why": ["negative_role"]}] if dead else []
            rd = {"H1": {"ownKills": v}} if v is not None else {}
            if end:
                rd["S2"] = {"end": True}
            got += [(t, e["count"]) for e in le.step(t, rows, (), at_ms=t, readings=rd, mode="br") if e["event"] == "kill"]
        return got

    @staticmethod
    def hold(t, v, n=2, step=2):
        return [(t + i * step, v, None, False) for i in range(n)]

    def test_br_counts_the_game_counter_not_knocks(self):
        """BR: one event per counter rise; B2 KNOCKED DOWN / ELIMINATED rows never count (user 2026-12-08)."""
        fr = self.hold(0, 0)
        for k in range(1, 10):
            fr += [(100 * k, None, None, False)]
            fr += self.hold(100 * k + 2, k)
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        knocks = [{"detector": "B2", "label": x, "signal": True, "why": []} for x in ("KNOCKED DOWN", "ELIMINATED")]
        sent = [e for t, v, _, _ in fr for e in le.step(t, knocks, (), at_ms=t,
                                                          readings={"H1": {"ownKills": v}} if v is not None else {},
                                                          mode="br") if e["event"] == "kill"]
        self.assertEqual([e["count"] for e in sent], list(range(1, 10)))
        self.assertTrue(all(e["detector"] == "H1" for e in sent))

    def test_br_new_match_counts_from_one(self):
        fr = self.hold(0, 0) + self.hold(10, 1) + self.hold(20, 2) + self.hold(30, 3)
        fr += self.hold(100, 0) + self.hold(200, 1) + self.hold(210, 2)
        self.assertEqual([c for _, c in self.br_run(fr)], [1, 2, 3, 1, 2])

    def test_br_teammate_counter_after_death_is_ignored(self):
        """17:43-17:47 on 2026-12-08: own 5, KILL CAM, then the spectated teammate's 1 and 2, then a new match."""
        fr = self.hold(0, 0) + [x for k in range(1, 6) for x in self.hold(10 * k, k)]
        fr += [(100, None, ("N1", "KILLCAM"), False)]
        fr += self.hold(102, 1) + self.hold(110, 2) + self.hold(120, 3)
        fr += self.hold(300, 0) + self.hold(400, 1)
        self.assertEqual([c for _, c in self.br_run(fr)], [1, 2, 3, 4, 5, 1])

    def test_br_redeploy_after_revival_flight_counts_again(self):
        fr = self.hold(0, 0) + self.hold(10, 1) + self.hold(20, 2)
        fr += [(30, None, ("N2", "Waiting for Revival Flight"), False)] + self.hold(32, 4)
        fr += self.hold(60, 2) + self.hold(70, 3)
        self.assertEqual([c for _, c in self.br_run(fr)], [1, 2, 3])

    def test_br_end_screen_ends_the_dead_state(self):
        fr = self.hold(0, 0) + self.hold(10, 1) + [(20, None, ("N1", "KILLCAM"), False), (40, None, None, True)]
        fr += self.hold(50, 1)
        self.assertEqual([c for _, c in self.br_run(fr)], [1, 1])

    def test_br_misreads_never_count(self):
        """One-frame jumps, falls to another value and jumps over maxJump are not the user's kills."""
        fr = self.hold(0, 0) + [(10, 7, None, False)] + self.hold(12, 1) + [(20, 0, None, False)] + self.hold(22, 2)
        fr += self.hold(30, 1) + self.hold(40, 9) + [(50, 4, None, False)] + self.hold(52, 3)
        self.assertEqual([c for _, c in self.br_run(fr)], [1, 2, 3])

    def test_br_first_reading_is_the_baseline(self):
        """Started mid-match at 4 kills: no events until the counter rises."""
        self.assertEqual(self.br_run(self.hold(0, 4) + self.hold(10, 5)), [(10, 5)])

    def test_names_come_from_the_pack_file(self):
        doc, p = shipped()
        doc = json.loads(json.dumps(doc))
        for e in doc["events"]:
            e["id"] = "x-" + e["id"]
        _, got = self.run_fixture(doc, p)
        self.assertTrue(got and all(e["event"].startswith("x-") for _, e in got))

    def test_check_rejects_unknown_detector_bad_label_and_why(self):
        doc, p = shipped()
        for bad in ({"detector": "Z9"}, {"detector": "M3", "labels": ["<b>"]}, {"detector": "M3", "allowWhy": ["any"]}):
            d = json.loads(json.dumps(doc))
            d["events"][0]["sources"] = [bad]
            with self.assertRaises(ValueError):
                lev.check_live_events(d, p)
        d = json.loads(json.dumps(doc))
        d["events"].append(dict(d["events"][0]))
        with self.assertRaises(ValueError):
            lev.check_live_events(d, p)

    def test_no_file_means_no_events(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(lev.load_live_events(tmp, pack()))

    def test_label_never_carries_odd_text(self):
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        out = le.step(1, [{"detector": "M1", "label": "<img src=x>", "signal": True, "why": []}], (), at_ms=1)
        self.assertEqual([(e["event"], e.get("label")) for e in out], [("mvp", None)])

    def test_bounded_memory(self):
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        for i in range(2000):
            le.step(i * 10, [{"detector": "M3", "label": f"Medal {i}", "signal": True, "why": []}], (), at_ms=i)
        self.assertLessEqual(len(le.seen), 257)

    def test_match_mode_from_s1_reading_and_hold(self):
        doc, p = shipped()
        le = lev.LiveEvents(doc, p)
        e1 = le.step(1.0, [], (), at_ms=1000, readings={"S1": {"gameMode": "hardpoint"}}, mode="mp")
        self.assertEqual([(e["event"], e["detector"], e["label"], e["mode"]) for e in e1],
                         [("match_mode", "S1", "hardpoint", "mp")])
        # Held while the same mode banner stays on screen
        self.assertEqual(le.step(2.0, [], (), at_ms=2000, readings={"S1": {"gameMode": "hardpoint"}}, mode="mp"), [])
        # Fires again after holdSec
        e3 = le.step(10.0, [], (), at_ms=10000, readings={"S1": {"gameMode": "control"}}, mode="mp")
        self.assertEqual([(e["event"], e["label"]) for e in e3], [("match_mode", "control")])


class EventSenderTests(unittest.TestCase):
    def test_sends_in_order_and_records_latency(self):
        calls = []
        s = lev.EventSender(lambda m, p: calls.append((m, p["seq"])), log=lambda m: None, wall_ms=lambda: 1500)
        for i in range(5):
            s.send({"seq": i, "atMs": 1000})
        s.flush()
        s.close()
        self.assertEqual(calls, [("game.event", i) for i in range(5)])
        self.assertEqual(s.stats()["latencyMs"], {"p50": 500, "p95": 500, "max": 500})

    def test_full_queue_drops_oldest_and_never_blocks(self):
        gate = __import__("threading").Event()
        got = []

        def call(m, p):
            gate.wait(5)
            got.append(p["seq"])
        s = lev.EventSender(call, log=lambda m: None, max_queue=3)
        t0 = time.monotonic()
        for i in range(20):
            s.send({"seq": i, "atMs": 0})
        self.assertLess(time.monotonic() - t0, 0.5, "send never waits for the host")
        gate.set()
        s.flush()
        s.close()
        self.assertGreaterEqual(s.dropped, 16)
        self.assertEqual(got[-3:], [17, 18, 19], "the newest events survive")

    def test_host_failure_logged_once_per_minute(self):
        logs = []

        def call(m, p):
            raise cc.ClipError("host game.event: URLError")
        s = lev.EventSender(call, log=logs.append)
        for i in range(4):
            s.send({"seq": i, "atMs": 0})
        s.flush()
        s.close()
        self.assertEqual(s.failed, 4)
        self.assertEqual(len(logs), 1)


class WorkerEventsAndDeferTests(unittest.TestCase):
    class Host:
        def __init__(self):
            self.calls = []

        def call(self, method, params=None):
            self.calls.append(method)
            return {"saved": [], "errors": []} if method == "replay.save" else {"ok": True}

    def worker(self, tmp):
        w = lw.Worker.__new__(lw.Worker)
        doc, p = shipped()
        w.events, w.sender, w.sent_events = lev.LiveEvents(doc, p), None, []
        w.host, w.clock, w.log, logs = self.Host(), lambda: 100.0, None, []
        w.log = logs.append
        w.out, w.stats, w.defer_saves = os.path.join(tmp, "s"), {"saves": 0, "spotted": 0, "events": 0, "errors": 0}, False
        return w, logs

    def test_events_from_rows_and_kill_counter(self):
        with tempfile.TemporaryDirectory() as tmp:
            w, _ = self.worker(tmp)
            scanner = type("S", (), {"kills": type("K", (), {"feeds": ["M5"]})()})()
            w._events(1.0, [{"detector": "M1", "label": "MVP", "signal": True, "why": [], "mode": "mp"}], scanner, 5)
            self.assertEqual([e["event"] for e in w.sent_events], ["kill", "mvp"])
            self.assertEqual(w.stats["events"], 2)

    def test_br_hud_counter_reaches_the_events(self):
        """D510: the scanner's OCR boxes in the H1 own_kills ROI become the BR count source's reading; none in MP."""
        with tempfile.TemporaryDirectory() as tmp:
            w, _ = self.worker(tmp)
            w.pack = pack()
            box = lambda v: {"text": str(v), "g": [0.20, 0.02, 0.22, 0.06]}  # noqa: E731 (inside the own_kills ROI)
            scanner = type("S", (), {"kills": type("K", (), {"feeds": []})(), "mode": "br", "boxes": [box(0)]})()
            for t, v in ((1, 0), (2, 0), (3, 1), (4, 1)):
                scanner.boxes = [box(v)]
                w._events(t, [], scanner, t)
            self.assertEqual([(e["event"], e["count"], e["mode"]) for e in w.sent_events], [("kill", 1, "br")])
            self.assertEqual(w._readings([box(3)], "mp"), {})

    def test_event_bug_never_stops_the_clipper(self):
        with tempfile.TemporaryDirectory() as tmp:
            w, logs = self.worker(tmp)
            w._events(1.0, None, None, 5)  # rows None: the step raises inside
            self.assertTrue(logs and "skipped a frame" in logs[0])

    def test_defer_only_while_live_and_recorded_and_no_feature_needs_saves(self):
        with tempfile.TemporaryDirectory() as tmp:
            w, _ = self.worker(tmp)
            self.assertFalse(w.set_air((True, False), saves_ok=False), "no recording: keep saving")
            self.assertFalse(w.set_air((True, True), saves_ok=True), "a live feature needs the saves")
            self.assertFalse(w.set_air((False, True), saves_ok=False), "off air: old behaviour")
            self.assertTrue(w.set_air((True, True), saves_ok=False))
            self.assertTrue(w.set_air(None, saves_ok=True), "unknown keeps the last choice")
            act = {"reason": "quiet", "score": 4, "labels": ["Double Kill"], "start": 70.0, "end": 95.0}
            row = w._save(act)
            self.assertEqual(w.host.calls, ["marker.add"], "marked, never saved from the replay buffer")
            self.assertTrue(row["deferred"])
            with open(os.path.join(w.out, "spotted.jsonl"), encoding="utf-8") as f:
                self.assertEqual(json.loads(f.readline())["labels"], ["Double Kill"])
            self.assertFalse(os.path.exists(os.path.join(w.out, "saves.jsonl")))

    def test_write_errors_are_logged_and_the_worker_goes_on(self):
        """D494 review: spotted.jsonl or saves.jsonl that cannot be written (full disk, a file in the way) never stop it."""
        with tempfile.TemporaryDirectory() as tmp:
            w, logs = self.worker(tmp)
            blocker = os.path.join(tmp, "blocker")
            with open(blocker, "w", encoding="utf-8") as f:
                f.write("x")
            w.out = os.path.join(blocker, "s")  # a folder under a file: makedirs raises OSError
            act = {"reason": "quiet", "score": 4, "labels": [], "start": 70.0, "end": 95.0}
            w.defer_saves = True
            self.assertTrue(w._save(act)["deferred"])
            w.defer_saves = False
            self.assertIn("files", w._save(act))
            self.assertEqual(w.stats["errors"], 2)
            self.assertEqual((w.stats["spotted"], w.stats["saves"]), (0, 0))
            self.assertTrue(any("could not write spotted.jsonl" in l for l in logs))
            self.assertTrue(any("could not write saves.jsonl" in l for l in logs))

    def test_saves_wanted_reads_the_launcher_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertTrue(lw.saves_wanted(tmp), "no file: old behaviour")
            os.makedirs(os.path.join(tmp, "clips"))
            path = os.path.join(tmp, cc.WORKER_FILE)
            for doc, want in (({"on": True}, True), ({"on": True, "saves": False}, False), ({"saves": True}, True)):
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(doc, f)
                self.assertEqual(lw.saves_wanted(tmp), want, doc)

    def test_air_state(self):
        class H:
            def __init__(self, s):
                self.s = s

            def call(self, m, p=None):
                if self.s is None:
                    raise cc.ClipError("x")
                return self.s
        self.assertEqual(lw.air_state(H({"live": True, "recording": True})), (True, True))
        self.assertEqual(lw.air_state(H({"live": False})), (False, False))
        self.assertIsNone(lw.air_state(H(None)))
        self.assertIsNone(lw.air_state(H({"recording": True})))


if __name__ == "__main__":
    unittest.main()
