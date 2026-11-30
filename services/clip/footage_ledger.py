# SPDX-License-Identifier: GPL-3.0-or-later
"""No repeated footage across uploads (phase 6h D1+D2, D466 proposed; user 2026-11-30). Data: data/clip/footage-ledger.json.
Flag: no-repeated-footage (on by default, user-requested).

D1 used-footage ledger: <data dir>/clips/footage-ledger.sqlite, owned by the clip worker (one SQLite file per owning
process). record_render() is called after each render.json write with that same document (the plan that was rendered):
one `output` row per rendered video (run, scope = the render folder, out id, kind, form short|long), one `segment` row
per source piece (recording name + source seconds, and wall-clock seconds when the recording's start is known, so a
live clip cut from a replay save and a montage cut from the full recording are compared on one clock), one `file` row
per video file with its SHA-256 (the key the post store uses). A new render of the same run folder marks the older rows
superseded; a superseded output still counts once it was posted.

Posted state is learned, read-only, from the post store: <data dir>/posting/ledger.json (status per sha256 + target)
and <data dir>/posting/instagram-queue.json (done items, id = sha256[:16].target). Nothing here writes there.

D2 one selection rule (allocate): the candidates of each type in fillOrder, inside a type an overlap-penalised greedy
pick (MMR): gain = w.score * score/maxScore(type) - w.overlap * maxOverlap, maxOverlap = the largest time IoU of any of
its pieces with a piece already used (rendered or posted in windowDays, or chosen earlier in this batch). Hard limits:
- a short-form candidate never uses a source second already in a posted short-form video (any platform the render may
  go to) in windowDays (more than postedToleranceSec of overlap);
- two short-form outputs sharing >= sharedBlockShare of the shorter one's seconds: the later one is not made;
- the long video takes at most longMaxPostedShortShare of its seconds from posted short-form videos (long_limit).
With an empty ledger and no overlap between candidates every candidate is kept, in its own order: the same moments as
before the rule.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from datetime import datetime

from clip_common import CLIP_DATA, flag_on, load_json

CONFIG_FILE = os.path.join(CLIP_DATA, "footage-ledger.json")
FLAG = "no-repeated-footage"
DB_NAME = "footage-ledger.sqlite"
DAY = 86400.0

SCHEMA = """
CREATE TABLE IF NOT EXISTS output (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run TEXT NOT NULL, scope TEXT NOT NULL, out_id TEXT NOT NULL, kind TEXT NOT NULL, form TEXT NOT NULL,
  recording TEXT, created_at REAL NOT NULL, superseded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS output_run ON output(run, scope);
CREATE TABLE IF NOT EXISTS segment (
  output_id INTEGER NOT NULL REFERENCES output(id), rec TEXT, t0 REAL NOT NULL, t1 REAL NOT NULL, w0 REAL, w1 REAL
);
CREATE INDEX IF NOT EXISTS segment_out ON segment(output_id);
CREATE TABLE IF NOT EXISTS file (
  output_id INTEGER NOT NULL REFERENCES output(id), layout TEXT, path TEXT, sha256 TEXT
);
CREATE INDEX IF NOT EXISTS file_sha ON file(sha256);
"""


def load_config(path=None):
    return load_json(path or CONFIG_FILE)


def on(data_dir):
    return flag_on(data_dir, FLAG)


# ---------------------------------------------------------------- overlap math

def span(rec, t0, t1, wall0=None):
    """One source piece: recording name, source seconds, and wall-clock seconds when the recording's start (wall0, epoch
    seconds of source second 0) is known."""
    t0, t1 = float(t0), float(t1)
    w = (float(wall0) + t0, float(wall0) + t1) if wall0 is not None else (None, None)
    return {"rec": rec, "t0": t0, "t1": t1, "w0": w[0], "w1": w[1]}


def _len(s):
    return max(0.0, s["t1"] - s["t0"])


def overlap(a, b):
    """Seconds two pieces share: on the source clock when both come from the same recording, else on the wall clock
    when both know it, else 0 (they cannot be told apart, so they are not counted as a repeat)."""
    if a.get("rec") is not None and a.get("rec") == b.get("rec"):
        return max(0.0, min(a["t1"], b["t1"]) - max(a["t0"], b["t0"]))
    if a.get("w0") is not None and b.get("w0") is not None:
        return max(0.0, min(a["w1"], b["w1"]) - max(a["w0"], b["w0"]))
    return 0.0


def iou(a, b):
    ov = overlap(a, b)
    den = _len(a) + _len(b) - ov
    return ov / den if den > 0 else 0.0


def merged(spans):
    """The pieces of one output with overlaps inside it joined (per recording), so no second is counted twice."""
    out = []
    for s in sorted(spans, key=lambda x: (str(x.get("rec")), x["t0"])):
        if out and out[-1].get("rec") == s.get("rec") and s["t0"] <= out[-1]["t1"]:
            p = out[-1]
            if s["t1"] > p["t1"]:
                if p.get("w0") is not None and s.get("w1") is not None:
                    p["w1"] = s["w1"]
                p["t1"] = s["t1"]
        else:
            out.append(dict(s))
    return out


def seconds(spans):
    return sum(_len(s) for s in merged(spans))


def shared(a_spans, b_spans):
    """Seconds two outputs share."""
    a, b = merged(a_spans), merged(b_spans)
    return sum(overlap(x, y) for x in a for y in b)


def shared_share(a_spans, b_spans):
    """Shared seconds as a share of the shorter output's seconds (0..1)."""
    lo = min(seconds(a_spans), seconds(b_spans))
    return shared(a_spans, b_spans) / lo if lo > 0 else 0.0


