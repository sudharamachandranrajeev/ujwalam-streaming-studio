# SPDX-License-Identifier: GPL-3.0-or-later
"""F6 post-stream clipper (docs/plan/2026-11-03-f6-clip-pipeline-plan.md). Behind the feature flag `clip-pipeline`
(data/flags.json, off by default): every subcommand exits 3 while the flag is off in the data dir.

  detect      --recording FILE --out DIR [--game codm] [--detector-config F] [--profile F] [--layout F | --project F] [--fps F]
              [--threads 1-64]
              -> DIR/detector-hits.jsonl + DIR/detector-pass.json: the game pack's detectors over the H recording
              (OCR venv; sample rate from data/clip/detector-pass.json; one heavy job at a time)
  candidates  --recording FILE [--markers FILE ...] [--chat-db event-core.db] [--hits FILE] [--record-start ISO]
              [--no-audio] --out DIR
              -> DIR/candidates.json (times, scores, reasons, detectorHits; no chat text, no marker notes, no names)
              Without --hits, DIR/detector-hits.jsonl from `detect` on the same recording is used. Detector hits
              weigh 0 until ranking.json detectorWeightsStatus is "approved": listed and attached, never ranked.
  render      --recording FILE --out DIR [--v-recording FILE] [--layouts a,b,c] [--only c01,c02] [--encoder auto|libopenh264|h264_nvenc]
              [--captions none|whisper-cli|faster-whisper] [--whisper-bin F --whisper-model F] [--language xx]
              -> DIR/clips/<id>/<layout>.mp4 (+ captions.ass), DIR/render.json
  gate        --recording FILE --out DIR [--hits F]
              -> DIR/matches.json: the recording split into matches by their end screens, each kept or skipped by
              settings.json clips.matchGate (match_gate.py, D286 proposed); candidates.json keeps the passing
              candidates and moves the others to `gatedOut`. Uses DIR/detector-hits.jsonl and DIR/match-stats.json
              from `detect`; without them every candidate is kept.
  validate    --out DIR [--no-decode]  -> DIR/report.json; exit 4 when any file fails
  run         [--detect] candidates + gate + render + validate with the same options (--detect runs `detect` first)
              [--montage] then `montage` into DIR/montage; [--publish CLIPS] then `publish` (both run folders)
  montage     --recording FILE --out DIR [--v-recording F] [--hits F] [--montage-config F] [--publish CLIPS]
              -> DIR/montage/clips/<id>/montage-v.mp4 + render.json + candidates.json + report.json (validated):
              every own kill, streaks first (clip_montage.py, D298 proposed), plus match reels for the matches that
              pass the pack's match-reels.json rules (D315); why each match did or did not: DIR/montage/match-reels.json
  publish     --out DIR --to CLIPS  -> each PASS video of DIR linked into CLIPS/<YYYY-MM-DD>/<convention>.mp4
              (clip_names.py), DIR/published.json, <data>/clips/uploads.json. --out is the run folder in app data;
              the clips folder gets finished videos only.
  tidy        --recordings DIR --clips DIR [--dry-run | --apply]  -> lists (default) or does the moves that bring
              older folders to the layout: analysis files to <data>/clips/runs/<run>/, finished clips renamed by the
              convention, the live clipper's used replay saves deleted. Never overwrites; --apply is required to act.
  live-review --saves DIR --out DIR [--layouts ...] [--encoder ...] [--matches FILE | --recording FILE [detect options]]
              -> DIR/clips/<id>/<layout>.mp4 + DIR/render.json from the live clipper's replay saves
              (DIR/saves.jsonl, live_worker.py); overlapping saves are merged; then `validate --out DIR`.
              --matches: matches.json of the same session's recording; saves inside skipped matches are dropped.
              --recording (D304 proposed, the studio's "while" clips): the H recording of the same stream; when the
              window has saves and the match gate is on, `detect` runs on it (unless DIR already holds its hits) and
              its matches are written to DIR/matches.json and applied like --matches. When detection cannot run, every
              save is kept and render.json matchGate says why.
              [--publish CLIPS] validate + publish; [--drop-used-saves] then delete the replay saves of the window
              (host-named live clipper intermediates) when every clip rendered.
              [--montage [--v-recording F] [--montage-config F]] (D322 proposed): with --recording, after the short
              clips are published (and the used saves dropped), the same work as `montage` (kill montages + match
              reels) into DIR/montage, validated and published with --publish. It needs detector hits of the
              recording (`detect` runs when DIR has none and it has not already run) and the V recording. A montage
              that cannot be made never undoes the short clips: live-review still exits as it would without
              --montage; the log says "montage: NOT MADE (...)" and render.json `montage` holds the status
              (made | failed | skipped) and the reason.

Progress (stderr, one per line, for the studio): ujwalam-progress {"stage":"<detect|candidates|render|validate|review|
gate|publish|montage>","done":<int>,"total":<int>,"note":"<short plain text, no names>"} (clip_common.progress_line). The detector
pass writes one at least every 2 s; render and live-review one per clip.

Common: [--data-dir DIR] (flags.local.json; default paths.event_core_data from data/profile.local.json)
        [--ffmpeg F] [--ffprobe F] [--ranking F] [--layouts-file F] [--targets F]

Inputs are only read (the recording is an ffmpeg input; the chat db is opened read-only). --out must be outside the
repository or gitignored, and never inside the clips corpus. One render at a time; children run at below-normal
priority with capped threads. Run isolated: python -I services/clip/clipper.py ...
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import clip_captions as caps  # noqa: E402
import clip_common as cc  # noqa: E402
import clip_look as look  # noqa: E402
import clip_publish as pub  # noqa: E402
import clip_rank as rank  # noqa: E402
import clip_render as rnd  # noqa: E402
import reel_captions as rcap  # noqa: E402
import reel_hook as rh  # noqa: E402
import reel_length as rl  # noqa: E402
import reel_thumbnail as rth  # noqa: E402
import reel_name3d as rn3  # noqa: E402
import reel_title as rti  # noqa: E402
import reel_music as rmu  # noqa: E402
import reel_sfx as rsfx  # noqa: E402
import reel_style as rstyle  # noqa: E402
import clip_realism as rreal  # noqa: E402
import clip_slowmo as slowmo  # noqa: E402
import reel_transition as rt  # noqa: E402
import clip_signals as sig  # noqa: E402
import excitement as exc  # noqa: E402
import clip_validate as val  # noqa: E402
import game_pack  # noqa: E402
import footage_ledger as fl  # noqa: E402
import speed_stages as ss  # noqa: E402
import learning_capture as lcap  # noqa: E402
import learning_mix as lmix  # noqa: E402
import match_gate as mg  # noqa: E402
import music_gen as mgen  # noqa: E402
import music_library as mlib  # noqa: E402
from clip_common import (  # noqa: E402
    CLIP_DATA, EXIT_FLAG_OFF, EXIT_NOT_STARTED, EXIT_ON_AIR, FLAG, PROFILE_FILE, ClipError, check_out_dir, clips_allowed, contain_children, corpus_dir,
    HeavyJobLock, enable_pacing, end_tree_when_parent_gone, ensure_provenance_since, eprint, find_tool, flag_on, load_config,
    load_json, lower_own_priority, match_gate_settings, media_info, on_air, progress_line, record_run, resolve_data_dir, run_tool,
    safepoint_line, speed_preflight, synth_bed, write_json_atomic,
)

TOOL_VERSION = 1
CANDIDATES = "candidates.json"
RENDER = "render.json"
REPORT = "report.json"
MATCH_REELS = "match-reels.json"  # montage/: why each match got a reel or not (D315)


def _tools(a):
    return find_tool("ffmpeg", a.ffmpeg), find_tool("ffprobe", a.ffprobe)


def _same_recording(a, doc):
    if os.path.basename(a.recording) != doc.get("recording"):
        raise ClipError("--recording does not match the recording named in candidates.json")


# ---------------------------------------------------------------- candidates

def cmd_candidates(a):
    progress_line("candidates", 0, 0, "reading markers, chat, audio and detector hits")  # D532: total 0 = not known yet
    ffmpeg, ffprobe = _tools(a)
    cfg = load_config("ranking", a.ranking)
    sl = rl.effective_limits(resolve_data_dir(a.data_dir))["short"]  # CL1 (D350): the user's short-clip length
    cfg = dict(cfg, clip=dict(cfg["clip"], minSec=sl["minSec"], maxSec=sl["maxSec"]))
    if not os.path.isfile(a.recording):
        raise ClipError("recording not found")
    info = media_info(ffprobe, a.recording)
    dur = info["duration"]
    if dur <= 0:
        raise ClipError("recording has no duration")
    start = sig.recording_start(a.recording, a.record_start)
    markers, mstats = sig.read_markers(a.markers, start, dur)
    counts, intents, cstats = sig.read_chat(a.chat_db, start, dur, cfg["chat"]["intentPattern"])
    if a.no_audio or not info["has_audio"]:
        lufs, astats = None, {"available": False, "reason": "skipped" if a.no_audio else "no audio stream"}
    else:
        lufs, astats = sig.audio_loudness(ffmpeg, a.recording, dur, float(cfg["audio"]["floorLufs"]))
    hits_path = a.hits or _own_hits(a)
    hits, hstats = sig.read_hits(hits_path, dur)
    approved = cfg.get("detectorWeightsStatus") == "approved"
    w = cfg["weights"]
    gap = int(cfg["peaks"]["minGapSec"])
    events = rank.marker_events(markers, w, _voice_rank(a))
    events += rank.chat_events(counts if a.chat_db else None, intents, {**cfg["chat"], "minGapSec": gap}, w)
    aev, abase = rank.loudness_events(lufs, cfg["audio"], w, gap)
    events += aev
    dev = rank.detector_events(hits, cfg.get("detectorWeights", {}), approved)
    events += dev
    deaths = rank.death_spans(hits, cfg)
    xscore, xstats = _excitement(a, ffmpeg, dur, info, counts if a.chat_db else None)
    if xscore is not None:
        events += exc.excitement_events(xscore[0], xscore[1], xscore[2]["rank"])
    cands = rank.build_candidates(events, dur, cfg, deaths)
    if xscore is not None:
        exc.attach_scores(cands, xscore[0])
    if hstats is not None:
        hstats = {**hstats, "file": os.path.basename(hits_path), "weightsStatus": cfg.get("detectorWeightsStatus"),
                  "rule": "a detector hit counts only when detectorWeightsStatus is 'approved'; until then weight 0, "
                          "listed and attached as a reason, never opens or ranks a candidate",
                  "counted": sum(1 for e in dev if not e["attachOnly"]),
                  "attached": sum(1 for e in dev if e.get("candidate"))}
    doc = {
        "tool": "clipper", "toolVersion": TOOL_VERSION, "createdAt": _now(),
        "recording": os.path.basename(a.recording),
        "recordStartUtc": start.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
        "duration": round(dur, 3),
        "source": {k: info[k] for k in ("width", "height", "fps", "vcodec", "has_audio")},
        "ranking": {"version": cfg.get("version"), "status": cfg.get("status"), "approvedBy": cfg.get("approvedBy")},
        "signals": {
            "markers": mstats,
            "chat": cstats if a.chat_db else {"available": False},
            "audio": {**astats, **({"baseline": abase} if abase else {})},
            "detectors": hstats or {"available": False},
            "excitement": xstats,
            "events": len(events),
        },
        "candidates": cands,
        # every detector hit, shown even when it adds nothing to a score (no OCR text, no names)
        "detectorHits": [{"t": round(h["t"], 2), "detector": h["detector"], "label": h.get("label"),
                          "signal": h.get("signal"), "weight": e["w"], "candidate": e.get("candidate")}
                         for h, e in zip(hits, dev)],
    }
    os.makedirs(a.out, exist_ok=True)
    write_json_atomic(os.path.join(a.out, CANDIDATES), doc)
    print(f"candidates: {len(cands)} from {len(events)} events "
          f"(markers {mstats['matched']}, chat {'on' if a.chat_db else 'off'}, "
          f"audio {'on' if astats.get('available') else 'off'}, detectors {len(hits)}); ranking {cfg.get('status')}")
    progress_line("candidates", 1, 1, f"{len(cands)} candidate(s)")
    return 0


def _voice_rank(a):
    """excitement.json rank values when the flag 'voice-excitement' is on (live voice marks count), else None."""
    try:
        return exc.load_config()["rank"] if flag_on(resolve_data_dir(a.data_dir), exc.FLAG) else None
    except Exception:  # noqa: BLE001
        return None


def _excitement(a, ffmpeg, dur, info, chat_counts):
    """D443 T6: ((score[], phrase seconds, config) or None, stats). Flag 'voice-excitement' off, or any failure: None,
    and the ranking is exactly as before."""
    try:
        data_dir = resolve_data_dir(a.data_dir)
        if not flag_on(data_dir, exc.FLAG):
            return None, {"available": False, "reason": "flag off"}
        if a.no_audio or not info["has_audio"]:
            return None, {"available": False, "reason": "no audio"}
        xcfg = exc.load_config()
        os.makedirs(a.out, exist_ok=True)
        models = os.path.join(os.path.dirname(os.path.abspath(data_dir)), "models") if data_dir else None
        score, hits, st = exc.analyse(a.recording, dur, ffmpeg=ffmpeg, run_tool=run_tool, wd=a.out, models_dir=models,
                                      chat_counts=chat_counts, transcript=exc.load_transcript(a.transcript), cfg=xcfg)
        return (score, hits, xcfg), {"available": True, **st, "phraseSeconds": len(hits)}
    except Exception as e:  # noqa: BLE001 - excitement is optional, never breaks the clip run
        return None, {"available": False, "reason": f"failed: {type(e).__name__}"}


# ---------------------------------------------------------------- gate

def _gate_pack(a):
    """The game pack named by the detect summary in --out (else the default game); None when it cannot be loaded."""
    import detector_pass as dp
    game = getattr(a, "game", None)
    s = os.path.join(a.out, dp.SUMMARY)
    if not game and os.path.isfile(s):
        try:
            doc = load_json(s)
            game = doc.get("game") if isinstance(doc, dict) else None
        except (ClipError, OSError):  # Codex LV1b: an unreadable or odd summary never stops a caller
            game = None
        game = game if isinstance(game, str) else None  # Codex LV1b: {"game": ["codm"]} is not a game id
    try:
        _gid, st, _doc = dp.load_settings(game, getattr(a, "detector_config", None))
        return game_pack.load_pack(dp.pack_path(st))
    except (ClipError, OSError, ValueError, KeyError, TypeError):
        return None


def _match_stats(a):
    """DIR/match-stats.json from `detect` on the same recording, else None (older runs: the kill feed hits count)."""
    p = os.path.join(a.out, mg.STATS)
    if not os.path.isfile(p):
        return None
    doc = load_json(p)
    return doc if doc.get("recording") == os.path.basename(a.recording) else None


def _reel_matches(a, hits_path, duration):
    """Matches of the recording with their reel decision (D315, match-reels.json rules of the game pack) in
    m["reel"], and the report doc for DIR/montage/match-reels.json (the caller adds `reels`). Rules whose signal was
    not read stay inert; a match qualifies only on a rule that passes."""
    pack = _gate_pack(a) or {}
    stats = _match_stats(a)
    matches = mg.segment(mg.read_hits(hits_path), stats, float(duration), mg.stats_config(pack))
    rules = mg.reel_rules(pack)
    for m in matches:
        m["reel"] = mg.reel_decide(m, rules, mg.skip_rules(pack))
    doc = {"tool": "clipper.montage", "toolVersion": mg.TOOL_VERSION, "createdAt": _now(),
           "recording": os.path.basename(a.recording), "packVersion": pack.get("version"),
           "decision": (pack.get("matchReels") or {}).get("decision"),
           "rules": [{"id": r.get("id"), "label": r.get("label"), "when": r.get("when"), "status": r.get("status")}
                     for r in rules],
           "inputs": {"hits": os.path.basename(hits_path), "matchStats": mg.STATS if stats else None,
                      "killsFallback": None if stats else "kill-feed hit instances (undercount close kills)"},
           "summary": "a match gets a reel when any rule passes; a rule whose signal was not read is inert and "
                      "never gives a reel; a qualifying match with no own kill gives no reel",
           "matches": matches}
    return matches, doc


def cmd_gate(a):
    """Match gate (match_gate.py): splits the recording into matches by their end screens and keeps only the
    candidates of matches that pass clips.matchGate. -> DIR/matches.json; candidates.json keeps the passing
    candidates in `candidates` and moves the others to `gatedOut` (with the reason)."""
    path = os.path.join(a.out, CANDIDATES)
    doc = load_json(path)
    _same_recording(a, doc)
    gate = match_gate_settings(resolve_data_dir(a.data_dir))
    gate = mg.gate_with_skips(gate, _gate_pack(a))  # D476: the pack's skip-match rules
    cands = [{k: v for k, v in c.items() if k not in ("match", "gateReason")}
             for c in doc.get("candidates", []) + doc.get("gatedOut", [])]
    cands.sort(key=lambda c: (c.get("rank", 0), c.get("id", "")))
    hits_path = getattr(a, "hits", None) or _own_hits(a)
    hits = mg.read_hits(hits_path)
    pack = _gate_pack(a) or {}
    cfg = mg.stats_config(pack)
    stats = _match_stats(a)
    matches = mg.segment(hits, stats, float(doc.get("duration") or 0.0), cfg)
    progress_line("gate", 0, len(matches), "sorting clips by match")
    kept, dropped = mg.gate_candidates(cands, matches, gate)
    start = sig.parse_iso(doc.get("recordStartUtc"))
    for i, m in enumerate(matches, 1):
        if start:
            m["startUtc"] = _iso_ms(start.timestamp() + m["start"])
            m["endUtc"] = _iso_ms(start.timestamp() + m["end"])
        progress_line("gate", i, len(matches), f"match {i}: {'kept' if m['passed'] else 'skipped'}")
    write_json_atomic(os.path.join(a.out, mg.MATCHES), {
        "tool": "clipper.gate", "toolVersion": mg.TOOL_VERSION, "createdAt": _now(), "recording": doc["recording"],
        "recordStartUtc": doc.get("recordStartUtc"), "duration": doc.get("duration"),
        "gate": mg.gate_settings(gate), "packVersion": pack.get("version"),
        "inputs": {"hits": os.path.basename(hits_path) if hits_path else None,
                   "matchStats": mg.STATS if stats else None,
                   "killsFallback": None if stats else "kill-feed hit instances (undercount close kills)"},
        "rules": "a match passes when the streamer's card is #1-#3 on the top-3 screen (top3 on) or the streamer's "
                 "kills reach minKills (minKills set); a match with no end screen seen, or whose end screens were "
                 "not read, keeps its clips",
        "matches": matches,
    })
    doc["candidates"], doc["gatedOut"] = kept, dropped
    doc["matchGate"] = {"settings": mg.gate_settings(gate), "file": mg.MATCHES, "matches": len(matches), "kept": len(kept),
                        "dropped": len(dropped)}
    write_json_atomic(path, doc)
    print(f"gate: {len(matches)} match(es) ({sum(1 for m in matches if m['endSeen'])} with an end screen), "
          f"{sum(1 for m in matches if m['passed'])} kept; candidates {len(kept)} kept, {len(dropped)} skipped "
          f"(top3 {'on' if gate['top3'] else 'off'}, minKills {gate['minKills']})")
    for m in matches:
        print(f"gate: match {m['index']} {m['start']:.0f}-{m['end']:.0f} s: {'KEPT' if m['passed'] else 'SKIPPED'} "
              f"({m['reason']})")
    return 0


# ---------------------------------------------------------------- detect

def threads_arg(v):
    """D531: --threads as a whole number clamped to 1..speed_stages.MAX_THREADS (a studio that asks for more threads
    than this clip maker knows still gets its job made). Not a number is still an error."""
    try:
        n = int(str(v).strip())
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a whole number: {v!r}") from None
    return max(1, min(ss.MAX_THREADS, n))


def _own_hits(a):
    """DIR/detector-hits.jsonl from an earlier `detect` on the same recording, else None."""
    import detector_pass as dp
    p = os.path.join(a.out, dp.HITS)
    s = os.path.join(a.out, dp.SUMMARY)
    if not (os.path.isfile(p) and os.path.isfile(s)):
        return None
    if load_json(s).get("recording") != os.path.basename(a.recording):
        eprint("candidates: detector hits in --out belong to another recording; not used")
        return None
    return p


def _dml_available():
    try:
        import onnxruntime
        return "DmlExecutionProvider" in onnxruntime.get_available_providers()
    except ImportError:
        return False


def total_frames_of(info, st):
    return int(info["duration"] * float(st["fps"])) + 1


def _detect_done(out, pass_key, dp):
    """D502 review: True when out holds a finished detector pass with this pass key (summary + hits, no checkpoint of
    a pass cut short)."""
    summ = os.path.join(out, dp.SUMMARY)
    if not (os.path.isfile(summ) and os.path.isfile(os.path.join(out, dp.HITS))):
        return False
    if os.path.exists(os.path.join(out, dp.CHECKPOINT)):
        return False
    try:
        return load_json(summ).get("passKey") == pass_key
    except (ClipError, OSError, ValueError, AttributeError):
        return False


def cmd_detect(a):
    """Post-stream detector pass over the H recording -> DIR/detector-hits.jsonl + DIR/detector-pass.json."""
    import detector_pass as dp  # needs the OCR venv (numpy, cv2, rapidocr) only from here on
    _ffmpeg, ffprobe = _tools(a)
    if not os.path.isfile(a.recording):
        raise ClipError("recording not found")
    info = media_info(ffprobe, a.recording)
    gid, st, cdoc = dp.load_settings(a.game, a.detector_config)
    if a.fps:
        st["fps"] = float(a.fps)
    pack = game_pack.load_pack(dp.pack_path(st))
    names, have_profile = dp.load_names(a.profile or PROFILE_FILE, pack["nameMatch"]["profileKey"])
    try:
        layout, lsrc = dp.layout_for(a.recording, a.layout, a.project)
    except ValueError as e:
        raise ClipError(f"--project: {e}")
    print(f"detect: layout {lsrc}, game {layout['game']}, visible {layout['visible']}")
    # D502 review: a finished pass of the same recording, settings, pack, names and layout is kept (a job run again
    # after a stall, or resumed after a pause past its detect step, never reads the whole recording again)
    pass_key = dp._sha(dp.checkpoint_key(a.recording, dp.g1_scan.visible_box(layout), st, pack, names, layout, None, None))
    if _detect_done(a.out, pass_key, dp):
        print("detect: kept from the earlier run (same recording, settings and game pack)")
        progress_line("detect", total_frames_of(info, st), total_frames_of(info, st), "kept from the earlier run")
        return 0
    gpu = _dml_available()
    if gpu:  # OCR on the GPU (D227): only when this Python has onnxruntime-directml (.venv-gpu)
        import g1_scan
        g1_scan.set_ocr_params({"EngineConfig.onnxruntime.use_dml": True})
    total = total_frames_of(info, st)
    if not os.path.exists(os.path.join(a.out, dp.CHECKPOINT)):  # a resumed pass starts its lines at its own count
        progress_line("detect", 0, total, "reading the game screen")
    # D531: waits for another heavy clip job (one at a time) before it gives up; before, it gave up at once and a live
    # review then kept every save and made no reels (2026-11-29). The launcher's job options give the wait
    # (heavyWaitSec, 30 min); a run by hand or a test without them answers at once, as before. A progress line every
    # poll, so the studio never calls it stuck.
    with dp.HeavyJobLock(wait_s=cc.job_options().get("heavyWaitSec", 0), on_wait=lambda: progress_line(
            "detect", 0, total, "waiting for another heavy clip job to finish")):
        summ = dp.run_pass(a.recording, a.out, st, pack, names, layout, threads=a.threads, total_frames=total,
                           progress_line=lambda d, n, note="reading the game screen":
                           progress_line("detect", d, n, note))
    doc = {
        "tool": "clipper.detect", "toolVersion": TOOL_VERSION, "detectorPassVersion": dp.TOOL_VERSION,
        "createdAt": _now(), "recording": os.path.basename(a.recording), "duration": round(info["duration"], 3),
        "game": gid, "packVersion": pack.get("version"),
        "config": {"version": cdoc.get("version"), "status": cdoc.get("status"), "fps": st["fps"],
                   "diffGate": st["diffGate"], "nameMin": st["nameMin"], "mergeGapSec": st["mergeGapSec"]},
        "layout": {"source": lsrc, "status": "unverified" if lsrc == "full-frame" else lsrc,
                   "game": layout["game"], "visible": layout["visible"]},
        "profileNames": len(names) if have_profile else 0,
        "detectorStatus": {d["id"]: d.get("status") for d in pack["detectors"]},
        "threads": a.threads, "ocr": "gpu-directml" if gpu else "cpu", **summ,
        "passKey": pass_key,  # D502 review: _detect_done
    }
    write_json_atomic(os.path.join(a.out, dp.SUMMARY), doc)
    print(f"detect: {summ['hits']} hit(s), {summ['signalHits']} with signal, from {summ['ocrFrames']} OCR frames "
          f"at {st['fps']} fps in {summ['seconds']} s; detectors unverified, weights not approved")
    return 0


# ---------------------------------------------------------------- render

def v_recording(h_path, given=None):
    """The V canvas recording of the same session: --v-recording, else the sibling file whose name has '-v-' where
    the H file has '-h-' (sinks record H and V from one start, e.g. practice-h-<ts>.mkv / practice-v-<ts>.mkv)."""
    if given:
        return given if os.path.isfile(given) else None
    d, base = os.path.split(h_path)
    if "-h-" not in base:
        return None
    cand = os.path.join(d, base.replace("-h-", "-v-", 1))
    return cand if os.path.isfile(cand) else None


_REC_STAMP = re.compile(r"^(.*?)-(\d{8}-\d{6})\.[A-Za-z0-9]+$")


def g_name(h_base):
    """D413: the clean gameplay file name of an H recording's file name, as the host names it (outputs.cpp
    clean_file_base): practice-h-<ts>.mkv -> practice-g-<ts>.mkv, alpha-<ts>.mkv -> alpha-g-<ts>.mkv; None for a
    name without the host's stamp, or one that is already a V or clean file."""
    m = _REC_STAMP.match(h_base)
    if not m:
        return None
    prefix, stamp = m.group(1), m.group(2)
    if re.search(r"-[vg]$", prefix, re.I):
        return None
    if re.search(r"-h$", prefix, re.I):
        prefix = prefix[:-2]
    return f"{prefix}-g-{stamp}.mkv"


