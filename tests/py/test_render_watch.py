# SPDX-License-Identifier: GPL-3.0-or-later
"""Render stall watch (2026-11-12: an NVENC montage render hung for 30 min after a GPU driver reset and the whole
montage step was lost): clip_common.run_tool stops a child whose output stops growing; clipper._render_job tries a
failed, stalled or timed-out GPU render once more on the CPU encoder and never raises on a timeout. No ffmpeg needed:
the children are small Python scripts."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clipper  # noqa: E402

PY = sys.executable


def script(body):
    return [PY, "-I", "-c", body]


class RunToolWatchTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ujw-watch-")

    def test_a_child_that_stops_writing_is_stopped(self):
        body = ("import time\nf=open('out.part','wb')\nf.write(b'x'*10); f.flush()\ntime.sleep(60)")
        t0 = time.monotonic()
        r = cc.run_tool(script(body), cwd=self.dir, timeout=120, watch="out.part", stall_sec=1.5, poll_sec=0.2)
        self.assertLess(time.monotonic() - t0, 20)
        self.assertEqual(r.returncode, cc.STALLED_RC)
        self.assertIn("stalled", r.stderr)

    def test_a_child_that_keeps_writing_finishes(self):
        body = ("import time,sys\nf=open('out.part','wb')\n"
                "for i in range(8):\n f.write(b'x'*10); f.flush(); time.sleep(0.25)\n"
                "print('done'); sys.stderr.write('note')")
        r = cc.run_tool(script(body), cwd=self.dir, timeout=60, watch="out.part", stall_sec=1.0, poll_sec=0.1)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("done", r.stdout)
        self.assertIn("note", r.stderr)

    def test_no_output_at_all_counts_from_the_start(self):
        r = cc.run_tool(script("import time; time.sleep(60)"), cwd=self.dir, timeout=120, watch="out.part",
                        stall_sec=1.0, poll_sec=0.2, setup_sec=1.0)
        self.assertEqual(r.returncode, cc.STALLED_RC)

    def test_set_up_without_output_gets_the_longer_grace(self):
        body = "import time\ntime.sleep(2.0)\nf=open('out.part','wb')\nf.write(b'x'*10); f.flush()\nprint('done')"
        r = cc.run_tool(script(body), cwd=self.dir, timeout=60, watch="out.part", stall_sec=0.8, poll_sec=0.2,
                        setup_sec=10.0)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_the_timeout_still_raises(self):
        body = ("import time\nf=open('out.part','wb')\nwhile True:\n f.write(b'x'); f.flush(); time.sleep(0.1)")
        with self.assertRaises(subprocess.TimeoutExpired):
            cc.run_tool(script(body), cwd=self.dir, timeout=1.0, watch="out.part", stall_sec=30, poll_sec=0.2)

    def test_without_watch_it_is_the_plain_call(self):
        r = cc.run_tool(script("print('hi')"), cwd=self.dir, timeout=30)
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "hi"))


class RenderJobTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ujw-job-")
        self.saved = clipper.rnd.run_tool
        self.calls = []

    def tearDown(self):
        clipper.rnd.run_tool = self.saved

    def fake(self, results):
        def run_tool(argv, **kw):
            self.calls.append((argv[0], kw.get("watch"), kw.get("stall_sec")))
            res = results.pop(0)
            if isinstance(res, Exception):
                raise res
            with open(os.path.join(self.dir, "a.mp4.part"), "wb") as f:
                f.write(b"partial")
            return subprocess.CompletedProcess(argv, res, "", "boom" if res else "")
        clipper.rnd.run_tool = run_tool

    def test_a_stalled_gpu_render_is_tried_once_on_the_cpu(self):
        self.fake([cc.STALLED_RC, 0])
        r, enc = clipper._render_job(lambda e: [e], "h264_nvenc", self.dir, "a.mp4.part", "montage X")
        self.assertEqual((r.returncode, enc), (0, clipper.CPU_ENCODER))
        self.assertEqual([c[0] for c in self.calls], ["h264_nvenc", clipper.CPU_ENCODER])
        self.assertEqual(self.calls[0][1:], ("a.mp4.part", clipper.RENDER_STALL_SEC))

    def test_a_timeout_never_raises_and_falls_back(self):
        self.fake([subprocess.TimeoutExpired(["x"], 1800), 0])
        r, enc = clipper._render_job(lambda e: [e], "h264_nvenc", self.dir, "a.mp4.part", "montage X")
        self.assertEqual((r.returncode, enc), (0, clipper.CPU_ENCODER))

    def test_a_cpu_render_is_not_retried(self):
        self.fake([1])
        r, enc = clipper._render_job(lambda e: [e], clipper.CPU_ENCODER, self.dir, "a.mp4.part", "render L01")
        self.assertEqual((r.returncode, enc, len(self.calls)), (1, clipper.CPU_ENCODER, 1))

    def test_both_failing_gives_the_failure(self):
        self.fake([1, cc.STALLED_RC])
        r, _ = clipper._render_job(lambda e: [e], "h264_nvenc", self.dir, "a.mp4.part", "render L01")
        self.assertEqual(r.returncode, cc.STALLED_RC)


    def test_the_cpu_retry_is_never_silent(self):
        """D502: the backup method says so on a ujwalam-warn line (the studio shows it on the task)."""
        import io  # noqa: PLC0415
        from contextlib import redirect_stderr  # noqa: PLC0415
        self.fake([1, 0])
        buf = io.StringIO()
        with redirect_stderr(buf):
            clipper._render_job(lambda e: [e], "h264_nvenc", self.dir, "a.mp4.part", "montage X")
        warn = [l for l in buf.getvalue().splitlines() if l.startswith("ujwalam-warn ")]
        self.assertEqual(len(warn), 1, buf.getvalue())
        self.assertEqual(json.loads(warn[0].split(" ", 1)[1])["code"], "cpu-encoder")

    def test_safe_path_renders_on_the_cpu_at_once(self):
        """D502: the watchdog's retry after a stall (UJWALAM_SAFE_PATH=1) never tries the GPU encoder."""
        self.fake([0])
        os.environ[cc.SAFE_PATH_ENV] = "1"
        try:
            r, enc = clipper._render_job(lambda e: [e], "h264_nvenc", self.dir, "a.mp4.part", "montage X")
        finally:
            del os.environ[cc.SAFE_PATH_ENV]
        self.assertEqual(([c[0] for c in self.calls], enc), ([clipper.CPU_ENCODER], clipper.CPU_ENCODER))


