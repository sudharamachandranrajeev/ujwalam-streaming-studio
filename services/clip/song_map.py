# SPDX-License-Identifier: GPL-3.0-or-later
"""BD2 song map (plan docs/plan/2026-11-21-beatdrop-montages.md section 5 BD2, D414). For one track:

- beat grid: the tempo from music_library (onset envelope + autocorrelation), then a weighted least-squares fit of the
  beat period and phase to the onset times (each onset timed to the sample on its rising edge), so the grid holds over
  the whole track instead of drifting by an envelope frame;
- downbeats: of the beatsPerBar phases, the one whose beats carry the most low-band (kick) energy;
- sections: bar energy split into loud and quiet runs (between the lowPercentile and highPercentile bar levels); loud
  runs are drops, a quiet run at the start is the intro, at the end the outro, between drops a breakdown; the rising
  bars at the end of a quiet run before a drop are the build;
- drops: the first downbeat of each loud run;
- transients: the strongest onsets (a gunshot can land on them), with whether each is on a beat.

Numbers only (schema data/schemas/song-map.schema.json); settings in data/clip/song-map.json. Off air only, guarded
decode, CPU, one heavy clip job at a time (clip_common.HeavyJobLock). Codex BD review: the track must be a plain file
on this PC's own fixed drive inside the given music folder (reel_style.local_file_problem + the music library's
folder rule); it is opened with the demuxer named from its extension and the file protocol only
(style_analyse.audio_open_kw); the guard (style_analyse.Guard: on air every N sound frames, wall clock, memory, frame
cap) runs through the decode and between every analysis step, and its stop is never caught. Checked on synthetic
tracks only; real tracks UNVERIFIED.

  load_config(path=None)
  make_guard(cfg, live) -> style_analyse.Guard
  song_map(path, root, cfg=None, live=on_air, guard=None, beats_from=None, beat_note=None) -> dict
    D534: beats_from (beat_this.backend, Settings > Clips 'Beats from the beat model') gives the beat
    model's beats and downbeats; they replace the grid only when they pass model_beats_problem (today's tempo checks)
    and the grid's off-beat check (more kick on the beats than half a beat later; a synthetic track with off-beat hats
    made the model pick the hats), and the sections, drops and transients follow them. beatSource in the result says which was used and why.
  CLI: song_map.py --track T --root FOLDER [--out map.json]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from clip_common import CLIP_DATA, ClipError, HeavyJobLock, eprint, load_json, lower_own_priority, on_air, write_json_atomic  # noqa: E402
import music_library as ml  # noqa: E402
import style_analyse as sa  # noqa: E402

CONFIG_FILE = os.path.join(CLIP_DATA, "song-map.json")
SECTION_KINDS = ("intro", "build", "drop", "breakdown", "outro")


def _np():
    import numpy as np  # noqa: PLC0415
    return np


def load_config(path=None):
    return load_json(path or CONFIG_FILE)


def envelope(mono, sr, fft, hop, low_hz):
    """-> (onset flux per frame, low-band energy per frame); batched, bounded memory."""
    np = _np()
    n = 1 + (len(mono) - fft) // hop
    if n < 8:
        raise ClipError("track too short to map")
    win = np.hanning(fft).astype(np.float32)
    freqs = np.fft.rfftfreq(fft, 1.0 / sr)
    lowb = freqs <= float(low_hz)
    flux, low = np.zeros(n), np.zeros(n)
    prev = None
    for f0 in range(0, n, 256):
        f1 = min(n, f0 + 256)
        idx = np.arange(fft)[None, :] + hop * np.arange(f0, f1)[:, None]
        mag = np.abs(np.fft.rfft(mono[idx] * win[None, :], axis=1))
        low[f0:f1] = (mag[:, lowb] ** 2).sum(axis=1)
        lm = np.log1p(10.0 * mag)
        allm = lm if prev is None else np.vstack([prev, lm])
        d = np.maximum(0.0, np.diff(allm, axis=0)).sum(axis=1)
        flux[f0 + (1 if prev is None else 0):f1] = d
        prev = lm[-1:]
    return flux, low


def _peaks(env):
    np = _np()
    thr = float(np.median(env) + 1.0 * np.std(env))
    i = np.arange(1, len(env) - 1)
    ok = (env[i] > thr) & (env[i] >= env[i - 1]) & (env[i] > env[i + 1])
    return i[ok]


def refine(mono, sr, frame, fft, hop, cfg):
    """The onset's sample time: the first point on the rising edge of the smoothed level that reaches `share` of the
    way from the quiet before it to its peak, searched over the frame's samples."""
    np = _np()
    rc = cfg["onsetRefine"]
    n, h = int(rc["fft"]), int(rc["hop"])
    s0, s1 = max(0, frame * hop - fft), min(len(mono), frame * hop + fft)  # a window back: the flux peaks late
    if s1 - s0 < 2 * n:
        return (frame * hop + fft / 2) / sr
    x = mono[s0:s1]
    k = 1 + (len(x) - n) // h
    idx = np.arange(n)[None, :] + h * np.arange(k)[:, None]
    lm = np.log1p(10.0 * np.abs(np.fft.rfft(x[idx] * np.hanning(n)[None, :], axis=1)))
    d = np.maximum(0.0, np.diff(lm, axis=0)).sum(axis=1)  # d[j]: frame j+1 against frame j
    j = int(np.argmax(d)) + 1
    return (s0 + j * h + n * float(rc["share"])) / sr


