# SPDX-License-Identifier: GPL-3.0-or-later
"""Speed stages (D462, docs/plan/2026-11-29-staged-processing-speed.md): stage data and its checks, the stage choice,
estimates and history, bottleneck prediction, the reserved-room watcher, leak detection, and the real Windows job
object (CPU hard cap read back with QueryInformationJobObject; memory limit ends a child that allocates too much)."""

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import clip_common as cc  # noqa: E402
import speed_stages as ss  # noqa: E402

PY = sys.executable
CFG = ss.load_stages()


def sig(idle=None, state=None, battery=None, pct=None):
    return {"idleSec": idle, "state": state, "onBattery": battery, "batteryPercent": pct}


class StageDataTests(unittest.TestCase):
    def test_every_stage_threads_parse_in_the_clipper(self):
        """2026-12-06: the clipper allowed --threads 1-4 while Fast/Very fast/Full pass 6 and 8 (record-clips.mjs
        speedThreads), so those jobs stopped at once. Every stage's threads must parse for each command the studio runs."""
        import clipper  # noqa: PLC0415
        p = clipper.build_parser()
        for s in CFG["stages"]:
            for cmd in (["run", "--detect"], ["live-review", "--saves", "x"], ["long"]):
                a = p.parse_args([*cmd, "--out", "o", "--recording", "r.mkv", "--threads", str(s["threads"])])
                self.assertEqual(a.threads, s["threads"], (s["id"], cmd[0]))

    def test_committed_stages(self):
        self.assertEqual([(s["id"], s["cpuPercent"]) for s in CFG["stages"]],
                         [("paused", 0), ("gentle", 25), ("balanced", 50), ("fast", 75), ("full", 100)])
        self.assertEqual((CFG["defaultStage"], CFG["defaultGamingStage"], CFG["awayStage"]), ("balanced", "gentle", "full"))
        self.assertEqual(CFG["reserve"]["cores"], 2)
        self.assertEqual(CFG["reserve"]["ramGB"], 3)

    def test_bad_documents_are_refused(self):
        bad = copy.deepcopy(CFG)
        bad["stages"][1]["cpuPercent"] = 120
        self.assertTrue(ss.check_stages(bad))
        bad = copy.deepcopy(CFG)
        bad["stages"].append(dict(bad["stages"][0]))  # duplicate id, slower after faster
        self.assertTrue(any("duplicate" in p for p in ss.check_stages(bad)))
        bad = copy.deepcopy(CFG)
        bad["defaultStage"] = "warp"
        self.assertTrue(ss.check_stages(bad))
        self.assertEqual(ss.check_stages([]), ["not an object"])
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        p = os.path.join(d, "s.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(bad, f)
        with self.assertRaises(ss.StageError):
            ss.load_stages(p)

    def test_a_new_stage_needs_no_code(self):
        more = copy.deepcopy(CFG)
        more["stages"].insert(3, {"id": "medium", "name": "Medium", "cpuPercent": 60, "threads": 4, "cost": "In between."})
        self.assertEqual(ss.check_stages(more), [])
        self.assertEqual(ss.choose_stage(sig(idle=1, battery=False), more, "medium", "gentle"), "medium")

    def test_user_choice(self):
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        self.assertEqual(ss.user_choice(CFG, d), ("balanced", "gentle"))
        with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"speed": "full", "gamingSpeed": "nope"}}, f)
        self.assertEqual(ss.user_choice(CFG, d), ("balanced", "gentle"), "Full is away-only; unknown ids fall back")
        with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"speed": "gentle"}}, f)
        self.assertEqual(ss.user_choice(CFG, d), ("gentle", "gentle"))
        # D502 Part 2 migration map: older saved stage ids load cleanly without errors
        for old_id, want in (("very-quiet", "gentle"), ("quiet", "gentle"), ("light", "gentle"), ("steady", "balanced"), ("very-fast", "fast")):
            with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
                json.dump({"clips": {"speed": old_id, "gamingSpeed": "paused"}}, f)
            self.assertEqual(ss.user_choice(CFG, d), (want, "gentle"), old_id)


