# SPDX-License-Identifier: GPL-3.0-or-later
"""D476 smooth slow motion (user 2026-12-03: "the slow motion right now looks like stuttering"): the slowed span of a
piece is made by motion interpolation with a shutter blur in a pre-pass (clip_slowmo.smooth_*) and spliced into the
render (clip_montage.render_argv(smooth=)); every other frame stays today's.

Unit: settings, span planning (key moments first, budget), the backend filters, the pre-pass argv, the splice graph,
the fallback record. Synthetic render (ffmpeg on PATH): a scrolling test pattern with a speed-ramp; the old path
repeats about half the slowed span's frames, the smooth one almost none, and the frames before and after the span are
identical to the old render's."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_loudness as cl  # noqa: E402
from clip_common import NO_WINDOW  # noqa: E402
import clip_montage as mont  # noqa: E402
import clip_slowmo as sm  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg"))

S = {"on": True, "backend": "minterpolate", "minterpolate": "mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1",
     "oversample": 4, "blur": 0.75, "maxSourceSecPerClip": 1.5, "timeoutSec": 600.0}
RAMP = {"at": 1.0, "sec": 0.5, "factor": 0.5, "catchUp": 2.0, "catchUpEnd": 2.5, "audio": "sync"}
FRAME = {"width": 320, "height": 180}


def _graph(argv):
    return argv[argv.index("-filter_complex") + 1]


class Settings(unittest.TestCase):
    def test_defaults_file_has_smooth_on(self):
        s = sm.smooth_settings()
        self.assertTrue(s["on"], "requested features ship ON")
        self.assertEqual(s["backend"], "minterpolate")
        self.assertTrue(1 <= s["oversample"] <= 4 and 0 <= s["blur"] <= 1 and s["maxSourceSecPerClip"] > 0)

    def test_broken_settings_turn_it_off_with_a_reason(self):
        d = sm.defaults()
        bad = dict(d, slowMotion=dict(d["slowMotion"], smooth=dict(d["slowMotion"]["smooth"], oversample=9)))
        s = sm.smooth_settings(bad)
        self.assertFalse(s["on"])
        self.assertIn("not usable", s["reason"])
        missing = dict(d, slowMotion={k: v for k, v in d["slowMotion"].items() if k != "smooth"})
        self.assertFalse(sm.smooth_settings(missing)["on"])


class Spans(unittest.TestCase):
    def test_ramp_span_frames(self):
        sp = sm.smooth_spans([{"start": 10.0, "end": 13.0, "ramp": RAMP}], S)
        self.assertEqual(len(sp), 1)
        x = sp[0]
        self.assertEqual((x["kind"], x["n0"], x["n1"], x["tail"], x["status"]), ("ramp", 60, 120, True, "planned"))

    def test_unslowed_pieces_have_no_span(self):
        self.assertEqual(sm.smooth_spans([{"start": 0, "end": 2}, {"start": 0, "end": 2, "speed": 1.5}], S), [])

    def test_ramps_first_then_slowed_pieces_within_the_budget(self):
        pieces = [{"start": 0, "end": 2.0, "speed": 0.5, "outFrames": 60},  # 0.5 s source
                  {"start": 5, "end": 8, "ramp": RAMP},                         # 0.5 s source
                  {"start": 9, "end": 11, "speed": 0.6, "outFrames": 100}]      # 1.0 s source
        sp = sm.smooth_spans(pieces, S)
        self.assertEqual([x["piece"] for x in sp], [1, 0, 2], "the key moment (ramp) first")
        self.assertEqual([x["status"] for x in sp], ["planned", "planned", "skipped"], "1.5 s budget")
        self.assertIn("budget", sp[2]["reason"])
        whole = sp[1]
        self.assertEqual((whole["n0"], whole["n1"], whole["tail"]), (0, 60, False))

    def test_ramp_on_a_speed_piece_is_left_alone(self):
        self.assertEqual(sm.smooth_spans([{"start": 0, "end": 3, "speed": 0.8, "ramp": RAMP}], S), [])


class Backend(unittest.TestCase):
    def test_filters_oversample_and_shutter(self):
        f = sm.interp_filters(S)
        self.assertTrue(f.startswith("copy,minterpolate=fps=240:mi_mode=mci"), f)
        self.assertIn(",tmix=frames=3,fps=60", f)
        self.assertNotIn("tmix", sm.interp_filters(dict(S, blur=0.0)))
        self.assertEqual(sm.interp_filters(dict(S, oversample=1)), "copy,minterpolate=fps=60:" + S["minterpolate"])

    def test_span_argv_seeks_the_span_and_makes_exact_frames(self):
        p = {"start": 10.0, "end": 13.0, "ramp": RAMP}
        x = sm.smooth_spans([p], S)[0]
        a = sm.span_argv("ffmpeg", "rec.mkv", p, x, FRAME, S, "o.nut")
        self.assertEqual(a[a.index("-ss") + 1], "11.000")
        self.assertEqual(a[a.index("-t") + 1], "0.550")
        g = _graph(a)
        self.assertIn("setpts=PTS/0.500000,copy,minterpolate", g)
        self.assertIn("trim=end_frame=60", g)
        self.assertIn("scale=320:180", g, "framed like the piece (fit_chain)")
        self.assertEqual(a[-3:], ["-f", "nut", "o.nut"])

    def test_unknown_backend_is_a_fallback_not_a_crash(self):
        ok, why = sm.interpolate_span("ffmpeg", "x", {"start": 0, "end": 1}, {}, FRAME, ".", dict(S, backend="rife"),
                                      "o.nut")
        self.assertFalse(ok)
        self.assertIn("unknown smooth backend", why)


class Prepare(unittest.TestCase):
    def test_failed_pre_pass_records_why_and_returns_no_span(self):
        with tempfile.TemporaryDirectory() as d:
            run = lambda *a, **k: subprocess.CompletedProcess([], 1, "", "boom")  # noqa: E731
            spans, rec = sm.smooth_prepare("ffmpeg", "x", [{"start": 0, "end": 3, "ramp": RAMP}], FRAME, d, run=run,
                                           s=S)
        self.assertEqual(spans, [])
        self.assertEqual(rec["spans"][0]["status"], "fallback")
        self.assertIn("boom", rec["spans"][0]["reason"])

    def test_timeout_records_why(self):
        def run(*a, **k):
            raise subprocess.TimeoutExpired("ffmpeg", 1)
        with tempfile.TemporaryDirectory() as d:
            spans, rec = sm.smooth_prepare("ffmpeg", "x", [{"start": 0, "end": 3, "ramp": RAMP}], FRAME, d, run=run,
                                           s=S)
        self.assertEqual(spans, [])
        self.assertIn("longer than 600 s", rec["spans"][0]["reason"])

    def test_off_and_nothing_slowed(self):
        self.assertEqual(sm.smooth_prepare("ffmpeg", "x", [{"start": 0, "end": 3}], FRAME, ".", s=S), ([], None))
        spans, rec = sm.smooth_prepare("ffmpeg", "x", [{"start": 0, "end": 3, "ramp": RAMP}], FRAME, ".",
                                       s={"on": False})
        self.assertEqual((spans, rec["on"], rec["spans"]), ([], False, 1))

    def test_render_failure_marks_smooth_spans_fallback(self):
        rec = {"on": True, "spans": [{"piece": 0, "status": "smooth"}, {"piece": 2, "status": "skipped"}]}
        out = sm.smooth_failed(rec, "x" * 500)
        self.assertEqual([x["status"] for x in out["spans"]], ["fallback", "skipped"])


class Splice(unittest.TestCase):
    def _argv(self, pieces, smooth, **kw):
        return mont.render_argv("ffmpeg", "v.mkv", pieces, FRAME, ["-c:v", "x"], ["-c:a", "aac"], 8, "o.mp4",
                                smooth=smooth, **kw)

    def test_no_smooth_is_todays_argv(self):
        pieces = [{"start": 0, "end": 3, "ramp": RAMP}, {"start": 5, "end": 7}]
        self.assertEqual(self._argv(pieces, None), self._argv(pieces, []))

    def test_ramp_span_spliced_between_todays_frames(self):
        pieces = [{"start": 5, "end": 7}, {"start": 0, "end": 3, "ramp": RAMP}]
        old, new = self._argv(pieces, None), self._argv(pieces, [{"piece": 1, "file": "s.nut", "n0": 60, "n1": 120,
                                                                  "tail": True}])
        go, gn = _graph(old).split(";"), _graph(new).split(";")
        self.assertEqual(go[0], gn[0], "the unslowed piece's chain is unchanged")
        self.assertEqual(new[new.index("s.nut") - 1], "-i")
        k = sum(1 for x in old if x == "-i")
        self.assertEqual(sum(1 for x in new if x == "-i"), k + 1, "one more input, after every other one")
        g = _graph(new)
        self.assertIn("[vq1]split=2[vqa1][vqb1]", g)
        self.assertIn("[vqa1]trim=end_frame=60,setpts=PTS-STARTPTS[vsa1]", g)
        self.assertIn(f"[{k}:v]setpts=N/(60*TB),fps=60,format=yuv420p,setsar=1,trim=end_frame=60", g)
        self.assertIn("[vqb1]trim=start_frame=120,setpts=PTS-STARTPTS[vsc1]", g)
        self.assertIn("[vsa1][vsb1][vsc1]concat=n=3:v=1:a=0", g)

    def test_whole_slowed_piece_reads_only_its_smooth_file(self):
        pieces = [{"start": 0, "end": 2.04, "speed": 0.5, "outFrames": 240}]
        g = _graph(self._argv(pieces, [{"piece": 0, "file": "s.nut", "n0": 0, "n1": 240, "tail": False}]))
        self.assertNotIn("[0:v]", g)
        self.assertIn("[vsb0]concat=n=1:v=1:a=0,settb=1/60,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=4,"
                      "trim=end_frame=240", g)

    def test_spliced_piece_is_back_on_the_60_fps_time_base(self):
        # 2026-12-06: concat gives 1/1000000; xfade needs every piece on the same time base as the others (1/60)
        pieces = [{"start": 0, "end": 3, "ramp": RAMP}, {"start": 5, "end": 7}]
        g = _graph(self._argv(pieces, [{"piece": 0, "file": "s.nut", "n0": 60, "n1": 120, "tail": True}],
                              transition={"xfade": "fade", "ms": 300}))
        self.assertIn("[vsa0][vsb0][vsc0]concat=n=3:v=1:a=0,settb=1/60,", g)
        self.assertIn("[v0][v1]xfade=transition=fade", g)

    def test_loudness_probe_drops_the_smooth_picture(self):
        pieces = [{"start": 0, "end": 3, "ramp": RAMP}]
        a = self._argv(pieces, [{"piece": 0, "file": "s.nut", "n0": 60, "n1": 120, "tail": True}])
        p = cl.probe_argv(a)
        self.assertIsNotNone(p)
        self.assertNotIn("vsb0", _graph(p))


def _gray(path, w, h):
    """The file's frames as grey bytes at w x h (one bytes object per frame)."""
    b = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vf", f"scale={w}:{h}:flags=area", "-f", "rawvideo",
                        "-pix_fmt", "gray", "-"], capture_output=True, check=True, **NO_WINDOW).stdout
    n = w * h
    return [b[i:i + n] for i in range(0, len(b) - n + 1, n)]


