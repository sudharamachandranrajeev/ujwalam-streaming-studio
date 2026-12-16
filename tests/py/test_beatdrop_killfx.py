# SPDX-License-Identifier: GPL-3.0-or-later
"""D479: BeatDrop kill particles and smoke (services/clip/beatdrop_killfx.py, blender/killfx.py).

Synthetic fixtures made here only (the planner fixtures of test_beatdrop, hand-made RGBA frames, a stand-in for the
Blender run, a tiny colour clip made with ffmpeg lavfi); no real footage, no labels.

Covers: the registry functions and presets (defaults, safe ranges, the data file's choice), the planner (sparks on
every on-beat kill, smoke on the drop and every second kill, alternating sides, never on a gunshot; off by the
Settings switch; retakes drop and re-add them), the job file (pure data), the cache key, the Blender run (rendered
once, then from the cache), the fallback (Blender missing, failing, over its time limit -> the 2D version; that failing
-> skipped; the clip still renders), on air (OnAir), the flash guard (window swing, opacity lowered), the placement in
H and V, the montage render's sprite inputs (laid over from their frame, nothing before) and one small real Blender
render (skipped when Blender is not there: CI has none).
Needs numpy and OpenCV (the project venv); the render test needs ffmpeg with libopenh264."""

import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
CLIP = os.path.join(REPO, "services", "clip")
sys.path.insert(0, CLIP)

try:
    import cv2
    import numpy as np
except ImportError:
    np = None

NOWIN = 0x08000000 if os.name == "nt" else 0
HAVE_FFMPEG = bool(shutil.which("ffmpeg"))
H_FRAME = {"width": 1920, "height": 1080}
V_FRAME = {"width": 1080, "height": 1920}


def _mods():
    import beatdrop  # noqa: PLC0415
    import beatdrop_fx as bfx  # noqa: PLC0415
    import beatdrop_killfx as kfx  # noqa: PLC0415
    return beatdrop, bfx, kfx


def _params(fn, small=True):
    _, bfx, _ = _mods()
    pid = {"kill-particles": "kill-particles-sparks-subtle", "kill-smoke": "kill-smoke-wisp-subtle"}[fn]
    p = bfx.params_for(fn, preset_id=pid)
    if small:  # tests: a short, small sequence
        p = dict(p, durationMs=250 if fn == "kill-particles" else 600, sizeOfShort=0.12 if fn == "kill-particles" else 0.15)
    return p


def _plan(effects, total=4.0):
    return {"fps": 60, "total": total, "effects": effects, "log": []}


