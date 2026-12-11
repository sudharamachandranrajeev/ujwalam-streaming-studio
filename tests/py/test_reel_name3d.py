# SPDX-License-Identifier: GPL-3.0-or-later
"""D514: 3D name looks for reels (services/clip/reel_name3d.py, blender/name3d.py, registry name-3d).

Synthetic fixtures made here (placeholder text "PLAYER" only, no real footage or names): hand-made RGBA "renders"
(text drawn with OpenCV on transparent), a stand-in for the Blender run, lavfi colour clips and test patterns.

Covers: the look data (pool, presets, limits, fonts), the seeded pick and its no-repeat, colour matching (palette from
pixels and from a clip, tint, weights), the fallback to the 2D name (no Blender, failing, over time, on air), the
composite timing (the name is on screen exactly from the 2D name's start to its end, entrance under 600 ms, exit under
400 ms, placed at the 2D anchor), the montage render's overlay input (loops and position), the flash measure of the
glitch look, the clipper wiring (switch, history) and one small CPU render per look when Blender is there (CI has
none: skipped). Needs numpy and OpenCV (the project venv); the video tests need ffmpeg with libopenh264 and node."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO, "services", "clip"))

try:
    import cv2
    import numpy as np
except ImportError:
    np = None

import clip_montage as mont  # noqa: E402
import reel_name3d as rn3  # noqa: E402
import reel_title as rti  # noqa: E402

NOWIN = 0x08000000 if os.name == "nt" else 0
HAVE_FFMPEG = bool(shutil.which("ffmpeg")) and bool(shutil.which("node"))
LOOKS = ("ice", "pink-chrome", "green-glass", "steel-blue", "holographic", "molten-orange", "glitch")
FRAME = {"width": 360, "height": 640}
SAFE = {"left": 0, "right": 0, "top": 0, "bottom": 0}
CFG = rn3.load_config()
ITEMS, NLAST = rn3.looks(CFG)
BY = {lid: p for lid, _, p in ITEMS}


def rec_for(style="kinetic", start=1.0, dur=2.0, text="PLAYER", frame=FRAME):
    r = rti.plan([{"start": 0.0, "end": start + dur + 3.0}], 0.0, rti.load_config(), text, frame, SAFE,
                 {"style": style, "durationSec": dur})
    r = dict(r, start=start, end=start + dur if style != "corner-tag" else r["end"])
    return r


def fake_render(d, job):
    """Writes job's frames like the Blender script: f_0001 .. f_<frames>.png, the text centred on transparent."""
    os.makedirs(d, exist_ok=True)
    w, h, n = int(job["width"]), int(job["height"]), int(job["frames"])
    for i in range(1, n + 1):
        img = np.zeros((h, w, 4), np.uint8)
        s = 0.6 + 0.4 * i / n
        sz = cv2.getTextSize(job["text"], cv2.FONT_HERSHEY_DUPLEX, s, 2)[0]
        cv2.putText(img, job["text"], ((w - sz[0]) // 2, (h + sz[1]) // 2), cv2.FONT_HERSHEY_DUPLEX, s,
                    (230, 240, 255, 255), 2)
        cv2.imwrite(os.path.join(d, f"f_{i:04d}.png"), img)


def fake_run(rc=0, writes=True, calls=None):
    def run(argv, cwd=None, timeout=None, stop=None, poll_sec=None, env=None):
        import json  # noqa: PLC0415
        if calls is not None:
            calls.append({"argv": argv, "env": env})
        if argv[-1].endswith(".json") and writes:
            with open(argv[-1], encoding="utf-8") as f:
                job = json.load(f)
            fake_render(job["out"], job)
        return subprocess.CompletedProcess(argv, rc, "", "boom" if rc else "")
    return run


class LookDataTests(unittest.TestCase):
    def test_pool_holds_the_seven_looks(self):
        self.assertEqual(sorted(BY), sorted(LOOKS))
        self.assertGreaterEqual(NLAST, 1)

    def test_each_look_keeps_the_rules(self):
        fonts = set()
        for lid, w, p in ITEMS:
            self.assertGreater(w, 0)
            self.assertLess(int(p["inMs"]), 600, lid)
            self.assertLess(int(p["outMs"]), 400, lid)
            self.assertTrue(os.path.isfile(os.path.join(rn3.FONTS_DIR, p["font"])), lid)
            fonts.add(p["font"])
            g = p.get("glitch")
            if g:
                self.assertLessEqual(float(g["burstsPerSec"]), 3, lid)
            job = rn3.job_for("PLAYER", p, {"w": 200, "h": 80, "textW": 150, "textH": 30}, CFG)
            self.assertEqual(job["frames"], job["entrance"]["inFrames"] + 1)
            self.assertLess(job["entrance"]["inFrames"] / job["fps"], 0.6)
        self.assertGreaterEqual(len(fonts), 4, "the looks use several of the bundled fonts")
        self.assertIsNotNone(BY["glitch"].get("glitch"), "glitch is the 2D effect over the 3D render")

    def test_every_preset_is_a_name3d_preset_with_similar_tags(self):
        import json  # noqa: PLC0415
        for lid in LOOKS:
            with open(os.path.join(REPO, "registry", "presets", f"name-3d-{lid}.json"), encoding="utf-8") as f:
                pr = json.load(f)
            self.assertEqual(pr["function"], "name-3d")
            self.assertEqual(len(pr["similar"]), len(LOOKS) - 1)

    def test_bad_limits_are_refused(self):
        bad = dict(CFG, limits=dict(CFG["limits"], entranceMs=900))
        d = tempfile.mkdtemp(prefix="ujw-n3d-")
        try:
            import json  # noqa: PLC0415
            p = os.path.join(d, "n.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump(bad, f)
            with self.assertRaises(Exception):
                rn3.load_config(p)
        finally:
            shutil.rmtree(d, ignore_errors=True)


GREY = {"hue": None, "accent": None, "share": 0.0}


class PickTests(unittest.TestCase):
    def test_same_seed_same_look(self):
        a = rn3.pick(ITEMS, GREY, ("reel", 7), [], NLAST, CFG)
        self.assertEqual(a, rn3.pick(ITEMS, GREY, ("reel", 7), [], NLAST, CFG))

    def test_no_repeat_of_the_last_n(self):
        recent = []
        for i in range(60):
            lid, _ = rn3.pick(ITEMS, GREY, ("reel", i), recent, NLAST, CFG)
            self.assertNotIn(lid, recent[-NLAST:])
            recent.append(lid)
        self.assertEqual(set(recent), set(LOOKS), "every look comes up")

    def test_all_recent_still_picks(self):
        lid, _ = rn3.pick(ITEMS, GREY, ("x",), list(LOOKS), len(LOOKS), CFG)
        self.assertIn(lid, LOOKS)

    def test_far_hues_weigh_more(self):
        green = {"hue": 120, "accent": None}
        w = {lid: rn3.weight_for(p, 1.0, green, rn3.tint_shift(p, green, CFG), CFG) for lid, _, p in ITEMS}
        self.assertGreater(w["pink-chrome"], w["ice"])
        self.assertGreater(w["pink-chrome"], 0.85)  # 155 degrees from green
        self.assertLess(w["ice"], w["green-glass"], "the tinted glass turns away from the green reel")
        c = Counter(rn3.pick(ITEMS, green, ("s", i), [], 0, CFG)[0] for i in range(700))
        self.assertGreater(c["pink-chrome"], c["ice"], c)
        grey = {lid: rn3.weight_for(p, 1.0, GREY, 0, CFG) for lid, _, p in ITEMS}
        self.assertEqual(set(grey.values()), {1.0}, "a grey reel: every look the same")


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class ColourTests(unittest.TestCase):
    def test_palette_from_pixels(self):
        px = np.zeros((1000, 3), np.float32)
        px[:, 0], px[:, 1], px[:, 2] = 118, 0.8, 0.7  # mostly green
        px[:300, 0] = 2  # a red accent
        px[:100, 1] = 0.05  # some grey
        p = rn3.palette_from_hsv(px, CFG)
        self.assertEqual((p["hue"], p["accent"]), (120, 0))
        g = np.zeros((500, 3), np.float32)
        g[:, 2] = 0.8
        self.assertIsNone(rn3.palette_from_hsv(g, CFG)["hue"], "grey reel: no hue")

    def test_tint_turns_away_from_the_reel(self):
        p = BY["green-glass"]
        s = rn3.tint_shift(p, {"hue": 120}, CFG)
        self.assertEqual(abs(s), float(p["maxShiftDeg"]))
        self.assertEqual(s % int(CFG["colour"]["hueStepDeg"]), 0, "whole steps: renders stay cached")
        q = rn3.tinted(p, s, glow_hue=0)
        self.assertNotEqual(q["baseColour"], p["baseColour"])
        self.assertEqual(rn3.tint_shift(BY["pink-chrome"], {"hue": 120}, CFG), 0, "a fixed look keeps its colours")
        self.assertEqual(rn3.tint_shift(p, GREY, CFG), 0)
        self.assertEqual(rn3._turn("#FF0000", 0, hue=120), "#00FF00")

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg not on PATH")
    def test_palette_from_a_clip(self):
        d = tempfile.mkdtemp(prefix="ujw-n3d-")
        try:
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x1E9E3C:s=320x180:r=30:d=6",
                            "-c:v", "libopenh264", "g.mp4"], cwd=d, check=True, creationflags=NOWIN, timeout=120)
            pieces = [{"start": 0.0, "end": 3.0}, {"start": 3.0, "end": 6.0}]
            pal = rn3.sample_palette("ffmpeg", os.path.join(d, "g.mp4"), pieces, 0.0, rec_for(), d, CFG)
            self.assertEqual(pal["hue"], 120, pal)
            self.assertEqual([x for x in os.listdir(d) if x.startswith("name3d-sample")], [], "samples removed")
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_reel_to_source_with_joins(self):
        ps = [{"start": 10.0, "end": 14.0}, {"start": 30.0, "end": 33.0}]
        self.assertEqual(rn3.reel_to_source(ps, 0.5, 1.0), (0, 11.0))
        self.assertEqual(rn3.reel_to_source(ps, 0.5, 4.0), (1, 30.5))


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class FallbackTests(unittest.TestCase):
    def setUp(self):
        rn3._DOWN["reason"] = None
        self.d = tempfile.mkdtemp(prefix="ujw-n3d-")
        self.exe = os.path.join(self.d, "blender.exe")
        with open(self.exe, "wb") as f:
            f.write(b"x")

    def tearDown(self):
        rn3._DOWN["reason"] = None
        shutil.rmtree(self.d, ignore_errors=True)

    def go(self, **kw):
        rec = rec_for()
        ttl = {"ass": "name.ass", "fontsdir": "title-fonts"}
        args = dict(safe=SAFE, seed_parts=("t",), frame=FRAME, data_dir=self.d, live=lambda: False, lock_dir=self.d,
                    exe_version=(self.exe, "Blender 9"), keep={"look": "ice", "shift": 0, "palette": {}})
        args.update(kw)
        return rn3.apply(self.d, rec, ttl, **args), rec, ttl

    def test_no_blender(self):
        out, rec, ttl = self.go(exe_version=(None, None))
        self.assertIs(out, ttl)
        self.assertEqual(rec["look3d"], {"fallback": "Blender not found"})
        out, rec, _ = self.go(run=fake_run())
        self.assertEqual(rec["look3d"]["fallback"], "Blender not found", "skipped for the rest of the run")

    def test_on_air_or_unknown(self):
        for state in (True, None):
            calls = []
            out, rec, ttl = self.go(live=lambda s=state: s, run=fake_run(calls=calls))
            self.assertIs(out, ttl)
            self.assertIn("on air", rec["look3d"]["fallback"])
            self.assertEqual(calls, [], "Blender never starts")

    def test_failing_and_slow_blender(self):
        out, rec, ttl = self.go(run=fake_run(rc=1))
        self.assertIs(out, ttl)
        self.assertIn("Blender failed", rec["look3d"]["fallback"])

        def slow(argv, **kw):
            raise subprocess.TimeoutExpired(argv, 90)
        out, rec, ttl = self.go(run=slow)
        self.assertIs(out, ttl)
        self.assertIn("longer than", rec["look3d"]["fallback"])
        calls = []
        out, rec, ttl = self.go(run=fake_run(calls=calls), keep={"look": "glitch", "shift": 0, "palette": {}})
        self.assertEqual(calls, [], "after one time-out Blender is skipped for the rest of the run")
        self.assertIn("rest of the run", rec["look3d"]["fallback"])

    # ---- D514 review H1: no error escapes apply (each one used to stop every later reel of the run)
    def test_blender_that_cannot_start(self):
        def popen_fails(argv, **kw):
            raise OSError(216, "not compatible with the version of Windows")
        out, rec, ttl = self.go(run=popen_fails)
        self.assertIs(out, ttl)
        self.assertIn("Blender could not run", rec["look3d"]["fallback"])
        calls = []
        self.go(run=fake_run(calls=calls), keep={"look": "glitch", "shift": 0, "palette": {}})
        self.assertEqual(calls, [], "skipped for the rest of the run")

    def test_version_of_a_file_that_is_not_a_program(self):
        import beatdrop_title3d as t3d  # noqa: PLC0415
        self.assertIsNone(t3d.blender_version(self.exe), "Popen's OSError is 'no version', not an exception")
        with mock.patch.dict(os.environ, {"UJWALAM_BLENDER": self.exe}):
            out, rec, ttl = self.go(exe_version=None)
        self.assertIs(out, ttl)
        self.assertIn("does not start", rec["look3d"]["fallback"])

    def test_palette_sample_that_times_out(self):
        calls = []

        def run(argv, cwd=None, timeout=None, **kw):
            calls.append(timeout)
            raise subprocess.TimeoutExpired(argv, timeout)
        out, rec, ttl = self.go(keep=None, ffmpeg="ffmpeg", src="s.mp4", pieces=[{"start": 0.0, "end": 8.0}], run=run,
                                exe_version=(None, None))
        self.assertIs(out, ttl)
        self.assertEqual(rec["look3d"]["fallback"], "Blender not found", "the pick went on without colours")
        self.assertEqual(len(calls), 1, "the first time-out ends the sampling")
        self.assertLessEqual(calls[0], rn3.SAMPLE_BUDGET)

    def test_cache_folder_not_writable(self):
        blocker = os.path.join(self.d, "file")
        with open(blocker, "w", encoding="utf-8") as f:
            f.write("x")
        out, rec, ttl = self.go(data_dir=blocker, run=fake_run())
        self.assertIs(out, ttl)
        self.assertIn("could not run", rec["look3d"]["fallback"])

    def test_compose_error_drops_the_cache_entry(self):
        with mock.patch.object(rn3, "compose", side_effect=cv2.error("bad frame")):
            out, rec, ttl = self.go(run=fake_run())
        self.assertIs(out, ttl)
        self.assertIn("compose failed", rec["look3d"]["fallback"])
        root = os.path.join(self.d, rn3.CACHE_SUB)
        self.assertEqual(os.listdir(root), [], "a broken entry does not stick in the cache")

    def test_png_not_written(self):
        self.go(run=fake_run())  # rendered into the cache first: the stand-in render writes with cv2 too
        with mock.patch.object(cv2, "imwrite", return_value=False):
            out, rec, ttl = self.go(run=fake_run())
        self.assertIs(out, ttl)
        self.assertIn("could not write", rec["look3d"]["fallback"])

    def test_bad_data_and_any_other_error(self):
        for target, err in (("job_for", rn3.ClipError("bad look data")), ("box_for", RuntimeError("x")),
                            ("blender", rn3.ClipError("beatdrop.json not readable"))):
            rn3._DOWN["reason"] = None
            with mock.patch.object(rn3, target, side_effect=err):
                out, rec, ttl = self.go(run=fake_run(), exe_version=None if target == "blender" else (self.exe, "B 9"))
            self.assertIs(out, ttl, target)
            self.assertIn("3D name failed", rec["look3d"]["fallback"], target)

    # ---- D514 review M2: a new render takes the heavy-job lock without waiting
    def test_busy_heavy_job_lock(self):
        import clip_common as cc  # noqa: PLC0415
        calls = []
        with cc.HeavyJobLock(self.d, job="detector-pass"):
            out, rec, ttl = self.go(run=fake_run(calls=calls))
        self.assertIs(out, ttl)
        self.assertTrue(rec["look3d"]["fallback"].startswith("busy"), rec["look3d"])
        self.assertIn("detector-pass", rec["look3d"]["fallback"])
        self.assertEqual(calls, [], "Blender never starts while another heavy job runs")
        self.go(run=fake_run(calls=calls))  # free: rendered (the lock is let go after it)
        self.assertEqual(len(calls), 1)
        with cc.HeavyJobLock(self.d, job="detector-pass"):
            out, rec, _ = self.go(run=fake_run(calls=calls))
        self.assertTrue(rec["look3d"]["cached"], "a name from the cache needs no lock")
        with cc.HeavyJobLock(self.d) as lk:
            self.assertTrue(lk.held, "the render let the lock go")

    def test_cache_without_a_data_folder_is_shared_by_the_run(self):
        a, b = os.path.join(self.d, "run", "clips", "r1"), os.path.join(self.d, "run", "clips", "r2")
        for w in (a, b):
            os.makedirs(w)
        calls = []
        for w in (a, b):
            rec = rec_for()
            rn3.apply(w, rec, {"ass": "x"}, safe=SAFE, seed_parts=("t",), frame=FRAME, data_dir=None, live=lambda: False,
                      lock_dir=self.d, exe_version=(self.exe, "B 9"), keep={"look": "ice", "shift": 0, "palette": {}},
                      run=fake_run(calls=calls))
        self.assertEqual(len(calls), 1, "the second reel of the run takes the name from the shared cache")
        self.assertTrue(os.path.isdir(os.path.join(self.d, "run", "clips", rn3.CACHE_DIR)))
        self.assertFalse(os.path.isdir(os.path.join(a, rn3.CACHE_DIR)))

    def test_renders_with_gpu_hidden_then_cache(self):
        calls = []
        out, rec, _ = self.go(run=fake_run(calls=calls))
        self.assertNotIn("ass", out)
        self.assertEqual(rec["look3d"]["look"], "ice")
        self.assertFalse(rec["look3d"]["cached"])
        env = calls[0]["env"]
        self.assertEqual(env["CUDA_VISIBLE_DEVICES"], "-1")
        self.assertEqual(env["OIDN_DEVICE_CUDA"], "0")
        self.assertNotEqual(os.environ.get("CUDA_VISIBLE_DEVICES"), "-1", "only the child's environment hides the GPU")
        self.assertIn(rn3.SCRIPT, calls[0]["argv"])
        out2, rec2, _ = self.go(run=fake_run(calls=calls))
        self.assertTrue(rec2["look3d"]["cached"])
        self.assertEqual(len(calls), 1, "the second reel with the same name and look renders nothing")


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class CompositeTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ujw-n3d-")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def comp(self, lid, rec):
        p = BY[lid]
        box = rn3.box_for(rec, CFG, SAFE)
        job = rn3.job_for(rec["text"], p, box, CFG)
        rd = os.path.join(self.d, "render")
        shutil.rmtree(rd, ignore_errors=True)
        fake_render(rd, job)
        return rn3.compose(self.d, rd, job["frames"], rec, p, box, CFG, ("t",), FRAME), p, box

    def test_same_times_as_the_2d_name(self):
        for style in ("kinetic", "lower-third", "corner-tag"):
            rec = rec_for(style)
            ov, p, box = self.comp("ice", rec)
            self.assertEqual(ov["overlayFrom"], round(rec["start"] * 60))
            n_png = len(os.listdir(os.path.join(self.d, rti.NAME3D_DIR)))
            total = n_png + sum(n for _, n in ov["overlayLoops"])
            self.assertEqual(total, round((rec["end"] - rec["start"]) * 60), style)
            self.assertLess(ov["plan"]["inFrames"] / 60, 0.6)
            self.assertLess(ov["plan"]["outFrames"] / 60, 0.4)
            self.assertLess(n_png, 80, "a held name is one PNG, looped")
            last = cv2.imread(os.path.join(self.d, rti.NAME3D_DIR, rn3.COMP_PATTERN % (n_png - 1)), cv2.IMREAD_UNCHANGED)
            self.assertEqual(int(last[:, :, 3].max()), 0, "gone by the last frame")

    def test_placed_at_the_2d_anchor_inside_the_frame(self):
        rec = rec_for("lower-third")
        ov, _, _ = self.comp("steel-blue", rec)
        rest = self._rest(ov)
        x, y, w, h = cv2.boundingRect((rest[:, :, 3] > 5).astype(np.uint8))
        x0, y1 = ov["overlayX"] + x, ov["overlayY"] + y + h
        self.assertGreaterEqual(x0, 0)
        self.assertLessEqual(x0 + w, FRAME["width"])
        self.assertAlmostEqual(x0, rec["x"], delta=max(6, 0.15 * w), msg="left edge on the anchor (align 1)")
        self.assertAlmostEqual(y1, rec["y"], delta=max(6, 0.3 * h), msg="bottom on the anchor")

    def _rest(self, ov):
        i = len(os.listdir(os.path.join(self.d, rti.NAME3D_DIR))) - ov["plan"]["outFrames"] - 1
        return cv2.imread(os.path.join(self.d, rti.NAME3D_DIR, rn3.COMP_PATTERN % i), cv2.IMREAD_UNCHANGED)

    def test_corner_tag_dims_and_glitch_bursts(self):
        rec = rec_for("corner-tag", start=0.0)
        keys, info = rn3.frame_plan(rec, BY["ice"], CFG, 15)
        ops = [k[-1] for k in keys if k[0] == "hold"]
        self.assertAlmostEqual(min(ops), CFG["styles"]["corner-tag"]["dimTo"], places=2)
        keys, info = rn3.frame_plan(rec_for(), BY["glitch"], CFG, 13)
        g = BY["glitch"]["glitch"]
        starts = [i for i, k in enumerate(keys) if k[0] == "g" and (i == 0 or keys[i - 1][0] != "g")]
        self.assertGreaterEqual(len(starts), 2)
        for a, b in zip(starts, starts[1:]):
            self.assertGreaterEqual(b - a, 60 / float(g["burstsPerSec"]) - 1, "bursts at most burstsPerSec")

    def test_render_argv_overlay(self):
        t = {"overlay": "name3d-comp/n_%05d.png", "overlayFrom": 60, "overlayX": 12, "overlayY": 300,
             "overlayLoops": [[3, 10], [9, 2]]}
        ps = [{"start": 1.0, "end": 5.0, "kills": 0}]
        g = mont.render_argv("ffmpeg", "s.mp4", ps, FRAME, [], [], 80, "o.mp4", title=t)
        g = g[g.index("-filter_complex") + 1]
        self.assertIn("loop=loop=2:size=1:start=9,loop=loop=10:size=1:start=3,setpts=N/(60*TB)+60/(60*TB)[t3d]", g)
        self.assertIn("overlay=x=12:y=300:eof_action=pass", g)
        self.assertEqual(mont.overlay_at({"overlay": "x"}), "", "the BeatDrop title keeps its full-frame overlay")

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg / node not on PATH")
    def test_on_screen_frames_and_glitch_flash_measure(self):
        """The glitch look over black (the hardest case for the flash measure): composited, overlaid by the montage
        render's own filter, measured with the fx test analyser; the name shows exactly from start to end."""
        import beatdrop as bd  # noqa: PLC0415
        rec = rec_for("kinetic", start=1.0, dur=2.5)
        ov, _, _ = self.comp("glitch", rec)
        flt = (f"[1:v]{mont.overlay_input_filter(ov)}[t];[0:v][t]overlay={mont.overlay_at(ov)}eof_action=pass:"
               f"format=auto,format=yuv420p[v]")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"color=c=black:s={FRAME['width']}x{FRAME['height']}:r=60:d=5", "-framerate", "60",
                        "-start_number", "0", "-i", ov["overlay"], "-filter_complex", flt, "-map", "[v]",
                        "-c:v", "libopenh264", "-b:v", "6M", "out.mp4"], cwd=self.d, check=True, creationflags=NOWIN,
                       timeout=300)
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", "out.mp4", "-vf", "scale=90:160,format=gray", "-f",
                              "rawvideo", "-"], cwd=self.d, check=True, capture_output=True, creationflags=NOWIN,
                             timeout=120).stdout
        fr = np.frombuffer(raw, np.uint8).reshape(-1, 160, 90)
        lit = [i for i in range(len(fr)) if fr[i].max() > 40]
        a, b = ov["overlayFrom"], ov["overlayFrom"] + ov["overlayFrames"]
        self.assertEqual(lit[0], a, "on screen from the 2D name's start")
        self.assertLessEqual(lit[-1], b - 1, "gone by the 2D name's end")
        self.assertGreaterEqual(lit[-1], b - ov["plan"]["outFrames"], "shown until its exit")
        res = bd.measure_flash(os.path.join(self.d, "out.mp4"), {"width": 180, "height": 320}, fps=60)
        self.assertTrue(res["pass"], res)
        self.assertLessEqual(res["peakFlashesPerSecond"], 3, res)