def g_recording(h_path, given=None):
    """D413: the clean gameplay recording of the same session (the capture card alone, no overlays, recorded by the
    host next to the H recording with the same start and file stamp): --g-recording, else the sibling g_name()."""
    if given:
        return given if os.path.isfile(given) else None
    d, base = os.path.split(h_path)
    name = g_name(base)
    if not name:
        return None
    cand = os.path.join(d, name)
    return cand if os.path.isfile(cand) else None


CLEAN_MIN_COVER_SEC = 2.0  # the clean file may end this much before the H file (it stops right after it)
# D413 review H3: the time-base gap the clean file may have (H joins the running stream encoder at its next keyframe,
# up to one 2 s GOP late; the clean file starts right after H). Third review 2: the clean file may also start up to
# 1.5 s after H (the host tries again while the studio is busy, kCleanRetryMs in app/host/src/outputs.cpp) plus its
# encoder start, so down to -2.5 s. Outside it the H recording is used.
CLEAN_OFFSET_RANGE = (-2.5, 3.0)
SYNC_KIND = "ujwalam-clean-gameplay-sync"


def g_sync_path(g_path):
    """D413 review H3: the host's time-base file of a clean gameplay recording (<g stem>.sync.json)."""
    return os.path.splitext(g_path)[0] + ".sync.json" if g_path else None


def read_g_sync(g_path, h_path):
    """The host's sync file of g_path as a dict, or an Exception (missing, unreadable, not ours, or about other files:
    final review L-c, its H file must be h_path and its clean file g_path, else its offset is not this pair's)."""
    try:
        with open(g_sync_path(g_path), encoding="utf-8") as f:
            d = json.load(f)
        if not isinstance(d, dict) or d.get("kind") != SYNC_KIND or not isinstance(d.get("offsetSec"), (int, float)):
            raise ValueError("not a clean gameplay sync file")
        hf = (d.get("h") or {}).get("file") if isinstance(d.get("h"), dict) else None
        gf = (d.get("g") or {}).get("file") if isinstance(d.get("g"), dict) else None
        if hf != os.path.basename(h_path) or gf != os.path.basename(g_path):
            raise ValueError(f"the sync file is about {hf} and {gf}, not {os.path.basename(h_path)} and "
                             f"{os.path.basename(g_path)}")
        return d
    except Exception as e:  # noqa: BLE001 - no usable sync file only means the H recording is used
        return e


def pick_h_source(h_path, h_info, g_path, g_info, sync=None):
    """D413: the H footage a montage cuts from: the clean gameplay file when it is there and fits (video, the H
    recording's shape, a measured time base, and it covers the H recording, so the moments' times hold), else the H
    recording. g_info: media_info() of g_path, or an Exception when it could not be read. sync: read_g_sync(g_path, h_path)
    (review H3: the host's measured time bases; missing or outside CLEAN_OFFSET_RANGE = the H recording). Pure.
    -> (path, {"h": "clean" | "stream", "file": basename, "reason": plain words, "offsetSec": the seconds to add to an
    H time (as ffmpeg -ss counts it) to find the same moment in the clean file (clean only)})."""
    def stream(why):
        return h_path, {"h": "stream", "file": os.path.basename(h_path), "reason": why}
    if not g_path:
        return stream("no clean gameplay recording next to it")
    if isinstance(g_info, Exception) or not isinstance(g_info, dict):
        return stream(f"the clean gameplay recording cannot be read ({g_info})"[:200])
    if not g_info.get("width") or not g_info.get("height"):
        return stream("the clean gameplay recording has no video")
    hw, hh = h_info.get("width") or 0, h_info.get("height") or 0
    if hw and hh and abs(g_info["width"] / g_info["height"] - hw / hh) > 0.01:
        return stream(f"the clean gameplay recording is {g_info['width']}x{g_info['height']}, the H recording {hw}x{hh}")
    if not isinstance(sync, dict):
        return stream(f"the clean gameplay recording has no time-base file ({sync})"[:200])
    # file times as ffmpeg counts them start at each file's own start time
    off = float(sync["offsetSec"]) + float(h_info.get("start") or 0.0) - float(g_info.get("start") or 0.0)
    lo, hi = CLEAN_OFFSET_RANGE
    if not lo <= off <= hi:
        return stream(f"the clean gameplay recording's time base is {off:+.2f} s from the H recording's "
                      f"(usable {lo:+.1f}..{hi:+.1f} s)")
    if (g_info.get("duration") or 0) < (h_info.get("duration") or 0) + off - CLEAN_MIN_COVER_SEC:
        return stream(f"the clean gameplay recording is shorter ({g_info.get('duration') or 0:.1f} s) than the H "
                      f"recording ({h_info.get('duration') or 0:.1f} s, {off:+.2f} s apart)")
    return g_path, {"h": "clean", "file": os.path.basename(g_path), "reason": "the game alone, no overlays",
                    "offsetSec": round(off, 4)}


# ---------------------------------------------------------------- no repeated footage (6h D1+D2, D466)

def _footage_view(a, scope, run=None):
    """The used-footage ledger as this selection sees it (footage_ledger.View), or None when the flag
    no-repeated-footage is off or the ledger cannot be read (then the type picks exactly as before)."""
    try:
        return fl.view_for(resolve_data_dir(a.data_dir), run or os.path.basename(os.path.normpath(a.out)), scope)
    except Exception as e:  # noqa: BLE001 - the ledger never stops a render
        eprint(f"footage ledger: not read ({type(e).__name__}: {str(e)[-120:]}); picking as before")
        return None


def _footage_pick(view, items, kind_of, spans_of, what):
    """footage_ledger.allocate over items (dicts with "id" and "score"); -> the kept items in their order. Each item
    left out is printed with its reason."""
    cfg = fl.load_config()
    cands = [{"id": it["id"], "kind": kind_of(it), "score": it.get("score") or 0.0, "spans": spans_of(it)}
             for it in items]
    kept, decisions = fl.allocate(cands, view, cfg)
    for d in decisions:
        if not d["kept"]:
            print(f"{what} {d['id']}: not made: {d['reason']}")
    ids = {c["id"] for c in kept}
    return [it for it in items if it["id"] in ids]


def _footage_trim(view, plans, rec, w0, lim, what):
    """Reels (montages, match reels) without their pieces already posted as short videos (hard limit). A reel whose
    remaining footage is below its type's minimum, or has no kill left, is not made."""
    import clip_montage as mont  # noqa: PLC0415
    cfg = fl.load_config()
    out = []
    for m in plans:
        pairs = [(p, fl.span(rec, p["start"], p["end"], w0)) for p in m["pieces"]]
        kept = [p for p, _ in fl.trim_posted(pairs, view.posted_short, cfg)]
        if len(kept) == len(pairs):
            out.append(m)
            continue
        sec = mont._length(kept)
        kills = sum(int(p.get("kills") or 0) for p in kept)
        if not kept or kills == 0 or sec < float(lim["minSec"]):
            print(f"{what}: one reel not made: {len(pairs) - len(kept)} of its {len(pairs)} piece(s) are already "
                  f"in posted short videos")
            continue

        def _in(t, kept=kept):
            return any(p["start"] <= t <= p["end"] for p in kept)
        m2 = dict(m, pieces=kept, seconds=round(sec, 3), kills=kills)
        if "peaks" in m:
            m2["peaks"] = [t for t in m["peaks"] if _in(float(t))]
        if "medals" in m:
            m2["medals"] = [md for md in m["medals"] if _in(float(md["t"]))]
        print(f"{what}: {len(pairs) - len(kept)} piece(s) already in posted short videos left out")
        out.append(m2)
    return out


def _footage_record(a, scope, render_dir, doc, kind, wall0=None, plan_spans=None, partial=False):
    """D1: the used-footage ledger from the render.json document just written. Never fails the render."""
    try:
        data_dir = resolve_data_dir(a.data_dir)
        if not data_dir:
            return
        if wall0 is None and getattr(a, "recording", None):
            wall0 = fl.wall_start(a.recording, getattr(a, "record_start", None))
        fl.record_render(data_dir, os.path.basename(os.path.normpath(a.out)), scope, render_dir, doc, kind=kind,
                         wall0=wall0, plan_spans=plan_spans, partial=partial)
    except Exception as e:  # noqa: BLE001
        eprint(f"footage ledger: not written ({type(e).__name__}: {str(e)[-120:]})")


def cmd_render(a):
    ffmpeg, ffprobe = _tools(a)
    doc = load_json(os.path.join(a.out, CANDIDATES))
    _same_recording(a, doc)
    info = media_info(ffprobe, a.recording)
    lay_doc = load_config("layouts", a.layouts_file)
    targets = load_config("targets", a.targets)
    frame = lay_doc["output"]
    wanted = ([x for x in (a.layouts or "").split(",") if x] or lay_doc.get("default")
              or [x["id"] for x in lay_doc["layouts"]])
    by_id = {x["id"]: x for x in lay_doc["layouts"]}
    missing = [x for x in wanted if x not in by_id]
    if missing:
        raise ClipError(f"unknown layout(s): {', '.join(missing)}")
    sources = {"h": (a.recording, info)}
    if any(by_id[x].get("input") == "v" for x in wanted):
        vrec = v_recording(a.recording, a.v_recording)
        if not vrec:
            raise ClipError("layout needs the V canvas recording: none next to the H recording; give --v-recording")
        sources["v"] = (vrec, media_info(ffprobe, vrec))
    only = {x for x in (a.only or "").split(",") if x}
    cands = [c for c in doc["candidates"] if not only or c["id"] in only]
    view = _footage_view(a, "")  # 6h D2 (D466): no footage already posted or in another video
    if view is not None:
        w0 = fl.wall_start(a.recording, getattr(a, "record_start", None))
        cands = _footage_pick(view, cands, lambda c: "short",
                              lambda c: [fl.span(doc["recording"], c["start"], c["end"], w0)], "render")
    encoder = rnd.pick_encoder(a.encoder)
    safe = caps.safe_area(targets)
    opts = {"whisper_bin": a.whisper_bin, "whisper_model": a.whisper_model, "language": a.language}
    out_rows, failed = [], 0
    t0 = time.monotonic()
    cap_assets = _caption_assets(opts, a)  # Codex round 2: the speech model's files, not only its path
    progress_line("render", 0, len(cands), "making clip videos")
    for n, c in enumerate(cands, 1):
        wd = os.path.join(a.out, "clips", c["id"])
        os.makedirs(wd, exist_ok=True)
        # D442 resume: a clip finished by an earlier, paused or stopped run of the same inputs is kept, not made again
        # Codex review: the key holds the source files' identity (path, size, mtime) and the effective layouts,
        # captions and targets, not only versions; the marker goes BEFORE any output is rewritten.
        rkey = _row_key(c, [by_id[x] for x in wanted], encoder, frame, lay_doc.get("version"),
                        [a.captions, opts, cap_assets], targets, {k: _file_identity(v[0]) for k, v in sources.items()})
        kept = _done_row(wd, rkey)
        if kept is not None:
            out_rows.append(kept)
            print(f"render {c['id']}: kept from the earlier run")
            progress_line("render", n, len(cands), f"clip {c['id']} kept")
            safepoint_line("render", n)
            continue
        _drop_done_row(wd)
        dur = float(c["end"]) - float(c["start"])
        cinfo = {"backend": a.captions, "status": "off"}
        capname = None
        if a.captions != "none":
            if not info["has_audio"]:
                cinfo = {"backend": a.captions, "status": "unavailable", "reason": "no audio"}
            else:
                with tempfile.TemporaryDirectory(dir=wd) as td:
                    wav = os.path.join(td, "clip.wav")
                    caps.extract_wav(ffmpeg, a.recording, float(c["start"]), dur, wav)
                    segs, cinfo = caps.transcribe(a.captions, wav, opts)
                if segs:
                    with open(os.path.join(wd, "captions.ass"), "w", encoding="utf-8", newline="\n") as f:
                        f.write(caps.to_ass(segs, frame, safe, duration=dur))
                    capname = "captions.ass"
        files, errors = [], []
        for lid in wanted:
            lay = by_id[lid]
            t1 = time.monotonic()
            try:
                src, sinfo = sources[lay.get("input", "h")]
                name = rnd.render_variant(ffmpeg, src, sinfo, c, lay, frame, encoder, wd, capname)
            except ClipError as e:  # one failed variant never stops the others; validate reports it
                errors.append({"layout": lid, "error": str(e)[-300:]})
                failed += 1
                eprint(f"render {c['id']}/{lid}: FAILED")
                continue
            files.append({"layout": lid, "file": name, "geometry": lay.get("geometry", "unverified"),
                          "seconds": round(time.monotonic() - t1, 2), "sourceAudioTracks": sinfo.get("audio_tracks")})
            print(f"render {c['id']}/{lid}: {files[-1]['seconds']} s")
        out_rows.append({"id": c["id"], "start": c["start"], "end": c["end"], "captions": cinfo, "files": files,
                         "music": None,  # D414: plain variants carry no music bed (the record posting reads)
                         "errors": errors})
        saved = not errors and _save_done_row(wd, rkey, out_rows[-1])
        progress_line("render", n, len(cands), f"clip {c['id']} {'failed' if errors else 'done'}")
        if saved:
            safepoint_line("render", n)
    rdoc = {
        "tool": "clipper", "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": doc["recording"],
        "musicRecords": 1,  # D414: every clip entry carries "music"; a missing one is unknown (clip_publish)
        "encoder": encoder, "frame": frame, "layoutsVersion": lay_doc.get("version"),
        "seconds": round(time.monotonic() - t0, 2), "failed": failed, "clips": out_rows,
    }
    write_json_atomic(os.path.join(a.out, RENDER), rdoc)
    _footage_record(a, "", a.out, rdoc, "short", partial=bool(only))  # 6h D1 (D466): the used-footage ledger
    print(f"render: {sum(len(r['files']) for r in out_rows)} file(s), {failed} failed, with {encoder}, "
          f"captions {a.captions}")
    return 0  # failures are carried into render.json; validate turns them into a non-zero exit


# ---------------------------------------------------------------- validate

def cmd_validate(a):
    ffmpeg, ffprobe = _tools(a)
    rdoc = load_json(os.path.join(a.out, RENDER))
    targets = load_config("targets", a.targets)
    frame = rdoc["frame"]
    rows, bad = [], 0
    total = sum(len(c["files"]) for c in rdoc["clips"])
    progress_line("validate", 0, total, "checking clip files")
    for c in rdoc["clips"]:
        for f in c["files"]:
            exp = float(f["outSec"]) if f.get("outSec") is not None else float(c["end"]) - float(c["start"])
            p = os.path.join(a.out, "clips", c["id"], f["file"])
            # BD7c: a file with its own frame (BeatDrop H and V from one plan) is checked against that frame
            res = val.validate_file(ffmpeg, ffprobe, p, exp, f.get("frame") or frame, targets,
                                    decode=not getattr(a, "no_decode", False), source_tracks=f.get("sourceAudioTracks"))
            rows.append({"id": c["id"], "layout": f["layout"], "file": f["file"], "geometry": f["geometry"],
                         "captions": (c.get("captions") or {}).get("status"), **res})  # BeatDrop clips have no captions
            bad += 0 if res["ok"] else 1
            progress_line("validate", sum(1 for r in rows if r.get("file")), total,
                          f"clip {c['id']} {'ok' if res['ok'] else 'failed'}")
            loud = ", ".join(f"track {x['track']} {x['lufs'] if x['lufs'] is not None else '-inf'} LUFS"
                             f"{' (quiet)' if x['quiet'] else ''}" for x in res["audio"]["loudness"] or [])
            print(f"validate {c['id']}/{f['layout']}: {'PASS' if res['ok'] else 'FAIL ' + '; '.join(res['issues'])}; "
                  f"audio {res['audio']['tracks']} track(s){': ' + loud if loud else ''}")
        for e in c.get("errors", []):
            rows.append({"id": c["id"], "layout": e["layout"], "file": None, "ok": False,
                         "issues": ["render failed"], "error": e["error"]})
            bad += 1
            print(f"validate {c['id']}/{e['layout']}: FAIL render failed")
    write_json_atomic(os.path.join(a.out, REPORT), {
        "tool": "clipper", "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": rdoc["recording"],
        "targetsVersion": targets.get("version"),
        "targetsUnverified": [t["id"] for t in targets.get("targets", []) if t.get("unverified")],
        "files": len(rows), "failed": bad,
        "audioRule": "per file: audio track count (fails when fewer than the source) and per-track integrated loudness "
                     "(LUFS) and true peak; loudness is reported, not judged (no game-audio detector); quiet = below "
                     f"{val.QUIET_LUFS} LUFS, listen before posting",
        "results": rows,
    })
    print(f"validate: {len(rows) - bad}/{len(rows)} PASS")
    return 0 if bad == 0 else 4


def merge_saves(rows, durations):
    """Live saves -> clip windows. rows: saves.jsonl rows; durations: {path: seconds} of each save's V file.
    A save's clip is [at - startBack, at - endBack] in wall time. Overlapping clips merge into one cut from the
    later save's file when that file still holds the earlier start; otherwise they stay separate."""
    items = []
    for r in rows:
        at = sig.parse_iso(r.get("at"))
        v = next((f.get("path") for f in r.get("files", []) if str(f.get("canvas", "")).lower() == "v" and f.get("path")), None)
        if not at or not v or v not in durations:
            continue
        t = at.timestamp()
        ab = r.get("anchorBack")
        items.append({"s": t - float(r["startBack"]), "e": t - float(r["endBack"]), "at": t, "file": v,
                      "score": r.get("score", 0), "labels": list(r.get("labels", [])), "reasons": [r.get("reason")],
                      "anchor": t - float(ab) if isinstance(ab, (int, float)) else None, "best": r.get("score", 0)})
    items.sort(key=lambda x: x["s"])
    out = []
    for it in items:
        prev = out[-1] if out else None
        if prev and it["s"] <= prev["e"] and it["at"] - prev["s"] <= durations[it["file"]]:
            if it["anchor"] is not None and (prev["anchor"] is None or it["best"] > prev["best"]):
                prev.update(anchor=it["anchor"], best=it["best"])  # ED1: the stronger save's medal
            prev.update(e=max(prev["e"], it["e"]), at=it["at"], file=it["file"], score=prev["score"] + it["score"],
                        labels=prev["labels"] + it["labels"], reasons=prev["reasons"] + it["reasons"])
        else:
            out.append(dict(it))
    clips = []
    for i, c in enumerate(out, 1):
        dur = durations[c["file"]]
        start, end = max(0.0, dur - (c["at"] - c["s"])), max(0.0, dur - (c["at"] - c["e"]))
        if end - start < 1.0:
            continue
        row = {"id": f"L{i:02d}", "file": c["file"], "start": round(start, 3), "end": round(end, 3),
               "wallStart": round(c["s"], 3), "score": c["score"], "labels": c["labels"], "reasons": c["reasons"]}
        if c.get("anchor") is not None:  # ED1 (D352): the strongest medal in the file's time, inside the clip
            row["anchor"] = round(min(max(dur - (c["at"] - c["anchor"]), start), end), 3)
        clips.append(row)
    return clips


def saves_between(rows, since=None, until=None):
    """The saves of one recording or stream (D284): "at" within [since, until]. Both sides are ISO UTC with
    milliseconds and a Z (live_worker and the launcher), so string order is time order."""
    return [r for r in rows if (not since or str(r.get("at", "")) >= since) and (not until or str(r.get("at", "")) <= until)]


def _live_matches(a):
    """Matches for live-review from the stream's own recording (--recording, D304 proposed): the detector pass (skipped
    when DIR already holds hits of that recording), then the end-screen segmentation and the gate decision of `gate`.
    -> (path of DIR/matches.json, None) or (None, plain reason why the gate is not applied)."""
    gate = mg.gate_with_skips(match_gate_settings(resolve_data_dir(a.data_dir)), _gate_pack(a))  # D476 skip rules
    if not gate.get("top3") and gate.get("minKills") is None and not gate.get("skipMatches"):
        return None, "match gate off in Settings: every save kept"
    try:
        if not os.path.isfile(a.recording):
            return None, "the stream's recording was not found: every save kept"
        if not _own_hits(a):
            a.detect_ran = True  # --montage never runs a second (failing) pass after this one
            cmd_detect(a)
        hits_path = _own_hits(a)
        if not hits_path:
            return None, "no detector hits for the stream's recording: every save kept"
        import detector_pass as dp
        duration = float(load_json(os.path.join(a.out, dp.SUMMARY)).get("duration") or 0.0)
        start = sig.recording_start(a.recording, getattr(a, "record_start", None))
    except (ClipError, ImportError, OSError, ValueError) as e:
        # D531: the cause is kept for the reel step: it tries the detection once more and, when it still cannot, says
        # why (a busy lock is a passing cause the studio tries again), never "no detector hits"
        a.detect_error = str(e)[:160]
        a.detect_ran = False
        return None, f"match detection on the stream's recording failed ({str(e)[:120]}): every save kept"
    pack = _gate_pack(a) or {}
    stats = _match_stats(a)
    matches = mg.segment(mg.read_hits(hits_path), stats, duration, mg.stats_config(pack))
    for m in matches:
        m["passed"], m["reason"] = mg.decide(m, gate)
        m["startUtc"] = _iso_ms(start.timestamp() + m["start"])
        m["endUtc"] = _iso_ms(start.timestamp() + m["end"])
    path = os.path.join(a.out, mg.MATCHES)
    write_json_atomic(path, {
        "tool": "clipper.live-review", "toolVersion": mg.TOOL_VERSION, "createdAt": _now(),
        "recording": os.path.basename(a.recording),
        "recordStartUtc": start.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"), "duration": duration,
        "gate": mg.gate_settings(gate), "packVersion": pack.get("version"),
        "inputs": {"hits": os.path.basename(hits_path), "matchStats": mg.STATS if stats else None,
                   "killsFallback": None if stats else "kill-feed hit instances (undercount close kills)"},
        "matches": matches,
    })
    print(f"live-review: {len(matches)} match(es) in the stream's recording "
          f"({sum(1 for m in matches if m['endSeen'])} with an end screen), {sum(1 for m in matches if m['passed'])} kept")
    _queue_unknown_modes(a, matches, mg.stats_config(pack))
    return path, None


def _queue_unknown_modes(a, matches, cfg):
    """LL3 (D340): matches whose game mode the gate could not tell go to the review queue of this stream's session in
    the local learning store (live-<saves folder name>), each with one frame of the recording at its end screen.
    Post-stream only; any failure is logged and changes nothing else."""
    data_dir = resolve_data_dir(a.data_dir)
    if not data_dir or not getattr(a, "saves", None):
        return 0

    def frame_of(m):
        t = m.get("endScreenAt")
        if not isinstance(t, (int, float)):
            return None
        ffmpeg = find_tool("ffmpeg", getattr(a, "ffmpeg", None))
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, "f.jpg")
            r = run_tool([ffmpeg, "-v", "error", "-y", "-ss", f"{max(0.0, float(t)):.2f}", "-i", a.recording,
                          "-frames:v", "1", "-q:v", "3", out], timeout=60)
            if r.returncode != 0 or not os.path.isfile(out):
                return None
            with open(out, "rb") as f:
                return f.read()

    n = lcap.queue_unknown_modes(data_dir, f"live-{os.path.basename(os.path.normpath(a.saves))}", matches, cfg,
                                 frame_of=frame_of, log=eprint)
    if n:
        print(f"live-review: {n} match(es) with an unknown game mode queued for review")
    return n