def max_overlap(spans, used):
    """The largest time IoU of any piece of spans with any used piece (0..1)."""
    return max((iou(s, u) for s in spans for u in used), default=0.0)


def gain(score_norm, max_ov, cfg):
    w = cfg["weights"]
    return float(w["score"]) * float(score_norm) - float(w["overlap"]) * float(max_ov)


def posted_seconds(spans, posted):
    """Seconds of spans that are inside posted footage."""
    return shared(spans, posted)


def trim_posted(pieces_spans, posted, cfg):
    """[(piece, span)] -> the pairs whose span has at most postedToleranceSec inside posted footage (hard limit)."""
    tol = float(cfg["limits"]["postedToleranceSec"])
    return [(p, s) for p, s in pieces_spans if posted_seconds([s], posted) <= tol]


# ---------------------------------------------------------------- the allocator (D2)

def allocate(cands, view, cfg):
    """One selection rule for every short-form type. cands: [{"id", "kind", "score", "spans"}] (any order). view: a
    View (or anything with .posted_short and .rendered_short). -> (kept candidates in their given order, decisions
    [{"id", "kind", "kept", "reason", "gain", "maxOverlap"}]).

    Types are taken in cfg fillOrder; inside a type the best gain first (greedy, re-scored after each pick, as MMR).
    A candidate is not made when it uses posted short-form footage (more than postedToleranceSec) or shares at least
    sharedBlockShare of the shorter one's seconds with an output already made or chosen (short-form only)."""
    lim = cfg["limits"]
    tol, block = float(lim["postedToleranceSec"]), float(lim["sharedBlockShare"])
    order = {k: i for i, k in enumerate(cfg["fillOrder"])}
    shortf = set(cfg["shortForm"])
    chosen = [o["spans"] for o in view.rendered_short]
    used = [s for o in view.rendered_short for s in o["spans"]] + list(view.posted_short)
    kept_ids, decisions = set(), []
    kinds = sorted({c["kind"] for c in cands}, key=lambda k: (order.get(k, len(order)), k))
    for kind in kinds:
        pool = [c for c in cands if c["kind"] == kind]
        top = max((float(c.get("score") or 0.0) for c in pool), default=0.0)
        while pool:
            scored = []
            for c in pool:
                norm = float(c.get("score") or 0.0) / top if top > 0 else 0.0
                mo = max_overlap(c["spans"], used)
                scored.append((gain(norm, mo, cfg), mo, c))
            # best gain first; ties: the given order (stable)
            g, mo, c = max(scored, key=lambda x: (x[0], -pool.index(x[2])))
            pool.remove(c)
            reason = None
            if kind in shortf:
                ps = posted_seconds(c["spans"], view.posted_short)
                if ps > tol:
                    reason = f"uses {ps:.1f} s already posted as a short video in the last {cfg['windowDays']} days"
                else:
                    worst = max((shared_share(c["spans"], o) for o in chosen), default=0.0)
                    if worst >= block:
                        reason = (f"shares {worst * 100:.0f} % of its footage with another video "
                                  f"(limit {block * 100:.0f} %)")
            decisions.append({"id": c["id"], "kind": kind, "kept": reason is None, "reason": reason,
                              "gain": round(g, 4), "maxOverlap": round(mo, 4)})
            if reason is None:
                kept_ids.add(c["id"])
                if kind in shortf:
                    chosen.append(c["spans"])
                used.extend(c["spans"])
    return [c for c in cands if c["id"] in kept_ids], decisions


