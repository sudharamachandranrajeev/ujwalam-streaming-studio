# SPDX-License-Identifier: GPL-3.0-or-later
"""Looks L5 (D517): services/clip/reel_looks.py, the clip renderer's reader of Settings > Reel looks and Music. Parity
with services/looks/reels.mjs (tests/fixtures/looks-parity.json "reels"), the store cache (time and size; a broken file
gives the shipped looks), and the proof that the renderer's own pick points read it from the next reel: the clip look,
preset params (K.O. cards, 3D names, BeatDrop effects), the 3D name pool, captions, hook, thumbnail, long-video theme
and the join sounds. Plus the preview script (real ffmpeg when it is on PATH)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "services", "clip"))

import beatdrop_fx as bfx  # noqa: E402
import clip_look  # noqa: E402
import long_theme  # noqa: E402
import reel_captions  # noqa: E402
import reel_hook  # noqa: E402
import reel_looks as rl  # noqa: E402
import reel_name3d  # noqa: E402
import reel_transition as rt  # noqa: E402

FIX = json.load(open(os.path.join(HERE, "..", "fixtures", "looks-parity.json"), encoding="utf-8"))["reels"]


def write_store(d, looks):
    p = os.path.join(d, "settings.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"looks": looks}, f)
    # a new time even on a fast file system (the cache keys on time and size)
    t = time.time() + len(json.dumps(looks)) % 7 + 1
    os.utime(p, (t, t))


class Base(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ujw-l5-")
        rl._bound["dir"] = self.d
        rl._seen.clear()

    def tearDown(self):
        rl._bound["dir"] = None
        rl._seen.clear()
        shutil.rmtree(self.d, ignore_errors=True)


class Parity(Base):
    def test_cases(self):
        for c in FIX["cases"]:
            with self.subTest(c["name"]):
                self.assertEqual(rl.apply_clip_look(c.get("lookOverride") or FIX["look"], c["store"]), c["want"]["look"])
                self.assertEqual(rl.sfx_kinds(c["set"], c["store"]), c["want"]["sfx"])

    def test_controls(self):
        got = {c["key"]: c for c in rl.reel_controls(FIX["controls"]["fn"], FIX["controls"]["base"])}
        for key, mx in FIX["controls"]["want"]:
            if mx is None:
                self.assertEqual(got[key]["kind"], "enum")
            else:
                self.assertEqual(got[key]["max"], mx, key)
        self.assertNotIn("font", got)
        self.assertNotIn("baseColour", got)


class Store(Base):
    def test_cache_and_broken_file(self):
        write_store(self.d, {"reel-looks": {"choice-theme": {"mode": "fixed", "ticked": ["theme-romance-pink"]}}})
        a = rl.read()
        self.assertIs(rl.read(), a, "same object while the file is unchanged")
        with open(os.path.join(self.d, "settings.json"), "w", encoding="utf-8") as f:
            f.write("{ broken")
        self.assertEqual(rl.read(), {})
        self.assertEqual(long_theme.pick({"theme": ["cyberpunk", "romance-pink"]}, "rec1"), long_theme.pick({"theme": ["cyberpunk", "romance-pink"]}, "rec1"))

    def test_no_data_dir_is_shipped(self):
        self.assertEqual(rl.read("Z:/no/such/dir"), {})


class Renderer(Base):
    def test_clip_look_from_next_reel(self):
        before = clip_look.effective(self.d)
        write_store(self.d, {"reel-looks": {"choice-transitions": {"mode": "fixed", "ticked": ["tr-clean"]}},
                             "music": {"choice-mode": {"mode": "random", "ticked": ["mode-drop", "mode-full-bed"]}}})
        after = clip_look.effective(self.d)
        self.assertNotEqual(before["transitions"]["lock"], "clean")
        self.assertEqual(after["transitions"]["lock"], "clean")
        self.assertEqual(after["music"]["modes"], ["drop", "full-bed"])
        p = clip_look.pick(after, ["reel", 1])
        self.assertEqual(p["transitions"], "clean")
        self.assertIn(p["music"], ("drop", "full-bed"))

    def test_preset_params_ko_and_effects(self):
        base = bfx.params_for("ko-card", preset_id="ko-card-slam")
        write_store(self.d, {"reel-looks": {"ko-card-slam": {"params": {"inMs": 300, "outMs": 900}},
                                            "impact-flash-white": {"params": {"alpha": 1.0, "frames": 1}}}})
        got = bfx.params_for("ko-card", preset_id="ko-card-slam")
        self.assertEqual(got["inMs"], 300)
        self.assertLess(got["outMs"], 400, "the overlay rule")
        fl = bfx.params_for("impact-flash", preset_id="impact-flash-white")
        self.assertEqual(fl["alpha"], 0.5, "only calmer than shipped")
        self.assertEqual(fl["frames"], 1)
        self.assertNotEqual(base["inMs"], 300)

    def test_name3d_pool_captions_hook_theme_sfx_thumb(self):
        cfg = reel_name3d.load_config()
        write_store(self.d, {"reel-looks": {
            "choice-name3d": {"mode": "fixed", "ticked": ["name-3d-ice"]},
            "choice-captions": {"mode": "fixed", "ticked": ["reel-captions-barlow"]},
            "reel-captions-barlow": {"params": {"sizePx": 64}},
            "choice-hook": {"mode": "fixed", "ticked": ["reel-hook-quick-tease"]},
            "choice-theme": {"mode": "fixed", "ticked": ["theme-romance-pink"]},
            "choice-sfx": {"mode": "random", "ticked": ["sfx-impact"]},
            "sfx-level": {"params": {"gainDb": -6}},
            "thumb-picture": {"params": {"saturation": 9, "brightness": 5, "vignette": False}}}})
        items, _ = reel_name3d.looks(cfg)
        self.assertEqual([i[0] for i in items], ["ice"])
        st = reel_captions.load_style(reel_captions.load_config())
        self.assertEqual(st["fontFile"], "Barlow-Bold.ttf")
        self.assertEqual(st["sizePx"], 64)
        hooks = reel_hook.effective_hooks(self.d)
        self.assertTrue(all(v["teaserSec"] == 1.0 for v in hooks.values()))
        self.assertEqual(long_theme.pick({"theme": ["cyberpunk", "romance-pink"]}, "any"), "romance-pink")
        d = rt.load_defaults()
        pieces = [{"start": 0, "end": 3}] * 4
        sid = next(iter(d["setsById"]))
        tr = rt.plan_set(pieces, sid, 1, d=d)
        own = d["setsById"][sid]
        want = [k for k in own["sfx"] if k == "impact"] or list(own["sfx"])
        self.assertEqual(tr["sfx"], want)
        self.assertEqual(tr["sfxDb"], float(own["sfxDb"]) - 6)
        pic = rl.thumb_picture({"saturation": 1.25, "brightness": -0.5, "sharpen": 0.6, "vignette": True}, rl.read())
        self.assertEqual(pic, {"saturation": 1.25, "brightness": -0.5, "sharpen": 0.6, "vignette": False})

    def test_broken_store_renders_as_shipped(self):
        with open(os.path.join(self.d, "settings.json"), "w", encoding="utf-8") as f:
            f.write("[1,2")
        self.assertEqual(clip_look.effective(self.d)["transitions"]["styles"], clip_look.load_config()["defaults"]["transitions"]["styles"])
        self.assertEqual(bfx.params_for("ko-card", preset_id="ko-card-slam")["inMs"], bfx.preset("ko-card-slam")["params"]["inMs"])


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is not on PATH")
class Preview(unittest.TestCase):
    def test_loops(self):
        script = os.path.join(HERE, "..", "..", "services", "clip", "looks_preview.py")
        for kind, item in (("transitions", "clean"), ("name", "corner-tag"), ("captions", "reel-captions-bold")):
            with self.subTest(kind), tempfile.TemporaryDirectory() as out:
                flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
                r = subprocess.run([sys.executable, "-I", script, "--kind", kind, "--id", item, "--out", out, "--params", "{}"],
                                   capture_output=True, timeout=120, creationflags=flags, check=False)
                self.assertEqual(r.returncode, 0, r.stderr[-300:])
                self.assertEqual(len([f for f in os.listdir(out) if f.startswith("frame-")]), 15)
        with tempfile.TemporaryDirectory() as out:
            r = subprocess.run([sys.executable, "-I", script, "--kind", "name", "--id", "../x", "--out", out],
                               capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0, check=False)
            self.assertNotEqual(r.returncode, 0)


if __name__ == "__main__":
    unittest.main()