def cmd_live_review(a):
    ffmpeg, ffprobe = _tools(a)
    path = os.path.join(a.saves, "saves.jsonl")
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    eprint("live-review: skipped a bad saves.jsonl line")
    rows = saves_between(rows, a.since, a.until)
    window_files = [rf.get("path") for r in rows for rf in r.get("files", []) if rf.get("path")]
    gate_info = {"applied": False, "reason": "no matches.json (--matches) and no recording (--recording): every save kept"}
    matches_path = a.matches
    if not matches_path and getattr(a, "recording", None):
        if rows:
            matches_path, why = _live_matches(a)
            if why:
                gate_info = {"applied": False, "reason": why}
                print(f"live-review: {why}")
        else:
            gate_info = {"applied": False, "reason": "no saves in the window: nothing to gate"}
    if matches_path:
        mdoc = load_json(matches_path)
        gate = mg.gate_with_skips(match_gate_settings(resolve_data_dir(a.data_dir)), _gate_pack(a))
        progress_line("gate", 0, 0, "sorting saves by match")  # D532: total 0 = amount not known yet
        rows, dropped = mg.gate_saves(rows, mdoc.get("matches") or [], gate, sig.parse_iso)
        gate_info = {"applied": True, "settings": mg.gate_settings(gate), "matches": len(mdoc.get("matches") or []),
                     "keptSaves": len(rows), "droppedSaves": dropped}
        progress_line("gate", 1, 1, f"{len(rows)} save(s) kept, {len(dropped)} skipped")
        print(f"live-review: match gate kept {len(rows)} save(s), skipped {len(dropped)}")
    infos = {}
    for r in rows:
        for rf in r.get("files", []):  # not `fl`: that name is the footage_ledger module (a loop here made it local)
            p = rf.get("path")
            if str(rf.get("canvas", "")).lower() == "v" and p and p not in infos and os.path.isfile(p):
                infos[p] = media_info(ffprobe, p)
    clips = merge_saves(rows, {p: i["duration"] for p, i in infos.items()})
    retimed = _retime_live_clips(a, clips, matches_path, {p: i["duration"] for p, i in infos.items()})
    if retimed:
        print(f"live-review: {retimed} clip(s) re-cut to the recording's kills (dead time between them cut)")
    view = _footage_view(a, "")  # 6h D2 (D466): live clips are short-form videos, first in the fill order
    if view is not None:
        clips = _footage_pick(view, clips, lambda c: "live-clip",
                              lambda c: fl.row_spans(dict(c, source=os.path.basename(c["file"])), None, None), "live-review")
    lay_doc = load_config("layouts", a.layouts_file)
    frame = lay_doc["output"]
    by_id = {x["id"]: x for x in lay_doc["layouts"]}
    wanted = [x for x in (a.layouts or "").split(",") if x] or lay_doc.get("default") or []
    bad = [x for x in wanted if x not in by_id or by_id[x].get("input") != "v"]
    if bad:
        raise ClipError(f"live-review renders V-canvas layouts only: {', '.join(bad)}")
    encoder = rnd.pick_encoder(a.encoder)
    data_dir = resolve_data_dir(a.data_dir)
    ex = _reel_extras(a, data_dir)  # ED1 hook, ED2 captions (D352, D353), RP1 transition
    import clip_montage as mont  # noqa: PLC0415
    lim_live = rl.effective_limits(data_dir)["live-clip"]
    fade_ms = int(load_config("montage", getattr(a, "montage_config", None))["audioFadeMs"])
    out_rows, failed = [], 0
    progress_line("review", 0, len(clips), "making clip videos from live saves")
    for n, c in enumerate(clips, 1):
        wd = os.path.join(a.out, "clips", c["id"])
        os.makedirs(wd, exist_ok=True)
        # D442 (Codex review): a clip a paused or stopped review run finished is kept: same save (its identity),
        # layouts, encoder, frame, settings and limits; the marker goes before any output is rewritten.
        # Codex round 2: keyed on the stable inputs of this clip's render plan: the settings without the look history
        # (rendering updates it), the reel style this clip gets with its tuning and files, the speech model's files
        rkey = _row_key(c, [by_id[x] for x in wanted], encoder, frame, lay_doc.get("version"),
                        [_stable_extras(ex), lim_live, fade_ms, _style_identity(ex, c), _caption_assets(ex.get("opts"), a),
                         _realism_identity(ex, c), _ramp_spec(ex, "live-clip", None)],  # D459: slow motion
                        None, {"save": _file_identity(c["file"])})
        kept = _done_row(wd, rkey)
        if kept is not None:
            out_rows.append(kept)
            print(f"live-review {c['id']}: kept from the earlier run")
            progress_line("review", n, len(clips), f"clip {c['id']} kept")
            safepoint_line("review", n)
            continue
        _drop_done_row(wd)
        files, errors = [], []
        m = _live_hook(c, ex, lim_live)
        sinfo = infos[c["file"]]
        src_pieces = m["pieces"]
        pk = _look_pick(ex, c["id"], os.path.basename(c["file"]))  # FX1: this clip's look
        # RS4 (Codex RS review): live clips take the reel style too; a styled clip always renders through the pieces path
        # (a single piece included) so its pace, zoom pulses, speed ramp and LUT are applied
        sty, m, pk = _style_pick(ex, "live-clip", m, pk, c["id"], os.path.basename(c["file"]))
        # the canvas layout renders through the pieces path when a teaser opens the clip or captions are on; a save
        # without audio renders picture only there, so a planned teaser is always what is rendered (and recorded)
        pieces_path = (bool(m["hook"].get("teaser")) or (ex["cap_on"] and bool(sinfo.get("has_audio")))
                       or len(m["pieces"]) > 1  # CL2: a re-cut clip with its dead time removed
                       or bool(ex["thumb"])  # RP6: the start frame
                       or bool(ex["title"] and ex["tbrand"])  # RP4: the title card
                       or bool(ex["music"] and sinfo.get("has_audio"))  # RP3: the music beds
                       or sty is not None  # RS4: the reel style
                       # D459: the slow moment on the first kill needs the pieces path (canvas layout only, as styles)
                       or (_ramp_spec(ex, "live-clip", None) is not None and bool(m.get("peaks"))))
        if pieces_path and sinfo.get("has_audio"):
            tdoc, cinfo = _caption_reel(ffmpeg, c["file"], src_pieces, frame, wd, ex,
                                        round(sum(p["end"] - p["start"] for p in src_pieces), 3))
        else:
            tdoc = None
            cinfo = ({"backend": "none", "status": "unavailable", "reason": "no audio"} if ex["cap_on"]
                     else {"backend": "none", "status": "off"})
        hook = m["hook"]
        if pieces_path:  # D411: transitions, the folder track and beat sync; captions follow that timeline
            m, tr, xd, mplan = _reel_timeline(ex, pk, m, "live-clip", ex["transition"], bool(sinfo.get("has_audio")),
                                              c["id"], os.path.basename(c["file"]), style=sty)
        else:
            tr, xd, mplan = None, 0.0, None
        m, zoom, lut, strec = _style_render_plan(sty, m, xd, c["file"], wd, captions=tdoc is not None,
                                                 ramp=_ramp_spec(ex, "live-clip", sty))
        realism, rlrec = _realism_plan(ex, "live-clip", wd, frame, c["id"], os.path.basename(c["file"]))
        lut = None if realism else lut  # RL4: the realism look replaces the style's colour, never both
        ass, fdir, cinfo = _caption_ass(tdoc, cinfo, src_pieces, m["pieces"], xd, frame, wd, ex)
        thumb, trec = _thumbnail(ffmpeg, c["file"], m, "live-clip", frame, wd, ex) if pieces_path else (None, None)
        ttl, tirec = (_title(wd, m["pieces"], xd, frame, ex, pk, ffmpeg=ffmpeg, src=c["file"], seed=(c["id"],))
                      if pieces_path else (None, None))
        mus, murec = (_music(wd, m["pieces"], xd, tirec, ex, c["id"], os.path.basename(c["file"]), pk=pk, mplan=mplan,
                             ffmpeg=ffmpeg, src=c["file"])
                      if pieces_path and sinfo.get("has_audio") else (None, None))
        mus, sfxrec = (_with_sfx(wd, ex, tr, m["pieces"], xd, pk, mus, ffmpeg=ffmpeg, src=c["file"], mplan=mplan)
                       if pieces_path and sinfo.get("has_audio")
                       else (mus, None))  # FX3
        style_skips = []
        for lid in wanted:
            try:
                out_sec, lo = None, {}
                if pieces_path and by_id[lid].get("kind") == "canvas":
                    name = _render_pieces(ffmpeg, c["file"], m["pieces"], frame, encoder, wd, lid, sinfo, fade_ms,
                                          lim_live["maxSec"], ass, fdir, tr, thumb, ttl, mus, zoom=zoom, lut=lut,
                                          loud=ex.get("loud"), loud_out=lo, realism=realism)
                    out_sec = _pieces_out_sec(m, xd, thumb, lim_live["maxSec"])
                else:
                    name = rnd.render_variant(ffmpeg, c["file"], sinfo, c, by_id[lid], frame, encoder, wd, lut=lut,
                                              realism=realism)
                    if sty:  # RS4 (Codex RS verify): this layout cuts one piece of the save: only the colour fits
                        style_skips.append(_style_skip_note(by_id[lid]))
                files.append({"layout": lid, "file": name, "geometry": by_id[lid].get("geometry", "unverified"),
                              # validate's expected length: a re-cut clip is its pieces minus the cross-faded joins,
                              # not its first piece's start to its last piece's end
                              **({"outSec": out_sec} if out_sec is not None else {}),
                              "sourceAudioTracks": sinfo.get("audio_tracks"),
                              **({"loudness": lo["loudness"]} if lo.get("loudness") else {}),
                              **({"smoothSlowMotion": lo["smoothSlowMotion"]} if lo.get("smoothSlowMotion") else {}),
                              **({"thumbnail": True} if thumb and pieces_path and by_id[lid].get("kind") == "canvas" else {})})
                if by_id[lid].get("kind") == "canvas" and hook.get("score") is None:
                    hook = _hook_score(ffmpeg, wd, name, m if pieces_path else dict(m, pieces=[
                        {"start": c["start"], "end": c["end"], "kills": 0}]), "live-clip", ex)
                print(f"live-review {c['id']}/{lid}: rendered ({m['seconds'] if pieces_path else c['end'] - c['start']:.1f} s)")
            except ClipError as e:
                errors.append({"layout": lid, "error": str(e)[-300:]})
                failed += 1
                eprint(f"live-review {c['id']}/{lid}: FAILED")
        _drop_fonts(wd)
        rti.cleanup(wd)
        rmu.cleanup(wd)
        rsfx.cleanup(wd)
        _style_cleanup(wd)
        rreal.cleanup(wd)
        out_rows.append({"id": c["id"], "start": c["start"], "end": c["end"], "wallStart": c["wallStart"],
                         "source": os.path.basename(c["file"]), "sourcePath": c["file"],
                         "score": c["score"], "labels": c["labels"], "reasons": c["reasons"],
                         **({"pieces": m["pieces"]} if pieces_path else {}), "retimed": bool(c.get("retimed")),
                         "transition": dict(tr, joinSec=xd) if xd else None, "thumbnail": trec,
                         "title": tirec, "music": murec, "musicNote": _music_note(ex, pk, murec), "look": pk, "sfx": sfxrec, "style": strec, "realism": rlrec, "slowMotion": m.get("slowMotion"),
                         **({"styleNotApplied": style_skips} if style_skips else {}), "captions": cinfo, "hook": hook, "files": files,
                         "errors": errors})
        _look_remember(ex, pk if files else None, track=(mplan or {}).get("track", {}).get("id"), title=tirec)
        saved = not errors and _save_done_row(wd, rkey, out_rows[-1])
        progress_line("review", n, len(clips), f"clip {c['id']} {'failed' if errors else 'done'}")
        if saved:
            safepoint_line("review", n)
    rdoc = {
        "tool": "clipper", "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": "live-saves",
        "musicRecords": 1,  # D414: every clip entry carries "music"; a missing one is unknown (clip_publish)
        "saves": len(rows), "encoder": encoder, "frame": frame, "layoutsVersion": lay_doc.get("version"),
        "failed": failed, "matchGate": gate_info, "clips": out_rows,
    }
    write_json_atomic(os.path.join(a.out, RENDER), rdoc)
    _footage_record(a, "", a.out, rdoc, "live-clip")  # 6h D1 (D466): each row names its save file and wall start
    print(f"live-review: {len(rows)} save(s) -> {len(clips)} clip(s), {failed} failed render(s)")
    rc = 0
    if a.publish:
        rc = cmd_validate(a)
        _publish(a, a.out)
    if a.drop_used_saves and failed == 0 and rc == 0:
        replay_dir = None
        try:
            st_doc = load_json(os.path.join(resolve_data_dir(a.data_dir), "settings.json"))
            rf_val = (st_doc.get("folders") or {}).get("replays")
            if isinstance(rf_val, str) and os.path.isabs(rf_val):
                replay_dir = rf_val
        except (OSError, ValueError, ClipError):
            replay_dir = None
        gone = pub.drop_used_saves(window_files, replay_dir=replay_dir)
        print(f"live-review: {len(gone)} used replay save file(s) deleted (live clipper intermediates)")
    if getattr(a, "montage", False):
        status = _live_montage(a)
        rpath = os.path.join(a.out, RENDER)
        try:  # the shorts are already published: a status write (disk full, locked file) must not fail the job
            rdoc = load_json(rpath)
            rdoc["montage"] = status
            write_json_atomic(rpath, rdoc)
        except (OSError, ValueError, ClipError) as e:
            eprint(f"montage: status not saved to {RENDER} ({type(e).__name__})")
        if status["status"] != "made":
            print(f"montage: NOT MADE ({status['reason']}); the short clips are kept"
                  f"{' and published' if a.publish else ''}")
    if getattr(a, "long_video", False) and getattr(a, "recording", None):
        _long_video(a)  # D406: last; its outcome never changes the exit code (see DIR/long/long.json)
    return 0  # a montage outcome never changes the exit code (D322 proposed): see render.json `montage`


def _retime_live_clips(a, clips, matches_path, durations):
    """CL2 (triage F2): after the stream, each live clip is re-cut from the recording's detector hits: the kill
    groups in its live window, with their earlier kills and knocks, dead time cut (clip_montage.live_clip_pieces).
    Needs the recording's hits and its start time (matches.json recordStartUtc); without them, or with no group in a
    window, the clip keeps its live window. Sets c["pieces"] (file time) and returns how many clips changed."""
    import clip_montage as mont  # noqa: PLC0415
    try:
        mdoc = load_json(matches_path) if matches_path else {}
        rec0 = sig.parse_iso(mdoc.get("recordStartUtc"))
        hits_path = _own_hits(a) if getattr(a, "recording", None) else None
        if not rec0 or not hits_path:
            return 0
        hits, _ = sig.read_hits(hits_path, float(mdoc.get("duration") or 1e9))
        ranking = load_config("ranking", getattr(a, "ranking", None))
        cfg = load_config("montage", getattr(a, "montage_config", None))
        min_sec = float(load_config("live-clips", None)["minClipSec"])
        # the longest re-cut: the live-clip maximum minus the longest teaser (a re-cut is never split into parts)
        max_sec = (float(rl.effective_limits(resolve_data_dir(getattr(a, "data_dir", None)))["live-clip"]["maxSec"])
                   - float(rh.load_defaults()["teaserSec"]["max"]))
    except (ClipError, OSError, ValueError, KeyError) as e:
        eprint(f"live-review: clips keep their live windows ({type(e).__name__})")
        return 0
    gs, deaths = mont.groups(hits, ranking, cfg)
    clips.sort(key=lambda x: x["wallStart"])
    # recording time = file time + off; span = the part of the recording the clip's save file holds
    plan = []
    for c in clips:
        off = float(c["wallStart"]) - float(c["start"]) - rec0.timestamp()
        plan.append((c, off, (off, float(durations[c["file"]]) + off),
                     mont.groups_in(gs, float(c["start"]) + off, float(c["end"]) + off)))

    def held(g, span):  # seconds of the group's pieces inside a save file
        return sum(max(0.0, min(p["end"], span[1]) - max(p["start"], span[0]))
                   for p in mont._pieces(g["kills"], deaths, ranking, cfg, g["actions"]))

    # a kill group seen by several clips belongs to the one whose save file holds most of it (the earliest on a tie):
    # one clip shows the whole chain, and no two clips show the same kills
    owner = {}
    for c, _, span, sel in plan:
        for g in sel:
            if id(g) not in owner or held(g, span) > held(g, owner[id(g)][1]):
                owner[id(g)] = (c, span)
    n, last_end, gone = 0, None, []
    for c, off, span, sel in plan:
        mine = [g for g in sel if owner[id(g)][0] is c]
        if sel and not mine:  # its kills are shown by another clip: one clip, not the same kills twice
            keep = owner[id(sel[0])][0]
            keep["labels"] = list(dict.fromkeys(keep["labels"] + c["labels"]))
            keep["reasons"] = keep["reasons"] + c["reasons"]
            gone.append(c)
            continue
        lo = span[0] if last_end is None else max(span[0], last_end)
        ps = mont.live_clip_pieces(mine, deaths, ranking, cfg, min_sec, lo=lo, hi=span[1])
        if not ps:
            continue
        if sum(p["end"] - p["start"] for p in ps) > max_sec:  # too long for one clip: it keeps its live window
            eprint(f"live-review: {c['id']} keeps its live window (its kills need more than {max_sec:g} s)")
            continue
        last_end = ps[-1]["end"]
        c["pieces"] = [dict(p, start=round(p["start"] - off, 3), end=round(p["end"] - off, 3)) for p in ps]
        c["start"], c["end"] = c["pieces"][0]["start"], c["pieces"][-1]["end"]
        c["wallStart"] = round(c["start"] + off + rec0.timestamp(), 3)
        if c.get("anchor") is not None:
            c["anchor"] = min(max(float(c["anchor"]), c["start"]), c["end"])
        c["retimed"] = True
        n += 1
    for c in gone:
        clips.remove(c)
        print(f"live-review: clip {c['id']} joined the clip that holds its kills")
    return n


def _live_hook(c, ex, lim):
    """ED1 (D352) for one live clip: {pieces, seconds, peaks, medals, hook}. The clip's strongest medal (anchor) is
    the moment; with a teaser the clip is first cut to the maximum minus the teaser around it (D350). A clip re-cut
    from the recording (CL2) keeps its pieces."""
    anchor = c.get("anchor")
    pieces = [dict(p) for p in c.get("pieces") or [{"start": float(c["start"]), "end": float(c["end"]), "kills": 0}]]
    reel = {"pieces": pieces,
            "seconds": round(sum(p["end"] - p["start"] for p in pieces), 3),
            "peaks": [float(anchor)] if anchor is not None else [],
            "medals": [{"t": float(anchor), "w": 1.0, "label": (c.get("labels") or [None])[0]}] if anchor is not None else []}
    h = ex["hooks"].get("live-clip") or {"on": False, "teaserSec": 0}
    if not h["on"]:
        return dict(reel, hook={"on": False})
    strat = ex["hcfg"]["byType"]["live-clip"]["strategy"]
    (r,) = rl.split_reel(reel, lim["maxSec"] - rh.room_for(strat, h["teaserSec"]), 0)
    r, rec = rh.plan_hook(r, strat, h["teaserSec"], ex["hcfg"], max_sec=lim["maxSec"])
    return dict(r, seconds=round(sum(p["end"] - p["start"] for p in r["pieces"]), 3), hook=rec)


RENDER_STALL_SEC = 120  # a render that writes nothing this long is stopped (2026-11-12: NVENC hung after a GPU reset)
CPU_ENCODER = "libopenh264"


def _has_duration(ffprobe, path):
    """D442: a saved long-video part is usable again only when ffprobe reads a duration above zero."""
    try:
        return float(media_info(ffprobe, path).get("duration") or 0) > 0
    except (ClipError, OSError, ValueError, TypeError):
        return False


DONE_ROW = "done-row.json"  # D442: one finished clip's render row and the key of the inputs it was made from


def _file_identity(p):
    """D442: a file's identity for resume keys: normalised path, size and mtime (ns); None when it is not there."""
    try:
        s = os.stat(p)
    except (OSError, TypeError, ValueError):
        return None
    return [os.path.normcase(os.path.abspath(p)), s.st_size, s.st_mtime_ns]