class DetectKeptTests(unittest.TestCase):
    """D502 review 1: a job run again after a stall (or resumed past its detect step) keeps a finished detector pass of
    the same key; a pass cut short (checkpoint left, no summary) or of another key is run again."""

    def test_a_finished_pass_of_the_same_key_is_kept(self):
        import types  # noqa: PLC0415
        dp = types.SimpleNamespace(SUMMARY="detector-pass.json", HITS="detector-hits.jsonl", CHECKPOINT="detect.ckpt")
        d = tempfile.mkdtemp(prefix="ujw-det-")
        try:
            self.assertFalse(clipper._detect_done(d, "k1", dp), "nothing there")
            with open(os.path.join(d, dp.HITS), "w") as f:
                f.write("")
            with open(os.path.join(d, dp.SUMMARY), "w") as f:
                json.dump({"passKey": "k1"}, f)
            self.assertTrue(clipper._detect_done(d, "k1", dp))
            self.assertFalse(clipper._detect_done(d, "k2", dp), "another recording, pack or settings: run again")
            open(os.path.join(d, dp.CHECKPOINT), "w").close()
            self.assertFalse(clipper._detect_done(d, "k1", dp), "a pass cut short: run again (it resumes)")
            os.remove(os.path.join(d, dp.CHECKPOINT))
            with open(os.path.join(d, dp.SUMMARY), "w") as f:
                json.dump({}, f)
            self.assertFalse(clipper._detect_done(d, "k1", dp), "a summary from before the key: run again")
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_safe_path_keeps_the_resume_key(self):
        """The montage reel key names the requested encoder; the safe path never changes it (the argv is the same)."""
        os.environ[cc.SAFE_PATH_ENV] = "1"
        try:
            k1 = clipper._row_key({"id": "M01", "plan": {}}, None, "h264_nvenc", {"w": 1}, None, None)
        finally:
            del os.environ[cc.SAFE_PATH_ENV]
        self.assertEqual(k1, clipper._row_key({"id": "M01", "plan": {}}, None, "h264_nvenc", {"w": 1}, None, None))

@unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
class FfmpegProgressTests(unittest.TestCase):
    """D502: run_tool(progress=...) turns ffmpeg's -progress file into seconds-of-output progress lines."""

    def test_out_time_parsing(self):
        self.assertEqual(cc.ffmpeg_out_sec("frame=1\nout_time_us=2500000\nout_time_ms=3000000\nprogress=continue\n"), 3.0)
        self.assertIsNone(cc.ffmpeg_out_sec("out_time_us=N/A\n"))
        self.assertEqual(cc.with_progress(["ffmpeg", "-i", "x"], "p.txt")[:5], ["ffmpeg", "-progress", "p.txt", "-stats_period", "2"])

    def test_a_real_encode_reports_seconds_made(self):
        import io  # noqa: PLC0415
        from contextlib import redirect_stderr  # noqa: PLC0415
        d = tempfile.mkdtemp(prefix="ujw-prog-")
        try:
            buf = io.StringIO()
            with redirect_stderr(buf):
                r = cc.run_tool(["ffmpeg", "-v", "error", "-nostdin", "-y", "-re", "-f", "lavfi", "-i",
                                 "testsrc2=size=160x90:rate=10:duration=5", "-c:v", "libopenh264", "out.mp4"],
                                cwd=d, timeout=120, poll_sec=0.5, progress={"stage": "montage", "total": 5, "note": "reel 1 of 1"})
            self.assertEqual(r.returncode, 0, r.stderr)
            rows = [json.loads(l.split(" ", 1)[1]) for l in buf.getvalue().splitlines() if l.startswith("ujwalam-progress ")]
            self.assertGreaterEqual(len(rows), 2, buf.getvalue())
            self.assertTrue(all(x["unit"] == "second" and x["total"] == 5 and x["note"] == "reel 1 of 1" for x in rows))
            self.assertEqual(rows[-1]["done"], 5, "the last line: the whole reel")
        finally:
            shutil.rmtree(d, ignore_errors=True)



