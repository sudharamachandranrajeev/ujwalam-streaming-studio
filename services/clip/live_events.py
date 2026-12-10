# SPDX-License-Identifier: GPL-3.0-or-later
"""D494 live gameplay events: each live detector hit becomes its own overlay event, about 1-2 s after the moment.

The live worker (live_worker.py) scans the game layer at 1 fps. Before this, only a closed kill chain reached the
overlays (marker.add -> hype kill, 12-15 s late). Now every sampled frame's hits go through LiveEvents.step(), which
turns them into events by the game pack's data/games/<id>/live-events.json (event names, detectors, rules; never
hardcoded here), and EventSender posts each one to the host (game.event, clips token), which hands it to the overlay
server child (overlay feed frame type 'game').

Event (the host checks every field again):
  {"event": "kill", "detector": "M5", "label": "..." (when known), "status": "unverified", "mode": "mp"|"br" (when
   read), "tier": 5 (only with tierFromLabel), "count": 3 (only from a count source), "atMs": <wall ms of the frame
   grab>, "seq": n}
Labels are pack texts (detector patterns, medal catalogue, the X1 card format): never OCR text, names or victims.

Rules per source (live-events.json):
  ownKill        one event per new own kill-feed line (the scanner's kill counter: one per victim, detector_pass).
  default        the hit signals; or its only reasons not to are in allowWhy (negative_role, reference_medal).
  labels         only these hit labels.
  banners        only hits of these banner kinds (round | match, the W1 word position); a hit without a kind never.
  hold           the same (event, detector, label) seen again within holdSec of its last sighting is the same banner.
  merge          another source of an event already sent within mergeSec is the same moment (the BR kill feed line
                 and the ELIMINATED text of one kill), except ownKill lines, which are distinct kills.
  count          (D510) the game's own kill counter, read every frame (readings[detector][count], e.g. H1 ownKills):
                 one event each time it rises by 1..maxJump (a rise of 1 at once, a bigger one or a fall to 0 after
                 confirmFrames frames in a row), carrying "count". A fall to 0 is a new match (no event; the next
                 rise carries the new count, which the overlays read as a match reset). While dead (a row of deadWhen,
                 e.g. the kill cam: the HUD then shows the spectated teammate's counter) nothing counts until the
                 counter reads the user's own value again (redeploy), an end screen of resetWhen is read (a reading
                 of that detector), or deadMaxSec have passed. A fall to any other value is never the user's.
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
BANNER_KINDS = {"round", "match"}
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
            b = s.get("banners")
            if b is not None and (not isinstance(b, list) or not b or not set(b) <= BANNER_KINDS):
                raise ValueError(f"live-events: {ev['id']} has a bad banners list")
            if "count" in s:
                if not isinstance(s["count"], str) or not re.match(r"^[A-Za-z][A-Za-z0-9]{0,31}$", s["count"]):
                    raise ValueError(f"live-events: {ev['id']} has a bad count")
                for w in s.get("deadWhen", []) + s.get("resetWhen", []):
                    if not isinstance(w, dict) or w.get("detector") not in dets:
                        raise ValueError(f"live-events: {ev['id']} names an unknown detector in deadWhen/resetWhen")
                    if any(not isinstance(x, str) or not LABEL.match(x) for x in w.get("labels", [])):
                        raise ValueError(f"live-events: {ev['id']} has a bad deadWhen label")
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
        # D510 count sources: [(event, source, state)]
        self.counts = [(ev, s, {"own": None, "dead": None, "cand": None, "n": 0}) for ev, s in self.rules if s.get("count")]
        self.seen = {}       # (event, detector, label) -> last t it was on screen
        self.last_sent = {}  # event -> (t, detector) of the last one sent
        self.kills_at = 0    # how many own kills of the scanner's counter were turned into events
        self.seq = 0
        self.wall_ms = wall_ms or (lambda: int(time.time() * 1000))

    def _event(self, name, detector, label, mode, at_ms, tier=None, count=None):
        self.seq += 1
        e = {"event": name, "detector": detector, "status": self.status.get(detector, "unverified"),
             "atMs": int(at_ms), "seq": self.seq}
        if label and LABEL.match(label):  # absent fields: unknown (the host refuses null)
            e["label"] = label
        if mode in ("mp", "br"):
            e["mode"] = mode
        if tier is not None:
            e["tier"] = tier
        if count is not None:
            e["count"] = count
        return e

    @staticmethod
    def _row_matches(rows, conds):
        """True when a row of one of conds ({detector, labels?}) is on this frame and signals, or its only reason not
        to is its negative role (a death detector)."""
        for c in conds:
            for r in rows:
                if r.get("detector") != c["detector"] or (c.get("labels") and r.get("label") not in c["labels"]):
                    continue
                if r.get("signal") is True or set(r.get("why") or []) <= {"negative_role"}:
                    return True
        return False

    def _count_step(self, name, s, st, t, rows, readings, mode, at_ms):
        """One frame of a count source (see the module text). Returns an event or None."""
        if self._row_matches(rows, s.get("deadWhen", [])):
            st["dead"] = t
        if any(d.get("detector") in readings for d in s.get("resetWhen", [])):
            st.update(own=0, dead=None, cand=None, n=0)  # end screen: the next match counts from 0
        if st["dead"] is not None and t - st["dead"] > float(s.get("deadMaxSec", 150)):
            st["dead"] = None
        v = (readings.get(s["detector"]) or {}).get(s["count"])
        if not isinstance(v, int) or isinstance(v, bool) or v < 0:
            return None
        need = max(1, int(s.get("confirmFrames", 2)))
        if st["cand"] == v:
            st["n"] += 1
        else:
            st["cand"], st["n"] = v, 1
        own = st["own"]
        if st["dead"] is not None:
            if own and v == own and st["n"] >= need:
                st["dead"] = None  # back in the match (redeploy): the HUD shows the user's own counter again
            return None
        if own is None:  # first reading of this session: the baseline, no event
            if st["n"] >= need:
                st["own"] = v
            return None
        if v == own:
            return None
        if v == 0:
            if st["n"] >= need:
                st["own"] = 0  # a new match (lobby, plane): no event; the next rise carries the new count
            return None
        if v < own or v - own > int(s.get("maxJump", 3)):
            return None  # a teammate's counter, an OCR misread: never the user's
        if v - own > 1 and st["n"] < need:
            return None
        st["own"] = v
        return self._event(name, s["detector"], None, mode, at_ms, count=v)

    def step(self, t, rows, kill_feeds=(), at_ms=None, readings=None, mode=None):
        """One sampled frame. rows: FrameScanner.scan rows; kill_feeds: the feed detector of each own kill the
        scanner's kill counter has counted so far (KillCounter.feeds); at_ms: wall ms of the frame grab; readings:
        {detector: reading} of this frame for count sources (e.g. {"H1": {"ownKills": 3}, "S2": {...}}); mode: the
        scanner's mode when known. Returns the events to send, oldest rule first."""
        at_ms = self.wall_ms() if at_ms is None else at_ms
        out = []
        mode = next((r.get("mode") for r in rows if r.get("mode")), None) or mode
        for name, s, st in self.counts:
            e = self._count_step(name, s, st, t, rows, readings or {}, mode, at_ms)
            if e:
                out.append(e)
                self.last_sent[name] = (t, s["detector"])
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
            if s.get("ownKill") or s.get("count"):
                continue
            for r in rows:
                if r.get("detector") != s["detector"]:
                    continue
                label = r.get("label")
                if s.get("labels") and label not in s["labels"]:
                    continue
                if s.get("banners") and r.get("banner") not in s["banners"]:
                    continue  # a round-end banner is not a match end (SnD, 2026-12-10)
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
