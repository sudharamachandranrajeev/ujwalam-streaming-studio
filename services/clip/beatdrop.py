# SPDX-License-Identifier: GPL-3.0-or-later
"""BD3 beat-locked edit planner (D415, plan docs/plan/2026-11-21-beatdrop-montages.md sections 1.3 and 5).

Takes a recording's BD1 moments (moments.py), a BD2 song map (song_map.py) and an optional reel style (RS1/RS2, its
mapped "cuts": shotSec, ratePerMin, beatShare) and builds a montage plan (data; schema
data/schemas/beatdrop-plan.schema.json):

- cold open: calm pieces (third person, scope, any stretch with no kill or gunshot), cut on downbeats only, slowed;
- a title slot over the intro's last bars (filled by BD5, beatdrop_titles.fill);
- the strongest kill exactly on the first drop; then kills and gunshots on beats, flicks/slides/jumps on off-beats
  (share from the style's beat share);
- breakdowns: calm slow-motion pieces cut on downbeats, letterbox;
- outro: a hero slot and a credits slot (filled by BD5, beatdrop_titles) over calm slow pieces.

Retiming: every piece is a whole number of output frames (60 fps) between beat-grid frames, so joins never drift; an
anchored piece's source window is placed so its kill/gunshot frame lands on its target beat's frame, at speed 1 or
slowed (never outside 0.5x-2x; when it does not fit, the next moment is tried). A ragdoll slow motion (speed-ramp) only
starts at the kill frame, so the kill stays on its beat.

Sound: the game is ducked under the music (per piece gain) with short cut-outs kept at full level around each gunshot
and kill; the song is the bed from the plan's songStart; one audio encode with the D411 limiter
(clip_montage.render_argv, extended, not forked). Effects (BD4) are listed in the plan and drawn by beatdrop_fx.

Music: the NCS library (montage_music.pick, seeded, no repeat of the last N) when Settings > Clips > Montage music is on
with a folder; else (D476) a song from Settings > Clips music (My music folder, the free music pack), picked the way
normal reels pick it (music_library.match). The made-here synth bed is never used: with no usable song no BeatDrop is
made (status "skipped: no music"; the beat-locked plan needs a song). The render always writes the music record.
Own kills (fix C, user-approved 2026-12-10): when the caller gives the recording's verified own kills
(moments_doc["ownKills"], own_kills_from_matches: kill-feed lines and the BR HUD counter rises, never a medal), every
piece is about one of them: the best streak first, each kill piece ownKills.pieceSec long (the lead-up, the kill on the
beat), no gunshot or move as its own piece (moves only inside a kill piece), no calm breakdown shots; the cold open is
the build-up to the best streak and the outro a slow replay of its first kill. Fewer than ownKills.minKills own kills:
no BeatDrop (status "skipped: too few kills", a plain reason). Without ownKills (older callers) the plan is as before.
Real footage UNVERIFIED (synthetic fixtures only: tests/py/test_beatdrop.py).
"""

from __future__ import annotations

import bisect
import os
import re
import statistics
import sys

import beatdrop_fx as bfx
from clip_common import CLIP_DATA, ClipError, NotStarted, current_steps, load_json, on_air, step_detail  # NotStarted: re-exported (beatdrop.NotStarted)

_HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(CLIP_DATA, "beatdrop.json")
GAMES = os.path.normpath(os.path.join(_HERE, "..", "..", "data", "games"))
PLAN = "beatdrop-plan.json"
GRAPH = "beatdrop-graph.txt"
# D532: the BeatDrop job's steps in order, in plain words (clip_common.Steps; the task shows "2 of 10 steps" and the
# step's words). Before, the job printed one made-up "0 of 1" line and then nothing for up to 35 minutes of planning.
MAKE_STEPS = (("kills", "Reading your kills and the recordings"), ("music", "Picking the music"),
              ("beats", "Finding the song's beats"), ("plan", "Planning the cuts"),
              ("footage", "Checking the footage for flashes"), ("prepare", "Getting the titles and effects ready"),
              ("h", "Making the H video"), ("v", "Making the V video"), ("check", "Checking the videos for flashes"),
              ("save", "Checking and saving the montage"))


def load_config(path=None):
    return load_json(path or CONFIG_FILE)


def load_game(game="codm", path=None):
    return load_json(path or os.path.join(GAMES, game, "beatdrop.json"))


def targets(style, cfg):
    """Target pace: the reel style's measured numbers when a style is chosen, else the defaults in the data file."""
    t = {k: cfg["targets"][k] for k in ("shotSec", "cutsPerMin", "beatShare")}
    c = (style or {}).get("cuts") or {}
    used = False
    if c.get("shotSec"):
        t["shotSec"], used = float(c["shotSec"]), True
    if c.get("ratePerMin"):
        t["cutsPerMin"], used = float(c["ratePerMin"]), True
    if c.get("beatShare") is not None:
        t["beatShare"], used = float(c["beatShare"]), True
    t["source"] = f"style:{(style or {}).get('id') or 'chosen'}" if used else "defaults"
    return t