@unittest.skipIf(np is None, "numpy / OpenCV not installed")
class WiringTests(unittest.TestCase):
    def test_switch_and_history(self):
        import clipper  # noqa: PLC0415
        d = tempfile.mkdtemp(prefix="ujw-n3d-")
        try:
            ps = [{"start": 1.0, "end": 4.0, "teaser": True}, {"start": 5.0, "end": 9.0}]
            name = {"position": "auto", "colour": "theme", "sizePct": 100, "durationSec": 2.0}
            ex = {"title": rti.load_config(), "tbrand": "PLAYER", "safe": SAFE,
                  "look": {"look": {"name": dict(name)}, "history": {"name3d": ["ice"]}, "dataDir": d}}
            pk = {"name": "kinetic", "variant": "scale-punch", "seed": 5}

            def fake_apply(wd, rec, ttl, **kw):
                rec["look3d"] = {"look": "glitch"}
                fake_apply.kw = kw
                return {"overlay": "x", "overlayFrom": 0}
            with mock.patch.object(clipper.rn3, "apply", side_effect=fake_apply) as ap:
                ttl, rec = clipper._title(d, ps, 0.0, FRAME, ex, pk, ffmpeg="ffmpeg", src="s.mp4", seed=("r1",))
                self.assertEqual(ttl["overlay"], "x")
                self.assertEqual(fake_apply.kw["recent"], ["ice"])
                self.assertEqual(fake_apply.kw["seed_parts"], ("r1", 5))
                ex["look"]["look"]["name"]["looks3d"] = False
                ttl2, _ = clipper._title(d, ps, 0.0, FRAME, ex, pk)
                self.assertIn("ass", ttl2, "switch off: the 2D name")
                self.assertEqual(ap.call_count, 1)
            import clip_look as look  # noqa: PLC0415
            lcfg = look.load_config()
            ex["look"]["cfg"] = lcfg
            clipper._look_remember(ex, pk, title=rec)
            self.assertEqual(look.load_history(d)["name3d"], ["ice", "glitch"])
            rti.cleanup(d)
            # D514 review H1: even an error out of apply itself leaves the 2D name and the run going
            ex["look"]["look"]["name"]["looks3d"] = True
            with mock.patch.object(clipper.rn3, "apply", side_effect=RuntimeError("boom")):
                ttl3, rec3 = clipper._title(d, ps, 0.0, FRAME, ex, pk, ffmpeg="ffmpeg", src="s.mp4", seed=("r1",))
            self.assertIn("ass", ttl3)
            self.assertIn("RuntimeError", rec3["look3d"]["fallback"])
            rti.cleanup(d)
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_recaption_keeps_the_look_switch_and_seed(self):
        """D514 review M1 + low: recaption obeys the switch, uses the first render's seed, keeps the look after a
        fallback."""
        import clipper  # noqa: PLC0415
        kept = {"look": "glitch", "shift": 30, "glowHue": 0, "palette": {"hue": 120}}

        def row():
            return {"title": {"text": "PLAYER", "look3d": dict(kept)}, "look": {"seed": 77}}
        seen = {}

        def ok(wd, rec, ttl, **kw):
            seen.update(kw)
            rec["look3d"] = {"look": kw["keep"]["look"], "cached": True}
            return {"overlay": "x"}

        def falls(wd, rec, ttl, **kw):
            rec["look3d"] = {"fallback": "on air"}
            return ttl
        ttl = {"ass": "name.ass"}
        with mock.patch.object(clipper, "_looks3d_on", return_value=True):
            r = row()
            with mock.patch.object(clipper.rn3, "apply", side_effect=ok):
                out = clipper._recaption_name3d("wd", {}, ttl, r, "c7", SAFE, FRAME, "dd")
            self.assertEqual(out, {"overlay": "x"})
            self.assertEqual(seen["seed_parts"], ("c7", 77), "the first render's seed: (reel id, look seed)")
            self.assertEqual(r["title"]["look3d"]["look"], "glitch")
            for fake in (falls, OSError("x")):
                r = row()
                with mock.patch.object(clipper.rn3, "apply", side_effect=fake):
                    out = clipper._recaption_name3d("wd", {}, ttl, r, "c7", SAFE, FRAME, "dd")
                self.assertIs(out, ttl)
                lk = r["title"]["look3d"]
                self.assertEqual((lk["look"], lk["shift"]), ("glitch", 30), "the stored look stays for next time")
                self.assertTrue(lk["fallback"])
        with mock.patch.object(clipper, "_looks3d_on", return_value=False), \
                mock.patch.object(clipper.rn3, "apply") as ap:
            r = row()
            out = clipper._recaption_name3d("wd", {}, ttl, r, "c7", SAFE, FRAME, "dd")
            self.assertIs(out, ttl)
            ap.assert_not_called()
            self.assertEqual(r["title"]["look3d"]["look"], "glitch")
            self.assertIn("switched off", r["title"]["look3d"]["fallback"])
        r = {"title": {"text": "PLAYER"}}
        with mock.patch.object(clipper.rn3, "apply") as ap:
            self.assertIs(clipper._recaption_name3d("wd", {}, ttl, r, "c7", SAFE, FRAME, "dd"), ttl)
            ap.assert_not_called()

    def test_looks3d_switch_read_from_settings(self):
        import json  # noqa: PLC0415
        import clipper  # noqa: PLC0415
        d = tempfile.mkdtemp(prefix="ujw-n3d-")
        try:
            with mock.patch.object(clipper.look, "on", return_value=True):
                self.assertTrue(clipper._looks3d_on(d), "on by default")
                with open(os.path.join(d, clipper.look.SETTINGS_FILE), "w", encoding="utf-8") as f:
                    json.dump({"clips": {"look": {"name": {"looks3d": False}}}}, f)
                self.assertFalse(clipper._looks3d_on(d))
            with mock.patch.object(clipper.look, "on", return_value=False):
                self.assertFalse(clipper._looks3d_on(d), "the clip look off: the flat name")
        finally:
            shutil.rmtree(d, ignore_errors=True)


