# SPDX-License-Identifier: GPL-3.0-or-later
"""D534 BeatDrop speed plan, part A: the brightness probes (LumaProbe) and footage scans (footage_luma,
footage_scanner) give the same values as before the change.

Synthetic fixture made here (no real footage): a 6 s 320x180 60 fps H.264 clip (libopenh264, 2 s keyframe gap as
the recordings) of lavfi testsrc2 with a white box flashing on and off, so the windows see real swings. The "old"
argv below is a frozen copy of the code before D534; the new code must return exactly its values on the CPU path, the
same from the scan cache (float32 .npy round trip), and the same with the H and V scans run side by side. With
UJWALAM_TEST_GPU=1 the CUDA path (NVDEC, frames repacked to yuv420p) is compared too (normal test runs never use the
GPU: frame_reader.default_gpu_ok). Needs numpy and ffmpeg with libopenh264 on PATH."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
CLIP = os.path.join(REPO, "services", "clip")
sys.path.insert(0, CLIP)

try:
    import numpy as np
except ImportError:
    np = None

HAVE_TOOLS = bool(shutil.which("ffmpeg"))
NOWIN = 0x08000000 if os.name == "nt" else 0
SAMPLE = {"width": 192, "height": 108}
GPU = os.environ.get("UJWALAM_TEST_GPU") == "1"


def write_clip(path, w=320, h=180, sec=6):
    src = (f"testsrc2=s={w}x{h}:r=60:d={sec},"
           f"drawbox=x=0:y=0:w={w // 2}:h={h // 2}:color=white:t=fill:enable='lt(mod(n,20),7)'")
    r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-threads", "1", "-f", "lavfi", "-i", src,
                        "-c:v", "libopenh264", "-g", "120", "-b:v", "2M", "-pix_fmt", "yuv420p", path],
                       capture_output=True, text=True, timeout=300, creationflags=NOWIN)
    if r.returncode != 0:
        raise RuntimeError(r.stderr[-400:])


def old_footage_argv(ffmpeg, recording, start, dur, sample, out_file, graph=None):
    """footage_luma's argv before D534 (frozen copy)."""
    w, h = int(sample["width"]), int(sample["height"])
    return ([ffmpeg, "-v", "error", "-nostdin", "-y", "-threads", "2", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}",
             "-i", recording, "-an", "-sn"]
            + (["-filter_complex", f"{graph};[vout]fps=60,scale={w}:{h}:flags=area[fs]", "-map", "[fs]"] if graph
               else ["-vf", f"fps=60,scale={w}:{h}:flags=area"])
            + ["-f", "rawvideo", "-pix_fmt", "rgb24", out_file])


def old_probe_argv(ffmpeg, recording, t, out):
    """LumaProbe.grid's argv before D534 (frozen copy, 16x9)."""
    return [ffmpeg, "-v", "error", "-nostdin", "-y", "-ss", f"{t:.3f}", "-i", recording, "-an", "-sn", "-frames:v",
            "1", "-vf", "scale=16:9:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", out]


def windows_of(raw, w, h):
    """footage_luma's window means (the code after the decode, unchanged by D534)."""
    import beatdrop  # noqa: PLC0415
    n = raw.size // (w * h * 3)
    lin = np.asarray(beatdrop._LIN, dtype=np.float32)[raw[: n * w * h * 3].reshape(n, h, w, 3)]
    lum = lin[..., 0] * 0.2126 + lin[..., 1] * 0.7152 + lin[..., 2] * 0.0722
    wins = [(0, 0, w, h)]
    ww, wh, sx, sy = max(1, round(w / 3)), max(1, round(h / 3)), max(1, round(w / 6)), max(1, round(h / 6))
    for y in range(0, h - wh + 1, sy):
        for x in range(0, w - ww + 1, sx):
            wins.append((x, y, ww, wh))
    return [lum[:, y:y + b, x:x + a].mean(axis=(1, 2)).tolist() for x, y, a, b in wins]