def fake_run(calls=None, rc=0, write=True):
    """A stand-in for clip_common.run_tool: reads the job file and writes a soft grey dot per frame."""
    def run(argv, cwd=None, timeout=None, stop=None, poll_sec=None):
        if calls is not None:
            calls.append(argv)
        with open(argv[-1], encoding="utf-8") as fh:
            doc = json.load(fh)
        for job in doc["jobs"] if "jobs" in doc else [doc]:  # D534: one job or a shared run of many
            if write:
                s = int(job["size"])
                for i in range(1, int(job["frames"]) + 1):
                    a = np.zeros((s, s, 4), np.uint8)
                    cv2.circle(a, (s // 2, s // 2), max(2, s // 10), (180, 180, 180, 200), -1)
                    cv2.imwrite(os.path.join(job["out"], f"f_{i:04d}.png"), a)
                with open(os.path.join(job["out"], "rendered.json"), "w", encoding="utf-8") as fh:
                    fh.write("{}")
        return subprocess.CompletedProcess(argv, rc, "", "boom" if rc else "")
    return run


class RegistryTests(unittest.TestCase):
    def test_functions_presets_and_data_file(self):
        bd, bfx, kfx = _mods()
        cfg = bd.load_config()
        self.assertEqual(cfg["effects"]["kill-particles"], "kill-particles-sparks-subtle")
        self.assertEqual(cfg["effects"]["kill-smoke"], "kill-smoke-wisp-subtle")
        self.assertEqual(cfg["effects"]["shot-shake"], "shot-shake-tight", "the shake is unchanged")
        self.assertTrue(cfg["killFx"]["on"], "requested features ship on")
        for fn in kfx.FUNCTIONS:
            m = bfx.manifest(fn)
            self.assertEqual(m["flashesPerSec"], 0)
            self.assertEqual(sorted(m["canvases"]), ["H", "V"])
            pr = bfx.preset(cfg["effects"][fn])
            self.assertEqual(pr["tags"]["intensity"], "low", "the default is the subtle one")
            self.assertEqual(pr["tags"]["flashes"], "none")
            self.assertTrue(pr["similar"])
            p = bfx.params_for(fn, {"opacity": 5.0}, preset_id=cfg["effects"][fn])
            self.assertLessEqual(p["opacity"], m["params"]["safeRanges"]["opacity"][1], "clamped to the safe range")
        self.assertLessEqual(bfx.params_for("kill-smoke", preset_id="kill-smoke-wisp-subtle")["opacity"], 0.5,
                             "smoke stays low opacity")

    def test_flag_is_a_setting_on_by_default(self):
        with open(os.path.join(REPO, "data", "flags.json"), encoding="utf-8") as fh:
            f = next(x for x in json.load(fh)["flags"] if x["id"] == "beatdrop-kill-fx")
        self.assertTrue(f["default"])
        self.assertTrue(f["setting"])


class PlannerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from test_beatdrop import moments_doc, smap_fixture  # noqa: PLC0415
        cls.moments_doc, cls.smap = staticmethod(moments_doc), staticmethod(smap_fixture)

    def _plan(self, cfg):
        bd, _, _ = _mods()
        return bd.plan(self.moments_doc(), self.smap(), cfg, max_sec=60)

    def test_sparks_on_kills_smoke_on_drop_and_every_second(self):
        bd, _, _ = _mods()
        pl = self._plan(bd.load_config())
        kills = [p["anchor"]["outT"] for p in pl["pieces"]
                 if p.get("anchor") and p["anchor"]["onBeat"] and p["anchor"]["kind"] == "kill"]
        self.assertGreaterEqual(len(kills), 2)
        parts = [e for e in pl["effects"] if e["fn"] == "kill-particles"]
        smoke = [e for e in pl["effects"] if e["fn"] == "kill-smoke"]
        self.assertEqual(sorted(e["at"] for e in parts), sorted(kills), "sparks on every on-beat kill, nowhere else")
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")["anchor"]["outT"]
        self.assertIn(drop, [e["at"] for e in smoke], "smoke on the drop")
        self.assertLess(len(smoke), len(parts), "smoke only on some kills")
        self.assertTrue(set(e["at"] for e in smoke) <= set(kills))
        if len(smoke) >= 3:
            self.assertEqual(len({e["side"] for e in smoke}), 2, "alternating sides")
        for e in parts + smoke:
            self.assertIn("variant", e)

    def test_off_by_switch_or_data(self):
        bd, _, _ = _mods()
        cfg = bd.load_config()
        off = dict(cfg, killFx=dict(cfg["killFx"], on=False))
        pl = self._plan(off)
        self.assertFalse([e for e in pl["effects"] if e["fn"] in ("kill-particles", "kill-smoke")])
        self.assertTrue([e for e in pl["effects"] if e["fn"] == "shot-shake"], "the shake stays")
        tmp = tempfile.mkdtemp(prefix="ujw-kfxs-")
        try:
            self.assertTrue(bd.with_kill_fx(cfg, tmp)["killFx"]["on"], "absent setting: on")
            with open(os.path.join(tmp, "settings.json"), "w", encoding="utf-8") as fh:
                json.dump({"features": {"beatdrop-kill-fx": False}}, fh)
            c2 = bd.with_kill_fx(cfg, tmp)
            self.assertFalse(c2["killFx"]["on"], "Settings > Clips switch off")
            self.assertIs(bd.with_kill_fx(c2, tmp), c2, "applied once")
            self.assertFalse(bd.with_kill_fx(off, None)["killFx"]["on"], "the data file can switch it off")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_retake_drop_fx_removes_them(self):
        bd, _, _ = _mods()
        pl = self._plan(bd.load_config())
        p = next(x for x in pl["pieces"] if x["part"] == "drop")
        left = bd._drop_fx(pl["effects"], p, pl["fps"])
        at = p["anchor"]["outT"]
        self.assertFalse([e for e in left if e["fn"] in ("kill-particles", "kill-smoke") and e["at"] == at])

    def test_graph_ignores_them(self):
        _, bfx, _ = _mods()
        e = [{"fn": "kill-particles", "at": 1.0, "params": _params("kill-particles")}]
        self.assertIsNone(bfx.graph(e, H_FRAME), "drawn as sprites, not in the effects graph")


class JobTests(unittest.TestCase):
    def test_job_is_data(self):
        _, _, kfx = _mods()
        p = _params("kill-particles", small=False)
        size = kfx.box_px(p, H_FRAME)
        self.assertEqual(size, kfx.box_px(p, V_FRAME), "H and V share the render")
        self.assertEqual(size % 2, 0)
        j = kfx.job_for("kill-particles", p, size, variant=1)
        self.assertEqual(j["kind"], "particles")
        self.assertEqual(j["frames"], 27)
        self.assertEqual(len(j["particles"]["colour"]), 3)
        self.assertLess(j["particles"]["colour"][2], 0.05, "linear colour")
        json.dumps(j)
        self.assertNotEqual(j["seed"], kfx.job_for("kill-particles", p, size, variant=2)["seed"])
        s = kfx.job_for("kill-smoke", _params("kill-smoke", small=False), size)
        self.assertEqual(s["kind"], "smoke")
        self.assertIn("volumeSamples", s["smoke"])
        with self.assertRaises(Exception):
            kfx.job_for("shot-shake", p, size)

    def test_cache_key(self):
        _, _, kfx = _mods()
        j = kfx.job_for("kill-smoke", _params("kill-smoke"), 64)
        k = kfx.cache_key(j, "Blender 5.3.0")
        self.assertEqual(k, kfx.cache_key(dict(j, out="x", threads=2), "Blender 5.3.0"))
        self.assertNotEqual(k, kfx.cache_key(j, "Blender 5.4.0"))
        self.assertNotEqual(k, kfx.cache_key(dict(j, seed=1), "Blender 5.3.0"))


@unittest.skipIf(np is None, "numpy / OpenCV not available")
class PrepareTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-kfx-")
        bd, _, _ = _mods()
        self.cfg = bd.load_config()
        self.exe = os.path.join(self.tmp, "blender.exe")
        with open(self.exe, "w", encoding="utf-8") as fh:
            fh.write("stand-in")
        _, _, kfx = _mods()
        self.st = dict(kfx.settings(self.cfg), exe=self.exe)  # before any patch of kfx.settings

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _effects(self):
        return [{"fn": "kill-particles", "at": 1.0, "params": _params("kill-particles"), "variant": 1},
                {"fn": "kill-smoke", "at": 1.0, "params": _params("kill-smoke"), "variant": 0, "side": -1},
                {"fn": "kill-particles", "at": 2.5, "params": _params("kill-particles"), "variant": 4}]

    def _st(self):
        return dict(self.st)

    def test_blender_render_then_cache(self):
        _, _, kfx = _mods()
        calls = []
        with mock.patch.object(kfx, "settings", lambda cfg: self._st()):
            sp, log = kfx.prepare(self.tmp, _plan(self._effects()), H_FRAME, self.cfg, run=fake_run(calls),
                                  version="Blender 5.3.0")
            self.assertEqual(len(calls), 1, "D534: one Blender run for the cut")
            self.assertFalse(os.path.exists(calls[0][-1]), "the batch job file is removed after the run")
            self.assertTrue(any("2 sequence(s) rendered in one Blender run" in x for x in log),
                            "variants 1 and 4 of 3 are the same render; one smoke")
            self.assertEqual(len(sp), 3)
            self.assertEqual([s["from"] for s in sp], [60, 60, 150])
            self.assertTrue(all(s["pattern"].startswith(kfx.CACHE_DIR + "/") for s in sp))
            self.assertTrue(any("rendered in Blender" in x for x in log), log)
            for s in sp:
                self.assertTrue(os.path.isfile(os.path.join(self.tmp, s["pattern"] % 1)))
            calls.clear()
            sp2, log2 = kfx.prepare(self.tmp, _plan(self._effects()), V_FRAME, self.cfg, run=fake_run(calls),
                                    version="Blender 5.3.0")
            self.assertEqual(calls, [], "the V cut and retakes reuse the renders")
            self.assertTrue(all("from the cache" in x for x in log2 if "variant" in x), log2)
            self.assertNotEqual(sp[0]["x"], sp2[0]["x"], "placed for the V frame")

    def test_shared_cache_outside_the_job_folder(self):
        """D534: with a data folder the sequences live in <data>/clips/cache/beatdrop-killfx, shared by every run;
        the sprite pattern is then absolute (the render runs in the job folder)."""
        _, _, kfx = _mods()
        import beatdrop_title3d as t3d  # noqa: PLC0415
        shared = os.path.join(self.tmp, "data", "clips", "cache")
        cfg = dict(self.cfg, **{t3d.SHARED_KEY: shared})
        st = dict(kfx.settings(cfg), exe=self.exe)
        calls = []
        with mock.patch.object(kfx, "settings", lambda c: st):
            for run_no in range(2):
                wd = os.path.join(self.tmp, f"job{run_no}")
                os.makedirs(wd)
                sp, log = kfx.prepare(wd, _plan(self._effects()), H_FRAME, cfg, run=fake_run(calls),
                                      version="Blender 5.3.0")
                self.assertEqual(len(sp), 3)
                for s in sp:
                    self.assertTrue(os.path.isabs(s["pattern"]))
                    self.assertTrue(s["pattern"].startswith(os.path.join(shared, kfx.CACHE_DIR)))
                    self.assertTrue(os.path.isfile(s["pattern"] % 1))
                self.assertFalse(os.path.exists(os.path.join(wd, kfx.CACHE_DIR)))
        self.assertEqual(len(calls), 1, "the second run (another session) renders nothing")

    def test_blender_missing_failing_or_slow_draws_2d(self):
        _, _, kfx = _mods()
        cases = [("missing", None, None), ("fails", fake_run(rc=1, write=False), "Blender failed"),
                 ("slow", mock.Mock(side_effect=subprocess.TimeoutExpired("b", 1)), "longer than")]
        for name, run, why in cases:
            with self.subTest(name):
                shutil.rmtree(os.path.join(self.tmp, kfx.CACHE_DIR), ignore_errors=True)
                st = self._st() if run else dict(self._st(), exe=os.path.join(self.tmp, "none.exe"))
                with mock.patch.object(kfx, "settings", lambda cfg, st=st: st):
                    sp, log = kfx.prepare(self.tmp, _plan(self._effects()), H_FRAME, self.cfg, run=run,
                                          version="Blender 5.3.0" if run else None)
                self.assertEqual(len(sp), 3, log)
                self.assertTrue(any("2D version instead" in x for x in log), log)
                if why:
                    self.assertTrue(any(why in x for x in log), log)
                self.assertTrue(any("drawn in 2D" in x for x in log), log)
                self.assertEqual(sum(1 for x in log if "2D version instead" in x), 1, "Blender tried once")
                for s in sp:
                    im = cv2.imread(os.path.join(self.tmp, s["pattern"] % 2), cv2.IMREAD_UNCHANGED)
                    self.assertEqual(im.shape[2], 4)
                    self.assertGreater(int(im[:, :, 3].max()), 0, f"{s['fn']} drawn")

    def test_2d_failing_skips_and_the_clip_still_renders(self):
        bd, _, kfx = _mods()
        st = dict(self._st(), exe=None)
        with mock.patch.object(kfx, "settings", lambda cfg: st), \
                mock.patch.object(kfx, "draw_2d", side_effect=RuntimeError("no luck")):
            sp, log = kfx.prepare(self.tmp, _plan(self._effects()), H_FRAME, self.cfg)
        self.assertEqual(sp, [])
        self.assertTrue(any("skipped" in x for x in log), log)
        pl = _plan(self._effects())
        with mock.patch.object(kfx, "prepare", side_effect=ValueError("bad")):
            self.assertIsNone(bd.kill_fx(self.tmp, pl, H_FRAME, self.cfg, lambda: False))
        self.assertTrue(any("kill fx: not drawn" in x for x in pl["log"]), pl["log"])
        self.assertIsNone(bd.kill_fx(self.tmp, _plan([]), H_FRAME, self.cfg, lambda: False), "nothing planned")

    def test_on_air_stops(self):
        bd, _, kfx = _mods()
        with mock.patch.object(kfx, "settings", lambda cfg: self._st()):
            with self.assertRaises(bd.OnAir):
                kfx.prepare(self.tmp, _plan(self._effects()), H_FRAME, self.cfg, stop=lambda: True,
                            run=fake_run(), version="Blender 5.3.0")
            stopped = mock.Mock(return_value=subprocess.CompletedProcess([], -3, "", ""))
            with self.assertRaises(bd.OnAir):
                kfx.prepare(self.tmp, _plan(self._effects()), H_FRAME, self.cfg, stop=lambda: False,
                            run=stopped, version="Blender 5.3.0")
            with mock.patch.object(kfx, "prepare", side_effect=bd.OnAir("x")):
                with self.assertRaises(bd.OnAir):
                    bd.kill_fx(self.tmp, _plan(self._effects()), H_FRAME, self.cfg, lambda: True)

    def test_effect_past_the_end_is_left_out(self):
        _, _, kfx = _mods()
        st = dict(self._st(), exe=None)
        with mock.patch.object(kfx, "settings", lambda cfg: st):
            sp, _ = kfx.prepare(self.tmp, _plan(self._effects(), total=2.0), H_FRAME, self.cfg)
        self.assertEqual([s["from"] for s in sp], [60, 60])


@unittest.skipIf(np is None, "numpy / OpenCV not available")
class FlashGuardTests(unittest.TestCase):
    def test_bright_sprite_is_dimmed_and_defaults_fit(self):
        _, _, kfx = _mods()
        white = [np.ones((60, 60, 4), np.float32)] * 5  # a 240 px opaque white square at 1/4 size
        s = kfx.window_swing(white, 4, H_FRAME, 1.0)
        self.assertGreater(s, 0.2)
        op, sw = kfx.fit_opacity(white, 4, H_FRAME, 1.0, 0.04)
        self.assertLess(op, 0.3)
        self.assertLessEqual(sw, 0.04)
        tmp = tempfile.mkdtemp(prefix="ujw-kfxf-")
        try:
            for fn in ("kill-particles", "kill-smoke"):
                for fr in (H_FRAME, V_FRAME):
                    p = _params(fn, small=False)
                    job = kfx.job_for(fn, p, kfx.box_px(p, fr))
                    d = kfx.draw_2d(job, tmp)
                    frames, q = kfx.load_frames(d, job["frames"])
                    self.assertLessEqual(kfx.window_swing(frames, q, fr, p["opacity"]), 0.1,
                                         f"{fn}: under one checker transition at the default opacity")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_placement(self):
        _, _, kfx = _mods()
        p = _params("kill-smoke", small=False)
        size = kfx.box_px(p, H_FRAME)
        left = kfx.place({"fn": "kill-smoke", "side": -1}, p, H_FRAME, size)
        right = kfx.place({"fn": "kill-smoke", "side": 1}, p, H_FRAME, size)
        self.assertLess(left[0] + size / 2, H_FRAME["width"] / 3, "beside the kill, away from the centre")
        self.assertGreater(right[0] + size / 2, 2 * H_FRAME["width"] / 3)
        self.assertGreater(left[1] + size / 2, H_FRAME["height"] * 0.6)
        pp = _params("kill-particles", small=False)
        ps = kfx.box_px(pp, H_FRAME)
        x, y = kfx.place({"fn": "kill-particles"}, pp, H_FRAME, ps)
        self.assertEqual((x + ps // 2, y + ps // 2), (960, 540), "round the kill (the crosshair)")
        x, y = kfx.place({"fn": "kill-particles"}, pp, V_FRAME, ps)
        self.assertEqual(x + ps // 2, 540)


@unittest.skipIf(np is None or not HAVE_FFMPEG, "numpy / OpenCV / ffmpeg not available")
class SpriteRenderTests(unittest.TestCase):
    """clip_montage.render_argv with sprites: each sequence is laid over from its frame, nothing before or after."""

    def test_argv_unchanged_without_sprites(self):
        import clip_montage as mont  # noqa: PLC0415
        import clip_render as rnd  # noqa: PLC0415
        a = mont.render_argv("ffmpeg", "s.mkv", [{"start": 0.0, "end": 2.0}], {"width": 320, "height": 180},
                             rnd.ENCODERS["libopenh264"], rnd.AUDIO, 8, "o.mp4", audio_tracks=0)
        b = mont.render_argv("ffmpeg", "s.mkv", [{"start": 0.0, "end": 2.0}], {"width": 320, "height": 180},
                             rnd.ENCODERS["libopenh264"], rnd.AUDIO, 8, "o.mp4", audio_tracks=0, sprites=[])
        self.assertEqual(a, b)

    def test_sprites_appear_from_their_frame(self):
        import clip_montage as mont  # noqa: PLC0415
        import clip_render as rnd  # noqa: PLC0415
        W, H = 320, 180
        tmp = tempfile.mkdtemp(prefix="ujw-kfxr-")
        try:
            src = os.path.join(tmp, "src.mkv")
            r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                                f"color=c=0x203040:s={W}x{H}:r=60:d=2", "-c:v", "ffv1", src],
                               capture_output=True, text=True, timeout=120, creationflags=NOWIN)
            self.assertEqual(r.returncode, 0, r.stderr)
            d = os.path.join(tmp, "beatdrop-killfx", "k")
            os.makedirs(d)
            for i in range(1, 21):
                a = np.zeros((40, 40, 4), np.uint8)
                a[:, :] = (255, 255, 255, 255)
                cv2.imwrite(os.path.join(d, f"f_{i:04d}.png"), a)
            sprites = [{"pattern": "beatdrop-killfx/k/f_%04d.png", "from": 30, "x": 20, "y": 20, "opacity": 1.0},
                       {"pattern": "beatdrop-killfx/k/f_%04d.png", "from": 60, "x": 200, "y": 100, "opacity": 0.5}]
            argv = mont.render_argv("ffmpeg", src, [{"start": 0.0, "end": 2.0}], {"width": W, "height": H},
                                    rnd.ENCODERS["libopenh264"], rnd.AUDIO, 8, "out.mp4", audio_tracks=0,
                                    sprites=sprites)
            r = subprocess.run(argv, cwd=tmp, capture_output=True, text=True, timeout=300, creationflags=NOWIN)
            self.assertEqual(r.returncode, 0, r.stderr[-800:])
            cap = cv2.VideoCapture(os.path.join(tmp, "out.mp4"))
            a_lum, b_lum = [], []
            while True:
                ok, f = cap.read()
                if not ok:
                    break
                a_lum.append(float(f[35:45, 35:45].mean()))
                b_lum.append(float(f[115:125, 215:225].mean()))
            cap.release()
            self.assertGreaterEqual(len(a_lum), 110)
            self.assertLess(a_lum[29], 100, "not before its frame")
            self.assertGreater(a_lum[30], 200, "from its frame")
            self.assertLess(a_lum[50], 100, "gone after the sequence")
            self.assertLess(b_lum[59], 100)
            self.assertTrue(110 < b_lum[60] < 200, f"half opacity: {b_lum[60]}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


def _blender():
    try:
        bd, _, _ = _mods()
        import beatdrop_title3d as t3d  # noqa: PLC0415
        exe = t3d.settings(bd.load_config())["exe"]
    except Exception:  # noqa: BLE001
        return None
    return exe if exe and os.path.isfile(exe) else None


@unittest.skipIf(np is None or _blender() is None, "Blender not installed (CI has none)")
class RealBlenderTests(unittest.TestCase):
    """One small real render of each: 64 px, a few frames."""

    def test_small_renders_and_cache(self):
        bd, _, kfx = _mods()
        import beatdrop_title3d as t3d  # noqa: PLC0415
        cfg = bd.load_config()
        exe = _blender()
        ver = t3d.blender_version(exe)
        self.assertTrue(ver and ver.startswith("Blender "), ver)
        tmp = tempfile.mkdtemp(prefix="ujw-kfxb-")
        try:
            st = kfx.settings(cfg)
            for fn in kfx.FUNCTIONS:
                p = dict(_params(fn), samples=4, durationMs=100, volumeSamples=16) if fn == "kill-smoke" else \
                    dict(_params(fn), samples=4, durationMs=100)
                job = kfx.job_for(fn, p, 64, variant=0, threads=2)
                d = kfx.render_blender(exe, ver, job, tmp, st)
                drawn = 0
                for i in range(1, job["frames"] + 1):
                    img = cv2.imread(os.path.join(d, f"f_{i:04d}.png"), cv2.IMREAD_UNCHANGED)
                    self.assertEqual(img.shape, (64, 64, 4))
                    self.assertEqual(int(img[0, 0, 3]), 0, "transparent film")
                    drawn = max(drawn, int(img[:, :, 3].max()))
                self.assertGreater(drawn, 0, f"{fn} drawn")
                self.assertEqual(kfx.cached(tmp, kfx.cache_key(job, ver), job["frames"]), d)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