class HeartbeatTests(unittest.TestCase):
    """D502 review 3: a child without its own progress repeats the step's last progress line, saying what it does,
    only while it is alive and its processor time rises past its start-up (STARTUP_CPU_SEC).

    D530: the child's processor seconds come from a reader passed to run_tool (cpu_sec). A scripted reader fixes the
    readings, so the rule is checked without racing the child's start-up against the beat window (under full CI load a
    real Python start-up spanned two 0.5 s looks and its loading counted as work). Each child runs until the reader has
    been asked for every reading (a file it waits on), not for a fixed time."""

    def run_child(self, reader_of, busy=False, sec=0.2):
        """Runs a child that ends once reader_of's reader writes the done file. reader_of(done_file) -> cpu_sec reader.
        -> the heartbeat lines after the step's own progress line."""
        import contextlib  # noqa: PLC0415
        import io  # noqa: PLC0415
        d = tempfile.mkdtemp(prefix="ujw-beat-")
        self.addCleanup(shutil.rmtree, d, True)
        done = os.path.join(d, "done")
        wait = "pass" if busy else "time.sleep(0.05)"
        body = f"import os, time\nwhile not os.path.exists({done!r}): {wait}"
        cc._LAST_PROGRESS.clear()
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            cc.progress_line("montage", 3, 9, "reel 3 of 9")
            with cc.doing("Smoothing slow motion: span 2 of 3"):
                r = cc.run_tool(script(body), timeout=60, poll_sec=0.05, pacing=False, heartbeat_sec=sec,
                                cpu_sec=reader_of(done))
        self.assertEqual(r.returncode, 0, r.stderr)
        return [json.loads(x[len(cc.PROGRESS_PREFIX):]) for x in buf.getvalue().splitlines()
                if x.startswith(cc.PROGRESS_PREFIX)][1:]

    @staticmethod
    def scripted(readings):
        """A reader that gives these processor seconds in order (then the last one again) and lets the child end after
        the last."""
        def reader_of(done):
            calls = []

            def read(_job, _pid):
                calls.append(1)
                if len(calls) >= len(readings):
                    open(done, "w").close()
                return readings[min(len(calls), len(readings)) - 1]
            return read
        return reader_of

    def test_a_busy_child_beats_with_what_it_does(self):
        # the base (0.5), then 1.0 (still start-up), then three rises past it
        beats = self.run_child(self.scripted([0.5, 1.0, 1.5, 2.0, 2.5]))
        self.assertEqual(len(beats), 3, beats)
        self.assertEqual({(b["stage"], b["done"], b["total"]) for b in beats}, {("montage", 3, 9)})
        self.assertTrue(all(b["note"].startswith("Smoothing slow motion: span 2 of 3, ") for b in beats), beats)
        self.assertIn("under a minute so far", beats[0]["note"])

    def test_an_idle_child_never_beats(self):
        self.assertEqual(self.run_child(self.scripted([0.03, 0.03, 0.03, 0.03])), [], "a bare timer is not activity")

    def test_a_slow_start_up_is_not_work(self):
        # a start-up spread over several looks (a busy PC): it rises, but stays inside STARTUP_CPU_SEC
        readings = [0.05, 0.3, 0.6, 0.9, 0.9, 0.9]
        self.assertLess(max(readings), cc.STARTUP_CPU_SEC)
        self.assertEqual(self.run_child(self.scripted(readings)), [], "loading the program is not work of the step")

    def test_the_real_reader_idle_and_busy(self):
        """The shipped reader (child_cpu_sec) on real children: an idle child never passes its start-up; a busy one beats
        once per look where its processor time rose past it."""
        def real(stop_after, seen):
            def reader_of(done):
                def read(job, pid):
                    v = cc.child_cpu_sec(job, pid)
                    seen.append(v)
                    rises = sum(1 for a, b in zip(seen, seen[1:]) if a is not None and b is not None
                                and b > max(a, cc.STARTUP_CPU_SEC))
                    if stop_after(len(seen), rises):
                        open(done, "w").close()
                    return v
                return read
            return reader_of
        idle = []
        self.assertEqual(self.run_child(real(lambda n, _r: n >= 4, idle)), [], idle)
        self.assertLess(max(idle), cc.STARTUP_CPU_SEC, f"an idle child's start-up: {idle}")
        busy = []
        beats = self.run_child(real(lambda _n, r: r >= 2, busy), busy=True)
        self.assertGreaterEqual(len(beats), 2, (beats, busy))

    def test_no_heartbeat_before_any_progress(self):
        cc._LAST_PROGRESS.clear()
        self.assertIsNone(cc.heartbeat_line(0.0, 120.0))
        cc.progress_line("montage", 1, 4, "reel 1 of 4", unit="reel")
        self.assertIn('"note":"reel 1 of 4, 2 min so far"', cc.heartbeat_line(0.0, 120.0))
        self.assertEqual(cc._LAST_PROGRESS["note"], "reel 1 of 4", "the step's own note stays the base")

    def test_a_heartbeat_is_marked_and_a_normal_line_is_not(self):
        # D532: the studio keeps "Last progress" at the last real line; a heartbeat only says the job is alive
        cc._LAST_PROGRESS.clear()
        line = cc.progress_line("montage", 1, 4, "reel 1 of 4", unit="reel")
        self.assertNotIn("beat", line)
        beat = json.loads(cc.heartbeat_line(0.0, 120.0)[len(cc.PROGRESS_PREFIX):])
        self.assertIs(beat["beat"], True)
        self.assertNotIn("beat", cc._LAST_PROGRESS, "the next heartbeat repeats the step, not the mark")


