# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 live clipping worker (services/clip/live_worker.py): BMP read, host RPC link, save path. No OCR runs here."""

import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import live_worker as lw  # noqa: E402

try:
    import numpy  # noqa: F401
    HAVE_NP = True
except ImportError:  # CI's plain Python has no OCR venv packages
    HAVE_NP = False


def write_bmp(path, w, h, bgra=(10, 20, 30, 255)):
    head = bytearray(54)
    head[0:2] = b"BM"
    head[2:6] = (54 + w * h * 4).to_bytes(4, "little")
    head[10:14] = (54).to_bytes(4, "little")
    head[14:18] = (40).to_bytes(4, "little")
    head[18:22] = w.to_bytes(4, "little", signed=True)
    head[22:26] = (-h).to_bytes(4, "little", signed=True)  # top-down
    head[26:28] = (1).to_bytes(2, "little")
    head[28:30] = (32).to_bytes(2, "little")
    with open(path, "wb") as f:
        f.write(bytes(head) + bytes(bgra) * (w * h))


class FakeHost(BaseHTTPRequestHandler):
    calls = []
    token = "t0k"

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        req = json.loads(self.rfile.read(n))
        FakeHost.calls.append((req["method"], req["params"], self.headers.get("Authorization")))
        if self.headers.get("Authorization") != f"Bearer {FakeHost.token}":
            doc = {"jsonrpc": "2.0", "id": req["id"], "error": {"code": -32001, "message": "unauthorized"}}
        elif req["method"] == "replay.save":
            doc = {"jsonrpc": "2.0", "id": req["id"], "result": {
                "saved": [{"canvas": "h", "path": "C:/r/h.mkv"}, {"canvas": "v", "path": "C:/r/v.mkv"}], "errors": []}}
        else:
            doc = {"jsonrpc": "2.0", "id": req["id"], "result": {"ok": True}}
        body = json.dumps(doc).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class LiveWorkerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), FakeHost)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.disc = os.path.join(self.tmp.name, "host.json")
        with open(self.disc, "w", encoding="utf-8") as f:
            json.dump({"port": self.srv.server_address[1]}, f)
        FakeHost.calls = []

    def tearDown(self):
        self.tmp.cleanup()

    @unittest.skipUnless(HAVE_NP, "needs numpy (OCR venv)")
    def test_read_bmp_top_down_bgra_to_bgr(self):
        p = os.path.join(self.tmp.name, "f.bmp")
        write_bmp(p, 4, 3)
        img = lw.read_bmp(p)
        self.assertEqual(img.shape, (3, 4, 3))
        self.assertEqual(img[2, 3].tolist(), [10, 20, 30])

    @unittest.skipUnless(HAVE_NP, "needs numpy (OCR venv)")
    def test_read_bmp_rejects_other_files(self):
        p = os.path.join(self.tmp.name, "x.bmp")
        with open(p, "wb") as f:
            f.write(b"not an image" * 10)
        with self.assertRaises(cc.ClipError):
            lw.read_bmp(p)

    def test_host_link_sends_bearer_and_maps_errors(self):
        ok = lw.HostLink(self.disc, FakeHost.token)
        self.assertEqual(ok.call("host.status"), {"ok": True})
        self.assertEqual(FakeHost.calls[-1][2], f"Bearer {FakeHost.token}")
        with self.assertRaises(cc.ClipError) as e:
            lw.HostLink(self.disc, "wrong").call("host.status")
        self.assertIn("-32001", str(e.exception))
        self.assertNotIn("wrong", str(e.exception), "token never in errors")

    def test_save_calls_replay_then_marker_and_writes_sidecar(self):
        w = lw.Worker.__new__(lw.Worker)
        now = [1000.0]
        w.host, w.clock, w.log = lw.HostLink(self.disc, FakeHost.token), lambda: now[0], lambda *a: None
        w.out, w.stats = os.path.join(self.tmp.name, "s"), {"saves": 0}
        row = w._save({"reason": "quiet", "score": 7, "labels": ["Triple Kill", "Fury Kill"],
                       "start": 960.0, "end": 990.0, "at": 1000.0})
        self.assertEqual([c[0] for c in FakeHost.calls], ["replay.save", "marker.add"])
        self.assertEqual(FakeHost.calls[1][1]["source"], "clip")
        self.assertEqual((row["startBack"], row["endBack"]), (40.0, 10.0))
        self.assertEqual([f["canvas"] for f in row["files"]], ["h", "v"])
        with open(os.path.join(w.out, "saves.jsonl"), encoding="utf-8") as f:
            self.assertEqual(json.loads(f.readline())["labels"], ["Triple Kill", "Fury Kill"])

    def test_missing_env_exits_64(self):
        env = {k: os.environ.pop(k) for k in (lw.CLIPS_ENV, lw.DISCOVERY_ENV) if k in os.environ}
        try:
            self.assertEqual(lw.main(["--layer", "x", "--data-dir", self.tmp.name]), 64)
        finally:
            os.environ.update(env)


