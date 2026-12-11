# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 kill montages (user decisions 2026-11-07 and 2026-11-08, data/clip/montage.json): Shorts of 30-45 s (always
20-60 s) built from ALL own kills, streaks first, with the dead time between kills cut out; pieces of different
matches may be joined. (2026-11-07 the montage took streak kills only; the user changed that 2026-11-08: "combine
kills and make a montage. priority given to streaks of course." Short clips stay streak-only.)

plan_montages(hits, ranking, cfg, duration) -> [montage], each {pieces: [{start, end, kills}], seconds, score,
labels, kills, streakKills, singleKills, streaks}. Times are seconds into the recording the hits came from (the H
recording; the V recording of the same session has the same timeline).

1. Kills: own-kill kill-feed lines (cfg.killDetectors, signal true) plus, in BR, the HUD kill counter's rises
   (match_gate.segment hudKillTimes; a rise within the match's hudKillPairSec of a kill hit is that kill). Streak
   medals
   (detector weight > 0 under the approved ranking, clip_rank.detector_weight) score the group they sit in; a medal
   alone is never a kill (2026-12-10, user-approved; until then a medal with no own kill within medalMatchSec before
   it became a kill at t - medalLeadSec, and false BR medals made pieces). A spec "DET:Label" takes one label of a
   detector (BR: B2 "ELIMINATED", the own HUD text). Actions (cfg.actionDetectors, e.g. a BR knock) get a piece but
   count no kill.
2. Groups: kills, actions and medals no more than chainGapSec apart (chainGapSecByMode for the hit's game mode, e.g.
   BR chains are slower), never across a streamer death (hard negative); a group needs a kill. A group
   whose score (medal weights, sumKinds summed) reaches ranking.minScore is a streak ("Triple Kill and up");
   every other group is a run of single kills (no medal, or a medal below minScore).
3. Pieces: [kill - preSec, kill + postSec] per kill, cut before a death (ranking.death); pieces closer than
   joinGapSec merge. A group longer than maxSec stays whole (CL1, D350: nothing is dropped); the montage that holds
   it is split into parts by reel_length.split_reel.
4. Order (selection and playback): streaks by score, best first; then the single-kill groups, most kills first,
   then by time. Each group goes into the first montage it fits in (<= targetMaxSec; an empty montage takes a group
   up to maxSec), so montage 1 holds the best streaks topped up with single kills, and more kills than fit make
   more montages instead of being dropped. Montages still short of targetMinSec join each other inside maxSec; the
   groups of a montage left below minSec are spread over the others while they stay inside maxSec, else dropped.
   Inside a montage the groups play in that order (best streak first); the pieces of one group in time order.
"""

from __future__ import annotations

import clip_rank as rank

LIMIT_LINEAR = 0.631  # -4 dBFS true peak before AAC: the final limiter of a reel with music (D411, codec overshoot margin)


def _specs(items):
    """Detector specs of montage.json: "M5" (every label of the detector) or "B2:ELIMINATED" (one label, any case)."""
    out = set()
    for s in items or []:
        det, _, label = str(s).partition(":")
        out.add((det, label.strip().upper() or None))
    return out


def _is(h, specs):
    return (h["detector"], None) in specs or (h["detector"], str(h.get("label") or "").strip().upper()) in specs


class HudKills(list):
    """Sorted HUD kill times with `window`: the seconds a rise and a kill-feed line may be apart and still be one kill."""
    window = 0.0


def hud_kills(matches):
    """Fix B (2026-12-10): the BR HUD kill counter's rises of every match (match_gate.segment `hudKillTimes`), sorted,
    with the pairing window segment used for its own kill times (`hudKillPairSec`, the pack's killLineHoldSec), so a
    montage, a won reel and a BeatDrop pair a rise with a feed line the same way (review LOW-6, 2026-12-11)."""
    out = HudKills(sorted(float(t) for m in matches or [] for t in m.get("hudKillTimes") or []))
    out.window = max((float(m.get("hudKillPairSec") or 0) for m in matches or [] if m.get("hudKillTimes")), default=0.0)
    return out


def _events(hits, ranking, cfg, extra_kills=()):
    """Own kills (cfg.killDetectors), actions (cfg.actionDetectors: moments worth showing that are no kill, e.g. a BR
    knock) and medals (detector weight > 0), each with signal true, in time order: [{t, kind, mode, medal?}].
    extra_kills: own-kill times from the BR HUD kill counter (hud_kills); one with a kill-detector hit no more than
    its window away (hud_kills: the match's hudKillPairSec) is that hit's kill (each hit pairs with one rise), the
    others are kills of their own."""
    approved = ranking.get("detectorWeightsStatus") == "approved"
    dw = ranking.get("detectorWeights") or {}
    kd, ad = _specs(cfg.get("killDetectors")), _specs(cfg.get("actionDetectors"))
    out = []
    for h in hits:
        t, mode = float(h["t"]), h.get("mode")
        if h.get("signal") is True and _is(h, kd):
            out.append({"t": t, "kind": "kill", "mode": mode})
        elif h.get("signal") is True and _is(h, ad):
            out.append({"t": t, "kind": "action", "mode": mode})
        w, _ = rank.detector_weight(h, dw, approved)
        if w > 0:
            out.append({"t": t, "kind": "medal", "mode": mode,
                        "medal": {"t": t, "w": w, "strength": 1.0, "kind": f"detector.{h['detector']}",
                                  "label": h.get("label") or h["detector"]}})
    if extra_kills:
        from match_gate import unpaired_rises  # noqa: PLC0415 - one pairing rule for montages and own kills
        window = float(getattr(extra_kills, "window", 0.0) or 0.0)
        lines = [e["t"] for e in out if e["kind"] == "kill"]
        for t in unpaired_rises(lines, extra_kills, window):
            out.append({"t": t, "kind": "kill", "mode": "br", "source": "hud"})
    return sorted(out, key=lambda e: e["t"])


def _kill_events(hits, ranking, cfg):
    evs = _events(hits, ranking, cfg)
    return [e["t"] for e in evs if e["kind"] == "kill"], [e["medal"] for e in evs if e["kind"] == "medal"]


def groups(hits, ranking, cfg, bounds=(), extra_kills=()):
    """([{kills: [t], actions: [t], medals: [...], score, streak}], deaths): every kill group in time order. Kills,
    actions and medals no more than the chain gap apart (chainGapSecByMode for the event's game mode, else
    chainGapSec) form one group, never across a death; a group with actions only (a knock nobody finished) or medals
    only (2026-12-10: a medal alone is never a kill) is no kill group. bounds: times no group spans (match starts and
    end screens, _bounds). extra_kills: BR HUD counter kills (hud_kills, _events). streak = the group's score reaches
    ranking.minScore."""
    evs = _events(hits, ranking, cfg, extra_kills)
    deaths = rank.death_spans(hits, ranking)
    gap0 = float(cfg["chainGapSec"])
    by_mode = cfg.get("chainGapSecByMode") or {}
    out, cur, last = [], None, None
    for e in evs:
        t = e["t"]
        gap = float(by_mode.get(e["mode"], gap0)) if e["mode"] else gap0
        crossed = last is not None and (any(last < ds <= t for ds, _ in deaths) or any(last < b <= t for b in bounds))
        if cur is None or t - last > gap or crossed:
            cur = {"kills": [], "actions": [], "medals": []}
            out.append(cur)
        if e["kind"] == "medal":
            cur["medals"].append(e["medal"])
        else:
            cur["kills" if e["kind"] == "kill" else "actions"].append(t)
        last = t
    sum_kinds = set(ranking.get("sumKinds") or [])
    min_score = float(ranking.get("minScore") or 0)
    for g in out:
        # 2026-12-10 (user-approved fix): a medal alone is never a kill. Before, a medal with no own-kill line before it
        # became a kill at t - medalLeadSec; false BR medals (the Nuclear Plant map label) then made montage pieces and
        # kill counts of riding and the plane drop. A medal only scores the group of counted own kills it sits in.
        g["kills"].sort()
        g["score"] = rank._score(g["medals"], sum_kinds) if g["medals"] else 0.0
        g["streak"] = bool(g["medals"]) and g["score"] >= min_score
    return [g for g in out if g["kills"]], deaths


def streaks(hits, ranking, cfg):
    """[{kills: [t], medals: [...], score}] in time order, qualifying streaks only (short clips and the live clipper
    use streaks only; the montage uses every group, plan_montages)."""
    gs, deaths = groups(hits, ranking, cfg)
    return [g for g in gs if g["streak"]], deaths


def _pieces(kill_ts, deaths, ranking, cfg, actions=()):
    """[kill - preSec, kill + postSec] per kill and per action (an action adds no kill), cut before deaths, pieces
    closer than joinGapSec merged."""
    pre, post, join = float(cfg["preSec"]), float(cfg["postSec"]), float(cfg["joinGapSec"])
    raw = []
    for k, n in [(k, 1) for k in kill_ts] + [(x, 0) for x in actions]:
        r = rank._cut_deaths(max(0.0, k - pre), k + post, k, deaths, ranking)
        if r and r[1] > k:
            raw.append([r[0], r[1], n])
    out = []
    for a, b, n in sorted(raw):
        if out and a - out[-1][1] <= join:
            out[-1][1] = max(out[-1][1], b)
            out[-1][2] += n
        else:
            out.append([a, b, n])
    return [{"start": round(a, 3), "end": round(b, 3), "kills": n} for a, b, n in out]


def _length(pieces):
    return sum(p["end"] - p["start"] for p in pieces)


def groups_in(gs, w0, w1):
    """The kill groups with a kill or medal inside [w0, w1]."""
    return [g for g in gs if any(w0 <= t <= w1 for t in g["kills"] + [m["t"] for m in g["medals"]])]


def live_clip_pieces(sel, deaths, ranking, cfg, min_sec, lo=0.0, hi=None):
    """CL2 (triage F2, 2026-11-11 BR short): the pieces of a live clip from the kill groups `sel` in its live window
    (groups_in; the live window starts preSec before the first medal and missed the earlier kills of a BR chain).
    Every kill and action piece of those groups, also before the window; the dead time between them is cut. A total
    below min_sec grows the first piece earlier, then the last one later, never into a death and never outside
    [lo, hi] (the save file's span, or after the previous clip). [] when nothing is left."""
    raw = sorted((p for g in sel for p in _pieces(g["kills"], deaths, ranking, cfg, g["actions"])),
                 key=lambda p: p["start"])
    ps = []
    for p in raw:
        s, e = max(p["start"], lo), min(p["end"], hi) if hi is not None else p["end"]
        if e <= s:
            continue
        if ps and s <= ps[-1]["end"]:
            ps[-1] = dict(ps[-1], end=max(ps[-1]["end"], e), kills=ps[-1]["kills"] + p["kills"])
        else:
            ps.append({"start": s, "end": e, "kills": p["kills"]})
    if not ps:
        return []
    need = float(min_sec) - _length(ps)
    if need > 0:  # earlier first: the build-up before the first kill, not the running after the last
        r = rank._cut_deaths(max(lo, ps[0]["start"] - need), ps[0]["end"], ps[0]["start"], deaths, ranking)
        if r:
            need -= ps[0]["start"] - r[0]
            ps[0] = dict(ps[0], start=r[0])
    if need > 0:
        end = ps[-1]["end"] + need
        r = rank._cut_deaths(ps[-1]["start"], min(end, hi) if hi is not None else end, ps[-1]["end"], deaths, ranking)
        if r:
            ps[-1] = dict(ps[-1], end=max(ps[-1]["end"], r[1]))
    return [dict(p, start=round(p["start"], 3), end=round(p["end"], 3)) for p in ps]


def drop_end_screens(hits, matches):
    """Triage F1 (2026-11-11 montage): hits read on a match's end screens (from its endScreenAt to the match end:
    result banner, MVP and summary screens) are no kills. Kill-feed and medal reads there put the victory screens of
    several matches into one montage."""
    spans = [(float(m["endScreenAt"]), float(m["end"])) for m in matches or [] if m.get("endScreenAt") is not None]
    return [h for h in hits if not any(a <= float(h["t"]) < b for a, b in spans)] if spans else list(hits)


def _match_of(t, matches):
    return next((m for m in matches or [] if float(m["start"]) <= t < float(m["end"])), None)


def _bounds(matches):
    """Times a kill group never spans: each match's start and its end screen."""
    out = set()
    for m in matches or []:
        out.add(float(m["start"]))
        if m.get("endScreenAt") is not None:
            out.add(float(m["endScreenAt"]))
    return sorted(out)


def _play_span(t, matches, duration):
    """(start, stop) of the gameplay around t: its match's start to its end screen (else the match end)."""
    mt = _match_of(t, matches)
    if not mt:
        return 0.0, float(duration)
    stop = mt.get("endScreenAt")
    return float(mt["start"]), float(stop if stop is not None else mt["end"])


def _units(gs, deaths, ranking, cfg, duration, matches=None):
    """One unit per kill group: its pieces (inside its match's gameplay: never before the match start or into its end
    screen), peaks, medals, score, match."""
    units = []
    for g in gs:
        mt = _match_of(g["kills"][0], matches)
        a, b = _play_span(g["kills"][0], matches, duration)
        ps = []
        for p in _pieces(g["kills"], deaths, ranking, cfg, g["actions"]):
            p = dict(p, start=round(max(p["start"], a), 3), end=round(min(p["end"], b), 3))
            if p["end"] <= duration and p["end"] > p["start"]:
                ps.append(p)
        if ps:
            units.append({"pieces": ps, "peaks": [float(k) for k in g["kills"]],
                          "medals": [{"t": float(md["t"]), "w": float(md["w"]), "label": md.get("label")} for md in g["medals"]],
                          "score": g["score"] if g["streak"] else 0.0, "streak": g["streak"],
                          "kills": sum(p["kills"] for p in ps), "start": ps[0]["start"], "seconds": _length(ps),
                          "labels": [m["label"] for m in g["medals"]] if g["streak"] else [],
                          "match": mt.get("index") if mt else None, "mode": mt.get("mode") if mt else None, "span": (a, b)})
    return units


def _unit_order(u):
    # streaks first, best score first; then single-kill groups, most kills first; ties by time
    return (0, -u["score"], u["start"]) if u["streak"] else (1, -u["kills"], u["start"])


def _new_montage():
    return {"units": [], "seconds": 0.0}


def plan_montages(hits, ranking, cfg, duration, matches=None):
    """matches (match_gate.segment): hits on their end screens are dropped and pieces end before them (triage F1); BR
    own kills include the HUD counter's rises (hud_kills, fix B 2026-12-10)."""
    gs, deaths = groups(drop_end_screens(hits, matches), ranking, cfg, _bounds(matches), hud_kills(matches))
    cap = float(cfg["maxSec"])  # CL1 (D350): the user's maximum for kill montages (reel_length.py); longer ones split
    hi, lo, tmin = min(float(cfg["targetMaxSec"]), cap), min(float(cfg["minSec"]), cap), min(float(cfg["targetMinSec"]), cap)
    units = _units(gs, deaths, ranking, cfg, duration, matches)
    units.sort(key=_unit_order)
    montages = []
    for u in units:
        home = next((m for m in montages if m["seconds"] + u["seconds"] <= hi), None)
        if home is None:
            home = _new_montage()
            montages.append(home)
        home["units"].append(u)
        home["seconds"] += u["seconds"]
    # montages still short of the target join each other while they stay inside maxSec (the user's 20-60 s bound)
    short = sorted((m for m in montages if m["seconds"] < tmin), key=lambda m: m["seconds"])
    while len(short) > 1 and short[0]["seconds"] + short[1]["seconds"] <= cap:
        a, b = short.pop(0), short.pop(0)
        a["units"] += b["units"]
        a["seconds"] += b["seconds"]
        montages.remove(b)
        if a["seconds"] < tmin:
            short.insert(0, a)
            short.sort(key=lambda m: m["seconds"])
    # a montage still below minSec: its groups top up the others inside maxSec rather than being dropped
    for m in [m for m in montages if m["seconds"] < lo]:
        montages.remove(m)
        for u in m["units"]:
            home = next((x for x in montages if x["seconds"] + u["seconds"] <= cap), None)
            if home is not None:
                home["units"].append(u)
                home["seconds"] += u["seconds"]
    out = []
    for m in montages:
        m["units"].sort(key=_unit_order)
        pieces = [p for u in m["units"] for p in u["pieces"]]
        sk = sum(u["kills"] for u in m["units"] if u["streak"])
        nk = sum(u["kills"] for u in m["units"])
        out.append({"pieces": pieces, "seconds": round(_length(pieces), 3),
                    "peaks": sorted(k for u in m["units"] for k in u["peaks"]),
                    "medals": sorted((md for u in m["units"] for md in u["medals"]), key=lambda x: x["t"]),
                    "score": round(sum(u["score"] for u in m["units"]), 3),
                    "labels": [lb for u in m["units"] for lb in u["labels"]],
                    "kills": nk, "streakKills": sk, "singleKills": nk - sk,
                    "streaks": sum(1 for u in m["units"] if u["streak"])})
    return sorted(out, key=lambda m: (-m["score"], -m["kills"]))


def _strength(u, t, window):
    # as reel_hook._moments: own kills in [t - window, t] plus the medal weight in [t, t + window]
    return (sum(1 for k in u["peaks"] if t - window <= k <= t)
            + sum(m["w"] for m in u["medals"] if t <= m["t"] <= t + window))


def _result_piece(mt, cfg, duration):
    t = next((float(x) for x in (mt.get("resultAt"), mt.get("endScreenAt"), mt["end"]) if x is not None))
    end = float(mt.get("resultEnd") or t) + float(cfg["resultHoldSec"])
    end = min(end, float(mt["end"]), float(duration))
    s = max(0.0, float(mt["start"]), t - float(cfg["resultLeadSec"]))
    if cfg.get("resultMaxSec") is not None:  # 2026-12-10: the end screens are a short outro, never the bulk
        end = min(end, s + float(cfg["resultMaxSec"]))
    return {"start": round(s, 3), "end": round(end, 3), "kills": 0, "result": True} if end > s else None


def plan_story_montages(hits, ranking, cfg, duration, matches, avoid=()):
    """RP2 (D361, user 2026-11-12): montages that tell a story, behind the flag montage-story.

    Part 1, before the title: a fast cut of the strongest kill moments (cfg.story.hookCuts cuts of hookLeadSec before
    and hookTailSec after the kill), from this montage's own kills or kills no montage uses, never one already in
    another montage's opening. Part 2, after the title (titleAt): one match in time order, its kills with the dead time
    cut; when it has too few, the best kills of other matches top it up after it (in time order). The story match's
    result screen ends the montage only when nothing from another match follows and the match qualifies for a reel
    (won or top 3) and the montage holds the match's last kills (a match told over several montages shows its result
    once, at the end); no other result screen ever plays. avoid: [(start, end)] recording spans used by other videos of the
    session (the live clips); a kill group inside one is used only when the montage cannot be made without it. Each
    kill group is used by one montage only."""
    st = cfg["story"]
    gs, deaths = groups(drop_end_screens(hits, matches), ranking, cfg, _bounds(matches), hud_kills(matches))
    pool = sorted(_units(gs, deaths, ranking, cfg, duration, matches), key=lambda u: u["start"])
    for u in pool:
        u["elsewhere"] = any(p["start"] < b and a < p["end"] for p in u["pieces"] for a, b in avoid)
    cap = float(cfg["maxSec"])
    hi, lo, tmin = min(float(cfg["targetMaxSec"]), cap), min(float(cfg["minSec"]), cap), min(float(cfg["targetMinSec"]), cap)
    hook_room = float(st["hookMaxSec"])
    by_index = {m.get("index"): m for m in matches or []}
    plans, unused_units = [], []
    while pool:
        by = {}
        for u in pool:
            by.setdefault(u["match"], []).append(u)
        free = {k: sum(u["seconds"] for u in us if not u["elsewhere"]) for k, us in by.items()}
        mid = min(by, key=lambda k: (-free[k], -sum(u["seconds"] for u in by[k]), str(k)))
        room, want = hi - hook_room, tmin - hook_room
        mine = by[mid]
        cand = [u for u in mine if not u["elsewhere"]]
        if _length([p for u in cand for p in u["pieces"]]) < want:
            cand = mine
        body, total = [], 0.0
        for u in cand:  # time order
            if not body or total + u["seconds"] <= room:
                body.append(u)
                total += u["seconds"]
        tops = []
        if total < want:
            for u in sorted((u for u in pool if u["match"] != mid), key=lambda u: (u["elsewhere"], _unit_order(u))):
                if total >= want:
                    break
                if total + u["seconds"] <= room:
                    tops.append(u)
                    total += u["seconds"]
            tops.sort(key=lambda u: u["start"])
        for u in body + tops:
            pool.remove(u)
        mt = by_index.get(mid)
        result = None
        # the result screen once per match: on the montage that holds the match's last kills (its story's end)
        if not tops and mt and (mt.get("reel") or {}).get("qualifies") and not any(u["match"] == mid for u in pool):
            r = _result_piece(mt, cfg, duration)
            if r:  # never before the last kill piece (it may overlap it)
                r = dict(r, start=max(r["start"], body[-1]["pieces"][-1]["end"]))
            if r and r["end"] > r["start"] and total + hook_room + (r["end"] - r["start"]) <= cap:
                result = r
        if total + (result["end"] - result["start"] if result else 0.0) < lo - hook_room:
            unused_units += body + tops  # too short even with the opening: these kills stay for other videos
            break
        plans.append({"match": mid, "body": body, "tops": tops, "result": result})
    unused_units += pool
    # part 1: the openings, best montage first; a moment opens one montage only
    window = float(st["windowSec"])
    lead, tail, n_cuts = float(st["hookLeadSec"]), float(st["hookTailSec"]), int(st["hookCuts"])
    spare = [(u, t) for u in unused_units for t in u["peaks"]]
    taken = set()
    out = []
    for pl in sorted(plans, key=lambda p: -sum(u["score"] for u in p["body"] + p["tops"])):
        own = [(u, t) for u in pl["body"] + pl["tops"] for t in u["peaks"]]
        moments = sorted(own + [x for x in spare if x[1] not in taken], key=lambda x: (-_strength(x[0], x[1], window), x[1]))
        hook = []
        for u, t in moments:
            if len(hook) == n_cuts:
                break
            if any(abs(t - h["at"]) < lead + tail for h in hook):
                continue
            a, b = u["span"]  # inside the moment's own match gameplay: never a result screen
            r = rank._cut_deaths(max(0.0, a, t - lead), min(t + tail, b, float(duration)), t, deaths, ranking)
            if r and r[1] > t:
                hook.append({"start": round(r[0], 3), "end": round(r[1], 3), "kills": 0, "hook": True, "teaser": True, "at": t})
        taken.update(h["at"] for h in hook)
        units = pl["body"] + pl["tops"]
        hook_sec = round(_length(hook), 3)
        pieces = [{k: v for k, v in h.items() if k != "at"} for h in hook] + [p for u in units for p in u["pieces"]]
        if pl["result"]:
            pieces.append(pl["result"])
        sk = sum(u["kills"] for u in units if u["streak"])
        nk = sum(u["kills"] for u in units)
        mt = by_index.get(pl["match"]) or {}
        out.append({"pieces": pieces, "seconds": round(_length(pieces), 3),
                    "peaks": sorted(k for u in units for k in u["peaks"]),
                    "medals": sorted((md for u in units for md in u["medals"]), key=lambda x: x["t"]),
                    "score": round(sum(u["score"] for u in units), 3),
                    "labels": [lb for u in units for lb in u["labels"]],
                    "kills": nk, "streakKills": sk, "singleKills": nk - sk,
                    "streaks": sum(1 for u in units if u["streak"]),
                    "story": {"match": pl["match"], "mode": mt.get("mode"), "result": mt.get("result") if pl["result"] else None,
                              "topUps": sorted({u["match"] for u in pl["tops"]}, key=str), "hookSec": hook_sec,
                              "titleAt": hook_sec, "hookMoments": [h["at"] for h in hook],
                              "usedElsewhere": sum(1 for u in units if u["elsewhere"])}})
    return sorted(out, key=lambda m: (-m["score"], -m["kills"]))


def crossfade_sec(pieces, transition):
    """RP1: the overlap of each join in seconds, or 0.0 for a hard cut. transition: {"xfade": ffmpeg kind, "ms"} or
    None/cut. Never more than half the shortest piece (xfade needs the overlap inside both pieces)."""
    if not transition or not transition.get("xfade") or len(pieces) < 2:
        return 0.0
    shortest = min(p["end"] - p["start"] for p in pieces)
    return round(min(float(transition["ms"]) / 1000.0, shortest / 2.0), 3)


def _ramp_video(p):
    """RS2 speed-ramp (D412): the piece's picture times remapped (slow from at for sec at factor, then catch-up fast
    until the piece is back on its own clock: the piece keeps its length)."""
    r = p.get("ramp")
    if not r:
        return ""
    a, b, c, f, g = r["at"], r["at"] + r["sec"], r["catchUpEnd"], r["factor"], r["catchUp"]
    return (f",setpts='if(lt(T,{a:.4f}),T,if(lt(T,{b:.4f}),{a:.4f}+(T-{a:.4f})/{f:.4f},"
            f"if(lt(T,{c:.4f}),{a:.4f}+({b - a:.4f})/{f:.4f}+(T-{b:.4f})/{g:.4f},T)))/TB'")


def _ramp_audio(p, i, k, tail, inp=None):
    """The piece's sound through the same ramp: kept in sync (atempo on each part) or muted over the ramp. -> filter
    lines writing [a{i}_{k}] (tail = the fades after it)."""
    r = p["ramp"]
    a, b, c = r["at"], r["at"] + r["sec"], r["catchUpEnd"]
    src = f"[{i if inp is None else inp}:a:{k}]aresample=48000,asetpts=PTS-STARTPTS"
    if r.get("audio") == "mute":  # same length in and out: silent from at to the catch-up end
        return [f"{src},volume=0:enable='between(t,{a:.4f},{c:.4f})',{tail}[a{i}_{k}]"]
    n = f"r{i}_{k}"
    return [f"{src},asplit=4[{n}a][{n}b][{n}c][{n}d]",
            f"[{n}a]atrim=0:{a:.4f},asetpts=PTS-STARTPTS[{n}0]",
            f"[{n}b]atrim={a:.4f}:{b:.4f},asetpts=PTS-STARTPTS,atempo={r['factor']:.4f}[{n}1]",
            f"[{n}c]atrim={b:.4f}:{c:.4f},asetpts=PTS-STARTPTS,atempo={r['catchUp']:.4f}[{n}2]",
            f"[{n}d]atrim={c:.4f},asetpts=PTS-STARTPTS[{n}3]",
            f"[{n}0][{n}1][{n}2][{n}3]concat=n=4:v=0:a=1,{tail}[a{i}_{k}]"]


def _out_sec(p):
    """BD3: a piece's length on the reel (its source span, or outFrames at 60 fps, or the span over its speed)."""
    if p.get("outFrames"):
        return int(p["outFrames"]) / 60.0
    return (p["end"] - p["start"]) / float(p.get("speed") or 1.0)


def _speed_video(p):
    s = float(p.get("speed") or 1.0)
    return "" if s == 1.0 else f",setpts=PTS/{s:.6f}"


def _frames_video(p):
    """BD3: exactly outFrames frames (a short source is held on its last frame, never shortened)."""
    n = p.get("outFrames")
    return f",tpad=stop_mode=clone:stop=4,trim=end_frame={int(n)},setpts=PTS-STARTPTS" if n else ""


def _speed_audio(p):
    s = float(p.get("speed") or 1.0)
    return [] if s == 1.0 else [f"atempo={s:.6f}"]


def _game_audio(p):
    """BD3: the game sound at its duck gain except the keep windows (gunshot/kill cut-outs), then cut to the piece's
    exact length. -> filters placed before the fades."""
    out = []
    n = p.get("outFrames")
    if n:
        d = int(n) / 60.0
        out += [f"apad=whole_dur={d:.6f}", f"atrim=end={d:.6f}"]
    g = p.get("game")
    if g:
        keep = "+".join(f"between(t,{a:.4f},{b:.4f})" for a, b in g.get("keep") or [])
        out.append(f"volume='if({keep or 0},1,{float(g['gain']):.4f})':eval=frame")
    return out


def zoom_expr(z):
    """RS2 zoom-pulse (D412): the zoompan zoom expression for pulses at z["times"] (reel seconds): up over inSec on a
    quarter sine, back over outSec on a quarter cosine, peak z["scale"]."""
    s, ti, to = float(z["scale"]), float(z["inSec"]), float(z["outSec"])
    terms = [f"between(it,{t - ti:.3f},{t:.3f})*sin(PI/2*(it-{t - ti:.3f})/{ti:.3f})"
             f"+gt(it,{t:.3f})*lte(it,{t + to:.3f})*cos(PI/2*(it-{t:.3f})/{to:.3f})" for t in z["times"]]
    return f"1+{s - 1:.4f}*min(1,{'+'.join(terms)})" if terms else "1"


def fit_chain(inp, ow, oh, layout, i):
    """A piece's picture framed into the ow x oh frame -> (filter lines placed before, the chain's head). layout (BD7):
    the V clips' layout graph (clip_render.layout_chain) writing [vl{i}]; else scale to fit and pad. The head is
    followed directly by the next filter (setpts...). D476: the smooth slow-motion pre-pass frames its span with the
    same chain, so the spliced frames match the rest of the piece."""
    if layout:
        import clip_render as rnd  # noqa: PLC0415
        return ([rnd.layout_chain(layout["layout"], int(layout["iw"]), int(layout["ih"]), ow, oh, inp, f"[vl{i}]",
                                  f"p{i}")], f"[vl{i}]")
    return [], (f"{inp}scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos,"
                f"pad={ow}:{oh}:(ow-iw)/2:(oh-ih)/2,setsar=1,")


def _smooth_splice(i, p, sm, k):
    """D476: piece i's picture with its slowed span replaced by the smooth file (input k, exactly n1 - n0 frames at
    60 fps): today's frames [0, n0), the smooth frames, today's frames from n1 on ("tail"). -> filter lines writing
    [v{i}]. A piece slowed whole (n0 0, no tail) is the smooth file alone."""
    lines, segs = [], []
    heads = []
    need = (1 if sm["n0"] > 0 else 0) + (1 if sm.get("tail") else 0)
    if need == 2:
        lines.append(f"[vq{i}]split=2[vqa{i}][vqb{i}]")
        heads = [f"[vqa{i}]", f"[vqb{i}]"]
    elif need == 1:
        heads = [f"[vq{i}]"]
    if sm["n0"] > 0:
        lines.append(f"{heads.pop(0)}trim=end_frame={int(sm['n0'])},setpts=PTS-STARTPTS[vsa{i}]")
        segs.append(f"[vsa{i}]")
    lines.append(f"[{k}:v]setpts=N/(60*TB),fps=60,format=yuv420p,setsar=1,"
                 f"trim=end_frame={int(sm['n1']) - int(sm['n0'])},setpts=PTS-STARTPTS[vsb{i}]")
    segs.append(f"[vsb{i}]")
    if sm.get("tail"):
        lines.append(f"{heads.pop(0)}trim=start_frame={int(sm['n1'])},setpts=PTS-STARTPTS[vsc{i}]")
        segs.append(f"[vsc{i}]")
    # 2026-12-06 (every montage with a smooth span failed): concat hands out time base 1/1000000, every other piece's
    # chain ends at 1/60 (fps=60), and xfade (the montage's joins) refuses inputs whose time bases differ ("First input
    # link main timebase (1/1000000) do not match ..."): the graph never started and ffmpeg wrote nothing. settb puts
    # the spliced piece back on 1/60 (each frame keeps its slot: its time stamps are whole 1/60 s steps).
    lines.append("".join(segs) + f"concat=n={len(segs)}:v=1:a=0,settb=1/60,setpts=PTS-STARTPTS{_frames_video(p)}[v{i}]")
    return lines


def overlay_input_filter(title):
    """The filter chain of a 3D title's PNG sequence input (60 fps) -> on the output timeline from overlayFrom.
    D514 (reel 3D names): overlayLoops [[index, extra], ...] repeats sequence frame `index` `extra` more times (a held
    name is one PNG, not hundreds); applied from the highest index down, so each index still names the sequence's own
    frame. The frames are then stamped one output frame apart (N), from overlayFrom."""
    f0 = int(title["overlayFrom"])
    loops = sorted(((int(i), int(n)) for i, n in title.get("overlayLoops") or [] if int(n) > 0), reverse=True)
    if not loops:
        return f"format=rgba,setpts=PTS-STARTPTS+{f0}/(60*TB)"
    held = ",".join(f"loop=loop={n}:size=1:start={i}" for i, n in loops)
    return f"format=rgba,{held},setpts=N/(60*TB)+{f0}/(60*TB)"


def overlay_at(title):
    """'x=..:y=..:' of a 3D title overlay drawn in a box smaller than the frame (D514 overlayX/overlayY), else ''."""
    if title.get("overlayX") is None and title.get("overlayY") is None:
        return ""
    return f"x={int(title.get('overlayX') or 0)}:y={int(title.get('overlayY') or 0)}:"


def render_argv(ffmpeg, src, pieces, frame, encoder_args, audio_args, fade_ms, out_name, threads=4, audio_tracks=1, max_sec=None,
                captions=None, fontsdir=None, transition=None, thumbnail=None, title=None, music=None, zoom=None, lut=None,
                fx=None, layout=None, gain_db=None, grade=None, container="mp4", realism=None, smooth=None,
                sprites=None, edge_fade=(True, True), split=None):
    """One ffmpeg run: each piece is its own input (-ss/-t, exact because it is re-encoded), scaled into the frame,
    audio faded in and out by fade_ms (no pop at a hard cut), then concatenated. Every audio track of the source
    (audio_tracks) is kept as its own track, in source order (track 1 = the studio mix); none is dropped or remixed.
    captions (ED2, D353): a bare ASS file name in the working folder, burned over the joined picture with libass;
    fontsdir: a bare folder name next to it holding the caption font (no system font, no path escaping).
    audio_tracks=0: a source without audio renders picture only (no audio filters, maps or audio encoder).
    transition (RP1): {"xfade", "ms"} cross-fades each join (see crossfade_sec); None = hard cut.
    thumbnail (RP6): a bare PNG name in the working folder shown as the reel's first frame (one frame, 1/60 s); the
    sound starts one frame later.
    title (FX2, D411; replaces the RP4 card over blur): reel_title.prepare() dict {ass, fontsdir}; the name display
    burned over the joined picture with libass (the picture itself is never blurred or darkened; sound untouched).
    D476 track D: title may also carry "overlay" (a wd-relative PNG sequence pattern, straight-alpha RGBA, from
    beatdrop_title3d.compose) and "overlayFrom" (its first output frame): laid over the joined picture before the ASS
    burn; "ass" may then be absent (nothing left for libass). D514 (reel 3D names, reel_name3d): "overlayX"/"overlayY"
    place a sequence smaller than the frame; "overlayLoops" holds frames (overlay_input_filter).
    music (RP3/FX4): {"file"?, "duck"?, "sfx"?}; the bed WAV "file" (as long as the reel, level and fades applied) is
    mixed under audio track 1 (the studio mix) with a sidechain duck keyed by that track; the FX3 join sound effects
    WAV "sfx" is mixed into track 1 as it is; the other tracks are untouched. All in this one run: audio is encoded
    once. transition (FX3) may carry "joins": one xfade kind per join (reel_transition.plan_set).
    RS2/RS4 (D412): a piece may carry "ramp" {at, sec, factor, catchUp, catchUpEnd, audio: sync|mute} (speed-ramp: the
    piece keeps its length, so every timeline above stays right); zoom {times, scale, inSec, outSec} (zoom-pulse, a
    zoompan over the joined picture); lut: a bare .cube name in the working folder applied once (lut3d) to the joined
    picture. Neither touches the sound's encode: still one audio encode.
    BD3 (D415, BeatDrop): a piece may carry "speed" (0.5-2, constant: picture setpts, sound atempo), "outFrames" (the
    piece is exactly that many output frames: padded by its last frame and trimmed, so beat-locked joins never drift)
    and "game" {gain, keep: [[a, b]]} (the game sound at gain except the keep windows, piece output seconds: the
    gunshot and kill cut-outs). music "duck": None mixes the bed without the sidechain duck (BeatDrop ducks the game
    instead). fx: a filter graph fragment from beatdrop_fx.graph() reading [fxin] and writing [fxout], run once on the
    joined picture after zoom and lut. Pieces and calls without these keys render exactly as before.
    layout (BD7, D418): {"layout" (a data/clip/layouts.json entry), "iw", "ih" (the source size)} frames each piece
    with clip_render.layout_chain (the V clips' own crop/fill/stack/canvas graphs) instead of the fit-and-pad scale;
    None = as before.
    gain_db (D440, clip_loudness.py): one fixed gain on audio track 1 (the studio mix, with its music and join sounds)
    ahead of the true-peak limiter, which a track without music then gets too; None = as before. Still one audio
    encode.
    realism (RL4, D445): a clip_realism.filter_graph fragment ([rin] -> [rout]) run once on the joined picture after the
    zoom and before the BeatDrop effects; the caller leaves lut out when it is set (the look replaces the style colour).
    Picture only: the sound is untouched.
    smooth (D476, clip_slowmo.smooth_prepare): [{"piece", "file", "n0", "n1", "tail"}] the slowed spans made smooth
    (motion-interpolated, shutter blur) by the pre-pass; each file is one more input (after all others) spliced over
    output frames [n0, n1) of its piece. The sound is untouched (the ramp's atempo as before). None or [] = as before:
    every piece without a span builds exactly today's chain.
    sprites (D479, beatdrop_killfx.prepare): [{"pattern" (wd-relative PNG sequence, straight-alpha RGBA, from 1),
    "from" (output frame), "x", "y" (top-left px), "opacity"}] the kill particles and smoke, each one more input laid
    over the joined picture after the BeatDrop effects and before the title; outside its frames the picture passes
    untouched. None or [] = as before.
    edge_fade (long video batch joins, 2026-12-10): (fade the first piece's sound in, fade the last piece's sound out).
    A batch whose start or end is cross-faded into the next batch leaves that edge unfaded, as a join inside a batch
    does (a fade there would dip the sound under the cross fade). (True, True) = as before.
    split (2026-12-10): {"frames" N, "head" H, "tail" T, "headOut", "tailOut", "lossless" (output args)}: the output
    is made exactly N frames long (the last frame held or the end cut; the sound padded or cut to N * 800 samples)
    and cut in three: out_name gets frames [H, N - T) with encoder_args and audio_args, headOut the first H frames and
    tailOut the last T frames with the lossless args (each only when its count is over 0). The long video cross-fades
    a batch's tail into the next batch's head in a short separate render, so the picture is still encoded once.
    None = as before."""
    ow, oh = int(frame["width"]), int(frame["height"])
    smooth_by = {int(s["piece"]): s for s in (smooth or [])}
    vol = f"volume={float(gain_db):.2f}dB," if gain_db is not None else ""
    # Astra review: latency=1 removes the 20 ms look-ahead delay. Without it the sound lands 20 ms late and loses its
    # last 20 ms, a gap at every long-video batch join (measured on an impulse, ffmpeg 8.1, 2026-11-23).
    limit = (f"aresample=192000,alimiter=limit={LIMIT_LINEAR}:level=disabled:attack=20:release=400:asc=1:latency=1,"
             "aresample=48000")
    fd = fade_ms / 1000.0
    argv = [ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", str(threads), "-filter_threads", "2"]
    # R1 phase 6b (D455): each piece's picture and its sound are separate inputs (-an / -vn). With one input per piece
    # for both, the sound joins ran ahead of the picture and every piece's decoder filled memory with picture frames
    # nobody had asked for yet: a 73-piece BeatDrop test render passed 19 GB (one input per piece: 0.75 GB peak, same
    # output). Sound input of piece i: n + i; extra inputs (thumbnail, music) after both sets.
    n_in = len(pieces)
    for p in pieces:
        argv += (["-an"] if audio_tracks else []) + ["-ss", f"{p['start']:.3f}", "-t", f"{p['end'] - p['start']:.3f}",
                 "-i", src]
    if audio_tracks:
        for p in pieces:
            argv += ["-vn", "-ss", f"{p['start']:.3f}", "-t", f"{p['end'] - p['start']:.3f}", "-i", src]
    extra = n_in * (2 if audio_tracks else 1)
    parts = []
    xd = crossfade_sec(pieces, transition)
    for i, p in enumerate(pieces):
        d = _out_sec(p)
        pre, fit = fit_chain(f"[{i}:v]", ow, oh, layout, i)
        sm = smooth_by.get(i)
        if sm is None or sm["n0"] > 0 or sm.get("tail"):  # D476: a piece slowed whole reads its smooth file only
            parts += pre
        if sm is None:
            parts.append(f"{fit}setpts=PTS-STARTPTS{_speed_video(p)}{_ramp_video(p)},fps=60,"
                         f"format=yuv420p,setpts=PTS-STARTPTS{_frames_video(p)}[v{i}]")
        elif sm["n0"] > 0 or sm.get("tail"):  # D476: today's frames around the slowed span; the span is spliced in
            parts.append(f"{fit}setpts=PTS-STARTPTS{_speed_video(p)}{_ramp_video(p)},fps=60,"
                         f"format=yuv420p,setpts=PTS-STARTPTS[vq{i}]")
        # hard cut: every piece fades in and out (no pop); crossfade: only the reel's own start and end (the joins
        # are the acrossfade)
        af = ["aresample=48000", "asetpts=PTS-STARTPTS"] + _speed_audio(p)
        fades = _game_audio(p)
        if (i == 0 and edge_fade[0]) or (i > 0 and not xd):
            fades.append(f"afade=t=in:d={fd:.3f}")
        if (i == len(pieces) - 1 and edge_fade[1]) or (i < len(pieces) - 1 and not xd):
            fades.append(f"afade=t=out:st={max(0.0, d - fd):.3f}:d={fd:.3f}")
        for k in range(audio_tracks):
            if p.get("ramp"):
                parts += _ramp_audio(p, i, k, ",".join(fades or ["anull"]), inp=n_in + i)
            else:
                parts.append(f"[{n_in + i}:a:{k}]{','.join(af + fades)}[a{i}_{k}]")
    vlast = "[vcat]" if captions or thumbnail else "[vout]"
    vfinal = vlast
    if title:
        vlast = "[vjoin]"
    post = []  # RS4: zoom pulses and the style's colour, once, on the joined picture
    if zoom and zoom.get("times"):
        post.append(f"zoompan=z='{zoom_expr(zoom)}':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={ow}x{oh}:fps=60")
    if lut:
        post.append(f"lut3d=file={lut}:interp=tetrahedral")
    if grade:
        post.append(f"colorbalance=bs={float(grade['blueShadows']):g}:rm={float(grade['redMidtones']):g}:"
                    f"gh={float(grade['greenHighlights']):g}:pl=1")
    if post:  # Astra review: lut3d and colorbalance work in RGB; the encoder must still get 4:2:0 (players, concat)
        post.append("format=yuv420p")
    vgraded = vlast
    sprites = list(sprites or [])
    if post or fx or realism or sprites:
        vlast = "[vgr]"
    alast = "ab" if thumbnail else "aout"  # RP6: the sound is delayed by the thumbnail frame
    # Codex BD7a: a BeatDrop bed (duck None: it is the montage's own sound) over a source without sound (a silent V
    # recording) is the one audio track, alone; other music over a silent source stays picture only, as before
    bed_only = music if (not audio_tracks and music and music.get("file") and music.get("duck") is None) else None
    music = music if audio_tracks else None

    def aj(k):  # the joined track k; track 1 goes through the RP3 music mix (or D440 the gain and limiter) first
        if k == 0 and music:
            return "[amus0]"
        return "[aloud0]" if k == 0 and vol else f"[{alast}{k}]"
    if xd:  # RP1: each join overlaps the pieces by xd seconds (picture xfade, audio acrossfade per track)
        n, acc = len(pieces), 0.0
        for i in range(1, n):
            acc += pieces[i - 1]["end"] - pieces[i - 1]["start"]
            vin = "[v0]" if i == 1 else f"[vx{i - 1}]"
            vout = vlast if i == n - 1 else f"[vx{i}]"
            kind = (transition.get("joins") or [])[i - 1] if transition.get("joins") else transition["xfade"]  # FX3
            parts.append(f"{vin}[v{i}]xfade=transition={kind}:duration={xd:.3f}:offset={acc - i * xd:.3f}{vout}")
            for k in range(audio_tracks):
                ain = f"[a0_{k}]" if i == 1 else f"[ax{i - 1}_{k}]"
                aout = aj(k) if i == n - 1 else f"[ax{i}_{k}]"
                parts.append(f"{ain}[a{i}_{k}]acrossfade=d={xd:.3f}:c1=tri:c2=tri{aout}")
    else:
        ins = "".join(f"[v{i}]" + "".join(f"[a{i}_{k}]" for k in range(audio_tracks)) for i in range(len(pieces)))
        outs = vlast + "".join(aj(k) for k in range(audio_tracks))
        parts.append(ins + f"concat=n={len(pieces)}:v=1:a={audio_tracks}{outs}")
    stages = []  # on the joined picture, in this order: zoom/LUT/grade chain, RL4 realism look, BD4 effects
    if post:
        stages.append(lambda i, o: f"{i}{','.join(post)}{o}")
    if realism:  # RL4 (D445): clip_realism.filter_graph fragment, [rin] -> [rout]
        stages.append(lambda i, o: realism.replace("[rin]", i).replace("[rout]", o))
    if fx:  # BD4 (D415): the BeatDrop effects, once, on the graded picture
        stages.append(lambda i, o: fx.replace("[fxin]", i).replace("[fxout]", o))
    cur = "[vgr]"
    for k, st in enumerate(stages):
        last = vgraded if not sprites else "[vspr0]"
        nxt = last if k == len(stages) - 1 else ("[vpost]" if k == 0 else f"[vst{k}]")
        parts.append(st(cur, nxt))
        cur = nxt
    for j, sp in enumerate(sprites):  # D479: the kill particles and smoke, in time order, over the effects
        nxt = vgraded if j == len(sprites) - 1 else f"[vspr{j + 1}]"
        parts.append(f"{cur}[spin{j}]overlay=x={int(sp['x'])}:y={int(sp['y'])}:eof_action=pass:format=auto{nxt}")
        cur = nxt
    if title and title.get("overlay"):
        # D476 track D: the 3D title, a straight-alpha PNG sequence (wd-relative pattern; its input is added after
        # the thumbnail and music inputs, below) laid over the joined picture from output frame overlayFrom; before
        # and after it the picture passes untouched (eof_action=pass); then the ASS file (the hero name), if any
        tout = "[vt3d]" if title.get("ass") else vfinal
        parts.append(f"[vjoin][t3d]overlay={overlay_at(title)}eof_action=pass:format=auto{tout}")
        if title.get("ass"):
            parts.append(f"[vt3d]subtitles={title['ass']}:fontsdir={title['fontsdir']}{vfinal}")
    elif title:  # FX2 (D411): the name display, an ASS file burned by libass over the joined picture (never blurred)
        parts.append(f"[vjoin]subtitles={title['ass']}:fontsdir={title['fontsdir']}{vfinal}")
    if captions:
        parts.append(f"[vcat]subtitles={captions}" + (f":fontsdir={fontsdir}" if fontsdir else "")
                     + ("[vcap]" if thumbnail else "[vout]"))
    if thumbnail:  # RP6 (D366): one still frame in front of the reel (after the captions, so none lands on it)
        ti = extra
        argv += ["-loop", "1", "-framerate", "60", "-t", f"{1 / 60:.6f}", "-i", thumbnail]
        parts.append(f"[{ti}:v]scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos,"
                     f"pad={ow}:{oh}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=60,format=yuv420p,trim=end_frame=1,"
                     f"setpts=PTS-STARTPTS[vth]")
        parts.append(f"[vth]{'[vcap]' if captions else '[vcat]'}concat=n=2:v=1:a=0[vout]")
        for k in range(audio_tracks):  # 800 samples at 48 kHz = one frame at 60 fps
            parts.append(f"[ab{k}]adelay=delays=800S:all=1[aout{k}]")
    if music:  # RP3/FX4: the bed under the studio mix, ducked by it; FX3: the join sound effects on top, not ducked
        mi = extra + (1 if thumbnail else 0)
        mixin = ["[amus0]"]
        if music.get("file"):
            dk = music["duck"]
            trim = ""
            if music.get("loopFrames"):
                # The scene-music WAV is 48 kHz. Start at the next sample on the joined output timeline.
                start = round(48000 * music["offsetSec"]) % music["loopFrames"]
                end = start + round(48000 * music["durationSec"])
                argv += ["-stream_loop", "-1", "-t", f"{end / 48000 + 0.01:.6f}"]
                trim = (f"atrim=start_sample={start}:end_sample={end},asetpts=PTS-STARTPTS,"
                        f"volume={float(music['gainDb']):.2f}dB,")
            argv += ["-i", music["file"]]
            parts.append(f"[{mi}:a]{trim}aresample=48000[mbed]")
            if dk is None:  # BD3 (D415): the game is ducked under the bed per piece; the bed is not ducked
                mixin = ["[amus0]", "[mbed]"]
            else:
                parts.append("[amus0]asplit=2[mgame][mkey]")
                parts.append(f"[mbed][mkey]sidechaincompress=threshold={float(dk['threshold']):g}:ratio={float(dk['ratio']):g}:"
                             f"attack={float(dk['attackMs']):g}:release={float(dk['releaseMs']):g}[mduck]")
                mixin = ["[mgame]", "[mduck]"]
            mi += 1
        if music.get("sfx"):
            argv += ["-i", music["sfx"]]
            parts.append(f"[{mi}:a]aresample=48000[msfx]")
            mixin.append("[msfx]")
        # Codex review: game + music + join sounds can peak together; summed as they are (the game keeps its level), then one limiter under
        # -4 dBFS (AAC can add ~2 dB on harsh peaks; a slow release keeps the limiter from adding distortion), run 4x
        # oversampled so it catches true (between-sample) peaks:
        # the AAC encode stays under -1 dBTP. Still one audio encode.
        parts.append(f"{''.join(mixin)}amix=inputs={len(mixin)}:duration=first:normalize=0,{vol}{limit}[{alast}0]")
    elif vol and audio_tracks:  # D440: no music, but the gain and the same limiter on track 1
        parts.append(f"[aloud0]{vol}{limit}[{alast}0]")
    if bed_only:
        mi = extra + (1 if thumbnail else 0)
        argv += ["-i", bed_only["file"]]
        ins = [f"[{mi}:a]aresample=48000[mbed]"]
        mixin = ["[mbed]"]
        if bed_only.get("sfx"):
            argv += ["-i", bed_only["sfx"]]
            ins.append(f"[{mi + 1}:a]aresample=48000[msfx]")
            mixin.append("[msfx]")
        parts += ins
        parts.append(f"{''.join(mixin)}amix=inputs={len(mixin)}:duration=first:normalize=0,{vol}{limit}"
                     + (",adelay=delays=800S:all=1" if thumbnail else "") + "[aout0]")
    n_audio = audio_tracks or (1 if bed_only else 0)
    if title and title.get("overlay"):  # D476 track D: the 3D title's PNG sequence input
        k = sum(1 for x in argv if x == "-i")
        argv += ["-framerate", "60", "-start_number", "0", "-i", title["overlay"]]
        parts.append(f"[{k}:v]{overlay_input_filter(title)}[t3d]")
    for j, sp in enumerate(sprites):  # D479: each kill effect sequence is one more input
        k = sum(1 for x in argv if x == "-i")
        argv += ["-framerate", "60", "-start_number", "1", "-i", sp["pattern"]]
        parts.append(f"[{k}:v]format=rgba,colorchannelmixer=aa={float(sp['opacity']):.3f},"
                     f"setpts=PTS-STARTPTS+{int(sp['from'])}/(60*TB)[spin{j}]")
    for i in sorted(smooth_by):  # D476: each smooth span file is one more input, after every other one
        k = sum(1 for x in argv if x == "-i")
        argv += ["-i", smooth_by[i]["file"]]
        parts += _smooth_splice(i, pieces[i], smooth_by[i], k)
    # 2026-11-24 triage: the fx and subtitle filters after the graded picture can hand the encoder 4:4:4 (the long
    # video came out yuv444p, which many players and the concat step do not take); the very last step is always 4:2:0
    parts = [p.replace("[vout]", "[vfin]") for p in parts]
    parts.append("[vfin]format=yuv420p[vout]")
    vmap, amap, more = "[vout]", [f"[aout{k}]" for k in range(n_audio)], []
    if split:  # 2026-12-10: exactly N frames, cut into body (out_name), head and tail (lossless, for the batch joins)
        n, h, t = int(split["frames"]), int(split["head"]), int(split["tail"])
        cuts = [("b", h, n - t, None)] + ([("h", 0, h, split["headOut"])] if h else []) \
            + ([("t", n - t, n, split["tailOut"])] if t else [])
        parts.append(f"[vout]tpad=stop=-1:stop_mode=clone,trim=end_frame={n},setpts=PTS-STARTPTS,split={len(cuts)}"
                     + "".join(f"[spl{c}]" for c, *_ in cuts))
        parts += [f"[spl{c}]trim=start_frame={a}:end_frame={b},setpts=PTS-STARTPTS[cut{c}]" for c, a, b, _ in cuts]
        for k in range(n_audio):
            parts.append(f"[aout{k}]apad,atrim=end_sample={n * SAMPLES_PER_FRAME},asplit={len(cuts)}"
                         + "".join(f"[aspl{c}{k}]" for c, *_ in cuts))
            parts += [f"[aspl{c}{k}]atrim=start_sample={a * SAMPLES_PER_FRAME}:end_sample={b * SAMPLES_PER_FRAME},"
                      f"asetpts=PTS-STARTPTS[acut{c}{k}]" for c, a, b, _ in cuts]
        vmap, amap = "[cutb]", [f"[acutb{k}]" for k in range(n_audio)]
        for c, _, _, name in cuts[1:]:
            more += ["-map", f"[cut{c}]", *[x for k in range(n_audio) for x in ("-map", f"[acut{c}{k}]")],
                     *split["lossless"], name]
    maps = ["-map", vmap] + [x for a in amap for x in ("-map", a)]
    # CL1 (D350): nothing here adds time (no pad or hold; a crossfade only shortens: each join overlaps by xd); the fps
    # filter can round a piece by up to one frame, so the output is also cut at the type's maximum.
    cap = ["-t", f"{float(max_sec):.3f}"] if max_sec else []
    argv += ["-filter_complex", ";".join(parts), *maps, *encoder_args, *(audio_args if n_audio else ["-an"]), *cap,
             "-movflags", "+faststart", "-f", container, out_name, *more]  # container: "mov" for PCM parts (long video)
    return argv


SAMPLES_PER_FRAME = 800  # 48 kHz sound at 60 fps


def join_argv(ffmpeg, tail, head, frames, kind, encoder_args, audio_args, audio_tracks, out_name, container="mp4"):
    """2026-12-10 long video batch joins: one short render of the cross fade between a batch's last `frames` frames
    (tail, lossless) and the next batch's first `frames` frames (head): picture xfade (kind) and per track the same
    triangular acrossfade as a join inside a batch, exactly `frames` frames and frames * 800 samples long. Both
    inputs are put on a 1/60 time base first (the lossless files store milliseconds)."""
    d = frames / 60.0
    ns = frames * SAMPLES_PER_FRAME
    parts = ["[0:v]settb=1/60,setpts=N[jt]", "[1:v]settb=1/60,setpts=N[jh]",
             f"[jt][jh]xfade=transition={kind}:duration={d:.6f}:offset=0,format=yuv420p,trim=end_frame={int(frames)}[vout]"]
    for k in range(audio_tracks):
        parts += [f"[0:a:{k}]aresample=48000,asetpts=N/SR/TB[jta{k}]", f"[1:a:{k}]aresample=48000,asetpts=N/SR/TB[jha{k}]",
                  f"[jta{k}][jha{k}]acrossfade=ns={ns}:c1=tri:c2=tri,atrim=end_sample={ns}[aout{k}]"]
    maps = ["-map", "[vout]"] + [x for k in range(audio_tracks) for x in ("-map", f"[aout{k}]")]
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-i", tail, "-i", head, "-filter_complex", ";".join(parts), *maps,
            *encoder_args, *(audio_args if audio_tracks else ["-an"]), "-movflags", "+faststart", "-f", container,
            out_name]


def _round_edges(mt):
    """Round boundaries of a match as match_gate.segment counts roundKills: start, each round banner's end, the
    first end-screen hit."""
    end = mt.get("endScreenAt")
    end = float(end if end is not None else mt["end"])
    return [float(mt["start"])] + [float(r["tEnd"]) for r in mt.get("rounds") or []] + [end]


def match_reels(hits, ranking, cfg, matches, duration=None):
    """Match highlights (D237 pieces, D315 selection): for each match of `matches` (match_gate.segment) whose
    `reel` decision (match_gate.reel_decide) qualifies, every own kill of that match (the kill rule of step 1, streak
    or not), each [kill - preSec, kill + postSec] cut before a death, plus the result screen; no 60 s cap. Kills
    count from the match start to its result screen (the signalled W1 box, else the first end-screen hit). A
    qualifying match with no own kill gives no reel (m["reel"]["noReel"] says so). Pieces end at `duration` (the
    shorter of the H and V recordings) when it is given. D326: the kills are the match's counted own kills
    (m["ownKillTimes"]: the kill feed, and in BR the HUD counter's rises, match_gate.segment; or only the rounds in
    m["reel"]["pieceRounds"], each piece clipped to its round); the death detectors of ranking.json (KILLCAM,
    spectating) cut every piece. 2026-12-10 (user-approved): a medal alone is never a kill; the result piece lasts at
    most cfg resultMaxSec; a match with fewer than cfg minReelKills own kills gives no reel."""
    hit_kills, medals = _kill_events(hits, ranking, cfg)
    deaths = rank.death_spans(hits, ranking)
    out = []
    for mt in matches:
        dec = mt.get("reel") or {}
        if not dec.get("qualifies"):
            continue
        t = mt.get("resultAt")
        t = float(t if t is not None else mt.get("endScreenAt", mt["end"]))
        start = float(mt["start"])
        # D326: the match's counted own kills (match_gate.segment: the feed of the match's HUD family, nothing read
        # while spectating), not every signalled kill-feed hit: on the 2026-11-09 practice the BR feed read the
        # own name in a weapon's custom name on the MP loadout panel (pre-round and while dead), and those pieces
        # showed loadout swaps, round intros and a spectated teammate. Runs without counted times use the hits.
        own = mt.get("ownKillTimes")
        kills = [float(k) for k in own] if isinstance(own, list) else list(hit_kills)
        # 2026-12-10 (user-approved fix): a medal alone is never a kill (it was its own kill when no counted kill came
        # before it; false BR medals then made the pieces of the 2026-12-09 BR win). Only counted own kills make pieces.
        rounds = dec.get("pieceRounds")
        result_start = t - float(cfg["resultLeadSec"])
        if isinstance(rounds, list) and isinstance(mt.get("roundKillTimes"), list):
            # only the qualifying rounds; each piece stays inside its round (a kill near a round's end shows neither
            # the next round's intro nor the previous round)
            edges, rkt = _round_edges(mt), mt["roundKillTimes"]
            ps, found = [], False
            for i in sorted(set(rounds)):
                if i >= len(rkt) or i + 1 >= len(edges):
                    continue
                a, b = edges[i], edges[i + 1]
                ks = sorted(float(k) for k in rkt[i])
                found = found or bool(ks)
                for p in _pieces(ks, deaths, ranking, cfg):
                    s, e = max(p["start"], a), min(p["end"], b)
                    if e > s:
                        ps.append(dict(p, start=round(s, 3), end=round(e, 3)))
            if len(edges) - 2 not in rounds:  # the result piece shows none of a last round that does not qualify
                result_start = max(result_start, edges[-1])
            if not found:
                dec["noReel"] = "no own kill in the match"
                continue
        else:
            ks = sorted(k for k in kills if start < k <= t)
            if not ks:
                dec["noReel"] = "no own kill in the match"
                continue
            ps = _pieces(ks, deaths, ranking, cfg)
        if duration is not None:
            ps = [dict(p, end=min(p["end"], float(duration))) for p in ps]
        end = float(mt.get("resultEnd") or t) + float(cfg["resultHoldSec"])
        # 2026-12-10 (user-approved fix B): the end screens are a short outro, never the bulk of the reel (the BR win
        # of 2026-12-09 showed 27 s of end screens and lobby after 2 short kills): at most resultMaxSec
        if cfg.get("resultMaxSec") is not None:
            end = min(end, result_start + float(cfg["resultMaxSec"]))
        if duration is not None:
            end = min(end, float(duration))
        ps.append({"start": round(result_start, 3), "end": round(end, 3), "kills": 0})
        ps.sort(key=lambda p: p["start"])
        merged = []
        for p in ps:  # the result piece may overlap the last kill piece
            if merged and p["start"] <= merged[-1]["end"]:
                merged[-1] = dict(merged[-1], end=max(merged[-1]["end"], p["end"]),
                                  kills=merged[-1]["kills"] + p["kills"])
            else:
                merged.append(dict(p))
        n = sum(p["kills"] for p in merged)  # kills whose piece survived the death cuts
        if not n:
            dec["noReel"] = "no own kill outside a death or spectating span"
            continue
        need = int(cfg.get("minReelKills") or 1)
        if n < need:  # 2026-12-10 (user-approved fix B): fewer than 2 real own kills is no won reel
            dec["noReel"] = f"only {n} own kill(s) (a reel needs at least {need})"
            continue
        rules = [r["id"] for r in dec.get("rules", []) if r.get("outcome") == "pass"]
        out.append({"pieces": merged, "seconds": round(_length(merged), 3), "score": float(n),
                    "labels": [mt.get("result") or "MATCH", f"{n} kill(s)"], "matchStart": start, "result": t,
                    "peaks": sorted(set(round(k, 3) for k in kills)),
                    "medals": [{"t": m["t"], "w": m["w"], "label": m.get("label")} for m in medals if start < m["t"] <= end],
                    "match": mt.get("index"), "rules": rules, "kills": n,
                    "pieceRounds": dec.get("pieceRounds")})
    return out


def impact_play_reels(hits, matches, spec, duration=None, sample_sec=1.0, min_sec=None):
    """Impact-play reels (D326, user feedback F4 2026-11-10: "if there was an impact play by the streamer, create it as
    a separate reel with MVP animation, Impact play cam and up to the results page"). spec: match-reels.json
    `impactPlay` (game pack data). For each match whose end was seen and whose end screens hold a signalled
    spec.detector hit (the IMPACT PLAY screen with the profile name on its card, M2 in CODM), one piece: from
    the end of the match-end result banner's span (the MVP animation follows it) when that banner ends no
    more than maxBannerLeadSec before the impact play, else fallbackLeadSec before the impact play; to endHoldSec
    after the last signalled spec.resultsDetector hit (the results page, C2 in CODM) read from the match's first
    end-screen hit to resultsAfterSec after its last, else after the match's last end-screen hit. The result banner's
    span ends one detector sample (sample_sec, 1/fps of the detector pass) after its last read frame: the frames
    sampled at the banner's last read still show it (2026-11-09 practice: read to 2770 s, on screen at 2771.5 s, MVP
    animation at 2772.5 s); the reel starts there, not at a fixed offset (coordinator, 2026-11-10). At most maxSec
    long; a piece shorter than minSec is no reel (min_sec overrides the spec's minSec: CL1 reel-length settings; the
    maximum length is applied afterwards by reel_length.split_reel, which trims around the impact play). Pieces end at `duration` when it is given. m["impactPlay"] records
    the decision. -> [reel] shaped like match_reels (kills 0)."""
    if not spec:
        return []
    det, res = spec["detector"], spec.get("resultsDetector")
    after, max_lead = float(sample_sec), float(spec["maxBannerLeadSec"])
    fallback, hold = float(spec["fallbackLeadSec"]), float(spec["endHoldSec"])
    res_after, max_sec = float(spec["resultsAfterSec"]), float(spec["maxSec"])
    min_sec = float(spec["minSec"] if min_sec is None else min_sec)
    out = []
    for mt in matches:
        if not mt.get("endSeen") or mt.get("endScreenAt") is None:
            continue
        a0, a1 = float(mt["endScreenAt"]), float(mt["end"])
        own = sorted((h for h in hits if h.get("detector") == det and h.get("signal") is True
                      and a0 <= float(h["t"]) <= a1), key=lambda h: float(h["t"]))
        if not own:
            continue
        ip = float(own[0]["t"])
        banner = mt.get("resultEnd")
        if banner is not None and ip - max_lead <= float(banner) <= ip:
            s, how = float(banner) + after, "at the end of the result banner's span"
        else:
            s, how = ip - fallback, "before the impact play (no result banner just before it)"
        ends = [float(h.get("tEnd", h["t"])) for h in hits if res and h.get("detector") == res
                and h.get("signal") is True and a0 <= float(h["t"]) <= a1 + res_after]
        e = (max(ends) if ends else max(a1, float(own[-1].get("tEnd", own[-1]["t"])))) + hold
        s = max(0.0, s)
        e = min(e, s + max_sec)
        if duration is not None:
            e = min(e, float(duration))
        if e - s < min_sec:
            mt["impactPlay"] = {"at": round(ip, 3), "noReel": f"piece {e - s:.1f} s is shorter than {min_sec:g} s"}
            continue
        mt["impactPlay"] = {"at": round(ip, 3), "start": round(s, 3), "end": round(e, 3), "startRule": how,
                            "resultsPage": bool(ends)}
        out.append({"pieces": [{"start": round(s, 3), "end": round(e, 3), "kills": 0}], "seconds": round(e - s, 3),
                    "score": 0.0, "labels": [mt.get("result") or "MATCH", "IMPACT PLAY"],
                    "matchStart": float(mt["start"]), "result": ip, "match": mt.get("index"),
                    "rules": [spec.get("id") or "impact-play"], "kills": 0, "peaks": [round(ip, 3)],
                    "medals": [{"t": round(ip, 3), "w": 1.0, "label": "IMPACT PLAY", "kill": False}]})
    return out