def _row_key(c, layouts, encoder, frame, layouts_version, captions, targets=None, sources=None):
    """D442: the inputs of one clip's render, hashed: the candidate, the effective layouts (crop, input), encoder,
    frame, captions settings, targets, the source files' identity and the tool version."""
    import hashlib  # noqa: PLC0415
    blob = json.dumps([c, layouts, encoder, frame, layouts_version, captions, targets, sources, TOOL_VERSION],
                      sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _tree_identity(p, limit=500):
    """D442 (Codex round 2): a file's identity, or a folder's files (relative name, size, mtime), no content hash."""
    if not isinstance(p, str) or not p:
        return None
    if os.path.isfile(p):
        return _file_identity(p)
    if not os.path.isdir(p):
        return None
    out = []
    for root, dirs, files in os.walk(p):
        dirs.sort()
        for n in sorted(files):
            fp = os.path.join(root, n)
            try:
                s = os.stat(fp)
            except OSError:
                continue
            out.append([os.path.relpath(fp, p).replace(os.sep, "/"), s.st_size, s.st_mtime_ns])
            if len(out) >= limit:
                return out
    return out


def _caption_assets(opts, a=None):
    """The resolved speech model and tool: the given ones, else the default model folder (reel_captions.model_path),
    and a GPU model's fallback; each by its files' names, sizes and mtimes."""
    o = dict(opts or {})
    if not o.get("whisper_model") and a is not None:
        try:
            o["whisper_model"] = rcap.model_path(resolve_data_dir(getattr(a, "data_dir", None)), rcap.load_config(),
                                                 getattr(a, "whisper_model", None))
        except (OSError, KeyError, ValueError, ClipError):
            o["whisper_model"] = None
    fb = o.get("fallback") if isinstance(o.get("fallback"), dict) else {}
    return {"bin": _tree_identity(o.get("whisper_bin")), "model": _tree_identity(o.get("whisper_model")),
            "fallback": _tree_identity(fb.get("whisper_model"))}


def _stable_extras(ex):
    """The review settings without what rendering itself changes (the look history)."""
    lk = ex.get("look")
    return dict(ex, look=({k: v for k, v in lk.items() if k != "history"} if isinstance(lk, dict) else lk))


def _style_identity(ex, c):
    """The reel style this live clip gets (the same pick _style_pick makes), its effective tuning and its files."""
    dd = ex.get("reelStyles")
    if not dd:
        return None
    try:
        st = rstyle.pick(dd, STYLE_TYPE.get("live-clip"), (c["id"], os.path.basename(c["file"])))
        if not st:
            return {"style": None}
        return {"id": st["id"], "effective": rstyle.effective(st),
                "files": _tree_identity(os.path.join(rstyle.styles_root(dd), st["id"]))}
    except (OSError, KeyError, ValueError, TypeError, ClipError) as e:
        return {"error": type(e).__name__}  # not known: never equal to a good pick's key


def _sidecars(wd):
    """The caption files beside a reel (or their absence), bound into its marker (publication reads them)."""
    return {n: (_file_identity(os.path.join(wd, n)) or [None])[1:] or None
            for n in (rcap.TRANSCRIPT, *rcap.SUBS)}


def _drop_done_row(wd):
    """D442 (Codex review): the completion marker goes before a clip's files are made again, so a run cut short
    never leaves an old marker over new or half-made files. Codex round 3: the caption files go too, so a marker
    binds only the ones this render makes."""
    for n in (DONE_ROW, rcap.TRANSCRIPT, *rcap.SUBS):
        try:
            os.remove(os.path.join(wd, n))
        except FileNotFoundError:
            pass


def _save_done_row(wd, key, row):
    """D442: commits the marker after the media: the row plus each file's size and mtime (a file replaced later no
    longer matches). -> True when committed."""
    ids = {}
    if not row.get("files"):
        return False  # Codex round 2: no expected output, no marker (and no safe point)
    for fr in row.get("files") or []:
        ident = _file_identity(os.path.join(wd, str(fr.get("file") or "")))
        if not fr.get("file") or ident is None or ident[1] <= 0:
            return False
        ids[fr["file"]] = ident[1:]
    try:
        write_json_atomic(os.path.join(wd, DONE_ROW), {"key": key, "row": row, "files": ids, "sidecars": _sidecars(wd)})
        return True
    except (OSError, ClipError):
        return False  # only the resume shortcut is lost


def _done_row(wd, key):
    """D442 resume: the stored row of a clip made from the same inputs when every file of it is still the one the
    marker was written for (size and mtime) and not empty, else None (make it again)."""
    try:
        with open(os.path.join(wd, DONE_ROW), encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    row = d.get("row") if isinstance(d, dict) and d.get("key") == key else None
    ids = d.get("files") if isinstance(d, dict) else None
    if not isinstance(row, dict) or not row.get("files") or row.get("errors") or not isinstance(ids, dict):
        return None
    if d.get("sidecars") != _sidecars(wd):
        return None  # a caption file was removed, added or replaced since
    for fr in row["files"]:
        name = str(fr.get("file") or "")
        ident = _file_identity(os.path.join(wd, name))
        if not name or ident is None or ident[1] <= 0 or ids.get(name) != ident[1:]:
            return None
    return dict(row, resumed=True)


def _render_job(mk_argv, encoder, wd, part, what, progress=None):
    """Runs one reel render (mk_argv(encoder) -> argv writing `part` in wd) with the stall watch. A GPU render that
    fails, stalls or times out is tried once more on the CPU encoder (the part file is removed first). A timeout never
    raises: it comes back as a failed result, so one reel never stops the others. -> (CompletedProcess, encoder).
    progress (D502): run_tool's ffmpeg progress ({stage, total seconds, note}): seconds of this reel made.
    The CPU retry is never silent (D502): a ujwalam-warn line says why, and the task shows it."""
    if cc.safe_path() and encoder != CPU_ENCODER:  # D502: the watchdog's retry after a stall uses the CPU encoder
        encoder = CPU_ENCODER

    def once(enc):
        try:
            return rnd.run_tool(mk_argv(enc), cwd=wd, timeout=1800, watch=part, stall_sec=RENDER_STALL_SEC, progress=progress)
        except subprocess.TimeoutExpired:
            return subprocess.CompletedProcess([], 1, "", "timed out after 1800 s")
    r = once(encoder)
    if r.returncode != 0 and encoder != CPU_ENCODER:
        eprint(f"{what}: the {encoder} render did not finish ({r.stderr.strip()[-120:]}); trying again on the CPU")
        cc.warn_line("cpu-encoder", "the graphics card encoder did not finish a video, so it was made on the processor")
        try:
            os.remove(os.path.join(wd, part))
        except OSError:
            pass
        encoder = CPU_ENCODER
        r = once(encoder)
    return r, encoder


def _render_smooth(ffmpeg, src, pieces, frame, wd, mk_argv, encoder, part, what, layout=None, progress=None):
    """D476: _render_job with the slowed spans made smooth first (clip_slowmo.smooth_prepare: motion interpolation with
    a shutter blur instead of repeated frames). mk_argv(encoder, smooth) -> argv. A render that fails with the smooth
    spans is made once more without them (today's path), and the record says so. -> (CompletedProcess, encoder,
    record for render.json or None). The span files go on every path."""
    try:
        spans, srec = slowmo.smooth_prepare(ffmpeg, src, pieces, frame, wd, layout=layout)
        r, enc = _render_job(lambda e: mk_argv(e, spans or None), encoder, wd, part, what, progress=progress)
        if r.returncode != 0 and spans:
            eprint(f"{what}: the render with smooth slow motion did not finish; trying again with frames repeated")
            cc.warn_line("smooth-slowmo", "smooth slow motion did not render, so the slowed parts repeat frames")
            srec = slowmo.smooth_failed(srec, r.stderr or "")
            try:
                os.remove(os.path.join(wd, part))
            except OSError:
                pass
            r, enc = _render_job(lambda e: mk_argv(e, None), encoder, wd, part, what, progress=progress)
        return r, enc, srec
    finally:
        slowmo.smooth_cleanup(wd)


def _loud_plan(wd, mk_gain, tgt, parts=None):
    """D440: (gain dB or None, record) for one render from the audio-only pre-pass (clip_loudness.plan). mk_gain(gain)
    -> the render argv; parts: [(argv builder(gain), seconds)] instead (the long video's batches). Never raises: a
    failed pre-pass renders as before."""
    import clip_loudness as cl  # noqa: PLC0415
    try:
        cfg = cl.load_cfg()
        build = (lambda g: [(b(g), s) for b, s in parts]) if parts else (lambda g: [(mk_gain(g), 1.0)])
        with cc.doing("Measuring the sound level"):  # D502 review 3: the heartbeat note
            return cl.plan(build, rnd.run_tool, wd, tgt, cfg)
    except Exception as e:  # noqa: BLE001
        return None, {"target": tgt, "status": "failed", "reason": f"{type(e).__name__}: {str(e)[-160:]}"}


def _loud_check(ffmpeg, path, rec, what):
    """D440 measure-after: the rendered file's loudness and true peak into the record (status ok, or missed when it is
    more than toleranceLu off the target or above -1 dBTP: the limiter could not let the mix reach it)."""
    import clip_loudness as cl  # noqa: PLC0415
    if not rec or rec.get("status") != "planned":
        return rec
    try:
        res = cl.check(ffmpeg, path, rec["target"], cl.load_cfg())
    except Exception as e:  # noqa: BLE001
        return dict(rec, status="unchecked", reason=f"{type(e).__name__}: {str(e)[-160:]}")
    print(f"{what}: loudness {res['lufs']} LUFS (target {rec['target']:g}, gain {rec['gainDb']:+.1f} dB), "
          f"true peak {res['truePeak']} dBTP{'' if res['ok'] else ' - MISSED'}")
    return dict(rec, after=res, status="ok" if res["ok"] else "missed")


def _render_pieces(ffmpeg, src, pieces, frame, encoder, wd, lid, sinfo, fade_ms, max_sec, ass=None, fdir=None,
                   transition=None, thumbnail=None, title=None, music=None, zoom=None, lut=None, loud=None, loud_out=None,
                   realism=None):
    """A canvas layout rendered from pieces (teaser + clip) with optional captions, the RP1 transition, the RP6
    start frame and the RP4 title card -> '<layout>.mp4'."""
    import clip_montage as mont  # noqa: PLC0415
    name = f"{lid}.mp4"
    def mk(enc, gain=None, smooth=None):
        return mont.render_argv(ffmpeg, src, pieces, frame, rnd.ENCODERS[enc], rnd.AUDIO, fade_ms, name + ".part",
                                audio_tracks=max(1, int(sinfo.get("audio_tracks") or 1)) if sinfo.get("has_audio") else 0,
                                max_sec=max_sec, captions=ass, fontsdir=fdir, transition=transition, thumbnail=thumbnail,
                                title=title, music=music, zoom=zoom, lut=lut, gain_db=gain, realism=realism, smooth=smooth)
    gain, lrec = _loud_plan(wd, lambda g: mk(encoder, g), loud) if sinfo.get("has_audio") else (None, None)  # D440
    r, _, srec = _render_smooth(ffmpeg, src, pieces, frame, wd, lambda enc, sm: mk(enc, gain, sm), encoder,
                                name + ".part", f"render {lid}")
    if loud_out is not None and srec:
        loud_out["smoothSlowMotion"] = srec
    if r.returncode != 0:
        try:
            os.remove(os.path.join(wd, name + ".part"))
        except OSError:
            pass
        raise ClipError(f"render {lid} failed: {r.stderr.strip()[-300:]}")
    os.replace(os.path.join(wd, name + ".part"), os.path.join(wd, name))
    if loud_out is not None:
        loud_out["loudness"] = _loud_check(ffmpeg, os.path.join(wd, name), lrec, f"render {lid}")
    return name


def _live_montage(a):
    """live-review --montage (D322 proposed): kill montages and match reels of the stream's H recording, cut from its
    V recording, into DIR/montage (cmd_montage, published with --publish). Runs after the short clips are rendered and
    published, so nothing here can lose them. -> {"status": made|failed|skipped, "reason", "rc"?, "videos"?}."""
    rec = getattr(a, "recording", None)
    if not rec or not os.path.isfile(rec):
        return {"status": "skipped", "reason": "no H recording of the stream (--recording)"}
    if not v_recording(rec, getattr(a, "v_recording", None)):
        return {"status": "skipped", "reason": "no V recording of the stream (--v-recording)"}
    try:
        if not _own_hits(a) and not getattr(a, "detect_ran", False):
            a.detect_ran = True
            cmd_detect(a)  # the montage needs the kills of the whole recording (HeavyJobLock inside)
        if not _own_hits(a):
            why = getattr(a, "detect_error", None)
            return {"status": "failed", "reason": f"the kills could not be read: {why}" if why
                    else "no detector hits for the stream's recording"}
        rc = cmd_montage(argparse.Namespace(**{**vars(a), "hits": None}))
    except Exception as e:  # noqa: BLE001 - any montage error is reported; the short clips stay as they are
        eprint(f"montage: FAILED: {type(e).__name__}: {str(e)[-200:]}")
        return {"status": "failed", "reason": f"{type(e).__name__}: {str(e)[-200:]}"}
    videos = 0
    try:
        videos = sum(1 for r in load_json(os.path.join(a.out, "montage", REPORT)).get("results", []) if r.get("ok"))
    except ClipError:
        pass
    if rc:
        return {"status": "failed", "rc": rc, "videos": videos,
                "reason": f"a montage file failed its check (exit {rc}); {videos} passing video(s) kept"}
    return {"status": "made", "rc": 0, "videos": videos,
            "reason": f"{videos} montage/reel video(s)" if videos else "no montage or reel in this recording"}


def _long_video(a):
    """D406 long highlights video of the H recording (long_video.py) into DIR/long, published with --publish. Runs
    last, after the shorts and reels, so nothing here can lose them. Writes DIR/long/long.json (the studio reads it:
    a recording is kept until it says made, skipped or off). -> {"status": made|skipped|off|failed, "reason", ...}."""
    import long_video as lv  # noqa: PLC0415
    out = os.path.join(a.out, lv.SUBDIR)
    os.makedirs(out, exist_ok=True)
    # Astra review: one long render per run folder. A second one would clear the first one's attempt folders (its
    # soundtrack and parts) below. The busy run writes no long.json: the run that holds the folder owns it.
    guard = HeavyJobLock(out, job="long video")
    try:
        guard.__enter__()
    except ClipError:
        eprint("long video: not started: another long video render is using this run folder")
        return {"status": "failed", "reason": "another long video render is using this run folder"}
    try:
        lv.clear_attempts(out)  # abandoned theme soundtrack from an interrupted render
        lv.clear_attempts(os.path.join(out, "clips", lv.CLIP_ID))  # Codex D406: every path, before any early return
        progress_line("long", 0, 0, "planning the long highlights video")  # D532: total 0 = amount not known yet
        try:
            status = _long_video_steps(a, lv, out)
        except Exception as e:  # noqa: BLE001 - any error is reported; the shorts and reels stay as they are
            eprint(f"long video: FAILED: {type(e).__name__}: {str(e)[-200:]}")
            status = {"status": "failed", "reason": f"{type(e).__name__}: {str(e)[-200:]}"}
        rec = getattr(a, "recording", None)
        status = dict(status, createdAt=_now(), flag=lv.FLAG, recording=os.path.basename(rec) if rec else None,
                      **lv.recording_identity(rec))
        try:  # Codex: still under the lock, so a later render's outcome is never overwritten by this one
            write_json_atomic(os.path.join(out, lv.STATUS), status)
        except (OSError, ClipError) as e:
            eprint(f"long video: status not saved ({type(e).__name__}); the recording is kept")
    finally:
        guard.__exit__(None, None, None)
    print(f"long video: {status['status'].upper()} ({status.get('reason')})")
    progress_line("long", 1, 1, f"long video {status['status']}")
    return status


def cmd_long(a):
    """D406: the long highlights video alone, as its own job after the clip job (record-clips runs it off air and with no
    recording running; Codex D406 P1). The outcome is in DIR/long/long.json; the exit code is 0 unless it failed."""
    status = _long_video(a)
    return 0 if status.get("status") in ("made", "skipped", "off") else 1


def _long_video_steps(a, lv, out):
    import long_theme  # noqa: PLC0415
    data_dir = resolve_data_dir(a.data_dir)
    if not lv.on(data_dir):
        return {"status": "off", "reason": f"the long highlights video is switched off (flag {lv.FLAG})"}
    rec = getattr(a, "recording", None)
    if not rec or not os.path.isfile(rec):
        return {"status": "skipped", "reason": "the stream was not recorded"}
    if not _own_hits(a) and not getattr(a, "detect_ran", False):
        a.detect_ran = True
        cmd_detect(a)  # the moments need the kills of the whole recording (HeavyJobLock inside)
    hits_path = _own_hits(a)
    if not hits_path:
        return {"status": "failed", "reason": "no detector hits for the recording"}
    ffmpeg, ffprobe = _tools(a)
    info = media_info(ffprobe, rec)
    if not info.get("has_audio"):
        return {"status": "failed", "reason": "the recording has no sound"}
    hits, _ = sig.read_hits(hits_path, info["duration"])
    ranking = load_config("ranking", a.ranking)
    mcfg = load_config("montage", getattr(a, "montage_config", None))
    cfg = lv.load_config()
    theme = long_theme.active(data_dir, cfg, os.path.basename(rec))
    if theme:
        cfg = dict(cfg, padSec=theme["padSec"])
    matches, _ = _reel_matches(a, hits_path, info["duration"])
    tr = theme["transition"] if theme else lv.transition(data_dir, cfg, rt)
    view = _footage_view(a, lv.SUBDIR)  # 6h D2 (D466): at most 30 % from posted short videos; reused footage dropped first
    w0 = fl.wall_start(rec, getattr(a, "record_start", None))
    pen = cap_fn = None
    if view is not None:
        fcfg = fl.load_config()
        rname = os.path.basename(rec)
        used = fl.long_penalty(view, fcfg)
        pen = lambda g: (float(fcfg["weights"]["score"]), float(fcfg["weights"]["overlap"]),  # noqa: E731
                         used(fl.span(rname, g["start"], g["end"], w0)))
        cap_fn = lambda segs: fl.long_limit(segs, lambda g: fl.span(rname, g["start"], g["end"], w0), view, fcfg)  # noqa: E731
    p = lv.plan(hits, ranking, mcfg, info["duration"], matches, cfg, tr, penalty=pen, limit=cap_fn)
    if p.get("droppedAsPosted"):
        print(f"long video: {p['droppedAsPosted']} moment(s) left out: already in posted short videos (limit "
              f"{float(fl.load_config()['limits']['longMaxPostedShortShare']) * 100:.0f} %)")
    if p["status"] != "planned":
        return p
    print(f"long video: {p['moments']} moment(s) -> {len(p['segments'])} segment(s), {p['seconds']:.0f} s, "
          f"{p['dropped']} lowest-scored segment(s) dropped to fit")
    wd = os.path.join(out, "clips", lv.CLIP_ID)
    os.makedirs(wd, exist_ok=True)
    frame = cfg["frame"]
    tracks = max(1, int(info.get("audio_tracks") or 1))
    import long_teaching as lt  # noqa: PLC0415 - LV1a (D421): word captions and chapter cards (flag long-video-teaching)
    import detector_pass as dp  # noqa: PLC0415
    # LV1b/LV1c (D422/D423): the callout's HUD box from the run's game pack and the path's tag colour from the game's
    # data, placed with the detect pass's game area
    try:  # Codex: an optional overlay input never stops the video
        summ = load_json(os.path.join(a.out, dp.SUMMARY))
    except (ClipError, OSError):
        summ = {}
    if not isinstance(summ, dict):
        summ = {}
    ctx = lt.context(data_dir, cfg, getattr(a, "whisper_bin", None), getattr(a, "whisper_model", None),
                     pack=_gate_pack(a), layout=summ.get("layout"), rec_size=(info.get("width"), info.get("height")),
                     game=summ.get("game"), seed=os.path.basename(rec), theme=theme)
    infos = []

    def overlay(chunk, first, adir):
        with cc.doing("Writing the teaching notes and captions"):  # D502 review 3: the heartbeat note (speech model)
            ass, fd, inf = lt.batch_overlay(ffmpeg, rec, chunk, first, tr, frame, adir, ctx)
        # C1: the batch's caption lines move to where it starts in the video (batch joins are cross-faded since
        # 2026-12-10, so a batch starts one join earlier than the end of the one before); batches come in order
        at = lv.batch_starts(segs, cfg["batchPieces"], tr)[len(infos)]
        inf = dict(inf, cues=[(a0 + at, b0 + at, t) for a0, b0, t in inf.get("cues") or []])
        try:
            fx, nc = lt.batch_callouts(chunk, tr, frame, ctx)
        except (ClipError, KeyError, TypeError, ValueError) as e:  # a bad callout setting: the video without callouts
            fx, nc = None, 0
            inf = dict(inf, reason=f"callouts not drawn: {e}"[-200:])
        infos.append(dict(inf, callouts=nc))
        # Codex round 2: an overlay prepared only in part (no captions, no callouts, a reason) is never kept for a resume
        degraded = bool(inf.get("reason")) or inf.get("status") in ("failed", "partial")
        return {"ass": ass, "fontsdir": fd, "fx": fx, "degraded": degraded}

    def overlay_failed(i, stderr):  # the batch was rendered again without its overlay: nothing of it is on screen
        infos[i] = dict(infos[i], status="failed", cards=0, chapters=0, cardStyles=[], callouts=0, paths=0,
                        reason=f"burning the overlay failed: {(stderr or '').strip()[-120:]}")
    # D440: one loudness gain for the whole video from an audio-only pre-pass of every batch
    enc0 = rnd.pick_encoder(a.encoder)

    def audio_parts(music=None):
        return lv.batch_parts(ffmpeg, rec, p["segments"], frame, rnd.ENCODERS[enc0], rnd.AUDIO, int(mcfg["audioFadeMs"]),
                              tr, cfg["batchPieces"], tracks, music=music)

    # D459: Settings > Clips > Slow motion and Realism look for the long video. Slow motion: the first kill of the best
    # segments (at most longMaxPerVideo; the length does not change). Realism replaces the theme's colour balance.
    slow = _ramp_spec({"slowMotion": data_dir}, "long", None)
    segs = lv.plan_ramps(p["segments"], slow, int(slowmo.defaults()["slowMotion"]["longMaxPerVideo"]))
    pdir = os.path.join(wd, lv.PARTS_DIR)  # the batches render with this folder as cwd: the look's LUT goes there
    os.makedirs(pdir, exist_ok=True)
    realism, rlrec, _ = rreal.for_render(data_dir, "long", pdir, frame, (os.path.basename(rec), "long"))
    grade = None if realism else (theme["grade"] if theme else None)
    # D476: no theme music loop (a made-here synth bed): the long video keeps the game sound only
    gain, lrec = _loud_plan(wd, None, _loud_target(data_dir), parts=audio_parts(None))
    smooth_recs = []  # D476: one smooth slow-motion record per batch with a slow moment
    n_parts = sum(1 for _ in lv.batches(segs, cfg["batchPieces"]))
    ok, expected, err = lv.render(ffmpeg, rec, segs, frame, enc0, wd, tracks,
                                  int(mcfg["audioFadeMs"]), tr, cfg["batchPieces"], _render_job, rnd.run_tool,
                                  rnd.ENCODERS, rnd.AUDIO, overlay=overlay if ctx else None,
                                  overlay_failed=overlay_failed, gain_db=gain, music=None,
                                  grade=grade, realism=realism, smooth_out=smooth_recs,
                                  # D442: one line per finished batch: the studio's pause point. D502: done of all
                                  # parts (was total 0 = unknown), and seconds of each part while it renders
                                  on_part=lambda n: (progress_line("long", n, n_parts, f"part {n} of {n_parts} done", unit="part"),
                                                     safepoint_line("long", n)),
                                  progress_stage="long",
                                  part_ok=lambda pth: _has_duration(ffprobe, pth),
                                  # review HIGH-1: the picture is copied at the join only when all files match
                                  stream_facts=lambda pth: lv.video_facts(ffprobe, pth))
    if ok:
        lrec = _loud_check(ffmpeg, os.path.join(wd, lv.FILE), lrec, "long video")
        try:  # C1: one caption file for the whole video from every batch's lines (what was said stays, overlay or not)
            rcap.write_cues([c for i in infos for c in i.get("cues") or []], wd)
        except OSError as e:
            eprint(f"long video: caption files not written ({type(e).__name__})")
    teach = lt.merge_info(infos if ctx else [])
    files, errors = [], []
    if ok:
        files.append({"layout": lv.LAYOUT, "file": lv.FILE, "geometry": "canvas", "sourceAudioTracks": tracks})
    else:
        errors.append({"layout": lv.LAYOUT, "error": err})
    kills = sum(g["kills"] for g in p["segments"])
    write_json_atomic(os.path.join(out, RENDER), {
        "tool": lv.TOOL, "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": os.path.basename(rec),
        "musicRecords": 1,  # D414: never treated as a legacy clip by posting
        "frame": frame, "configVersion": cfg.get("version"), "transition": tr,
        **({"theme": {"id": theme["id"], "version": theme["version"]}} if theme else {}),
        "flash": "no flash effect: sliding join" if theme else "no flash effect: cross fade or cut only",
        "failed": 0 if ok else 1,
        "clips": [{"id": lv.CLIP_ID, "start": 0.0, "end": expected, "score": round(sum(g["score"] for g in p["segments"]), 3),
                   "labels": [], "kills": kills, "pieces": p["segments"], "dropped": p["dropped"],
                   "captions": teach["captions"], "chapters": teach["chapters"],
                   "cardStyles": teach["cardStyles"], "callouts": teach["callouts"],
                   "paths": teach["paths"],
                   "music": None,
                   "musicNote": "no music bed: game sound only (D476: the made-here theme music is never used)",
                   "loudness": lrec,
                   "realism": rlrec,  # D459
                   "slowMotion": [{"start": g["start"], "at": g["ramp"]["at"], "factor": g["ramp"]["factor"]}
                                  for g in segs if g.get("ramp")],
                   **({"smoothSlowMotion": smooth_recs} if smooth_recs else {}),  # D476
                   "files": files, "errors": errors}]})
    if ok:  # 6h D1 (D466): the used-footage ledger, from the same segments that were rendered
        _footage_record(a, lv.SUBDIR, out, {"recording": os.path.basename(rec), "clips": [
            {"id": lv.CLIP_ID, "kind": "long", "pieces": p["segments"], "files": files}]}, "long", wall0=w0)
    if not ok:
        return {"status": "failed", "reason": err[:200]}
    res = val.validate_file(ffmpeg, ffprobe, os.path.join(wd, lv.FILE), None, frame, {"targets": []},
                            decode=not getattr(a, "no_decode", False), source_tracks=tracks)
    if not lv.duration_ok(res["facts"]["duration"], expected):
        res["ok"] = False
        res["issues"].append(f"duration {res['facts']['duration']:.1f}s (want {expected:.1f}s)")
    if lv.over_cap(res["facts"]["duration"], cfg):  # Codex D406: never published over maxSec, whatever the tolerance
        res["ok"] = False
        res["issues"].append(f"duration {res['facts']['duration']:.1f}s is over the {float(cfg['maxSec']):.0f}s cap")
    if not res["ok"] and lv.only_pixel_format(res["issues"]):
        # D531 (2026-11-24: a whole render thrown away for "pixel format yuv444p"): the picture is converted to 4:2:0
        # once (CPU, the speed stage's threads) and checked again; the backup method is said on the task.
        fixed, why = lv.fix_pixel_format(ffmpeg, os.path.join(wd, lv.FILE), threads=getattr(a, "threads", 1) or 1)
        if fixed:
            cc.warn_line("long-yuv420p", "the long video picture was converted to the posting format (4:2:0)")
            res = val.validate_file(ffmpeg, ffprobe, os.path.join(wd, lv.FILE), None, frame, {"targets": []},
                                    decode=not getattr(a, "no_decode", False), source_tracks=tracks)
            if not lv.duration_ok(res["facts"]["duration"], expected):
                res["ok"] = False
                res["issues"].append(f"duration {res['facts']['duration']:.1f}s (want {expected:.1f}s)")
        else:
            res["issues"].append(f"the 4:2:0 conversion failed: {why}"[:160])
    if not res["ok"]:
        try:
            os.remove(os.path.join(wd, lv.FILE))
        except OSError:
            pass
    write_json_atomic(os.path.join(out, REPORT), {
        "tool": lv.TOOL, "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": os.path.basename(rec),
        "files": 1, "failed": 0 if res["ok"] else 1,
        "results": [{"id": lv.CLIP_ID, "layout": lv.LAYOUT, "file": lv.FILE, "geometry": "canvas",
                     "captions": teach["captions"]["status"], **res}]})
    if not res["ok"]:
        return {"status": "failed", "reason": f"the long video failed its check: {'; '.join(res['issues'])[:160]}"}
    published = 0
    long_pub = getattr(a, "publish_long", None) or getattr(a, "publish", None)
    if long_pub:
        sub = argparse.Namespace(**{**vars(a), "out": out, "publish": long_pub})
        published = len(_publish(sub, out, run_name=os.path.basename(a.out), rec_start=rec))
    return {"status": "made", "reason": f"{p['seconds'] / 60:.1f} minutes from {len(p['segments'])} moment(s)",
            "seconds": expected, "segments": len(p["segments"]), "dropped": p["dropped"], "published": published,
            "teaching": teach}


KIND_TYPE = {"M": "montage", "W": "match-reel", "I": "impact-play", "L": "live-clip"}  # clip id prefix -> reel type (CL1)


# ---------------------------------------------------------------- ED1 hook and ED2 captions (D352, D353)

def _loud_target(data_dir):
    import clip_loudness as cl  # noqa: PLC0415
    return cl.target(data_dir)


def _reel_extras(a, data_dir):
    """The payoff-first hook settings (flag reel-hook + Settings > Clips) and the burned-in caption settings (flag
    reel-captions) for one run."""
    hcfg = rh.load_defaults()
    ccfg = rcap.load_config()
    cap_on = rcap.on(data_dir, ccfg)
    th_on = rth.on(data_dir)
    ti_on = rti.on(data_dir)
    mu_on = rmu.on(data_dir)
    lcfg = look.load_config() if look.on(data_dir) else None  # FX1 (D411): the clip look, picked per reel
    look_now = look.effective(data_dir, lcfg) if lcfg else None
    tracks, mlcfg = _look_library(data_dir, look_now) if lcfg else ([], None)  # FX4: the user's music folder
    # FX6 (D429): the tick alone; a stored track is reused without the runtime, new ones need it (music_gen.make)
    ai = bool(lcfg and mlcfg and mgen.SOURCE in (look_now["music"].get("sources") or []))
    return {"hooks": rh.active(data_dir, hcfg), "hcfg": hcfg, "cap_on": cap_on, "ccfg": ccfg,
            "clean": rcap.clean_flags(data_dir) if cap_on else None,
            "look": ({"cfg": lcfg, "look": look_now, "override": look.override_from_env(lcfg), "tracks": tracks,
                      "mlcfg": mlcfg, "dataDir": data_dir, "history": look.load_history(data_dir), "ai": ai,
                      # each part of the look obeys its own switch (Codex review): music = reel-music, transitions =
                      # reel-transitions, name = the clip-look switch itself (the old reel-title switch is retired)
                      "gates": {"music": mu_on, "transitions": flag_on(data_dir, rt.FLAG), "name": True}} if lcfg else None),
            "transition": rt.active(data_dir),  # RP1: None = hard cut (flag off, or the user chose Cut)
            "reelStyles": data_dir if rstyle.on(data_dir) else None,  # RS4 (D412): styles picked per reel (flag reel-styles)
            "realism": data_dir,  # RL4 (D445): Settings > Clips > Clip look > Realism look, per reel type (D459: random)
            "slowMotion": data_dir,  # D459: Settings > Clips > Slow motion, per edit type (on by default)
            "thumb": rth.load_config() if th_on else None,  # RP6: the start frame (flag reel-thumbnail)
            "brand": rth.brand() if th_on else None,
            "title": rti.load_config() if ti_on else None,  # FX2: the name display (flag clip-look, or the retired reel-title)
            "tbrand": rth.brand() if ti_on else None,
            "music": rmu.load_config() if mu_on else None,  # the FX4 duck of a song (flag reel-music); D476: no made-here bed
            "style": rcap.load_style(ccfg) if cap_on else None,
            "loud": _loud_target(data_dir),  # D440: the loudness target of finished reels (None = as recorded)
            "safe": caps.safe_area(load_config("targets", getattr(a, "targets", None))),
            "opts": {"whisper_bin": getattr(a, "whisper_bin", None),
                     **rcap.model_opts(data_dir, ccfg, getattr(a, "whisper_model", None))}}


def _thumbnail(ffmpeg, src, reel, typ, frame, wd, ex, matches=None):
    """RP6 (D366): the start frame of a reel -> (bare PNG name or None, record for render.json or None)."""
    if not ex.get("thumb"):
        return None, None
    mt = next((x for x in matches or [] if reel.get("match") is not None and x.get("index") == reel.get("match")), None)
    facts = dict(reel, **({"resultText": mt.get("result"), "mode": mt.get("mode")} if mt else {}))
    rec = rth.make(ffmpeg, src, facts, typ, frame, ex["safe"], wd, ex["thumb"], ex.get("brand"))
    if rec.get("error"):
        eprint(f"thumbnail: not made ({rec['error'][-120:]}); the reel opens without it")
    return rec.get("file"), rec


STYLE_TYPE = {"match-reel": "reel", "live-clip": "reel", "impact-play": "impact", "montage": "montage"}  # RS4 (D412)


def _style_pick(ex, typ, m, pk, *seed_parts):
    """RS4 (D412): this reel's style (reel_style.pick: the one chosen for the type, or a seeded pick with the pool) with
    the user's tuning, and what it changes before the timeline: the pace (long pieces cut into shots of the style's
    length; a kill is never cut through), the name style and the music energy target. No style: everything as before.
    -> (style parts or None, m, pk)."""
    dd = ex.get("reelStyles")
    st = rstyle.pick(dd, STYLE_TYPE.get(typ), seed_parts) if dd else None
    if not st:
        return None, m, pk
    eff = dict(rstyle.effective(st), id=st["id"], name=st["name"])
    if eff["cuts"]:
        keep = list(m.get("peaks") or [])
        rs = _ramp_spec(ex, typ, eff)  # D459: the user's slow motion (off wins; else the style's ramp, else the default)
        if rs and keep:  # the first kill keeps a shot long enough for its speed ramp (slow part + catch-up)
            keep[0] = (keep[0], ramp_keep_sec(rs))
        ps = rstyle.pace(m["pieces"], float(eff["cuts"]["shotSec"]), keep=keep)
        if len(ps) != len(m["pieces"]):
            m = dict(m, pieces=ps, seconds=round(sum(p["end"] - p["start"] for p in ps), 3))
    if eff["music"] and eff["music"].get("energyLevel") is not None:
        m = dict(m, styleMusicEnergy=float(eff["music"]["energyLevel"]))
    if pk and pk.get("name") and eff["text"] and eff["text"].get("nameStyle") and pk["name"] != eff["text"]["nameStyle"]:
        pk = dict(pk, name=eff["text"]["nameStyle"], nameFrom="style")  # only when the name part is on
    return eff, m, pk


def ramp_keep_sec(rs):
    """D459 review: the shot length a speed ramp needs (reel_style.ramp_for: lead-in, slow part, catch-up at the ramp's
    own catchUp, end margin), so a style ramp with a catch-up other than 2 is not cut short and silently dropped."""
    f, sec, g = float(rs["factor"]), float(rs["sec"]), float(rs.get("catchUp") or 2.0)
    return 0.15 + sec + sec * (1.0 / f - 1.0) * g / (g - 1.0) + 0.15


def _ramp_spec(ex, typ, sty):
    """D459: the slow motion this reel gets (clip_slowmo.ramp_spec): the user's off wins over a style's own ramp; a
    style ramp is kept; else the default ramp at the user's factor. Without the slowMotion extra (older callers) only
    the style's ramp, as before."""
    dd = ex.get("slowMotion") if isinstance(ex, dict) else None
    try:
        # D459 review: the edit types that are not reel styles (long, beatdrop) are their own slow-motion type
        setting = slowmo.for_type(dd, STYLE_TYPE.get(typ, typ)) if dd else None
    except (OSError, ValueError, KeyError, TypeError) as e:
        eprint(f"slow motion: settings not read ({type(e).__name__}); the style's own slow motion only")
        setting = None
    return slowmo.ramp_spec(setting, (sty or {}).get("ramps"))


def _style_render_plan(sty, m, xd, vrec, wd, captions=False, ramp="style"):
    """RS4 (D412): the style's zoom pulses (on the kills, off the joins), one speed ramp on the first kill it fits
    around (not with captions: slow motion would put the words out of step), and the LUT fitted to this reel's own
    footage (written to wd; lut3d once, after the joins). -> (m, zoom or None, lut file name or None, style record).
    ramp (D459): "style" = the style's own ramp (as before); else the clip_slowmo.ramp_spec result (None = no slow
    motion at all). Without a style the ramp alone is planned; its record goes to m["slowMotion"] (style record None)."""
    ramp_in = (sty or {}).get("ramps") if ramp == "style" else ramp
    if not sty and not ramp_in:
        return m, None, None, None
    ps, peaks = [dict(p) for p in m["pieces"]], sorted(m.get("peaks") or [])
    rec = {"id": sty["id"], "name": sty["name"], "pace": (sty["cuts"] or {}).get("shotSec"),
           "transitions": (sty["transitions"] or {}).get("mode")} if sty else None
    zoom = rstyle.zoom_for(sty["zooms"], rstyle.reel_moments(ps, xd, peaks), rstyle.join_windows(ps, xd)) if sty else None
    if zoom:
        rec["zoom"] = {"times": zoom["times"], "scale": zoom["scale"]}
    slow = None
    if ramp_in and captions:
        slow = {"skipped": "captions are burned in: slow motion would put the words out of step"}
    elif ramp_in:
        for i, p in enumerate(ps):
            k = next((t for t in peaks if p["start"] <= t < p["end"]), None)
            r = rstyle.ramp_for(ramp_in, p, k) if k is not None else None
            if r:
                ps[i] = dict(p, ramp=r)
                slow = {"piece": i, "at": r["at"], "factor": r["factor"], "from": ramp_in.get("source", "style")}
                if rec is not None:
                    rec["ramp"] = {"piece": i, "at": r["at"], "factor": r["factor"]}
                break
    out_m = dict(m, pieces=ps, **({"slowMotion": slow} if slow else {}))
    if not sty:
        return out_m, None, None, None
    lut = None
    if sty["colour"]:
        ref = rstyle.clip_colour(vrec, ps)
        rec["colour"] = rstyle.write_lut(os.path.join(wd, rstyle.LUT_FILE), sty["colour"], sty["colour"]["strength"], ref)
        lut = rstyle.LUT_FILE
    if m.get("styleMusicEnergy") is not None:
        rec["musicEnergy"] = m["styleMusicEnergy"]
    return out_m, zoom, lut, rec


STYLE_CANVAS_ONLY = "pace, joins, zoom pulses and slow motion"


def _style_skip_note(layout):
    """RS4 (Codex RS verify): a non-canvas layout (crop, fill, stack) renders one continuous piece of the save through
    its own geometry, so it gets the style's colour only. -> the clip row's plain-word note for that layout."""
    return {"layout": layout["id"], "kind": layout.get("kind"),
            "note": f"style not applied: {layout['id']} ({layout.get('kind')} layout gets the colour only; "
                    f"{STYLE_CANVAS_ONLY} need the canvas layout)"}


def _realism_plan(ex, typ, wd, frame, *seed_parts):
    """RL4 (D445): this reel's realism look (Settings > Clips > Clip look > Realism look for its reel type; random =
    a seeded pick from the ticks, so a re-render draws the same look) -> (filter fragment or None, record or None).
    The LUT is written to wd (clip_realism.cleanup removes it). A look that cannot be read leaves the reel as before."""
    dd = ex.get("realism")
    if not dd:
        return None, None
    try:
        lk, rec = rreal.pick(dd, STYLE_TYPE.get(typ), seed_parts)
        if not lk:
            return None, rec
        frag, prec = rreal.plan(lk, wd, frame, seed_parts, data_dir=dd)
        return frag, dict(rec, **prec)
    except (OSError, ValueError, KeyError, TypeError, ClipError) as e:
        eprint(f"realism look: not applied ({type(e).__name__}: {str(e)[-120:]}); the reel is made without it")
        return None, {"error": type(e).__name__}


def _realism_identity(ex, c):
    """The realism look this live clip gets (the same pick _realism_plan makes) with its values and LUT file, for the
    D442 resume key: a changed look or setting renders the clip again."""
    dd = ex.get("realism")
    if not dd:
        return None
    try:
        lk, rec = rreal.pick(dd, STYLE_TYPE.get("live-clip"), (c["id"], os.path.basename(c["file"])))
        if not lk:
            return {"realism": None, "rec": rec}
        return {"look": lk, "lut": _file_identity(rreal.lut_path(lk, dd))}
    except (OSError, KeyError, ValueError, TypeError, ClipError) as e:
        return {"error": type(e).__name__}


def _style_cleanup(wd):
    try:
        os.remove(os.path.join(wd, rstyle.LUT_FILE))
    except OSError:
        pass


def _look_pick(ex, *seed_parts):
    """FX1 (D411): this reel's clip look {music, transitions, name, variant, seed}, or None (flag clip-look off)."""
    lk = ex.get("look")
    if not lk:
        return None
    pk = look.pick(lk["look"], seed_parts, lk["history"], lk["cfg"], lk["override"])
    for g, on in (lk.get("gates") or {}).items():
        if not on and pk.get(g):
            pk = dict(pk, **{g: None}, off=sorted(set(pk.get("off") or []) | {g}))
    return pk


def _resume_row(a, wd, cid, old_rows):
    """--resume (2026-11-12): a run stopped part-way keeps the reels it finished. Codex review (D411): a kept reel keeps
    its stored row (its look, music and transition decisions), so the caller makes no new pick and no history change.
    -> the stored row marked resumed, or None (render it)."""
    done = os.path.join(wd, "montage-v.mp4")
    if not (getattr(a, "resume", False) and os.path.isfile(done) and os.path.getsize(done) > 0):
        return None
    kept = next((x for x in old_rows if x.get("id") == cid and x.get("files")), None)
    if kept is None or kept.get("fileStamp") != _file_stamp(done):
        # Codex verify: only a row written for this very file (its size and mtime in ns) is trusted; an old row next
        # to a newer file, or a row without a stamp, means the reel is rendered again
        return None
    print(f"montage {cid}: kept from the earlier run (--resume)")
    try:  # a stopped render's leftover must never replace the finished reel
        os.remove(os.path.join(wd, "montage-v.mp4.part"))
    except OSError:
        pass
    return dict(kept, resumed=True)


def _reel_key(cid, plan, encoder, frame, ex, limits, cfg, mix, cap_assets, v_ident):
    """2026-12-06 (a restarted review job made every finished kill montage again): the D442 resume key of one reel of
    cmd_montage. This reel's plan (its pieces, hook, part) and the stable inputs of its render: the settings without the
    look history (_stable_extras), its type's length limits, the montage config, the learned mix, encoder, frame, the
    speech model's files, the V recording's identity (path, size, mtime) and the tool version (_row_key). A reel whose
    marker (done-row.json, _done_row) matches the key and whose file is still the one the marker was written for is
    kept with its stored row (its look, music and title decisions); a changed plan, setting or file renders it again."""
    return _row_key({"id": cid, "plan": plan}, None, encoder, frame, None,
                    [_stable_extras(ex), limits, cfg, mix, cap_assets], None, {"v": v_ident})


def _file_stamp(path):
    """Size and mtime (ns) of a finished reel file, stored in its row: the row belongs to exactly that file."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return {"size": st.st_size, "mtimeNs": st.st_mtime_ns}


def _look_remember(ex, pk, track=None, title=None):
    """Adds a rendered reel's picks to <data>/clips/look-history.json (no repeat of the last picks); D514: the 3D name
    look the reel got (title record look3d.look) too."""
    lk = ex.get("look")
    if lk and pk:
        n3 = ((title or {}).get("look3d") or {}).get("look")
        lk["history"] = look.remember(lk["dataDir"], pk, lk["cfg"], track=track, history=lk["history"], name3d=n3)


def _look_transition(exr, pk, pieces, legacy):
    """FX3: the joins of this reel from the look's transition set (None = hard cut); without the look, the RP1 choice.
    The RP5 mix may still pick the hard cut for a reel."""
    if pk is None:
        return legacy
    lr = exr.get("learning")
    if (lr and (lr.get("picks") or {}).get("transition") == "cut") or not pk.get("transitions"):
        return None
    return rt.plan_set(pieces, pk["transitions"], pk["seed"])


def _with_sfx(wd, exr, tr, pieces, xd, pk, mus, ffmpeg=None, src=None, mplan=None):
    """FX3: the join sound effects of this reel added to the music dict render_argv takes -> (music dict, record).
    2026-12-11 (user: too loud, not synced): the level of each join's effect follows the game sound around it (the
    pieces' sound read from src) and the hits land on the music bed's beats (mplan, when the bed plays at those
    joins); see reel_sfx."""
    if not (pk and tr and tr.get("sfx") and exr["look"]["look"]["transitions"].get("sfx", True)):
        return mus, None
    timed = not any(p.get("speed") not in (None, 1, 1.0) or p.get("ramp") for p in pieces)
    beats = bed = None
    if mus is not None and mplan and timed:  # a bed that renders, on the same timeline the beats were read for
        beats = [float(b) for b in mplan["rec"].get("beats") or []]
        bed = [(float(s["at"]), float(s["at"]) + float(s["len"])) for s in mplan["rec"].get("segments") or []]
    game = None
    if ffmpeg and src and timed:
        import music_voice as mvo  # noqa: PLC0415
        try:
            game = mvo.game_audio(ffmpeg, src, pieces, wd)
        except OSError as e:
            eprint(f"sound effects: game sound not read ({str(e)[-80:]}); the effects keep the set's level")
    info = {}
    try:
        f = rsfx.prepare(wd, tr, pieces, xd, pk["seed"], game=game, beats=beats, bed=bed,
                         level=rt.load_defaults().get("sfxLevel"), info=info)
    except (OSError, ValueError) as e:
        eprint(f"sound effects: not made ({str(e)[-120:]}); the reel renders without them")
        rsfx.cleanup(wd)
        return mus, None
    return (dict(mus or {}, sfx=f), dict({"kinds": tr["sfx"], "peakDb": tr["sfxDb"]}, **info)) if f else (mus, None)


def _name_part(ex, pk):
    """The clip look's name settings for reel_title.plan, None for the default, or False when the look has no name."""
    if pk is None:
        return None
    if not pk.get("name"):
        return False
    nv = ex["look"]["look"]["name"]
    return {"style": pk["name"], "variant": pk.get("variant"), "position": nv["position"], "colour": nv["colour"],
            "sizePct": nv["sizePct"], "durationSec": nv["durationSec"]}


def _title(wd, pieces, xd, frame, ex, pk=None, ffmpeg=None, src=None, seed=()):
    """FX2: the name display of a reel -> (dict for render_argv(title=) or None, record for render.json or None). The
    record holds the brand, so like the thumbnail it stays in local app data. D514: with the clip look's "3D name
    looks" on, the name is drawn in 3D (reel_name3d; same times and place), else or on any failure the 2D name; the
    record's look3d says which look or why not."""
    if not ex.get("title"):
        return None, None
    name = _name_part(ex, pk)
    if name is False:
        return None, None
    rec = rti.plan(pieces, xd, ex["title"], ex.get("tbrand"), frame, ex["safe"], name)
    if rec is None:
        return None, None
    try:
        ttl = rti.prepare(wd, rec, ex["title"])
    except OSError as e:
        eprint(f"title: not made ({str(e)[-120:]}); the reel renders without it")
        return None, None
    lk = ex.get("look")
    if pk is not None and lk and lk["look"]["name"].get("looks3d", True) is not False:
        try:  # D514 review H1: apply never raises; this guard keeps it so for every later reel of the run
            ttl = rn3.apply(wd, rec, ttl, safe=ex["safe"], seed_parts=(*seed, pk.get("seed")), frame=frame,
                            data_dir=lk.get("dataDir"), recent=(lk.get("history") or {}).get(rn3.HISTORY) or [],
                            ffmpeg=ffmpeg, src=src, pieces=pieces, xd=xd, log=print)
        except Exception as e:  # noqa: BLE001 - the 2D name, and the record says why
            rec["look3d"] = {"fallback": f"3D name failed ({type(e).__name__}: {str(e)[-120:]})"}
            eprint(f"title: {rec['look3d']['fallback']}; the flat name instead")
    return ttl, rec


def _recaption_name3d(wd, rec, ttl, row, rid, safe, frame, data_dir, live=on_air):
    """D514: a recaption keeps the reel's 3D look, tint and glow (from the cache) -> the title dict (3D, or ttl, the
    2D name). Review fixes: the "3D name looks" switch is obeyed; the seed is the first render's (reel id, look seed),
    so the glitch slices stay; after a fallback row["title"]["look3d"] keeps the stored look with the reason, so the
    next recaption can still draw it. A reel with no stored 3D look keeps its 2D name."""
    kept = row["title"].get("look3d") if isinstance(row["title"].get("look3d"), dict) else None
    if not kept or not kept.get("look"):
        return ttl
    out, why = ttl, None
    if _looks3d_on(data_dir):
        try:
            out = rn3.apply(wd, rec, ttl, safe=safe, frame=frame, data_dir=data_dir, keep=kept, live=live,
                            seed_parts=(rid, (row.get("look") or {}).get("seed")), log=print)
        except Exception as e:  # noqa: BLE001 - the 2D name
            out, rec["look3d"] = ttl, {"fallback": f"3D name failed ({type(e).__name__})"}
        got = rec.get("look3d") or {}
        why = None if got.get("look") else (got.get("fallback") or "3D name not made")
    else:
        why = "3D name looks are switched off"
        print(f"name 3D: {why}: the flat name instead")
    row["title"] = dict(row["title"], look3d=rec["look3d"] if why is None else dict(kept, fallback=why))
    return out


def _looks3d_on(data_dir):
    """Settings > Clips > Clip look > "3D name looks" now (the clip look on and its name part's switch not off)."""
    try:
        lcfg = look.load_config()
        return bool(look.on(data_dir)) and look.effective(data_dir, lcfg)["name"].get("looks3d", True) is not False
    except Exception:  # noqa: BLE001 - settings not readable: the flat name
        return False


def _look_library(data_dir, look_now):
    """FX4: the usable tracks of the user's music folder (new files analysed off air) and, FX5 (D427), of the free
    music pack when it is ticked and downloaded, with the library config; ([], cfg) when neither gives a track. Never
    raises: a library error means no track from it (D476: no music bed when nothing else gives one)."""
    mv = look_now["music"]
    try:
        mcfg = mlib.load_config()
    except (OSError, ClipError) as e:
        eprint(f"music library: not used ({str(e)[-120:]})")
        return [], None
    srcs = mv.get("sources") or []
    tracks = []
    if "folder" in srcs and mv.get("folder"):
        try:
            tracks += mlib.usable(mlib.refresh(data_dir, mv["folder"], mcfg, live=on_air))
        except Exception as e:  # noqa: BLE001 - a broken library never stops the clip run
            eprint(f"music library: not read ({type(e).__name__}: {str(e)[-120:]})")
    if "pack" in srcs:
        try:
            tracks += mlib.usable_pack(mlib.refresh_pack(data_dir, mcfg, live=on_air), data_dir, mcfg)
        except Exception as e:  # noqa: BLE001 - a broken pack never stops the clip run
            eprint(f"music pack: not read ({type(e).__name__}: {str(e)[-120:]})")
    return tracks, mcfg


def pack_record(track):
    """FX5 (D427): the render record fields of a pack track: source pack, its id and the credit posting carries."""
    c = track["pack"]
    return {"source": "pack", "trackId": c["file"],  # the manifest file name: posting binds the credit to it
            "credit": {"artist": c["artist"], "title": c["title"], "licence": c["licence"], "link": c["fma"]}}


def _look_music_plan(ex, pk, pieces, xd, tr, reel, typ, ass, *seed_parts):
    """FX4: this reel's track from the user's folder (matched to the reel's energy and mood) and where it plays; with
    beatSync, the joins moved onto its beats (full-bed and intro-outro: the bed is anchored at the reel start). ->
    (pieces, plan or None)."""
    lk = ex.get("look")
    if not (lk and pk and pk.get("music") and (lk.get("tracks") or lk.get("ai"))):
        return pieces, None
    mv, mcfg = lk["look"]["music"], lk["mlcfg"]
    total = sum(float(p["end"]) - float(p["start"]) for p in pieces) - (len(pieces) - 1) * xd
    target = mlib.target_for(reel, typ, mcfg)
    if reel.get("styleMusicEnergy") is not None:  # RS4 (D412): the reel style's music energy target
        target = dict(target, energy=round(float(reel["styleMusicEnergy"]), 3))
    track, sc = mlib.match(lk.get("tracks") or [], target, total, seed_parts, lk["history"].get("track") or [], mcfg,
                           n_avoid=int(lk["cfg"]["historyN"]["track"]), prefer_long=pk["music"] != "intro-outro")
    generated = False  # where the track came from decides its record, never keys on the track dict (Codex review)
    if track is None and lk.get("ai"):  # FX6 (D429): nothing fits, so one track is made on this PC (off air)
        track, why = mgen.make(lk["dataDir"], target, total, mcfg)
        generated = track is not None
        if track is None:
            eprint(f"music: no AI track ({why}); the reel has no music bed")
    if track is None:
        return pieces, None
    if not generated and track.get("pack") and not mlib.verify_pick(track):  # D427: the bytes must be the pack's own before any credit
        eprint(f"music pack: {track.get('name')} does not match the pack's checksum; the reel has no music bed")
        return pieces, None
    name_end = None
    if pk.get("name") in ("lower-third", "kinetic"):
        name_end = rti.timeline(pieces, xd)[0] + float(lk["look"]["name"]["durationSec"])

    def mk(ps):
        return mlib.plan(track, pk["music"], ps, xd, mlib.strongest_reel_time(reel, ps, xd), name_end, mv["levelDb"], mcfg,
                         fades=mlib.fades_of(mv, mcfg))
    rec = mk(pieces)
    shifts = []
    if tr and lk["look"]["transitions"].get("beatSync") and pk["music"] != "drop":
        seg0 = rec["segments"][0]
        beats = rec["beats"] if pk["music"] == "full-bed" else [b for b in rec["beats"] if b <= seg0["at"] + seg0["len"]]
        synced, shifts = rt.beat_sync(pieces, xd, beats)
        if any(shifts):
            pieces = synced
            rec = mk(pieces)
    record = {k: v for k, v in rec.items() if k != "beats"}
    origin = mgen.record(track) if generated else pack_record(track) if track.get("pack") else {"source": "folder"}
    return pieces, {"rec": rec, "track": track,
                    "record": dict(record, **origin, score=sc, target=target, beatShifts=shifts, beats=len(rec["beats"]))}


def _music_level(ffmpeg, src, pieces, xd, wd, mv, mcfg, segments=None):
    """D437: (target LUFS, voice duck dict or None, record) of a folder/pack/AI track: the game mix of this reel is
    measured once (music_voice), the music set underGameDb under it (never louder than the user's level), and the
    speech times found for the voice duck. Any failure: the user's level and no voice duck (the old rules)."""
    import music_voice as mvo  # noqa: PLC0415
    lv, vc = mcfg["bed"]["level"], mcfg["bed"]["voice"]
    under = float(mv.get("underGameDb", lv["underGameDb"]))
    depth = float(mv.get("voiceDuckDb", vc["depthDb"]))
    if not ffmpeg or not src:
        return float(mv["levelDb"]), None, {"gameLufs": None, "speech": "not measured"}
    m = mvo.measure(ffmpeg, src, pieces, xd, wd, vc, want_speech=depth > 0, segments=segments)
    game = m["gameLufs"]
    window = m.get("bedWindowGameLufs")
    reference = min(game, window) if game is not None and window is not None else game
    tgt = mlib.target_lufs(mv["levelDb"], reference, under)
    voice = ({"spans": m["spans"], "depthDb": depth, "attackSec": float(vc["attackSec"]), "releaseSec": float(vc["releaseSec"])}
             if depth > 0 and m.get("spans") else None)
    rec = {"gameLufs": game, "bedWindowGameLufs": window, "underGameDb": under, "targetLufs": tgt,
           "voiceDuckDb": depth if voice else 0,
           "speech": m["speech"], "speechSpans": len(m["spans"] or []), "speechSec": round(sum(b - a for a, b in m["spans"] or []), 2)}
    return tgt, voice, rec


def _music(wd, pieces, xd, title_rec, ex, *seed_parts, pk=None, mplan=None, ffmpeg=None, src=None):
    """RP3/FX4: the music bed of a reel -> (dict for render_argv(music=) or None, record for render.json or None). With
    the clip look: no music when the look has none; a matched track of the user's folder, the pack or a generated
    track (mplan). D476: nothing else; without one the reel has no music bed (game sound only, record None and
    render.json musicNote says why): the made-here synth bed is never rendered. D437: a matched track is set under this
    reel's game mix and lowered while someone speaks (ffmpeg + src given)."""
    if pk is not None and not pk.get("music"):
        return None, None
    if mplan:
        try:
            mcfg = ex["look"]["mlcfg"]
            tgt, voice, lrec = _music_level(ffmpeg, src, pieces, xd, wd, ex["look"]["look"]["music"], mcfg,
                                           segments=mplan["rec"]["segments"])
            rec = dict(mplan["rec"], targetLufs=tgt)
            return (mlib.prepare(wd, rec, mplan["track"], mcfg, ex["music"]["duck"], voice),
                    dict(mplan["record"], targetLufs=tgt, level=lrec,
                         voiceSpans=[list(s) for s in voice["spans"]] if voice else None,
                         voiceDuck={k: voice[k] for k in ("depthDb", "attackSec", "releaseSec")} if voice else None))
        except Exception as e:  # noqa: BLE001 - a track that fails to decode: no music bed (D476)
            eprint(f"music: the track is not used ({type(e).__name__}: {str(e)[-120:]}); the reel has no music bed")
            rmu.cleanup(wd)
    return None, None


NO_SONG_NOTE = ("no usable song from the music folder, the free music pack or a generated track: game sound only "
                "(D476: the made-here bed is never used)")


def _music_note(ex, pk, murec):
    """D476: why a reel has no music bed, in plain words (render.json musicNote), or None when it has one."""
    if murec is not None:
        return None
    if pk is not None and not pk.get("music"):
        return "the clip look gave this reel no music"
    if not ex.get("music"):
        return "reel music is off"
    return NO_SONG_NOTE


def _live_clip_spans(a):
    """RP2: [(start, end)] recording spans of this stream's live clips (DIR/render.json of live-review, its clip
    windows or re-cut pieces; recording time from DIR/matches.json recordStartUtc). [] when there are none."""
    try:
        rdoc = load_json(os.path.join(a.out, RENDER))
        rec0 = sig.parse_iso(load_json(os.path.join(a.out, mg.MATCHES)).get("recordStartUtc"))
    except (ClipError, OSError, ValueError):
        return []
    if rdoc.get("recording") != "live-saves" or not rec0:
        return []
    spans = []
    for c in rdoc.get("clips") or []:
        try:  # file time -> recording time: the clip's start is at wallStart
            off = float(c["wallStart"]) - float(c["start"]) - rec0.timestamp()
            ps = [p for p in c.get("pieces") or [{"start": c["start"], "end": c["end"]}] if not p.get("teaser")]
            spans += [(float(p["start"]) + off, float(p["end"]) + off) for p in ps]
        except (KeyError, TypeError, ValueError):
            continue
    return spans


def _hook_jobs(reels, typ, prefix, lim, ex, deaths=None):
    """CL1 split, then the hook of every part from its own pieces. With a teaser the split keeps room for it, so a part
    and its teaser stay within the type's maximum (D350)."""
    h = ex["hooks"].get(typ) or {"on": False, "teaserSec": 0}
    strat = (ex["hcfg"]["byType"].get(typ) or {}).get("strategy")
    room = rh.room_for(strat, h["teaserSec"]) if h["on"] else 0.0
    cap = {"maxSec": lim["maxSec"] - room, "minSec": min(lim["minSec"], lim["maxSec"] - room)}
    out = []
    for cid, r in rl.cap_reels(reels, cap, prefix):
        if r.get("story"):  # RP2: a story montage opens with its own fast cut; moving a piece would break the story
            rec = {"on": False, "used": "story"}
        elif h["on"]:
            r, rec = rh.plan_hook(r, strat, h["teaserSec"], ex["hcfg"], max_sec=lim["maxSec"], deaths=deaths)
        else:
            rec = {"on": False}
        out.append((cid, dict(r, hook=rec)))
    return out


def _caption_reel(ffmpeg, src, pieces, frame, wd, ex, duration):
    """The transcript of a reel's pieces (back to back) -> (transcript or None, captions info). The ASS is written by
    _caption_ass once the reel's final timeline (transitions, beat sync) is known."""
    if not ex["cap_on"]:
        return None, {"backend": "none", "status": "off"}
    try:
        tr, info = rcap.make_transcript(ffmpeg, src, pieces, ex["ccfg"], ex["style"], ex["opts"], wd, duration,
                                         **({"clean": ex["clean"]} if ex.get("clean") else {}))
    except ClipError as e:  # a caption failure never stops the reel: it renders without captions
        return None, {"backend": ex["ccfg"]["backend"], "status": "failed", "reason": str(e)[-200:]}
    return tr, info


def _caption_ass(doc, info, src_pieces, pieces, xd, frame, wd, ex):
    """D411: the captions on the reel's output timeline (each cross-faded join overlaps by xd), so captions keep the
    chosen transitions. The moved transcript is saved (timeline "output") for recaption. -> (ass, fonts dir, info)."""
    if not doc:
        return None, None, info
    try:
        doc = rcap.retime(doc, src_pieces, pieces, xd)
    except ValueError as e:
        return None, None, dict(info, status="failed", reason=str(e)[-200:])
    write_json_atomic(os.path.join(wd, rcap.TRANSCRIPT), doc)
    out_sec = sum(float(p["end"]) - float(p["start"]) for p in pieces) - xd * (len(pieces) - 1)
    ass, fd, n = rcap.write_ass(doc, frame, ex["safe"], ex["style"], wd, out_sec)
    return ass, fd, dict(info, **rcap.summary(doc, n), transcript=rcap.TRANSCRIPT, burned=bool(n))


def _reel_timeline(ex, pk, m, typ, legacy_tr, has_audio, *seed_parts, style=None):
    """D411: the reel's joins, its folder track and beat sync, in that order; after beat sync the flash spacing is
    checked again on the final timeline (Codex review). -> (m with the final pieces, tr, xd, music plan)."""
    import clip_montage as mont  # noqa: PLC0415
    if style is not None and style.get("transitions") is not None:  # RS4 (D412): the style's joins (hard = cuts)
        tr = rstyle.transitions_for(style["transitions"], m["pieces"], "|".join(str(x) for x in seed_parts), rt)
    else:
        tr = _look_transition(ex, pk, m["pieces"], legacy_tr)
    xd = mont.crossfade_sec(m["pieces"], tr)
    mplan = None
    if has_audio:
        ps2, mplan = _look_music_plan(ex, pk, m["pieces"], xd, tr, m, typ, None, *seed_parts)
        if ps2 is not m["pieces"]:
            m = dict(m, pieces=ps2, seconds=round(sum(p["end"] - p["start"] for p in ps2), 3))
            tr = rt.respace(m["pieces"], tr)
            xd = mont.crossfade_sec(m["pieces"], tr)
    if tr and not rt.flash_rate_ok(m["pieces"], tr):
        tr = rt.respace(m["pieces"], tr)
    return m, tr, xd, mplan


def _drop_fonts(wd):
    import shutil  # noqa: PLC0415
    shutil.rmtree(os.path.join(wd, rcap.FONT_SUBDIR), ignore_errors=True)


def _hook_score(ffmpeg, wd, fname, m, typ, ex):
    """The hook record of a rendered reel with its hook-quality score (always computed, hook on or off, for AN2)."""
    motion = rh.motion_ydif(ffmpeg, fname, ex["hcfg"]["windowSec"], cwd=wd)
    kills = [] if typ in ("impact-play", "live-clip") else m.get("peaks")
    return dict(m.get("hook") or {"on": False}, score=rh.hook_score(m["pieces"], kills, m.get("medals"), ex["hcfg"], motion))


def _pieces_out_sec(m, xd, thumb, max_sec):
    """Length of a reel rendered from its pieces: the pieces, minus each cross-faded join, plus the start frame, cut at
    the type's maximum (-t)."""
    return round(min(m["seconds"] - xd * (len(m["pieces"]) - 1) + (1 / 60 if thumb else 0.0), float(max_sec)), 3)


def _hook_line(cid, hook):
    """The log line of a reel whose planned hook moved its opening, else None. Only a planned hook (on) carries peakOut:
    a story montage is {"on": False, "used": "story"} (2026-11-14: reading peakOut there failed every reel of the run)."""
    if not hook.get("on") or hook.get("used") in (None, "already", "none") or "peakOut" not in hook:
        return None
    return f"montage {cid}: opens on its strongest moment ({hook['used']}, at {hook['peakOut']:.1f} s)"


def cmd_montage(a):
    """Kill montages (clip_montage.py, data/clip/montage.json) from the detector hits of the H recording, cut from the
    V recording of the same session -> DIR/montage/clips/<id>/montage-v.mp4 + DIR/montage/render.json +
    DIR/montage/candidates.json (then `validate --out DIR/montage`; then the folder packages for posting)."""
    progress_line("montage", 0, 0, "planning the kill montage")  # D532: total 0 = amount not known yet
    import clip_montage as mont
    ffmpeg, ffprobe = _tools(a)
    hits_path = a.hits or os.path.join(a.out, "detector-hits.jsonl")
    if not os.path.isfile(hits_path):
        raise ClipError("no detector hits: run `detect` on this recording first (or give --hits)")
    info = media_info(ffprobe, a.recording)
    hits, _ = sig.read_hits(hits_path, info["duration"])
    vrec = v_recording(a.recording, a.v_recording)
    if not vrec:
        raise ClipError("montage cuts the V canvas recording: none next to the H recording; give --v-recording")
    vinfo = media_info(ffprobe, vrec)
    if not vinfo["has_audio"]:
        raise ClipError("the V recording has no audio stream")
    ranking = load_config("ranking", a.ranking)
    cfg = load_config("montage", a.montage_config)
    frame = load_config("layouts", a.layouts_file)["output"]
    lim = rl.effective_limits(resolve_data_dir(a.data_dir))  # CL1 (D350): the user's length per reel type
    ex = _reel_extras(a, resolve_data_dir(a.data_dir))  # ED1 hook, ED2 captions (D352, D353)
    cfg = dict(cfg, minSec=lim["montage"]["minSec"], maxSec=lim["montage"]["maxSec"])
    # RP5 (D373): the learned mix, only with the flag self-learning on and a mix in use; None = plan exactly as before
    mix = lmix.load_mix(resolve_data_dir(a.data_dir))
    cfg = lmix.length_target(cfg, lim["montage"], mix, vrec)
    if mix:
        print(f"montage: learned mix in use (changed {mix.get('changedAt')}); montage length band "
              f"{cfg.get('learningBand', 'unchanged')}")
    matches, reel_doc = _reel_matches(a, hits_path, info["duration"])
    story_on = flag_on(resolve_data_dir(a.data_dir), cfg["story"]["flag"])  # RP2 (D361)
    if story_on:
        avoid = _live_clip_spans(a)
        plans = mont.plan_story_montages(hits, ranking, cfg, min(info["duration"], vinfo["duration"]), matches, avoid)
        print(f"montage: story montages ({len(avoid)} live-clip span(s) avoided where possible)")
    else:
        plans = mont.plan_montages(hits, ranking, cfg, min(info["duration"], vinfo["duration"]), matches)
    encoder = rnd.pick_encoder(a.encoder)
    out = os.path.join(a.out, "montage")
    os.makedirs(out, exist_ok=True)
    gs, _ = mont.groups(mont.drop_end_screens(hits, matches), ranking, cfg, mont._bounds(matches), mont.hud_kills(matches))
    sk = sum(len(g["kills"]) for g in gs if g["streak"])
    nk = sum(len(g["kills"]) for g in gs)
    print(f"montage: {nk} own kill(s): {sk} in {sum(1 for g in gs if g['streak'])} streak(s), {nk - sk} single; "
          f"{sum(m['kills'] for m in plans)} used in {len(plans)} montage(s)")
    reels = mont.match_reels(hits, ranking, cfg, matches, min(info["duration"], vinfo["duration"]))  # D315 rules, every own kill (D237)
    for m in matches:
        d = m["reel"]
        verdict = "REEL" if d["qualifies"] and not d.get("noReel") else "no reel"
        extra = f"; {d['noReel']}" if d.get("noReel") else ""
        print(f"montage: match {m['index']} {m['start']:.0f}-{m['end']:.0f} s: {verdict} ({d['reason']}{extra})")
    deaths = rank.death_spans(hits, ranking)  # ED1: a reel never opens on a death
    run_name = os.path.basename(os.path.normpath(a.out))
    view = _footage_view(a, "montage", run=run_name)  # 6h D2 (D466): pieces already posted as short videos are left out
    w0 = fl.wall_start(a.recording, getattr(a, "record_start", None)) if view is not None else None
    if view is not None:
        rname = os.path.basename(a.recording)
        plans = _footage_trim(view, plans, rname, w0, lim["montage"], "montage")
        reels = _footage_trim(view, reels, rname, w0, lim["match-reel"], "match reel")
    montage_jobs = _hook_jobs(plans, "montage", "M", lim["montage"], ex, deaths)
    reel_jobs = _hook_jobs(reels, "match-reel", "W", lim["match-reel"], ex, deaths)
    for _, r in reel_jobs:
        r["score"] = float(r["kills"])  # a match reel's score is its kill count
    reel_doc["reelLength"] = {"matchReel": lim["match-reel"], "montage": lim["montage"], "impactPlay": lim["impact-play"]}
    reel_doc["reels"] = [{"id": cid, "match": r["match"], "rules": r["rules"], "kills": int(r["score"]),
                          "pieces": r["pieces"], "pieceRounds": r.get("pieceRounds"), "part": r.get("part"),
                          "parts": r.get("parts"), "trimmed": r.get("trimmed"), "hook": r.get("hook")}
                         for cid, r in reel_jobs]
    # D326: impact-play reels (match-reels.json impactPlay), only while their flag is on (off by default)
    ip_spec = ((_gate_pack(a) or {}).get("matchReels") or {}).get("impactPlay")
    ip_on = bool(ip_spec) and flag_on(resolve_data_dir(a.data_dir), ip_spec.get("flag") or "impact-play-reels")
    try:  # the result banner's span ends one detector sample after its last read frame
        fps = float(load_json(os.path.join(os.path.dirname(hits_path), "detector-pass.json"))["config"]["fps"])
    except (OSError, ClipError, KeyError, TypeError, ValueError):
        fps = 1.0
    impacts = (mont.impact_play_reels(hits, matches, ip_spec, min(info["duration"], vinfo["duration"]),
                                      sample_sec=1.0 / fps if fps > 0 else 1.0,
                                      min_sec=lim["impact-play"]["minSec"]) if ip_on else [])
    impact_jobs = _hook_jobs(impacts, "impact-play", "I", lim["impact-play"], ex, deaths)
    reel_doc["impactPlay"] = {"flag": (ip_spec or {}).get("flag"), "on": ip_on,
                              "reels": [{"id": cid, "match": r["match"], "pieces": r["pieces"], "part": r.get("part"),
                                         "parts": r.get("parts"), "trimmed": r.get("trimmed"), "hook": r.get("hook")}
                                        for cid, r in impact_jobs]}
    write_json_atomic(os.path.join(out, MATCH_REELS), reel_doc)
    print(f"montage: {len(reels)} won-match reel(s) (rules: {MATCH_REELS})")
    if ip_on:
        print(f"montage: {len(impacts)} impact-play reel(s)")
    jobs = montage_jobs + reel_jobs + impact_jobs
    if view is not None:  # 6h D2: one rule over every reel of the batch (fill order: match reels, then montages)
        rname = os.path.basename(a.recording)
        kept = _footage_pick(view, [dict(r, id=cid) for cid, r in jobs], lambda r: KIND_TYPE[r["id"][:1]],
                             lambda r: [fl.span(rname, p["start"], p["end"], w0) for p in r["pieces"]], "montage")
        keep_ids = {r["id"] for r in kept}
        jobs = [(cid, r) for cid, r in jobs if cid in keep_ids]
    rows, failed = [], 0
    old_rows = []
    if getattr(a, "resume", False):  # D411: the rows of the reels an earlier run finished (kept with their decisions)
        try:
            old_rows = load_json(os.path.join(out, RENDER)).get("clips") or []
        except (OSError, ClipError, ValueError):
            old_rows = []
    def _write_render(clips):  # render.json with the rows given; failed is read when it is called
        write_json_atomic(os.path.join(out, RENDER), {
            "tool": "clipper.montage", "toolVersion": TOOL_VERSION, "createdAt": _now(),
            "musicRecords": 1,  # D414: every clip entry carries "music"; a missing one is unknown (clip_publish)
            "recording": os.path.basename(a.recording), "vRecording": os.path.basename(vrec), "encoder": encoder,
            "vRecordingPath": vrec, "audioFadeMs": int(cfg["audioFadeMs"]),  # ED2: clipper.py recaption renders from these
            "reelHook": {"version": ex["hcfg"]["version"], "flag": rh.FLAG, "types": ex["hooks"]},
            "reelCaptions": {"version": ex["ccfg"]["version"], "flag": rcap.FLAG, "on": ex["cap_on"]},
            "reelTransition": {"flag": rt.FLAG, "use": ex["transition"]},
            "reelMusic": {"flag": rmu.FLAG, "on": bool(ex["music"]), "version": (ex["music"] or {}).get("version"),
                          "madeHereBed": False},  # D476: never rendered; songs come from the folder, pack or AI only
            "reelTitle": {"flag": rti.FLAG, "on": bool(ex["title"]), "version": (ex["title"] or {}).get("version")},
            "reelThumbnail": {"flag": rth.FLAG, "on": bool(ex["thumb"]),
                              "version": (ex["thumb"] or {}).get("version")},
            "learningMix": {"flag": lmix.FLAG, "on": bool(mix), "changedAt": (mix or {}).get("changedAt"),
                            "lengthBand": cfg.get("learningBand")},
            "frame": frame, "montageVersion": cfg.get("version"), "montageStatus": cfg.get("status"),
            "game": _game(a), "failed": failed, "reelLength": lim, "clips": clips,
            "matchReels": {"file": MATCH_REELS, "matches": len(matches),
                           "qualified": sum(1 for m in matches if m["reel"]["qualifies"]), "reels": len(reels),
                           "impactPlayReels": len(impacts)},
        })

    # 2026-12-06 (a review job's kill montage showed no progress for hours): one progress line per reel, done of planned
    progress_line("montage", 0, len(jobs), f"{len(jobs)} reel(s) planned", unit="reel")
    v_ident = _file_identity(vrec)
    for n_job, (cid, m) in enumerate(jobs, 1):
        wd = os.path.join(out, "clips", cid)
        os.makedirs(wd, exist_ok=True)
        typ = KIND_TYPE[cid[:1]]
        done =os.path.join(wd, "montage-v.mp4")
        # 2026-12-06 (a restarted review job made every finished reel again): D442 resume for reels (_reel_key)
        rkey = _reel_key(cid, m, encoder, frame, ex, lim[typ], cfg, mix, _caption_assets(ex.get("opts"), a), v_ident)
        kept = _resume_row(a, wd, cid, old_rows)
        if kept is None:
            kept = _done_row(wd, rkey)
            if kept is not None:
                print(f"montage {cid}: kept from the earlier run")
        if kept is not None:
            rows.append(kept)
            progress_line("montage", n_job, len(jobs), f"reel {n_job} of {len(jobs)} kept")
            safepoint_line("montage", n_job)
            continue
        _drop_done_row(wd)  # the marker goes before any file of this reel is made again
        src_pieces = m["pieces"]
        tdoc, cinfo = _caption_reel(ffmpeg, vrec, m["pieces"], frame, wd, ex, m["seconds"])
        exr = lmix.reel_choices(ex, mix, cid, vrec)  # RP5: this reel's transition/title/music (ex as is without a mix)
        pk = _look_pick(exr, cid, os.path.basename(vrec))  # FX1: this reel's look
        sty, m, pk = _style_pick(ex, typ, m, pk, cid, os.path.basename(vrec))  # RS4: this reel's style (or None)
        # D411: the joins (each cross-faded join shortens the reel), the folder track and beat sync; captions follow
        m, tr, xd, mplan = _reel_timeline(exr, pk, m, typ, exr["transition"], bool(vinfo.get("has_audio", True)),
                                          cid, os.path.basename(vrec), style=sty)
        m, zoom, lut, strec = _style_render_plan(sty, m, xd, vrec, wd, captions=tdoc is not None,
                                                 ramp=_ramp_spec(ex, typ, sty))
        realism, rlrec = _realism_plan(ex, typ, wd, frame, cid, os.path.basename(vrec))  # RL4: this reel's realism look
        lut = None if realism else lut  # the realism look replaces the style's colour, never both
        ass, fdir, cinfo = _caption_ass(tdoc, cinfo, src_pieces, m["pieces"], xd, frame, wd, ex)
        thumb, trec = _thumbnail(ffmpeg, vrec, m, typ, frame, wd, ex, matches)  # RP6
        ttl, tirec = _title(wd, m["pieces"], xd, frame, exr, pk, ffmpeg=ffmpeg, src=vrec, seed=(cid,))  # FX2, D514
        mus, murec = _music(wd, m["pieces"], xd, tirec, exr, cid, os.path.basename(vrec), pk=pk, mplan=mplan,
                            ffmpeg=ffmpeg, src=vrec)  # RP3/FX4, D437
        mus, sfxrec = _with_sfx(wd, exr, tr, m["pieces"], xd, pk, mus, ffmpeg=ffmpeg, src=vrec, mplan=mplan)  # FX3
        def mk(enc, m=m, ass=ass, fdir=fdir, tr=tr, thumb=thumb, ttl=ttl, mus=mus, typ=typ, gain=None, lut=lut, realism=realism,
               smooth=None):
            return mont.render_argv(ffmpeg, vrec, m["pieces"], frame, rnd.ENCODERS[enc], rnd.AUDIO,
                                    int(cfg["audioFadeMs"]), "montage-v.mp4.part",
                                    audio_tracks=max(1, vinfo["audio_tracks"]), max_sec=lim[typ]["maxSec"], captions=ass,
                                    fontsdir=fdir, transition=tr, thumbnail=thumb, title=ttl, music=mus, zoom=zoom, lut=lut,
                                    gain_db=gain, realism=realism, smooth=smooth)
        if os.path.isfile(done):
            # Codex verify (D411): a finished file with no stored row (the run stopped between the file and its row)
            # is never kept with guessed decisions: it is rendered again with this run's decisions
            if getattr(a, "resume", False):
                print(f"montage {cid}: a reel file without its row: rendered again (--resume)")
            os.remove(done)
        # Codex verify: this reel's old row is dropped from render.json before it renders, so a stop at any point never
        # leaves an old row next to a new file
        _write_render(rows + [x for x in old_rows if x.get("id") != cid and x.get("id") not in {y["id"] for y in rows}])
        gain, lrec = _loud_plan(wd, lambda g, mk=mk: mk(encoder, gain=g), ex.get("loud"))  # D440 audio-only pre-pass
        r, _, smrec = _render_smooth(ffmpeg, vrec, m["pieces"], frame, wd,
                                     lambda enc, sm, mk=mk, gain=gain: mk(enc, gain=gain, smooth=sm), encoder,
                                     "montage-v.mp4.part", f"montage {cid}",  # D476: smooth slow motion
                                     progress={"stage": "montage", "note": f"reel {n_job} of {len(jobs)}",  # D502
                                               "total": min(float(lim[typ]["maxSec"]), mont._length(m["pieces"]))})
        _drop_fonts(wd)
        rti.cleanup(wd)
        rmu.cleanup(wd)
        rsfx.cleanup(wd)
        _style_cleanup(wd)
        rreal.cleanup(wd)
        files, errors = [], []
        hook = m.get("hook") or {"on": False}
        if r.returncode == 0:
            if os.path.isfile(os.path.join(wd, "montage-v.mp4.part")):
                os.replace(os.path.join(wd, "montage-v.mp4.part"), done)
            lrec = _loud_check(ffmpeg, done, lrec, f"montage {cid}")  # D440 measure-after
            hook = _hook_score(ffmpeg, wd, "montage-v.mp4", m, typ, ex)
            line = _hook_line(cid, hook)
            if line:
                print(line)
            files.append({"layout": "montage-v", "file": "montage-v.mp4", "geometry": "canvas",
                          "sourceAudioTracks": vinfo["audio_tracks"], **({"thumbnail": True} if thumb else {})})
            kills = m.get("kills", sum(p["kills"] for p in m["pieces"]))
            if m.get("part"):
                print(f"montage {cid}: part {m['part']} of {m['parts']}")
            for t in m.get("trimmed") or []:
                print(f"montage {cid}: one piece of {t['from'][1] - t['from'][0]:.1f} s trimmed to "
                      f"{t['to'][1] - t['to'][0]:.1f} s around its peak (length setting)")
            print(f"montage {cid}: {m['seconds']:.1f} s, {len(m['pieces'])} piece(s), {kills} kill(s) "
                  f"({m.get('streakKills', '-')} in {m.get('streaks', '-')} streak(s), {m.get('singleKills', '-')} single), "
                  f"score {m['score']:g}")
        else:
            try:
                os.remove(os.path.join(wd, "montage-v.mp4.part"))
            except OSError:
                pass
            errors.append({"layout": "montage-v", "error": r.stderr.strip()[-300:]})
            failed += 1
            eprint(f"montage {cid}: FAILED")
        out_sec = _pieces_out_sec(m, xd, thumb, lim[typ]["maxSec"])
        rows.append({"id": cid, "start": 0.0, "end": out_sec, "score": m["score"], "labels": m["labels"],
                     "transition": dict(tr, joinSec=xd) if xd else None, "thumbnail": trec, "title": tirec, "music": murec,
                     "musicNote": _music_note(exr, pk, murec),
                     "look": pk, "sfx": sfxrec, "style": strec, "realism": rlrec, "slowMotion": m.get("slowMotion"), "loudness": lrec,
                     **({"smoothSlowMotion": smrec} if smrec else {}),  # D476
                     "pieces": m["pieces"], "part": m.get("part"), "parts": m.get("parts"),
                     # the overlaps of a cross fade can take a reel planned at its shortest length below it
                     "trimmed": m.get("trimmed"), "belowMin": m.get("belowMin") or (out_sec < lim[typ]["minSec"]) or None, "kills": m.get("kills"), "streakKills": m.get("streakKills"),
                     "singleKills": m.get("singleKills"), "captions": cinfo, "hook": hook,
                     **({"story": m["story"]} if m.get("story") else {}),
                     **({"learning": exr["learning"]} if exr.get("learning") else {}),
                     "files": files, "errors": errors, "fileStamp": _file_stamp(done) if files else None})
        _look_remember(exr, pk if files else None, track=(mplan or {}).get("track", {}).get("id"), title=tirec)
        # Codex verify (D411): each reel's row is saved (temp + rename) as soon as the reel is done, with the stored rows
        # of the reels not reached yet, so a stopped run never leaves a finished reel without its decisions
        _write_render(rows + [x for x in old_rows if x.get("id") not in {y["id"] for y in rows}])
        saved = not errors and _save_done_row(wd, rkey, rows[-1])  # 2026-12-06: the reel's resume marker, after its file
        progress_line("montage", n_job, len(jobs), f"reel {n_job} of {len(jobs)} {'failed' if errors else 'done'}")
        if saved:
            safepoint_line("montage", n_job)
    _write_render(rows)
    _footage_record(a, "montage", out, {"recording": os.path.basename(a.recording), "clips": rows}, "montage",
                    wall0=fl.wall_start(a.recording, getattr(a, "record_start", None)))  # 6h D1 (D466)
    # candidates.json in the montage folder makes it a clip run folder for posting (services/posting packageRun):
    # times are on the montage's own timeline (0 .. seconds); anchor = the first kill (cover frame); the source
    # recording times are in `pieces`
    pre = float(cfg["preSec"])
    write_json_atomic(os.path.join(out, CANDIDATES), {
        "tool": "clipper.montage", "toolVersion": TOOL_VERSION, "createdAt": _now(),
        "recording": os.path.basename(a.recording),
        "recordStartUtc": sig.recording_start(a.recording, a.record_start).isoformat().replace("+00:00", "Z"),
        "candidates": [{"id": r["id"], "rank": i, "kind": {"W": "won-match", "I": "impact-play"}.get(r["id"][:1], "montage"),
                        "start": 0.0, "end": r["end"], "anchor": min(pre, r["end"]), "score": r["score"],
                        "labels": r["labels"], "pieces": r["pieces"],
                         "part": r.get("part"), "parts": r.get("parts"), "hook": r.get("hook")}
                       for i, r in enumerate((r for r in rows if r["files"]), 1)],
    })
    # 2026-12-06: counts of the videos made (a file), not of the planned reels: a reel the footage rule (D466) refused or
    # whose render failed is not counted as made
    made = {k: sum(1 for r in rows if r["files"] and r["id"][:1] == k) for k in ("M", "W", "I")}
    planned = len(montage_jobs) + len(reel_jobs) + len(impact_jobs)
    ip_text = f", {made['I']} impact-play reel video(s)" if impact_jobs else ""
    rule_text = f", {planned - len(jobs)} not made by the footage rule" if planned > len(jobs) else ""
    print(f"montage: {made['M']} montage video(s), {made['W']} won-match reel video(s){ip_text} made, "
          f"{failed} failed{rule_text}")
    sub = argparse.Namespace(**{**vars(a), "out": out})
    rc = cmd_validate(sub)
    if getattr(a, "publish", None):
        _publish(sub, out, run_name=os.path.basename(a.out), rec_start=a.recording)
    return rc


# ---------------------------------------------------------------- recaption (ED2, D353)

NO_MUSIC = "no-music"  # _recaption_music: the reel's music record becomes None (no music in the video)


def _no_music(mrec, why):
    """The record when no music is left in the video: a pack track's record would credit music that is not there
    (Codex review), so it becomes no music (NO_MUSIC); a folder record keeps its old form (never posted anyway)."""
    if mrec.get("source") == "pack":
        return NO_MUSIC
    return dict(mrec, fallback=why, used="none")


def _recaption_music(data_dir, wd, row, pieces, xd, rid):
    """The music of a reel rendered again by recaption (same timeline). A folder track: the stored plan rendered again
    from the same file. Gone (or unreadable): no music bed, and the record says so. D476: an old record of the
    made-here synth bed renders with no music (the bed is never made again) and becomes no music (NO_MUSIC). ->
    (music dict for render_argv or None, new record or None = unchanged)."""
    mrec = row["music"]
    if synth_bed(mrec):
        eprint(f"recaption {rid}: the old made-here music bed is not made again (D476); the reel has no music bed")
        return None, NO_MUSIC
    cfg_m = rmu.load_config()
    gen = mrec.get("source") == "made-here" and bool(mrec.get("generator"))  # FX6 (D429): a stored generated track
    if mrec.get("source") in ("folder", "pack") or gen:  # FX5 (D427): a pack track the same way, from the pack's library
        kind = "pack" if mrec["source"] == "pack" else "generated" if gen else "folder"
        try:
            mcfg = mlib.load_config()
            if kind == "generated":
                tracks = [t for t in [mgen.stored_track(data_dir, mrec.get("track"))] if t]
            elif kind == "pack":
                tracks = mlib.usable_pack(mlib.load_library(data_dir, mcfg, mcfg["pack"]["library"]), data_dir, mcfg)
            else:
                tracks = mlib.usable(mlib.load_library(data_dir, mcfg))
            track = next((t for t in tracks if t["id"] == mrec.get("track")), None)
            if track is not None and kind == "pack" and not mlib.verify_pick(track):
                track, why = None, "the pack track does not match the pack's checksum"
            else:
                why = f"the {kind} track is gone"
            if track is not None:
                vd = mrec.get("voiceDuck")  # D437: the same level and voice duck as the first render
                voice = dict(vd, spans=mrec["voiceSpans"]) if isinstance(vd, dict) and mrec.get("voiceSpans") else None
                mus = mlib.prepare(wd, mrec, track, mcfg, cfg_m["duck"], voice)
                # Codex review: a pack record is made again from the checked track that was rendered, never kept
                return mus, (dict(mrec, **pack_record(track)) if kind == "pack"
                             else dict(mrec, **mgen.record(track)) if kind == "generated" else None)
        except Exception as e:  # noqa: BLE001 - a broken track: no music bed (D476)
            why = f"the {kind} track could not be read ({type(e).__name__})"
        eprint(f"recaption {rid}: {why}; the reel has no music bed")
        return None, _no_music(mrec, why)
    eprint(f"recaption {rid}: the music record is not known ({str(mrec.get('source'))[:40]}); the music is not kept")
    return None, None


def cmd_recaption(a):
    """Renders one reel again with its (edited) transcript: DIR/clips/<id>/transcript.json -> captions.ass -> the
    reel's canvas file, cut from the source recording again (render.json vRecordingPath, or the live clip's
    sourcePath, or --source). The threshold is not applied again: the transcript's show values are used as they are.
    A published copy of the reel (published.json) is replaced too. Needs the reel-captions flag."""
    import clip_montage as mont  # noqa: PLC0415
    data_dir = resolve_data_dir(a.data_dir)
    ccfg = rcap.load_config()
    if not rcap.on(data_dir, ccfg):
        raise ClipError(f"captions are off (the '{rcap.FLAG}' flag)")
    ffmpeg, ffprobe = _tools(a)
    rpath = os.path.join(a.out, RENDER)
    rdoc = load_json(rpath)
    row = next((c for c in rdoc.get("clips") or [] if c.get("id") == a.id), None)
    if row is None:
        raise ClipError(f"no reel {a.id} in {RENDER}")
    wd = os.path.join(a.out, "clips", a.id)
    tpath = os.path.join(wd, rcap.TRANSCRIPT)
    if not os.path.isfile(tpath):
        raise ClipError(f"no {rcap.TRANSCRIPT} for {a.id} (it is made when the reel renders with captions on)")
    tr = load_json(tpath)
    src = a.source or rdoc.get("vRecordingPath") or row.get("sourcePath")
    if not src or not os.path.isfile(src):
        raise ClipError("the source recording of this reel is gone: give --source")
    canvas = next((f for f in row.get("files") or [] if f.get("geometry") == "canvas" or f.get("layout") in
                   ("montage-v", "stream-v")), None)
    if canvas is None:
        raise ClipError(f"reel {a.id} has no canvas file to render again")
    pieces = row.get("pieces") or [{"start": float(row["start"]), "end": float(row["end"]), "kills": 0}]
    # D411: the reel keeps its transitions and its timeline; the captions are laid on it (an older transcript, made on
    # the pieces back to back, is moved onto it first)
    trn = row.get("transition") or None
    xd = float((trn or {}).get("joinSec") or 0.0)
    tr_now = {k: v for k, v in trn.items() if k != "joinSec"} if trn else None
    tr = rcap.retime(tr, pieces, pieces, xd)
    write_json_atomic(tpath, tr)
    seconds = round(sum(float(p["end"]) - float(p["start"]) for p in pieces) - xd * (len(pieces) - 1), 3)
    style = rcap.load_style(ccfg)
    safe = caps.safe_area(load_config("targets", a.targets))
    ass, fdir, n = rcap.write_ass(tr, rdoc["frame"], safe, style, wd, seconds)
    fade = int(rdoc.get("audioFadeMs") or load_config("montage", None)["audioFadeMs"])
    name = canvas["file"]
    # the reel keeps its own length: the cut is the existing file's length (or none), never the current maximum
    # setting, which may have been lowered since the reel was made
    old = os.path.join(wd, name)
    max_sec = (media_info(ffprobe, old).get("duration") or None) if os.path.isfile(old) else None
    # RP6: the reel keeps its start frame when it had one and the PNG is still there
    thumb = (row.get("thumbnail") or {}).get("file")
    thumb = thumb if thumb == rth.PNG and os.path.isfile(os.path.join(wd, thumb)) else None
    sinfo = media_info(ffprobe, src)
    # FX2: the reel keeps its name display at the same times (same timeline); an RP4 record becomes a kinetic name
    ttl = None
    if isinstance(row.get("title"), dict):
        try:
            cfg_t = rti.load_config()
            rec = rti.restyle(dict(row["title"]), cfg_t, rdoc["frame"], safe)
            ttl = rti.prepare(wd, rec, cfg_t)
            ttl = _recaption_name3d(wd, rec, ttl, row, a.id, safe, rdoc["frame"], data_dir)
        except (OSError, ClipError, KeyError, TypeError, ValueError) as e:
            eprint(f"recaption {a.id}: the name is not kept ({str(e)[-100:]})")
    mus = None
    if isinstance(row.get("music"), dict) and sinfo.get("has_audio"):
        was_synth = synth_bed(row["music"])
        mus, mrow = _recaption_music(data_dir, wd, row, pieces, xd, a.id)
        if mrow is not None:
            row["music"] = None if mrow == NO_MUSIC else mrow
            if mus is None:  # D476: the reel now has no music bed; render.json says why in plain words
                row["musicNote"] = ("the old made-here music bed is not made again: game sound only (D476)"
                                    if was_synth else NO_SONG_NOTE)
    if tr_now and isinstance(row.get("sfx"), dict) and sinfo.get("has_audio"):  # FX3: the join sounds again
        try:
            f = rsfx.prepare(wd, tr_now, pieces, xd, int((row.get("look") or {}).get("seed") or 0),
                             keep=row["sfx"])  # the same hits and levels as the first render
            if f:
                mus = dict(mus or {}, sfx=f)
        except (OSError, ValueError) as e:
            eprint(f"recaption {a.id}: the join sounds are not kept ({str(e)[-100:]})")
    def mk(gain=None):
        return mont.render_argv(ffmpeg, src, pieces, rdoc["frame"], rnd.ENCODERS[rnd.pick_encoder(a.encoder)], rnd.AUDIO,
                                fade, name + ".part",
                                audio_tracks=max(1, int(sinfo.get("audio_tracks") or 1)) if sinfo.get("has_audio") else 0,
                                max_sec=max_sec, captions=ass, fontsdir=fdir, transition=tr_now, thumbnail=thumb, title=ttl,
                                music=mus, gain_db=gain)
    gain, lrec = _loud_plan(wd, mk, _loud_target(data_dir)) if sinfo.get("has_audio") else (None, None)  # D440
    r = rnd.run_tool(mk(gain), cwd=wd, timeout=1800)
    _drop_fonts(wd)
    rti.cleanup(wd)
    rmu.cleanup(wd)
    rsfx.cleanup(wd)
    if r.returncode != 0:
        try:
            os.remove(os.path.join(wd, name + ".part"))
        except OSError:
            pass
        raise ClipError(f"recaption {a.id} failed: {r.stderr.strip()[-300:]}")
    os.replace(os.path.join(wd, name + ".part"), os.path.join(wd, name))
    if lrec:
        row["loudness"] = _loud_check(ffmpeg, os.path.join(wd, name), lrec, f"recaption {a.id}")
    row["captions"] = dict(row.get("captions") or {}, **rcap.summary(tr, n), status="ok", burned=bool(n),
                           transcript=rcap.TRANSCRIPT, recaptionedAt=_now())
    write_json_atomic(rpath, rdoc)
    replaced = 0
    ppath = os.path.join(a.out, pub.PUBLISHED)
    if os.path.isfile(ppath):
        for f in load_json(ppath).get("files") or []:
            if f.get("id") == a.id and f.get("layout") == canvas.get("layout") and os.path.isfile(f.get("file", "")):
                tmp = f["file"] + ".part"
                pub._link_or_copy(os.path.join(wd, name), tmp)
                os.replace(tmp, f["file"])
                replaced += 1
    print(f"recaption {a.id}: {n} caption card(s) burned, {replaced} published copy(ies) replaced")
    return 0


# ---------------------------------------------------------------- publish / tidy

def _game(a):
    """Game id of the detector pass in --out (its parent for a montage folder), else the default game."""
    for d in (a.out, os.path.dirname(a.out)):
        p = os.path.join(d, "detector-pass.json")
        if os.path.isfile(p):
            try:
                g = load_json(p).get("game")
                if g:
                    return g
            except ClipError:
                pass
    try:
        return load_json(os.path.join(CLIP_DATA, "detector-pass.json")).get("defaultGame") or "game"
    except ClipError:
        return "game"


def _publish(a, work, run_name=None, rec_start=None):
    progress_line("publish", 0, 0, "copying the finished clips to your clips folder")  # D532: count not known yet
    lay_doc = load_config("layouts", a.layouts_file)
    ranking = load_config("ranking", a.ranking)
    start = None
    if rec_start:
        try:
            start = sig.recording_start(rec_start, getattr(a, "record_start", None)).astimezone().replace(tzinfo=None)
        except ClipError:
            start = None
    rows = pub.publish(work, a.publish, resolve_data_dir(a.data_dir), _game(argparse.Namespace(out=work)),
                       {x["id"]: x for x in lay_doc["layouts"]}, ranking.get("detectorWeights"), run_name, start)
    for r in rows:
        print(f"publish: {os.path.basename(r['file'])} ({r['how']})")
    print(f"publish: {len(rows)} finished video(s) in {a.publish}")
    return rows


def cmd_publish(a):
    a.publish = os.path.abspath(a.to)
    rdoc = load_json(os.path.join(a.out, RENDER))
    rec = rdoc.get("recording") if rdoc.get("recording") != "live-saves" else None
    _publish(a, a.out, rec_start=rec)
    return 0


def cmd_tidy(a):
    lay_doc = load_config("layouts", a.layouts_file)
    ranking = load_config("ranking", a.ranking)
    data_dir = resolve_data_dir(a.data_dir)
    game = _game(argparse.Namespace(out=os.path.join(CLIP_DATA, "-")))
    plan = pub.tidy_plan(a.recordings, a.clips, data_dir, game, {x["id"]: x for x in lay_doc["layouts"]},
                         ranking.get("detectorWeights"))
    for x in plan:
        line = f"{x['action'].upper():7s} {x['src']}"
        if x.get("dst"):
            line += "\n        -> " + x["dst"]
        print(line + "\n        (" + x["why"] + ")")
    counts = {k: sum(1 for x in plan if x["action"] == k) for k in ("rename", "move", "delete", "keep", "leave")}
    tail = "" if a.apply else " (dry run: nothing changed; add --apply to act)"
    print("tidy: " + ", ".join(f"{v} {k}" for k, v in counts.items()) + tail)
    if a.apply:
        r = pub.apply_plan(plan, a.clips)
        print(f"tidy: {len(r['done'])} done, {len(r['skipped'])} skipped")
        for x in r["skipped"]:
            print(f"SKIPPED {x['src']} ({x['reason']})")
    return 0


def cmd_run(a):
    steps = ((cmd_detect,) if a.detect else ()) + (cmd_candidates, cmd_gate, cmd_render, cmd_validate)
    rc = 0
    for step in steps:
        rc = step(a)
        if rc and step is not cmd_validate:
            return rc
    if a.publish:  # the passing short clips, even when another file failed validation
        _publish(a, a.out, rec_start=a.recording)
    if a.montage:  # a montage that cannot be made never undoes the short clips already published
        try:
            rc = rc or cmd_montage(a)
        except ClipError as e:
            eprint(f"montage: not made: {e}")
    if getattr(a, "long_video", False):  # D406: last; its outcome never changes the exit code (see DIR/long/long.json)
        _long_video(a)
    return rc


def _beatdrop_own_kills(a):
    """Fix C (2026-12-10): the recording's verified own kills for BeatDrop (beatdrop.own_kills_from_matches over the
    matches of match_gate.segment: own kill-feed lines and the BR HUD counter rises) -> (kills, None), or ([], plain
    reason) when they cannot be read (no detector pass on this recording, or an unreadable one)."""
    import beatdrop as bd  # noqa: PLC0415
    import detector_pass as dp  # noqa: PLC0415
    try:
        hits_path = _own_hits(a)
        if not hits_path:
            return [], "your kills could not be read (no detector pass on this recording)"
        duration = float(load_json(os.path.join(a.out, dp.SUMMARY)).get("duration") or 0.0)
        matches = mg.segment(mg.read_hits(hits_path), _match_stats(a), duration, mg.stats_config(_gate_pack(a) or {}))
        return bd.own_kills_from_matches(matches, load_config("montage", getattr(a, "montage_config", None))), None
    except (ClipError, OSError, ValueError, KeyError, TypeError) as e:
        return [], f"your kills could not be read ({str(e)[:120]})"


def cmd_beatdrop(a):
    """BD3/BD4 (D415): one BeatDrop montage of --recording (H canvas) from its BD1 moments (--moments, default
    DIR/moments.json) and a song (Settings > Clips > Montage music: the NCS library pick; else, D476, the Settings > Clips music folder or the
    free pack; with no song no BeatDrop is made, the made-here bed is never used) ->
    DIR/beatdrop/clips/B1/beatdrop-<id>.mp4 (a new name per render) + beatdrop-plan.json + DIR/beatdrop/render.json (musicRecords 1, the clip's music
    record). Its own kind beside the kill montages (flag beatdrop): the other reels are not touched.
    BD7 (D418): the V (9:16) file is cut from the same plan beside the H one (render.json files beatdrop-h and
    beatdrop-v; framing from the clip layouts: the V canvas recording (--v-recording or the '-v-' sibling) only; D476:
    without one only the H file is made and the row's "skipped" says why, the H footage is never fitted into 9:16) and
    render.json carries the plan's plain-word summary.
    --retake <op> [--piece N] re-plans from the saved plan (DIR/beatdrop/clips/B1/beatdrop-plan.json) and the same
    song (render.json's music record): only what the retake names changes; the plan records it.
    BD7c (D419): then `validate --out DIR/beatdrop`; with --publish CLIPS the passing files are published as montages
    (a retake as a new video; the earlier takes superseded in uploads.json)."""
    import beatdrop as bd  # noqa: PLC0415
    data_dir = resolve_data_dir(a.data_dir)
    cfg = bd.load_config()
    if not flag_on(data_dir, cfg["flag"]):
        eprint(f"beatdrop: off (the '{cfg['flag']}' flag)")
        return EXIT_FLAG_OFF
    steps = cc.Steps("montage", bd.MAKE_STEPS)  # D532: real steps, never a made-up "0 of 1"
    steps.go("kills")
    ffmpeg, ffprobe = _tools(a)
    mpath = a.moments or os.path.join(a.out, "moments.json")
    if not os.path.isfile(mpath):
        raise ClipError("no moments: run the moment finder (moments.py) on this recording first (or give --moments)")
    mdoc = load_json(mpath)
    # fix C (2026-12-10): pieces only around verified own kills; fewer than ownKills.minKills: no BeatDrop (make())
    own, own_why = _beatdrop_own_kills(a)
    mdoc = dict(mdoc, ownKills=own, **({"ownKillsWhy": own_why} if own_why else {}))
    eprint(f"beatdrop B1: {len(own)} verified own kill(s) in this recording" + (f" ({own_why})" if own_why else ""))
    try:
        info = media_info(ffprobe, a.recording)
    except bd.NotStarted as e:  # nothing written or swept: the previous record and video stay; runs again later
        eprint(f"beatdrop B1: {bd.NOT_STARTED} ({e})")
        return EXIT_NOT_STARTED
    style = None
    if rstyle.on(data_dir) and not a.retake:  # a retake grades with the saved style (below), never a new pick
        st = rstyle.pick(data_dir, "montage", (os.path.basename(a.recording), "beatdrop"))
        if st:
            style = dict(rstyle.effective(st), id=st["id"], name=st["name"])
    out = os.path.join(a.out, "beatdrop")
    wd = os.path.join(out, "clips", "B1")
    encoder = rnd.pick_encoder(a.encoder)
    frame = dict(bd.load_config()["frame"])
    if a.width and a.height:
        frame = {"width": int(a.width), "height": int(a.height)}
    render_path = os.path.join(out, RENDER)
    retake = None
    if a.retake:  # BD7: the saved plan and its song record
        try:
            saved = load_json(os.path.join(wd, bd.PLAN))
            prev = load_json(render_path)
        except (ClipError, OSError, ValueError) as e:
            raise ClipError(f"retake needs a finished BeatDrop montage first (no saved plan or render.json: {e})")
        row0 = next((c for c in prev.get("clips") or [] if c.get("id") == "B1"), None)
        if not row0 or not row0.get("files"):
            raise ClipError("retake needs a finished BeatDrop montage first (render.json has no video)")
        retake = {"op": a.retake, "piece": a.piece, "plan": saved, "music": row0.get("music")}
        # Codex BD7a: the saved style (id, name and the colour it graded with); a retake re-plans nothing it uses
        st = row0.get("style")
        style = dict(st) if isinstance(st, dict) and st.get("id") else None
        if style and "colour" not in style:  # Codex BD7a: a render from before the grade was saved: the library's
            doc = rstyle.load_style(data_dir, style["id"])
            style["colour"] = rstyle.effective(doc)["colour"] if doc else None
    elif a.piece is not None:
        raise ClipError("--piece goes with --retake swap")
    vframe = None
    if a.width and a.height:  # a smaller test frame: the V frame is the same size turned upright
        vframe = {"width": max(2, int(a.width) * 9 // 16 // 2 * 2), "height": int(a.width) // 2 * 2}
    # D413: the H cut prefers the clean gameplay recording (no overlays or face cam; its time base measured by the host,
    # review H3); else the H recording. The H recording still plans (brightness, footage scan); the moments, the plan,
    # the ledger and render.json "recording" stay in its time.
    grec = g_recording(a.recording, a.g_recording)
    ginfo = None
    if grec:
        try:
            ginfo = media_info(ffprobe, grec)
        except Exception as e:  # noqa: BLE001 - an unreadable clean file only means the H recording is used
            ginfo = e
    hsrc, hsource = pick_h_source(a.recording, info, grec, ginfo, read_g_sync(grec, a.recording) if grec else None)
    eprint(f"beatdrop B1: H footage from the {'clean gameplay' if hsource['h'] == 'clean' else 'H'} recording "
           f"{hsource['file']} ({hsource['reason']})")
    vrec = v_recording(a.recording, a.v_recording)
    vinfo = None
    if vrec:
        try:
            vinfo = media_info(ffprobe, vrec)
        except bd.NotStarted as e:
            eprint(f"beatdrop B1: {bd.NOT_STARTED} ({e})")
            return EXIT_NOT_STARTED
        except ClipError as e:  # an unreadable V recording: no V file (D476: H footage is never fitted into 9:16)
            eprint(f"beatdrop B1: the V recording cannot be read ({e}): only the H file is made")
            vrec = None
    vertical = bd.vertical_source(cfg, load_config("layouts", a.layouts_file), vrec, vinfo, vframe)
    no_v = bool((cfg.get("vertical") or {}).get("on")) and vertical is None
    if no_v:
        eprint(f"beatdrop B1: {bd.NO_V_REASON}")

    def write_render(res):  # called by make() inside the heavy-job lock, before the old video is swept
        pl = res["plan"]
        for line in pl.get("log") or []:
            eprint(f"beatdrop B1: {line}")
        done = os.path.join(wd, res["file"]) if res["file"] else None
        row = {"id": "B1", "kind": "beatdrop", "start": 0.0, "end": pl["total"], "music": res["music"],
               # colour always present (None = no grade): a row without the key is from before it was saved
               "style": {"id": style["id"], "name": style["name"], "colour": style.get("colour") or None}
               if style else None,
               "beatdrop": {"plan": bd.PLAN, "stats": pl["stats"], "targets": pl["targets"], "slots": pl["slots"]},
               "files": [{"layout": "beatdrop-h", "file": res["file"], "geometry": "canvas", "flash": res["flash"]}]
               if res["file"] else [],
               "flash": res["flash"],
               # R1 phase 6b (D455): the first render's measured rate and the smaller budget, when it was planned again
               "flashReplan": res.get("flashReplan"),
               # and each smoothing pass over the rendered file's failing windows (beatdrop.smooth_rendered)
               "flashSmooth": {"h": res.get("flashSmooth") or [], "v": (res.get("v") or {}).get("flashSmooth") or []},
               "realism": res.get("realism"),  # D459: the realism look (or why none)
               # fix D (2026-12-10): the clean picture's black bars cropped and scaled away (box, crop) or None
               "hFill": res.get("hFill"),
               "errors": [] if res["file"] else [{"layout": "beatdrop-h", "error": (res["reason"] or "")[:300],
                                                  "stderr": (res["stderr"] or "")[-300:]}],
               "fileStamp": _file_stamp(done) if res["file"] else None,
               "summary": res.get("summary") or [], "retakes": pl.get("retakes") or []}
        v = res.get("v")
        if res["file"] and v and v.get("file"):  # BD7: the V cut of the same plan
            row["files"].append({"layout": "beatdrop-v", "file": v["file"], "geometry": v["layout"],
                                 "frame": dict(vertical["frame"]),  # BD7c: validate checks it against its own frame
                                 "flash": v["flash"], "fileStamp": _file_stamp(os.path.join(wd, v["file"]))})
        elif res["file"] and v:
            row["errors"].append({"layout": "beatdrop-v", "error": (v.get("reason") or "")[:300]})
        elif res["file"] and no_v:  # D476: the V file is made only from the V canvas recording; not made is not a
            # failed render (validate counts errors as failures), so the reason goes in its own list
            row["skipped"] = [{"layout": "beatdrop-v", "reason": bd.NO_V_REASON}]
        write_json_atomic(render_path, {
            "tool": "clipper.beatdrop", "toolVersion": TOOL_VERSION, "createdAt": _now(),
            "musicRecords": 1,  # D414: every clip entry carries "music"; a missing one is unknown (clip_publish)
            "recording": os.path.basename(a.recording), "encoder": encoder, "frame": frame,
            # D413: which file the H footage came from (clean gameplay or the H recording); final review L-b: a plan
            # with a piece before the clean file's start was rendered from the H recording
            "source": hsource if not res.get("cleanDropped") else
            {"h": "stream", "file": os.path.basename(a.recording), "reason": res["cleanDropped"]},
            "beatdrop": {"flag": cfg["flag"], "version": cfg["version"], "status": cfg["status"]},
            "failed": 0 if res["file"] else 1, "clips": [row]})
        # 6h D1 (D466): the used-footage ledger from the plan that was rendered (its pieces' source spans)
        rname = os.path.basename(a.recording)
        _footage_record(a, "beatdrop", out, {"recording": rname, "clips": [row]}, "beatdrop", plan_spans={
            "B1": [fl.span(rname, p["src"]["start"], p["src"]["end"], bw0) for p in pl.get("pieces") or []]})

    # 6h D2 (D466): kills and moves never from posted short videos; calm shots and the deliberate reuse prefer unused,
    # then least-used footage
    bw0 = fl.wall_start(a.recording, getattr(a, "record_start", None))
    bview = _footage_view(a, "beatdrop")
    if bview is not None:
        cfg = dict(cfg, footage=fl.beatdrop_view(bview, os.path.basename(a.recording), bw0, fl.load_config()))
    res = bd.make(a.recording, mdoc, wd, data_dir, ffmpeg, rnd.ENCODERS[encoder], rnd.AUDIO, frame=frame, style=style,
                  seed_parts=(os.path.basename(a.recording), "beatdrop"), audio_tracks=1 if info["has_audio"] else 0,
                  max_sec=a.max_sec, render_json=render_path, write_render=write_render, profile=a.profile,
                  vertical=vertical, retake=retake, cfg=cfg if bview is not None else None,
                  render_src=hsrc if hsource["h"] == "clean" else None, src_offset=hsource.get("offsetSec") or 0.0,
                  # fix D (2026-12-10): the clean file's size, so black bars in its picture are cropped and scaled away
                  render_size=(ginfo.get("width"), ginfo.get("height")) if hsource["h"] == "clean" else None)
    if res["status"] == bd.STOPPED_ON_AIR:  # nothing written to render.json: the job runs again once off air
        eprint(f"beatdrop B1: {bd.STOPPED_ON_AIR} ({res['reason']})")
        return EXIT_ON_AIR
    if res["status"] == bd.NOT_STARTED:  # nothing written either: the previous record and video stay; runs again later
        eprint(f"beatdrop B1: {bd.NOT_STARTED} ({res['reason']})")
        return EXIT_NOT_STARTED
    if res["status"] in (bd.NO_MUSIC, bd.FEW_KILLS):  # D476: no song / fix C: too few own kills: no BeatDrop;
        # nothing written or swept. The studio's task note reads this line (record-clips notMadeNote)
        eprint(f"beatdrop B1: not made: {res['reason']}")
        return 1
    pl = res["plan"]
    if not res["file"]:
        eprint(f"beatdrop B1: FAILED: {res['reason']}")
        return 1
    print(f"beatdrop B1: {pl['total']:.1f} s, {pl['stats']['pieces']} piece(s), {pl['stats']['kills']} kill(s), "
          f"kill drop at {pl['song']['dropAt']:.2f} s, flash {res['flash']['peakFlashesPerSecond']}/s, music {res['music'].get('source') if res['music'] else 'none'}")
    v = res.get("v")
    if v:
        print(f"beatdrop B1 V: {v['file'] or 'not published: ' + (v['reason'] or '')} (layout {v['layout']})")
    for line in res.get("summary") or []:
        print(f"beatdrop B1: {line}")
    steps.go("save")  # D532: the last step (validate, then publish with its own file count)
    # BD7c (D419): validated like every reel (each file against its own frame) and, with --publish, published as a
    # montage (a retake is a new video; the earlier takes are marked superseded so posting never sends them)
    bd_pub = getattr(a, "publish_beatdrop", None) or a.publish
    sub = argparse.Namespace(**{**vars(a), "out": out, "publish": bd_pub})
    rc = cmd_validate(sub)
    if bd_pub:
        _publish(sub, out, run_name=os.path.basename(os.path.normpath(a.out)), rec_start=a.recording)
    return rc


def cmd_countdown(a):
    """RR1 (D424): the Top N countdown reel (flag countdown-reel) -> DIR/clips/R1/countdown.mp4 + DIR/render.json
    (tool clipper.countdown, one vertical clip, its entries). Items: --items (a JSON list [{file, name}], #1 first)
    or the best rendered vertical clips across the runs under the data folder. Off air only, one heavy job at a time;
    then validate and, with --publish CLIPS, published as kind countdown."""
    import countdown as cd  # noqa: PLC0415
    data_dir = resolve_data_dir(a.data_dir)
    cfg = cd.load_config()
    if not flag_on(data_dir, cfg["flag"]):
        eprint(f"countdown: off (the '{cfg['flag']}' flag)")
        return EXIT_FLAG_OFF
    if a.width and a.height:  # a smaller test frame
        cfg = dict(cfg, frame={"width": int(a.width) // 2 * 2, "height": int(a.height) // 2 * 2})
    # Codex RR1: publishing keys on the run folder, clip id and layout, so one countdown reel per folder; the clip
    # folder is reserved atomically (two commands with the same --out: the second stops here)
    wd = os.path.join(a.out, "clips", cd.CLIP_ID)
    if os.path.exists(os.path.join(a.out, RENDER)):
        raise ClipError("countdown: --out must be a new folder (one countdown reel per folder)")
    try:
        os.makedirs(wd)
    except FileExistsError:
        raise ClipError("countdown: --out must be a new folder (one countdown reel per folder)") from None
    progress_line("montage", 0, 0, "making the countdown reel")  # D532: total 0 = amount not known yet
    ffmpeg, ffprobe = _tools(a)
    items = cd.user_items(a.items, cfg) if a.items else cd.pick_items(data_dir, cfg)
    encoder = rnd.pick_encoder(a.encoder)
    # D459: the countdown's realism look, only on entries made without a grade (countdown.graded); one pick per reel
    realism, rlrec, _ = rreal.for_render(data_dir, "countdown", wd, cfg["frame"],
                                         (os.path.basename(os.path.normpath(a.out)), "countdown"))
    # D428: picked items get flash retries (the clip holding the worst window left out); the user's list does not
    try:
        res = cd.make_auto(items, wd, cfg,
                           lambda its: cd.make(its, wd, ffmpeg, ffprobe, rnd.ENCODERS[encoder], rnd.AUDIO, cfg,
                                               realism=realism),
                           pick=None if a.items else (lambda ex: cd.pick_items(data_dir, cfg, exclude=ex)))
    finally:
        rreal.cleanup(wd)
    items = res["items"]
    if res["status"] == cd.STOPPED_ON_AIR:
        eprint(f"countdown {cd.CLIP_ID}: {cd.STOPPED_ON_AIR} ({res['reason']})")
        return EXIT_ON_AIR
    if res["status"] == cd.NOT_STARTED:
        eprint(f"countdown {cd.CLIP_ID}: {cd.NOT_STARTED} ({res['reason']})")
        return EXIT_NOT_STARTED
    entries = [{"rank": len(items) - i, "name": it["name"], "source": os.path.basename(it["file"])}
               for i, it in enumerate(items)]
    row = {"id": cd.CLIP_ID, "kind": "countdown", "start": 0.0, "end": res["total"] or 0.0,
           "labels": [], "countdown": entries, "flash": res["flash"], "music": cd.combined_music(items),
           "dropped": res["dropped"],
           "realism": dict(rlrec, entries=sum(1 for it in items if it.get("graded", True) is False))
           if isinstance(rlrec, dict) else rlrec,  # D459: the look and how many entries got it
           "files": [{"layout": cd.LAYOUT, "file": res["file"], "geometry": "canvas", "frame": dict(cfg["frame"])}]
           if res["file"] else [],
           "errors": [] if res["file"] else [{"layout": cd.LAYOUT, "error": (res["reason"] or "")[:300]}],
           "fileStamp": _file_stamp(os.path.join(wd, res["file"])) if res["file"] else None}
    write_json_atomic(os.path.join(a.out, RENDER), {
        "tool": cd.TOOL, "toolVersion": TOOL_VERSION, "createdAt": _now(), "recording": "countdown",
        "musicRecords": 1,  # D414: the reel's record is combined from its entries' (countdown.combined_music)
        "encoder": encoder, "frame": cfg["frame"],
        "countdown": {"flag": cfg["flag"], "version": cfg["version"], "status": cfg["status"]},
        "failed": 0 if res["file"] else 1, "clips": [row]})
    if not res["file"]:
        eprint(f"countdown {cd.CLIP_ID}: FAILED: {res['reason']}")
        return 1
    print(f"countdown {cd.CLIP_ID}: {res['total']:.1f} s, {len(items)} entries, "
          f"flash {res['flash']['peakFlashesPerSecond']}/s")
    progress_line("montage", 1, 1, "countdown reel done")
    rc = cmd_validate(a)
    if a.publish:
        _publish(a, a.out, run_name=os.path.basename(os.path.normpath(a.out)))
    return rc


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _iso_ms(ts):
    """ISO UTC with milliseconds and a Z (the live saves' `at` format, so string order is time order)."""
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# ---------------------------------------------------------------- cli

def build_parser():
    p = argparse.ArgumentParser(prog="clipper", description="F6 post-stream clipper (flag: clip-pipeline)")
    p.add_argument("--data-dir")
    p.add_argument("--ffmpeg")
    p.add_argument("--ffprobe")
    p.add_argument("--ranking")
    p.add_argument("--layouts-file")
    p.add_argument("--targets")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common(sp, recording=True):
        sp.add_argument("--out", required=True)
        if recording:
            # absolute: ffmpeg renders run in a work folder, where a relative path does not resolve
            sp.add_argument("--recording", required=True, type=os.path.abspath)

    def cand_args(sp):
        sp.add_argument("--markers", action="append", default=[])
        sp.add_argument("--chat-db")
        sp.add_argument("--hits")
        sp.add_argument("--record-start")
        sp.add_argument("--no-audio", action="store_true")
        # D443 T6: a transcript of the recording (segments JSON) for marker phrases; optional
        sp.add_argument("--transcript")

    def render_args(sp):
        sp.add_argument("--layouts")
        sp.add_argument("--only")
        sp.add_argument("--v-recording", type=os.path.abspath,
                        help="V canvas recording for source-v layouts (default: the '-v-' sibling of --recording)")
        sp.add_argument("--encoder", default="auto")
        sp.add_argument("--captions", default="none", choices=caps.BACKENDS)
        sp.add_argument("--whisper-bin")
        sp.add_argument("--whisper-model")
        sp.add_argument("--language")

    def detect_args(sp):
        sp.add_argument("--game")
        sp.add_argument("--detector-config")
        sp.add_argument("--profile")
        sp.add_argument("--layout")
        sp.add_argument("--project", type=os.path.abspath,
                        help="Ujwalam project of a canvas recording: scan only its game layer's area (D235)")
        sp.add_argument("--fps", type=float)
        # the speed stage's threads (D462, speed_stages.MAX_THREADS); the job's CPU cap does the limiting
        # D531 (2026-12-05: "invalid choice: '8'" stopped three jobs): a number out of range is clamped, never refused
        sp.add_argument("--threads", type=threads_arg, default=4, metavar=f"1-{ss.MAX_THREADS}")

    s = sub.add_parser("detect"); common(s); detect_args(s); s.set_defaults(fn=cmd_detect)
    s = sub.add_parser("candidates"); common(s); cand_args(s); s.set_defaults(fn=cmd_candidates)
    s = sub.add_parser("gate"); common(s); s.add_argument("--hits"); s.add_argument("--game")
    s.add_argument("--detector-config"); s.set_defaults(fn=cmd_gate)
    s = sub.add_parser("render"); common(s); render_args(s); s.set_defaults(fn=cmd_render)
    s = sub.add_parser("validate"); common(s, recording=False); s.add_argument("--no-decode", action="store_true")
    s.set_defaults(fn=cmd_validate)
    def publish_arg(sp):
        sp.add_argument("--publish", type=os.path.abspath,
                        help="clips folder: finished, validated videos are linked there under the naming convention")

    s = sub.add_parser("run"); common(s); cand_args(s); render_args(s); s.add_argument("--no-decode", action="store_true")
    detect_args(s); s.add_argument("--detect", action="store_true"); publish_arg(s)
    s.add_argument("--publish-long", type=os.path.abspath,
                   help="long highlights video publish folder (defaults to --publish)")
    s.add_argument("--montage", action="store_true", help="also make kill montages (needs the V recording)")

    s.add_argument("--montage-config")
    s.add_argument("--long-video", action="store_true", help="also make the long highlights video of --recording (D406)")
    s.set_defaults(fn=cmd_run)
    s = sub.add_parser("long", help="the long highlights video of --recording only (D406; its own job in the studio)")
    common(s); cand_args(s); render_args(s); detect_args(s); publish_arg(s)
    s.add_argument("--publish-long", type=os.path.abspath,
                   help="long highlights video publish folder (defaults to --publish)")
    s.add_argument("--no-decode", action="store_true"); s.add_argument("--montage-config")
    s.set_defaults(fn=cmd_long)

    s = sub.add_parser("montage"); common(s)
    s.add_argument("--hits"); s.add_argument("--montage-config")
    s.add_argument("--whisper-bin"); s.add_argument("--whisper-model")  # ED2 captions (flag reel-captions)
    s.add_argument("--v-recording", type=os.path.abspath); s.add_argument("--encoder", default="auto")
    s.add_argument("--record-start"); s.add_argument("--no-decode", action="store_true"); publish_arg(s)
    s.add_argument("--resume", action="store_true",
                   help="keep each reel an earlier, stopped run of this folder finished; render only the missing ones")
    s.set_defaults(fn=cmd_montage)
    s = sub.add_parser("beatdrop", help="one BeatDrop montage (BD3/BD4, D415; flag beatdrop) from the recording's moments")
    common(s)
    s.add_argument("--moments", type=os.path.abspath, help="BD1 moments JSON (default DIR/moments.json)")
    s.add_argument("--encoder", default="auto"); s.add_argument("--max-sec", type=float)
    s.add_argument("--width", type=int); s.add_argument("--height", type=int)
    s.add_argument("--profile", type=os.path.abspath,
                   help="profile JSON for the BD5 title brand and player name (default data/profile.local.json)")
    s.add_argument("--v-recording", type=os.path.abspath,
                   help="V canvas recording for the V cut (default: the '-v-' sibling of --recording)")
    s.add_argument("--g-recording", type=os.path.abspath,
                   help="D413 clean gameplay recording for the H cut (default: the '-g-' sibling of --recording; "
                        "the H recording when there is none or it does not fit)")
    s.add_argument("--retake", choices=["another-take", "slower-intro", "more-third-person", "swap"],
                   help="BD7: change the saved plan only where named and render again")
    s.add_argument("--piece", type=int, help="the piece number for --retake swap (1-based)")
    s.add_argument("--record-start"); s.add_argument("--no-decode", action="store_true"); publish_arg(s)
    s.add_argument("--publish-beatdrop", type=os.path.abspath,
                   help="BeatDrop publish folder (defaults to --publish)")
    s.set_defaults(fn=cmd_beatdrop)
    s = sub.add_parser("countdown", help="the Top N countdown reel (RR1, D424; flag countdown-reel) from the best clips")
    common(s, recording=False)
    s.add_argument("--items", type=os.path.abspath, help="a JSON list [{file, name}], #1 first (default: the best "
                   "rendered vertical clips across the runs)")
    s.add_argument("--encoder", default="auto"); s.add_argument("--width", type=int); s.add_argument("--height", type=int)
    s.add_argument("--record-start"); s.add_argument("--no-decode", action="store_true"); publish_arg(s)
    s.set_defaults(fn=cmd_countdown)
    s = sub.add_parser("recaption", help="render one reel again with its edited transcript (ED2, flag reel-captions)")
    common(s, recording=False)
    s.add_argument("--id", required=True); s.add_argument("--source", type=os.path.abspath)
    s.add_argument("--encoder", default="auto"); s.set_defaults(fn=cmd_recaption)
    s = sub.add_parser("publish"); common(s, recording=False)
    s.add_argument("--to", required=True, help="the clips folder"); s.set_defaults(fn=cmd_publish)
    s = sub.add_parser("tidy")
    s.add_argument("--recordings", type=os.path.abspath); s.add_argument("--clips", type=os.path.abspath)
    g = s.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", help="list only (the default)")
    g.add_argument("--apply", action="store_true", help="do the listed moves, renames and deletes")
    s.set_defaults(fn=cmd_tidy)
    s = sub.add_parser("live-review"); common(s, recording=False)
    s.add_argument("--saves", required=True, type=os.path.abspath, help="live clipper session folder (saves.jsonl)")
    s.add_argument("--since", help="ISO UTC time: saves at or after it only")
    s.add_argument("--until", help="ISO UTC time: saves at or before it only")
    s.add_argument("--layouts"); s.add_argument("--encoder", default="auto")
    s.add_argument("--matches", type=os.path.abspath,
                   help="matches.json of the same session's recording (`run`): saves in skipped matches are dropped")
    s.add_argument("--recording", type=os.path.abspath,
                   help="H recording of the same stream: its matches (detect + gate) drop saves in skipped matches")
    s.add_argument("--record-start"); detect_args(s)
    s.add_argument("--no-decode", action="store_true"); publish_arg(s)
    s.add_argument("--publish-long", type=os.path.abspath,
                   help="long highlights video publish folder (defaults to --publish)")
    s.add_argument("--drop-used-saves", action="store_true",
                   help="delete the window's replay saves (live clipper intermediates) once every clip rendered")
    s.add_argument("--montage", action="store_true",
                   help="then kill montages + match reels of --recording, cut from the V recording (D322 proposed)")
    s.add_argument("--v-recording", type=os.path.abspath,
                   help="V canvas recording for --montage (default: the '-v-' sibling of --recording)")
    s.add_argument("--montage-config")

    s.add_argument("--whisper-bin"); s.add_argument("--whisper-model")  # ED2 captions (flag reel-captions)
    s.add_argument("--long-video", action="store_true", help="also make the long highlights video of --recording (D406)")
    s.set_defaults(fn=cmd_live_review)

    return p


def main(argv=None):
    a = build_parser().parse_args(argv)
    try:
        data_dir = resolve_data_dir(a.data_dir)
        if not clips_allowed(data_dir):
            eprint(f"clipper: clips are off (Settings > Clips, or the '{FLAG}' flag)")
            return EXIT_FLAG_OFF
        ensure_provenance_since(data_dir)  # D414: music records start no later than this run's first render
        if getattr(a, "out", None):
            a.out = os.path.abspath(a.out)
            check_out_dir(a.out, corpus_dir())
        lower_own_priority(background_io=True)  # post-stream job: the user's clicks come first (2026-11-26)
        cc.sweep_progress_files()  # D502 review 11: progress files a killed run left in the temp folder
        fl.backfill_once(data_dir, log=eprint)  # 6h D3 (D466): footage of older reels, once, off air, time-bounded
        # speed stages (D462, Settings > Clips "Processing speed"): CPU cap, estimate and bottleneck warnings, history
        job_type = getattr(getattr(a, "fn", None), "__name__", "job").removeprefix("cmd_")
        if os.environ.get("UJWALAM_HEADLESS") != "1" and enable_pacing(data_dir):
            speed_preflight(data_dir, job_type, getattr(a, "out", None))
        contain_children()  # ffmpeg and other children end with this process, however it ends (D311 proposed)
        end_tree_when_parent_gone()  # started by Ujwalam: ends with it, ffmpeg children included (D311 proposed)
        rc = a.fn(a)
        if rc in (0, None):
            record_run(data_dir, job_type)
        return rc
    except ClipError as e:
        eprint(f"clipper: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
