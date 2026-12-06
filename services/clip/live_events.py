# SPDX-License-Identifier: GPL-3.0-or-later
"""D494 live gameplay events: each live detector hit becomes its own overlay event, about 1-2 s after the moment.

The live worker (live_worker.py) scans the game layer at 1 fps. Before this, only a closed kill chain reached the
overlays (marker.add -> hype kill, 12-15 s late). Now every sampled frame's hits go through LiveEvents.step(), which
turns them into events by the game pack's data/games/<id>/live-events.json (event names, detectors, rules; never
hardcoded here), and EventSender posts each one to the host (game.event, clips token), which hands it to the overlay
server child (overlay feed frame type 'game').

Event (the host checks every field again):
  {"event": "kill", "detector": "M5", "label": "..." (when known), "status": "unverified", "mode": "mp"|"br" (when
   read), "tier": 5 (only with tierFromLabel), "atMs": <wall ms of the frame grab>, "seq": n}
Labels are pack texts (detector patterns, medal catalogue, the X1 card format): never OCR text, names or victims.

Rules per source (live-events.json):
  ownKill        one event per new own kill-feed line (the scanner's kill counter: one per victim, detector_pass).
  default        the hit signals; or its only reasons not to are in allowWhy (negative_role, reference_medal).
  labels         only these hit labels.
  hold           the same (event, detector, label) seen again within holdSec of its last sighting is the same banner.
  merge          another source of an event already sent within mergeSec is the same moment (the BR kill feed line
                 and the ELIMINATED text of one kill), except ownKill lines, which are distinct kills.
Pure apart from load_live_events() and EventSender (a thread with a bounded queue: the scan loop never waits for
the host; a full queue drops the oldest event).
"""

from __future__ import annotations

import json
import os
import queue
import re
import threading
import time

import clip_common as cc

EVENT_ID = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
DETECTOR_ID = re.compile(r"^[A-Z][A-Z0-9]{0,7}$")
LABEL = re.compile(r"^[A-Za-z0-9 +'.-]{1,40}$")
WHY_ALLOWED = {"negative_role", "reference_medal"}
TIER = re.compile(r"(\d{1,3})")
FILE = "live-events.json"


def check_live_events(doc, pack):
    """Raises ValueError on a bad document; returns it. pack: game_pack.load_pack() (detectors with status)."""
    if not isinstance(doc, dict) or not isinstance(doc.get("events"), list) or not doc["events"]:
        raise ValueError("live-events: events missing")
    for k in ("holdSec", "mergeSec"):
        v = doc.get(k)
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not 0 <= v <= 60:
            raise ValueError(f"live-events: bad {k}")
    dets = {d["id"] for d in pack["detectors"]}
    seen = set()
    for ev in doc["events"]:
        if not isinstance(ev, dict) or not EVENT_ID.match(str(ev.get("id", ""))) or ev["id"] in seen:
            raise ValueError("live-events: bad or repeated event id")
        seen.add(ev["id"])
        if not isinstance(ev.get("enabled"), bool) or not isinstance(ev.get("sources"), list) or not ev["sources"]:
            raise ValueError(f"live-events: {ev['id']} needs enabled and sources")
        for s in ev["sources"]:
            if not isinstance(s, dict) or not DETECTOR_ID.match(str(s.get("detector", ""))) or s["detector"] not in dets:
                raise ValueError(f"live-events: {ev['id']} names an unknown detector")
            if any(not isinstance(x, str) or not LABEL.match(x) for x in s.get("labels", [])):
                raise ValueError(f"live-events: {ev['id']} has a bad label")
            if not set(s.get("allowWhy", [])) <= WHY_ALLOWED:
                raise ValueError(f"live-events: {ev['id']} has an unknown allowWhy")
    return doc


def load_live_events(pack_folder, pack):
    """The pack's live-events.json (next to its detectors.json), checked; None when the game has none (then no
    event is sent)."""
    p = os.path.join(pack_folder, FILE)
    if not os.path.isfile(p):
        return None
    with open(p, encoding="utf-8") as f:
        return check_live_events(json.load(f), pack)


