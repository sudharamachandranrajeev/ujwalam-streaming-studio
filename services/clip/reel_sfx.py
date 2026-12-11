# SPDX-License-Identifier: GPL-3.0-or-later
"""FX3 sound effects on the joins of a reel (D411): whoosh, impact, riser, boom and a soft whoosh, made on this PC with
numpy (filtered-noise sweeps and pitched sine transients; no samples, no download, no licence limits). One WAV as long
as the reel. clip_montage.render_argv(music={"sfx": ...}) mixes it into audio track 1 without a duck.
2026-12-11 (user: the transition sound is far louder than the other audio and not synced): each join's effect is set
from the game sound around that join (transitions.json sfxLevel: underLocalDb under it, peak never above the set's
sfxDb), and every kind's hit lands on one moment: the join's centre, or with a music bed the beat inside the join (a
join with no beat in it gets no effect).

  hit_times(joins, beats, bed, beat_only)       -> [reel seconds or None] per join
  local_levels(game, pieces, xd, joins, sec)    -> [RMS dBFS or None] per join
  synth(joins, total, kinds, peak_db, seed, path, sr=48000, hits=None, targets=None)
  prepare(wd, tr, pieces, xd, seed, game=None, beats=None, bed=None, level=None, info=None) -> file name or None
  cleanup(wd)
"""

from __future__ import annotations

import os
import wave

WAV = "sfx.wav"
SR = 48000


def _np():
    import numpy as np  # noqa: PLC0415 - lazy: clipper imports this module and must load on a bare interpreter
    return np


def _noise(rng, n):
    return rng.uniform(-1.0, 1.0, n)


def _sweep_lowpass(x, f0, f1, sr):
    """One-pole low-pass whose cut-off glides from f0 to f1 (exponentially) over the signal."""
    np = _np()
    n = len(x)
    fc = f0 * (f1 / f0) ** (np.arange(n) / max(1, n - 1))
    a = 1.0 - np.exp(-2.0 * np.pi * fc / sr)
    y = np.empty(n)
    acc = 0.0
    for i in range(n):  # a few tenths of a second per effect: a plain loop is fast enough
        acc += a[i] * (x[i] - acc)
        y[i] = acc
    return y


def _env(n, peak_at):
    """Rise to 1 at peak_at (0..1 of the length), then fall, both sine-shaped."""
    np = _np()
    t = np.arange(n) / max(1, n - 1)
    up = np.sin(0.5 * np.pi * np.clip(t / max(peak_at, 1e-3), 0, 1)) ** 2
    down = np.cos(0.5 * np.pi * np.clip((t - peak_at) / max(1 - peak_at, 1e-3), 0, 1)) ** 2
    return np.where(t <= peak_at, up, down)


def whoosh(rng, sr=SR, sec=0.45, soft=False):
    n = int(sec * sr)
    x = _noise(rng, n)
    lo = _sweep_lowpass(x, 300.0, 4000.0 if not soft else 2000.0, sr)
    hp = lo - _sweep_lowpass(lo, 120.0, 600.0, sr)  # take the rumble out
    return hp * _env(n, 0.55) * (0.5 if soft else 1.0)


def impact(rng, sr=SR, sec=0.5):
    np = _np()
    n = int(sec * sr)
    t = np.arange(n) / sr
    f = 45.0 + 75.0 * np.exp(-t / 0.04)
    body = np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-t / 0.12)
    click = _noise(rng, n) * np.exp(-t / 0.008)
    return body + 0.4 * (click - _sweep_lowpass(click, 800.0, 800.0, sr))


def riser(rng, sr=SR, sec=0.9):
    np = _np()
    n = int(sec * sr)
    x = _sweep_lowpass(_noise(rng, n), 200.0, 6000.0, sr)
    return x * (np.arange(n) / max(1, n - 1)) ** 2