class _Planner:
    def __init__(self, moments_doc, smap, cfg, game, style, max_sec, rec_seconds, luma=None):
        self.cfg, self.game = cfg, game
        self.luma = luma  # source seconds -> relative luminance 0..1 (LumaProbe), or None (no cut check)
        self.log = []
        self.fps = int(cfg["fps"])
        self.rfps = float(moments_doc["fps"])
        self.rec_len = float(rec_seconds or moments_doc["seconds"])
        ms = moments_doc["moments"]
        # 2026-12-10 (user-approved fix C): with the recording's verified own kills (moments_doc["ownKills"], from
        # own_kills_from_matches) the kill moments are those kills only, best streak first; no gunshot or move is its
        # own piece, the intro is the build-up of the best streak and the outro a slow replay of its last kill
        own = moments_doc.get("ownKills")
        self.own_mode = isinstance(own, list)
        self.best = None  # the best streak's first own kill ({"t", "streak", "streakAt", "from"})
        if self.own_mode:
            own = sorted(own, key=lambda k: float(k["t"]))
            ms = [m for m in ms if m["kind"] != "kill"] + \
                own_kill_moments(own, self.rfps, float((cfg.get("ownKills") or {}).get("tightSec") or 0.0))
            self.best = min(own, key=lambda k: (-int(k["streak"]), float(k["streakAt"]), float(k["t"])), default=None)
            # D513 review: each own kill by its moment frame (own_kill_moments' rounding), so the drop's kill finds its
            # own match start (the drop may not be the best streak's kill: posted footage or a kill that does not fit)
            self.own_by_frame = {int(round(float(k["t"]) * self.rfps)): k for k in own}
        self.own_all = sorted(float(k["t"]) for k in own) if self.own_mode else []
        self.moments = ms
        st = self.st = lambda m: m["frame"] / self.rfps  # noqa: E731 - the moment's source time from its frame
        self.kills = sorted((m for m in ms if m["kind"] == "kill"), key=lambda m: (-m["strength"], m["frame"]))
        margin = float(game["noKillMarginSec"])
        self.killish = sorted(st(m) for m in ms if m["kind"] in ("kill", "gunshot", "hit", "killcam"))
        self.sounds = sorted(st(m) for m in ms if m["kind"] in ("kill", "gunshot"))
        self.kill_ts = sorted(st(m) for m in ms if m["kind"] == "kill")
        self.shot_ts = sorted(st(m) for m in ms if m["kind"] == "gunshot")
        self.scopes = sorted(st(m) for m in ms if m["kind"] == "scope-in")
        shots = sorted((m for m in ms if m["kind"] == "gunshot" and all(abs(st(m) - st(k)) > margin for k in self.kills)),
                       key=lambda m: (-m["strength"], m["frame"]))
        self.on_queue = (self.kills if "kill" in game["onBeatKinds"] else []) + \
            (shots if "gunshot" in game["onBeatKinds"] else [])
        # R1 fix (D464): an off-beat move (camera-motion flick, slide, jump) also fires when a menu opens or closes, so
        # it is used only with the player's own play (game moveInMatchKinds) within moveInMatchSec on each side of it
        play = sorted(st(m) for m in ms if m["kind"] in (game.get("moveInMatchKinds") or ()))
        mw = float(game.get("moveInMatchSec") or 0)

        def _played(t):
            if not mw:
                return True
            i = bisect.bisect_left(play, t - mw)
            before = i < len(play) and play[i] <= t
            j = bisect.bisect_left(play, t)
            return before and j < len(play) and play[j] <= t + mw

        self.offs = sorted((m for m in ms if m["kind"] in game["offBeatKinds"] and _played(st(m))),
                           key=lambda m: (-m["strength"], m["frame"]))
        if self.own_mode:  # fix C: pieces only around own kills; moves may show inside a kill piece, never alone
            self.on_queue, self.offs = list(self.kills), []
        # 6h D2 (D466, footage_ledger.beatdrop_view): never a kill or move from a posted short video; the rest in
        # overlap-penalised order (with no used footage this is the strength order above)
        self.footage = cfg.get("footage") or None
        if self.footage:
            self.kills, shots, self.offs = (self._ledger_order(q) for q in (self.kills, shots, self.offs))
            self.on_queue = (self.kills if "kill" in game["onBeatKinds"] else []) + \
                (shots if "gunshot" in game["onBeatKinds"] else [])
        self.calm_k = sorted((st(m), m["kind"]) for m in ms if m["kind"] in game["calmKinds"])
        self.calms = [t for t, _ in self.calm_k]
        # R1 phase 6b (D455): a calm shot is gameplay only: gameplay activity within calmInMatchSec on each side of
        # it (or inside it) (lobby, map vote, result, victory or defeat screens have none on one side or both)
        self.activity = sorted(st(m) for m in ms if m["kind"] in game["matchActivityKinds"])
        self.in_match = float(game["calmInMatchSec"])
        self.rng = None  # BD7 another-take: a seeded random.Random that shuffles the calm starts
        self.margin = margin
        self.tg = targets(style, cfg)
        self.smap = smap
        self.max_sec = float(max_sec or cfg["maxSec"])
        self.used = []  # source spans already in the montage
        self.taken = set()
        self.pieces, self.effects = [], []
        self.song0 = 0.0

    # ---------------------------------------------------------------- helpers
    def _ledger_order(self, queue):
        """Moments outside posted footage, best gain first: ws * strength/max - wo * IoU of the moment's window with
        used footage (ties: the queue's own order)."""
        import footage_ledger as fl  # noqa: PLC0415
        fv = self.footage
        pad = float(fv["momentSec"])
        ws, wo = float(fv["weights"]["score"]), float(fv["weights"]["overlap"])
        keep = [m for m in queue if not fl.inside(self.st(m), fv["posted"], pad)]
        top = max((float(m["strength"]) for m in keep), default=0.0) or 1.0
        pos = {id(m): i for i, m in enumerate(keep)}

        def g(m):
            t = self.st(m)
            return ws * float(m["strength"]) / top - wo * fl.window_iou(t - pad, t + pad, fv["used"])
        return sorted(keep, key=lambda m: (-g(m), pos[id(m)]))

    def F(self, song_t):  # song seconds -> output frame
        return int(round((song_t - self.song0) * self.fps))

    def _free(self, a, b):
        return all(b <= u0 or a >= u1 for u0, u1 in self.used)

    def _no_kill(self, a, b):
        i = bisect.bisect_left(self.killish, a - self.margin)
        return i >= len(self.killish) or self.killish[i] > b + self.margin

    def _in_match(self, a, b):
        # activity in [a - W, b] and in [a, b + W]: the match runs on both sides of (or through) the shot
        i = bisect.bisect_left(self.activity, a - self.in_match)
        before = i < len(self.activity) and self.activity[i] <= b
        j = bisect.bisect_left(self.activity, a)
        after = j < len(self.activity) and self.activity[j] <= b + self.in_match
        return before and after

    def _keep(self, s0, s1, speed):
        a = self.cfg["audio"]
        out = []
        for t in self.sounds:
            if s0 <= t <= s1:
                lo = (t - s0) / speed
                out.append([round(max(0.0, lo - a["keepPreSec"]), 4), round(lo + a["keepPostSec"], 4)])
        return out

    def _add(self, part, f0, f1, s0, speed, anchor=None, gain=None, keep=None, ramp=None):
        n = f1 - f0
        s1 = s0 + n / self.fps * speed
        self.used.append((s0, s1))
        p = {"part": part, "src": {"start": round(s0, 4), "end": round(s1, 4)}, "speed": round(speed, 4),
             "outStart": f0, "outFrames": n, "anchor": anchor,
             "game": {"gain": float(gain if gain is not None else self.cfg["audio"]["gameGain"]),
                      "keep": keep if keep is not None else self._keep(s0, s1, speed)}}
        if ramp:
            p["ramp"] = ramp
        self.pieces.append(p)
        return p

    def calm(self, part, f0, f1, speed):
        """A calm piece (no kill or gunshot inside, inside a match: _in_match): near a calm moment first, else any free
        stretch of gameplay."""
        if f1 <= f0:
            return None
        sp_min = float(self.cfg["speed"]["min"])
        starts = [(max(0.0, c - 0.2), k) for c, k in self.calm_k] +             [(k * 0.5, None) for k in range(int(self.rec_len / 0.5) + 1)]
        if self.rng is not None:
            self.rng.shuffle(starts)
        fv = self.footage
        if fv:  # 6h D2 (D466): never posted footage; unused footage first, then the least-used (stable: the order above)
            import footage_ledger as fl  # noqa: PLC0415
        for reuse in (False, True):
            s = speed
            while s >= sp_min - 1e-9:
                ln = (f1 - f0) / self.fps * s
                order = starts
                if fv:
                    order = sorted((x for x in starts if not fl.uses(x[0], x[0] + ln, fv["posted"])),
                                   key=lambda x: fl.uses(x[0], x[0] + ln, fv["used"]))
                for a, kind in order:
                    b = a + ln
                    if b <= self.rec_len - 1.0 / self.rfps and self._no_kill(a, b) and self._in_match(a, b)                             and (reuse or self._free(a, b)):
                        p = self._add(part, f0, f1, a, s, gain=self.cfg["audio"]["calmGain"], keep=[])
                        if kind:
                            p["near"] = kind  # BD7: the calm moment this shot starts at (the plain-word summary)
                        return p
                s = round(s - 0.125, 4)
        raise ClipError("beatdrop: the recording has no calm stretch (no kill or gunshot) long enough for the cold open")

    def fit(self, m, f0, fa, f1):
        """The source start and speed that put moment m's frame on output frame fa, inside [f0, f1), or None."""
        if id(m) in self.taken:
            return None
        sa = self.st(m)
        pre, post = (fa - f0) / self.fps, (f1 - fa) / self.fps
        if any(u0 <= sa <= u1 for u0, u1 in self.used):
            return None
        lo = max([0.0] + [u1 for u0, u1 in self.used if u1 <= sa])
        hi = min([self.rec_len - 1.0 / self.rfps] + [u0 for u0, u1 in self.used if u0 >= sa])
        # no other kill (either side) and no gunshot of another moment (before the anchor, beyond the margin that ties
        # a gunshot to this kill) inside the piece: it would land off the beat (D415 review). Too short at 0.5x: the
        # next moment is tried.
        eps = 1.5 / self.rfps
        if not self.own_mode:
            lo = max([lo] + [t + eps for t in self.kill_ts if t < sa - 1e-6]
                     + [t + eps for t in self.shot_ts if t < sa - self.margin])
        # fix C (2026-12-10): with own kills only kills are anchors, so the lead-up may show the fight (gunshots) and
        # the streak's earlier kills; a later kill still ends the piece (it would land off the beat)
        hi = min([hi] + [t - eps for t in self.kill_ts if t > sa + 1e-6])
        s = 1.0
        if pre > 0:
            s = min(s, (sa - lo) / pre)
        if post > 0:
            s = min(s, (hi - sa) / post)
        sp = self.cfg["speed"]
        if s < float(sp["min"]) or s > float(sp["max"]):
            return None
        if self.footage and any(min(b, sa + post * s) > max(a, sa - pre * s) for a, b in self.footage["posted"]):
            return None  # 6h (D466): the shot around the moment never reaches into posted footage
        return sa - pre * s, s

    def anchored(self, part, queue, f0, fa, f1, beat):
        for m in queue:
            r = self.fit(m, f0, fa, f1)
            if r:
                s0, s = r
                self.taken.add(id(m))
                return self._add(part, f0, f1, s0, s, anchor={
                    "kind": m["kind"], "frame": m["frame"], "srcT": round(self.st(m), 4), "outFrame": fa,
                    "outT": round(fa / self.fps, 4), "onBeat": beat, "strength": m["strength"]})
        return None

    def kill_piece(self, j, oi, beats):
        """Fix C: a body piece of about ownKills.pieceSec (1.5-3 s, whole beats from beats[j]) with an own kill on its
        last beat but one: the lead-up first, the kill on the beat, one beat after it. Longest first, then shorter; the
        kill queue's order (best streak first) wins over the length. -> (piece, beats used) or (None, 0)."""
        lo_s, hi_s = (float(x) for x in self.cfg["ownKills"]["pieceSec"])
        ks = [k for k in range(oi - j, 0, -1) if lo_s - 1e-6 <= beats[j + k] - beats[j] <= hi_s + 1e-6]
        if not ks and oi > j:  # too close to the outro for a whole piece: the longest that is left
            ks = [oi - j]
        for m in self.on_queue:
            for k in ks:
                ai = j + k - 1 if k >= 2 else j
                p = self.anchored("body", [m], self.F(beats[j]), self.F(beats[ai]), self.F(beats[j + k]), True)
                if p:
                    return p, k
        return None, 0

    def buildup_floor(self, drop):
        """D513 review: the earliest source second the build-up may show: the start of the drop kill's own match (not
        the best streak's: the drop may be another kill), and after the end of any posted footage (footage ledger, the
        same hard rule as every other piece) between it and the drop piece's start."""
        end_src = float(drop["src"]["start"])
        a = drop["anchor"]
        k = self.own_by_frame.get(int(a["frame"]))
        if k is None:  # not one of the own kills (cannot happen in own-kill mode): the match of the last kill before it
            k = max((x for x in self.own_by_frame.values() if float(x["t"]) <= float(a["srcT"]) + 1e-6),
                    key=lambda x: float(x["t"]), default=self.best or {})
        lo = max(0.0, float(k.get("from") or 0.0))
        for p0, p1 in (self.footage or {}).get("posted") or []:
            if float(p0) < end_src:
                lo = max(lo, min(float(p1), end_src))
        return lo

    def buildup(self, merged, end_src, lo):
        """Fix C: the cold open is the build-up of the drop's kill (the best streak's first kill when it fits), one
        stretch of the recording before it, never earlier than lo (buildup_floor: its match start, posted footage),
        slowed to coldOpen.speed (down to speed.min when the stretch is shorter), cut on merged's downbeats and ending
        at end_src. Intro cuts the stretch cannot fill are calm shots as before (logged)."""
        co, sp_min = self.cfg["coldOpen"], float(self.cfg["speed"]["min"])
        pairs = [(self.F(a), self.F(b)) for a, b in zip(merged, merged[1:]) if self.F(b) > self.F(a)]
        total = sum(f1 - f0 for f0, f1 in pairs) / self.fps
        speed = float(co["speed"])
        if total and end_src - total * speed < lo:
            speed = max(sp_min, round((end_src - lo) / total, 4))
        cur, spans = end_src, []
        for f0, f1 in reversed(pairs):
            ln = (f1 - f0) / self.fps * speed
            if cur - ln < lo - 1e-6:
                break
            cur -= ln
            spans.append((f0, f1, cur))
        for f0, f1, s0 in reversed(spans):
            p = self._add("cold-open", f0, f1, s0, speed, gain=self.cfg["audio"]["calmGain"], keep=[])
            p["near"] = "build-up"
        rest = pairs[:len(pairs) - len(spans)]
        if rest:
            self.log.append(f"the build-up before the drop's kill is too short for the whole intro (its match start or "
                            f"posted footage): {len(rest)} intro shot(s) are calm shots")
        for f0, f1 in rest:
            self.calm("cold-open", f0, f1, float(co["speed"]))

    def replay(self, part, f0, f1, speed, s0):
        """Fix C: a slow replay piece of the best kill (the outro, footage used again on purpose) from source s0."""
        p = self._add(part, f0, f1, s0, speed, gain=self.cfg["audio"]["calmGain"], keep=[])
        p["near"] = "replay"
        return p

    def fx(self, fn, at, **extra):
        e = {"fn": fn, "at": round(at, 4), "params": bfx.params_for(fn, (self.cfg.get("effectParams") or {}).get(fn),
                                                                    preset_id=self.cfg["effects"][fn])}
        e.update(extra)
        self.effects.append(e)
        return e

    # ---------------------------------------------------------------- the plan
    def build(self):
        cfg, sm = self.cfg, self.smap
        beats, downs = list(sm["beats"]), list(sm["downbeats"])
        period = float(sm["period"])
        bar = period * int(sm["beatsPerBar"])
        co = cfg["coldOpen"]
        if not self.on_queue:
            raise ClipError("beatdrop: no kill or gunshot moments in this recording")
        # the song's first drop wins (D415 review): coldOpen.minSec is a soft target, an earlier drop shortens the cold
        # open (logged); only a drop too early for any intro (< coldOpen.minBars bars) is missed, recorded with the reason,
        # and the kill goes on the next drop. The later drop is never called the first drop (song.firstDrop null).
        min_intro = int(co["minBars"]) * bar
        drops = sorted(float(d) for d in sm.get("drops") or [])
        self.missed = None
        drop = None
        for d in drops:
            if d >= min_intro - 1e-6:
                drop = d
                break
            if self.missed is None:
                self.missed = {"at": round(d, 4), "reason": f"the song's first drop at {d:.2f} s is earlier than the "
                               f"shortest intro ({int(co['minBars'])} bars, {min_intro:.2f} s): the kill is on the next drop"}
                self.log.append("firstDropMissed: " + self.missed["reason"])
        if drop is None:
            drop = next((d for d in downs if d >= float(co["minSec"])), None)
            if drop is None:
                raise ClipError("beatdrop: the song has no drop or downbeat after the cold open's minimum length")
        elif drop < float(co["minSec"]):
            self.log.append(f"cold open shortened to {drop:.2f} s (target {float(co['minSec']):g} s): the song's first "
                            f"drop comes earlier")
        self.first_drop = drop if drops and self.missed is None else None
        drop = min(beats, key=lambda b: abs(b - drop))  # the drop on the grid
        if drop > float(co["maxSec"]):  # a long intro: the song starts later, on a downbeat
            self.song0 = min(d for d in downs if drop - d <= float(co["maxSec"]))
        bi = beats.index(drop)
        lead = int(co["leadBeats"])
        cut_drop = beats[bi - lead] if bi - lead >= 0 else self.song0
        oc = cfg["outro"]
        outro_bars = int(oc["heroBars"]) + int(oc["creditsBars"])
        song_end_cap = min(float(sm["duration"]), self.song0 + self.max_sec)
        ends = [d for d in downs if d <= song_end_cap and d - outro_bars * bar > drop + bar]
        if not ends:
            raise ClipError("beatdrop: the song is too short for a drop, a body and an outro")
        song_end = ends[-1]
        outro0 = song_end - outro_bars * bar
        outro0 = min(downs, key=lambda d: abs(d - outro0))

        # cold open: downbeat cuts merged to about coldOpen.shotSec, then the lead-in cut before the drop
        cuts = [self.song0] + [d for d in downs if self.song0 < d < cut_drop - period / 2]
        merged = [cuts[0]]
        for c in cuts[1:]:
            if c - merged[-1] >= float(co["shotSec"]) - 1e-6:
                merged.append(c)
        if cut_drop - merged[-1] < period * 0.99 and len(merged) > 1:
            merged.pop()
        merged.append(cut_drop)
        if not self.own_mode:  # own kills: the build-up is made once the drop's piece is known (below)
            for a, b in zip(merged, merged[1:]):
                self.calm("cold-open", self.F(a), self.F(b), float(co["speed"]))
        title_bars = int(cfg["title"]["bars"])
        slots = {"title": {"start": round(max(0.0, drop - title_bars * bar - self.song0), 4),
                           "end": round(drop - self.song0, 4), "content": None}}
        self.fx("letterbox", 0.0, end=round(self.F(cut_drop) / self.fps, 4))

        # the drop: the strongest kill exactly on it
        n = max(1, int(round(float(self.tg["shotSec"]) / period)))
        oi = beats.index(outro0) if outro0 in beats else bisect.bisect_left(beats, outro0)
        first_end = min(bi + max(n - lead, 1), oi)
        if self.own_mode:  # fix C: the drop's kill piece is at least ownKills.pieceSec[0] long too
            lo_s = float(cfg["ownKills"]["pieceSec"][0])
            first_end = next((i for i in range(bi + 1, oi + 1) if beats[i] - cut_drop >= lo_s - 1e-6), oi)
        p = self.anchored("drop", self.kills or self.on_queue, self.F(cut_drop), self.F(drop), self.F(beats[first_end]), True)
        if p is None:
            raise ClipError("beatdrop: no kill fits on the first drop")
        self._on_anchor(p, first=True)
        if self.own_mode:  # fix C: the build-up of the drop's kill, ending where the drop piece's footage starts
            self.buildup(merged, p["src"]["start"], self.buildup_floor(p))
        j = first_end
        n_on, n_off, kills_on = 1, 0, 1
        offs_share = 1.0 - float(self.tg["beatShare"])
        secs = sm.get("sections") or []
        while j < oi:
            t = beats[j]
            sec = next((s for s in secs if s["start"] - 1e-6 <= t < s["end"] - 1e-6), None)
            if self.own_mode:  # fix C: only own kills, each 1.5-3 s with its lead-up (no calm breakdown shots)
                p, k = self.kill_piece(j, oi, beats)
                if p is None:  # out of kills: the outro (a slow replay of the best kill) starts here
                    song_end = min(float(sm["duration"]), t + outro_bars * bar)
                    song_end = max((d for d in downs if t < d <= song_end + 1e-6), default=song_end)
                    outro0 = t
                    break
                kills_on += 1
                self._on_anchor(p, kill_no=kills_on)
                n_on += 1
                j += k
                continue
            if sec and sec["kind"] == "breakdown":
                nd = next((d for d in downs if d > t + period / 2), None)
                stop = min(nd if nd is not None else beats[oi], sec["end"], beats[oi])
                stop = min(beats, key=lambda b: abs(b - stop))
                if stop <= t:
                    stop = beats[min(j + 1, oi)]
                self.calm("breakdown", self.F(t), self.F(stop), float(cfg["breakdown"]["speed"]))
                self.fx("letterbox", round(self.F(t) / self.fps, 4), end=round(self.F(stop) / self.fps, 4))
                j = beats.index(stop)
                continue
            if self.offs and (n_off + 1) / (n_on + n_off + 1) <= offs_share + 1e-9 and j + 1 <= oi:
                f0, f1 = self.F(t), self.F(beats[j + 1])
                fa = self.F(t + period / 2)
                p = self.anchored("body", self.offs, f0, fa, f1, False)
                if p:
                    if f0 > 0:
                        self.fx("whip-pan", f0 / self.fps)
                    n_off += 1
                    j += 1
                    continue
            k = min(n, oi - j)
            ai = j + (1 if k >= 2 else 0)
            p = self.anchored("body", self.on_queue, self.F(t), self.F(beats[ai]), self.F(beats[j + k]), True)
            if p is None:  # out of moments: the outro starts at the next downbeat (calm until then)
                nd = next((d for d in downs if d >= t - 1e-6), outro0)
                if nd > t:
                    self.calm("body", self.F(t), self.F(nd), 1.0)
                song_end = min(float(sm["duration"]), nd + outro_bars * bar)
                song_end = max((d for d in downs if d <= song_end + 1e-6), default=song_end)
                outro0 = nd
                break
            if p["anchor"]["kind"] == "kill":
                kills_on += 1
            self._on_anchor(p, kill_no=kills_on)
            n_on += 1
            j += k
        # outro: hero slot and credits slot over calm slow pieces
        hero_end = outro0 + int(oc["heroBars"]) * bar
        hero_end = min(downs + [song_end], key=lambda d: abs(d - hero_end))
        if self.own_mode:  # fix C: the outro is a slow replay of the drop's kill (the best streak), not calm footage
            if hero_end <= outro0:
                hero_end = song_end
            sp = float(oc["heroSpeed"])
            kt = next(p["anchor"]["srcT"] for p in self.pieces if p["part"] == "drop")
            ln = (self.F(song_end) - self.F(outro0)) / self.fps * sp
            s0 = min(max(0.0, kt - ln / 3.0), max(0.0, self.rec_len - 1.0 / self.rfps - ln))
            r = self.replay("outro", self.F(outro0), self.F(hero_end), sp, s0)
            if song_end > hero_end:
                self.replay("outro", self.F(hero_end), self.F(song_end), sp, r["src"]["end"])
        else:
            self.calm("outro", self.F(outro0), self.F(hero_end), float(oc["heroSpeed"]))
            if song_end > hero_end:
                self.calm("outro", self.F(hero_end), self.F(song_end), float(oc["heroSpeed"]))
        slots["hero"] = {"start": round(self.F(outro0) / self.fps, 4), "end": round(self.F(hero_end) / self.fps, 4), "content": None}
        slots["credits"] = {"start": round(self.F(hero_end) / self.fps, 4), "end": round(self.F(song_end) / self.fps, 4),
                            "content": None}
        self.fx("letterbox", round(self.F(outro0) / self.fps, 4), end=round(self.F(song_end) / self.fps, 4))
        self.fx("bloom-grade", 0.0)
        self.pieces.sort(key=lambda p: p["outStart"])  # the build-up's calm fill (if any) is added after its spans
        fl = cfg["flash"]
        cuts = self.cut_jumps()
        self.effects = bfx.space_flashes(self.effects, int(fl["maxPerSec"]), float(fl["minGapSec"]), cuts=cuts,
                                         soften_frames=int(fl["softenFrames"]), fps=self.fps, budget=planned_budget(fl))
        n_soft = sum(1 for c in cuts if c["softened"])
        if n_soft:
            self.log.append(f"{n_soft} hard cut(s) with a big brightness jump over the flash budget: softened with a "
                            f"{int(fl['softenFrames'])}-frame dissolve")
        total_f = self.F(song_end)
        reel_beats = [round((b - self.song0), 4) for b in beats if self.song0 <= b <= song_end]
        out = {"version": 1, "kind": "beatdrop", "status": "unverified", "fps": self.fps,
               "songStart": round(self.song0, 4), "total": round(total_f / self.fps, 4), "frames": total_f,
               "song": {"bpm": sm["bpm"], "period": period,
                        "firstDrop": round(drop - self.song0, 4) if self.first_drop is not None else None,
                        "dropAt": round(drop - self.song0, 4), "beats": reel_beats,
                        "downbeats": [round(d - self.song0, 4) for d in downs if self.song0 <= d <= song_end]},
               "targets": self.tg, "slots": slots, "pieces": self.pieces, "effects": self.effects,
               "cuts": cuts, "log": self.log, "stats": stats(self.pieces, self.fps)}
        if self.missed:
            out["firstDropMissed"] = self.missed
        if self.own_mode:  # fix C: how many verified own kills the recording had (the pieces use what fits the song)
            out["ownKills"] = len(self.own_all)
        return out

    def cut_jumps(self):
        """Hard cuts whose relative luminance jumps by flash.cutDelta or more (darker side below flash.darkerBelow): the
        mean luminance at the outgoing piece's last frame and the incoming piece's first frame (self.luma, a cached low
        resolution probe of the recording, cached). -> [{"at" (reel s), "from", "to"}]; [] without a luma track."""
        if self.luma is None:
            return []
        fl = self.cfg["flash"]
        win = getattr(self.luma, "windows", None)  # R1 phase 6b: the checker's one-third windows, not only the mean
        out = []
        for a, b in zip(self.pieces, self.pieces[1:]):
            ta, tb = max(0.0, a["src"]["end"] - 1.0 / self.rfps), b["src"]["start"]
            la, lb = float(self.luma(ta)), float(self.luma(tb))
            pairs = list(zip(win(ta), win(tb))) if win else [(la, lb)]
            if any(abs(x - y) >= float(fl["cutDelta"]) and min(x, y) < float(fl["darkerBelow"]) for x, y in pairs):
                out.append({"at": round(b["outStart"] / self.fps, 4), "from": round(la, 4), "to": round(lb, 4)})
        return out

    def _on_anchor(self, p, first=False, kill_no=0):
        """Effects on an on-beat anchor: shake, an impact flash (re-spaced later), RGB split on the drop and every Nth
        kill, a scope push at the piece's end when the shot was scoped, a ragdoll slow motion on every Nth kill."""
        a = p["anchor"]
        t = a["outT"]
        self.fx("shot-shake", t)
        self.fx("impact-flash", t)
        if first or (a["kind"] == "kill" and kill_no % int(self.cfg["rgbSplitEvery"]) == 0):
            self.fx("rgb-split", t)
        s0 = p["src"]["start"]
        end_t = (p["outStart"] + p["outFrames"]) / self.fps
        if any(s0 <= sc <= a["srcT"] for sc in self.scopes):
            self.fx("scope-zoom-transition", end_t)
        # D479 (user 2026-12-04): sparks round every on-beat kill (the drop's included), a smoke puff on the drop and
        # every smokeEvery-th kill, low beside the kill, alternating sides; Settings > Clips "BeatDrop sparks and smoke" (killFx.on,
        # set by make() from the beatdrop-kill-fx feature). Drawn by beatdrop_killfx, not by the effects graph.
        kf = self.cfg.get("killFx") or {}
        if kf.get("on") and a["kind"] == "kill":
            k = max(1, int(kill_no))
            if first or k % max(1, int(kf.get("particlesEvery", 1))) == 0:
                self.fx("kill-particles", t, variant=k)
            if first or k % max(1, int(kf.get("smokeEvery", 2))) == 0:
                self.fx("kill-smoke", t, variant=k // max(1, int(kf.get("smokeEvery", 2))), side=1 if k % 4 < 2 else -1)
        # D459: Settings > Clips > Slow motion for BeatDrop (cfg slowMotion, set by make()): off = no ragdoll slow
        # motion at all; on = the ragdoll rhythm as before at the user's factor. Absent (older callers): as before.
        sm = self.cfg.get("slowMotion")
        if sm is not None and not sm.get("on"):
            return
        if a["kind"] == "kill" and p["speed"] == 1.0 and (first or kill_no % int(self.cfg["ragdollEvery"]) == 0):
            e = bfx.params_for("ragdoll-slowmo", (self.cfg.get("effectParams") or {}).get("ragdoll-slowmo"), preset_id=self.cfg["effects"]["ragdoll-slowmo"])
            if sm is not None:
                # D461 review: a factor from settings outside (0, 1] made end negative or infinite; clamp it
                try:
                    f = float(sm["factor"])
                except (TypeError, ValueError, KeyError):
                    f = float(e["factor"])
                e = dict(e, factor=min(1.0, max(0.1, f)) if f == f else float(e["factor"]))
            at = (a["outFrame"] - p["outStart"]) / self.fps
            g = float(e["catchUp"])
            end = at + e["sec"] + e["sec"] * (1.0 / e["factor"] - 1.0) * g / (g - 1.0)
            if end < p["outFrames"] / self.fps - 1.0 / self.fps:
                p["ramp"] = {"at": round(at, 4), "sec": e["sec"], "factor": e["factor"], "catchUp": g,
                             "catchUpEnd": round(end, 4), "audio": "sync"}
                self.fx("ragdoll-slowmo", t)


def own_kills_from_matches(matches, mcfg):
    """Fix C (2026-12-10): the verified own kills of a recording's matches (match_gate.segment ownKillTimes: the own
    kill-feed lines and, in BR, the HUD kill counter rises; never a medal) -> [{"t", "streak", "streakAt", "from",
    "match"}] in time order. A streak: own kills of one match no more than the kill montage's chain gap apart
    (montage.json chainGapSecByMode for the match's mode family, else chainGapSec); streak = its kill count, streakAt = its
    first kill, from = its match start (the build-up never reaches into an earlier match)."""
    by_mode = mcfg.get("chainGapSecByMode") or {}
    out = []
    for mi, m in enumerate(matches):
        ts = sorted(float(t) for t in (m.get("ownKillTimes") or []))
        # the mode family ("br", "mp") keys chainGapSecByMode; mode is the game mode read first ("battle royale")
        fam = m.get("family") or m.get("mode")
        gap = float(by_mode.get(fam, by_mode.get(m.get("mode"), mcfg["chainGapSec"])))
        run = []
        for t in ts + [None]:
            if run and (t is None or t - run[-1] > gap):
                out += [{"t": round(x, 3), "streak": len(run), "streakAt": round(run[0], 3),
                         "from": round(float(m.get("start") or 0.0), 3), "match": mi} for x in run]
                run = []
            if t is not None:
                run.append(t)
    return sorted(out, key=lambda k: k["t"])


def own_kill_moments(own, rfps, tight_sec=0.0):
    """Own kills (own_kills_from_matches) as BD1 kill moments: strength = the streak's kill count over the best
    streak's (0..1), so the planner's kill queue (strength, then time) puts the best streak first, in kill order. A kill
    less than tight_sec before the next one of its match is left out: it shows in the lead-up of that kill's piece (one
    piece for a quick double)."""
    top = max((int(k["streak"]) for k in own), default=1) or 1
    out = []
    for i, k in enumerate(own):
        nxt = own[i + 1] if i + 1 < len(own) else None
        if nxt and nxt.get("match") == k.get("match") and float(nxt["t"]) - float(k["t"]) < float(tight_sec):
            continue
        out.append({"kind": "kill", "frame": int(round(float(k["t"]) * rfps)), "strength": round(int(k["streak"]) / top, 4),
                    "source": "own"})
    return out


FEW_KILLS = "skipped: too few kills"  # fix C: nothing written or swept, the previous record and video stay


def few_kills(moments_doc, cfg):
    """Fix C: the plain reason no BeatDrop is made (fewer than ownKills.minKills verified own kills), or None. Only when
    the caller gave the own kills (moments_doc["ownKills"]; "ownKillsWhy": why they could not be read)."""
    own = moments_doc.get("ownKills")
    if not isinstance(own, list):
        return None
    need = int((cfg.get("ownKills") or {}).get("minKills") or 0)
    if len(own) >= need:
        return None
    why = moments_doc.get("ownKillsWhy")
    if why:
        return f"{why}; a BeatDrop needs at least {need} of your own kills"
    return f"only {_n(len(own), 'own kill')} found in this recording; a BeatDrop needs at least {need}"


def planned_budget(fl):
    """Transitions the plan may place in any 1 s window (flash.plannedTransitionsPerSec, default 2 x maxPerSec, the
    checker's own limit). R1 phase 6b (D455): below the limit, so the footage's own flashes fit in what is left."""
    return int(fl.get("plannedTransitionsPerSec", 2 * int(fl["maxPerSec"])))


def stats(pieces, fps):
    """Planned pace: median shot, cuts per minute, share of anchors on a beat."""
    lens = [p["outFrames"] / fps for p in pieces]
    total = sum(lens)
    anchors = [p["anchor"] for p in pieces if p.get("anchor")]
    return {"pieces": len(pieces), "medianShotSec": round(statistics.median(lens), 3) if lens else None,
            "cutsPerMin": round((len(pieces) - 1) / total * 60.0, 1) if total else None,
            "onBeatShare": round(sum(1 for a in anchors if a["onBeat"]) / len(anchors), 3) if anchors else None,
            "kills": sum(1 for a in anchors if a["kind"] == "kill")}


def plan(moments_doc, smap, cfg=None, game=None, style=None, max_sec=None, rec_seconds=None, luma=None):
    """moments (moments.find_moments output) + song map (song_map.song_map output) [+ mapped reel style] -> plan.
    luma: source seconds -> relative luminance 0..1 (a LumaProbe), for the hard-cut flash check."""
    cfg = cfg or load_config()
    game = game or load_game(moments_doc.get("game") or "codm")
    return _Planner(moments_doc, smap, cfg, game, style, max_sec, rec_seconds, luma).build()


# ---------------------------------------------------------------- BD7 retakes and summary (D418)

RETAKES = ("another-take", "slower-intro", "more-third-person", "swap")
_ANCHOR_FX = ("shot-shake", "impact-flash", "rgb-split", "ragdoll-slowmo", "kill-particles", "kill-smoke")


def _state(pl, moments_doc, cfg, game, luma=None, rec_seconds=None):
    """A planner that knows the saved plan's timeline: no song map needed (a retake never moves a cut or a beat)."""
    P = _Planner(moments_doc, {}, cfg, game, None, pl["total"], rec_seconds, luma)
    P.song0 = float(pl["songStart"])
    P.by_key = {(m["kind"], m["frame"]): m for m in P.moments}  # fix C: with own kills, those kills
    return P


def _occupy(P, pieces, skip=()):
    """The used source spans and taken moments of every piece except the indexes in skip."""
    P.used = [(p["src"]["start"], p["src"]["end"]) for i, p in enumerate(pieces) if i not in skip]
    P.taken = set()
    for i, p in enumerate(pieces):
        a = p.get("anchor")
        if i not in skip and a and (a["kind"], a["frame"]) in P.by_key:
            P.taken.add(id(P.by_key[(a["kind"], a["frame"])]))


def _queue_of(P, p):
    if p["part"] == "drop":
        return P.kills or P.on_queue
    return P.on_queue if p["anchor"]["onBeat"] else P.offs


OWN_STRETCHES = ("build-up", "replay")  # fix C: own-kill plan pieces with no anchor that a retake keeps as they are


def _redo(P, p, queue, speed=None):
    """A new piece on exactly p's frames: anchored from queue (same anchor frame, beat or off-beat) or calm."""
    P.pieces = []
    f0, f1 = p["outStart"], p["outStart"] + p["outFrames"]
    if p.get("anchor") and queue is not None:
        a = p["anchor"]
        return P.anchored(p["part"], queue, f0, a["outFrame"], f1, a["onBeat"])
    return P.calm(p["part"], f0, f1, speed if speed is not None else p["speed"])


def _drop_fx(effects, p, fps):
    """Without p's anchor: the effects on its beat (shake, flash, split, ragdoll) and its scope push go."""
    a = p.get("anchor")
    if not a:
        return effects
    end_t = round((p["outStart"] + p["outFrames"]) / fps, 4)
    return [e for e in effects if not ((e["fn"] in _ANCHOR_FX and abs(e["at"] - a["outT"]) < 1e-6) or
                                       (e["fn"] == "scope-zoom-transition" and abs(e["at"] - end_t) < 1e-6))]


def _refx(P, effects, pieces, i, old, new):
    """Codex BD7a: piece i's moment changed (old -> new, same frames): the old anchor's beat effects and scope push go
    and the new on-beat anchor gets the ones the planner gives it (_on_anchor: shake, flash, RGB split on the drop and
    every Nth kill counted with the pieces as they are now, a scope push when it was scoped, the ragdoll ramp)."""
    effects = _drop_fx(effects, old, P.fps)
    new.pop("ramp", None)
    a = new.get("anchor")
    if not (a and a.get("onBeat")):
        return effects
    # the planner's count (kills_on starts at 1: the drop's kill): 1 + the body on-beat kills up to and including this
    # one. another-take re-chooses in order, so pieces[:i] are already the new ones; a swap leaves the other pieces'
    # effects as they are (it changes only what it names)
    kill_no = 1 + sum(1 for p in pieces[:i] + [new] if p["part"] == "body" and p.get("anchor")
                      and p["anchor"].get("onBeat") and p["anchor"]["kind"] == "kill")
    P.effects = []
    P._on_anchor(new, first=new["part"] == "drop", kill_no=kill_no)
    return effects + P.effects


def retake(pl, op, moments_doc, cfg=None, game=None, piece=None, luma=None, rec_seconds=None):
    """BD7 (D418): a new plan from a saved plan that changes only what op names. Cuts, beats, song start, slots and
    every piece op does not name stay as they are; the retake is appended to plan["retakes"] (with its seed, step or
    pieces) so base plan + retakes reproduce the result. Numbers from cfg["retakes"].
      another-take       every piece but the drop re-chosen with a seeded shuffle (same frames, same beats); the
                         drop keeps the strongest kill that fits (the first-drop rule); an own-kill plan's build-up and
                         replay pieces stay as they are (fix C)
      slower-intro       cold-open pieces slowed by slowerIntro.speedStep, never below speed.min (same frames, same
                         source start: a shorter span inside the old one)
      more-third-person  up to moreThirdPerson.convert body pieces of moreThirdPerson.kinds (never a kill, never the
                         drop) become calm shots, near a calm moment (third person, scope) first
      swap               piece N (1-based) gets the next candidate moment in its queue (anchored) or the next calm
                         stretch; every other piece identical
    Flash spacing runs again on the new timeline (cut edges re-probed when luma is given; else the saved cuts)."""
    import copy  # noqa: PLC0415
    import random  # noqa: PLC0415
    cfg = cfg or load_config()
    game = game or load_game(moments_doc.get("game") or "codm")
    rc = cfg["retakes"]
    if op not in RETAKES:
        raise ClipError(f"beatdrop: unknown retake {op} (use {', '.join(RETAKES)})")
    out = copy.deepcopy(pl)
    pieces, effects = out["pieces"], [e for e in out["effects"] if e["fn"] != "cut-soften"]
    hist = out.setdefault("retakes", [])
    if len(hist) >= int(rc["max"]):
        raise ClipError(f"beatdrop: this plan already has {len(hist)} retakes (limit {int(rc['max'])})")
    P = _state(out, moments_doc, cfg, game, luma, rec_seconds)
    rec = {"op": op}
    changed = []
    if op == "swap":
        if not isinstance(piece, int) or isinstance(piece, bool) or not 1 <= piece <= len(pieces):
            raise ClipError(f"beatdrop: swap needs a piece number 1..{len(pieces)}")
        i = piece - 1
        old = pieces[i]
        if old.get("near") in OWN_STRETCHES:  # fix C: it would become calm footage
            raise ClipError(f"beatdrop: piece {piece} is the {old['near']} of the best streak; it has no other candidate")
        _occupy(P, pieces, skip={i})
        if old.get("anchor"):
            cur = P.by_key.get((old["anchor"]["kind"], old["anchor"]["frame"]))
            q = list(_queue_of(P, old))
            k = next((j for j, m in enumerate(q) if m is cur), None)
            q = q[k + 1:] + q[:k] if k is not None else q
            new = _redo(P, old, q)
        else:
            P.used.append((old["src"]["start"], old["src"]["end"]))  # the next calm stretch, not this one
            new = _redo(P, old, None)
        if new is None or new["src"] == old["src"]:
            raise ClipError(f"beatdrop: piece {piece} has no other candidate that fits its frames")
        effects = _refx(P, effects, pieces, i, old, new)
        pieces[i] = new
        rec["piece"] = piece
        changed = [i]
    elif op == "slower-intro":
        step, sp_min = float(rc["slowerIntro"]["speedStep"]), float(cfg["speed"]["min"])
        for i, p in enumerate(pieces):
            if p["part"] != "cold-open":
                continue
            s = round(max(sp_min, p["speed"] - step), 4)
            if s < p["speed"]:
                p["speed"] = s
                p["src"]["end"] = round(p["src"]["start"] + p["outFrames"] / P.fps * s, 4)
                changed.append(i)
        if not changed:
            raise ClipError(f"beatdrop: the cold open is already at the slowest safe speed ({sp_min:g}x)")
        rec["speedStep"] = step
    elif op == "more-third-person":
        mt = rc["moreThirdPerson"]
        cands = [i for i, p in enumerate(pieces) if p["part"] == "body" and p.get("anchor")
                 and p["anchor"]["kind"] in mt["kinds"] and p["anchor"]["kind"] != "kill"]
        cands.sort(key=lambda i: (pieces[i]["anchor"]["onBeat"], pieces[i]["anchor"]["strength"], i))
        for i in cands:
            if len(changed) >= int(mt["convert"]):
                break
            _occupy(P, pieces, skip={i})
            old = pieces[i]
            P.pieces = []
            try:
                new = P.calm("body", old["outStart"], old["outStart"] + old["outFrames"], float(mt["speed"]))
            except ClipError:
                continue
            effects = _drop_fx(effects, old, P.fps)
            pieces[i] = new
            changed.append(i)
        if not changed:
            raise ClipError("beatdrop: no piece can become a calm third-person shot (only kills or the drop are left)")
        changed.sort()
        rec["pieces"] = [i + 1 for i in changed]
    else:  # another-take
        at = rc["anotherTake"]
        seed = 1 + sum(1 for r in hist if r["op"] == "another-take")
        rng = random.Random(f"{at['seedPrefix']}|{seed}")
        win = float(at["window"])

        def shuffled(q):
            keyed = [(r + rng.uniform(0, win), r, m) for r, m in enumerate(q)]
            return [m for _, _, m in sorted(keyed, key=lambda x: (x[0], x[1]))]
        di = next(i for i, p in enumerate(pieces) if p["part"] == "drop")
        _occupy(P, pieces, skip=set(range(len(pieces))) - {di})
        P.rng = rng
        qs = {}
        for i, old in enumerate(pieces):
            if i == di:
                continue
            if old.get("near") in OWN_STRETCHES:  # fix C: the build-up and the replay stay (never calm footage)
                P.used.append((old["src"]["start"], old["src"]["end"]))
                continue
            if old.get("anchor"):
                base = _queue_of(P, old)
                if id(base) not in qs:
                    qs[id(base)] = shuffled(base)
                new = _redo(P, old, qs[id(base)])
                if new is None:
                    raise ClipError(f"beatdrop: another take found no moment for piece {i + 1}")
                P.taken.add(id(P.by_key[(new["anchor"]["kind"], new["anchor"]["frame"])]))
            else:
                new = _redo(P, old, None)
            P.used.append((new["src"]["start"], new["src"]["end"]))
            effects = _refx(P, effects, pieces, i, old, new)
            pieces[i] = new
            changed.append(i)
        rec["seed"] = seed
    P.pieces = pieces
    fl = cfg["flash"]
    cuts = P.cut_jumps() if luma is not None else [{k: c[k] for k in ("at", "from", "to")} for c in out.get("cuts") or []]
    out["effects"] = bfx.space_flashes(effects, int(fl["maxPerSec"]), float(fl["minGapSec"]), cuts=cuts,
                                       soften_frames=int(fl["softenFrames"]), fps=P.fps, budget=planned_budget(fl))
    out["cuts"] = cuts
    out["stats"] = stats(pieces, P.fps)
    hist.append(rec)
    out["log"] = (out.get("log") or []) + [f"retake {op}: piece(s) {', '.join(str(i + 1) for i in changed)} changed"]
    out["log"] = out["log"][-50:]
    return out


retake_plan = retake  # make()'s `retake` argument shadows the function name there


def _mmss(t):
    t = int(round(float(t)))
    return f"{t // 60}:{t % 60:02d}"


def _n(k, word, plural=None):
    return f"{k} {word if k == 1 else (plural or word + 's')}"


def summary(pl):
    """BD7 (D418): the plan in plain words for the studio card -> a list of short strings."""
    ps = pl["pieces"]
    out = []
    drop = next((p for p in ps if p["part"] == "drop"), None)
    if drop and drop.get("anchor"):
        what = drop["anchor"]["kind"]
        if pl["song"].get("firstDrop") is not None:
            out.append(f"{what} on the first drop at {_mmss(pl['song']['dropAt'])}")
        else:
            out.append(f"{what} on the drop at {_mmss(pl['song']['dropAt'])} (the song's first drop came too early)")
    anchors = [p["anchor"] for p in ps if p.get("anchor")]
    kb = sum(1 for a in anchors if a["kind"] == "kill" and a["onBeat"])
    if kb:
        out.append(_n(kb, "kill") + " on beats")
    ob = sum(1 for a in anchors if not a["onBeat"])
    if ob:
        out.append(_n(ob, "move") + " between beats (flicks, slides, jumps)")
    if pl.get("ownKills") is not None:
        out.append(f"{_n(kb, 'own kill')} used of {pl['ownKills']} in the recording, best streak first")
    if any(p.get("near") == "build-up" for p in ps):
        out.append("intro: the build-up to the best streak")
    if any(p.get("near") == "replay" for p in ps):
        out.append("outro: a slow replay of the best kill")
    tp = sum(1 for p in ps if p.get("near") == "third-person")
    if tp:
        out.append(_n(tp, "third-person shot"))
    co = [p for p in ps if p["part"] == "cold-open"]
    if co:
        out.append(f"slow intro: {_n(len(co), 'shot')} at {min(p['speed'] for p in co):g}x")
    sm = sum(1 for p in ps if p.get("ramp"))
    if sm:
        out.append(_n(sm, "slow-motion kill"))
    out.append(f"{_n(len(ps), 'shot')}, {_mmss(pl['total'])} long")
    words = {"another-take": "another take", "slower-intro": "slower intro", "more-third-person": "more third person",
             "swap": "piece swapped"}
    for r in pl.get("retakes") or []:
        extra = f" ({r['piece']})" if r["op"] == "swap" else (f" ({r['seed']})" if r["op"] == "another-take" else "")
        out.append("retake: " + words[r["op"]] + extra)
    return out


LUMA_CACHE = "beatdrop-luma.json"
PROBE_FILE = "beatdrop-probe.rgb"
SCAN_CACHE = "beatdrop-scan-cache"  # D534: the footage flash scans of this run's recording(s), one .npy per span


class OnAir(ClipError):
    """A stream or recording started (or that cannot be told) during a BeatDrop step: the whole job stops."""
_LIN = [(c / 255 / 12.92) if c / 255 <= 0.04045 else ((c / 255 + 0.055) / 1.055) ** 2.4 for c in range(256)]

# D534 (speed plan, user 2026-12-14): the brightness probes and footage scans decode on the GPU (NVDEC through CUDA)
# while off air, as the detector pass does (frame_reader.decode_argv, 2026-11-18 evidence): the frames are downloaded
# and repacked nv12 -> yuv420p (lossless) before the same area scale, so the values are the CPU path's (checked by
# tests/py/test_beatdrop_speed.py). A GPU run that fails (no NVIDIA GPU, a 10-bit file, a driver error) is made again
# on the CPU at once and the rest of the job stays on the CPU. Test runs (UJWALAM_HEADLESS=1), the watchdog's safe
# retry and on air: CPU only (frame_reader.default_gpu_ok).
_GPU_STATE = {"broken": None}  # the first GPU failure's reason, or None


def luma_decoders():
    """("cuda", "cpu") while the GPU may decode (off air, not a test run, no GPU failure yet in this process); else
    ("cpu",)."""
    import frame_reader as fr  # noqa: PLC0415
    try:
        ok = _GPU_STATE["broken"] is None and fr.default_gpu_ok()
    except Exception:  # noqa: BLE001 - an unknown state decodes on the CPU
        ok = False
    return ("cuda", "cpu") if ok else ("cpu",)


def _hw_input(decoder):
    """(input args, filter prefix) of a decoder: CUDA keeps the frames on the GPU until the prefix downloads them
    (nv12 repacked to yuv420p: bit-identical to the CPU decoder's frames)."""
    if decoder == "cuda":
        return ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"], "hwdownload,format=nv12,format=yuv420p,"
    if decoder != "cpu":
        raise ValueError(f"unknown decoder {decoder}")
    return [], ""


def _run_decoders(make_argv, decoders, run):
    """Runs make_argv(decoder) with each decoder in turn until one exits 0 (or is stopped for air) -> (result,
    decoder). A failed GPU run marks the GPU broken for the rest of the process (the next calls go to the CPU)."""
    from clip_common import STOPPED_RC  # noqa: PLC0415
    r = None
    for d in decoders:
        r = run(make_argv(d))
        if r.returncode == 0 or r.returncode == STOPPED_RC or d == "cpu":
            return r, d
        _GPU_STATE["broken"] = f"GPU decode failed (exit {r.returncode}): " + (r.stderr or "")[-160:]
        print(f"beatdrop: {_GPU_STATE['broken']}; the brightness checks decode on the CPU", file=sys.stderr)
    return r, decoders[-1] if decoders else "cpu"


class LumaProbe:
    """Mean relative luminance (WCAG, linear light; the fx test's definition, flash-detect.mjs) of the recording at a
    source time: one small seek and decode (16x9 rgb24, one frame) per cut edge, rounded to 1/lumaFps s and cached in
    <cache_dir>/beatdrop-luma.json keyed by the file's size and mtime. Call save() after planning."""

    W, H = 16, 9

    def __init__(self, ffmpeg, recording, cache_dir, fps=10, stop=None, decoders=None):
        import json  # noqa: PLC0415
        self.ffmpeg, self.recording, self.fps, self.stop = ffmpeg, recording, float(fps), stop
        self.decoders = tuple(decoders) if decoders else None  # None: luma_decoders() at each probe (D534)
        self.saved = 0  # values in the cache file as last read or written (save() writes only when there are more)
        self.dir = cache_dir
        st = os.stat(recording)
        # "grid": the cache holds each probe's 16x9 luminance grid (R1 phase 6b); a cache of plain means is probed again
        self.key = {"size": st.st_size, "mtime": int(st.st_mtime), "fps": fps, "grid": 1}
        self.cache = os.path.join(cache_dir, LUMA_CACHE)
        self.values, self.probes = {}, 0
        try:
            with open(self.cache, encoding="utf-8") as f:
                doc = json.load(f)
            if doc.get("key") == self.key:
                self.values = dict(doc["values"])
                self.saved = len(self.values)
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def __call__(self, t):
        """Mean relative luminance of the whole frame at t."""
        g = self.grid(t)
        return round(sum(g) / len(g), 4)

    def windows(self, t):
        """Mean relative luminance of the whole frame and of each one-third window (flash-detect.mjs regionWindows,
        on the 16x9 grid) at t: the checker counts a transition in any of them."""
        return grid_windows(self.grid(t), self.W, self.H)

    def grid(self, t):
        from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
        q = str(int(round(max(0.0, t) * self.fps)))
        if q in self.values:
            return self.values[q]
        n = self.W * self.H * 3
        out = os.path.join(self.dir, PROBE_FILE)

        def argv(decoder):
            hw, pre = _hw_input(decoder)
            return [self.ffmpeg, "-v", "error", "-nostdin", "-y"] + hw + [
                "-ss", f"{int(q) / self.fps:.3f}", "-i", self.recording, "-an", "-sn", "-frames:v", "1",
                "-vf", f"{pre}scale={self.W}:{self.H}:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", out]
        # through run_tool with the job's stop= (D415 review): a stream starting during a probe ends the job
        r, _ = _run_decoders(argv, self.decoders or luma_decoders(),
                             lambda a: run_tool(a, timeout=120, stop=self.stop, poll_sec=0.5))
        try:
            with open(out, "rb") as f:
                fr = f.read()[:n]
        except OSError:
            fr = b""
        finally:
            try:
                os.remove(out)
            except OSError:
                pass
        if r.returncode == STOPPED_RC:
            raise OnAir("a stream or recording started during the brightness probe")
        _not_started(r)
        if r.returncode != 0 or len(fr) < n:
            raise ClipError("beatdrop: the brightness probe of the recording failed: " + (r.stderr or "")[-200:])
        self.probes += 1
        step_detail(f"brightness check {self.probes}")  # D532: each probe is short, so no heartbeat ever fires
        v = [round(0.2126 * _LIN[fr[j]] + 0.7152 * _LIN[fr[j + 1]] + 0.0722 * _LIN[fr[j + 2]], 4)
             for j in range(0, n, 3)]
        self.values[q] = v
        return v

    def save(self):
        """Writes the cache when it has new values (D534: called after the plan and again after the footage guard,
        whose swaps probe too)."""
        import json  # noqa: PLC0415
        if len(self.values) <= self.saved and os.path.isfile(self.cache):
            return
        os.makedirs(os.path.dirname(self.cache), exist_ok=True)
        with open(self.cache, "w", encoding="utf-8") as f:
            json.dump({"key": self.key, "values": self.values}, f)
        self.saved = len(self.values)


def grid_windows(grid, w, h):
    """[whole-frame mean] + the mean of each one-third window at a one-sixth stride over a w x h luminance grid (row
    major): flash-detect.mjs regionWindows on a small frame."""
    out = [sum(grid) / len(grid)]
    ww, wh = max(1, round(w / 3)), max(1, round(h / 3))
    sx, sy = max(1, round(w / 6)), max(1, round(h / 6))
    for y in range(0, h - wh + 1, sy):
        for x in range(0, w - ww + 1, sx):
            out.append(sum(grid[(y + j) * w + x + i] for j in range(wh) for i in range(ww)) / (ww * wh))
    return out


def _not_started(r):
    from clip_common import NO_JOB_RC  # noqa: PLC0415
    if r.returncode == NO_JOB_RC:
        raise NotStarted(r.stderr or "the child could not be started safely")


def measure_flash(path, sample, fps=60, node=None, stop=None):
    """The rendered file's flash rate with the fx test analyser (tools/fx-test.mjs analyseVideo, flash-detect.mjs).
    -> the analyser's result ({"pass", "peakFlashesPerSecond", "limit", ...}). Raises ClipError when it cannot run:
    an unmeasured montage is never published."""
    import json  # noqa: PLC0415
    import shutil  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    node = node or shutil.which("node")
    if not node:
        raise ClipError("the flash check needs node (tools/fx-test.mjs): not found")
    url = "file:///" + os.path.join(_HERE, "..", "..", "tools", "fx-test.mjs").replace("\\", "/")
    js = (f"import({json.dumps(url)}).then(async m => {{ const r = await m.analyseVideo({json.dumps(path)}, "
          f"{{ sample: {{ width: {int(sample['width'])}, height: {int(sample['height'])} }}, fps: {int(fps)} }}); "
          "console.log(JSON.stringify(r)); }).catch(e => { console.error(String(e)); process.exit(2); });")
    r = run_tool([node, "--input-type=module", "-e", js], timeout=1800, stop=stop)
    if r.returncode == STOPPED_RC:
        raise OnAir("a stream or recording started during the flash check")
    _not_started(r)
    if r.returncode != 0:
        raise ClipError("the flash check failed: " + (r.stderr or "")[-200:])
    return json.loads(r.stdout.strip().splitlines()[-1])


def render_pieces(pl):
    """The plan's pieces in the form clip_montage.render_argv takes (source span with a 2-frame margin; the exact
    length is outFrames)."""
    out = []
    for p in pl["pieces"]:
        r = {"start": p["src"]["start"], "end": round(p["src"]["end"] + 2.0 / pl["fps"] * p["speed"], 4),
             "speed": p["speed"], "outFrames": p["outFrames"], "game": p["game"]}
        if p.get("ramp"):
            r["ramp"] = p["ramp"]
        out.append(r)
    return out


def render_argv(pl, ffmpeg, src, frame, encoder_args, audio_args, music_wav, out_name, lut=None, audio_tracks=1,
                threads=4, fx=True, titles=None, layout=None, realism=None, smooth=None, sprites=None):
    """The one ffmpeg run of a plan: clip_montage.render_argv with beat-locked pieces, the bed (no sidechain: the game
    is ducked per piece), the BD4 effects graph and the style's LUT (bloom-grade, lut3d once). One audio encode.
    titles: beatdrop_titles.prepare() dict (BD5), burned by libass after the effects (render_argv title=).
    layout (BD7): the V cut's per-piece framing (clip_montage.render_argv layout=); frame is then the V frame.
    realism (D459): a clip_realism.filter_graph fragment for this frame, once on the joined picture before the effects;
    it replaces the style's LUT (lut is then left out).
    smooth (D476): clip_slowmo.smooth_prepare spans (the slowed pieces made smooth); None = repeated frames as before.
    sprites (D479): beatdrop_killfx.prepare() sprites for this frame (kill particles and smoke); only with fx."""
    import clip_montage as mont  # noqa: PLC0415
    graph = bfx.graph(pl["effects"], frame, pl["fps"]) if fx else None
    bloom = next((e for e in pl["effects"] if e["fn"] == "bloom-grade"), None)
    use_lut = lut if (bloom is None or bloom["params"].get("lut") == "style") and not realism else None
    music = {"file": music_wav, "duck": None} if music_wav else None
    return mont.render_argv(ffmpeg, src, render_pieces(pl), frame, encoder_args, audio_args, 8, out_name,
                            threads=threads, audio_tracks=audio_tracks, max_sec=pl["total"], music=music, fx=graph,
                            lut=use_lut, title=titles, layout=layout, realism=realism, smooth=smooth,
                            sprites=sprites if fx else None)


def _render_smooth_run(pl, ffmpeg, src, frame, encoder_args, audio_args, wav, part_name, wd, spans, res, rec_key,
                       argv_key, on, poll_sec, note="making the BeatDrop montage", **kw):
    """D476: one BeatDrop cut rendered with its smooth slow-motion spans; a render that fails with them (not stopped
    for air) is made once more with repeated frames, as before, and res[rec_key] says why. -> CompletedProcess.
    note (D532): the step's words beside the seconds made ("Making the V video")."""
    import clip_slowmo as slowmo  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool, warn_line  # noqa: PLC0415
    for sm in ([spans, None] if spans else [None]):
        argv = graph_from_file(render_argv(pl, ffmpeg, src, frame, encoder_args, audio_args, wav, part_name,
                                           smooth=sm, **kw), wd)
        res[argv_key] = argv
        # D502: seconds of the cut made, as a progress line every 2 s (the task showed nothing for a whole render)
        r = run_tool(argv, cwd=wd, watch=part_name, stall_sec=300, stop=on, poll_sec=poll_sec,
                     progress={"stage": "montage", "total": float(pl["total"]), "note": note})
        if r.returncode in (0, STOPPED_RC) or not sm:
            return r
        print("beatdrop: the render with smooth slow motion failed; made again with frames repeated", file=sys.stderr)
        warn_line("smooth-slowmo", "smooth slow motion did not render, so the slowed parts repeat frames")  # D502
        res[rec_key] = slowmo.smooth_failed(res.get(rec_key), r.stderr or "")
        _drop(os.path.join(wd, part_name))
    return r


BARS_FILE = "beatdrop-bars.gray"


def bars_box(frames, w, h, iw, ih, dark=16, min_frac=0.02, sym_px=2):
    """Fix D (2026-12-10): the picture box without its black bars -> [x, y, w, h] in source px (iw x ih), or None when
    there are none. frames: grey w x h frames (bytes) of the same file; a column or row is a bar only when it is dark
    (mean <= dark) on every frame, a side counts from min_frac of the size, and opposite bars must match within sym_px
    (a centred picture: the clean gameplay scene places the game in the middle; a dark wall on one side is no bar)."""
    if not frames:
        return None
    cols = [max(sum(f[y * w + x] for y in range(h)) / h for f in frames) for x in range(w)]
    rows = [max(sum(f[y * w:(y + 1) * w]) / w for f in frames) for y in range(h)]

    def edge(v):
        return next((i for i, x in enumerate(v) if x > dark), len(v))

    def pair(v, n):
        a, b = edge(v), edge(v[::-1])
        if a + b >= 0.8 * n or abs(a - b) > sym_px or min(a, b) < min_frac * n:
            return 0, 0
        return a, b
    left, right = pair(cols, w)
    top, bottom = pair(rows, h)
    if not (left or top):
        return None
    ev = lambda v: int(v) // 2 * 2  # noqa: E731
    x, y = ev(left * iw / w), ev(top * ih / h)
    return [x, y, ev(iw - x - right * iw / w), ev(ih - y - bottom * ih / h)]


def picture_box(ffmpeg, src, times, size, wd, cfg, stop=None):
    """Fix D: bars_box of src (iw x ih = size) from a small grey frame at each of times (source s, the plan's pieces),
    through run_tool with the job's stop. -> [x, y, w, h] or None (no bars, or a probe that failed: nothing changes)."""
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    cf = cfg.get("cleanFill") or {}
    w, h = 480, 270
    out, frames = os.path.join(wd, BARS_FILE), []
    for t in times:
        try:
            r = run_tool([ffmpeg, "-v", "error", "-nostdin", "-y", "-ss", f"{max(0.0, t):.3f}", "-i", src, "-an", "-sn",
                          "-frames:v", "1", "-vf", f"scale={w}:{h}:flags=area,format=gray", "-f", "rawvideo", out],
                         timeout=120, stop=stop, poll_sec=0.5)
            with open(out, "rb") as f:
                fr = f.read()
        except OSError:
            r, fr = None, b""
        finally:
            _drop(out)
        if r is not None and r.returncode == STOPPED_RC:
            raise OnAir("a stream or recording started during the black bar check")
        if r is not None:
            _not_started(r)
        if r is not None and r.returncode == 0 and len(fr) >= w * h:
            frames.append(fr[:w * h])
    return bars_box(frames, w, h, int(size[0]), int(size[1]), dark=float(cf.get("dark", 16)),
                    min_frac=float(cf.get("minBarFrac", 0.02)))


def clean_fill(pl, ffmpeg, src, size, wd, cfg, frame, stop=None):
    """Fix D (user 2026-12-10: crop and scale to fill, no blur fill): the H cut's framing for the clean gameplay
    recording when its picture has black bars (the game placed unscaled in the middle, narrower than 16:9): a
    clip_montage layout {"layout": {"kind": "fill-crop", "box", "centerY"}, "iw", "ih"} and its record for render.json
    ({"box", "crop": [cw, ch, x, y], "frame"}); (None, None) when there are no bars, cleanFill is off or the size is
    unknown (then the cut is scaled and padded as before)."""
    import clip_render as crnd  # noqa: PLC0415
    cf = cfg.get("cleanFill") or {}
    if not cf.get("on") or not size or not all(size):
        return None, None
    ps = [p for p in pl["pieces"] if p["src"]["end"] > p["src"]["start"]]
    k = max(1, int(cf.get("samples", 5)))
    pick = [ps[round(i * (len(ps) - 1) / max(1, k - 1))] for i in range(min(k, len(ps)))] if ps else []
    box = picture_box(ffmpeg, src, [(p["src"]["start"] + p["src"]["end"]) / 2 for p in pick], size, wd, cfg, stop)
    if not box:
        return None, None
    cy = float(cf.get("centerY", 0.5))
    crop = list(crnd.fill_crop(box, int(frame["width"]), int(frame["height"]), cy))
    return ({"layout": {"kind": "fill-crop", "box": box, "centerY": cy}, "iw": int(size[0]), "ih": int(size[1])},
            {"box": box, "crop": crop, "centerY": cy})


def graph_from_file(argv, wd):
    """A montage of many beat-locked pieces has a filter graph longer than a Windows command line (32 767 chars): the
    graph goes to wd/GRAPH and ffmpeg reads it with `-/filter_complex <file>` (ffmpeg 7+). Same graph, same run."""
    i = argv.index("-filter_complex")
    with open(os.path.join(wd, GRAPH), "w", encoding="utf-8", newline="\n") as f:
        f.write(argv[i + 1])
    return argv[:i] + ["-/filter_complex", GRAPH] + argv[i + 2:]


def music_bed(wd, pl, track_path, root, cfg=None):
    """The song from the plan's songStart, as long as the montage, as wd/music.wav (music_library.prepare; level from
    the data file, a short fade at the end). -> the bare WAV name."""
    import music_library as mlib  # noqa: PLC0415
    cfg = cfg or load_config()
    total = float(pl["total"])
    rec = {"segments": [{"at": 0.0, "from": float(pl["songStart"]), "len": total, "fadeIn": 0.0,
                         "fadeOut": min(1.5, total / 4)}],
           "total": total, "levelDb": float(cfg["audio"]["musicLevelDb"])}
    return mlib.prepare(wd, rec, {"file": track_path, "root": root}, mlib.load_config(), None)["file"]


def pick_music(data_dir, settings, seed_parts, live=on_air):
    """The montage's song: the NCS library pick (montage_music.pick, seeded, no repeat of the last N) when Montage
    music is on with a folder -> ({"path", "root"}, record); else (None, None) (then pick_clip_music)."""
    import montage_music as mm  # noqa: PLC0415
    t = mm.pick(data_dir, (settings or {}).get("folder") or "", settings, seed_parts, live=live) if settings else None
    if not t:
        return None, None
    return {"path": t["path"], "root": (settings or {})["folder"]}, mm.music_record(t)


def _clip_music_tracks(data_dir, live, kinds=("folder", "pack")):
    """D476: the usable tracks of Settings > Clips music, as normal reels read them (clipper._look_library): My music
    folder when it is ticked and set, the free music pack when it is ticked. -> (tracks, music library config) or
    ([], None). Never raises: a broken library gives no track from it."""
    import clip_look as look  # noqa: PLC0415
    import music_library as mlib  # noqa: PLC0415
    try:
        mv = look.effective(data_dir)["music"]
        mcfg = mlib.load_config()
    except (OSError, ClipError, KeyError, TypeError, ValueError) as e:
        print(f"beatdrop: clip music settings not read ({type(e).__name__})", file=sys.stderr)
        return [], None
    srcs = mv.get("sources") or []
    tracks = []
    if "folder" in kinds and "folder" in srcs and mv.get("folder"):
        try:
            tracks += mlib.usable(mlib.refresh(data_dir, mv["folder"], mcfg, live=live))
        except Exception as e:  # noqa: BLE001 - a broken library never stops the job
            print(f"beatdrop: music folder not read ({type(e).__name__}: {str(e)[-120:]})", file=sys.stderr)
    if "pack" in kinds and "pack" in srcs:
        try:
            tracks += mlib.usable_pack(mlib.refresh_pack(data_dir, mcfg, live=live), data_dir, mcfg)
        except Exception as e:  # noqa: BLE001 - a broken pack never stops the job
            print(f"beatdrop: music pack not read ({type(e).__name__}: {str(e)[-120:]})", file=sys.stderr)
    return tracks, mcfg


def clip_music_record(track):
    """The render record of a Settings > Clips music track: the same shapes as clipper's reels write (a folder track:
    source folder, render only, never posted; a pack track: source pack with its credit, clipper.pack_record), plus
    the track id so a retake finds the same song."""
    if track.get("pack"):
        c = track["pack"]
        return {"source": "pack", "track": track["id"], "trackId": c["file"],
                "credit": {"artist": c["artist"], "title": c["title"], "licence": c["licence"], "link": c["fma"]}}
    return {"source": "folder", "track": track["id"]}


def pick_clip_music(data_dir, seed_parts, need_sec, live=on_air):
    """D476: BeatDrop's song from Settings > Clips music (My music folder, the free music pack), picked as normal
    reels pick (music_library.match: seeded, energy and mood of a kill montage, a song as long as the montage
    preferred). BeatDrop is cut to a song, so when no track reaches the match threshold the best-scored usable track
    is taken. A pack track must match the pack's checksum before its credit is used. -> ({"path", "root"}, record)
    or (None, None)."""
    import music_library as mlib  # noqa: PLC0415
    tracks, mcfg = _clip_music_tracks(data_dir, live)
    if not tracks:
        return None, None
    target = {"energy": 1.0, "moods": list(mcfg["targets"].get("streak") or mcfg["targets"]["montage"])}
    track, _ = mlib.match(tracks, target, float(need_sec), (*seed_parts, "beatdrop"), (), mcfg, n_avoid=0,
                          prefer_long=True)
    if track is None:
        track = max(tracks, key=lambda t: (mlib.score(t, target, float(need_sec), mcfg), t["id"]))
    if track.get("pack") and not mlib.verify_pick(track):
        print(f"beatdrop: pack track {track.get('id')} does not match the pack's checksum: not used", file=sys.stderr)
        tracks = [t for t in tracks if not t.get("pack")]
        if not tracks:
            return None, None
        track = max(tracks, key=lambda t: (mlib.score(t, target, float(need_sec), mcfg), t["id"]))
    return {"path": track["file"], "root": track["root"]}, clip_music_record(track)


def settings_of(data_dir):
    """Settings > Clips > Montage music (clips.montageMusic in <data>/settings.json), or None."""
    try:
        s = load_json(os.path.join(data_dir, "settings.json"))
    except (ClipError, OSError, ValueError):
        return None
    v = ((s or {}).get("clips") or {}).get("montageMusic")
    return v if isinstance(v, dict) else None


STOPPED_ON_AIR = "stopped: on air"
NO_MUSIC = "skipped: no music"  # D476: no usable song; nothing written or swept, the previous record and video stay
NO_MUSIC_REASON = ("no usable song: BeatDrop is cut to a song from Montage music, the Settings > Clips music folder or "
                   "the free music pack, and none gave one (the made-here music is never used)")
NOT_STARTED = "not started"  # a child could not be started safely (no process job): nothing written, runs again later


def make(recording, moments_doc, wd, data_dir, ffmpeg, encoder_args, audio_args, frame=None, style=None,
         seed_parts=(), live=on_air, audio_tracks=1, max_sec=None, lock_dir=None, cfg=None, measure=None, poll_sec=2.0,
         render_json=None, write_render=None, profile=None, vertical=None, retake=None, render_src=None, src_offset=0.0, render_size=None):
    """One BeatDrop montage, off air only, one heavy job at a time: the song (NCS library pick, else, D476, the
    Settings > Clips music folder or pack; none: status "skipped: no music", nothing written or swept),
    its song map, the plan (wd/beatdrop-plan.json; cut edges probed for brightness), the bed, the style's LUT and the
    one ffmpeg run (wd/beatdrop-<id>.mp4.part), then the flash check of the rendered file; only a file that passes
    becomes wd/beatdrop-<id>.mp4.

    On air (live() not False: a stream or recording, or unknown) before or during the render: the ffmpeg run is killed
    (run_tool stop=), the part file removed, status "stopped: on air" (the job runs again later). Flash rate above the
    limit, or not measurable: status "failed" with the reason; the file is not kept.
    measure(path, stop) -> the fx test analyser's result (default measure_flash). Every child (song map, each
    brightness probe, the render, the flash check) runs under the same stop and live() is asked between steps: any
    stop ends the whole job "stopped: on air", nothing published.
    The video gets a new name per render (beatdrop-<12 hex>.mp4). Inside the heavy-job lock: once the render child
    has started, orphans from a crash are swept (sweep_videos: only what render.json provably supersedes; this run's
    own files kept); when the job ends done or failed, write_render(res) writes render.json (atomically, pointing at
    the new video with its music record) and only then the older videos are swept. On air, only this run's own part
    file and probe file are removed.
    BD5 (D416, cfg titles.on): the plan's title/hero/credits slots are filled (beatdrop_titles; brand and player name
    from `profile`, default data/profile.local.json), the title is tracked onto the shot (same stop) and drawn in the
    same render.
    A child that cannot be started safely (run_tool NO_JOB_RC): status "not started", handled like on air (no
    render.json write, no sweep, the previous record and video kept; the job runs again later).
    BD7 (D418): vertical (vertical_source()) also cuts the V (9:16) file from the same plan in a second ffmpeg run
    (same pieces, timing, bed, LUT, effects; screen-space titles laid out for the V frame; the V canvas recording
    only, D476), its own new name, its own flash check: above the limit only the V file is dropped (res["v"]["reason"]).
    Both stay .part until both are measured. retake {"op", "piece"?, "plan" (the saved plan), "music" (its record)}:
    the same song again (no new pick, no song map) and retake() on the saved plan instead of a new plan.
    D413 review H3: render_src (the clean gameplay recording) is what the H cut shows; `recording` (the H recording) still
    plans (brightness probe, footage scan) and the plan stays in its time. src_offset: seconds added to each piece's
    source times to find the same moment in render_src (clipper.pick_h_source, from the host's sync file).
    render_size (fix D, 2026-12-10): (width, height) of render_src; with it, black bars in its picture (the game placed
    unscaled, narrower than the frame) are cropped and the rest scaled to fill the H frame (clean_fill; res["hFill"]).
    -> {"status" ("done" | "failed" | "stopped: on air" | "not started" | "skipped: no music" | "skipped: too few kills"), "reason", "plan", "music" (the record for render.json),
        "returncode", "stderr", "file", "argv", "flash", "summary", "v" ({"file", "flash", "reason", "layout"} or None)}."""
    from clip_common import HeavyJobLock  # noqa: PLC0415
    cfg = with_kill_fx(with_slow_motion(cfg or load_config(), data_dir), data_dir)
    from beatdrop_title3d import SHARED_KEY  # noqa: PLC0415
    if data_dir and SHARED_KEY not in cfg:  # D534: the 3D title and kill fx renders shared by every run
        cfg = dict(cfg, **{SHARED_KEY: os.path.join(os.path.abspath(data_dir), "clips", "cache")})
    res = {"status": STOPPED_ON_AIR, "reason": "a stream or recording is on (or that cannot be told)", "plan": None,
           "music": None, "returncode": None, "stderr": "", "file": None, "argv": None, "flash": None,
           "summary": None, "v": None}

    def on():  # unknown counts as on air
        return live is None or live() is not False

    if on():
        return res
    # fix C: a retake of a plan made from verified own kills (its "ownKills" count, only written once the kill check
    # passed) never waits on the kill count; a plan saved before fix C (no "ownKills", maybe built on medals) gets the
    # same check as a new BeatDrop (review 2026-12-11: else an old medal-built reel could be re-published)
    own_plan = isinstance(retake, dict) and (retake.get("plan") or {}).get("ownKills") is not None
    few = None if own_plan else few_kills(moments_doc, cfg)
    if few:  # fix C (2026-12-10): no BeatDrop from fewer than ownKills.minKills verified own kills; nothing written
        res.update(status=FEW_KILLS, reason=few)
        return res
    frame = frame or cfg["frame"]
    os.makedirs(wd, exist_ok=True)
    try:
        with HeavyJobLock(lock_dir, job="beatdrop"):
            try:
                # the orphan sweep runs once the first guarded child (the render) has started: never on a job that
                # could not start a child; this run's own part file is kept
                _make_locked(res, on, recording, moments_doc, wd, data_dir, ffmpeg, encoder_args, audio_args, frame,
                             style, seed_parts, live, audio_tracks, max_sec, cfg, measure, poll_sec,
                             started=lambda own: sweep_videos(wd, render_json, keep=own), profile=profile,
                             vertical=vertical, retake=retake, render_src=render_src, src_offset=src_offset,
                             render_size=render_size)
                if res["status"] == "failed" and str(res.get("reason") or "").startswith(REPLAN_REASON):
                    # R1 phase 6b (D455): the plan budgets flashes as the checker counts them, so this is a safety
                    # net; when it still fires (flashes in the footage), plan again with one flash per second fewer
                    # and render once more instead of dropping the montage
                    first = dict(res.get("flash") or {}, reason=res["reason"])
                    tight = replan_config(cfg, [first.get("worstWindowStartSec"),
                                                (res.get("v") or {}).get("flash", {}).get("worstWindowStartSec")
                                                if not ((res.get("v") or {}).get("flash") or {}).get("pass", True)
                                                else None])
                    _make_locked(res, on, recording, moments_doc, wd, data_dir, ffmpeg, encoder_args, audio_args,
                                 frame, style, seed_parts, live, audio_tracks, max_sec, tight, measure, poll_sec,
                                 started=lambda own: sweep_videos(wd, render_json, keep=own), profile=profile,
                                 vertical=vertical, retake=retake, render_src=render_src, src_offset=src_offset,
                             render_size=render_size)
                    res["flashReplan"] = {"first": first,
                                          "budget": tight["flash"]["plannedTransitionsPerSec"]}
            except Exception as e:  # noqa: BLE001 - only the on-air stops are handled, the rest re-raised
                from style_analyse import GuardStop  # noqa: PLC0415 - the song map's own live guard
                if not isinstance(e, (OnAir, GuardStop, NotStarted)):
                    raise
                for f in (res.get("part"), res.get("vpart"), os.path.join(wd, PROBE_FILE)):
                    if f:
                        _drop(f)
                if isinstance(e, NotStarted):
                    res.update(status=NOT_STARTED, reason=str(e), file=None, v=None)
                else:
                    res.update(status=STOPPED_ON_AIR, reason="a stream or recording started (or that cannot be told)",
                               file=None, v=None)
            finally:  # BD5: the titles' ASS (it holds the profile names), fonts and tracking file go on every path
                import beatdrop_titles as bt  # noqa: PLC0415
                import clip_slowmo as slowmo  # noqa: PLC0415
                bt.cleanup(wd)
                slowmo.span_cache_clear(wd)  # D534: the smooth spans kept for the flash replan go with the job
            res.pop("part", None)
            res.pop("vpart", None)
            if res["status"] not in (STOPPED_ON_AIR, NOT_STARTED, NO_MUSIC) and write_render is not None:
                write_render(res)
                sweep_videos(wd, render_json)
            return res
    finally:
        res.pop("part", None)
        res.pop("vpart", None)


def _zigzag_ends(series, threshold, darker):
    """flash-detect.mjs zigzag + generalTransitions in Python: frame indices where qualifying transitions end."""
    out = []
    n = len(series)
    if n < 2:
        return out
    d, pivot, ext, hi, lo = 0, 0, 0, 0, 0
    for i in range(1, n):
        v = series[i]
        if d == 0:
            if v > series[hi]:
                hi = i
            if v < series[lo]:
                lo = i
            if series[hi] - series[lo] >= threshold:
                pivot, ext, d = (lo, hi, 1) if hi > lo else (hi, lo, -1)
            continue
        if d == 1:
            if v > series[ext]:
                ext = i
            elif series[ext] - v >= threshold:
                if min(series[pivot], series[ext]) < darker:
                    out.append(ext)
                pivot, ext, d = ext, i, -1
        else:
            if v < series[ext]:
                ext = i
            elif v - series[ext] >= threshold:
                if min(series[pivot], series[ext]) < darker:
                    out.append(ext)
                pivot, ext, d = ext, i, 1
    if d != 0 and abs(series[ext] - series[pivot]) >= threshold and min(series[pivot], series[ext]) < darker:
        out.append(ext)
    return out


def footage_luma_argv(ffmpeg, recording, start, dur, sample, out_file, graph=None, decoder="cpu"):
    """The footage scan's ffmpeg argv (footage_luma). decoder "cuda" (D534): NVDEC, the frames downloaded and repacked
    to yuv420p before the graph, so the scan reads the CPU decoder's pixels."""
    w, h = int(sample["width"]), int(sample["height"])
    hw, pre = _hw_input(decoder)
    if graph and pre:
        graph = graph.replace("[0:v]", "[0:v]" + pre, 1)
    return ([ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", "2"] + hw
            + ["-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", recording, "-an", "-sn"]
            + (["-filter_complex", f"{graph};[vout]fps=60,scale={w}:{h}:flags=area[fs]", "-map", "[fs]"] if graph
               else ["-vf", f"{pre}fps=60,scale={w}:{h}:flags=area"])
            + ["-f", "rawvideo", "-pix_fmt", "rgb24", out_file])


def footage_luma(ffmpeg, recording, wd, start, dur, sample, stop=None, graph=None, decoders=None, name="footage-scan"):
    """The footage's relative luminance in [start, start + dur) of the recording at 60 fps, per checker window (the
    whole frame and the 25 one-third windows of flash-detect.mjs regionWindows, at the checker's `sample` size): a list
    of 26 lists of values, one per frame. One small ffmpeg decode (below normal, no window, the job's stop).
    graph: a clip_render.layout_graph ([0:v] to [vout]) applied first, so the V file's framing is scanned as rendered
    (the checker scales every file to `sample`, whatever its shape). decoders (D534): None = luma_decoders() (the GPU
    off air, then the CPU); name: the raw file's name in wd (the H and V scans run side by side)."""
    import numpy as np  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    w, h = int(sample["width"]), int(sample["height"])
    out_file = os.path.join(wd, name + ".rgb")
    r, _ = _run_decoders(lambda d: footage_luma_argv(ffmpeg, recording, start, dur, sample, out_file, graph, d),
                         tuple(decoders) if decoders else luma_decoders(),
                         lambda a: run_tool(a, timeout=300, stop=stop, poll_sec=0.5))
    try:
        if r.returncode == STOPPED_RC:
            raise OnAir("a stream or recording started during the footage flash scan")
        _not_started(r)
        if r.returncode != 0:
            raise ClipError("beatdrop: the footage flash scan failed: " + (r.stderr or "")[-200:])
        raw = np.fromfile(out_file, dtype=np.uint8)
    finally:
        try:
            os.remove(out_file)
        except OSError:
            pass
    n = raw.size // (w * h * 3)
    if n < 1:
        return [[] for _ in range(26)]
    lin = np.asarray(_LIN, dtype=np.float32)[raw[: n * w * h * 3].reshape(n, h, w, 3)]
    lum = lin[..., 0] * 0.2126 + lin[..., 1] * 0.7152 + lin[..., 2] * 0.0722
    wins = [(0, 0, w, h)]
    ww, wh, sx, sy = max(1, round(w / 3)), max(1, round(h / 3)), max(1, round(w / 6)), max(1, round(h / 6))
    for y in range(0, h - wh + 1, sy):
        for x in range(0, w - ww + 1, sx):
            wins.append((x, y, ww, wh))
    return [lum[:, y:y + b, x:x + a].mean(axis=(1, 2)).tolist() for x, y, a, b in wins]


def footage_scan(pl, scan, fl, label=""):
    """The montage's own transitions before any effect, counted as the checker counts them: every piece's footage laid
    on the output timeline in order (speed applied: a slowed piece repeats frames), one luminance series per checker
    window, then the checker's zigzag. The cuts are in it as the footage meets them. -> one list of output frames per
    window (26 per scanned file: H, then V when it is scanned too). scan(start, dur) -> footage_luma result. A speed ramp
    is not applied (the render check stays). label (D532): what this scan is for, before "piece k of n" in the task."""
    fps = int(pl["fps"])
    series = []
    for k, p in enumerate(pl["pieces"], 1):
        a, b = float(p["src"]["start"]), float(p["src"]["end"])
        sp = float(p.get("speed") or 1.0)
        got = scan(a, max(1.0 / fps, b - a))
        step_detail(f"{label}piece {k} of {len(pl['pieces'])}")
        while len(series) < len(got):
            series.append([])
        for k, vals in enumerate(got):
            for j in range(int(p["outFrames"])):
                series[k].append(vals[min(len(vals) - 1, int(j * sp))] if vals else (series[k][-1] if series[k]
                                                                                     else 0.0))
    series = smooth_series(series, [e for e in pl.get("effects") or [] if e["fn"] == "footage-smooth"], fps)
    # the render's grade (bloom, LUT, contrast) widens the footage's swings, so they are counted from a smaller change
    delta = float(fl["cutDelta"]) * float(fl.get("footageDeltaScale", 1.0))
    return [_zigzag_ends(s, delta, float(fl["darkerBelow"])) for s in series]


def smooth_series(series, smooths, fps):
    """The footage-smooth effect as the scan sees it: inside each span, a frame is the mean of itself and the frames
    before it (ffmpeg tmix=frames=N, equal weights). tmix mixes the coded pixel values, the scan their luminance, so
    the plan is close to the render, not exact; the render's own flash check stays the judge."""
    if not smooths:
        return series
    import numpy as np  # noqa: PLC0415
    out = []
    for s in series:
        a = np.asarray(s, dtype=np.float64)
        b = a.copy()
        for e in smooths:
            n = int(e["params"]["frames"])
            w = np.asarray(bfx.mix_weights(n), dtype=np.float64)  # D464 update: centre-heavy, as the render's tmix
            f0, f1 = max(0, int(round(e["at"] * fps))), min(len(a), int(round(e["end"] * fps)))
            for f in range(f0, f1):
                seg = a[max(0, f - n + 1):f + 1]
                ws = w[n - len(seg):]
                b[f] = float((seg * ws).sum() / ws.sum())
        out.append(b.tolist())
    return out


def _kill_frames(pl):
    """Output frames of the kill anchors (D464 update: never ghosted by smoothing)."""
    return [int(p["anchor"]["outFrame"]) for p in pl.get("pieces") or []
            if (p.get("anchor") or {}).get("kind") == "kill" and p["anchor"].get("outFrame") is not None]


def _split_at(spans, frames, fps):
    """Spans (s) with the frames +-1 cut out (D464 update: a kill frame is never ghosted)."""
    out = []
    for a, b in spans:
        lo = float(a)
        for k in sorted(int(f) for f in frames if a <= f / fps <= b):
            if (k - 1) / fps > lo:
                out.append((round(lo, 4), round((k - 1) / fps, 4)))
            lo = (k + 2) / fps
        if float(b) > lo:
            out.append((round(lo, 4), round(float(b), 4)))
    return out


def flash_spans(per, fps, budget, pad, keep_sharp=()):
    """D464 update: output-time spans (s) around only the transitions that sit in a 1 s window over budget (any checker
    window list), each from pad frames before to 2 frames after it, merged when closer than pad frames. Frames in
    keep_sharp (the kill frames, +-1) are cut out, so a kill is never ghosted."""
    hot = set()
    for ends in per:
        e = sorted(ends)
        for i, a in enumerate(e):
            j = i
            while j < len(e) and e[j] < a + fps:
                j += 1
            if j - i > budget:
                hot.update(e[i:j])
    frames = set()
    for f in hot:
        frames.update(range(max(0, f - pad), f + 3))
    for k in keep_sharp:
        frames.difference_update(range(int(k) - 1, int(k) + 2))
    spans, cur = [], None
    for f in sorted(frames):
        if cur and f <= cur[1] + pad:
            cur[1] = f
        else:
            cur = [f, f]
            spans.append(cur)
    out = []
    for a, b in spans:  # a merge across a kill frame is split again around it
        cuts = sorted(int(k) for k in keep_sharp if a <= k <= b)
        lo = a
        for k in cuts:
            if k - 2 >= lo:
                out.append((lo, k - 2))
            lo = k + 2
        if b >= lo:
            out.append((lo, b))
    return [(round(a / fps, 4), round((b + 1) / fps, 4)) for a, b in out]


def busy_spans(per, fps, budget):
    """Output-time spans (s) of every 1 s window, in any checker window list, holding more than budget transitions."""
    spans = []
    for ends in per:
        e = sorted(ends)
        for i, a in enumerate(e):
            j = i
            while j < len(e) and e[j] < a + fps:
                j += 1
            if j - i > budget:
                spans.append((a / fps, (e[j - 1] + 1) / fps))
    spans.sort()
    merged = []
    for a, b in spans:
        if merged and a <= merged[-1][1] + 0.1:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(round(max(0.0, a - 0.1), 4), round(b + 0.1, 4)) for a, b in merged]


class ScanCache:
    """D534: the footage scans (footage_luma results) of this run kept on disk in wd/beatdrop-scan-cache, one float32
    .npy (26 x frames: exactly the values footage_luma returns) per span, named by a hash of the file's identity (path,
    size, mtime), the span, the sample size and the V framing. A flash replan (make() plans again) and a retake read
    them instead of decoding the footage again. Never raises: an unreadable entry is scanned again."""

    def __init__(self, wd):
        self.dir = os.path.join(wd, SCAN_CACHE)
        self.hits = self.misses = 0

    @staticmethod
    def file_id(path):
        st = os.stat(path)
        return [os.path.basename(path), st.st_size, int(st.st_mtime)]

    def _path(self, ident, a, d, sample, graph):
        import hashlib  # noqa: PLC0415
        import json  # noqa: PLC0415
        raw = json.dumps([ident, round(a, 3), round(d, 3), int(sample["width"]), int(sample["height"]), graph or ""],
                         separators=(",", ":"))
        return os.path.join(self.dir, hashlib.sha1(raw.encode("utf-8")).hexdigest()[:24] + ".npy")

    def get(self, ident, a, d, sample, graph):
        import numpy as np  # noqa: PLC0415
        p = self._path(ident, a, d, sample, graph)
        try:
            arr = np.load(p, allow_pickle=False)
        except (OSError, ValueError):
            self.misses += 1
            return None
        if arr.ndim != 2 or arr.shape[0] != 26:
            self.misses += 1
            return None
        self.hits += 1
        return [row.tolist() for row in arr]

    def put(self, ident, a, d, sample, graph, out):
        import numpy as np  # noqa: PLC0415
        if len(out) != 26 or not out[0]:
            return
        p = self._path(ident, a, d, sample, graph)
        try:
            os.makedirs(self.dir, exist_ok=True)
            with open(p + ".part", "wb") as f:
                np.save(f, np.asarray(out, dtype=np.float32), allow_pickle=False)
            os.replace(p + ".part", p)
        except OSError:
            _drop(p + ".part")


def footage_scanner(ffmpeg, recording, wd, fl, stop, vertical=None, decoders=None, cache=True):
    """scan(start, dur) for footage_guard: the H file's 26 checker windows, then the V file's 26 (its source and layout
    framing, as the V render cuts it) when vertical is on. D534: the H and V decodes run side by side (two ffmpeg
    children, below normal), on the GPU off air (luma_decoders), and each span's values are kept in the run's scan
    cache (ScanCache) for a flash replan or a retake. scan.cache: the ScanCache (hits, misses) or None."""
    vgraph = None
    if vertical:
        from clip_render import layout_graph  # noqa: PLC0415
        fr = vertical["frame"]
        vgraph = layout_graph(vertical["layout"], vertical["iw"], vertical["ih"], int(fr["width"]), int(fr["height"]))
    sc = ScanCache(wd) if cache else None
    ids = {}

    def ident(path):
        if path not in ids:
            try:
                ids[path] = ScanCache.file_id(path)
            except OSError:
                ids[path] = None
        return ids[path]

    def one(path, a, d, graph, name):
        key = ident(path) if sc else None
        if key is not None:
            got = sc.get(key, a, d, fl["sample"], graph)
            if got is not None:
                return got
        out = footage_luma(ffmpeg, path, wd, a, d, fl["sample"], stop=stop, graph=graph, decoders=decoders, name=name)
        if key is not None:
            sc.put(key, a, d, fl["sample"], graph, out)
        return out

    def scan(a, d):
        if not vertical:
            return one(recording, a, d, None, "footage-scan-h")
        from concurrent.futures import ThreadPoolExecutor  # noqa: PLC0415
        with ThreadPoolExecutor(max_workers=2) as ex:
            fh = ex.submit(one, recording, a, d, None, "footage-scan-h")
            fv = ex.submit(one, vertical["src"], a, d, vgraph, "footage-scan-v")
            return fh.result() + fv.result()  # an OnAir or ClipError of either is raised here
    scan.cache = sc
    return scan


def footage_guard(pl, scan, cfg, moments_doc=None, luma=None, max_tries=24):
    """R1 phase 6b (D455): the montage's own flashes (gun fire, explosions, the cuts) are measured before the render, as
    the checker counts them. While a window is over the limit, the piece with the most changes in the worst window is
    swapped for its next candidate (retake swap; the plan's own retake list is left as it was). A swap is kept only
    when it lowers the score (the worst window, then how many windows are over); otherwise it is undone and that piece
    is not tried again. Up to max_tries swaps are tried; then the hit flashes are spaced again with the footage
    counted. -> (new plan, the frames used)."""
    fl = cfg["flash"]
    fps = int(pl["fps"])
    limit = 2 * int(fl["maxPerSec"])
    cache = {}

    def scan_c(a, d):
        key = (round(a, 3), round(d, 3))
        if key not in cache:
            cache[key] = scan(a, d)
        return cache[key]

    def score(per):
        peaks = [bfx.window_peak(r, fps) for r in per] or [0]
        worst = max(peaks)
        return (worst, sum(1 for x in peaks if x >= worst)), worst, per[peaks.index(worst)] if per else []

    per = footage_scan(pl, scan_c, fl)
    sc, worst, region = score(per)
    swaps, tries, tried = 0, 0, set()
    while worst > limit - 1 and moments_doc is not None and tries < max_tries:
        allf = sorted(region)
        start = max(allf, key=lambda a: sum(1 for b in allf if a <= b < a + fps))
        counts = []
        for i, p in enumerate(pl["pieces"]):
            if i in tried:
                continue
            s0, s1 = int(p["outStart"]), int(p["outStart"]) + int(p["outFrames"])
            counts.append((sum(1 for f in region if max(s0, start - 1) <= f < min(s1, start + fps + 1)), i))
        if not counts or max(counts)[0] == 0:
            break
        i = max(counts)[1]
        tries += 1
        keep = (list(pl.get("retakes") or []), list(pl.get("log") or []))
        try:
            cand = retake(pl, "swap", moments_doc, cfg, piece=i + 1, luma=luma)
        except ClipError:
            tried.add(i)
            continue
        cand["retakes"], cand["log"] = keep
        cper = footage_scan(cand, scan_c, fl, label=f"swap {tries} of up to {max_tries}, ")  # D532
        csc, cworst, cregion = score(cper)
        if csc < sc:
            pl, per, sc, worst, region = cand, cper, csc, cworst, cregion
            swaps += 1
        else:
            tried.add(i)
    smoothed = 0
    forced = [tuple(x) for x in fl.get("smoothAt") or []]  # where the last render's check measured over the limit
    if worst > limit - 1 or forced:  # still flashing: smooth the footage flicker only where a 1 s window is over (tmix)
        # D464 update: only the frames of the transitions that break the limit (not whole windows), and never the kill
        # frame; the render-measured windows (forced) stay whole, as the render only says which second failed
        kills = _kill_frames(pl)
        base = [e for e in pl["effects"] if e["fn"] != "footage-smooth"]
        for n in fl.get("smoothFrames") or []:
            spans = sorted(flash_spans(per, fps, limit - 1, int(n) + 1, keep_sharp=kills)
                           + _split_at(forced, kills, fps))
            cand = dict(pl, effects=base + [{"fn": "footage-smooth", "at": a, "end": b, "params": {"frames": int(n)}}
                                            for a, b in spans])
            cper = footage_scan(cand, scan_c, fl, label=f"smoothing over {int(n)} frames, ")  # D532
            csc, cworst, cregion = score(cper)
            if csc < sc or (forced and csc <= sc):
                pl, per, sc, worst, region, smoothed = cand, cper, csc, cworst, cregion, int(n)
            # R1 fix (D464): the fewest frames that fit win, also after a failed render (forced spans); before, a forced
            # replan kept every count that did not score worse and so always ended on the largest (6 frames: ghosting)
            if worst <= limit - 1 and (smoothed or not forced):
                break
    effects = [e for e in pl["effects"] if e["fn"] != "cut-soften"]
    cuts = [dict(c) for c in pl.get("cuts") or []]
    pl["effects"] = bfx.space_flashes(effects, int(fl["maxPerSec"]), float(fl["minGapSec"]), cuts=cuts,
                                      soften_frames=int(fl["softenFrames"]), fps=fps, budget=planned_budget(fl),
                                      fixed=per)
    pl["cuts"] = cuts
    msg = (f"footage flashes checked: busiest 1 s window has {worst} brightness change(s) with the cuts "
           f"(limit {limit})")
    if swaps:
        msg += f"; {swaps} piece(s) with fast flashing footage swapped for another moment"
    if smoothed:
        msg += f"; fast flicker smoothed over {smoothed} frames where a second was over"
    pl.setdefault("log", []).append(msg)
    return pl, per


REPLAN_REASON = "flash limit: the rendered montage measures"


def smooth_rendered(path, m, measure_fn, ffmpeg, encoder_args, fl, fps=60, stop=None, keep_sharp=()):
    """R1 phase 6b (D455) safety net after the render: while the rendered file fails the flash check, smooth it (tmix,
    flash.smoothFrames in turn) only over the 1 s windows the check measured over the limit, in one filter pass (sound
    copied), and measure again; at most len(smoothFrames) passes. -> (last measurement, [{"window", "frames",
    "peakFlashesPerSecond"}] per pass). The file at path is replaced only by a smoothed copy that finished."""
    from clip_common import STOPPED_RC, run_tool  # noqa: PLC0415
    passes, spans = [], []

    def bad(x):
        return x is not None and (not x.get("pass") or float(x.get("peakFlashesPerSecond") or 0) > float(fl["maxPerSec"]))
    import shutil  # noqa: PLC0415
    orig = path + ".orig.mp4"  # D461 review: every pass smooths all its spans once from the original render, so a
    try:                       # window is never smoothed twice (no stacked blur, no extra encode generations)
        for n in fl.get("smoothFrames") or []:
            if not bad(m) or m.get("worstWindowStartSec") is None:
                break
            w = float(m["worstWindowStartSec"])
            spans.append((max(0.0, w - 0.1), w + 1.1))
            if not os.path.isfile(orig):
                shutil.copyfile(path, orig)
            # D461: never tmix with enable= (ffmpeg 8.1 drops frames and outputs green garbage); bfx.smooth_lines
            # D464 update: the kill frames (keep_sharp, output frames) are never ghosted
            g = ";".join(bfx.smooth_lines([(n, a, b) for a, b in _split_at(spans, keep_sharp, fps)], "[0:v]", "[vsm]",
                                          fps=fps))
            tmp = path + ".smooth.mp4"
            r = run_tool([ffmpeg, "-v", "error", "-nostdin", "-y", "-i", orig, "-filter_complex", g, "-map", "[vsm]",
                          "-map", "0:a?", "-c:a", "copy"] + list(encoder_args) + ["-f", "mp4", tmp],
                         timeout=1800, stop=stop)
            if r.returncode == STOPPED_RC:
                _drop(tmp)
                raise OnAir("on air during the flash smoothing")
            if r.returncode != 0 or not os.path.isfile(tmp):
                _drop(tmp)
                break
            os.replace(tmp, path)
            step_detail(f"measuring again after smoothing pass {len(spans)}", force=True)  # D532
            m = measure_fn(path)
            passes.append({"window": [round(a, 3) for a in spans[-1]], "frames": int(n),
                           "peakFlashesPerSecond": m.get("peakFlashesPerSecond")})
    finally:
        _drop(orig)
    return m, passes


def replan_config(cfg, worst=()):
    """cfg with the plan's flash budget two transitions (one flash per second) lower, never below 0. worst: the start
    (s) of each 1 s window the rendered file's check measured over the limit; the footage there is smoothed in the new
    plan (flash.smoothAt), because the render, not the scan, is the judge."""
    import copy  # noqa: PLC0415
    tight = copy.deepcopy(cfg)
    fl = tight["flash"]
    fl["plannedTransitionsPerSec"] = max(0, planned_budget(fl) - 2)
    fl["smoothAt"] = [[round(max(0.0, float(a) - 0.1), 4), round(float(a) + 1.1, 4)] for a in worst if a is not None]
    return tight
def with_slow_motion(cfg, data_dir):
    """D459: cfg with slowMotion = Settings > Clips > Slow motion for BeatDrop ({"on", "factor", ...}); the planner's
    ragdoll slow motion obeys it. A cfg that already has it (a test, a caller) is kept as it is."""
    if "slowMotion" in cfg:
        return cfg
    import clip_slowmo as slowmo  # noqa: PLC0415
    try:
        return dict(cfg, slowMotion=slowmo.for_type(data_dir, "beatdrop"))
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"beatdrop: slow motion settings not read ({type(e).__name__}); the ragdoll preset as it is", file=sys.stderr)
        return cfg