def long_limit(segs, spans_of, view, cfg):
    """The long video's hard limit: at most longMaxPostedShortShare of its seconds from posted short-form videos.
    segs: the planned segments; spans_of(seg) -> its span. Drops the segment with the most posted seconds first (ties:
    the lowest score, then the later one) until the share fits. -> (kept segments in their order, dropped)."""
    cap = float(cfg["limits"]["longMaxPostedShortShare"])
    keep, dropped = list(segs), []
    posted = list(view.posted_short)

    def share(xs):
        sp = [spans_of(g) for g in xs]
        tot = seconds(sp)
        return posted_seconds(sp, posted) / tot if tot > 0 else 0.0

    while keep and share(keep) > cap + 1e-9:
        worst = max(keep, key=lambda g: (posted_seconds([spans_of(g)], posted), -float(g.get("score") or 0.0),
                                         float(g.get("start") or 0.0)))
        keep.remove(worst)
        dropped.append(worst)
    return keep, dropped


def long_penalty(view, cfg):
    """For long_video.fit: seg span -> maxOverlap with footage used by short-form videos (rendered or posted)."""
    used = [s for o in view.rendered_short for s in o["spans"]] + list(view.posted_short)
    return lambda sp: max_overlap([sp], used)


# ---------------------------------------------------------------- BeatDrop (deliberate reuse respects the ledger)

def beatdrop_view(view, rec, wall0, cfg):
    """What the BeatDrop planner needs, on the recording's own clock: posted (hard: never a kill or move inside it),
    used (soft: rendered or posted short-form footage, each piece with how often it was used)."""
    def local(spans):
        out = []
        for s in spans:
            if s.get("rec") == rec:
                out.append((s["t0"], s["t1"]))
            elif wall0 is not None and s.get("w0") is not None:
                a, b = s["w0"] - wall0, s["w1"] - wall0
                if b > 0:
                    out.append((max(0.0, a), b))
        return out
    return {"posted": local(view.posted_short),
            "used": local([s for o in view.rendered_short for s in o["spans"]] + list(view.posted_short)),
            "momentSec": float(cfg["beatdrop"]["momentSec"]),
            "weights": dict(cfg["weights"])}


def uses(t0, t1, used):
    """How many used pieces a source window [t0, t1] touches (0 = unused)."""
    return sum(1 for a, b in used if min(b, t1) > max(a, t0))


def inside(t, spans, pad=0.0):
    return any(a - pad <= t <= b + pad for a, b in spans)


def window_iou(t0, t1, used):
    best = 0.0
    for a, b in used:
        ov = max(0.0, min(b, t1) - max(a, t0))
        den = (t1 - t0) + (b - a) - ov
        if den > 0:
            best = max(best, ov / den)
    return best


# ---------------------------------------------------------------- the ledger store (D1)