def run_raw(argv, out):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=300, creationflags=NOWIN)
    if r.returncode != 0:
        raise RuntimeError(r.stderr[-400:])
    raw = np.fromfile(out, dtype=np.uint8)
    os.remove(out)
    return raw


def max_diff(a, b):
    """Largest absolute difference between two lists of value lists (inf when the shapes differ)."""
    if len(a) != len(b) or any(len(x) != len(y) for x, y in zip(a, b)):
        return float("inf")
    return max((abs(p - q) for x, y in zip(a, b) for p, q in zip(x, y)), default=0.0)


@unittest.skipUnless(np is not None and HAVE_TOOLS, "numpy or ffmpeg missing")
class LumaSameValuesTests(unittest.TestCase):
    SPANS = [(0.0, 1.5), (1.25, 2.0), (3.333, 1.0), (4.9, 1.0)]
    PROBES = [0.0, 0.7, 1.9, 2.0, 3.4, 5.1]

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="ujw-bdspeed-")
        cls.rec = os.path.join(cls.tmp, "rec.mp4")
        cls.vrec = os.path.join(cls.tmp, "rec-v.mp4")
        write_clip(cls.rec)
        write_clip(cls.vrec, 180, 320)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _old_scan(self, rec, a, d, graph=None):
        out = os.path.join(self.tmp, "old.rgb")
        return windows_of(run_raw(old_footage_argv("ffmpeg", rec, a, d, SAMPLE, out, graph), out), 192, 108)

    def test_cpu_argv_is_the_old_argv(self):
        import beatdrop  # noqa: PLC0415
        for graph in (None, "[0:v]crop=100:180:0:0,scale=108:192:flags=lanczos,setsar=1[vout]"):
            self.assertEqual(beatdrop.footage_luma_argv("ffmpeg", "r.mkv", 1.5, 2.0, SAMPLE, "o.rgb", graph, "cpu"),
                             old_footage_argv("ffmpeg", "r.mkv", 1.5, 2.0, SAMPLE, "o.rgb", graph))
        cuda = beatdrop.footage_luma_argv("ffmpeg", "r.mkv", 1.5, 2.0, SAMPLE, "o.rgb",
                                          "[0:v]split=2[a][b];[a][b]hstack[vout]", "cuda")
        self.assertIn("-hwaccel", cuda)
        self.assertIn("[0:v]hwdownload,format=nv12,format=yuv420p,split=2[a][b]", " ".join(cuda))

    def test_footage_scan_same_values_cpu_and_from_the_cache(self):
        import beatdrop  # noqa: PLC0415
        wd = tempfile.mkdtemp(dir=self.tmp)
        scan = beatdrop.footage_scanner("ffmpeg", self.rec, wd, {"sample": SAMPLE}, None, decoders=("cpu",))
        for a, d in self.SPANS:
            old = self._old_scan(self.rec, a, d)
            self.assertGreater(len(old[0]), 0)
            self.assertEqual(max_diff(scan(a, d), old), 0.0, f"span {a} +{d}: decoded")
        self.assertEqual((scan.cache.hits, scan.cache.misses), (0, len(self.SPANS)))
        again = beatdrop.footage_scanner("ffmpeg", self.rec, wd, {"sample": SAMPLE}, None, decoders=("cpu",))
        for a, d in self.SPANS:  # a new scanner (a flash replan, a retake) reads the cache: the same floats
            self.assertEqual(max_diff(again(a, d), self._old_scan(self.rec, a, d)), 0.0, f"span {a} +{d}: cache")
        self.assertEqual(again.cache.hits, len(self.SPANS))

    def test_h_and_v_side_by_side_same_values(self):
        import beatdrop  # noqa: PLC0415
        from clip_render import layout_graph  # noqa: PLC0415
        lay = {"kind": "crop", "centerX": 0.5}
        vert = {"src": self.vrec, "layout": lay, "iw": 180, "ih": 320, "frame": {"width": 180, "height": 320}}
        g = layout_graph(lay, 180, 320, 180, 320)
        wd = tempfile.mkdtemp(dir=self.tmp)
        scan = beatdrop.footage_scanner("ffmpeg", self.rec, wd, {"sample": SAMPLE}, None, vert, decoders=("cpu",))
        a, d = self.SPANS[1]
        got = scan(a, d)
        self.assertEqual(len(got), 52)
        self.assertEqual(max_diff(got[:26], self._old_scan(self.rec, a, d)), 0.0, "H windows")
        self.assertEqual(max_diff(got[26:], self._old_scan(self.vrec, a, d, g)), 0.0, "V windows")

    def test_probe_same_grid(self):
        import beatdrop  # noqa: PLC0415
        wd = tempfile.mkdtemp(dir=self.tmp)
        probe = beatdrop.LumaProbe("ffmpeg", self.rec, wd, 10, decoders=("cpu",))
        for t in self.PROBES:
            out = os.path.join(self.tmp, "old-probe.rgb")
            fr = run_raw(old_probe_argv("ffmpeg", self.rec, round(t * 10) / 10, out), out)
            old = [round(0.2126 * beatdrop._LIN[fr[j]] + 0.7152 * beatdrop._LIN[fr[j + 1]]
                         + 0.0722 * beatdrop._LIN[fr[j + 2]], 4) for j in range(0, 16 * 9 * 3, 3)]
            self.assertEqual(probe.grid(t), old, f"probe at {t}")
        probe.save()
        again = beatdrop.LumaProbe("ffmpeg", self.rec, wd, 10, decoders=("cpu",))
        self.assertEqual(again.saved, len(self.PROBES))
        self.assertEqual(again.grid(self.PROBES[2]), probe.grid(self.PROBES[2]))
        self.assertEqual(again.probes, 0, "read from the cache, nothing decoded")

    def test_gpu_failure_goes_to_the_cpu(self):
        import beatdrop  # noqa: PLC0415
        from clip_common import run_tool  # noqa: PLC0415
        seen = []

        def run(argv):
            seen.append("-hwaccel" in argv)
            if "-hwaccel" in argv:
                return subprocess.CompletedProcess(argv, 1, "", "no CUDA device")
            return run_tool(argv, timeout=120)
        old = dict(beatdrop._GPU_STATE)
        try:
            out = os.path.join(self.tmp, "fb.rgb")
            r, dec = beatdrop._run_decoders(
                lambda d: beatdrop.footage_luma_argv("ffmpeg", self.rec, 0.0, 0.5, SAMPLE, out, None, d),
                ("cuda", "cpu"), run)
            self.assertEqual((r.returncode, dec, seen), (0, "cpu", [True, False]))
            self.assertIsNotNone(beatdrop._GPU_STATE["broken"])
            self.assertEqual(beatdrop.luma_decoders(), ("cpu",), "the rest of the job stays on the CPU")
        finally:
            beatdrop._GPU_STATE.update(old)
            if os.path.exists(os.path.join(self.tmp, "fb.rgb")):
                os.remove(os.path.join(self.tmp, "fb.rgb"))

    @unittest.skipUnless(GPU, "UJWALAM_TEST_GPU=1 compares the CUDA decode (off air, NVIDIA GPU)")
    def test_cuda_same_values(self):
        import beatdrop  # noqa: PLC0415
        wd = tempfile.mkdtemp(dir=self.tmp)
        scan = beatdrop.footage_scanner("ffmpeg", self.rec, wd, {"sample": SAMPLE}, None, decoders=("cuda",),
                                        cache=False)
        worst = 0.0
        for a, d in self.SPANS:
            worst = max(worst, max_diff(scan(a, d), self._old_scan(self.rec, a, d)))
        probe = beatdrop.LumaProbe("ffmpeg", self.rec, wd, 10, decoders=("cuda",))
        cpu = beatdrop.LumaProbe("ffmpeg", self.rec, tempfile.mkdtemp(dir=self.tmp), 10, decoders=("cpu",))
        for t in self.PROBES:
            worst = max(worst, max(abs(p - q) for p, q in zip(probe.grid(t), cpu.grid(t))))
        print(f"CUDA vs CPU: largest difference {worst}")
        self.assertLessEqual(worst, 1e-6)


if __name__ == "__main__":
    unittest.main()