def kill_fx(wd, pl, frame, cfg, stop, tag=""):
    """D479: the kill particles and smoke of plan pl for one cut (beatdrop_killfx.prepare) -> sprites or None; its
    lines go into the plan log (prefixed by tag, "V " for the V cut). Anything but a stream starting only skips them:
    the clip always renders."""
    if not any(e.get("fn") in ("kill-particles", "kill-smoke") for e in pl.get("effects") or []):
        return None
    import beatdrop_killfx as kfx  # noqa: PLC0415
    try:
        sprites, log = kfx.prepare(wd, pl, frame, cfg, stop=stop)
    except OnAir:
        raise
    except Exception as e:  # noqa: BLE001 - the montage renders without them
        sprites, log = None, [f"kill fx: not drawn ({type(e).__name__}: {str(e)[:160]}): skipped"]
    pl.setdefault("log", []).extend(tag + x for x in log)
    return sprites or None


def with_kill_fx(cfg, data_dir):
    """D479: cfg with killFx.on = the Settings > Clips switch "BeatDrop sparks and smoke" (feature beatdrop-kill-fx,
    on by default) and the data file's own killFx.on both on. A cfg already marked (killFx.fromSettings) is kept."""
    kf = dict(cfg.get("killFx") or {})
    if kf.get("fromSettings"):
        return cfg
    import beatdrop_killfx as kfx  # noqa: PLC0415
    from clip_common import flag_on  # noqa: PLC0415
    try:
        on = bool(flag_on(data_dir, kfx.FLAG))
    except (OSError, ValueError, KeyError, TypeError, ClipError) as e:
        print(f"beatdrop: the sparks and smoke switch not read ({type(e).__name__}); on as the data file says",
              file=sys.stderr)
        on = True
    kf.update(on=bool(kf.get("on")) and on, fromSettings=True)
    return dict(cfg, killFx=kf)


