# SPDX-License-Identifier: GPL-3.0-or-later
"""D531 clip pipeline reliability: the clip maker's side of the failure classes seen in the 2026-11/12 logs
(docs/evidence/2026-12-13-clip-pipeline-reliability.md). Synthetic media only: a 1 s lavfi clip made with -threads 1."""
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import clipper  # noqa: E402
import long_video as lv  # noqa: E402
import speed_stages as ss  # noqa: E402

FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
FF = shutil.which("ffmpeg")
FP = shutil.which("ffprobe")


def pix_fmt(path):
    r = subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "csv=p=0", path],
                       capture_output=True, text=True, creationflags=FLAGS, timeout=60)
    return r.stdout.strip()


class ThreadsArg(unittest.TestCase):
    def test_threads_above_the_limit_are_clamped_not_refused(self):
        """5-6 Dec: "argument --threads: invalid choice: '8'" failed whole clip jobs. Any whole number now runs."""
        self.assertEqual(clipper.threads_arg("8"), 8)
        self.assertEqual(clipper.threads_arg(str(ss.MAX_THREADS + 50)), ss.MAX_THREADS)
        self.assertEqual(clipper.threads_arg("0"), 1)
        self.assertEqual(clipper.threads_arg("-3"), 1)
        with self.assertRaises(Exception):
            clipper.threads_arg("many")
        args = clipper.build_parser().parse_args(["detect", "--out", "o", "--recording", "x.mkv", "--threads", "999"])
        self.assertEqual(args.threads, ss.MAX_THREADS, "the parser itself clamps")


class HeavyLockWait(unittest.TestCase):
    def test_a_busy_lock_is_waited_for_then_taken(self):
        """29 Nov: the live review met the heavy job lock and its reels became "no detector hits". The detector pass now
        waits for the lock (saying so) instead of failing at once."""
        td = tempfile.mkdtemp(prefix="ujw-d531-")
        here = os.path.dirname(os.path.abspath(cc.__file__))
        stop = os.path.join(td, "stop")
        hold = ("import os,sys,time;sys.path.insert(0,sys.argv[1]);import clip_common as cc\n"
                "with cc.HeavyJobLock(sys.argv[2], job='holder'):\n print('HELD',flush=True)\n"
                " for _ in range(600):\n  time.sleep(0.05)\n  if os.path.exists(sys.argv[3]): break\n")
        p = subprocess.Popen([sys.executable, "-I", "-c", hold, here, td, stop], stdout=subprocess.PIPE, text=True, creationflags=FLAGS)
        try:
            self.assertEqual(p.stdout.readline().strip(), "HELD")
            with self.assertRaises(cc.ClipError):  # the old behaviour stays the default: no wait
                with cc.HeavyJobLock(td):
                    pass
            waits = []

            def on_wait():
                waits.append(1)
                if len(waits) == 2:
                    open(stop, "w").close()  # the other job ends while this one waits
            with cc.HeavyJobLock(td, wait_s=60, on_wait=on_wait, poll_s=0.2) as lk:
                self.assertTrue(lk.held)
            self.assertGreaterEqual(len(waits), 2, "it said it was waiting")
            # a wait has an end: still busy after it, the same plain error as before
            p.wait(timeout=60)
            p2 = subprocess.Popen([sys.executable, "-I", "-c", hold, here, td, stop + "2"], stdout=subprocess.PIPE, text=True,
                                  creationflags=FLAGS)
            try:
                self.assertEqual(p2.stdout.readline().strip(), "HELD")
                timeout_waits = []
                with self.assertRaises(cc.ClipError) as e:
                    with cc.HeavyJobLock(td, wait_s=0.5, poll_s=0.1, on_wait=lambda: timeout_waits.append(1)):
                        pass
                self.assertIn("another heavy clip job is running", str(e.exception))
                self.assertGreaterEqual(len(timeout_waits), 1, "waited before giving up")
                self.assertIsNone(p2.poll(), "gave up while the holder still held the lock")
            finally:
                open(stop + "2", "w").close()
                p2.wait(timeout=60)
                p2.stdout.close()
        finally:
            open(stop, "w").close()
            p.wait(timeout=60)
            p.stdout.close()
            shutil.rmtree(td, ignore_errors=True)


@unittest.skipUnless(FF and FP, "ffmpeg and ffprobe are needed")
class PixelFormatFallback(unittest.TestCase):
    def test_a_yuv444p_video_is_converted_to_420_in_place(self):
        """24 Nov: the long video came out yuv444p and was thrown away after a full render. The check failure that is
        only the pixel format is now fixed by one 4:2:0 encode (the clip maker's CPU encoder libopenh264, -threads 1
        here), in place, with a per-run work file. The yuv444p source is made with ffv1 (this ffmpeg has no libx264)."""
        td = tempfile.mkdtemp(prefix="ujw-d531-")
        try:
            src = os.path.join(td, "alpha-long.mkv")
            r = subprocess.run([FF, "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1",
                                "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:v", "ffv1", "-pix_fmt", "yuv444p",
                                "-c:a", "aac", "-threads", "1", "-shortest", src],
                               capture_output=True, text=True, creationflags=FLAGS, timeout=120)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(pix_fmt(src), "yuv444p")
            self.assertTrue(lv.only_pixel_format(["pixel format yuv444p (want yuv420p)"]))
            self.assertFalse(lv.only_pixel_format(["pixel format yuv444p (want yuv420p)", "no audio"]))
            self.assertFalse(lv.only_pixel_format([]))
            argv = lv.pixel_format_argv(FF, src, "out.mp4", threads=1)
            self.assertEqual(argv[argv.index("-threads") + 1], "1")
            self.assertEqual(argv[argv.index("-c:v") + 1], "libopenh264", "the CPU encoder every Ujwalam ffmpeg has")
            ok, why = lv.fix_pixel_format(FF, src, threads=1, timeout=120)
            self.assertTrue(ok, why)
            self.assertEqual(pix_fmt(src), "yuv420p")
            self.assertEqual([n for n in os.listdir(td) if n.endswith(".part")], [], "no work file left behind")
        finally:
            shutil.rmtree(td, ignore_errors=True)

    def test_a_failed_conversion_keeps_the_file_and_says_why(self):
        td = tempfile.mkdtemp(prefix="ujw-d531-")
        try:
            src = os.path.join(td, "alpha-long.mp4")
            with open(src, "wb") as f:
                f.write(b"not a video")
            seen = []

            class R:
                returncode = 1
                stderr = "Invalid data found when processing input"

            def run(argv, timeout=None):
                seen.append(argv[-1])
                return R()
            ok, why = lv.fix_pixel_format(FF, src, run=run)
            self.assertFalse(ok)
            self.assertIn("Invalid data", why)
            with open(src, "rb") as f:
                self.assertEqual(f.read(), b"not a video", "the file is left as it was")
            self.assertIn(str(os.getpid()), os.path.basename(seen[0]), "the work file is this process's own")
        finally:
            shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
