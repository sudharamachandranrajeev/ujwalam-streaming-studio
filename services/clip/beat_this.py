# SPDX-License-Identifier: GPL-3.0-or-later
"""D534 beat finder model for BeatDrop songs: Beat This! (CPJKU, ISMIR 2024, MIT) as the community ONNX export
(data/downloads/beat-this.json: Hugging Face musetric/beat-this-onnx, pinned revision, sizes and SHA-256), run by
onnxruntime (DirectML on the graphics card, else the CPU). No PyTorch.

Used by song_map.song_map(beats_from=...) only when Settings > Clips 'Beats from the beat model'
(flag beatdrop-beat-this, off by default) is on and the model is downloaded; song_map keeps today's beat grid when the
model's beats fail its tempo checks (song_map.model_beats_problem) or the model fails. Off air only (song_map checks,
and the guard ticks between the steps here).

The model's contract (the export's config.json, read at run time; the reference: beat_this.preprocessing.LogMelSpect,
beat_this.inference.split_predict_aggregate, beat_this.model.postprocessor.Postprocessor "minimal"):
  sound: 22050 Hz, mono as the mean of the channels;
  spectrogram: STFT n_fft 1024, hop 441 (50 frames a second), periodic Hann window, centred (reflect padding), magnitude
    divided by sqrt(n_fft), times the mel filter bank (mel-filterbank.bin, 513 x 128 float32), log1p(1000 x);
  windows: 1500 frames, 6 frames at each edge thrown away, overlapping windows keep the earlier window's frames, the
    last window moved back to end at the song's end;
  peaks: logits that are the largest within +-3 frames and above 0, neighbouring frames merged (their mean), frames / 50
    = seconds, each downbeat moved to the nearest beat.

  model_dir(models_dir=None, repo=None) -> folder or None
  backend(data_dir) -> (callable(path, guard, max_sec, open_kw) -> {"beats", "downbeats", "provider"}, note) or (None, note)
  spectrogram(mono, cfg, fb) / windows(n, chunk, border) / peaks(logits, kernel, threshold, width) / snap(downs, beats)
"""

from __future__ import annotations

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from clip_common import REPO_ROOT, ClipError, flag_on  # noqa: E402

FLAG = "beatdrop-beat-this"  # data/flags.json: a Settings > Clips switch, off by default
ITEM = "beat-this-model"  # data/downloads/beat-this.json
FOLDER = "beat-this"  # dest models/beat-this
FILES = ("beat_this.onnx", "mel-filterbank.bin", "config.json")
PROVIDERS = ("DmlExecutionProvider", "CPUExecutionProvider")


def _np():
    import numpy as np  # noqa: PLC0415
    return np


def model_dir(models_dir=None, repo=None):
    """The model folder Settings > Downloads filled (<UJWALAM_MODELS_DIR>/beat-this), else the checkout's
    data/models/beat-this (gitignored) -> path when all three files are there, else None."""
    models_dir = models_dir if models_dir is not None else os.environ.get("UJWALAM_MODELS_DIR")
    for d in ([os.path.join(models_dir, FOLDER)] if models_dir else []) + [
            os.path.join(repo or REPO_ROOT, "data", "models", FOLDER)]:
        if all(os.path.isfile(os.path.join(d, f)) for f in FILES):
            return os.path.abspath(d)
    return None


def load(d):
    """-> (config, mel filter bank [513, 128] float32), checked against the shape the config names."""
    np = _np()
    with open(os.path.join(d, "config.json"), encoding="utf-8") as f:
        cfg = json.load(f)
    fbc = cfg["melFilterbank"]
    if fbc.get("dtype") != "float32" or fbc.get("layout") != "row-major":
        raise ClipError("beat model: unknown mel filter bank format")
    rows, cols = (int(x) for x in fbc["shape"])
    fb = np.fromfile(os.path.join(d, fbc["file"]), dtype="<f4")
    if fb.size != rows * cols or rows != int(cfg["nFft"]) // 2 + 1 or cols != int(cfg["melBins"]):
        raise ClipError("beat model: the mel filter bank does not match its config")
    return cfg, fb.reshape(rows, cols)


def spectrogram(mono, cfg, fb):
    """mono float32 at cfg sampleRate -> log mel spectrogram [frames, melBins] float32 (frames = 1 + len // hop)."""
    np = _np()
    n_fft, hop = int(cfg["nFft"]), int(cfg["hopLength"])
    x = np.asarray(mono, dtype=np.float32)
    if len(x) <= n_fft // 2:
        raise ClipError("beat model: the song is too short")
    x = np.pad(x, (n_fft // 2, n_fft // 2), mode="reflect")
    n = 1 + (len(x) - n_fft) // hop
    win = (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n_fft) / n_fft)).astype(np.float32)  # periodic Hann
    out = np.empty((n, fb.shape[1]), dtype=np.float32)
    scale = 1.0 / np.sqrt(n_fft)
    for f0 in range(0, n, 512):  # bounded memory: 512 frames at a time
        f1 = min(n, f0 + 512)
        idx = np.arange(n_fft)[None, :] + hop * np.arange(f0, f1)[:, None]
        mag = np.abs(np.fft.rfft(x[idx] * win[None, :], axis=1)).astype(np.float32) * scale
        out[f0:f1] = np.log1p(float(cfg["logMultiplier"]) * (mag @ fb))
    return out