NO_V_REASON ="no V canvas recording for this run: only the H file is made (D476: H footage is never fitted into 9:16)"


def vertical_source(cfg, layouts, v_path=None, v_info=None, frame=None):
    """BD7 (D418), D476 (user 2026-12-03: the V BeatDrop is made only from the V canvas recording): where and how the V
    file is cut, from cfg["vertical"] and the clip layouts (layouts.json doc): the `layout` (input "v": the V canvas
    recording, as V clips are cut). The H recording is never fitted, padded or cropped into 9:16: without a readable V
    recording there is no V file (NO_V_REASON). -> {"src", "layout", "iw", "ih", "frame", "audio_tracks"}, or None
    when vertical.on is false or there is no V recording."""
    vc = cfg.get("vertical") or {}
    if not vc.get("on"):
        return None
    lay = next((x for x in layouts["layouts"] if x["id"] == vc["layout"]), None)
    if lay is None or lay.get("input") != "v":
        raise ClipError(f"beatdrop: the V layout {vc['layout']} is not a V canvas layout (input v) in the clip layouts")
    if not (v_path and v_info):
        return None
    return {"src": v_path, "layout": dict(lay), "iw": int(v_info["width"]), "ih": int(v_info["height"]),
            "frame": dict(frame or vc["frame"]), "audio_tracks": 1 if v_info.get("has_audio") else 0}