class StepsTests(unittest.TestCase):
    """D532: a job's named steps as progress lines (unit step): never a made-up "0 of 1", always what it is doing."""

    def lines(self, fn):
        import contextlib  # noqa: PLC0415
        import io  # noqa: PLC0415
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            fn()
        return [json.loads(x[len(cc.PROGRESS_PREFIX):]) for x in buf.getvalue().splitlines() if x.startswith(cc.PROGRESS_PREFIX)]

    def test_steps_count_done_of_all_with_the_words(self):
        t = [0.0]
        st = cc.Steps("montage", (("a", "Reading"), ("b", "Planning the cuts"), ("c", "Saving")), every_sec=2.0, clock=lambda: t[0])
        try:
            def go():
                st.go("a")
                st.go("b")
                t[0] = 1.0
                cc.step_detail("brightness check 1")  # too soon after the step's line: not sent
                t[0] = 3.0
                cc.step_detail("brightness check 7")
                cc.step_detail("piece 1 of 9", force=True)
                st.go("c", "the H video")
            got = self.lines(go)
        finally:
            st.close()
        self.assertEqual([(x["done"], x["total"], x["unit"], x["note"]) for x in got], [
            (0, 3, "step", "Reading"), (1, 3, "step", "Planning the cuts"), (1, 3, "step", "Planning the cuts: brightness check 7"),
            (1, 3, "step", "Planning the cuts: piece 1 of 9"), (2, 3, "step", "Saving: the H video")])
        self.assertEqual(self.lines(lambda: cc.step_detail("x", force=True)), [], "closed: nothing")
        with self.assertRaises(ValueError):
            st.go("nope")

    def test_each_finished_step_logs_how_long_it_took(self):
        """D532: the 2026-12-14 run could not say afterwards how long each phase took; each step that ends now writes
        a timing line to the job's log."""
        import contextlib  # noqa: PLC0415
        import io  # noqa: PLC0415
        t = [0.0]
        st = cc.Steps("montage", (("a", "Reading"), ("b", "Planning the cuts")), clock=lambda: t[0])
        buf = io.StringIO()
        try:
            with contextlib.redirect_stderr(buf):
                st.go("a")
                t[0] = 125.0
                st.go("a", "again")  # the same step: no timing line
                st.go("b")
        finally:
            st.close()
        timing = [x for x in buf.getvalue().splitlines() if x.startswith("clipper: step")]
        self.assertEqual(len(timing), 1)
        self.assertRegex(timing[0], r'^clipper: step "Reading" took 2 min 5 s \(ended \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)$')

    def test_blender_title_frames_are_counted(self):
        """D532: the 3D title render (about 2 s a frame) shows "3D title frame k of n" from the frames written."""
        import beatdrop_title3d as t3d  # noqa: PLC0415
        d = tempfile.mkdtemp(prefix="ujw-t3d-")
        try:
            self.assertEqual(t3d._frames_made(d), 0)
            for i in (1, 2, 3):
                with open(os.path.join(d, f"f_{i:04d}.png"), "wb") as f:
                    f.write(b"x")
            with open(os.path.join(d, "job.json"), "w", encoding="utf-8") as f:
                f.write("{}")
            self.assertEqual(t3d._frames_made(d), 3)
            self.assertEqual(t3d._frames_made(os.path.join(d, "missing")), 0)
        finally:
            shutil.rmtree(d, ignore_errors=True)
        st = cc.Steps("montage", (("prepare", "Getting the titles and effects ready"),), every_sec=0.0)
        seen = {}

        def fake_run(argv, **kw):  # run_tool's on_poll is what render_line hands over
            seen["on_poll"] = kw.get("on_poll")
            return subprocess.CompletedProcess(argv, 1, "", "")
        root = tempfile.mkdtemp(prefix="ujw-t3d-")
        try:
            st.go("prepare")
            job = {"text": "A", "frames": 30}
            with mock.patch.object(t3d, "run_tool", fake_run):
                with self.assertRaises(t3d.Fallback):
                    t3d.render_line(sys.executable, "v", job, root, {"threads": 1, "timeLimitSec": 5}, cache_root=root)
            got = self.lines(seen["on_poll"])
        finally:
            st.close()
            shutil.rmtree(root, ignore_errors=True)
        self.assertEqual([x["note"] for x in got], ["Getting the titles and effects ready: 3D title frame 0 of 30"])

    def test_on_poll_is_asked_while_the_child_runs(self):
        calls = []

        def report():
            calls.append(1)
            raise RuntimeError("a report error")
        r = cc.run_tool([sys.executable, "-I", "-c", "import time; time.sleep(0.6)"], poll_sec=0.1, pacing=False, on_poll=report)
        self.assertEqual(r.returncode, 0, "an error in the report never stops the child")
        self.assertGreaterEqual(len(calls), 2)

    def test_the_beatdrop_steps_are_named_once(self):
        import beatdrop  # noqa: PLC0415
        keys = [k for k, _ in beatdrop.MAKE_STEPS]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual((keys[0], keys[-1]), ("kills", "save"))

    def test_no_made_up_start_count_is_left(self):
        # the 2026-12-14 card: "0 of 1 seconds" for 1 h 34 min came from a "0 of 1" start line
        import re  # noqa: PLC0415
        here = os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip")
        for name in ("clipper.py", "beatdrop.py", "countdown.py"):
            with open(os.path.join(here, name), encoding="utf-8") as f:
                src = f.read()
            self.assertIsNone(re.search(r"progress_line\([^()]*,\s*0,\s*1\s*[,)]", src), name)


