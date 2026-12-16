# SPDX-License-Identifier: GPL-3.0-or-later
"""BD2 song map (services/clip/song_map.py, D414). Synthetic tracks made here (no real music): kicks on a known beat
grid (louder on the downbeat), off-beat hats, and sections of known loudness (intro, build, drop, breakdown, drop,
outro). Done when (plan section 7, synthetic part): beat grid within 20 ms of the truth and the drops found. Also: the
output follows data/schemas/song-map.schema.json's rules (numbers and section names only), and nothing runs on air.
Real tracks UNVERIFIED. Needs numpy + PyAV (the project venv)."""

import json
import os
import shutil
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

try:
    import av  # noqa: F401
    import numpy as np
except ImportError:
    np = None

SR = 48000


def make_track(path, bpm, phase, gains, bass_bars):
    """gains: one level per bar (4 beats); bass_bars: bars with a sub bass line. -> (beat times, bar start times)."""
    period = 60.0 / bpm
    bars = len(gains)
    n = int((phase + bars * 4 * period + 1.0) * SR)
    x = np.zeros(n)
    rng = np.random.default_rng(7)
    beats = []
    for b in range(bars):
        for q in range(4):
            t = phase + (4 * b + q) * period
            beats.append(t)
            i = int(round(t * SR))
            ln = min(n - i, int(0.2 * SR))
            tt = np.arange(ln) / SR
            amp = (1.0 if q == 0 else 0.6) * gains[b]
            x[i:i + ln] += amp * np.sin(2 * np.pi * (50 + 90 * np.exp(-tt / 0.03)) * tt) * np.exp(-tt / 0.08)
            j = int(round((t + period / 2) * SR))
            h = min(n - j, int(0.02 * SR))
            x[j:j + h] += 0.25 * gains[b] * rng.uniform(-1, 1, h) * np.exp(-np.arange(h) / (0.004 * SR))
            if b in bass_bars:
                ln2 = min(n - i, int(period * SR))
                x[i:i + ln2] += 0.25 * np.sin(2 * np.pi * 55 * np.arange(ln2) / SR)
    x = x / np.max(np.abs(x)) * 0.9
    pcm = np.clip(np.rint(np.repeat(x[:, None], 2, axis=1) * 32767), -32768, 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    return beats, [phase + 4 * b * period for b in range(bars)]


TRACKS = {
    "a": {"bpm": 120.0, "phase": 0.31,
          "gains": [0.15] * 4 + [0.17, 0.22, 0.28, 0.35] + [1.0] * 8 + [0.15] * 4 + [1.0] * 8 + [0.12] * 4,
          "bass": set(range(8, 16)) | set(range(20, 28)), "drops": [8, 20],
          "kinds": ["intro", "build", "drop", "breakdown", "drop", "outro"]},
    "b": {"bpm": 140.0, "phase": 0.12, "gains": [0.15] * 4 + [1.0] * 8 + [0.15] * 4,
          "bass": set(range(4, 12)), "drops": [4], "kinds": ["intro", "drop", "outro"]},
}


@unittest.skipUnless(np is not None, "numpy/PyAV missing (use the project venv)")
class SongMapTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import song_map  # noqa: PLC0415
        cls.sm = song_map
        cls.tmp = tempfile.mkdtemp(prefix="ujw-songmap-")
        cls.res, cls.truth = {}, {}
        for k, spec in TRACKS.items():
            p = os.path.join(cls.tmp, f"{k}.wav")
            cls.truth[k] = make_track(p, spec["bpm"], spec["phase"], spec["gains"], spec["bass"])
            cls.res[k] = song_map.song_map(p, cls.tmp, live=lambda: False)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_beat_grid_within_20_ms(self):
        for k, r in self.res.items():
            beats, _bars = self.truth[k]
            got = np.asarray(r["beats"])
            p = 60.0 / TRACKS[k]["bpm"]
            got = got[(got >= beats[0] - p / 2) & (got <= beats[-1] + p / 2)]  # the grid runs on over the silent tail
            err = [float(np.min(np.abs(got - b))) * 1000 for b in beats]
            print(f"track {k}: bpm {r['bpm']} (truth {TRACKS[k]['bpm']}), max beat error {max(err):.2f} ms, "
                  f"mean {np.mean(err):.2f} ms, fit rms {r['fit']['rmsMs']} ms")
            self.assertLessEqual(max(err), 20.0, k)
            self.assertLessEqual(abs(len(got) - len(beats)), 1, k)

    def test_downbeats_and_drops(self):
        for k, r in self.res.items():
            _beats, bars = self.truth[k]
            db = np.asarray(r["downbeats"])
            for b in bars:
                self.assertLessEqual(float(np.min(np.abs(db - b))), 0.02, f"{k}: downbeat at {b}")
            want = [bars[i] for i in TRACKS[k]["drops"]]
            self.assertEqual(len(r["drops"]), len(want), f"{k}: {r['drops']} vs {want}")
            for d, w in zip(r["drops"], want):
                self.assertLessEqual(abs(d - w), 0.05, f"{k}: drop {d} vs {w}")
            print(f"track {k}: drops {r['drops']} (truth {[round(w, 3) for w in want]})")

    def test_sections(self):
        for k, r in self.res.items():
            self.assertEqual([s["kind"] for s in r["sections"]], TRACKS[k]["kinds"], json.dumps(r["sections"]))
            self.assertEqual(r["sections"][0]["start"], 0.0)
            self.assertEqual(r["sections"][-1]["end"], r["duration"])

    def test_transients_are_real_hits(self):
        """Every strong transient is a kick or a hat of the fixture, timed within 20 ms; kicks are marked on a beat."""
        for k, r in self.res.items():
            beats, _bars = self.truth[k]
            p = 60.0 / TRACKS[k]["bpm"]
            hits = np.asarray(beats + [b + p / 2 for b in beats])
            self.assertTrue(r["transients"], k)
            for t in r["transients"]:
                self.assertLessEqual(float(np.min(np.abs(hits - t["t"]))), 0.02, f"{k}: {t}")
                self.assertEqual(t["onBeat"], float(np.min(np.abs(np.asarray(beats) - t["t"]))) <= 0.05, f"{k}: {t}")

    def test_output_shape(self):
        allowed = {"version", "duration", "bpm", "period", "phase", "beatsPerBar", "fit", "beats", "downbeats", "sections", "drops", "transients",
                   "beatSource"}
        for r in self.res.values():
            self.assertEqual(set(r), allowed)
            self.assertEqual(r["beatSource"], {"used": "grid"})
            for s in r["sections"]:
                self.assertIn(s["kind"], self.sm.SECTION_KINDS)
            json.dumps(r, allow_nan=False)

    def test_refused_on_air(self):
        p = os.path.join(self.tmp, "a.wav")
        with self.assertRaises(self.sm.ClipError):
            self.sm.song_map(p, self.tmp, live=lambda: True)
        with self.assertRaises(self.sm.ClipError):
            self.sm.song_map(p, self.tmp, live=lambda: None)

    def test_root_rule(self):
        other = tempfile.mkdtemp(prefix="ujw-songmap-root-")
        try:
            with self.assertRaises(self.sm.ClipError):
                self.sm.song_map(os.path.join(self.tmp, "a.wav"), other, live=lambda: False)
        finally:
            shutil.rmtree(other, ignore_errors=True)

    def test_track_rules(self):
        """Codex BD review: the folder is required; network paths, other drives, links and unknown extensions are refused."""
        p = os.path.join(self.tmp, "a.wav")
        self.assertIsNone(self.sm.track_problem(p, self.tmp))
        self.assertIn("required", self.sm.track_problem(p, None))
        self.assertIn("required", self.sm.track_problem(p, ""))
        self.assertIn("network", self.sm.track_problem("\\\\server\\share\\a.wav", "\\\\server\\share"))
        self.assertIn("fixed drive", self.sm.track_problem(p, self.tmp, drive_type=lambda r: 2))
        txt = os.path.join(self.tmp, "list.m3u")
        with open(txt, "w", encoding="utf-8") as fh:
            fh.write("a.wav\n")
        self.assertIn("only mp3", self.sm.track_problem(txt, self.tmp))
        with self.assertRaises(self.sm.ClipError):
            self.sm.song_map(txt, self.tmp, live=lambda: False)

    def test_guard_runs_through_the_job_and_is_not_caught(self):
        """The guard stops the decode (frame cap) and the analysis steps (on air after the decode); GuardStop comes out."""
        import style_analyse as sa  # noqa: PLC0415
        p = os.path.join(self.tmp, "b.wav")
        cfg = self.sm.load_config()
        small = dict(cfg, guard=dict(cfg["guard"], maxFrames=3))
        with self.assertRaises(sa.GuardStop):
            self.sm.song_map(p, self.tmp, cfg=small, live=lambda: False)
        state = {"n": 0}

        def live():  # off air for the start check, then on air: the first step after the decode stops it
            state["n"] += 1
            return state["n"] > 1
        big = dict(cfg, guard=dict(cfg["guard"], checkEveryFrames=10 ** 9))
        with self.assertRaises(sa.GuardStop):
            self.sm.song_map(p, self.tmp, cfg=big, live=live)
        slow = dict(cfg, guard=dict(cfg["guard"], maxWallSec=-1))
        with self.assertRaises(sa.GuardStop):
            self.sm.song_map(p, self.tmp, cfg=slow, live=lambda: False)

    # ---------------------------------------------------------------- D534 the beat model's beats
    def test_model_beats_replace_the_grid_and_drive_the_sections(self):
        """Beats that pass the tempo checks replace the grid; the downbeats, bars, sections and drops follow them."""
        p = os.path.join(self.tmp, "a.wav")
        beats, bars = self.truth["a"]
        seen = {}

        def model(path, guard=None, max_sec=None, open_kw=None):
            seen.update(path=path, guard=guard is not None, open_kw=open_kw)
            return {"beats": [round(b + 0.004, 4) for b in beats], "downbeats": [round(b + 0.004, 4) for b in bars],
                    "provider": "TestProvider"}
        r = self.sm.song_map(p, self.tmp, live=lambda: False, beats_from=model)
        self.assertEqual(seen["path"], p)
        self.assertTrue(seen["guard"])
        self.assertEqual(seen["open_kw"]["format"], "wav")
        self.assertEqual(r["beatSource"]["used"], "beat-model")
        self.assertEqual(r["beatSource"]["provider"], "TestProvider")
        self.assertAlmostEqual(r["beatSource"]["gridBpm"], 120.0, delta=0.5)
        self.assertEqual(r["beats"], [round(b + 0.004, 4) for b in beats])
        self.assertAlmostEqual(r["bpm"], 120.0, delta=0.05)
        self.assertEqual([s["kind"] for s in r["sections"]], TRACKS["a"]["kinds"])
        for d, w in zip(r["drops"], [bars[i] for i in TRACKS["a"]["drops"]]):
            self.assertLessEqual(abs(d - w), 0.01)

    def test_model_beats_that_fail_the_checks_keep_the_grid(self):
        p = os.path.join(self.tmp, "b.wav")
        base = self.sm.song_map(p, self.tmp, live=lambda: False)
        beats, bars = self.truth["b"]
        rng = np.random.default_rng(3)
        bad = {
            "few": {"beats": beats[:5], "downbeats": bars[:2]},
            "tempo": {"beats": [i * 0.2 for i in range(200)], "downbeats": [i * 0.8 for i in range(50)]},  # 300 BPM
            "unsteady": {"beats": sorted(float(x) for x in rng.uniform(0, 25, 60)), "downbeats": bars},
            "bars": {"beats": beats, "downbeats": bars[::2]},  # 8 beats a bar
            "no downbeats": {"beats": beats, "downbeats": []},
        }
        for name, got in bad.items():
            r = self.sm.song_map(p, self.tmp, live=lambda: False, beats_from=lambda *a, g=got, **k: g)
            self.assertEqual(r["beatSource"]["used"], "grid", name)
            self.assertIn("today's beats", r["beatSource"]["note"], name)
            self.assertEqual(r["beats"], base["beats"], name)

        def broken(*_a, **_k):
            raise RuntimeError("no graphics card")
        r = self.sm.song_map(p, self.tmp, live=lambda: False, beats_from=broken, beat_note=None)
        self.assertIn("the beat model failed (RuntimeError: no graphics card)", r["beatSource"]["note"])
        self.assertEqual(r["beats"], base["beats"])
        r = self.sm.song_map(p, self.tmp, live=lambda: False, beat_note="not downloaded")
        self.assertEqual(r["beatSource"], {"used": "grid", "note": "not downloaded"})

    def test_the_guard_stop_from_the_model_is_not_caught(self):
        import style_analyse as sa  # noqa: PLC0415

        def on_air(*_a, **_k):
            raise sa.GuardStop("stopped: a stream or recording started")
        with self.assertRaises(sa.GuardStop):
            self.sm.song_map(os.path.join(self.tmp, "b.wav"), self.tmp, live=lambda: False, beats_from=on_air)


if __name__ == "__main__":
    unittest.main()