def boom(rng, sr=SR, sec=1.2):
    np = _np()
    n = int(sec * sr)
    t = np.arange(n) / sr
    return (np.sin(2 * np.pi * 50.0 * t) + 0.3 * np.sin(2 * np.pi * 100.0 * t)) * np.minimum(1.0, t / 0.01) * np.exp(-t / 0.45)


# seconds from an effect's start to its hit (the moment that must meet the picture change): the whoosh's loudest
# point, the impact and boom at once, the riser at its end
_HIT = {"whoosh": 0.45 * 0.55, "soft-whoosh": 0.3 * 0.55, "impact": 0.0, "riser": 0.9, "boom": 0.0}


def _placement(kind, hit):
    """Start time of an effect whose hit lands at `hit` (reel seconds). 2026-12-11 (user: 'not synced'): every kind
    hits at the same moment; the impact used to sit at the join's end and the boom mid-join."""
    return hit - _HIT[kind]


def _make(kind, rng, sr=SR):
    return {"whoosh": lambda: whoosh(rng, sr), "soft-whoosh": lambda: whoosh(rng, sr, 0.3, soft=True),
            "impact": lambda: impact(rng, sr), "riser": lambda: riser(rng, sr), "boom": lambda: boom(rng, sr)}[kind]()


def _db(v):
    np = _np()
    return float(20.0 * np.log10(max(float(v), 1e-9)))


def hit_times(joins, beats=None, bed=None, beat_only=True):
    """The hit of each join (reel seconds), or None for a join that gets no effect. Without music (beats None) the
    hit is the join's centre, where the picture changes. With a music bed: the beat inside the join nearest its
    centre; a join inside the bed with no beat in it gets no effect when beat_only (an off-beat hit is what the user
    heard as 'not synced'); a join outside the bed's windows (intro-outro beds) keeps its centre."""
    out = []
    for a, b in joins:
        c = (a + b) / 2.0
        in_bed = beats is not None and (bed is None or any(s <= c <= e for s, e in bed))
        if not in_bed:
            out.append(c)
            continue
        on = [t for t in beats or [] if a - 1e-6 <= t <= b + 1e-6]
        out.append(min(on, key=lambda t: abs(t - c)) if on else (None if beat_only else c))
    return out


def local_levels(game, pieces, xd, joins, sec, sr=SR):
    """RMS (dBFS) of the game sound around each join: the quieter of the `sec` before it (end of the piece going out)
    and the `sec` after it (start of the piece coming in), read from `game`: the pieces' own sound back to back (music_voice.game_audio).
    None for every join when a piece is sped up or ramped (its reel time no longer maps simply onto the source)."""
    np = _np()
    if game is None or any(p.get("speed") not in (None, 1, 1.0) or p.get("ramp") for p in pieces):
        return [None] * len(joins)
    mono = game.mean(axis=1) if getattr(game, "ndim", 1) == 2 else game
    lens = [float(p["end"]) - float(p["start"]) for p in pieces]
    starts = [sum(lens[:i]) for i in range(len(pieces))]  # concat (source) start of each piece
    out = []
    for i, (a, b) in enumerate(joins, start=1):
        # reel time t inside piece k sits at concat time t + k * xd
        w0 = (max(starts[i - 1], a - sec + (i - 1) * xd), a + (i - 1) * xd)
        w1 = (b + i * xd, min(starts[i] + lens[i], b + sec + i * xd))
        sides = [mono[int(s * sr):int(e * sr)] for s, e in (w0, w1) if e > s]
        rms = [_db(np.sqrt(np.mean(x * x))) for x in sides if len(x)]
        out.append(min(rms) if rms else None)  # the quieter side: the effect never stands out over either piece
    return out