class ProgressFileTests(unittest.TestCase):
    """D502 review 11: progress files go in the job's work folder; old ones in the temp folder are swept."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ujw-progfile-")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_old_progress_files_are_swept_new_ones_and_others_stay(self):
        now = time.time()
        for name, age in (("ujw-progress-old.txt", 7200), ("ujw-progress-new.txt", 60), ("other-old.txt", 7200)):
            f = os.path.join(self.dir, name)
            open(f, "w").close()
            os.utime(f, (now - age, now - age))
        self.assertEqual(cc.sweep_progress_files(self.dir, now=now), 1)
        self.assertEqual(sorted(os.listdir(self.dir)), ["other-old.txt", "ujw-progress-new.txt"])

    def test_the_progress_file_is_made_in_the_work_folder(self):
        seen = []
        real = tempfile.mkstemp

        def spy(*a, **k):
            seen.append(k.get("dir"))
            return real(*a, **k)
        tempfile.mkstemp = spy
        try:
            cc.run_tool(["ffmpeg-not-there.exe", "-version"], cwd=self.dir, timeout=10,
                        progress={"stage": "montage", "total": 5})
        except OSError:
            pass
        finally:
            tempfile.mkstemp = real
        self.assertEqual(seen, [self.dir])
        self.assertEqual([n for n in os.listdir(self.dir) if n.startswith("ujw-progress-")], [], "removed after the run")

if __name__ == "__main__":
    unittest.main()