class ReviewFixTests(unittest.TestCase):
    def test_go_easy_migration(self):
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        for clips, want in (({"goEasy": False}, ("fast", "gentle")), ({"goEasy": True}, ("balanced", "gentle")),
                            ({"goEasy": False, "speed": "quiet"}, ("gentle", "gentle"))):
            with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
                json.dump({"clips": clips}, f)
            self.assertEqual(ss.user_choice(CFG, d), want, clips)

    def test_with_threads(self):
        self.assertEqual(cc.with_threads(["ff", "-threads", "4", "x"], 2), ["ff", "-threads", "2", "x"])
        self.assertEqual(cc.with_threads(["c", "--threads", "4"], 3), ["c", "--threads", "3"])
        self.assertIsNone(cc.with_threads(["ff", "x"], 2))

    def test_memory_limit_hit(self):
        st = {"limitMB": 1000, "peakJobMB": 400}
        self.assertTrue(cc.memory_limit_hit(0xC0000017, "", st))
        self.assertTrue(cc.memory_limit_hit(-1073741801, "", st))
        self.assertTrue(cc.memory_limit_hit(1, "Traceback ... MemoryError", st))
        self.assertTrue(cc.memory_limit_hit(1, "Cannot allocate memory", st))
        self.assertTrue(cc.memory_limit_hit(1, "", {"limitMB": 1000, "peakJobMB": 990}))
        self.assertFalse(cc.memory_limit_hit(1, "bad input", st))
        self.assertFalse(cc.memory_limit_hit(0xC0000017, "", {"limitMB": None, "peakJobMB": 0}))
        self.assertFalse(cc.memory_limit_hit(0, "MemoryError", st))

    def test_stall_limit_scales_with_cap(self):
        self.assertEqual(cc.stall_limit(60, None), 60)
        self.assertEqual(cc.stall_limit(60, 100), 60)
        self.assertEqual(cc.stall_limit(60, 50), 120)
        self.assertEqual(cc.stall_limit(60, 10), 600)
        self.assertEqual(cc.stall_limit(60, 1), 1200, "at most x20")