def first_of_groups(times, weights, gap):
    """Onsets closer than `gap` are one sound (a bass note ringing under a kick makes several low-band peaks): the
    first time, with the group's strongest weight."""
    out_t, out_w = [], []
    for t, w in sorted(zip(times, weights)):
        if out_t and t - out_t[-1] < gap:
            out_w[-1] = max(out_w[-1], w)
            continue
        out_t.append(t)
        out_w.append(w)
    return out_t, out_w


def fit_grid(times, weights, bpm, offset, cfg):
    """Weighted least squares t = phase + k * period over the onsets near the grid. -> (period, phase, rms_ms, inliers)."""
    np = _np()
    fc = cfg["fit"]
    t, w = np.asarray(times, float), np.asarray(weights, float)
    if len(t):
        keep = w >= np.percentile(w, float(fc["peakPercentile"]))
        t, w = t[keep], w[keep]
    period, phase = 60.0 / float(bpm), float(offset)
    rms, inl = None, 0
    if len(t):  # start from whichever of the phase and the phase half a beat on holds more onsets
        def near(ph):
            r = t - (ph + np.round((t - ph) / period) * period)
            return float(w[np.abs(r) < float(fc["tolerance"]) * period].sum())
        if near(phase + period / 2) > near(phase):
            phase += period / 2
    for _ in range(int(fc["rounds"])):
        k = np.round((t - phase) / period)
        r = t - (phase + k * period)
        ok = np.abs(r) < float(fc["tolerance"]) * period
        if ok.sum() < int(fc["minInliers"]):
            break
        A = np.stack([np.ones(ok.sum()), k[ok]], axis=1) * np.sqrt(w[ok])[:, None]
        sol, *_ = np.linalg.lstsq(A, t[ok] * np.sqrt(w[ok]), rcond=None)
        phase, period = float(sol[0]), float(sol[1])
        k = np.round((t - phase) / period)
        r = t - (phase + k * period)
        ok = np.abs(r) < float(fc["tolerance"]) * period
        rms, inl = float(np.sqrt(np.mean(r[ok] ** 2)) * 1000.0) if ok.any() else None, int(ok.sum())
    return period, phase % period, rms, inl


