# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 live clipping worker (D226): kill chains -> replay buffer saves, while streaming.

Started by the studio launcher while the feature flag 'live-clips' is on or clips are set to "while live" / "while
recording", and stopped when neither holds (idle load, 2026-11-18). It re-checks about every 5 s and scans only while
the host is live or recording (the flag) or the launcher asks (live-worker.json); otherwise it idles. Once per
second while it scans it asks the host for the game layer's
picture (frames.grab: the shared capture source, never the composed canvas), runs the detector scan
(detector_pass.FrameScanner, ROI bands; OCR on the GPU through DirectML when the GPU runtime is present) and feeds
the hits to the kill-chain rules (live_chain.LiveChain). On a save it calls replay.save (H and V) and marker.add
(source 'clip') and appends one line to <data>/live-clips/<session>/saves.jsonl. After the stream,
`clipper.py live-review` turns those saves into stream-v clips.

Live path: this process holds only the host 'clips' token (frames.grab, replay.save, replay.status, marker.add,
host.status), from UJWALAM_HOST_CLIPS_TOKEN; the host discovery file from UJWALAM_HOST_DISCOVERY. It can never touch
outputs, scenes or layers. Every failure is logged and retried with back-off; nothing here can stop the stream. No OCR
text is written to saves.jsonl: it holds times, detector labels (medal names) and file paths only.

LL1 + LL3 (D340, learning_capture.py): the hits and OCR texts of each OCR'd frame with hits, and low-confidence reads
(with their frame) for the review in My clips, go to the local learning store <data>/learning-store/live-<session>/
(gitignored, scan-blocked, 5 GB cap). A writer thread behind a small queue does the writing; a full queue or a
failed write drops the item and logs it. No model and no GPU work is added.

D494 live gameplay events: every sampled frame's hits also go through live_events.LiveEvents (rules and event names
from the pack's live-events.json); each event goes to the host (game.event) from a sender thread, so the overlays get
kills, deaths, medals and the rest about 1-2 s after the moment instead of only the kill chain 12-15 s late. Same 1 fps
scan, no new model. D494 heavy clip work after the stream: while a stream is live and also recorded, a closed kill
chain is only marked (marker.add, spotted.jsonl) and the replay is not saved, unless the launcher's live-worker.json
says a live feature needs the saves ("saves": true: the "Process clips while live" switch, or kill snaps). The clips
are then cut from the recording after the stream.

D511 BRB: each grab also feeds the picture-still meter (picture_still.py: a 64 x 36 grey thumbnail compared with the
previous grab, CPU only, no new grab); its state goes to <data>/live/picture-still.state.json (numbers only) for the studio
UI server's automatic scenes.

  live_worker.py --layer <game layer id> [--data-dir DIR] [--game codm] [--once FILE.bmp]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:  # run isolated (python -I), like clipper.py
    sys.path.insert(0, _HERE)

import clip_common as cc  # noqa: E402
import detector_pass as dp  # noqa: E402
import g1_scan  # noqa: E402
import game_pack  # noqa: E402
import learning_capture as lcap  # noqa: E402
import live_events as lev  # noqa: E402
import match_gate  # noqa: E402
import picture_still as ps  # noqa: E402
import reel_length as rl  # noqa: E402
from live_chain import LiveChain  # noqa: E402

FLAG = "live-clips"
FLAG_EVERY_SEC = 5.0
MAX_BACKOFF_SEC = 30.0
CLIPS_ENV = "UJWALAM_HOST_CLIPS_TOKEN"
DISCOVERY_ENV = "UJWALAM_HOST_DISCOVERY"