class ChooseStageTests(unittest.TestCase):
    def test_states(self):
        c = lambda s: ss.choose_stage(s, CFG, "balanced", "gentle")  # noqa: E731
        self.assertEqual(c(sig(idle=1, battery=False)), "balanced")
        self.assertEqual(c(sig()), "balanced", "unknown idle = at the PC")
        self.assertEqual(c(sig(idle=400, battery=False)), "full")
        self.assertEqual(c(sig(idle=400, state="fullscreen")), "gentle")
        self.assertEqual(c(sig(state="presentation")), "hold-presentation")
        self.assertEqual(c(sig(idle=400, battery=True, pct=80)), "hold-battery")

    def test_games_only(self):
        """D532 (user 2026-12-14, "Games only"): Windows said busy (QUNS 2) for a TV episode full screen in a video
        player and every clip child was held. Only a game slows clip work now; a player or browser changes nothing."""
        c = lambda s: ss.choose_stage(s, CFG, "balanced", "gentle")  # noqa: E731
        self.assertNotIn("busy", CFG["holdOn"])
        self.assertEqual(c(dict(sig(idle=1, state="busy"), app="player.exe", appKind="app")), "balanced", "a video player: no change")
        self.assertEqual(c(dict(sig(idle=400, state="busy"), app="player.exe", appKind="app")), "full", "away still goes Full")
        self.assertEqual(c(dict(sig(idle=1, state="busy"), app="game.exe", appKind="game")), "gentle", "a game: the gaming speed")
        self.assertEqual(c(dict(sig(idle=1, state="fullscreen"), app="game.exe", appKind="game")), "gentle")
        self.assertEqual(c(dict(sig(idle=1, state="fullscreen"), app="player.exe", appKind="app")), "balanced", "a known player in D3D full screen")
        self.assertEqual(c(sig(state="busy")), "gentle", "not known which program: the careful side (slower, never held)")
        self.assertEqual(ss.choose_stage(dict(sig(state="busy"), appKind="game"), CFG, "balanced", "paused"), "hold-fullscreen")
        old = copy.deepcopy(CFG)
        old["holdOn"] = ["presentation", "busy"]
        self.assertEqual(ss.choose_stage(dict(sig(state="busy"), appKind="app"), old, "balanced", "gentle"), "hold-busy",
                         "holdOn may still list busy")

    def test_classify_app(self):
        apps = {"games": {"emu.exe"}, "notGames": {"player.exe"}, "gpu3dPercent": 15.0}
        self.assertEqual(ss.classify_app("Player.EXE", 90.0, apps), "app", "a listed player never counts, whatever its GPU use")
        self.assertEqual(ss.classify_app("emu.exe", 0.0, apps), "game")
        self.assertEqual(ss.classify_app("other.exe", 40.0, apps), "game", "3D engine use over the line")
        self.assertEqual(ss.classify_app("other.exe", 3.0, apps), "app")
        self.assertEqual(ss.classify_app("other.exe", None, apps), "game", "cannot read the GPU: the careful side")
        self.assertIsNone(ss.classify_app("other.exe", None, apps, known_only=True))
        real = ss.load_fullscreen_apps()
        self.assertIn("vlc.exe", real["notGames"])
        self.assertTrue(real["games"] and real["games"].isdisjoint(real["notGames"]))
        self.assertTrue(all(x == x.lower() for x in real["games"] | real["notGames"]))
        missing = ss.load_fullscreen_apps(os.path.join(tempfile.gettempdir(), "no-such-apps.json"))
        self.assertEqual((missing["games"], missing["notGames"], missing["gpu3dPercent"]), (set(), set(), 15.0))

    def test_fullscreen_kind_reads_once_per_program(self):
        cc._FS_CACHE.update(pid=None, at=0.0, app=None, kind=None)
        apps = {"games": set(), "notGames": {"player.exe"}, "gpu3dPercent": 15.0}
        calls = []

        def gpu(pid):
            calls.append(pid)
            return 60.0
        self.assertEqual(cc.fullscreen_kind(0.0, find=lambda: (7, "player.exe"), gpu=gpu, apps=apps), ("player.exe", "app"))
        self.assertEqual(calls, [], "a listed program needs no GPU sample")
        self.assertEqual(cc.fullscreen_kind(1.0, find=lambda: (8, "x.exe"), gpu=gpu, apps=apps), ("x.exe", "game"))
        self.assertEqual(cc.fullscreen_kind(5.0, find=lambda: (8, "x.exe"), gpu=gpu, apps=apps), ("x.exe", "game"))
        self.assertEqual(calls, [8], "kept for FS_RECHECK_SEC")
        self.assertEqual(cc.fullscreen_kind(40.0, find=lambda: (8, "x.exe"), gpu=gpu, apps=apps), ("x.exe", "game"))
        self.assertEqual(calls, [8, 8])
        self.assertEqual(cc.fullscreen_kind(41.0, find=lambda: (None, None), gpu=gpu, apps=apps), (None, None))

    def test_paused_choices(self):
        self.assertEqual(ss.choose_stage(sig(idle=400), CFG, "paused", "gentle"), "hold-paused")
        self.assertEqual(ss.choose_stage(sig(state="fullscreen"), CFG, "balanced", "paused"), "hold-fullscreen")

    def test_reserve_caps_every_stage(self):
        self.assertAlmostEqual(ss.effective_percent(CFG, "full", 16), 87.5)
        self.assertAlmostEqual(ss.effective_percent(CFG, "fast", 4), 50.0)
        self.assertAlmostEqual(ss.effective_percent(CFG, "balanced", 16), 50.0)
        self.assertAlmostEqual(ss.effective_percent(CFG, "full", 1), 100.0, msg="one core: nothing to keep back")

    def test_step_down_never_pauses(self):
        self.assertEqual(ss.step_down(CFG, "balanced"), "gentle")
        self.assertEqual(ss.step_down(CFG, "fast", 2), "gentle")
        self.assertEqual(ss.step_down(CFG, "gentle"), "gentle")
        self.assertEqual(ss.step_down(CFG, "balanced", 9), "gentle")


class EstimateTests(unittest.TestCase):
    def test_math(self):
        # 16 800 processor-seconds on 16 cores at 50 % = 8 cores -> 2 100 s = 35 min
        self.assertAlmostEqual(ss.estimate_minutes(16800, 50, 16), 35.0)
        self.assertIsNone(ss.estimate_minutes(16800, 0, 16))
        self.assertIsNone(ss.estimate_minutes(None, 50, 16))
        self.assertEqual(ss.estimate_line(CFG, "balanced", 16800, 16), "Balanced: about 35 min")
        self.assertEqual(ss.estimate_line(CFG, "gentle", 16800, 16), "Gentle: about 70 min")
        self.assertEqual(ss.estimate_line(CFG, "balanced", None, 16), "Balanced")

    def test_history_roundtrip(self):
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        ss.record_job(d, "run", {"cpuSec": 900, "wallSec": 300, "outSec": 60, "peakPrivateMB": 1500, "diskMB": 200})
        h = ss.record_job(d, "run", {"cpuSec": 1200, "wallSec": 400, "peakPrivateMB": 1200, "diskMB": 300})
        t = h["types"]["run"]
        self.assertEqual(t["jobs"], 2)
        self.assertAlmostEqual(t["cpuSecPerJob"], 1050.0)
        self.assertAlmostEqual(t["cpuSecPerOutSec"], 15.0)
        self.assertEqual((t["peakPrivateMB"], t["diskMB"]), (1500.0, 300.0))
        self.assertTrue(os.path.isfile(os.path.join(d, "clips", "speed-history.json")))
        self.assertEqual(ss.read_history(d)["types"]["run"]["jobs"], 2)
        self.assertIsNone(ss.record_job(d, "run", {"cpuSec": "x"}))