def retake_song(data_dir, record, wd, max_sec, cfg, seed_parts, live=on_air):
    """BD7: the saved plan's song again: the same NCS track (by id, fixed), or (D476) the same Settings > Clips music
    track (folder or pack, by its track id). A record of the old made-here synth bed, of no music, or a song that is
    gone: (None, None) = the retake renders with no music bed (the made-here bed is never made again)."""
    src = (record or {}).get("source") if isinstance(record, dict) else None
    if src in ("folder", "pack"):
        tracks, _ = _clip_music_tracks(data_dir, live, kinds=(src,))
        track = next((t for t in tracks if t["id"] == record.get("track")), None)
        if track is not None and src == "pack":
            import music_library as mlib  # noqa: PLC0415
            if not mlib.verify_pick(track):
                track = None
        if track is None:
            print(f"beatdrop: the saved plan's {src} song is gone: the retake has no music bed", file=sys.stderr)
            return None, None
        return {"path": track["file"], "root": track["root"]}, clip_music_record(track)
    if record and record.get("trackId"):
        s = settings_of(data_dir) or {}
        if not s.get("folder"):
            raise ClipError("beatdrop: retake needs the montage music folder (Settings > Clips > Montage music)")
        song, rec = pick_music(data_dir, dict(s, on=True, mode="fixed", fixedTrack=record["trackId"]), seed_parts,
                               live=live)
        if song is None:
            raise ClipError("beatdrop: the saved plan's song is no longer in the montage music folder")
        return song, rec
    print("beatdrop: the saved plan has no song to use again (D476: the made-here bed is never made): no music bed",
          file=sys.stderr)
    return None, None


