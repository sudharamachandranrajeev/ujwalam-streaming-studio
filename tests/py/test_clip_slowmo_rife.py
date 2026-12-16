# SPDX-License-Identifier: GPL-3.0-or-later
"""D534 RIFE backend of smooth slow motion (services/clip/clip_slowmo.py rife_*): off by default (Settings > Clips
switch beatdrop-rife-slowmo), where the program is looked for, the three steps' argv, the frame count that puts RIFE's
frames at minterpolate's times, the stop on air, the temp frames removed, and the span cache the flash replan of the
same job reuses (gone at the job's end). Fake runs only, except RealRife: the real program on a scrolling test pattern
(needs ffmpeg on PATH, the downloaded program, UJWALAM_TEST_GPU=1: it uses the graphics card)."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

from clip_common import REPO_ROOT, STOPPED_RC  # noqa: E402
import clip_montage as mont  # noqa: E402
import clip_slowmo as sm  # noqa: E402

S = dict(sm.smooth_settings(), maxSourceSecPerClip=1.5)
RAMP = {"at": 1.0, "sec": 0.5, "factor": 0.5, "catchUp": 2.0, "catchUpEnd": 2.5, "audio": "sync"}
FRAME = {"width": 320, "height": 180}
GPU_LINE = "[0 Test Graphics Card]  queueC=2[8]  queueG=0[16]  queueT=1[2]\n[0 Test Graphics Card]  bugsbn1=0"


def _graph(argv):
    return argv[argv.index("-filter_complex") + 1]


class FakeRife:
    """Stands in for ffmpeg and RIFE: writes what each step would and records the argv."""

    def __init__(self, n_in=12, rc=None):
        self.calls, self.n_in, self.rc = [], n_in, rc or {}

    def __call__(self, argv, cwd=None, timeout=None, stop=None, **_k):
        self.calls.append(argv)
        step = len(self.calls)
        if step in self.rc:
            return subprocess.CompletedProcess(argv, self.rc[step], "", "boom")
        if "-n" in argv:  # RIFE
            out = argv[argv.index("-o") + 1]
            for i in range(int(argv[argv.index("-n") + 1])):
                open(os.path.join(out, f"{i + 1:08d}.png"), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", GPU_LINE)
        target = argv[-1]
        if target.endswith("%08d.png"):  # frame extract
            for i in range(self.n_in):
                open(os.path.join(os.path.dirname(target), f"{i + 1:08d}.png"), "wb").close()
        else:
            with open(os.path.join(cwd, target), "wb") as f:
                f.write(b"nut")
        return subprocess.CompletedProcess(argv, 0, "", "")


class Settings(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-rife-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _exe(self, model=True):
        d = os.path.join(self.tmp, "rife")
        os.makedirs(os.path.join(d, "rife-v4.6") if model else d, exist_ok=True)
        exe = os.path.join(d, "rife-ncnn-vulkan.exe")
        open(exe, "wb").close()
        return exe

    def test_defaults_keep_minterpolate_and_name_a_rife_model(self):
        s = sm.smooth_settings()
        self.assertEqual(s["backend"], "minterpolate", "RIFE is chosen at run time only")
        self.assertIn(sm.RIFE, sm.SMOOTH_BACKENDS)
        self.assertEqual(s["rife"]["model"], "rife-v4.6")

    def test_switch_off_by_default(self):
        data = os.path.join(self.tmp, "data")
        os.makedirs(data)
        with open(os.path.join(REPO_ROOT, "data", "flags.json"), encoding="utf-8") as fh:
            flags = json.load(fh)
        f = next(x for x in flags["flags"] if x["id"] == sm.RIFE_FLAG)
        self.assertEqual((f["default"], f["page"], f["setting"]), (False, "clips", True))
        self.assertIs(sm.with_rife(S, data, exe=self._exe()), S)
        self.assertIs(sm.with_rife(S, None, exe=self._exe()), S)

    def test_switch_on_uses_rife_when_the_program_and_model_are_there(self):
        data = os.path.join(self.tmp, "data")
        os.makedirs(data)
        with open(os.path.join(data, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"features": {sm.RIFE_FLAG: True}}, f)
        s = sm.with_rife(S, data, exe=self._exe())
        self.assertEqual(s["backend"], sm.RIFE)
        self.assertTrue(s["rifeExe"].endswith("rife-ncnn-vulkan.exe"))
        self.assertEqual(S["backend"], "minterpolate", "the settings given are not changed")
        shutil.rmtree(os.path.join(self.tmp, "rife", "rife-v4.6"))
        s = sm.with_rife(S, data, exe=os.path.join(self.tmp, "rife", "rife-ncnn-vulkan.exe"))
        self.assertEqual(s["backend"], "minterpolate")
        self.assertIn("model rife-v4.6 not found", s["rifeNote"])
        self.assertEqual(sm.with_rife({"on": False}, data, exe=self._exe()), {"on": False})

    def test_program_is_looked_for_in_the_models_folder_then_the_checkout(self):
        repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(repo, "data", "downloads"))
        shutil.copy(os.path.join(REPO_ROOT, "data", "downloads", "rife-slowmo.json"),
                    os.path.join(repo, "data", "downloads"))
        models = os.path.join(self.tmp, "models")
        self.assertIsNone(sm.rife_exe(models, repo))
        root = "rife-ncnn-vulkan-20221029-windows"
        v = os.path.join(repo, ".vendor", root)
        os.makedirs(v)
        open(os.path.join(v, "rife-ncnn-vulkan.exe"), "wb").close()
        self.assertEqual(sm.rife_exe(models, repo), os.path.abspath(os.path.join(v, "rife-ncnn-vulkan.exe")))
        m = os.path.join(models, "rife-ncnn-vulkan", root)
        os.makedirs(m)
        open(os.path.join(m, "rife-ncnn-vulkan.exe"), "wb").close()
        self.assertEqual(sm.rife_exe(models, repo), os.path.abspath(os.path.join(m, "rife-ncnn-vulkan.exe")))
        self.assertIsNone(sm.rife_exe(models, os.path.join(self.tmp, "no-repo")))


class Argv(unittest.TestCase):
    def test_frame_count_puts_rife_frames_at_minterpolates_times(self):
        # minterpolate: setpts=PTS/factor then fps=60 x oversample: frame j at source frame j x factor / oversample.
        # RIFE: frame j at input position j x n_in / n -> n = n_in x oversample / factor
        self.assertEqual(sm.rife_frames_needed(33, 0.5, 4), 264)
        self.assertEqual(sm.rife_frames_needed(10, 0.6, 4), 67)
        self.assertEqual(sm.rife_frames_needed(1, 0.9, 1), 1)

    def test_three_steps(self):
        p = {"start": 10.0, "end": 13.0, "ramp": RAMP}
        x = sm.smooth_spans([p], S)[0]
        a = sm.rife_extract_argv("ffmpeg", "rec.mkv", p, x, FRAME, None, "in", threads=1)
        self.assertEqual((a[a.index("-ss") + 1], a[a.index("-t") + 1]), ("11.000", "0.550"), "the same seek as minterpolate")
        g = _graph(a)
        self.assertIn("scale=320:180", g, "framed like the piece (fit_chain)")
        self.assertIn("fps=60,scale=in_color_matrix=bt601:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24", g)
        a709 = sm.rife_extract_argv("ffmpeg", "rec.mkv", p, x, FRAME, None, "in", color=("bt709", "pc"))
        self.assertIn("scale=in_color_matrix=bt709:in_range=pc:flags=", _graph(a709))
        self.assertIn("scale=out_color_matrix=bt709:out_range=pc:flags=accurate_rnd+full_chroma_int,format=yuv420p",
                      _graph(sm.rife_assemble_argv("ffmpeg", "out", S, 60, "o.nut", color=("bt709", "pc"))))
        self.assertEqual(sm.source_color(os.path.join("no", "such.mkv")), ("bt601", "tv"), "unreadable: the defaults")
        self.assertEqual(a[-1], os.path.join("in", "%08d.png"))
        self.assertEqual(a[a.index("-threads") + 1], "1")
        exe = os.path.join("tools", "rife-ncnn-vulkan.exe")
        r = sm.rife_argv(exe, "in", "out", 264, {"model": "rife-v4.6", "gpu": "auto"})
        self.assertEqual(r, [exe, "-i", "in", "-o", "out", "-n", "264", "-m", os.path.join("tools", "rife-v4.6"), "-f",
                             "%08d.png"])
        self.assertEqual(sm.rife_argv(exe, "in", "out", 9, {"model": "m", "gpu": 0})[-2:], ["-g", "0"])
        b = sm.rife_assemble_argv("ffmpeg", "out", S, 60, "o.nut", threads=1)
        self.assertEqual(b[b.index("-framerate") + 1], "240")
        g = _graph(b)
        self.assertTrue(g.startswith("[0:v]tmix=frames=3,fps=60,scale=out_color_matrix=bt601:out_range=tv:flags="), g)
        self.assertIn("trim=end_frame=60", g)
        self.assertEqual(b[-5:], ["-c:v", "ffv1", "-f", "nut", "o.nut"])
        self.assertNotIn("tmix", _graph(sm.rife_assemble_argv("ffmpeg", "out", dict(S, oversample=1), 60, "o.nut")))


class Span(unittest.TestCase):
    def setUp(self):
        self.wd = tempfile.mkdtemp(prefix="ujw-rife-span-")
        self.exe = os.path.join(self.wd, "rife-ncnn-vulkan.exe")
        open(self.exe, "wb").close()
        self.s = dict(S, backend=sm.RIFE, rifeExe=self.exe)
        self.src = os.path.join(self.wd, "rec.mkv")
        with open(self.src, "wb") as f:
            f.write(b"recording")
        self.pieces = [{"start": 0.5, "end": 3.5, "ramp": RAMP}]

    def tearDown(self):
        shutil.rmtree(self.wd, ignore_errors=True)

    def _leftovers(self):
        return [n for n in os.listdir(self.wd) if n.endswith(".frames")]

    def test_three_steps_and_the_frames_removed(self):
        run = FakeRife(n_in=33)
        spans, rec = sm.smooth_prepare("ffmpeg", self.src, self.pieces, FRAME, self.wd, run=run, s=self.s, tag="h-")
        self.assertEqual(rec["spans"][0]["status"], "smooth", rec)
        self.assertEqual(rec["backend"], sm.RIFE)
        self.assertEqual(rec["gpu"], "Test Graphics Card")
        self.assertEqual(len(run.calls), 3)
        rife = run.calls[1]
        self.assertEqual(rife[rife.index("-n") + 1], "264")
        self.assertEqual(spans[0]["file"], "slowmo-smooth-h-000.nut")
        self.assertTrue(os.path.isfile(os.path.join(self.wd, spans[0]["file"])))
        self.assertEqual(self._leftovers(), [], "the PNG frames are removed")

    def test_a_failed_rife_step_makes_the_span_with_minterpolate(self):
        run = FakeRife(rc={2: 1})
        spans, rec = sm.smooth_prepare("ffmpeg", self.src, self.pieces, FRAME, self.wd, run=run, s=self.s)
        self.assertEqual(rec["spans"][0]["status"], "smooth", rec)
        self.assertEqual(len(run.calls), 3, "extract, RIFE (failed), then the minterpolate pre-pass")
        self.assertIn("minterpolate", _graph(run.calls[2]))
        self.assertEqual(rec["rifeFailed"], "RIFE pre-pass: RIFE step failed (exit 1): boom")
        self.assertEqual(len(spans), 1)
        self.assertEqual(self._leftovers(), [])
        run = FakeRife(rc={2: 1, 3: 1})  # both fail: today's repeated frames
        spans, rec = sm.smooth_prepare("ffmpeg", self.src, [dict(self.pieces[0], start=0.7)], FRAME, self.wd, run=run,
                                       s=dict(self.s))
        self.assertEqual((spans, rec["spans"][0]["status"]), ([], "fallback"))

    def test_never_on_air(self):
        run = FakeRife(rc={2: STOPPED_RC})
        spans, rec = sm.smooth_prepare("ffmpeg", self.src, self.pieces, FRAME, self.wd, run=run, s=self.s)
        self.assertEqual(spans, [])
        self.assertIn("on air", json.dumps(rec))
        self.assertEqual(self._leftovers(), [])
        run = FakeRife()
        ok, why = sm.rife_span("ffmpeg", self.src, self.pieces[0], sm.smooth_spans(self.pieces, S)[0], FRAME, self.wd,
                               self.s, "o.nut", run=run, stop=lambda: True)
        self.assertEqual((ok, why, run.calls), (False, "stopped: on air", []), "nothing starts on air")

    def test_missing_program_is_a_fallback(self):
        ok, why = sm.rife_span("ffmpeg", self.src, self.pieces[0], sm.smooth_spans(self.pieces, S)[0], FRAME, self.wd,
                               dict(self.s, rifeExe=os.path.join(self.wd, "gone.exe")), "o.nut", run=FakeRife())
        self.assertFalse(ok)
        self.assertIn("not there", why)

    def test_the_replan_of_the_same_job_reuses_the_span_and_the_job_end_clears_it(self):
        run = FakeRife()
        sm.smooth_prepare("ffmpeg", self.src, self.pieces, FRAME, self.wd, run=run, s=self.s, tag="h-")
        sm.smooth_cleanup(self.wd)
        spans, rec = sm.smooth_prepare("ffmpeg", self.src, self.pieces, FRAME, self.wd, run=run, s=self.s, tag="h-")
        self.assertEqual(len(run.calls), 3, "the second pass made nothing")
        self.assertTrue(rec["spans"][0]["cached"])
        self.assertTrue(os.path.isfile(os.path.join(self.wd, spans[0]["file"])))
        other = dict(self.pieces[0], start=0.6)  # another source time: made again
        sm.smooth_prepare("ffmpeg", self.src, [other], FRAME, self.wd, run=run, s=self.s, tag="h-")
        self.assertEqual(len(run.calls), 6)
        sm.span_cache_clear(self.wd)
        self.assertFalse(os.path.exists(os.path.join(self.wd, sm.SPAN_CACHE)))

    def test_cleanup_removes_a_frame_folder_left_by_a_crash(self):
        os.makedirs(os.path.join(self.wd, "slowmo-smooth-h-000.nut.frames", "in"))
        sm.smooth_cleanup(self.wd)
        self.assertEqual(self._leftovers(), [])


@unittest.skipUnless(shutil.which("ffmpeg") and sm.rife_exe() and os.environ.get("UJWALAM_TEST_GPU") == "1",
                     "needs ffmpeg, the downloaded RIFE program and UJWALAM_TEST_GPU=1 (uses the graphics card)")
class RealRife(unittest.TestCase):
    def test_slowed_span_is_smooth_and_the_rest_unchanged(self):
        from clip_common import NO_WINDOW  # noqa: PLC0415
        from test_clip_slowmo_smooth import repeat_share  # noqa: PLC0415

        def _gray(path, w, h):  # one decode thread: the studio may be running
            b = subprocess.run(["ffmpeg", "-v", "error", "-threads", "1", "-i", path, "-vf", f"scale={w}:{h}:flags=area",
                                "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True,
                               **NO_WINDOW).stdout
            return [b[i:i + w * h] for i in range(0, len(b) - w * h + 1, w * h)]
        w, h = FRAME["width"], FRAME["height"]
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mkv")
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-threads", "1", "-f", "lavfi", "-i",
                            f"testsrc2=s={w}x{h}:r=60:d=4,scroll=h=0.004:v=0.002", "-c:v", "ffv1", src],
                           check=True, **NO_WINDOW)
            pieces = [{"start": 0.5, "end": 3.5, "ramp": RAMP}]
            s = dict(S, backend=sm.RIFE, rifeExe=sm.rife_exe())
            spans, rec = sm.smooth_prepare("ffmpeg", src, pieces, FRAME, d, s=s, threads=1)
            self.assertEqual(rec["spans"][0]["status"], "smooth", rec)
            print(f"RIFE span: {rec['spans'][0]['sec']} s on {rec.get('gpu')}")
            full, small = {}, {}
            for tag, smo in (("old", None), ("new", spans)):
                argv = mont.render_argv("ffmpeg", src, pieces, FRAME, ["-c:v", "ffv1"], [], 8, f"{tag}.mkv",
                                        audio_tracks=0, smooth=smo, container="matroska", threads=1)
                argv = [x for x in argv if x not in ("-movflags", "+faststart")]
                r = subprocess.run(argv, cwd=d, capture_output=True, text=True, **NO_WINDOW)
                self.assertEqual(r.returncode, 0, r.stderr[-300:])
                full[tag] = _gray(os.path.join(d, f"{tag}.mkv"), w, h)
                small[tag] = _gray(os.path.join(d, f"{tag}.mkv"), 64, 36)
        n0, n1 = 60, 120
        self.assertEqual(len(full["old"]), len(full["new"]))
        self.assertLess(repeat_share(small["new"][n0:n1]), 0.05, "the smooth span has (almost) no repeated frame")
        self.assertEqual(full["old"][:n0], full["new"][:n0], "frames before the span unchanged")
        self.assertEqual(full["old"][n1:], full["new"][n1:], "frames after the span unchanged")


if __name__ == "__main__":
    unittest.main()