def windows(n, chunk, border):
    """The window starts (frame numbers, the first one -border) over n frames, the last moved back to end at the
    song's end (beat_this split_piece with avoid_short_end)."""
    np = _np()
    starts = np.arange(-border, n - border, chunk - 2 * border)
    if n > chunk - 2 * border:
        starts[-1] = n - (chunk - border)
    return [int(s) for s in starts]


def predict(sess, spect, cfg, tick=None):
    """-> (beat logits [n], downbeat logits [n]) over the whole song, window by window."""
    np = _np()
    n, chunk, border = len(spect), int(cfg["chunkSize"]), int(cfg["borderSize"])
    name = cfg["model"]["input"]["name"]
    beat, down = np.full(n, -1000.0, np.float32), np.full(n, -1000.0, np.float32)
    starts = windows(n, chunk, border)
    for s in reversed(starts):  # keep_first: the earlier window written last wins the overlap
        a, b = max(s, 0), min(s + chunk, n)
        w = np.zeros((1, chunk, spect.shape[1]), np.float32)  # zero padding at the edges and after a short song
        w[0, a - s:a - s + (b - a)] = spect[a:b]
        lb, ld = sess.run(None, {name: w})
        lo, hi = s + border, min(s + chunk - border, n)
        if hi > lo:
            beat[lo:hi] = lb[0, border:border + hi - lo]
            down[lo:hi] = ld[0, border:border + hi - lo]
        if tick:
            tick()
    return beat, down


def peaks(logits, kernel=7, threshold=0.0, width=1):
    """Frames where the logit is the largest within the kernel and above the threshold, neighbouring frames (not more
    than width apart) merged into their mean -> [frame (float)]."""
    np = _np()
    h = int(kernel) // 2
    pad = np.pad(np.asarray(logits, np.float32), h, constant_values=-np.inf)
    mx = np.max(np.lib.stride_tricks.sliding_window_view(pad, int(kernel)), axis=1)
    hit = np.nonzero((logits == mx) & (logits > float(threshold)))[0]
    out = []
    p, c = None, 0
    for q in hit:
        if p is not None and q - p <= width:
            c += 1
            p += (q - p) / c
        else:
            if p is not None:
                out.append(float(p))
            p, c = float(q), 1
    if p is not None:
        out.append(float(p))
    return out


def snap(downs, beats):
    """Each downbeat moved to the nearest beat, duplicates dropped."""
    if not beats:
        return sorted(set(downs))
    return sorted({min(beats, key=lambda b: abs(b - d)) for d in downs})


def find_beats(path, d, guard=None, max_sec=None, open_kw=None):
    """One song -> {"beats", "downbeats" (seconds), "provider"}. The ONNX session lives only for this call."""
    import music_library as ml  # noqa: PLC0415
    import onnxruntime as ort  # noqa: PLC0415
    tick = (lambda: guard.tick(force=True)) if guard else None  # noqa: E731
    cfg, fb = load(d)
    st = ml.decode(path, int(cfg["sampleRate"]), 2, max_sec=max_sec, open_kw=open_kw, guard=guard)
    mono = st.mean(axis=1)  # the mean of the channels, as the model was trained (not the mixer's -3 dB downmix)
    del st
    spect = spectrogram(mono, cfg, fb)
    del mono
    if tick:
        tick()
    have = set(ort.get_available_providers())
    so = ort.SessionOptions()
    so.log_severity_level = 3
    sess = ort.InferenceSession(os.path.join(d, cfg["model"]["file"]), sess_options=so,
                                providers=[p for p in PROVIDERS if p in have])
    try:
        beat, down = predict(sess, spect, cfg, tick)
        provider = sess.get_providers()[0]
    finally:
        del sess
    fps, k, thr, w = float(cfg["fps"]), int(cfg["peakKernel"]), float(cfg["peakThreshold"]), int(cfg["deduplicateWidth"])
    beats = [round(f / fps, 4) for f in peaks(beat, k, thr, w)]
    downs = [round(f / fps, 4) for f in peaks(down, k, thr, w)]
    return {"beats": beats, "downbeats": snap(downs, beats), "provider": provider}


def backend(data_dir, models_dir=None):
    """-> (callable for song_map's beats_from, None) when the switch is on and the model is there; (None, note) with
    the reason when the switch is on but it cannot run; (None, None) when the switch is off."""
    try:
        on = bool(flag_on(data_dir, FLAG)) if data_dir else False
    except (OSError, ValueError, KeyError, TypeError, ClipError):
        on = False
    if not on:
        return None, None
    d = model_dir(models_dir)
    if not d:
        return None, "the beat model is on but not downloaded (Settings > Downloads): today's beats"
    try:
        import onnxruntime  # noqa: F401, PLC0415
    except ImportError:
        return None, "the beat model is on but onnxruntime is missing: today's beats"
    return (lambda path, guard=None, max_sec=None, open_kw=None: find_beats(path, d, guard, max_sec, open_kw)), None