def repeat_share(frames, thr=0.6):
    """Share of frames that repeat the one before (mean abs grey difference below thr on 0-255, as the D476 census
    tool counts them)."""
    d = [sum(abs(x - y) for x, y in zip(frames[i], frames[i - 1])) / len(frames[i]) for i in range(1, len(frames))]
    return sum(v < thr for v in d) / max(1, len(d))


@unittest.skipUnless(HAVE_FFMPEG, "needs ffmpeg")
class SyntheticRender(unittest.TestCase):
    def test_slowed_span_is_smooth_and_the_rest_unchanged(self):
        w, h = FRAME["width"], FRAME["height"]
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mkv")
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                            f"testsrc2=s={w}x{h}:r=60:d=4,scroll=h=0.004:v=0.002", "-c:v", "ffv1", src],
                           check=True, **NO_WINDOW)
            pieces = [{"start": 0.5, "end": 3.5, "ramp": RAMP}]
            spans, rec = sm.smooth_prepare("ffmpeg", src, pieces, FRAME, d, s=S, threads=2)
            self.assertEqual(rec["spans"][0]["status"], "smooth", rec)
            full, small = {}, {}
            for tag, smo in (("old", None), ("new", spans)):
                argv = mont.render_argv("ffmpeg", src, pieces, FRAME, ["-c:v", "ffv1"], [], 8, f"{tag}.mkv",
                                        audio_tracks=0, smooth=smo, container="matroska", threads=2)
                argv = [x for x in argv if x not in ("-movflags", "+faststart")]
                r = subprocess.run(argv, cwd=d, capture_output=True, text=True, **NO_WINDOW)
                self.assertEqual(r.returncode, 0, r.stderr[-300:])
                full[tag] = _gray(os.path.join(d, f"{tag}.mkv"), w, h)
                small[tag] = _gray(os.path.join(d, f"{tag}.mkv"), 64, 36)
        n0, n1 = 60, 120
        self.assertEqual(len(full["old"]), len(full["new"]))
        self.assertGreater(repeat_share(small["old"][n0:n1]), 0.4, "the old path repeats about every other frame")
        self.assertLess(repeat_share(small["new"][n0:n1]), 0.05, "the smooth span has (almost) no repeated frame")
        self.assertEqual(full["old"][:n0], full["new"][:n0], "frames before the span unchanged")
        self.assertEqual(full["old"][n1:], full["new"][n1:], "frames after the span unchanged")