class BottleneckTests(unittest.TestCase):
    PEAKS = {"peakPrivateMB": 4096, "peakVramMB": 1500, "diskMB": 10240}

    def test_all_fine(self):
        w, s = ss.predict_bottlenecks({"freeRamMB": 16000, "freeVramMB": 4000, "freeDiskMB": 100000, "live": False},
                                      self.PEAKS, CFG, "balanced")
        self.assertEqual((w, s), ([], None))

    def test_tight_ram_suggests_slower(self):
        w, s = ss.predict_bottlenecks({"freeRamMB": 5000, "freeDiskMB": 100000}, self.PEAKS, CFG, "balanced")
        self.assertEqual([x["what"] for x in w], ["ram"])
        self.assertIn("Memory is tight", w[0]["text"])
        self.assertEqual(s, "gentle")

    def test_disk_vram_live(self):
        w, _s = ss.predict_bottlenecks({"freeRamMB": 64000, "freeVramMB": 1000, "freeDiskMB": 9000, "live": True},
                                       self.PEAKS, CFG, "balanced")
        self.assertEqual(sorted(x["what"] for x in w), ["disk", "nvenc", "vram"])

    def test_no_history_no_guess(self):
        self.assertEqual(ss.predict_bottlenecks({"freeRamMB": 100}, {}, CFG, "balanced"), ([], None))


class RoomWatcherTests(unittest.TestCase):
    def test_steps_down_and_back(self):
        w = ss.RoomWatcher(CFG, 16)
        ok = {"freeRamMB": 10000, "otherBusyCores": 1, "jobCores": 8}
        self.assertEqual(w.step(ok, 0, 3), (0, None))
        low = {"freeRamMB": 2000, "otherBusyCores": 1, "jobCores": 8}
        self.assertEqual(w.step(low, 1, 3), (-1, "ram"))
        self.assertEqual(w.step(low, 3, 3), (-1, None), "at most one step per 5 s")
        self.assertEqual(w.step(low, 7, 3), (-2, "ram"))
        self.assertEqual(w.step(ok, 10, 3), (-2, None))
        self.assertEqual(w.step(ok, 10 + 120, 3), (-1, "raised"))
        self.assertEqual(w.step(ok, 131, 3), (-1, None))
        self.assertEqual(w.step(ok, 131 + 120, 3), (0, "raised"))

    def test_cpu_room_and_floor(self):
        w = ss.RoomWatcher(CFG, 16)
        busy = {"freeRamMB": 10000, "otherBusyCores": 7, "jobCores": 8}  # 16 - 7 - 8 = 1 free < 2
        self.assertEqual(w.step(busy, 0, 1), (-1, "cpu"))
        self.assertEqual(w.step(busy, 10, 1), (-1, None), "never past the slowest running stage")