class HostLink:
    """JSON-RPC to the host on 127.0.0.1 (POST /rpc, Bearer clips token). Never logs the token or params."""

    def __init__(self, discovery_file, token, timeout=5.0):
        self.discovery_file, self.token, self.timeout, self.port, self.n = discovery_file, token, timeout, None, 0

    def call(self, method, params=None):
        if self.port is None:
            d = cc.load_json(self.discovery_file)
            port = d.get("port")
            if not isinstance(port, int) or not 0 < port < 65536:
                raise cc.ClipError("host discovery: bad port")
            self.port = port
        self.n += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params or {}}).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/rpc", data=body, method="POST", headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {self.token}"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                doc = json.loads(r.read().decode("utf-8"))
        except OSError as e:
            self.port = None  # the host may have restarted on a new port
            raise cc.ClipError(f"host {method}: {type(e).__name__}") from None
        if "error" in doc:
            raise cc.ClipError(f"host {method}: {doc['error'].get('code')} {str(doc['error'].get('message'))[:120]}")
        return doc.get("result")


def on_air(host):
    """True while the host streams or records (host.status live / recording). A host that does not answer counts as
    off air; the next check (FLAG_EVERY_SEC) asks again."""
    try:
        s = host.call("host.status")
    except cc.ClipError:
        return False
    return isinstance(s, dict) and (s.get("live") is True or s.get("recording") is True)


def streaming(host):
    """True while the host streams (host.status live), False when it does not (recording alone is not streaming);
    None when unknown (no answer or a bad answer): the OCR mode then stays as it is (D470 review)."""
    try:
        s = host.call("host.status")
    except cc.ClipError:
        return None
    if not isinstance(s, dict) or not isinstance(s.get("live"), bool):
        return None
    return s["live"]


def air_state(host):
    """D494: (streaming, recording) from host.status, or None when unknown (no answer or a bad answer)."""
    try:
        s = host.call("host.status")
    except cc.ClipError:
        return None
    if not isinstance(s, dict) or not isinstance(s.get("live"), bool):
        return None
    return s["live"], s.get("recording") is True


def saves_wanted(data_dir):
    """D494: True when the launcher says the replay saves are needed while live (live-worker.json "saves": the
    "Process clips while live" switch, or kill snaps). A file without the field (an older launcher) or none at all:
    True, the old behaviour."""
    try:
        j = cc.load_json(os.path.join(data_dir, cc.WORKER_FILE)) if data_dir else None
    except (OSError, cc.ClipError):
        return True
    v = j.get("saves") if isinstance(j, dict) else None
    return v if isinstance(v, bool) else True


def wanted(data_dir, host):
    """Scan only while on air (idle load 2026-11-18: with the flag on, the worker scanned frames off air too, about
    3000 CPU seconds in one day). The launcher's live-worker.json is on only while live or recording; the live-clips
    flag counts only while the host is live or recording."""
    if cc.worker_wanted(data_dir):
        return True
    return cc.flag_on(data_dir, FLAG) and on_air(host)


def read_bmp(path):
    """frames.grab file: 54-byte header, 32 bpp top-down BGRA rows -> BGR uint8 array."""
    import numpy as np
    with open(path, "rb") as f:
        head = f.read(54)
        if len(head) < 54 or head[:2] != b"BM":
            raise cc.ClipError("frame: not a BMP")
        w = int.from_bytes(head[18:22], "little", signed=True)
        hs = int.from_bytes(head[22:26], "little", signed=True)
        h = abs(hs)
        off = int.from_bytes(head[10:14], "little")
        bpp = int.from_bytes(head[28:30], "little")
        if bpp != 32 or not 0 < w <= 8192 or not 0 < h <= 8192:
            raise cc.ClipError("frame: unexpected format")
        f.seek(off)
        data = np.frombuffer(f.read(w * h * 4), np.uint8)
    if data.size != w * h * 4:
        raise cc.ClipError("frame: short file")
    img = data.reshape(h, w, 4)[:, :, :3]
    return (img if hs < 0 else img[::-1]).copy()  # positive height = bottom-up rows


def use_gpu():
    """DirectML OCR when the GPU runtime (.venv-gpu, onnxruntime-directml) is the one loaded; else CPU."""
    try:
        import onnxruntime
        return "DmlExecutionProvider" in onnxruntime.get_available_providers()
    except ImportError:
        return False