def _scratch():
    """Test files go under the project scratch folder when it is there (never the user's recordings), else temp."""
    root = os.environ.get("UJWALAM_SCRATCH") or r"C:\AI\Claude\_data\Ujwalam\scratch"
    return root if os.path.isdir(root) else None


def _streams(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-count_packets", "-show_entries",
                        "stream=codec_type,nb_read_packets", "-of", "csv=p=0", path],
                       capture_output=True, text=True, check=True, **NO_WINDOW)
    return [tuple(x.split(",")[:2]) for x in r.stdout.split()]


@unittest.skipUnless(HAVE_FFMPEG and shutil.which("ffprobe"), "needs ffmpeg and ffprobe")
class SyntheticMontageRender(unittest.TestCase):
    def test_montage_with_a_smooth_span_and_crossfades_writes_picture_and_sound(self):
        """2026-12-06 (a kill montage stuck for hours): every montage with a smooth span failed on NVENC, again on the
        CPU, and only the third render without the span worked. The montage's xfade joins refused the spliced piece
        (concat's time base 1/1000000 against 1/60); ffmpeg wrote nothing ("at least one of its streams received no
        packets"). Synthetic source (lavfi test pattern + two sine tracks), CPU encoder, 2 threads."""
        w, h = FRAME["width"], FRAME["height"]
        with tempfile.TemporaryDirectory(dir=_scratch()) as d:
            src = os.path.join(d, "src.mkv")
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-threads", "2", "-f", "lavfi", "-i",
                            f"testsrc2=s={w}x{h}:r=60:d=8", "-f", "lavfi", "-i", "sine=f=440:d=8:sample_rate=48000",
                            "-f", "lavfi", "-i", "sine=f=660:d=8:sample_rate=48000", "-map", "0:v", "-map", "1:a",
                            "-map", "2:a", "-c:v", "ffv1", "-c:a", "pcm_s16le", src], check=True, **NO_WINDOW)
            pieces = [{"start": 4.0, "end": 6.0, "kills": 1}, {"start": 0.5, "end": 3.5, "ramp": RAMP, "kills": 1},
                      {"start": 6.5, "end": 7.8, "kills": 1}]
            s = dict(S, oversample=2, blur=0.5)
            spans, rec = sm.smooth_prepare("ffmpeg", src, pieces, FRAME, d, s=s, threads=2)
            self.assertEqual(rec["spans"][0]["status"], "smooth", rec)
            out = {}
            for tag, smo in (("old", None), ("new", spans)):
                argv = mont.render_argv("ffmpeg", src, pieces, FRAME, ["-c:v", "libopenh264", "-g", "120"],
                                        ["-c:a", "aac", "-b:a", "96k"], 80, f"{tag}.mp4", threads=2, audio_tracks=2,
                                        max_sec=60, transition={"xfade": "fade", "ms": 300}, smooth=smo)
                r = subprocess.run(argv, cwd=d, capture_output=True, text=True, **NO_WINDOW)
                self.assertEqual(r.returncode, 0, r.stderr[-400:])
                out[tag] = _streams(os.path.join(d, f"{tag}.mp4"))
        self.assertEqual([k for k, _ in out["new"]], ["video", "audio", "audio"], out)
        self.assertTrue(all(int(n) > 0 for _, n in out["new"]), out)
        self.assertEqual(out["new"][0], out["old"][0], "the same number of picture frames as without the span")


if __name__ == "__main__":
    unittest.main()