def synth(joins, total, kinds, peak_db, seed, path, sr=SR, hits=None, targets=None):
    """Writes a 16-bit stereo WAV `total` seconds long with each kind of effect on every join that has a hit.
    targets None: the whole track's peak at peak_db dBFS (the rule before 2026-12-11). targets [dBFS per join]: each
    join's effects scaled so their RMS sits at its target, then lowered if their peak would pass peak_db."""
    np = _np()
    rng = np.random.default_rng(seed)
    n = int(round(total * sr))
    buf = np.zeros(n)
    hits = hits if hits is not None else [(a + b) / 2.0 for a, b in joins]
    cap = 10.0 ** (peak_db / 20.0)
    for j, h in enumerate(hits):
        if h is None:
            continue
        one = np.zeros(n)
        for k in kinds:
            s = _make(k, rng, sr)
            i0 = int(round(_placement(k, h) * sr))
            j0, j1 = max(0, i0), min(n, i0 + len(s))
            if j1 > j0:
                one[j0:j1] += s[j0 - i0:j1 - i0]
        if targets is not None and targets[j] is not None:
            act = one[np.abs(one) > 1e-6]
            if len(act):
                one *= (10.0 ** (targets[j] / 20.0)) / float(np.sqrt(np.mean(act * act)))
                pk = float(np.max(np.abs(one)))
                if pk > cap:
                    one *= cap / pk
        buf += one
    if targets is None:
        peak = float(np.max(np.abs(buf))) if n else 0.0
        if peak > 0:
            buf *= cap / peak
    pcm = np.repeat((np.clip(buf, -1, 1) * 32767).astype("<i2")[:, None], 2, axis=1)
    tmp = path + ".part"
    with wave.open(tmp, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())
    os.replace(tmp, path)


def prepare(wd, tr, pieces, xd, seed, game=None, beats=None, bed=None, level=None, info=None, keep=None):
    """The sound effects of a reel's joins (tr: reel_transition.plan_set) -> the bare WAV name, or None.
    game: the pieces' own sound back to back (music_voice.game_audio) for the per-join level; beats/bed: the music
    bed's beat times and windows (reel seconds) for the hits; level: transitions.json sfxLevel. info (dict, optional)
    gets the record: hits, levels and targets per join. keep: a stored record (same timeline, a recaption): its hits
    and targets are used as they are."""
    from reel_transition import join_times  # noqa: PLC0415
    if not tr or not tr.get("sfx") or len(pieces) < 2:
        return None
    joins = join_times(pieces, xd)
    total = sum(float(p["end"]) - float(p["start"]) for p in pieces) - (len(pieces) - 1) * xd
    if keep and isinstance(keep.get("hits"), list) and len(keep["hits"]) == len(joins):
        tg = keep.get("targetDb")
        tg = tg if isinstance(tg, list) and len(tg) == len(joins) else None
        if not any(h is not None for h in keep["hits"]):
            return None
        synth(joins, total, tr["sfx"], float(tr["sfxDb"]), seed, os.path.join(wd, WAV), hits=keep["hits"], targets=tg)
        return WAV
    lv = level or {}
    hits = hit_times(joins, beats, bed, bool(lv.get("beatOnly", True)))
    if not any(h is not None for h in hits):
        if info is not None:
            info.update(hits=hits, why="no join has a beat inside it")
        return None
    targets = None
    levels = local_levels(game, pieces, xd, joins, float(lv.get("localSec", 1.0))) if lv else [None] * len(joins)
    if lv and any(v is not None for v in levels):
        floor, under = float(lv["floorDb"]), float(lv["underLocalDb"])
        targets = [None if v is None else round(max(floor, v - under), 2) for v in levels]
        if any(t is None for t in targets):  # a join without a reading: the quietest target of the others
            q = min(t for t in targets if t is not None)
            targets = [q if t is None else t for t in targets]
    synth(joins, total, tr["sfx"], float(tr["sfxDb"]), seed, os.path.join(wd, WAV), hits=hits, targets=targets)
    if info is not None:
        info.update(hits=[None if h is None else round(h, 3) for h in hits],
                    localDb=[None if v is None else round(v, 2) for v in levels], targetDb=targets)
    return WAV


def cleanup(wd):
    for n in (WAV, WAV + ".part"):
        try:
            os.remove(os.path.join(wd, n))
        except OSError:
            pass
