# SPDX-License-Identifier: GPL-3.0-or-later
"""D534 beat finder model (services/clip/beat_this.py): the pieces that follow the reference code (windows, peaks,
downbeat snap, spectrogram shape), where the model is looked for, the Settings switch, and, when the model is
downloaded (data/models/beat-this, gitignored, or UJWALAM_MODELS_DIR), a real run on a synthetic track made here
(test_song_map.make_track: no real music) with its beats checked against the truth. Needs numpy (+ PyAV, onnxruntime
for the real run)."""

import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

try:
    import numpy as np
except ImportError:
    np = None


@unittest.skipUnless(np is not None, "numpy missing (use the project venv)")
class BeatThisPartsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import beat_this  # noqa: PLC0415
        cls.bt = beat_this

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-beatthis-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_windows_follow_the_reference_split(self):
        # beat_this split_piece: starts every chunk - 2 x border from -border, the last moved to end at the song's end
        self.assertEqual(self.bt.windows(4000, 1500, 6), [-6, 1482, 2506])
        self.assertEqual(self.bt.windows(1000, 1500, 6), [-6])
        starts = self.bt.windows(10000, 1500, 6)
        covered = set()
        for s in starts:
            covered.update(range(s + 6, min(s + 1494, 10000)))
        self.assertEqual(covered, set(range(10000)))

    def test_predict_keeps_the_earlier_window_on_overlaps(self):
        class Fake:
            def __init__(self):
                self.calls = 0

            def run(self, _out, feed):
                self.calls += 1
                w = feed["spect"]
                v = np.full((1, w.shape[1]), float(self.calls), np.float32)
                return v, -v

        cfg = {"chunkSize": 1500, "borderSize": 6, "model": {"input": {"name": "spect"}}}
        sess = Fake()
        beat, down = self.bt.predict(sess, np.zeros((4000, 128), np.float32), cfg)
        self.assertEqual(sess.calls, 3)
        # run in reverse order (calls 1, 2, 3 = windows 3, 2, 1): window 1 (call 3) owns its frames, window 2 the rest
        self.assertTrue(np.all(beat[:1488] == 3.0))
        self.assertTrue(np.all(beat[1488:2976] == 2.0))
        self.assertTrue(np.all(beat[2976:] == 1.0))
        self.assertTrue(np.all(down == -beat))

    def test_peaks_merge_neighbours_and_need_a_positive_logit(self):
        x = np.full(40, -5.0, np.float32)
        x[5] = 2.0               # a clear peak
        x[12] = x[13] = 1.0      # a flat top: two frames, merged to 12.5
        x[20], x[22] = 1.0, 0.5  # 22 is not the largest within +-3 frames
        x[30] = -0.5             # a maximum, but below 0
        self.assertEqual(self.bt.peaks(x, 7, 0.0, 1), [5.0, 12.5, 20.0])

    def test_downbeats_snap_to_the_nearest_beat(self):
        self.assertEqual(self.bt.snap([0.98, 3.03, 3.04], [1.0, 2.0, 3.0, 4.0]), [1.0, 3.0])
        self.assertEqual(self.bt.snap([0.5, 0.5], []), [0.5])

    def test_spectrogram_shape_and_values(self):
        cfg = {"nFft": 1024, "hopLength": 441, "logMultiplier": 1000}
        fb = np.zeros((513, 128), np.float32)
        fb[np.arange(128) * 4, np.arange(128)] = 1.0
        sr = 22050
        t = np.arange(sr * 2) / sr
        tone = (0.5 * np.sin(2 * np.pi * 21.533203125 * 40 * t)).astype(np.float32)  # bin 40 exactly
        s = self.bt.spectrogram(tone, cfg, fb)
        self.assertEqual(s.shape, (1 + len(tone) // 441, 128))
        mid = s[len(s) // 2]
        self.assertEqual(int(np.argmax(mid)), 10)  # bin 40 = mel band 10 of this test bank
        # periodic Hann: a 0.5 sine at an exact bin -> |X| = 0.5 x 1024 / 4 = 128, / sqrt(1024) = 4
        self.assertAlmostEqual(float(mid[10]), float(np.log1p(1000 * 4.0)), places=3)

    def test_model_is_looked_for_in_the_models_folder_then_the_checkout(self):
        models = os.path.join(self.tmp, "models")
        repo = os.path.join(self.tmp, "repo")
        self.assertIsNone(self.bt.model_dir(models, repo))
        d = os.path.join(repo, "data", "models", "beat-this")
        os.makedirs(d)
        for f in self.bt.FILES:
            open(os.path.join(d, f), "wb").close()
        self.assertEqual(self.bt.model_dir(models, repo), os.path.abspath(d))
        m = os.path.join(models, "beat-this")
        os.makedirs(m)
        for f in self.bt.FILES[:2]:
            open(os.path.join(m, f), "wb").close()
        self.assertEqual(self.bt.model_dir(models, repo), os.path.abspath(d), "a half-filled folder is not used")
        open(os.path.join(m, self.bt.FILES[2]), "wb").close()
        self.assertEqual(self.bt.model_dir(models, repo), os.path.abspath(m))

    def test_switch_off_by_default_and_note_when_missing(self):
        data = os.path.join(self.tmp, "data")
        os.makedirs(data)
        self.assertEqual(self.bt.backend(data), (None, None))
        self.assertEqual(self.bt.backend(None), (None, None))
        with open(os.path.join(data, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"features": {self.bt.FLAG: True}}, f)
        old = os.environ.get("UJWALAM_MODELS_DIR")
        os.environ["UJWALAM_MODELS_DIR"] = os.path.join(self.tmp, "none")
        try:
            fn, note = self.bt.backend(data, models_dir=os.path.join(self.tmp, "none"))
            if self.bt.model_dir(os.path.join(self.tmp, "none")) is None:
                self.assertIsNone(fn)
                self.assertIn("not downloaded", note)
            else:  # the checkout has the model (data/models/beat-this): on
                self.assertTrue(callable(fn))
                self.assertIsNone(note)
        finally:
            if old is None:
                os.environ.pop("UJWALAM_MODELS_DIR", None)
            else:
                os.environ["UJWALAM_MODELS_DIR"] = old

    def test_bad_filter_bank_is_refused(self):
        with open(os.path.join(self.tmp, "config.json"), "w", encoding="utf-8") as f:
            json.dump({"nFft": 1024, "melBins": 128, "melFilterbank": {"file": "fb.bin", "shape": [513, 128],
                                                                      "dtype": "float32", "layout": "row-major"}}, f)
        np.zeros(100, np.float32).tofile(os.path.join(self.tmp, "fb.bin"))
        with self.assertRaises(self.bt.ClipError):
            self.bt.load(self.tmp)


@unittest.skipUnless(np is not None, "numpy missing (use the project venv)")
class RealModelTests(unittest.TestCase):
    """Runs only when the model is downloaded (gitignored) and onnxruntime + PyAV are there."""

    def setUp(self):
        import beat_this  # noqa: PLC0415
        self.bt = beat_this
        self.d = beat_this.model_dir()
        if not self.d:
            self.skipTest("the beat model is not downloaded (data/models/beat-this)")
        try:
            import av  # noqa: F401, PLC0415
            import onnxruntime  # noqa: F401, PLC0415
        except ImportError:
            self.skipTest("onnxruntime or PyAV missing")
        self.tmp = tempfile.mkdtemp(prefix="ujw-beatthis-real-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _score(got, truth, tol=0.07):
        b, t = np.asarray(got), np.asarray(truth)
        hit = sum(1 for x in t if b.size and float(np.min(np.abs(b - x))) <= tol)
        extra = sum(1 for x in b if float(np.min(np.abs(t - x))) > tol)
        return hit, extra

    def test_beats_of_a_kick_and_snare_track(self):
        import wave  # noqa: PLC0415
        sr, bpm, phase, sec = 44100, 120.0, 0.31, 40.0
        x = np.zeros(int(sr * sec))
        truth = [phase + k * 60.0 / bpm for k in range(int((sec - 1.0 - phase) * bpm / 60.0))]
        rng = np.random.default_rng(5)
        for k, t in enumerate(truth):
            i = int(round(t * sr))
            tt = np.arange(int(0.2 * sr)) / sr
            x[i:i + len(tt)] += np.sin(2 * np.pi * (50 + 90 * np.exp(-tt / 0.03)) * tt) * np.exp(-tt / 0.08)
            if k % 2:  # a snare on beats 2 and 4
                h = int(0.1 * sr)
                x[i:i + h] += 0.4 * rng.uniform(-1, 1, h) * np.exp(-np.arange(h) / (0.03 * sr))
        x = x / np.abs(x).max() * 0.9
        p = os.path.join(self.tmp, "k.wav")
        with wave.open(p, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(np.clip(np.rint(np.repeat(x[:, None], 2, axis=1) * 32767), -32768, 32767)
                          .astype("<i2").tobytes())
        got = self.bt.find_beats(p, self.d)
        hit, extra = self._score(got["beats"], truth)
        print(f"beat model on a kick and snare track ({got['provider']}): {hit}/{len(truth)} beats within 70 ms, "
              f"{extra} extra")
        self.assertGreaterEqual(hit, 0.95 * len(truth))
        self.assertLessEqual(extra, 0.05 * len(truth))

    def test_song_map_with_the_model_stays_on_the_kicks(self):
        """The song map fixture with off-beat hats: whichever beats the model picks, the song map's beats stay on the
        kicks (the off-beat check sends half-beat answers back to the grid)."""
        import song_map  # noqa: PLC0415
        from test_song_map import TRACKS, make_track  # noqa: PLC0415
        spec = TRACKS["a"]
        p = os.path.join(self.tmp, "a.wav")
        beats, _bars = make_track(p, spec["bpm"], spec["phase"], spec["gains"], spec["bass"])
        fn = lambda path, guard=None, max_sec=None, open_kw=None: self.bt.find_beats(path, self.d, guard, max_sec, open_kw)  # noqa: E731
        r = song_map.song_map(p, self.tmp, live=lambda: False, beats_from=fn)
        print(f"song map with the beat model on track a: {r['beatSource']}")
        got = np.asarray(r["beats"])
        err = [float(np.min(np.abs(got - b))) for b in beats]
        self.assertLessEqual(max(err), 0.02)


if __name__ == "__main__":
    unittest.main()