class LiveEvents:
    def __init__(self, doc, pack, wall_ms=None):
        self.hold = float(doc["holdSec"])
        self.merge = float(doc["mergeSec"])
        self.status = {d["id"]: d.get("status", "unverified") for d in pack["detectors"]}
        # only enabled events: the overlays may show only what the pack enables
        self.rules = [(ev["id"], s) for ev in doc["events"] if ev["enabled"] for s in ev["sources"]]
        self.own = {s["detector"]: ev for ev, s in self.rules if s.get("ownKill")}
        self.seen = {}       # (event, detector, label) -> last t it was on screen
        self.last_sent = {}  # event -> (t, detector) of the last one sent
        self.kills_at = 0    # how many own kills of the scanner's counter were turned into events
        self.seq = 0
        self.wall_ms = wall_ms or (lambda: int(time.time() * 1000))

    def _event(self, name, detector, label, mode, at_ms, tier=None):
        self.seq += 1
        e = {"event": name, "detector": detector, "status": self.status.get(detector, "unverified"),
             "atMs": int(at_ms), "seq": self.seq}
        if label and LABEL.match(label):  # absent fields: unknown (the host refuses null)
            e["label"] = label
        if mode in ("mp", "br"):
            e["mode"] = mode
        if tier is not None:
            e["tier"] = tier
        return e

    def step(self, t, rows, kill_feeds=(), at_ms=None):
        """One sampled frame. rows: FrameScanner.scan rows; kill_feeds: the feed detector of each own kill the
        scanner's kill counter has counted so far (KillCounter.feeds); at_ms: wall ms of the frame grab.
        Returns the events to send, oldest rule first."""
        at_ms = self.wall_ms() if at_ms is None else at_ms
        out = []
        mode = next((r.get("mode") for r in rows if r.get("mode")), None)
        feeds = list(kill_feeds)
        if len(feeds) < self.kills_at:
            # D494 review: the counter started again (a new scanner after a size change, a new match): its kills are new
            self.kills_at = 0
        for d in feeds[self.kills_at:]:
            name = self.own.get(d)
            if name:
                out.append(self._event(name, d, None, mode, at_ms))
                self.last_sent[name] = (t, d)
        self.kills_at = len(feeds)
        on_now = set()
        for name, s in self.rules:
            if s.get("ownKill"):
                continue
            for r in rows:
                if r.get("detector") != s["detector"]:
                    continue
                label = r.get("label")
                if s.get("labels") and label not in s["labels"]:
                    continue
                why = set(r.get("why") or [])
                if not (r.get("signal") is True or (why and why <= set(s.get("allowWhy", [])))):
                    continue
                key = (name, s["detector"], label)
                if key in on_now:
                    continue
                on_now.add(key)
                last = self.seen.get(key)
                self.seen[key] = t
                if last is not None and t - last <= self.hold + 1e-6:
                    continue  # the same banner still on screen
                sent = self.last_sent.get(name)
                if sent is not None and sent[1] != s["detector"] and t - sent[0] <= self.merge + 1e-6:
                    continue  # the same moment from another source
                tier = None
                if s.get("tierFromLabel") and label:
                    m = TIER.search(label)
                    tier = int(m.group(1)) if m else None
                out.append(self._event(name, s["detector"], label, r.get("mode") or mode, at_ms, tier))
                self.last_sent[name] = (t, s["detector"])
        # forget banners long gone (bounded memory over a long stream)
        if len(self.seen) > 256:
            self.seen = {k: v for k, v in self.seen.items() if t - v <= self.hold}
        return out


class EventSender:
    """Posts events to the host (game.event) from its own thread. send() never blocks: a full queue drops the oldest
    event. A failing host is logged at most once per minute; the scan goes on. Latency per event: the ms from the frame
    grab (atMs) to the host's answer, kept for the evidence (stats())."""

    def __init__(self, call, log=cc.eprint, max_queue=32, wall_ms=None):
        self.call, self.log = call, log
        self.q = queue.Queue(maxsize=max_queue)
        self.wall_ms = wall_ms or (lambda: int(time.time() * 1000))
        self.sent = self.dropped = self.failed = 0
        self.latency = []  # last 200 grab-to-host ms
        self._warned = -1e9
        self._stop = threading.Event()
        self.thread = threading.Thread(target=self._run, name="live-events", daemon=True)
        self.thread.start()

    def send(self, ev):
        while True:
            try:
                self.q.put_nowait(ev)
                return
            except queue.Full:
                try:
                    self.q.get_nowait()
                    self.dropped += 1
                except queue.Empty:
                    pass

    def _run(self):
        while not self._stop.is_set():
            try:
                ev = self.q.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                self.call("game.event", ev)
                self.sent += 1
                self.latency.append(self.wall_ms() - ev["atMs"])
                del self.latency[:-200]
            except cc.ClipError as e:
                self.failed += 1
                now = time.monotonic()
                if now - self._warned >= 60:
                    self._warned = now
                    self.log(f"live-events: not sent ({e})")

    def flush(self, timeout=5.0):
        end = time.monotonic() + timeout
        while not self.q.empty() and time.monotonic() < end:
            time.sleep(0.01)
        time.sleep(0.05)

    def close(self):
        self._stop.set()

    def stats(self):
        lat = sorted(self.latency)
        p = (lambda q: lat[min(len(lat) - 1, int(q * len(lat)))] if lat else None)
        return {"sent": self.sent, "dropped": self.dropped, "failed": self.failed,
                "latencyMs": {"p50": p(0.5), "p95": p(0.95), "max": lat[-1] if lat else None}}