class OnAirTests(unittest.TestCase):
    """Idle load (2026-11-18): with the live-clips flag on, the worker scans only while the host is live or recording."""

    class Host:
        def __init__(self, status=None, fail=False):
            self.status, self.fail, self.calls = status, fail, 0

        def call(self, method, params=None):
            self.calls += 1
            if self.fail:
                raise cc.ClipError("host host.status: URLError")
            return self.status

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def flag(self, on):
        with open(os.path.join(self.tmp.name, cc.LOCAL_FLAGS), "w", encoding="utf-8") as f:
            json.dump({"flags": {"live-clips": on}}, f)

    def test_flag_counts_only_while_live_or_recording(self):
        self.flag(True)
        H = OnAirTests.Host
        self.assertFalse(lw.wanted(self.tmp.name, H({"live": False, "recording": False})))
        self.assertTrue(lw.wanted(self.tmp.name, H({"live": True, "recording": False})))
        self.assertTrue(lw.wanted(self.tmp.name, H({"live": False, "recording": True})))
        self.assertFalse(lw.wanted(self.tmp.name, H(fail=True)), "a host that does not answer is off air")

    def test_flag_off_never_asks_the_host(self):
        self.flag(False)
        h = OnAirTests.Host({"live": True})
        self.assertFalse(lw.wanted(self.tmp.name, h))
        self.assertEqual(h.calls, 0)

    def test_launcher_request_wins_without_a_host_call(self):
        os.makedirs(os.path.join(self.tmp.name, "clips"))
        import time
        with open(os.path.join(self.tmp.name, cc.WORKER_FILE), "w", encoding="utf-8") as f:
            json.dump({"on": True, "atMs": time.time() * 1000}, f)
        h = OnAirTests.Host({"live": False})
        self.assertTrue(lw.wanted(self.tmp.name, h))
        self.assertEqual(h.calls, 0)