def _blender():
    try:
        exe, ver = rn3.blender()
    except Exception:  # noqa: BLE001
        return None
    return (exe, ver) if exe and ver else None


@unittest.skipIf(np is None or _blender() is None, "Blender not installed (CI has none)")
class RealBlenderTests(unittest.TestCase):
    """One small CPU render per look (placeholder text; small frame, few samples). Off air only."""

    def test_each_look_renders_on_the_cpu(self):
        from clip_common import on_air  # noqa: PLC0415
        if on_air() is not False:
            self.skipTest("the studio is on air (or its state is unknown): no Blender run")
        exe_ver = _blender()
        d = tempfile.mkdtemp(prefix="ujw-n3d-real-")
        cfg = dict(CFG, render=dict(CFG["render"], renderFps=10))
        small = {"width": 270, "height": 480}
        try:
            for lid in LOOKS:
                rn3._DOWN["reason"] = None
                rec = rec_for("kinetic", frame=small)
                rec_ttl = {"ass": "name.ass"}
                out = rn3.apply(d, rec, rec_ttl, safe=SAFE, seed_parts=("real",), frame=small, data_dir=d,
                                keep={"look": lid, "shift": 0, "palette": {}}, cfg=cfg, live=lambda: False,
                                exe_version=exe_ver, lock_dir=d)
                self.assertNotIn("fallback", rec["look3d"], (lid, rec["look3d"]))
                self.assertEqual(rec["look3d"]["engine"], "cycles-cpu")
                rest = cv2.imread(os.path.join(d, rti.NAME3D_DIR, rn3.COMP_PATTERN % (
                    rec["look3d"]["pngs"] - rec["look3d"]["plan"]["outFrames"] - 1)), cv2.IMREAD_UNCHANGED)
                self.assertGreater(int((rest[:, :, 3] > 128).sum()), 300, f"{lid}: text drawn")
                self.assertEqual(int(rest[0, 0, 3]), 0, f"{lid}: transparent round the text")
                self.assertIn("overlayLoops", out)
        finally:
            rn3._DOWN["reason"] = None
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