def sections(bar_db, bar_t, dur, cfg):
    """[(kind, start, end, energyDb)] from the bars' energy."""
    np = _np()
    sc = cfg["sections"]
    if not bar_db:
        return [("intro", 0.0, dur, None)]
    lo, hi = np.percentile(bar_db, float(sc["lowPercentile"])), np.percentile(bar_db, float(sc["highPercentile"]))
    thr = 0.5 * (lo + hi)
    loud = [v > thr for v in bar_db]
    runs = []  # [loud, first bar, last bar + 1]
    for i, v in enumerate(loud):
        if runs and runs[-1][0] == v:
            runs[-1][2] = i + 1
        else:
            runs.append([v, i, i + 1])
    m = int(sc["minBars"])
    changed = True
    while changed and len(runs) > 1:  # a run shorter than minBars joins its neighbour
        changed = False
        for j, r in enumerate(runs):
            if r[2] - r[1] < m:
                if j > 0:
                    runs[j - 1][2] = r[2]
                else:
                    runs[1][1] = r[1]
                runs.pop(j)
                k = 1
                while k < len(runs):  # neighbours now alike: merge
                    if runs[k][0] == runs[k - 1][0]:
                        runs[k - 1][2] = runs[k][2]
                        runs.pop(k)
                    else:
                        k += 1
                changed = True
                break
    out = []
    first_loud = next((j for j, r in enumerate(runs) if r[0]), None)
    last_loud = max((j for j, r in enumerate(runs) if r[0]), default=None)
    for j, (is_loud, b0, b1) in enumerate(runs):
        if is_loud:
            out.append(["drop", b0, b1])
            continue
        kind = "intro" if first_loud is None or j < first_loud else "outro" if j > last_loud else "breakdown"
        nxt_loud = j + 1 < len(runs) and runs[j + 1][0]
        nb = 0
        if nxt_loud:
            k = b1 - 1
            while k > b0 and bar_db[k] - bar_db[k - 1] >= float(sc["buildRiseDbPerBar"]) and nb < int(sc["buildMaxBars"]):
                nb += 1
                k -= 1
            if nb < int(sc["buildMinBars"]):
                nb = 0
        if b1 - nb > b0:
            out.append([kind, b0, b1 - nb])
        if nb:
            out.append(["build", b1 - nb, b1])
    res = []
    for i, (kind, b0, b1) in enumerate(out):
        start = 0.0 if i == 0 else bar_t[b0]
        end = dur if i == len(out) - 1 else bar_t[b1]
        res.append((kind, round(start, 3), round(end, 3), round(float(np.mean(bar_db[b0:b1])), 2)))
    return res


def make_guard(cfg, live):
    g = cfg["guard"]
    return sa.Guard({"guard": {"checkEveryFrames": g["checkEveryFrames"], "maxWallSecPerExample": g["maxWallSec"],
                               "maxMemMb": g["maxMemMb"]}}, live, max_frames=int(g["maxFrames"]))


def track_problem(path, root, drive_type=None):
    """None when the track may be read; else why not, in plain words."""
    import reel_style as rs  # noqa: PLC0415 - the drive and link rule lives there
    if not isinstance(root, str) or not root:
        return "the music folder is required"
    p = rs.local_file_problem(path, drive_type)
    if p:
        return p
    if not ml.inside(path, root):
        return f"{os.path.basename(path)}: not a plain file inside the music folder (links are not followed)"
    try:
        sa.audio_open_kw(path)
    except ClipError as e:
        return str(e)
    return None


def kick_sum(low, frame_t, times, win=0.08):
    """The low-band (kick) energy right after each time (its loudest frame within win seconds), summed."""
    np = _np()
    a = np.searchsorted(frame_t, times)
    b = np.searchsorted(frame_t, np.asarray(times) + win, side="right")
    return float(sum(float(low[i:j].max()) for i, j in zip(a, b) if j > i))


def model_beats_problem(got, cfg, mcfg):
    """D534: today's tempo checks on the beat model's beats -> None when they pass, else why not. The plan treats the
    song as a steady grid (one period, beatsPerBar beats a bar), so the model's beats must hold one: enough beats, a
    tempo inside the music library's range, most gaps near the median gap, and beatsPerBar beats between downbeats."""
    np = _np()
    bc = cfg["beatModel"]
    beats = sorted(float(b) for b in (got or {}).get("beats") or [])
    downs = sorted(float(d) for d in (got or {}).get("downbeats") or [])
    if len(beats) < int(bc["minBeats"]):
        return f"the beat model found {len(beats)} beats (fewer than {int(bc['minBeats'])})"
    gaps = np.diff(beats)
    period = float(np.median(gaps))
    bpm = 60.0 / period if period > 0 else 0.0
    lo, hi = float(mcfg["bpm"]["min"]), float(mcfg["bpm"]["max"])
    if not lo <= bpm <= hi:
        return f"the beat model's tempo {bpm:.1f} BPM is outside {lo:g}-{hi:g} BPM"
    share = float(np.mean(np.abs(gaps - period) <= float(cfg["fit"]["tolerance"]) * period))
    if share < float(bc["minSteadyShare"]):
        return f"the beat model's beats are not steady ({share:.0%} of gaps near {period * 1000:.0f} ms)"
    if len(downs) < 2:
        return "the beat model found fewer than two downbeats"
    per_bar = [sum(1 for b in beats if a - 1e-6 <= b < z - 1e-6) for a, z in zip(downs, downs[1:])]
    if int(np.median(per_bar)) != int(cfg["beatsPerBar"]):
        return f"the beat model's bars have {int(np.median(per_bar))} beats, not {int(cfg['beatsPerBar'])}"
    return None