class LeakTests(unittest.TestCase):
    def test_slope(self):
        self.assertAlmostEqual(ss.slope_mb_per_min([(0, 100), (30, 110), (60, 120)]), 20.0)
        self.assertIsNone(ss.slope_mb_per_min([(0, 1)]))

    def test_steady_rise_is_a_leak_plateau_is_not(self):
        rise = [(i * 30, 1000 + i * 50) for i in range(6)]  # 100 MB/min
        self.assertTrue(ss.looks_like_leak(rise, CFG))
        plateau = [(i * 30, v) for i, v in enumerate([1000, 2500, 2600, 2600, 2590, 2600])]
        self.assertFalse(ss.looks_like_leak(plateau, CFG))
        self.assertFalse(ss.looks_like_leak(rise[:3], CFG), "too few samples")
        noisy = [(i * 30, v) for i, v in enumerate([1000, 1200, 900, 1300, 1000, 1400])]
        self.assertFalse(ss.looks_like_leak(noisy, CFG))

    def _watch(self, vals, every=30):
        cc._APP_MEM.clear()
        cc._APP_MEM_SAID.clear()
        flagged = []
        for i, v in enumerate(vals):
            if cc.watch_app_memory(i * every, CFG, pids=[4242], read=lambda pid, v=v: v):
                flagged.append(i)
        return flagged

    def test_app_memory_watch_flags_a_rising_floor(self):
        """D533: the floor rises 10 MB/min for 40 min (with the normal swings on top): said once, not every sample."""
        vals = [3000 + i * 5 + (150 if i % 3 else 0) for i in range(80)]  # 30 s samples, +10 MB/min floor
        got = self._watch(vals)
        self.assertTrue(got, "a rising floor is a leak")
        self.assertGreaterEqual(got[0] * 30, 30 * 60, "never before minSpanMin")
        self.assertLessEqual(len(got), 2, "at most once per repeatMin")

    def test_app_memory_buffering_swings_are_not_a_leak(self):
        """D533: 2026-12-14 host samples (3037-3291 MB, up and down) and a 3-minute rise that levels off: not a leak.
        The old check said 'likely a leak' on these every few minutes."""
        real = [3126, 3150, 3201, 3291, 3180, 3037, 3100, 3222, 3260, 3120, 3080, 3231]
        self.assertEqual(self._watch(real * 8), [])
        burst = [3000 + min(i, 6) * 50 for i in range(100)]  # +300 MB in 3 min, then flat for 47 min
        self.assertEqual(self._watch(burst), [])
        self.assertEqual(self._watch([500 + i * 40 for i in range(6)]), [], "3 minutes is too short to tell")

    def test_app_floor_rise_window(self):
        self.assertIsNone(ss.app_floor_rise([(0, 1)], CFG))
        steady = [(t * 60, 1000 + t * 10) for t in range(31)]
        self.assertAlmostEqual(ss.app_floor_rise(steady, CFG), 10.0, delta=1.0)
        slow = [(t * 60, 1000 + t * 2) for t in range(31)]
        self.assertIsNone(ss.app_floor_rise(slow, CFG), "under floorMBPerMin")

    def test_memory_limit_value(self):
        gb = 1024 ** 3
        self.assertEqual(ss.job_memory_limit(CFG, 32 * gb), 8 * gb)
        self.assertEqual(ss.job_memory_limit(CFG, 8 * gb), 4 * gb)