def db_path(data_dir):
    return os.path.join(data_dir, "clips", DB_NAME)


def _connect(data_dir):
    p = db_path(data_dir)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    con = sqlite3.connect(p, timeout=10)
    con.executescript(SCHEMA)
    return con


def sha256_file(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def kind_of(row, default, cfg):
    k = row.get("kind")
    if k in ("beatdrop", "countdown"):
        return k
    return cfg["kindByIdPrefix"].get(str(row.get("id") or "")[:1], default)


def row_spans(row, rec, wall0):
    """The source pieces of one render.json row: its pieces (montages, match reels, live clips cut in pieces, the long
    video), else start..end (a plain clip). A live clip names its own source file and wall start."""
    src = row.get("source") or rec
    if row.get("wallStart") is not None:  # live clip: wallStart is the wall time of row.start in its save file
        w0 = float(row["wallStart"]) - float(row.get("start") or 0.0)
    else:
        w0 = wall0
    pieces = row.get("pieces")
    if pieces:
        return [span(src, p["start"], p["end"], w0) for p in pieces
                if isinstance(p, dict) and p.get("end") is not None and float(p["end"]) > float(p["start"])]
    if row.get("end") is not None and float(row["end"]) > float(row.get("start") or 0.0):
        return [span(src, row.get("start") or 0.0, row["end"], w0)]
    return []


def record_render(data_dir, run, scope, render_dir, doc, kind="short", wall0=None, plan_spans=None, partial=False,
                  cfg=None, now=None):
    """D1: writes the outputs of one render.json document (the plan that was rendered) into the ledger. plan_spans:
    {row id: [span]} for a type whose source pieces live outside render.json (BeatDrop's plan). Rows without a file are
    not recorded (nothing was made). partial: only the rows in doc replace their older rows (render --only); else every
    older row of this run folder is superseded. -> number of outputs written."""
    cfg = cfg or load_config()
    now = time.time() if now is None else now
    rec = doc.get("recording")
    longf = set(cfg["longForm"])
    con = _connect(data_dir)
    try:
        with con:
            rows = [r for r in doc.get("clips") or [] if isinstance(r, dict) and r.get("files")]
            if partial:
                for r in rows:
                    con.execute("UPDATE output SET superseded=1 WHERE run=? AND scope=? AND out_id=?",
                                (run, scope, str(r.get("id"))))
            else:
                con.execute("UPDATE output SET superseded=1 WHERE run=? AND scope=?", (run, scope))
            n = 0
            for r in rows:
                k = kind_of(r, kind, cfg)
                sp = (plan_spans or {}).get(r.get("id")) or row_spans(r, rec, wall0)
                if not sp:
                    continue
                cur = con.execute(
                    "INSERT INTO output(run, scope, out_id, kind, form, recording, created_at) VALUES (?,?,?,?,?,?,?)",
                    (run, scope, str(r.get("id")), k, "long" if k in longf else "short", sp[0].get("rec"), now))
                oid = cur.lastrowid
                con.executemany("INSERT INTO segment(output_id, rec, t0, t1, w0, w1) VALUES (?,?,?,?,?,?)",
                                [(oid, s.get("rec"), s["t0"], s["t1"], s.get("w0"), s.get("w1")) for s in sp])
                for f in r.get("files") or []:
                    p = os.path.join(render_dir, "clips", str(r.get("id")), str(f.get("file") or ""))
                    sha = sha256_file(p) if f.get("file") and os.path.isfile(p) else None
                    con.execute("INSERT INTO file(output_id, layout, path, sha256) VALUES (?,?,?,?)",
                                (oid, f.get("layout"), p, sha))
                n += 1
            return n
    finally:
        con.close()


# ---------------------------------------------------------------- posted state (read-only from the post store)

def _epoch(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def posted_shas(data_dir, cfg):
    """{sha256 or sha256[:16]: [(platform, posted epoch)]} from the post store (read-only)."""
    pc = cfg["posted"]
    plat = pc["targetPlatform"]
    out = {}
    led = _read(os.path.join(data_dir, "posting", "ledger.json"))
    ents = (led or {}).get("entries") if isinstance(led, dict) else None
    for e in (ents.values() if isinstance(ents, dict) else ents if isinstance(ents, list) else []):
        if not isinstance(e, dict) or e.get("status") not in pc["statuses"] or not isinstance(e.get("sha256"), str):
            continue
        at = _epoch(e.get("publishAt")) or _epoch(e.get("updatedAt")) or _epoch(e.get("createdAt"))
        out.setdefault(e["sha256"], []).append((plat.get(e.get("target"), e.get("target")), at))
    q = _read(os.path.join(data_dir, "posting", "instagram-queue.json"))
    items = (q or {}).get("items") if isinstance(q, dict) else None
    for k, it in (items.items() if isinstance(items, dict) else []):
        if not isinstance(it, dict) or it.get("state") not in pc["instagramStates"]:
            continue
        sha16 = str(it.get("id") or k).split(".")[0]
        out.setdefault(sha16, []).append(("instagram", _epoch(it.get("postedAt")) or _epoch(it.get("updatedAt"))))
    return out


class View:
    """The ledger as one selection sees it. posted_short: pieces of short-form outputs posted in windowDays on a
    selection platform. rendered_short: [{"key", "spans"}] short-form outputs made in windowDays and not yet posted
    (current rows only; the run folder being made again (exclude) is left out: its rows are about to be replaced)."""

    def __init__(self, posted_short=(), rendered_short=()):
        self.posted_short = list(posted_short)
        self.rendered_short = list(rendered_short)

    @classmethod
    def empty(cls):
        return cls()

    @classmethod
    def load(cls, data_dir, cfg=None, exclude=None, now=None):
        cfg = cfg or load_config()
        now = time.time() if now is None else now
        cutoff = now - float(cfg["windowDays"]) * DAY
        if not data_dir or not os.path.isfile(db_path(data_dir)):
            return cls()
        shas = posted_shas(data_dir, cfg)
        plats = set(cfg["posted"]["selectionPlatforms"])
        shortf = set(cfg["shortForm"])
        con = _connect(data_dir)
        try:
            outs = con.execute("SELECT id, run, scope, kind, created_at, superseded FROM output").fetchall()
            files = {}
            for oid, sha in con.execute("SELECT output_id, sha256 FROM file WHERE sha256 IS NOT NULL"):
                files.setdefault(oid, []).append(sha)
            segs = {}
            for oid, rec, t0, t1, w0, w1 in con.execute("SELECT output_id, rec, t0, t1, w0, w1 FROM segment"):
                segs.setdefault(oid, []).append({"rec": rec, "t0": t0, "t1": t1, "w0": w0, "w1": w1})
        finally:
            con.close()
        posted, rendered = [], []
        for oid, run, scope, kind, created, sup in outs:
            if kind not in shortf:
                continue
            hits = [p for sha in files.get(oid, []) for p in shas.get(sha, []) + shas.get(sha[:16], [])]
            recent = [p for p in hits if p[0] in plats and (p[1] is None or p[1] >= cutoff)]
            if recent:
                posted.extend(segs.get(oid, []))
            elif not hits and not sup and created >= cutoff and (run, scope) != exclude:
                rendered.append({"key": f"{run}/{scope}/{oid}", "spans": segs.get(oid, [])})
        return cls(posted, rendered)


def view_for(data_dir, run, scope, cfg=None):
    """The View for one selection, or None when the flag is off (then every type picks exactly as before)."""
    if not data_dir or not on(data_dir):
        return None
    return View.load(data_dir, cfg, exclude=(run, scope))


def wall_start(recording, explicit=None):
    """Epoch seconds of the recording's source second 0, or None."""
    try:
        import clip_signals as sig  # noqa: PLC0415
        return sig.recording_start(recording, explicit).timestamp()
    except Exception:  # noqa: BLE001 - a recording without a time stamp is compared on its own clock only
        return None