def song_map(path, root, cfg=None, live=on_air, guard=None, drive_type=None, beats_from=None, beat_note=None):
    """beats_from (D534, beat_this.backend): the beat model's beats(path, guard=, max_sec=, open_kw=) -> {"beats",
    "downbeats", "provider"}; used when they pass model_beats_problem, else today's grid. beat_note: why the model was
    not used (switch on, model missing). The result's beatSource says which was used and why."""
    np = _np()
    cfg = cfg or load_config()
    if live is None or live() is not False:
        raise ClipError("the studio is live or recording (or that cannot be told): songs are mapped off air only")
    bad = track_problem(path, root, drive_type)
    if bad:
        raise ClipError(bad)
    guard = guard or make_guard(cfg, live)
    step = lambda: guard.tick(force=True)  # noqa: E731 - between the analysis steps: time, memory, on air
    mcfg = ml.load_config()
    sr = ml.SR
    ml._open_checked(path, root)  # noqa: SLF001 - right before opening: still a plain file inside the folder
    mono = ml.decode(path, sr, 1, max_sec=float(cfg["maxAnalyseSec"]), open_kw=sa.audio_open_kw(path), guard=guard)[:, 0]
    step()
    dur = len(mono) / sr
    if dur < float(mcfg["minTrackSec"]):
        raise ClipError(f"{os.path.basename(path)}: shorter than {mcfg['minTrackSec']:g} s")
    env0, rate0, _c = ml._onsets(mono, sr)  # noqa: SLF001 - the library's tempo, then our own fit
    bpm0, off0 = ml.tempo(env0, rate0, mcfg)
    step()
    fft, hop = int(cfg["fft"]), int(cfg["hop"])
    flux, low = envelope(mono, sr, fft, hop, cfg["lowBandHz"])
    pk = _peaks(flux)
    times = [refine(mono, sr, int(i), fft, hop, cfg) for i in pk]
    strength = [float(flux[i]) for i in pk]
    step()
    # the grid is fitted to the low-band (kick) onsets: bright off-beat hits (hats) would pull it half a beat off
    lflux = np.concatenate([[0.0], np.maximum(0.0, np.diff(np.log1p(low / (float(np.median(low)) + 1e-12))))])
    lpk = _peaks(lflux)
    ltimes, lw = first_of_groups([refine(mono, sr, int(i), fft, hop, cfg) for i in lpk], [float(lflux[i]) for i in lpk],
                                 float(cfg["fit"]["groupSec"]))
    period, phase, rms, inl = fit_grid(ltimes, lw, bpm0, off0, cfg)
    if rms is None:  # no clear kick: fit to every onset
        period, phase, rms, inl = fit_grid(times, strength, bpm0, off0, cfg)
    step()
    frame_t = (np.arange(len(low)) * hop + fft / 2.0) / sr

    def kick(ph):  # low-band energy right after each beat of a grid with this phase
        s = 0.0
        for b in np.arange(ph, dur, period):
            sel = (frame_t >= b) & (frame_t <= b + 0.08)
            if sel.any():
                s += float(low[sel].max())
        return s

    if kick((phase + period / 2) % period) > kick(phase):  # locked on the off-beats (hats): the beat is the kick
        p2, ph2, r2, i2 = fit_grid(times, strength, 60.0 / period, (phase + period / 2) % period, cfg)
        if abs(((ph2 - phase) % period) - period / 2) < 0.15 * period:
            period, phase, rms, inl = p2, ph2, r2, i2
        else:
            phase = (phase + period / 2) % period
    beats = [round(phase + k * period, 4) for k in range(int((dur - phase) / period) + 1) if phase + k * period <= dur]
    bpb = int(cfg["beatsPerBar"])
    score = [0.0] * bpb
    for k, b in enumerate(beats):
        sel = (frame_t >= b) & (frame_t <= b + 0.08)
        if sel.any():
            score[k % bpb] += float(low[sel].max())
    m = int(np.argmax(score)) if any(score) else 0
    downbeats = beats[m::bpb]
    source = {"used": "grid"}
    if beat_note:
        source["note"] = beat_note
    if beats_from is not None:  # D534: the beat model's beats and downbeats when they pass today's tempo checks
        try:
            got = beats_from(path, guard=guard, max_sec=float(cfg["maxAnalyseSec"]), open_kw=sa.audio_open_kw(path))
        except sa.GuardStop:
            raise  # on air, time, memory: never caught
        except Exception as e:  # noqa: BLE001 - the model failing never stops the song map: today's grid
            got, why = None, f"the beat model failed ({type(e).__name__}: {str(e)[-160:]})"
        else:
            why = model_beats_problem(got, cfg, mcfg)
            if not why:  # the grid's own off-beat check: the beat is where the kick is, not half a beat later
                mb = np.asarray(sorted(float(b) for b in got["beats"]))
                half = float(np.median(np.diff(mb))) / 2.0
                if kick_sum(low, frame_t, mb + half) > kick_sum(low, frame_t, mb):
                    why = "the beat model's beats sit on the off-beats (more kick half a beat later)"
        step()
        if why:
            source.update(note=why + ": today's beats")
        else:
            grid_bpm = 60.0 / period
            beats, downbeats = list(got["beats"]), list(got["downbeats"])
            period = float(np.median(np.diff(beats)))
            phase = beats[0] % period
            source = {"used": "beat-model", "provider": str(got.get("provider") or "")[:60],
                      "gridBpm": round(grid_bpm, 3)}
    bar_t = list(downbeats)
    bar_db = []
    for i, t0 in enumerate(bar_t):
        t1 = bar_t[i + 1] if i + 1 < len(bar_t) else min(dur, t0 + bpb * period)
        seg = mono[int(t0 * sr):int(t1 * sr)].astype(np.float64)
        bar_db.append(float(20 * math.log10(math.sqrt(float(np.mean(seg * seg)) + 1e-12))) if len(seg) else -120.0)
    step()
    secs = sections(bar_db, bar_t, dur, cfg)
    drops = [s[1] for s in secs if s[0] == "drop"]
    tc = cfg["transients"]
    tr = []
    if strength:
        cut = float(np.percentile(strength, float(tc["percentile"])))
        smax = max(strength)
        tr = sorted(((t, s) for t, s in zip(times, strength) if s >= cut), key=lambda x: -x[1])[:int(tc["max"])]
        tr = [{"t": round(t, 4), "strength": round(s / smax, 3),
               "onBeat": bool(beats) and min(abs(t - b) for b in beats) <= 0.05} for t, s in sorted(tr)]
    return {"version": 1, "duration": round(dur, 3), "bpm": round(60.0 / period, 3), "period": round(period, 5),
            "phase": round(phase, 4), "beatsPerBar": bpb, "fit": {"rmsMs": None if rms is None else round(rms, 2), "inliers": inl,
            "libraryBpm": bpm0}, "beats": beats, "downbeats": downbeats,
            "sections": [{"kind": k, "start": s, "end": e, "energyDb": d} for k, s, e, d in secs],
            "drops": drops, "transients": tr, "beatSource": source}


def main(argv=None):
    ap = argparse.ArgumentParser(description="BD2 song map (off air only)")
    ap.add_argument("--track", required=True)
    ap.add_argument("--root", required=True, help="the music folder the track must be inside (local fixed drive, no links)")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    lower_own_priority()
    try:
        with HeavyJobLock(job="song-map"):
            r = song_map(a.track, a.root)
        if a.out:
            write_json_atomic(a.out, r)
            print(json.dumps({"ok": True, "bpm": r["bpm"], "drops": r["drops"], "out": a.out}))
        else:
            print(json.dumps(r))
        return 0
    except ClipError as e:
        eprint(f"song map: {e}")
        return 2


if __name__ == "__main__":
    sys.exit(main())