def _v_plan(pl):
    """The V copy of the plan for the titles: the same slots, the title in screen space (the pin track is in H
    pixels); credits and hero lay out for the frame they are drawn in (beatdrop_titles)."""
    import copy  # noqa: PLC0415
    v = copy.deepcopy(pl)
    for ln in ((v["slots"].get("title") or {}).get("content") or {}).get("lines") or []:
        ln.pop("segments", None)
    return v


def clean_misfit(pl, sec):
    """D413 final review L-b: why the clean gameplay recording cannot serve this plan at offset `sec`, or None. A piece
    whose start + sec falls before the clean file's start (the clean file started later than H) has no clean footage
    for its first part; shift_src would pin it to 0 and show other footage. Then the whole render uses the H recording
    (one source per render: the cut, the title pin, the colour and the slow motion all read the same file)."""
    for p in pl["pieces"]:
        if float(p["src"]["start"]) + float(sec) < 0:
            return (f"a piece starts at {float(p['src']['start']):.2f} s, before the clean gameplay recording "
                    f"starts ({float(sec):+.2f} s): the H recording is used for this montage")
    return None


def shift_src(pl, sec):
    """D413 review H3: the plan as the H cut reads it from the clean gameplay recording: each piece's source times plus
    `sec` (never before the file's start; the piece keeps its length). Slots, effects and log are the same objects as
    pl's (the title pin writes into them). sec 0: pl itself."""
    if not sec:
        return pl
    pl.setdefault("log", [])
    out = []
    for p in pl["pieces"]:
        d = max(float(sec), -float(p["src"]["start"]))
        out.append(dict(p, src=dict(p["src"], start=round(p["src"]["start"] + d, 4), end=round(p["src"]["end"] + d, 4))))
    return dict(pl, pieces=out)