@unittest.skipUnless(os.name == "nt", "job objects are Windows only")
class JobObjectTests(unittest.TestCase):
    def test_cpu_cap_set_and_changed_live(self):
        p = subprocess.Popen([PY, "-I", "-c", "import time; time.sleep(30)"], stdin=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW)
        job = cc.kill_on_close_job(p._handle)
        try:
            self.assertIsNotNone(job)
            self.assertTrue(ss.set_cpu_cap(job, 50))
            self.assertEqual(ss.query_cpu_cap(job), (0x5, 5000))
            self.assertTrue(ss.set_cpu_cap(job, 10))
            self.assertEqual(ss.query_cpu_cap(job), (0x5, 1000))
            self.assertTrue(ss.set_cpu_cap(job, 100))
            self.assertEqual(ss.query_cpu_cap(job)[0], 0)
            self.assertTrue(ss.eco_qos(p._handle))
        finally:
            cc.end_job(job)
            p.wait(10)

    def test_memory_limit_ends_a_runaway_child(self):
        p = subprocess.Popen([PY, "-I", "-c", "import time; time.sleep(30)"], stdin=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW)
        job = cc.kill_on_close_job(p._handle)
        try:
            self.assertTrue(ss.set_job_memory_limit(job, 256 * 1024 ** 2))
            self.assertAlmostEqual(ss.job_stats(job)["limitMB"], 256.0)
        finally:
            cc.end_job(job)
            p.wait(10)
        cc._LAST_PACE = None
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        body = "b = []\nfor i in range(40): b.append(bytearray(32 * 1024 * 1024))\nprint('no limit')"
        r = cc.run_tool([PY, "-I", "-c", body], cwd=d, timeout=60, poll_sec=0.2,
                        pacing={"cfg": CFG, "speed": "balanced", "gaming": "gentle",
                                "read": lambda: sig(idle=1, battery=False), "memLimit": 300 * 1024 ** 2})
        self.assertEqual(r.returncode, cc.MEMORY_RC, r.stderr[-400:])
        self.assertNotIn("no limit", r.stdout)
        self.assertIn("memory limit reached", r.stderr)
        self.assertNotIn("trying once more", r.stderr, "no -threads in argv: no retry")

    def test_memory_retry_lowers_threads_and_clears_partial_output(self):
        cc._LAST_PACE = None
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"speed": "fast"}}, f)
        body = ("import sys\nopen('out.part','ab').write(sys.argv[2].encode()+b';')\n"
                "b = []\nfor i in range(40): b.append(bytearray(32 * 1024 * 1024))")
        r = cc.run_tool([PY, "-I", "-c", body, "--threads", "4"], cwd=d, timeout=60, poll_sec=0.2, watch="out.part",
                        stall_sec=30, pacing={"cfg": CFG, "speed": "balanced", "gaming": "gentle", "data_dir": d,
                                              "read": lambda: sig(idle=1, battery=False), "memLimit": 300 * 1024 ** 2})
        self.assertEqual(r.returncode, cc.MEMORY_RC)
        with open(os.path.join(d, "out.part"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "4;", "first partial output removed; retry stepped down from Fast to Balanced (4 threads)")
        # D514 review: the retry keeps the child's own environment (Blender's hidden GPU)
        os.remove(os.path.join(d, "out.part"))
        body = ("import os, sys\nopen('out.part','ab').write((sys.argv[2] + ':' + os.environ.get('UJW_RETRY_ENV', '-'))"
                ".encode()+b';')\nb = []\nfor i in range(40): b.append(bytearray(32 * 1024 * 1024))")
        r = cc.run_tool([PY, "-I", "-c", body, "--threads", "4"], cwd=d, timeout=60, poll_sec=0.2, watch="out.part",
                        stall_sec=30, env={"UJW_RETRY_ENV": "kept"},
                        pacing={"cfg": CFG, "speed": "balanced", "gaming": "gentle", "data_dir": d,
                                "read": lambda: sig(idle=1, battery=False), "memLimit": 300 * 1024 ** 2})
        self.assertEqual(r.returncode, cc.MEMORY_RC)
        with open(os.path.join(d, "out.part"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "4:kept;", "the retried child (4 threads) got the same extra environment")
        # Regression: memory-limit retry PaceGate never speeds back up above its stepped-down cap, but still honors Paused
        g = cc.PaceGate({"cfg": CFG, "speed": "gentle", "gaming": "gentle", "data_dir": d, "retried": True,
                         "read": lambda: sig(idle=1, battery=False)}, t0=0.0, cores=16)
        self.assertFalse(g.step(0.0))
        self.assertEqual((g.pace, g.percent), ("gentle", 25.0), "fast in settings.json must not override memory-retry cap")
        with open(os.path.join(d, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"speed": "paused"}}, f)
        self.assertTrue(g.step(1.0))
        self.assertEqual(g.pace, "hold-paused", "slowing further to Paused still works during memory retry")

    def test_live_stop_ends_a_capped_running_job(self):
        n = {"i": 0}

        def live():
            n["i"] += 1
            return n["i"] > 2  # goes live while the child runs at its cap
        r = cc.run_tool([PY, "-I", "-c", "import time; time.sleep(60)"], cwd=tempfile.mkdtemp(prefix="ujw-speed-"),
                        timeout=60, poll_sec=0.2, stop=live,
                        pacing={"cfg": CFG, "speed": "balanced", "gaming": "gentle", "read": lambda: sig(idle=1)})
        self.assertEqual(r.returncode, cc.STOPPED_RC)
        self.assertIn("stopped: on air", r.stderr)

    def test_run_tool_counts_cpu(self):
        cc._RUN_STATS.update(cpuSec=0.0, peakPrivateMB=0.0, diskMB=0.0)
        d = tempfile.mkdtemp(prefix="ujw-speed-")
        r = cc.run_tool([PY, "-I", "-c", "s=0\nfor i in range(3000000): s+=i\nprint(s)"], cwd=d, timeout=60, poll_sec=0.2,
                        pacing={"cfg": CFG, "speed": "full", "gaming": "gentle", "read": lambda: sig(idle=1)})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertGreater(cc._RUN_STATS["cpuSec"], 0.05)


if __name__ == "__main__":
    unittest.main()
