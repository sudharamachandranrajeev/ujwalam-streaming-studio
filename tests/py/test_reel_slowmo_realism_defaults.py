# SPDX-License-Identifier: GPL-3.0-or-later
"""D459 slow motion and realism looks on every edit type by default (user 2026-11-29).

- clips.slowMotion: the checks (same rules as user-settings.mjs slowMotionProblems), the defaults from
  data/clip/reel-edit-defaults.json, a broken type falling back to its default.
- Precedence: the user's off wins over a reel style's own ramp; a style ramp is kept; else the default ramp.
- clipper._style_render_plan: the default ramp on the first kill without a style; none with captions; none when off.
- BeatDrop: the ragdoll slow motion obeys on/off and the factor; the realism look replaces the style LUT in the argv.
- Countdown: the realism look only on entries without a grade, with its own labels per entry.
- Long video: one ramp per segment on the best segments (capped), left out of a batch with captions; the realism
  fragment in every batch argv.
Argv and plans only: no render, no ffmpeg run (studio-safe while live)."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "services", "clip"))
sys.path.insert(0, HERE)

import clip_common as cc  # noqa: E402
import clip_realism as cr  # noqa: E402
import clip_slowmo as sm  # noqa: E402


def _settings(data, clips):
    os.makedirs(data, exist_ok=True)
    with open(os.path.join(data, cc.SETTINGS_FILE), "w", encoding="utf-8") as f:
        json.dump({"clips": clips}, f)


class SlowMotionSettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-d459-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_defaults_from_data(self):
        d = cr.load_defaults()
        self.assertEqual(d["slowMotionTypes"], ["reel", "impact", "montage", "beatdrop", "long"])
        self.assertNotIn("countdown", sm.types())  # its entries already carry their own slow motion
        e = sm.effective(None)
        self.assertEqual(set(e), set(sm.types()))
        for t, x in e.items():
            self.assertEqual((x["on"], x["factor"], x["sec"]), (True, 0.5, 0.5), t)
        self.assertIsNone(sm.for_type(None, "countdown"))

    def test_problems(self):
        ok = {"byType": {"reel": {"on": False}, "long": {"on": True, "factor": 0.75}, "beatdrop": {"factor": 0.9}}}
        self.assertEqual(sm.problems(ok), [])
        self.assertEqual(sm.problems({}), [])
        bad = [([], "must be an object"), ({"pool": 1}, "unknown clips.slowMotion setting pool"),
               ({"byType": []}, "byType must be an object"), ({"byType": {"countdown": {"on": True}}}, "unknown edit type"),
               ({"byType": {"reel": 1}}, "must be an object"), ({"byType": {"reel": {"on": "yes"}}}, "true or false"),
               ({"byType": {"reel": {"factor": 0.4}}}, "from 0.5 to 0.9"), ({"byType": {"reel": {"factor": 1}}}, "from 0.5 to 0.9"),
               ({"byType": {"reel": {"factor": True}}}, "from 0.5 to 0.9"), ({"byType": {"reel": {"sec": 1}}}, "unknown")]
        for v, msg in bad:
            self.assertIn(msg, "; ".join(sm.problems(v)), v)

    def test_effective_per_type_fallback(self):
        _settings(self.tmp, {"slowMotion": {"byType": {"reel": {"on": False}, "impact": {"factor": 0.2},
                                                       "montage": {"factor": 0.8}}}})
        e = sm.effective(self.tmp)
        self.assertFalse(e["reel"]["on"])
        self.assertEqual((e["impact"]["on"], e["impact"]["factor"]), (True, 0.5))  # broken: the default (logged)
        self.assertEqual((e["montage"]["on"], e["montage"]["factor"]), (True, 0.8))
        _settings(self.tmp, {"slowMotion": "x"})
        self.assertTrue(sm.effective(self.tmp)["long"]["on"])

    def test_precedence(self):
        style = {"preset": "speed-ramp-kill-slowmo", "factor": 0.6, "sec": 0.8}
        on, off = sm.default_for(), dict(sm.default_for(), on=False)
        self.assertIsNone(sm.ramp_spec(off, style), "off wins over the style's ramp")
        self.assertIsNone(sm.ramp_spec(off))
        self.assertIs(sm.ramp_spec(on, style), style, "the style's own ramp is kept")
        self.assertEqual(sm.ramp_spec(dict(on, factor=0.7)),
                         {"preset": "speed-ramp-kill-slowmo", "factor": 0.7, "sec": 0.5, "catchUp": 2.0, "source": "settings"})
        self.assertIs(sm.ramp_spec(None, style), style, "no setting (older caller): the style alone, as before")
        self.assertIsNone(sm.ramp_spec(None))


def _reel():
    return {"pieces": [{"start": 0.5, "end": 3.5, "kills": 1}, {"start": 4.5, "end": 7.5, "kills": 1}],
            "seconds": 6.0, "peaks": [2.0, 6.0], "kills": 2}


class ClipperRampTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import clipper  # noqa: PLC0415
        cls.cl = clipper

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ujw-d459c-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_default_ramp_without_style(self):
        spec = self.cl._ramp_spec({"slowMotion": self.tmp}, "match-reel", None)
        self.assertEqual(spec["factor"], 0.5)
        m, zoom, lut, rec = self.cl._style_render_plan(None, _reel(), 0.0, "x.mp4", self.tmp, ramp=spec)
        self.assertEqual((zoom, lut, rec), (None, None, None))
        r = m["pieces"][0]["ramp"]
        self.assertEqual((r["factor"], r["sec"], r["audio"]), (0.5, 0.5, "sync"))
        self.assertNotIn("ramp", m["pieces"][1], "the first kill only")
        self.assertEqual(m["slowMotion"]["from"], "settings")
        cap = self.cl._style_render_plan(None, _reel(), 0.0, "x.mp4", self.tmp, ramp=spec, captions=True)[0]
        self.assertFalse(any("ramp" in p for p in cap["pieces"]))
        self.assertIn("captions", cap["slowMotion"]["skipped"])

    def test_user_off_and_older_callers(self):
        _settings(self.tmp, {"slowMotion": {"byType": {"impact": {"on": False}}}})
        self.assertIsNone(self.cl._ramp_spec({"slowMotion": self.tmp}, "impact-play", {"ramps": {"factor": 0.6, "sec": 0.6}}))
        self.assertIsNotNone(self.cl._ramp_spec({"slowMotion": self.tmp}, "live-clip", None), "live clips are reels")
        m = _reel()
        self.assertIs(self.cl._style_render_plan(None, m, 0.0, "x.mp4", self.tmp, ramp=None)[0], m)
        self.assertIs(self.cl._style_render_plan(None, m, 0.0, "x.mp4", self.tmp)[0], m, "no style, no ramp: as before")
        self.assertEqual(self.cl._ramp_spec({}, "montage", {"ramps": {"factor": 0.6}}), {"factor": 0.6})

    def test_long_and_beatdrop_are_their_own_type(self):
        """Review fix: "long" is no reel-style type; it maps to its own slow-motion setting (was always None)."""
        ex = {"slowMotion": self.tmp}
        self.assertEqual(self.cl._ramp_spec(ex, "long", None)["factor"], 0.5)
        self.assertIsNotNone(self.cl._ramp_spec(ex, "beatdrop", None))
        _settings(self.tmp, {"slowMotion": {"byType": {"long": {"on": True, "factor": 0.7}, "beatdrop": {"on": False}}}})
        self.assertEqual(self.cl._ramp_spec(ex, "long", None)["factor"], 0.7)
        self.assertIsNone(self.cl._ramp_spec(ex, "beatdrop", None))
        with open(self.cl.__file__, encoding="utf-8") as f:
            src = f.read()
        self.assertIn('_ramp_spec({"slowMotion": data_dir}, "long", None)', src, "_long_video_steps asks for type long")

    def test_keep_window_follows_the_ramps_catch_up(self):
        """Review fix: the kept first shot fits the ramp at its own catchUp (a catch-up of 3 needs less, 1.5 more)."""
        import reel_style as rs  # noqa: PLC0415
        for g in (1.5, 2.0, 3.0):
            spec = {"factor": 0.5, "sec": 0.5, "catchUp": g}
            need = self.cl.ramp_keep_sec(spec)
            r = rs.ramp_for(spec, {"start": 10.0, "end": 10.0 + need}, 10.15)
            self.assertIsNotNone(r, g)
            self.assertEqual(r["catchUp"], g, "ramp_for keeps the ramp's own catch-up")
        self.assertAlmostEqual(self.cl.ramp_keep_sec({"factor": 0.5, "sec": 0.5}), 0.5 + 2 * 0.5 + 0.3)
        self.assertEqual(sm.ramp_spec(sm.default_for())["catchUp"], 2.0)

    def test_extras_carry_the_data_folder(self):
        with open(self.cl.__file__, encoding="utf-8") as f:
            src = f.read()
        self.assertIn('"slowMotion": data_dir,', src)
        self.assertEqual(src.count("ramp=_ramp_spec(ex,"), 2, "reels and live clips")


class BeatDropTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import beatdrop  # noqa: PLC0415
        from test_beatdrop import moments_doc, smap_fixture  # noqa: PLC0415
        cls.bd, cls.doc, cls.smap = beatdrop, staticmethod(moments_doc), staticmethod(smap_fixture)

    def ramps(self, slow):
        cfg = self.bd.load_config()
        if slow is not None:
            cfg = dict(cfg, slowMotion=slow)
        pl = self.bd.plan(self.doc(), self.smap(), cfg, max_sec=60)
        return [p["ramp"] for p in pl["pieces"] if p.get("ramp")], pl

    def anchor(self, slow):
        """The planner's step for one on-beat kill with room for the ramp (the first kill: the ragdoll's own rhythm)."""
        cfg = self.bd.load_config()
        if slow is not None:
            cfg = dict(cfg, slowMotion=slow)
        P = self.bd._Planner(self.doc(), self.smap(), cfg, self.bd.load_game("codm"), None, 60, None, None)
        P.effects = []
        p = {"anchor": {"outT": 1.0, "kind": "kill", "srcT": 5.0, "outFrame": 60}, "speed": 1.0,
             "src": {"start": 4.0}, "outStart": 0, "outFrames": 300}
        P._on_anchor(p, first=True)
        return p.get("ramp"), [e["fn"] for e in P.effects]

    def test_ragdoll_obeys_the_setting(self):
        base, fx = self.anchor(None)
        self.assertEqual(base["factor"], 0.5)
        self.assertIn("ragdoll-slowmo", fx)
        self.assertEqual(self.anchor(sm.default_for())[0], base, "the default (on, 0.5) is the preset as before")
        none, fx = self.anchor(dict(sm.default_for(), on=False))
        self.assertIsNone(none)
        self.assertNotIn("ragdoll-slowmo", fx)
        self.assertIn("shot-shake", fx, "the other beat effects stay")
        slower, _ = self.anchor(dict(sm.default_for(), factor=0.75))
        self.assertEqual(slower["factor"], 0.75)
        self.assertLess(slower["catchUpEnd"], base["catchUpEnd"], "a gentler slow part catches up sooner")
        _, pl = self.ramps(dict(sm.default_for(), on=False))
        self.assertFalse(any(p.get("ramp") for p in pl["pieces"]))

    def test_with_slow_motion_reads_settings(self):
        tmp = tempfile.mkdtemp(prefix="ujw-d459b-")
        try:
            _settings(tmp, {"slowMotion": {"byType": {"beatdrop": {"on": False}}}})
            self.assertFalse(self.bd.with_slow_motion({"x": 1}, tmp)["slowMotion"]["on"])
            self.assertEqual(self.bd.with_slow_motion({"slowMotion": "kept"}, tmp)["slowMotion"], "kept")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_realism_replaces_the_style_lut(self):
        _, pl = self.ramps(None)
        frame = {"width": 1920, "height": 1080}
        frag, _ = cr.filter_graph(cr.look_by_id("gritty-war"), 1920, 1080, 7)
        a = self.bd.render_argv(pl, "ffmpeg", "rec.mkv", frame, ["-c:v", "x"], ["-c:a", "aac"], None, "o.mp4", lut="style.cube")
        b = self.bd.render_argv(pl, "ffmpeg", "rec.mkv", frame, ["-c:v", "x"], ["-c:a", "aac"], None, "o.mp4",
                                lut="style.cube", realism=frag)
        ga, gb = (x[x.index("-filter_complex") + 1] for x in (a, b))
        self.assertIn("lut3d=file=style.cube", ga)
        self.assertNotIn("style.cube", gb, "never two grades")
        self.assertEqual(gb.count("lut3d=file=realism.cube"), 1)
        self.assertNotIn("[rin]", gb)


class CountdownTests(unittest.TestCase):
    def test_realism_only_on_ungraded_entries(self):
        import countdown as cd  # noqa: PLC0415
        cfg = cd.load_config()
        items = [{"file": "c.mp4", "name": "c", "graded": False}, {"file": "b.mp4", "name": "b", "graded": True},
                 {"file": "a.mp4", "name": "a"}]
        parts, xd, _ = cd.timeline(items, [5.0, 5.0, 5.0], [True, True, True], cfg)
        frag, _ = cr.filter_graph(cr.look_by_id("cinematic"), int(cfg["frame"]["width"]), int(cfg["frame"]["height"]), 3)
        g0 = cd.render_argv("ffmpeg", items, parts, xd, cfg, [], [], "o.mp4")
        g = cd.render_argv("ffmpeg", items, parts, xd, cfg, [], [], "o.mp4", realism=frag)
        g0, g = g0[g0.index("-filter_complex") + 1], g[g.index("-filter_complex") + 1]
        self.assertEqual(cd.render_argv("ffmpeg", items, parts, xd, cfg, [], [], "o.mp4", realism=None)[-1], "o.mp4")
        self.assertNotIn("lut3d", g0)
        self.assertEqual(g.count("lut3d=file=realism.cube"), 1, "the one ungraded entry")
        self.assertIn("[rg0]", g)
        self.assertNotIn("[rg1]", g)
        self.assertNotIn("[rg2]", g, "unknown grade (a user's own file): never graded twice")
        if "[rla]" in frag:  # a look with bloom: its labels are renamed per entry
            self.assertNotIn("[rla]", g)
        self.assertTrue(cd.graded({"realism": {"id": "filmic"}}))
        self.assertTrue(cd.graded({"style": {"colour": {"strength": 1}}}))
        self.assertFalse(cd.graded({"realism": {"mode": "random", "skipped": "x"}, "style": None}))


class RealismLabelTests(unittest.TestCase):
    def test_fragment_labels_keep_the_rl_prefix(self):
        """countdown.render_argv renames "[rl" per entry; every inner label of the fragment must start with rl."""
        import re  # noqa: PLC0415
        seen = set()
        for lk in cr.load_looks():
            frag, _ = cr.filter_graph(lk, 1080, 1920, 7)
            inner = set(re.findall(r"\[([^\]]+)\]", frag)) - {"rin", "rout"}
            self.assertTrue(all(x.startswith("rl") for x in inner), (lk["id"], inner))
            seen |= inner
        self.assertTrue(seen, "some look splits into labelled branches")


class LongVideoTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import long_video as lv  # noqa: PLC0415
        cls.lv = lv

    def segs(self):
        return [{"start": i * 100.0, "end": i * 100.0 + 20, "kills": 1, "score": float(i % 4),
                 "lastKills": [i * 100.0 + 8, i * 100.0 + 15]} for i in range(10)]

    def test_plan_ramps_capped_best_first(self):
        spec = sm.ramp_spec(sm.default_for())
        out = self.lv.plan_ramps(self.segs(), spec, 3)
        ramped = [g for g in out if g.get("ramp")]
        self.assertEqual(len(ramped), 3)
        self.assertEqual(sorted((g["score"] for g in ramped), reverse=True), [3.0, 3.0, 2.0], "the best segments first")
        for g in ramped:
            self.assertAlmostEqual(g["ramp"]["at"], 8 - 0.15, places=3)  # the first kill of the segment
        self.assertEqual([g["start"] for g in out], [g["start"] for g in self.segs()], "order kept")
        self.assertFalse(any(g.get("ramp") for g in self.lv.plan_ramps(self.segs(), None, 3)))
        p = self.lv.batch_pieces_of(ramped, captions=True)
        self.assertFalse(any("ramp" in x for x in p))
        self.assertTrue(all("ramp" in x for x in self.lv.batch_pieces_of(ramped)))

    def test_render_argv_carries_ramp_and_realism(self):
        segs = self.lv.plan_ramps(self.segs(), sm.ramp_spec(sm.default_for()), 6)
        frag, _ = cr.filter_graph(cr.look_by_id("filmic"), 1920, 1080, 5)
        calls = []

        def render_job(mk, enc, wd, part, what):
            argv = mk(enc)
            calls.append(argv)
            open(os.path.join(wd, part), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", ""), enc

        def run_tool(argv, cwd=None, timeout=None):
            open(os.path.join(cwd, argv[-1]), "wb").close()
            return subprocess.CompletedProcess(argv, 0, "", "")
        with tempfile.TemporaryDirectory() as wd:
            ok, _, err = self.lv.render("ffmpeg", "h.mkv", segs, {"width": 1920, "height": 1080}, "e", wd, 1, 80, None, 12,
                                        render_job, run_tool, {"e": ["-c:v", "x"]}, ["-c:a", "aac"], realism=frag)
            self.assertTrue(ok, err)
        g = calls[0][calls[0].index("-filter_complex") + 1]
        self.assertEqual(g.count("lut3d=file=realism.cube"), 1)
        self.assertGreaterEqual(g.count("setpts='if(lt(T,"), 1, "the slow moment is rendered")


if __name__ == "__main__":
    unittest.main()