def _make_locked(res, on, recording, moments_doc, wd, data_dir, ffmpeg, encoder_args, audio_args, frame, style,
                 seed_parts, live, audio_tracks, max_sec, cfg, measure, poll_sec, started=None, profile=None,
                 vertical=None, retake=None, render_src=None, src_offset=0.0, render_size=None):
    import hashlib  # noqa: PLC0415
    import json  # noqa: PLC0415
    import time  # noqa: PLC0415
    import song_map as smod  # noqa: PLC0415
    from clip_common import STOPPED_RC, run_tool, write_json_atomic  # noqa: PLC0415
    fl = cfg["flash"]
    st = current_steps()  # D532: the job's steps (clipper.cmd_beatdrop); a caller without them reports nothing

    def check():
        if on():
            raise OnAir("on air")
    st.go("music")
    if retake:  # BD7: the same song, the saved plan changed only where the retake names
        song, record = retake_song(data_dir, retake.get("music"), wd, max_sec, cfg, seed_parts, live=live)
        res["music"] = record
    else:
        song, record = pick_music(data_dir, settings_of(data_dir), seed_parts, live=live)
        if song is None:  # D476: Settings > Clips music (My music folder, the free pack) as normal reels use it
            song, record = pick_clip_music(data_dir, seed_parts, float(max_sec or cfg["maxSec"]) + 8.0, live=live)
        res["music"] = record
        if song is None:  # D476: never the made-here bed; the beat-locked plan needs a song, so nothing is made
            res.update(status=NO_MUSIC, reason=NO_MUSIC_REASON)
            return res
    check()
    probe = LumaProbe(ffmpeg, recording, wd, int(fl["lumaFps"]), stop=on)
    if retake:
        st.go("plan", "changing the saved plan")
        pl = retake_plan(retake["plan"], retake["op"], moments_doc, cfg, piece=retake.get("piece"), luma=probe)
    else:
        st.go("beats")
        import beat_this  # noqa: PLC0415 - D534: Settings > Clips 'Beats from the beat model'
        beats_from, beat_note = beat_this.backend(data_dir)
        smap = smod.song_map(song["path"], song["root"], live=live, beats_from=beats_from, beat_note=beat_note)
        check()
        st.go("plan")
        pl = plan(moments_doc, smap, cfg, style=style, max_sec=max_sec, luma=probe)
    probe.save()
    check()
    st.go("footage")
    t_scan = time.monotonic()
    scanner = footage_scanner(ffmpeg, recording, wd, fl, on, vertical)
    pl, _ = footage_guard(pl, scanner, cfg, moments_doc=moments_doc, luma=probe)
    probe.save()  # D534: the guard's swaps probe too; a replan or retake reads them from the cache
    sc = getattr(scanner, "cache", None)
    print(f"beatdrop: brightness checks: {probe.probes} probe(s) decoded ({len(probe.values)} cached in all); footage "
          f"scans: {sc.misses if sc else '?'} decoded, {sc.hits if sc else 0} from the cache "
          f"({time.monotonic() - t_scan:.1f} s, decode {'+'.join(luma_decoders())})", file=sys.stderr)
    check()
    st.go("prepare")
    if render_src and (why := clean_misfit(pl, src_offset)):  # final review L-b
        pl.setdefault("log", []).append(why)
        res["cleanDropped"] = why
        render_src, src_offset = None, 0.0
    hlayout = None
    if render_src:  # fix D (user 2026-12-10): crop and scale the clean picture's black bars away (no blur fill)
        step_detail("measuring the clean picture's edges", force=True)
        hlayout, res["hFill"] = clean_fill(shift_src(pl, src_offset), ffmpeg, render_src, render_size, wd, cfg, frame,
                                           stop=on)
        if res["hFill"]:
            pl.setdefault("log", []).append(
                "H picture: the clean gameplay recording has black bars (picture {2}x{3} at {0},{1}); cropped "
                "{4}x{5} and scaled to fill the frame".format(*res["hFill"]["box"], *res["hFill"]["crop"][:2]))
        check()
    tcfg = cfg.get("titles") or {}
    titles_on = bool(tcfg.get("on"))
    if titles_on:  # BD5 (D416): slots filled from the music record and the local profile, the title tracked
        import beatdrop_titles as bt  # noqa: PLC0415
        from clip_common import PROFILE_FILE  # noqa: PLC0415
        gid = moments_doc.get("game") or "codm"
        game = load_game(gid)
        # Codex BD7a: a retake keeps the saved plan's filled slots (names, song title, credits and its one hero-bw
        # effect); only the pin is tracked again over the pieces as they are now
        if not (retake and any(e.get("fn") == "hero-bw" for e in pl["effects"])):
            brand, player = bt.profile_names(profile or PROFILE_FILE, gid)
            bt.fill(pl, res["music"], brand, player, cfg, game)
        step_detail("tracking the title onto the shot", force=True)
        bt.pin(shift_src(pl, src_offset) if render_src else pl, render_src or recording, ffmpeg, wd, frame, cfg, stop=on,
               crop=res["hFill"]["crop"] if res.get("hFill") else None)
        check()
    res["plan"] = pl
    # D413 review H3: what the H cut reads (the clean gameplay recording at its own times), else the H recording
    hsrc, hpl = (render_src, shift_src(pl, src_offset)) if render_src else (recording, pl)
    res["summary"] = summary(pl)
    # a new name per render (plan, music record and the time): render.json points at it once it is written
    pid = hashlib.sha1(json.dumps([pl, res["music"], time.time_ns()], sort_keys=True, default=str)
                       .encode("utf-8")).hexdigest()[:12]
    name = f"beatdrop-{pid}.mp4"
    part = os.path.join(wd, name + ".part")
    res["part"] = part
    vname = vpart = rv = None
    if vertical:  # BD7: the V file's own new name (the same 12-hex shape, so the sweeps know it)
        vname = f"beatdrop-{hashlib.sha1((pid + '|v').encode('utf-8')).hexdigest()[:12]}.mp4"
        vpart = os.path.join(wd, vname + ".part")
        res["vpart"] = vpart
    wav = lut = r = None
    import clip_realism as rreal  # noqa: PLC0415
    import clip_slowmo as slowmo  # noqa: PLC0415
    realism = vrealism = None
    try:  # Codex BD5 review: the music bed, LUT, graph and title files go on any error before or during the render
        wav = music_bed(wd, pl, song["path"], song["root"], cfg) if song else None  # D476: a retake may have none
        # D459: the realism look for BeatDrop (Settings > Clips > Realism look), once on the joined picture of each
        # cut (H and V: same look, same grain seed); it replaces the style's colour LUT (never two grades). The
        # bloom-grade glow stays: it is a glow and saturation effect, not a colour grade.
        realism, res["realism"], vx = rreal.for_render(data_dir, "beatdrop", wd, frame, seed_parts,
                                                       [vertical["frame"]] if vertical else [])
        vrealism = vx[0] if vx else None
        if style and style.get("colour") and not realism:
            import reel_style as rstyle  # noqa: PLC0415
            ref = rstyle.clip_colour(hsrc, render_pieces(hpl))
            lut = rstyle.LUT_FILE  # named first: a half-written LUT is removed too
            rstyle.write_lut(os.path.join(wd, lut), style["colour"], style["colour"]["strength"], ref)
        step_detail("the titles", force=True)
        # D534: the V cut's 3D title lines render in the same Blender run (cache only; the V prepare finds them)
        titles = bt.prepare(wd, pl, frame, cfg, game, stop=on,
                            also=bt.title3d_jobs(_v_plan(pl), vertical["frame"], cfg, game) if vertical else ()
                            ) if titles_on else None
        step_detail("the kill effects", force=True)
        sprites = kill_fx(wd, pl, frame, cfg, on, "")
        # D534: the RIFE backend when Settings > Clips 'Slow motion on graphics card' is on (and there)
        smooth = slowmo.with_rife(slowmo.smooth_settings(), data_dir)
        if not on():
            st.go("h", "smooth slow motion")
            # D476: the slowed pieces (ragdoll ramps first, then the calm slowed pieces) made smooth first
            spans, res["smoothSlowMotion"] = slowmo.smooth_prepare(ffmpeg, hsrc, render_pieces(hpl), frame, wd,
                                                                   layout=hlayout, stop=on, tag="h-", s=smooth)
            r = _render_smooth_run(hpl, ffmpeg, hsrc, frame, encoder_args, audio_args, wav, name + ".part", wd,
                                   spans, res, "smoothSlowMotion", "argv", on, poll_sec, note=st.note() or "making the BeatDrop montage", lut=lut,
                                   audio_tracks=audio_tracks, titles=titles, realism=realism, sprites=sprites,
                                   layout=hlayout)
            res["returncode"], res["stderr"] = r.returncode, (r.stderr or "")[-400:]
        if vertical and r is not None and r.returncode == 0 and os.path.isfile(part) and not on():
            # BD7: the V cut of the same plan: same bed, LUT and effects; titles laid out for the V frame
            st.go("v", "titles and effects")
            vt = None
            if titles_on:
                bt.cleanup(wd)
                vtp = _v_plan(pl)
                n0 = len(vtp.get("log") or [])
                vt = bt.prepare(wd, vtp, vertical["frame"], cfg, game, stop=on)
                # D476 track D: the V title's own lines (3D render or its ASS fallback) in the saved plan's log
                pl.setdefault("log", []).extend("V " + x for x in (vtp.get("log") or [])[n0:])
            if not on():
                # R1 phase 6b (D455): no letterbox in the V file: its bars would sit at the top and bottom of the 9:16
                # frame, over the V canvas design, not on the picture
                vpl = dict(pl, effects=[e for e in pl["effects"] if e["fn"] != "letterbox"])
                vsprites = kill_fx(wd, vpl, vertical["frame"], cfg, on, "V ")
                step_detail("smooth slow motion", force=True)
                vspans, res["vSmoothSlowMotion"] = slowmo.smooth_prepare(ffmpeg, vertical["src"], render_pieces(vpl),
                                                                         vertical["frame"], wd, stop=on, tag="v-",
                                                                         s=smooth)
                # D476: the V canvas recording is already 9:16, no layout
                rv = _render_smooth_run(vpl, ffmpeg, vertical["src"], vertical["frame"], encoder_args, audio_args, wav,
                                        vname + ".part", wd, vspans, res, "vSmoothSlowMotion", "vargv", on, poll_sec,
                                        note=st.note() or "making the BeatDrop montage", lut=lut, audio_tracks=vertical["audio_tracks"], titles=vt, realism=vrealism,
                                        sprites=vsprites)
    finally:
        rreal.cleanup(wd)
        slowmo.smooth_cleanup(wd)
        for f in (wav, lut, GRAPH):
            if f:
                try:
                    os.remove(os.path.join(wd, f))
                except OSError:
                    pass
        if titles_on:
            bt.cleanup(wd)
    if r is None or r.returncode == STOPPED_RC:
        raise OnAir("on air during the render")
    _not_started(r)
    h_ok = r.returncode == 0 and os.path.isfile(part)
    if vertical and h_ok:  # Codex BD7a: both children checked before the orphan sweep (a V not started sweeps nothing)
        if rv is None or rv.returncode == STOPPED_RC:
            raise OnAir("on air during the V render")
        _not_started(rv)
    if started is not None:
        started({name, name + ".part"} | ({vname, vname + ".part"} if vname else set()))
    if not h_ok:
        _drop(part)
        res.update(status="failed", reason=f"ffmpeg exited {r.returncode}")
        return res
    if vertical:
        res["v"] = {"file": None, "flash": None, "reason": None, "layout": vertical["layout"]["id"]}
        if rv.returncode != 0 or not os.path.isfile(vpart):
            _drop(vpart)
            res["v"]["reason"] = f"V render: ffmpeg exited {rv.returncode}: " + (rv.stderr or "")[-300:]
    try:
        check()
        st.go("check", "the H video")
        m = (measure or (lambda f, stop: measure_flash(f, fl["sample"], pl["fps"], stop=stop)))(part, on)
        check()
    except (OnAir, NotStarted):
        raise
    except ClipError as e:
        m = None
        reason = f"flash not measured ({e}): not published"
    else:
        m, res["flashSmooth"] = smooth_rendered(
            part, m, lambda f: (measure or (lambda f, stop: measure_flash(f, fl["sample"], pl["fps"], stop=stop)))(f, on),
            ffmpeg, encoder_args, fl, pl["fps"], stop=on, keep_sharp=_kill_frames(pl))
        check()
        res["flash"] = {"peakFlashesPerSecond": m.get("peakFlashesPerSecond"), "limit": m.get("limit"),
                        "pass": bool(m.get("pass")), "worstWindowStartSec": m.get("worstWindowStartSec")}
        reason = None
        if not m.get("pass") or float(m.get("peakFlashesPerSecond") or 0) > float(fl["maxPerSec"]):
            reason = (f"flash limit: the rendered montage measures {m.get('peakFlashesPerSecond')} flashes/s "
                      f"(limit {float(fl['maxPerSec']):g}): not published")
    if reason:
        _drop(part)
        if vpart:
            _drop(vpart)
            res["v"] = None
        res.update(status="failed", reason=reason)
        return res
    if vertical and res["v"]["reason"] is None:  # BD7: the V file measured on its own; only it is dropped on a fail
        try:
            check()
            step_detail("the V video", force=True)
            mv = (measure or (lambda f, stop: measure_flash(f, fl["sample"], pl["fps"], stop=stop)))(vpart, on)
            check()
        except (OnAir, NotStarted):
            raise
        except ClipError as e:
            res["v"]["reason"] = f"V flash not measured ({e}): not published"
        else:
            mv, res["v"]["flashSmooth"] = smooth_rendered(
                vpart, mv,
                lambda f: (measure or (lambda f, stop: measure_flash(f, fl["sample"], pl["fps"], stop=stop)))(f, on),
                ffmpeg, encoder_args, fl, pl["fps"], stop=on, keep_sharp=_kill_frames(pl))
            check()
            res["v"]["flash"] = {"peakFlashesPerSecond": mv.get("peakFlashesPerSecond"), "limit": mv.get("limit"),
                                 "pass": bool(mv.get("pass")), "worstWindowStartSec": mv.get("worstWindowStartSec")}
            if not mv.get("pass") or float(mv.get("peakFlashesPerSecond") or 0) > float(fl["maxPerSec"]):
                res["v"]["reason"] = (f"flash limit: the V file measures {mv.get('peakFlashesPerSecond')} flashes/s "
                                      f"(limit {float(fl['maxPerSec']):g}): not published")
        if res["v"]["reason"]:
            _drop(vpart)
    # Codex BD7a: the plan is saved only with a finished video, so a stopped or failed (re)take never leaves a plan
    # that no video shows (a later retake starts from what the user got). Written aside first and moved in only once
    # both videos are in place: a failed move removes what this take moved, so the old plan stays with the old videos
    # render.json still names.
    plan_path = os.path.join(wd, PLAN)
    write_json_atomic(plan_path + ".part", pl)
    moves = [(part, os.path.join(wd, name))]
    if vertical and res["v"]["reason"] is None:
        moves.append((vpart, os.path.join(wd, vname)))
    moved = []
    try:
        for src, dst in moves:
            os.replace(src, dst)
            moved.append(dst)
        os.replace(plan_path + ".part", plan_path)
    except OSError:
        for f in moved + [src for src, _ in moves] + [plan_path + ".part"]:
            _drop(f)
        raise
    if len(moves) == 2:
        res["v"]["file"] = vname
    res.update(status="done", reason=None, file=name)
    return res