class Worker:
    def __init__(self, a, host, clock=time.monotonic, log=cc.eprint):
        self.a, self.host, self.clock, self.log = a, host, clock, log
        _, st, _ = dp.load_settings(a.game)
        pack = game_pack.load_pack(dp.pack_path(st))
        names, have = dp.load_names(a.profile or cc.PROFILE_FILE, pack["nameMatch"]["profileKey"])
        if not have:
            log("live-clips: no profile names; own-kill rules cannot match (medals still count)")
        self.st, self.pack, self.names = st, pack, names
        self.ranking = cc.load_config("ranking", a.ranking)
        self.live = cc.load_config("live-clips", a.live_config)
        lim = rl.effective_limits(a.data_dir)["live-clip"]  # CL1 (D350): the user's live clip length (Settings > Clips)
        buffer = float(self.live["replaySec"]) - float(self.live["forceMarginSec"])
        self.live = dict(self.live, minClipSec=min(lim["minSec"], buffer))  # never more than the replay buffer holds
        self.chain = LiveChain(self.ranking, self.live, max_clip=lim["maxSec"])
        self.scanner = None
        self.layout = None
        self.gpu = use_gpu()
        self.ocr_gpu = self.gpu  # D470: DirectML now; off while streaming when live-clips.json ocrWhileLive is "cpu"
        self.session = datetime.now().strftime("%Y%m%d-%H%M%S")
        self.out = os.path.join(a.data_dir, "live-clips", self.session)
        self.stats = {"frames": 0, "saves": 0, "errors": 0, "spotted": 0, "events": 0}
        self.capture = None  # LL1 + LL3 (D340): start_capture(); None in --once checks and in tests
        # D494: live gameplay events (None when the pack has no live-events.json or it is broken: clipping goes on)
        try:
            doc = lev.load_live_events(game_pack.pack_dir(dp.pack_path(st)), pack)
            self.events = lev.LiveEvents(doc, pack) if doc else None
        except (OSError, ValueError, KeyError) as e:
            self.events = None
            log(f"live-clips: live events off ({type(e).__name__}: {str(e)[:120]})")
        self.sender = None  # EventSender (main); events then go to self.sent_events (tests, --once)
        self.sent_events = []
        self.defer_saves = False  # D494: streaming + recording + no live feature needs the saves
        # D511 BRB: picture-still meter on the same grab (picture_still.py; values data/live/picture-still.json). A
        # missing or broken file only turns the meter off; clipping goes on.
        try:
            self.still = ps.StillMeter(ps.load_config(getattr(a, "still_config", None)))
        except (OSError, ValueError) as e:
            self.still = None
            log(f"live-clips: picture-still off ({type(e).__name__}: {str(e)[:120]})")
        self.still_state = None

    def start_capture(self):
        """Evidence and review items of this session into the local learning store (<data>/learning-store/
        live-<session>/). A store that cannot be opened only turns capture off; clipping goes on."""
        try:
            self.capture = lcap.LiveCapture(self.a.data_dir, f"live-{self.session}", self.pack, self.log)
        except (OSError, ValueError) as e:
            self.capture = None
            self.log(f"live-clips: learning capture off ({type(e).__name__})")
        return self.capture

    def _scanner_for(self, img):
        h, w = img.shape[:2]
        if self.scanner is None or self.layout["visible"][2:] != [w, h]:
            self.layout = g1_scan.full_screen_layout(w, h, [0, 0, w, h])
            self.scanner = dp.FrameScanner(self.pack, self.names, self.st, self.layout, threads=self.a.threads)
            g1_scan.set_ocr_params({"EngineConfig.onnxruntime.use_dml": self.ocr_gpu})
            self.log(f"live-clips: scanner {w}x{h}, ocr {'gpu (DirectML)' if self.ocr_gpu else 'cpu'}")
        return self.scanner

    def set_streaming(self, streaming):
        """D470 (render lag 2026-11-30): while any output streams, OCR leaves the GPU (compositor and NVENC need it)
        when live-clips.json ocrWhileLive is "cpu"; back on DirectML when the stream ends (recording only). The OCR
        engine is rebuilt on the next scan; the scanner and its chain state stay. Returns True when the mode changed.
        streaming None (host did not answer) keeps the mode; a switch needs ocrSwitchPolls polls in a row that agree
        (D470 review: one failed poll flipped the engine every 5 s while live)."""
        if streaming is None:
            return False
        want = self.gpu and not (streaming and self.live.get("ocrWhileLive", "gpu") == "cpu")
        if want == self.ocr_gpu:
            self._agree = 0
            return False
        self._agree = getattr(self, "_agree", 0) + 1
        if self._agree < max(1, int(self.live.get("ocrSwitchPolls", 3))):
            return False
        self._agree = 0
        self.ocr_gpu = want
        g1_scan.set_ocr_params({"EngineConfig.onnxruntime.use_dml": want})
        self.log(f"live-clips: ocr {'gpu (DirectML)' if want else 'cpu'} ({'streaming' if streaming else 'not streaming'})")
        return True

    def tick(self, img=None):
        """One sample: grab (unless img is given), scan, chain; returns the save row or None."""
        t = self.clock()
        at_ms = int(time.time() * 1000)  # D494: the wall time of the grab, carried by each event (latency)
        if img is None:
            r = self.host.call("frames.grab", {"layer": self.a.layer})
            img = read_bmp(r["path"])
        self._still(t, img, at_ms)
        scanner = self._scanner_for(img)
        rows = scanner.scan(t, img)
        self.stats["frames"] += 1
        self._events(t, rows, scanner, at_ms)
        if self.capture is not None:  # queued for the writer thread; never waits, never raises
            self.capture.frame(t, img, rows, scanner.boxes, scanner.mode, scanner.fresh)
        act = self.chain.step(t, rows)
        return self._save(act) if act else None

    def _still(self, t, img, at_ms):
        """D511 BRB: this grab into the picture-still meter, its state to <data>/live/picture-still.state.json for the studio
        UI server (numbers only). Never raises: a meter bug must never stop the live clipper."""
        if getattr(self, "still", None) is None:
            return None
        try:
            self.still_state = self.still.feed(t, ps.thumb(img))
            ok = ps.write_state(self.a.data_dir, self.still_state, at_ms, getattr(self.a, "layer", None), ps.accent(img))  # TP4 theme
            if ok != getattr(self, "still_write_ok", True):  # one line when writing starts failing, one when it works again
                self.still_write_ok = ok
                self.log("live-clips: picture-still state " + ("written again" if ok else
                         "not written (BRB sees no picture measure until it works)"))
        except Exception as e:  # noqa: BLE001
            self.still_state = None
            self.log(f"live-clips: picture-still skipped a frame ({type(e).__name__})")
        return self.still_state

    def _events(self, t, rows, scanner, at_ms):
        """D494: this frame's hits as overlay events (sender thread; never waits, never stops the clipping)."""
        if getattr(self, "events", None) is None:
            return
        try:
            kills = getattr(getattr(scanner, "kills", None), "feeds", ())
            mode = getattr(scanner, "mode", None)
            readings = self._readings(getattr(scanner, "boxes", None) or [], mode)
            for ev in self.events.step(t, rows, kills, at_ms, readings=readings, mode=mode):
                self.stats["events"] += 1
                if self.sender is not None:
                    self.sender.send(ev)
                else:
                    self.sent_events.append(ev)
        except Exception as e:  # noqa: BLE001 - an event bug must never stop the live clipper
            self.log(f"live-clips: live events skipped a frame ({type(e).__name__})")

    def _readings(self, boxes, mode):
        """D510 + D521: per-frame readings for live events: S1 gameMode (match_mode), and in BR the HUD own kill
        counter (H1) and BR end screen (S2). {detector: reading}; pack texts and numbers only."""
        if not boxes:
            return {}
        out = {}
        s1 = match_gate.s1_detector(self.pack)
        if s1:
            gm = match_gate.parse_mode_label(boxes, s1, match_gate.stats_config(self.pack))
            if gm:
                out["S1"] = {"gameMode": gm}
        if mode == "mp":
            return out
        h1 = match_gate.br_hud_detector(self.pack)
        r = match_gate.parse_br_hud(boxes, h1) if h1 else None
        if r and r.get("ownKills") is not None:
            out["H1"] = {"ownKills": r["ownKills"]}
        s2 = match_gate.br_end_detector(self.pack)
        if s2 and match_gate.parse_br_end(boxes, s2):
            out["S2"] = {"end": True}
        return out

    def set_air(self, state, saves_ok=True):
        """D494: state = air_state() result. While a stream is live and recorded and no live feature needs the saves
        (saves_ok False), closed kill chains are only marked; the recording gives the clips after the stream. A stream
        without a recording keeps saving (nothing else could make its clips). Unknown state keeps the last choice."""
        if state is None:
            return getattr(self, "defer_saves", False)
        live, recording = state
        want = bool(live and recording and not saves_ok)
        if want != getattr(self, "defer_saves", False):
            self.defer_saves = want
            self.log("live-clips: " + ("kill chains are marked now; clips are cut from the recording after the stream"
                                       if want else "kill chains are saved from the replay buffer"))
        return want

    def _spot(self, act):
        """D494: a closed kill chain while saves wait: the marker (timeline, hype) and one line in spotted.jsonl
        (times and medal labels only, like saves.jsonl), no replay save."""
        try:
            self.host.call("marker.add", {"source": "clip", "note": f"kill chain {act['score']:g}"})
        except cc.ClipError as e:
            self.log(f"live-clips: marker failed: {e}")
        row = {"v": 1, "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
               "reason": act["reason"], "score": act["score"], "labels": act["labels"], "deferred": True,
               "startBack": round(self.clock() - act["start"], 2), "endBack": round(max(0.0, self.clock() - act["end"]), 2)}
        try:  # D494 review: a full disk or a locked file is logged; the worker goes on
            os.makedirs(self.out, exist_ok=True)
            with open(os.path.join(self.out, "spotted.jsonl"), "a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(row) + "\n")
        except OSError as e:
            self.stats["errors"] += 1
            self.log(f"live-clips: could not write spotted.jsonl ({type(e).__name__}); the recording still has the moment")
            return row
        self.stats["spotted"] += 1
        self.log(f"live-clips: kill chain marked ({act['reason']}, score {act['score']:g}); cut after the stream")
        return row

    def _save(self, act):
        if getattr(self, "defer_saves", False):
            return self._spot(act)
        now = self.clock()
        saved = self.host.call("replay.save", {})
        row = {"v": 1, "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
               "reason": act["reason"], "score": act["score"], "labels": act["labels"],
               # seconds before the moment the replay files end (the save call): the clip inside each file
               "startBack": round(now - act["start"], 2), "endBack": round(max(0.0, now - act["end"]), 2),
               # ED1 (D352): the strongest medal, for the payoff-first hook of the live clip
               "anchorBack": round(max(0.0, now - act["anchor"]), 2) if act.get("anchor") is not None else None,
               "files": [{"canvas": s.get("canvas"), "path": s.get("path")} for s in (saved or {}).get("saved", [])],
               "errors": [e.get("canvas") for e in (saved or {}).get("errors", [])]}
        try:
            self.host.call("marker.add", {"source": "clip", "note": f"kill chain {act['score']:g}"})
        except cc.ClipError as e:
            self.log(f"live-clips: marker failed: {e}")
        try:  # D494 review: a full disk or a locked file is logged; the worker goes on
            os.makedirs(self.out, exist_ok=True)
            with open(os.path.join(self.out, "saves.jsonl"), "a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(row) + "\n")
        except OSError as e:
            self.stats["errors"] += 1
            self.log(f"live-clips: could not write saves.jsonl ({type(e).__name__}); the replay files are saved")
            return row
        self.stats["saves"] += 1
        self.log(f"live-clips: saved ({act['reason']}, score {act['score']:g}, {len(row['files'])} file(s))")
        return row


PARENT_PIPE_ENV = "UJWALAM_PARENT_PIPE"


def watch_parent(stdin=None, env=None):
    """Parent pipe (D234, services/common/parent-pipe.mjs): with UJWALAM_PARENT_PIPE=1 the launcher holds our stdin
    as a pipe; end-of-file means the launcher is gone (even after a hard kill). Returns an Event set at that point
    (never set without the env marker)."""
    gone = threading.Event()
    if (env if env is not None else os.environ).get(PARENT_PIPE_ENV) != "1":
        return gone
    src = stdin if stdin is not None else sys.stdin.buffer

    def read():
        try:
            while src.read(64):
                pass
        except (OSError, ValueError):
            pass
        gone.set()

    threading.Thread(target=read, name="parent-pipe", daemon=True).start()
    return gone


def main(argv=None):
    p = argparse.ArgumentParser(prog="live_worker")
    p.add_argument("--layer", required=True)
    p.add_argument("--data-dir")
    p.add_argument("--game")
    p.add_argument("--profile")
    p.add_argument("--ranking")
    p.add_argument("--live-config")
    p.add_argument("--threads", type=int, default=4)
    p.add_argument("--once", help="scan this BMP once (no host) and print the hit rows; for checks")
    a = p.parse_args(argv)
    a.data_dir = cc.resolve_data_dir(a.data_dir)
    cc.lower_own_priority()
    if a.once:
        w = Worker(a, host=None)
        img = read_bmp(a.once)
        print(json.dumps({"rows": len(w._scanner_for(img).scan(0.0, img)), "gpu": w.gpu}))
        return 0
    token, disc = os.environ.pop(CLIPS_ENV, None), os.environ.get(DISCOVERY_ENV)
    if not token or not disc:
        cc.eprint(f"live-clips: {CLIPS_ENV} and {DISCOVERY_ENV} are required")
        return 64
    w = Worker(a, HostLink(disc, token))
    w.start_capture()
    if w.events is not None:  # D494: its own host link (one request at a time per link), 2 s timeout
        w.sender = lev.EventSender(HostLink(disc, token, timeout=2.0).call)
    gone = watch_parent()
    period = 1.0 / float(w.live["fps"])
    backoff, next_flag, on = 1.0, 0.0, False
    while not gone.is_set():  # a save in progress finishes first
        start = time.monotonic()
        if start >= next_flag:
            was, on = on, wanted(a.data_dir, w.host)
            next_flag = start + FLAG_EVERY_SEC
            if was != on:
                cc.eprint(f"live-clips: {'on' if on else 'off'}")
            if on:
                air = air_state(w.host)  # one host.status for the OCR mode and the save choice (D494)
                w.set_streaming(None if air is None else air[0])
                w.set_air(air, saves_wanted(a.data_dir))
        if not on:
            gone.wait(FLAG_EVERY_SEC)
            continue
        try:
            w.tick()
            backoff = 1.0
        except cc.ClipError as e:
            w.stats["errors"] += 1
            cc.eprint(f"live-clips: {e}; retry in {backoff:g} s")
            gone.wait(backoff)
            backoff = min(MAX_BACKOFF_SEC, backoff * 2)
            continue
        gone.wait(max(0.0, period - (time.monotonic() - start)))
    if w.capture is not None:
        w.capture.close()
    if w.sender is not None:
        w.sender.close()
        cc.eprint(f"live-clips: live events {json.dumps(w.sender.stats())}")
    cc.eprint("live-clips: launcher gone; stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