class OcrWhileStreamingTests(unittest.TestCase):
    """D470 (render lag 2026-11-30): OCR leaves DirectML while the host streams (live-clips.json ocrWhileLive "cpu")."""

    def worker(self, gpu=True, policy="cpu", polls=1):
        w = object.__new__(lw.Worker)
        w.gpu, w.ocr_gpu, w.live, w.log = gpu, gpu, {"ocrWhileLive": policy, "ocrSwitchPolls": polls}, lambda m: None
        return w

    def setUp(self):
        self.params = []
        orig = lw.g1_scan.set_ocr_params
        lw.g1_scan.set_ocr_params = lambda p: self.params.append(p)
        self.addCleanup(setattr, lw.g1_scan, "set_ocr_params", orig)

    def test_cpu_while_streaming_then_gpu_again(self):
        w = self.worker()
        self.assertTrue(w.set_streaming(True))
        self.assertFalse(w.ocr_gpu)
        self.assertFalse(w.set_streaming(True), "no rebuild while nothing changes")
        self.assertTrue(w.set_streaming(False))
        self.assertTrue(w.ocr_gpu)
        self.assertEqual(self.params, [{"EngineConfig.onnxruntime.use_dml": False}, {"EngineConfig.onnxruntime.use_dml": True}])

    def test_policy_gpu_and_cpu_runtime_never_switch(self):
        self.assertFalse(self.worker(policy="gpu").set_streaming(True))
        self.assertFalse(self.worker(gpu=False).set_streaming(True))
        self.assertEqual(self.params, [])

    def test_streaming_reads_live_only(self):
        H = OnAirTests.Host
        self.assertTrue(lw.streaming(H({"live": True, "recording": False})))
        self.assertFalse(lw.streaming(H({"live": False, "recording": True})), "recording alone is not streaming")
        self.assertIsNone(lw.streaming(H(fail=True)), "no answer is unknown, not off")
        self.assertIsNone(lw.streaming(H({"recording": True})), "no live field is unknown")

    def test_unknown_and_flapping_polls_keep_the_mode(self):
        w = self.worker(polls=3)
        self.assertFalse(w.set_streaming(True))
        self.assertFalse(w.set_streaming(True))
        self.assertTrue(w.set_streaming(True), "third agreeing poll switches to cpu")
        self.assertFalse(w.ocr_gpu)
        for s in [None, False, None, True, False, False, None, True]:  # failed polls and short flaps while live
            self.assertFalse(w.set_streaming(s), str(s))
        self.assertFalse(w.ocr_gpu, "still cpu")
        self.assertEqual(self.params, [{"EngineConfig.onnxruntime.use_dml": False}])

    def test_shipped_policy_is_cpu(self):
        cfg = cc.load_config("live-clips", None)
        self.assertEqual(cfg.get("ocrWhileLive"), "cpu")
        self.assertEqual(cfg.get("ocrSwitchPolls"), 3)


class ParentPipeTests(unittest.TestCase):
    """D234: the worker stops when the launcher's stdin pipe closes."""

    def test_no_marker_never_set(self):
        import io
        g = lw.watch_parent(stdin=io.BytesIO(b""), env={})
        self.assertFalse(g.wait(0.2))

    def test_eof_sets_gone(self):
        import io
        g = lw.watch_parent(stdin=io.BytesIO(b"x" * 100), env={"UJWALAM_PARENT_PIPE": "1"})
        self.assertTrue(g.wait(2.0))


if __name__ == "__main__":
    unittest.main()


class MergeSavesTests(unittest.TestCase):
    def test_overlapping_saves_merge_into_the_later_file(self):
        import clipper
        rows = [
            {"at": "2026-11-07T10:00:30Z", "startBack": 30, "endBack": 10, "score": 3, "labels": ["Triple Kill"],
             "reason": "quiet", "files": [{"canvas": "h", "path": "h1"}, {"canvas": "v", "path": "v1"}]},
            {"at": "2026-11-07T10:00:45Z", "startBack": 30, "endBack": 5, "score": 4, "labels": ["Fury Kill"],
             "reason": "death", "files": [{"canvas": "v", "path": "v2"}]},
            {"at": "2026-11-07T10:05:00Z", "startBack": 20, "endBack": 3, "score": 5, "labels": ["Frenzy Kill"],
             "reason": "quiet", "files": [{"canvas": "V", "path": "v3"}]},  # the host writes upper case
            {"at": "2026-11-07T10:06:00Z", "startBack": 20, "endBack": 3, "score": 5, "labels": [], "reason": "quiet",
             "files": [{"canvas": "v", "path": "missing"}]},
        ]
        clips = clipper.merge_saves(rows, {"v1": 60.0, "v2": 60.0, "v3": 60.0})
        self.assertEqual(len(clips), 2)
        a, b = clips
        self.assertEqual((a["file"], a["start"], a["end"], a["score"]), ("v2", 15.0, 55.0, 7))
        self.assertEqual(a["labels"], ["Triple Kill", "Fury Kill"])
        self.assertEqual((b["file"], b["start"], b["end"]), ("v3", 40.0, 57.0))