VIDEO_NAME = re.compile(r"^beatdrop-[0-9a-f]{10,12}\.mp4(\.part)?$")  # 10 hex: the names of c370e5c


def current_videos(render_json, wd):
    """The beatdrop videos render.json names that exist in wd (positive evidence of the current video, D415 review).
    -> a non-empty set; set() when render.json is absent (FileNotFoundError); None when it cannot be read, is not
    valid JSON, or names no existing beatdrop video (then nothing of ours is provably superseded)."""
    import json  # noqa: PLC0415
    import sys  # noqa: PLC0415
    if not render_json:
        return None
    try:
        with open(render_json, encoding="utf-8") as f:
            doc = json.load(f)
    except FileNotFoundError:
        return set()
    except (OSError, ValueError) as e:
        print(f"beatdrop: {os.path.basename(render_json)} is unreadable ({type(e).__name__}): no video is swept",
              file=sys.stderr)
        return None
    names = set()
    clips = doc.get("clips") if isinstance(doc, dict) else None
    for c in clips if isinstance(clips, list) else []:
        files = c.get("files") if isinstance(c, dict) else None
        for fe in files if isinstance(files, list) else []:
            f = fe.get("file") if isinstance(fe, dict) else None
            if isinstance(f, str) and VIDEO_NAME.match(f) and not f.endswith(".part") and \
                    os.path.isfile(os.path.join(wd, f)):
                names.add(f)
    return names or None


def sweep_videos(wd, render_json, keep=()):
    """Removes this code's own videos and part files (exactly beatdrop-<10-12 hex>.mp4 / .mp4.part) in wd only when
    they are provably superseded or orphaned (D415 review): render.json names a different existing beatdrop video as
    the current one, or render.json is absent and the file is a .part. render.json unreadable, not JSON, or naming no
    existing beatdrop video: nothing is removed. `keep` (this run's own names) and the current video are never
    removed; other files are never touched. Called only inside make()'s heavy-job lock. -> the removed names."""
    cur = current_videos(render_json, wd)
    if cur is None:
        return []
    try:
        names = os.listdir(wd)
    except OSError:
        return []
    gone = []
    for f in names:
        if not VIDEO_NAME.match(f) or f in keep or f in cur or f.split(".part")[0] in cur:
            continue
        if not cur and not f.endswith(".part"):
            continue  # no render.json: only part files are provably orphans
        _drop(os.path.join(wd, f))
        gone.append(f)
    return gone


def _drop(path, tries=20, wait=0.1):
    """Removes one of this job's own files. A file a just-ended child had open (or a scanner is reading) can refuse
    the delete for a moment on Windows: retried for up to tries*wait seconds, then left and logged."""
    import sys  # noqa: PLC0415
    import time  # noqa: PLC0415
    for i in range(tries):
        try:
            os.remove(path)
            return True
        except FileNotFoundError:
            return True
        except OSError as e:
            if i == tries - 1:
                print(f"beatdrop: could not remove {os.path.basename(path)} ({type(e).__name__})", file=sys.stderr)
                return False
            time.sleep(wait)
    return False
