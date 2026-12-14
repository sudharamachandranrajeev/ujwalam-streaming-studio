# SPDX-License-Identifier: GPL-3.0-or-later
"""BD3 beat-locked planner + BD4 BeatDrop effects (services/clip/beatdrop.py, beatdrop_fx.py, D415).

Synthetic fixtures made here (no real footage, no real music):
- a "gameplay" recording (60 fps, 320x180, FFV1): a textured scene that pans slowly; 20 s with no kill (third-person
  moments for the cold open), then kills every 1.2 s, each shown as a green square at the centre for 4 frames from the
  kill frame (a click in the sound on the kill and 6 frames before it, the gunshot), and flicks between kills;
- a click track (120 bpm, intro 4 bars, drop 8, breakdown 2, drop 8, outro 4) named as an NCS release in a temp
  Montage music folder (Settings > Clips > Montage music on).

Done when (plan section 7, synthetic part): the montage rendered by `clipper.py beatdrop` (CPU, libopenh264) measures
back with >= 80 % of kills within one frame of a beat (green-square onsets vs the click track's known beats), the
first kill on the first drop, no kill in the cold open, the flash limit held (rendered-frame luminance, the fx test
analyser), one audio encode, and the NCS music record in render.json. BD4: each effect alone, at its densest, keeps
the flash limit on rendered frames; timing limits from the manifests. Real footage UNVERIFIED.
Needs numpy + PyAV (the project venv), ffmpeg with libopenh264 and node on PATH."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
CLIP = os.path.join(REPO, "services", "clip")
sys.path.insert(0, CLIP)

try:
    import av  # noqa: F401
    import numpy as np
except ImportError:
    np = None

HAVE_TOOLS = bool(shutil.which("ffmpeg") and shutil.which("ffprobe") and shutil.which("node"))
NOWIN = 0x08000000 if os.name == "nt" else 0


def child_env(data, tmp):
    """The clipper child's environment: the test's data root, headless, and its own temp folder. The heavy-job lock
    (clip_common.HeavyJobLock) lives in the temp folder, so a real clip job running on this PC (the studio's) no longer
    makes the child stop with "another heavy clip job is running" (the 15 RenderedMontageTests failures of
    2026-12-14: a test-environment clash, not a fault in the code)."""
    t = os.path.join(tmp, "child-temp")
    os.makedirs(t, exist_ok=True)
    return dict(os.environ, UJWALAM_DATA_ROOT=data, UJWALAM_HEADLESS="1", TEMP=t, TMP=t, TMPDIR=t)


def _render_doc(files):
    """A render.json of the shape clipper's write_render writes (tool, musicRecords, beatdrop, clips)."""
    return {"tool": "clipper.beatdrop", "toolVersion": "t", "musicRecords": 1,
            "beatdrop": {"flag": "beatdrop", "version": 1, "status": "unverified"}, "failed": 0,
            "clips": [{"id": "B1", "kind": "beatdrop", "files": [{"layout": "beatdrop-h", "file": f} for f in files]}]}
FPS, W, H, SR = 60, 320, 180, 48000
REC_SEC = 82.0
CALM_END = 20.0
KILLS = [int(round((CALM_END + 1.0 + 1.2 * i) * FPS)) for i in range(50)]  # frames
FLICKS = [k + 51 for k in KILLS]  # 0.85 s after each kill
TPP = [int(t * FPS) for t in (1.0, 5.0, 9.0, 13.0, 17.0)]
BPM, PHASE = 120.0, 0.25
GAINS = [0.15] * 4 + [1.0] * 8 + [0.15] * 2 + [1.0] * 8 + [0.12] * 4
BASS = set(range(4, 12)) | set(range(14, 22))
TRUE_BEATS = [PHASE + k * 0.5 for k in range(len(GAINS) * 4)]
TRUE_DROP = PHASE + 4 * 4 * 0.5  # bar 4


def moments_doc():
    ms = []
    for i, k in enumerate(KILLS):
        ms.append({"kind": "gunshot", "t": round((k - 6) / FPS, 4), "frame": k - 6, "strength": 0.6, "source": "synthetic", "status": "unverified"})
        ms.append({"kind": "kill", "t": round(k / FPS, 4), "frame": k, "strength": 1.0 if i == 7 else round(0.5 + 0.01 * (i % 30), 3),
                   "source": "synthetic", "status": "unverified"})
        ms.append({"kind": "flick", "t": round(FLICKS[i] / FPS, 4), "frame": FLICKS[i], "strength": 0.5, "source": "synthetic", "status": "unverified"})
    for f in TPP:
        ms.append({"kind": "third-person", "t": round(f / FPS, 4), "frame": f, "strength": 0.7, "source": "synthetic", "status": "unverified"})
    ms.sort(key=lambda m: m["frame"])
    return {"version": 1, "game": "codm", "configVersion": "synthetic", "status": "unverified", "fps": FPS,
            "frames": int(REC_SEC * FPS), "seconds": REC_SEC, "moments": ms, "counts": {}, "soundTransients": 0,
            "unconfirmedTransients": 0, "analyseSec": 0}


def write_detector_pass(out, rec):
    """Fix C (2026-12-10): BeatDrop pieces come only from verified own kills (clipper reads the run's detector pass):
    an own MP kill-feed hit (M5, signal true) at each synthetic kill, and the pass summary for this recording."""
    with open(os.path.join(out, "detector-hits.jsonl"), "w", encoding="utf-8") as f:
        for k in KILLS:
            f.write(json.dumps({"t": round(k / FPS, 3), "tEnd": round(k / FPS, 3), "detector": "M5",
                                "label": "MP kill feed", "signal": True, "role": "positive", "mode": "mp"}) + "\n")
    with open(os.path.join(out, "detector-pass.json"), "w", encoding="utf-8") as f:
        json.dump({"recording": os.path.basename(rec), "duration": REC_SEC, "game": "codm"}, f)


def write_recording(path):
    rng = np.random.default_rng(5)
    small = rng.uniform(0, 1, (24, 200)).astype(np.float32)
    import cv2  # noqa: PLC0415
    big = cv2.GaussianBlur(cv2.resize(small, (W * 8, H), interpolation=cv2.INTER_CUBIC), (0, 0), 6)
    big = (90 + 70 * (big - big.min()) / (big.max() - big.min())).astype(np.uint8)
    kill_on = set()
    for k in KILLS:
        kill_on.update(range(k, k + 4))
    n = int(REC_SEC * FPS)
    with av.open(path, "w") as c:
        vs = c.add_stream("ffv1", rate=FPS)
        vs.width, vs.height, vs.pix_fmt = W, H, "yuv444p"
        as_ = c.add_stream("pcm_s16le", rate=SR)
        as_.layout = "mono"
        for f in range(n):
            x0 = (2 * f) % (W * 7)
            g = big[:, x0:x0 + W]
            img = np.repeat(g[:, :, None], 3, axis=2).copy()
            if f in kill_on:
                img[H // 2 - 14:H // 2 + 14, W // 2 - 14:W // 2 + 14] = (0, 220, 0)  # BGR green
            for p in vs.encode(av.VideoFrame.from_ndarray(img, format="bgr24")):
                c.mux(p)
        for p in vs.encode():
            c.mux(p)
        x = 0.01 * np.sin(2 * np.pi * 150 * np.arange(int(REC_SEC * SR)) / SR)
        for k in KILLS:
            for f in (k - 6, k):
                i = int(f / FPS * SR)
                ln = int(0.03 * SR)
                x[i:i + ln] += 0.6 * np.sin(2 * np.pi * 900 * np.arange(ln) / SR) * np.exp(-np.arange(ln) / (0.008 * SR))
        pcm = np.clip(np.rint(x * 32767), -32768, 32767).astype(np.int16)
        for i in range(0, len(pcm), 1024):
            fr = av.AudioFrame.from_ndarray(pcm[None, i:i + 1024], format="s16", layout="mono")
            fr.sample_rate = SR
            for p in as_.encode(fr):
                c.mux(p)
        for p in as_.encode():
            c.mux(p)


def write_click_track(path):
    period = 60.0 / BPM
    n = int((PHASE + len(GAINS) * 4 * period + 1.0) * SR)
    x = np.zeros(n)
    rng = np.random.default_rng(7)
    for b, gain in enumerate(GAINS):
        for q in range(4):
            t = PHASE + (4 * b + q) * period
            i = int(round(t * SR))
            ln = min(n - i, int(0.2 * SR))
            tt = np.arange(ln) / SR
            x[i:i + ln] += (1.0 if q == 0 else 0.6) * gain * np.sin(2 * np.pi * (50 + 90 * np.exp(-tt / 0.03)) * tt) * np.exp(-tt / 0.08)
            j = int(round((t + period / 2) * SR))
            h = min(n - j, int(0.02 * SR))
            x[j:j + h] += 0.25 * gain * rng.uniform(-1, 1, h) * np.exp(-np.arange(h) / (0.004 * SR))
            if b in BASS:
                ln2 = min(n - i, int(period * SR))
                x[i:i + ln2] += 0.25 * np.sin(2 * np.pi * 55 * np.arange(ln2) / SR)
    x = x / np.max(np.abs(x)) * 0.9
    pcm = np.clip(np.rint(np.repeat(x[:, None], 2, axis=1) * 32767), -32768, 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def anchored_on_beats(pl, on):
    """Fix C own-kill mode (2026-12-10) only: each piece shows one own kill on a beat; with the synthetic kills 1.2 s
    apart the earlier kills also show, off the beat, in each piece's lead-up. So the check is per piece kill, tied to
    its own anchor (D513 review): the anchor's beat is the true beat nearest its planned output time (the planner puts
    it on that beat's frame, so within half a frame); the piece's kill is on the beat when a rendered kill (green
    onset) lands within one frame of that beat (the tolerance of every on-beat check here). A lead-up kill near the
    anchor never stands in for it: its error is measured to the anchor's beat, not to any beat.
    -> (piece kills, how many within one frame of their anchor beat, each one's error to its anchor beat in s)."""
    beats = [b - pl["songStart"] for b in TRUE_BEATS]
    fps = float(pl["fps"])
    err = []
    for p in pl["pieces"]:
        a = p.get("anchor")
        if not (a and a["kind"] == "kill"):
            continue
        beat = min(beats, key=lambda b: abs(b - a["outT"]))
        assert abs(a["outFrame"] / fps - beat) <= 0.5 / fps + 1e-6, f"anchor {a} is not on a beat's frame ({beat})"
        err.append(min((abs(t - beat) for t in on), default=9.0))
    ok = sum(1 for e in err if e <= 1 / fps + 1e-3)
    return len(err), ok, err or [0.0]


def green_onsets(path):
    """Output times (s) where the centre turns green (a kill's first frame), from the rendered frames."""
    onsets, prev, last_on = [], False, None
    with av.open(path) as c:
        st = c.streams.video[0]
        for i, fr in enumerate(c.decode(st)):
            a = fr.to_ndarray(format="rgb24").astype(np.int32)
            h, w = a.shape[:2]
            gx = a[:, :, 1] - (a[:, :, 0] + a[:, :, 2]) / 2  # green excess
            roi = gx[h // 2 - 6:h // 2 + 6, w // 2 - 6:w // 2 + 6]
            ring = np.concatenate([gx[h // 2 - 6:h // 2 + 6, w // 2 - 40:w // 2 - 24].ravel(),
                                   gx[h // 2 - 6:h // 2 + 6, w // 2 + 24:w // 2 + 40].ravel()])
            # relative to the grey around it: a white impact flash over the frame halves the green's chroma (YUV
            # blend; measured about +15 under a 0.5 flash against about 0 for the grey ring), so a kill under a flash is still seen on its first frame
            g = float(np.mean(roi) - np.mean(ring))
            on = g > 8
            # D513 follow-up: one kill is one onset. The square shows for 4 frames; under the 2-frame impact flash the
            # 2D kill sparks (no Blender) over the crosshair can dip its first frames to about +7, so it read on, off,
            # on (measured: 9.3, 6.7, 111.6 at the anchor, +1, +2; 9.3, 11.7, 146 with the sprites left out). A rise
            # within 3 frames of the last green frame continues that kill.
            if on and not prev and (last_on is None or i - last_on > 3):
                onsets.append(i / FPS)
            if on:
                last_on = i
            prev = on
    return onsets


def first_green_at(path, t0):
    """Source time (s, 1 ms) of the first frame at or after t0 that shows the green kill square (a fixture check)."""
    with av.open(path) as c:
        st = c.streams.video[0]
        c.seek(int(max(0.0, t0 - 1.0) / st.time_base), stream=st)
        for fr in c.decode(st):
            t = float(fr.pts * st.time_base)
            if t < t0 - 1e-6:
                continue
            a = fr.to_ndarray(format="rgb24").astype(np.int32)
            if int(((a[:, :, 1] > a[:, :, 0] + 60) & (a[:, :, 1] > a[:, :, 2] + 60)).sum()) > 50:
                return round(t, 3)
    return None


def flash_measure(path, w=192, h=108):
    """The fx test analyser (tools/fx-test.mjs analyseVideo, services/overlay-server/flash-detect.mjs)."""
    url = "file:///" + os.path.join(REPO, "tools", "fx-test.mjs").replace("\\", "/")
    js = (f"import({json.dumps(url)}).then(async m => {{ const r = await m.analyseVideo({json.dumps(path)}, "
          f"{{ sample: {{ width: {w}, height: {h} }}, fps: 60 }}); console.log(JSON.stringify(r)); }})"
          ".catch(e => { console.error(String(e)); process.exit(2); });")
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, timeout=300,
                       creationflags=NOWIN)
    if r.returncode != 0:
        raise AssertionError(r.stderr[-400:])
    return json.loads(r.stdout.strip().splitlines()[-1])


def smap_fixture(layout=(("intro", 4), ("drop", 8), ("breakdown", 2), ("drop", 8), ("outro", 4))):
    """A song map for the planner unit tests (the known grid of the click track; BD2 itself is tested elsewhere)."""
    n_beats = 4 * sum(b for _, b in layout)
    beats = [round(PHASE + k * 0.5, 4) for k in range(n_beats)]
    secs, t = [], PHASE
    for kind, bars in layout:
        secs.append({"kind": kind, "start": round(t, 4), "end": round(t + bars * 2.0, 4), "energyDb": -10.0})
        t += bars * 2.0
    return {"version": 1, "duration": round(t + 1.0, 3), "bpm": BPM, "period": 0.5, "phase": PHASE, "beatsPerBar": 4,
            "fit": {"rmsMs": 0.5, "inliers": 100, "libraryBpm": BPM}, "beats": beats, "downbeats": beats[::4],
            "sections": secs, "drops": [s["start"] for s in secs if s["kind"] == "drop"], "transients": []}


@unittest.skipUnless(np is not None, "numpy/PyAV missing (use the project venv)")
class PlannerTests(unittest.TestCase):
    """Planner rules on data only (no render)."""

    @classmethod
    def setUpClass(cls):
        import beatdrop  # noqa: PLC0415
        cls.bd = beatdrop
        cls.pl = beatdrop.plan(moments_doc(), smap_fixture(), max_sec=60)

    def test_plan_follows_its_schema(self):
        import reel_style as rs  # noqa: PLC0415 - the stdlib schema checker of RS2
        with open(os.path.join(REPO, "data", "schemas", "beatdrop-plan.schema.json"), encoding="utf-8") as f:
            sch = json.load(f)
        self.assertEqual(rs.schema_problems(self.pl, sch, "plan"), [])

    def test_structure(self):
        pl = self.pl
        parts = [p["part"] for p in pl["pieces"]]
        self.assertEqual(parts[0], "cold-open")
        self.assertIn("drop", parts)
        self.assertIn("breakdown", parts)
        self.assertEqual(parts[-1], "outro")
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")
        self.assertEqual(drop["anchor"]["frame"], KILLS[7], "the strongest kill is on the first drop")
        self.assertEqual(drop["anchor"]["outFrame"], round((TRUE_DROP - pl["songStart"]) * 60))
        for p in pl["pieces"]:
            if p["part"] in ("cold-open", "breakdown", "outro"):
                self.assertIsNone(p["anchor"])
                s0, s1 = p["src"]["start"], p["src"]["end"]
                self.assertFalse(any(s0 - 0.01 <= k / FPS <= s1 + 0.01 for k in KILLS), f"no kill in a calm piece {p}")
        for s in ("title", "hero", "credits"):
            self.assertIn(s, pl["slots"])
            self.assertIsNone(pl["slots"][s]["content"])
        self.assertAlmostEqual(pl["slots"]["title"]["end"], TRUE_DROP - pl["songStart"], places=3)

    def test_joins_are_frame_exact_and_cover_the_reel(self):
        f = 0
        for p in self.pl["pieces"]:
            self.assertEqual(p["outStart"], f)
            self.assertGreater(p["outFrames"], 0)
            f += p["outFrames"]
        self.assertEqual(f, self.pl["frames"])

    def test_anchors_on_beats_within_a_frame_and_speed_limits(self):
        beats = [b - self.pl["songStart"] for b in TRUE_BEATS]
        on = [p for p in self.pl["pieces"] if p.get("anchor") and p["anchor"]["onBeat"]]
        self.assertGreaterEqual(len(on), 20)
        for p in self.pl["pieces"]:
            self.assertGreaterEqual(p["speed"], 0.5)
            self.assertLessEqual(p["speed"], 2.0)
            a = p.get("anchor")
            if not a:
                continue
            # the anchor's source frame lands on its output frame: src start + (outFrame - outStart)/60 * speed
            land = p["src"]["start"] + (a["outFrame"] - p["outStart"]) / 60 * p["speed"]
            self.assertAlmostEqual(land, a["srcT"], delta=0.5 / 60)
            if a["onBeat"]:
                self.assertLessEqual(min(abs(a["outT"] - b) for b in beats), 1 / 60 + 1e-6)
            else:  # off-beat: half way between beats
                self.assertLessEqual(min(abs(a["outT"] - b - 0.25) for b in beats), 1 / 60 + 1e-6)
        share = self.pl["stats"]["onBeatShare"]
        self.assertGreaterEqual(share, 0.65)

    def test_style_targets_change_the_edit(self):
        style = {"id": "s1", "cuts": {"shotSec": 1.0, "ratePerMin": 60, "beatShare": 1.0}}
        pl = self.bd.plan(moments_doc(), smap_fixture(), style=style, max_sec=60)
        self.assertEqual(pl["targets"]["source"], "style:s1")
        body = [p for p in pl["pieces"] if p["part"] == "body"]
        self.assertTrue(all(p["anchor"]["onBeat"] for p in body if p.get("anchor")), "beat share 1: no off-beat piece")
        self.assertTrue(any(p["outFrames"] == 60 for p in body), "two beats per shot")
        self.assertGreater(pl["stats"]["medianShotSec"], self.pl["stats"]["medianShotSec"])

    def test_no_room_picks_another_moment(self):
        doc = moments_doc()
        # the strongest kill sits at the very start of the recording: no lead-in fits even at 0.5x, so another kill
        # takes the drop
        doc["moments"].append({"kind": "kill", "t": 0.05, "frame": 3, "strength": 1.0, "source": "synthetic", "status": "unverified"})
        doc["moments"].sort(key=lambda m: m["frame"])
        for m in doc["moments"]:
            if m["frame"] == KILLS[7] and m["kind"] == "kill":
                m["strength"] = 0.99
        pl = self.bd.plan(doc, smap_fixture(), max_sec=60)
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")
        self.assertNotEqual(drop["anchor"]["frame"], 3)
        self.assertEqual(drop["anchor"]["frame"], KILLS[7])

    def test_flashes_respaced(self):
        fl = [e for e in self.pl["effects"] if e["fn"] == "impact-flash"]
        times = sorted(e["at"] for e in fl if e["mode"] == "flash")
        for i, t in enumerate(times):
            self.assertLessEqual(sum(1 for u in times if t - 1.0 < u <= t), 3)
            if i:
                self.assertGreaterEqual(t - times[i - 1], 0.34 - 1e-6)
        self.assertTrue(any(e["mode"] == "pulse" for e in fl) or len(fl) == len(times))

    def test_first_drop_before_the_cold_open_minimum_wins(self):
        # review item 3: a drop at 2 bars (4.25 s) is before coldOpen.minSec (6 s): it stays the first drop, the cold
        # open is shortened and logged
        sm = smap_fixture((("intro", 2), ("drop", 8), ("breakdown", 2), ("drop", 8), ("outro", 4)))
        pl = self.bd.plan(moments_doc(), sm, max_sec=60)
        drop = next(p for p in pl["pieces"] if p["part"] == "drop")
        self.assertEqual(drop["anchor"]["outFrame"], round(4.25 * 60))
        self.assertEqual(pl["song"]["firstDrop"], 4.25)
        self.assertEqual(pl["song"]["dropAt"], 4.25)
        self.assertNotIn("firstDropMissed", pl)
        self.assertTrue(any("cold open shortened" in m for m in pl["log"]), pl["log"])
        self.assertTrue(all(p["part"] == "cold-open" for p in pl["pieces"] if p["outStart"] < drop["outStart"]))

    def test_first_drop_too_early_is_recorded_not_relabelled(self):
        # a drop after 1 bar (2.25 s) leaves no room for the shortest intro (coldOpen.minBars 2): firstDropMissed with
        # the reason; the kill goes on the next drop, which is not called the first drop
        sm = smap_fixture((("intro", 1), ("drop", 4), ("breakdown", 2), ("drop", 8), ("outro", 4)))
        pl = self.bd.plan(moments_doc(), sm, max_sec=60)
        self.assertEqual(pl["firstDropMissed"]["at"], 2.25)
        self.assertIn("shortest intro", pl["firstDropMissed"]["reason"])
        self.assertTrue(any(m.startswith("firstDropMissed") for m in pl["log"]))
        self.assertIsNone(pl["song"]["firstDrop"])
        self.assertEqual(pl["song"]["dropAt"], 2.25 + 6 * 2.0)
        import reel_style as rs  # noqa: PLC0415
        with open(os.path.join(REPO, "data", "schemas", "beatdrop-plan.schema.json"), encoding="utf-8") as f:
            self.assertEqual(rs.schema_problems(pl, json.load(f), "plan"), [])

    def test_lead_in_holds_no_other_kill(self):
        # review item 4: two close kills: a weaker kill 0.3 s before the strongest one sits inside the drop piece's
        # lead-in at speed 1; the lead-in is trimmed (slower) or another moment is picked, never an off-beat kill
        doc = moments_doc()
        near = KILLS[7] - 18
        doc["moments"].append({"kind": "kill", "t": round(near / FPS, 4), "frame": near, "strength": 0.4,
                               "source": "synthetic", "status": "unverified"})
        doc["moments"].sort(key=lambda m: m["frame"])
        pl = self.bd.plan(doc, smap_fixture(), max_sec=60)
        for p, d in ((self.pl, moments_doc()), (pl, doc)):
            kill_ts = [m["frame"] / FPS for m in d["moments"] if m["kind"] == "kill"]
            for q in p["pieces"]:
                a = q.get("anchor")
                if not a:
                    continue
                others = [t for t in kill_ts if abs(t - a["srcT"]) > 1e-3 and q["src"]["start"] <= t <= q["src"]["end"]]
                self.assertEqual(others, [], f"another kill inside an anchored piece {q}")
        drop = next(q for q in pl["pieces"] if q["part"] == "drop")
        self.assertEqual(drop["anchor"]["frame"], KILLS[7])
        self.assertGreater(drop["src"]["start"], near / FPS)

    def test_bright_dark_cuts_count_as_flashes(self):
        # review item 1: cuts between dark and bright shots are flashes in the same 3/s budget: impact flashes yield,
        # a cut over the budget gets a luma-matched dissolve
        def luma(t):
            return 0.9 if int(t * 3) % 2 else 0.03
        pl = self.bd.plan(moments_doc(), smap_fixture(), max_sec=60, luma=luma)
        cuts = pl["cuts"]
        self.assertGreater(len(cuts), 10)
        self.assertEqual(self.pl["cuts"], [], "no luma probe, no cut check")
        soft = {e["at"] for e in pl["effects"] if e["fn"] == "cut-soften"}
        self.assertEqual(soft, {c["at"] for c in cuts if c["softened"]})
        pulses = lambda p: sum(1 for e in p["effects"] if e["fn"] == "impact-flash" and e["mode"] == "pulse")  # noqa: E731
        self.assertGreater(pulses(pl), pulses(self.pl), "impact flashes yield to the cuts")
        # replay the budget as the checker counts (R1 phase 6b, D455): a cut is one transition, a flash two; every window
        # that holds a flash stays within flash.plannedTransitionsPerSec, and each flash is min gap from every event
        import beatdrop_fx as bfx  # noqa: PLC0415
        budget = self.bd.planned_budget(self.bd.load_config()["flash"])
        flashes = [e["at"] for e in pl["effects"] if e["fn"] == "impact-flash" and e["mode"] == "flash"]
        frames = [round(c["at"] * FPS) for c in cuts] + [f for t in flashes for f in (round(t * FPS), round(t * FPS) + 2)]
        fl_frames = [f for t in flashes for f in (round(t * FPS), round(t * FPS) + 2)]
        self.assertLessEqual(bfx.window_peak(frames, FPS, only=fl_frames), budget)
        for t in flashes:
            self.assertTrue(all(abs(t - k) >= 0.34 - 1e-6 for k in [c["at"] for c in cuts] + flashes if k != t))
        g = bfx.graph(pl["effects"], {"width": W, "height": H})
        self.assertTrue("color=black@" in g or "color=white@" in g)
        import reel_style as rs  # noqa: PLC0415
        with open(os.path.join(REPO, "data", "schemas", "beatdrop-plan.schema.json"), encoding="utf-8") as f:
            self.assertEqual(rs.schema_problems(pl, json.load(f), "plan"), [])

    def test_cuts_over_the_budget_are_softened(self):
        # at 120 bpm a piece is at least one beat (2 cuts/s), so the plan above never needs it: cuts every 0.2 s
        # (a fast song) go over 3/s and the ones that do not fit get the dissolve
        import beatdrop_fx as bfx  # noqa: PLC0415
        cuts = [{"at": round(0.2 * i, 4), "from": 0.03 if i % 2 else 0.9, "to": 0.9 if i % 2 else 0.03} for i in range(1, 11)]
        fl = [{"fn": "impact-flash", "at": 0.5, "params": bfx.params_for("impact-flash")}]
        out = bfx.space_flashes(fl, 3, 0.34, cuts=cuts, soften_frames=3)
        # a softened cut still counts (a dissolve is still a brightness change): after the first, every cut 0.2 s on
        # is under min gap
        self.assertEqual([c["softened"] for c in cuts], [False] + [True] * 9)
        self.assertEqual(sum(1 for e in out if e["fn"] == "cut-soften"), sum(1 for c in cuts if c["softened"]))
        self.assertEqual(next(e for e in out if e["fn"] == "impact-flash")["mode"], "pulse")

    def test_cut_in_one_third_window_counts(self):
        """R1 phase 6b (D455): the checker counts a transition in any one-third window, so a cut whose whole-frame mean
        barely moves but whose corner jumps counts too (LumaProbe.windows on the 16x9 grid)."""
        import beatdrop as bd  # noqa: PLC0415
        dark = [0.02] * 144
        corner = list(dark)
        for y in range(3):
            for x in range(5):
                corner[y * 16 + x] = 0.6
        a, b = bd.grid_windows(dark, 16, 9), bd.grid_windows(corner, 16, 9)
        self.assertEqual(len(a), 17)
        self.assertLess(abs(a[0] - b[0]), 0.1, "the whole-frame mean stays under the jump")
        self.assertGreaterEqual(max(abs(x - y) for x, y in zip(a, b)), 0.1)

        class Probe:
            def __init__(self):
                self.n = 0

            def __call__(self, t):
                return round(sum(self.grid(t)) / 144, 4)

            def grid(self, t):
                return corner if int(t * 3) % 2 else dark

            def windows(self, t):
                return bd.grid_windows(self.grid(t), 16, 9)
        pl = self.bd.plan(moments_doc(), smap_fixture(), max_sec=60, luma=Probe())
        mean_only = self.bd.plan(moments_doc(), smap_fixture(), max_sec=60, luma=lambda t: Probe()(t))
        self.assertGreater(len(pl["cuts"]), 5)
        self.assertEqual(mean_only["cuts"], [])

    def test_soften_matches_the_outgoing_level(self):
        import beatdrop_fx as bfx  # noqa: PLC0415
        p = bfx.soften_params(0.05, 0.9, 3)
        self.assertEqual(p["colour"], "black")
        self.assertAlmostEqual(0.9 ** (1 / 2.2) * (1 - p["alpha"]), 0.05 ** (1 / 2.2), places=3)
        q = bfx.soften_params(0.9, 0.05, 3)
        self.assertEqual(q["colour"], "white")
        sb = 0.05 ** (1 / 2.2)
        self.assertAlmostEqual(sb + q["alpha"] * (1 - sb), 0.9 ** (1 / 2.2), places=3)

    def test_game_sound_cutouts(self):
        p = next(p for p in self.pl["pieces"] if p["part"] == "drop")
        self.assertEqual(p["game"]["gain"], 0.2)
        a = (p["anchor"]["outFrame"] - p["outStart"]) / 60
        self.assertTrue(any(lo <= a <= hi for lo, hi in p["game"]["keep"]), "the kill sound is kept on its beat")

    def test_render_argv_one_audio_encode_and_old_calls_unchanged(self):
        import clip_montage as mont  # noqa: PLC0415
        argv = self.bd.render_argv(self.pl, "ffmpeg", "rec.mkv", {"width": W, "height": H}, ["-c:v", "libopenh264"],
                                   ["-c:a", "aac", "-b:a", "160k"], "music.wav", "out.mp4")
        self.assertEqual(argv.count("-c:a"), 1)
        g = argv[argv.index("-filter_complex") + 1]
        self.assertIn("alimiter", g)
        self.assertNotIn("sidechaincompress", g)
        self.assertEqual(g.count("lut3d"), 0)
        self.assertIn("[fxout]", g.replace("[vout]", "[fxout]"))
        plain = [{"start": 1.0, "end": 3.0}, {"start": 5.0, "end": 6.5}]
        a1 = mont.render_argv("ffmpeg", "s.mp4", plain, {"width": W, "height": H}, ["-c:v", "x"], ["-c:a", "aac"], 80, "o.mp4")
        g1 = a1[a1.index("-filter_complex") + 1]
        for word in ("atempo", "tpad", "volume=", "[fx"):
            self.assertNotIn(word, g1)

    def test_fx_timing_limits_and_flash_manifests(self):
        import beatdrop_fx as bfx  # noqa: PLC0415
        lb = bfx.manifest("letterbox")["params"]
        self.assertLess(lb["safeRanges"]["inMs"][1], 600)
        self.assertLess(lb["safeRanges"]["outMs"][1], 400)
        for fn in bfx.FUNCTIONS:
            m = bfx.manifest(fn)
            self.assertLessEqual(m["flashesPerSec"], 3)
            self.assertEqual(m["format"], "post-render")
        wp = bfx.manifest("whip-pan")["params"]["safeRanges"]["frames"]
        self.assertEqual(wp, [6, 10])
        self.assertEqual(bfx.params_for("impact-flash", {"maxPerSec": 9})["maxPerSec"], 3, "clamped to the limit")


class StopGuardTests(unittest.TestCase):
    """run_tool(stop=): the guard BeatDrop renders run under (review item 2)."""

    def test_stream_starting_as_the_child_exits_discards_it(self):
        # review round 2, item 1: the child ends before any poll; the look after its exit sees on air
        import clip_common as cc  # noqa: PLC0415
        looks = {"n": 0}

        def stop():
            looks["n"] += 1
            return True  # on air by the time the child has ended
        r = cc.run_tool([sys.executable, "-c", "print('done')"], stop=stop, poll_sec=30)
        self.assertEqual(r.returncode, cc.STOPPED_RC)
        self.assertEqual(r.stdout, "", "output discarded")
        self.assertEqual(looks["n"], 1)
        r = cc.run_tool([sys.executable, "-c", "print('done')"], stop=lambda: None, poll_sec=30)
        self.assertEqual(r.returncode, 0, "the caller decides unknown; this stop() says None = not stop")

    def test_stop_kills_the_child(self):
        import time  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        t0 = time.monotonic()
        state = {"n": 0}

        def stop():
            state["n"] += 1
            return state["n"] >= 3  # the stream starts on the third look
        r = cc.run_tool([sys.executable, "-c", "import time; time.sleep(60)"], stop=stop, poll_sec=0.2)
        self.assertEqual(r.returncode, cc.STOPPED_RC)
        self.assertIn("stopped: on air", r.stderr)
        self.assertLess(time.monotonic() - t0, 20)

    @unittest.skipUnless(os.name == "nt", "kill-on-close job is Windows")
    def test_stop_ends_the_whole_tree(self):
        # review round 3, item 1: a stopped child's own children (node's ffmpeg) end with it
        import time  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdtree-")
        try:
            pidf = os.path.join(tmp, "grandchild.pid")
            code = ("import subprocess, sys, time; "
                    f"g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], creationflags={NOWIN}); "
                    f"open({pidf!r}, 'w').write(str(g.pid)); time.sleep(120)")
            r = cc.run_tool([sys.executable, "-c", code], stop=lambda: os.path.exists(pidf), poll_sec=0.2)
            self.assertEqual(r.returncode, cc.STOPPED_RC)
            with open(pidf, encoding="utf-8") as f:
                gpid = int(f.read())
            time.sleep(1.0)
            out = subprocess.run(["tasklist", "/FI", f"PID eq {gpid}", "/NH"], capture_output=True, text=True,
                                 creationflags=NOWIN).stdout
            self.assertNotIn(str(gpid), out, "the grandchild was ended with the child")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_sweep_matches_only_its_own_names(self):
        # review rounds 3-6: only beatdrop-<10-12 hex>.mp4 / .mp4.part, and only when provably superseded
        import beatdrop  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdsweep-")
        try:
            names = ["beatdrop-notes.mp4", "other.mp4.part", "beatdrop-aaaaaaaaaaaa.mp4",
                     "beatdrop-bbbbbbbbbbbb.mp4.part", "beatdrop-cccccccccccc.mp4", "beatdrop-plan.json",
                     "beatdrop-eeeeeeeeee.mp4", "beatdrop-fffffffff.mp4"]  # 10 hex: c370e5c names; 9 hex: not ours
            for n in names:
                open(os.path.join(tmp, n), "wb").close()
            render = os.path.join(tmp, "render.json")
            with open(render, "w", encoding="utf-8") as f:
                json.dump(_render_doc(["beatdrop-aaaaaaaaaaaa.mp4"]), f)
            gone = beatdrop.sweep_videos(tmp, render)
            self.assertEqual(sorted(gone), ["beatdrop-bbbbbbbbbbbb.mp4.part", "beatdrop-cccccccccccc.mp4",
                                            "beatdrop-eeeeeeeeee.mp4"])
            self.assertEqual(sorted(os.listdir(tmp)), sorted(["beatdrop-notes.mp4", "other.mp4.part",
                                                               "beatdrop-aaaaaaaaaaaa.mp4", "beatdrop-plan.json",
                                                               "beatdrop-fffffffff.mp4", "render.json"]))
            # review round 6, item 1: no positive evidence of a different current video = nothing removed
            old = ["beatdrop-dddddddddddd.mp4", "beatdrop-111111111111.mp4.part"]
            for n in old:
                open(os.path.join(tmp, n), "wb").close()
            for bad in ("{ not json", {"tool": "clipper.beatdrop", "musicRecords": None, "clips": []}, {"clips": {}},
                        {"no": "clips"}, [], _render_doc([]), _render_doc(["beatdrop-999999999999.mp4"]),
                        _render_doc(["beatdrop-notes.mp4"]), _render_doc(["../beatdrop-aaaaaaaaaaaa.mp4"])):
                with open(render, "w", encoding="utf-8") as f:
                    f.write(bad) if isinstance(bad, str) else json.dump(bad, f)
                self.assertIsNone(beatdrop.current_videos(render, tmp), bad)
                self.assertEqual(beatdrop.sweep_videos(tmp, render), [], bad)
            self.assertEqual(beatdrop.sweep_videos(tmp, tmp), [], "a folder, not a file: OSError other than absent")
            self.assertTrue(all(os.path.exists(os.path.join(tmp, n)) for n in old + ["beatdrop-aaaaaaaaaaaa.mp4"]))
            # this run's own names are kept even when superseded
            with open(render, "w", encoding="utf-8") as f:
                json.dump(_render_doc(["beatdrop-aaaaaaaaaaaa.mp4"]), f)
            self.assertEqual(beatdrop.sweep_videos(tmp, render, keep={"beatdrop-111111111111.mp4.part"}),
                             ["beatdrop-dddddddddddd.mp4"])
            # render.json absent: only part files are orphans
            os.remove(render)
            self.assertEqual(beatdrop.current_videos(render, tmp), set())
            self.assertEqual(beatdrop.sweep_videos(tmp, render), ["beatdrop-111111111111.mp4.part"])
            self.assertTrue(os.path.exists(os.path.join(tmp, "beatdrop-aaaaaaaaaaaa.mp4")))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_lock_is_free_again_after_an_on_air_stop_or_not_started(self):
        # coordinator 2026-11-21: every exit of make() releases the heavy-job lock in this process
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdrelock-")
        saved = beatdrop._make_locked
        try:
            def on_air(res, *a, started=None, **k):
                raise beatdrop.OnAir("on air")

            def not_started(res, *a, started=None, **k):
                beatdrop._not_started(subprocess.CompletedProcess([], cc.NO_JOB_RC, "", "not run"))

            def boom(res, *a, started=None, **k):
                raise RuntimeError("unexpected")
            for fake, want in ((on_air, beatdrop.STOPPED_ON_AIR), (not_started, beatdrop.NOT_STARTED), (boom, None)):
                beatdrop._make_locked = fake
                if want is None:
                    with self.assertRaises(RuntimeError):
                        beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False, lock_dir=tmp)
                else:
                    res = beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False, lock_dir=tmp)
                    self.assertEqual(res["status"], want)
                with cc.HeavyJobLock(tmp, job="after") as lk:
                    self.assertTrue(lk.held, fake.__name__)
        finally:
            beatdrop._make_locked = saved
            shutil.rmtree(tmp, ignore_errors=True)

    def test_own_part_delete_is_retried_while_it_is_held(self):
        # coordinator 2026-11-21: a part file a just-ended child (or a scanner) still holds is removed once freed
        import threading  # noqa: PLC0415
        import beatdrop  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bddrop-")
        try:
            part = os.path.join(tmp, "beatdrop-aaaaaaaaaaaa.mp4.part")
            fh = open(part, "wb")
            if os.name == "nt":  # an open handle blocks the delete on Windows
                threading.Timer(0.5, fh.close).start()
            else:
                fh.close()
            self.assertTrue(beatdrop._drop(part))
            self.assertFalse(os.path.exists(part))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_orphan_sweep_waits_for_the_first_started_child(self):
        # review round 6, item 2: a job that cannot start its render sweeps nothing; once it started, it does
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdfirst-")

        class Lock:
            def __init__(self, *a, **k):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        saved = (cc.HeavyJobLock, beatdrop._make_locked)
        try:
            cur, orphan = "beatdrop-aaaaaaaaaaaa.mp4", "beatdrop-bbbbbbbbbbbb.mp4.part"
            for n in (cur, orphan):
                open(os.path.join(tmp, n), "wb").close()
            render = os.path.join(tmp, "render.json")
            with open(render, "w", encoding="utf-8") as f:
                json.dump(_render_doc([cur]), f)

            def not_started(res, *a, started=None, **k):
                beatdrop._not_started(subprocess.CompletedProcess([], cc.NO_JOB_RC, "", "not run"))
            cc.HeavyJobLock, beatdrop._make_locked = Lock, not_started
            res = beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False, render_json=render,
                                write_render=lambda r: None)
            self.assertEqual(res["status"], beatdrop.NOT_STARTED)
            self.assertTrue(os.path.exists(os.path.join(tmp, orphan)), "no sweep before a child started")
            own = "beatdrop-cccccccccccc.mp4"

            def runs(res, *a, started=None, **k):
                open(os.path.join(tmp, own + ".part"), "wb").close()
                started({own, own + ".part"})
                self.assertTrue(os.path.exists(os.path.join(tmp, own + ".part")), "own part kept")
                raise beatdrop.OnAir("on air")
            beatdrop._make_locked = runs
            beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False, render_json=render,
                          write_render=lambda r: None)
            self.assertFalse(os.path.exists(os.path.join(tmp, orphan)), "swept once the render started")
            self.assertTrue(os.path.exists(os.path.join(tmp, cur)))
        finally:
            cc.HeavyJobLock, beatdrop._make_locked = saved
            shutil.rmtree(tmp, ignore_errors=True)

    def test_probe_not_started_is_not_a_generic_error(self):
        # review round 6, item 2: media_info/probe map NO_JOB_RC to NotStarted (clipper: exit 5, nothing written)
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        saved = cc.run_tool
        try:
            cc.run_tool = lambda *a, **k: subprocess.CompletedProcess([], cc.NO_JOB_RC, "", "not run")
            with self.assertRaises(beatdrop.NotStarted):
                cc.media_info("ffprobe", "rec.mkv")
        finally:
            cc.run_tool = saved

    @unittest.skipUnless(os.name == "nt", "tasklist: Windows")
    def test_host_running_unknown_counts_as_running(self):
        # review round 6, item 3
        import clip_common as cc  # noqa: PLC0415
        saved = cc.run_tool
        try:
            for r in ((cc.NO_JOB_RC, "", "not run"), (1, "", "ERROR"), (0, "", "ERROR: access denied")):
                cc.run_tool = lambda *a, r=r, **k: subprocess.CompletedProcess([], *r)
                self.assertTrue(cc.host_running(), r)
            cc.run_tool = lambda *a, **k: subprocess.CompletedProcess(
                [], 0, "INFO: No tasks are running which match the specified criteria.\r\n", "")
            self.assertFalse(cc.host_running(), "a clean no-match")
            cc.run_tool = lambda *a, **k: subprocess.CompletedProcess([], 0, '"ujwalam-host.exe","1234"\r\n', "")
            self.assertTrue(cc.host_running())
        finally:
            cc.run_tool = saved

    def test_sweeps_and_on_air_cleanup_run_inside_the_lock_and_touch_only_own_files(self):
        # review round 3, items 2 and 3: make() sweeps while holding the heavy-job lock; on air it removes only
        # this run's own part file
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdlock-")
        held = {"now": False, "sweeps": []}

        class Lock:
            def __init__(self, *a, **k):
                pass

            def __enter__(self):
                held["now"] = True
                return self

            def __exit__(self, *a):
                held["now"] = False
        own = os.path.join(tmp, "beatdrop-dddddddddddd.mp4.part")
        others = [os.path.join(tmp, n) for n in ("someone-else.mp4.part", "beatdrop-notes.mp4")]

        def fake_locked(res, *a, started=None, **k):
            res["part"] = own
            open(own, "wb").close()
            started({os.path.basename(own), os.path.basename(own)[:-5]})  # the render started: orphan sweep
            raise beatdrop.OnAir("on air during the render")
        real_sweep = beatdrop.sweep_videos

        def sweep(wd, render_json, keep=()):
            held["sweeps"].append(held["now"])
            return real_sweep(wd, render_json, keep)
        saved = (cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos)
        try:
            for f in others:
                open(f, "wb").close()
            cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos = Lock, fake_locked, sweep
            res = beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False,
                                render_json=os.path.join(tmp, "render.json"), write_render=lambda r: None)
            self.assertEqual(res["status"], "stopped: on air")
            self.assertNotIn("part", res)
            self.assertEqual(held["sweeps"], [True], "the orphan sweep ran inside the lock")
            self.assertFalse(os.path.exists(own))
            self.assertTrue(all(os.path.exists(f) for f in others), "other files survive")
        finally:
            cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos = saved
            shutil.rmtree(tmp, ignore_errors=True)

    def test_a_child_that_cannot_start_safely_is_not_a_failed_render(self):
        # review round 5, item 3: NO_JOB_RC -> "not started": no render.json write, no second sweep, nothing removed
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdns-")
        calls = {"write": 0, "sweeps": 0}

        class Lock:
            def __init__(self, *a, **k):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_locked(res, *a, **k):
            beatdrop._not_started(subprocess.CompletedProcess([], cc.NO_JOB_RC, "", "no process job: not run"))
        real_sweep = beatdrop.sweep_videos

        def sweep(wd, render_json, keep=()):
            calls["sweeps"] += 1
            return real_sweep(wd, render_json, keep)
        saved = (cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos)
        try:
            old = os.path.join(tmp, "beatdrop-aaaaaaaaaaaa.mp4")
            open(old, "wb").close()
            render = os.path.join(tmp, "render.json")
            with open(render, "w", encoding="utf-8") as f:
                json.dump(_render_doc(["beatdrop-aaaaaaaaaaaa.mp4"]), f)
            before = open(render, encoding="utf-8").read()
            cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos = Lock, fake_locked, sweep

            def write(r):
                calls["write"] += 1
            res = beatdrop.make("rec.mkv", {}, tmp, tmp, "ffmpeg", [], [], live=lambda: False,
                                render_json=render, write_render=write)
            self.assertEqual(res["status"], beatdrop.NOT_STARTED)
            self.assertEqual(calls, {"write": 0, "sweeps": 0}, "review round 6: no sweep at all when no child started")
            self.assertTrue(os.path.exists(old))
            self.assertEqual(open(render, encoding="utf-8").read(), before)
        finally:
            cc.HeavyJobLock, beatdrop._make_locked, beatdrop.sweep_videos = saved
            shutil.rmtree(tmp, ignore_errors=True)

    def test_timeout_is_kept_however_long_the_poll(self):
        # review round 5, item 4: the wait is capped by the deadline (a long poll_sec does not stretch the timeout)
        import time  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        t = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            cc.run_tool([sys.executable, "-c", "import time; time.sleep(3)"], timeout=1, poll_sec=30)
        self.assertLess(time.monotonic() - t, 2.8)
        with self.assertRaises(subprocess.TimeoutExpired):  # unguarded runs keep it too
            cc.run_tool([sys.executable, "-c", "import time; time.sleep(3)"], timeout=1, poll_sec=30, stop=lambda: False)

    @unittest.skipIf(os.name == "nt", "process groups: POSIX")
    def test_posix_group_is_ended_after_a_normal_exit(self):
        # review round 5, item 1: a descendant left behind by a child that exits normally is ended with the group
        import time  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdpg-")
        try:
            pidf = os.path.join(tmp, "g.pid")
            code = ("import subprocess, sys; "
                    f"g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], creationflags={NOWIN}); "
                    f"open({pidf!r}, 'w').write(str(g.pid))")
            self.assertEqual(cc.run_tool([sys.executable, "-c", code]).returncode, 0)
            with open(pidf, encoding="utf-8") as f:
                gpid = int(f.read())
            time.sleep(0.5)
            try:
                os.waitpid(gpid, os.WNOHANG)
            except ChildProcessError:
                pass
            with self.assertRaises(OSError):
                os.kill(gpid, 0)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    @unittest.skipUnless(os.name == "nt", "kill-on-close job is Windows")
    def test_unguarded_child_is_in_the_job_from_its_start(self):
        # review round 4, item 1 a/b: no watch, no stop: the child is still in the job (assigned while suspended),
        # so a grandchild it starts at once is ended when run_tool returns
        import time  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdjob-")
        try:
            pidf = os.path.join(tmp, "g.pid")
            code = ("import subprocess, sys; "
                    f"g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], creationflags={NOWIN}); "
                    f"open({pidf!r}, 'w').write(str(g.pid))")
            r = cc.run_tool([sys.executable, "-c", code])
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(pidf, encoding="utf-8") as f:
                gpid = int(f.read())
            time.sleep(1.0)
            out = subprocess.run(["tasklist", "/FI", f"PID eq {gpid}", "/NH"], capture_output=True, text=True,
                                 creationflags=NOWIN).stdout
            self.assertNotIn(str(gpid), out)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    @unittest.skipUnless(os.name == "nt", "kill-on-close job is Windows")
    def test_no_job_means_a_guarded_run_runs_nothing(self):
        # review round 4, item 1 c
        import clip_common as cc  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdnojob-")
        saved = cc.kill_on_close_job
        try:
            mark = os.path.join(tmp, "ran")
            code = f"open({mark!r}, 'w').write('x')"
            cc.kill_on_close_job = lambda h: None
            r = cc.run_tool([sys.executable, "-c", code], stop=lambda: False)
            self.assertEqual(r.returncode, cc.NO_JOB_RC)
            self.assertFalse(os.path.exists(mark), "nothing ran")
            r = cc.run_tool([sys.executable, "-c", code])
            self.assertEqual(r.returncode, cc.NO_JOB_RC, "review round 5: no job-less path, unguarded runs too")
            self.assertIn("not run", r.stderr)
            self.assertFalse(os.path.exists(mark))
        finally:
            cc.kill_on_close_job = saved
            shutil.rmtree(tmp, ignore_errors=True)

    def test_no_stop_runs_to_the_end(self):
        import clip_common as cc  # noqa: PLC0415
        r = cc.run_tool([sys.executable, "-c", "print('ok')"], stop=lambda: False, poll_sec=0.2)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout.strip(), "ok")


def _clip_music_settings(data_dir, folder):
    """Settings > Clips > Clip look > Music with My music folder ticked and set (what the studio saves)."""
    with open(os.path.join(data_dir, "settings.json"), "w", encoding="utf-8") as f:
        json.dump({"clips": {"look": {"music": {"sources": ["folder"], "folder": folder, "packOffered": True,
                                                "aiOffered": True}}}}, f)


@unittest.skipUnless(np is not None, "numpy/PyAV missing (use the project venv)")
class MusicChoiceTests(unittest.TestCase):
    """D476: no Montage music folder: the song comes from Settings > Clips music (My music folder) the way normal reels
    pick it; the song map and the beat-locked plan work with it. Never the made-here bed."""

    def test_folder_song_from_the_clip_music_settings(self):
        import beatdrop  # noqa: PLC0415
        import clip_common as cc  # noqa: PLC0415
        import clip_publish  # noqa: PLC0415
        import song_map  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdfo-")
        try:
            self.assertEqual(beatdrop.pick_music(tmp, None, ("x",)), (None, None))
            self.assertEqual(beatdrop.pick_music(tmp, {"on": True, "folder": ""}, ("x",), live=lambda: False), (None, None))
            folder = os.path.join(tmp, "songs")
            os.makedirs(folder)
            write_click_track(os.path.join(folder, "beat.wav"))
            _clip_music_settings(tmp, folder)
            song, rec = beatdrop.pick_clip_music(tmp, ("rec.mkv", "beatdrop"), 68.0, live=lambda: False)
            self.assertIsNotNone(song, "the folder song is used without Montage music")
            self.assertEqual(os.path.normcase(song["path"]), os.path.normcase(os.path.join(folder, "beat.wav")))
            self.assertEqual(rec["source"], "folder")
            self.assertFalse(cc.synth_bed(rec))
            self.assertEqual(clip_publish.music_provenance({"music": rec}, records=True)["source"], "user-folder")
            sm = song_map.song_map(song["path"], song["root"], live=lambda: False)
            pl = beatdrop.plan(moments_doc(), sm, max_sec=60)
            drop = next(p for p in pl["pieces"] if p["part"] == "drop")
            self.assertTrue(drop["anchor"]["onBeat"], "the beat mapping works with a folder song")
            # a retake finds the same song again by its track id
            again, rec2 = beatdrop.retake_song(tmp, rec, tmp, 60, beatdrop.load_config(), ("rec.mkv", "beatdrop"),
                                               live=lambda: False)
            self.assertEqual((again, rec2), (song, rec))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class NoSongTests(unittest.TestCase):
    """D476: no usable song anywhere: no BeatDrop is made (the plan is cut to a song) and nothing is written; never
    the made-here bed."""

    def test_no_song_no_beatdrop_nothing_written(self):
        import beatdrop  # noqa: PLC0415
        tmp = tempfile.mkdtemp(prefix="ujw-bdns-")
        try:
            self.assertEqual(beatdrop.pick_clip_music(tmp, ("x",), 60.0, live=lambda: False), (None, None))
            _clip_music_settings(tmp, os.path.join(tmp, "empty"))  # a folder that does not exist
            self.assertEqual(beatdrop.pick_clip_music(tmp, ("x",), 60.0, live=lambda: False), (None, None))
            wd = os.path.join(tmp, "wd")
            res = beatdrop.make("rec.mkv", {"moments": []}, wd, tmp, "ffmpeg", [], [], live=lambda: False,
                                lock_dir=tmp, write_render=lambda r: self.fail("render.json written"))
            self.assertEqual(res["status"], beatdrop.NO_MUSIC)
            self.assertIn("no usable song", res["reason"])
            self.assertIsNone(res["music"])
            self.assertEqual([f for f in os.listdir(wd) if f.endswith((".wav", ".mp4", ".part"))], [])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


@unittest.skipUnless(np is not None and HAVE_TOOLS, "numpy/PyAV, ffmpeg or node missing")
class FootageFlashTests(unittest.TestCase):
    """R1 phase 6b (D455): the footage's own flashes are counted before the render."""

    def test_zigzag_matches_the_checker(self):
        import beatdrop  # noqa: PLC0415
        node = shutil.which("node")
        if not node:
            self.skipTest("node not found")
        series = [0.3, 0.3, 0.45, 0.2, 0.2, 0.44, 0.45, 0.25, 0.9, 0.95, 0.85, 0.3, 0.31, 0.32]
        mod = "file:///" + os.path.join(REPO, "services", "overlay-server", "flash-detect.mjs").replace("\\", "/")
        js = (f"import {{ generalTransitions }} from '{mod}'; "
              f"console.log(JSON.stringify(generalTransitions({json.dumps(series)})));")
        r = subprocess.run([node, "--input-type=module", "-e", js], capture_output=True, text=True, timeout=60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(beatdrop._zigzag_ends(series, 0.1, 0.8), json.loads(r.stdout))

    def test_flashes_make_room_for_footage(self):
        import beatdrop_fx as bfx  # noqa: PLC0415
        hits = [{"fn": "impact-flash", "at": 1.0 + 0.4 * i, "params": {"frames": 4}} for i in range(3)]
        free = bfx.space_flashes([dict(h) for h in hits], 3, 0.34, fps=60, budget=6)
        self.assertEqual(sum(1 for e in free if e["fn"] == "impact-flash" and e.get("mode") != "pulse"), 3)
        footage = [[60 + 6 * k for k in range(5)]]  # 5 transitions from gunfire inside the same second
        busy = bfx.space_flashes([dict(h) for h in hits], 3, 0.34, fps=60, budget=6, fixed=footage)
        kept = [e for e in busy if e["fn"] == "impact-flash" and e.get("mode") != "pulse"]
        self.assertEqual(len(kept), 0, "every flash would push the window over 6 transitions")

    def test_v_framing_is_scanned_too(self):
        import beatdrop  # noqa: PLC0415
        from unittest import mock  # noqa: PLC0415
        calls = []

        def ft(ffmpeg, src, wd, a, d, sample, stop=None, graph=None, **kw):  # D534: decoders, name
            calls.append((src, graph))
            return [[src] for _ in range(26)]
        vert = {"src": "v.mkv", "layout": {"kind": "crop", "centerX": 0.5}, "iw": 1920, "ih": 1080,
                "frame": {"width": 1080, "height": 1920}}
        with mock.patch.object(beatdrop, "footage_luma", ft):
            got = beatdrop.footage_scanner("ffmpeg", "h.mkv", ".", {"sample": {}}, None, vert)(1.0, 2.0)
        self.assertEqual(len(got), 52, "26 H windows, then 26 V windows")
        self.assertEqual((got[0], got[26]), (["h.mkv"], ["v.mkv"]), "H first, V second (D534: decoded side by side)")
        calls.sort(key=lambda c: c[0] != "h.mkv")
        self.assertEqual(calls[0], ("h.mkv", None))
        self.assertEqual(calls[1][0], "v.mkv")
        self.assertIn("crop=", calls[1][1])
        # footage_scan keeps every window; the cut between two pieces is counted where the footage jumps across it,
        # and a slowed piece repeats its frames
        fl = {"cutDelta": 0.1, "darkerBelow": 0.8}
        pl = {"fps": 60, "pieces": [{"src": {"start": 0, "end": 1}, "speed": 1, "outStart": 0, "outFrames": 6},
                                    {"src": {"start": 5, "end": 6}, "speed": 0.5, "outStart": 6, "outFrames": 6}]}
        dark, bright = [0.05] * 6, [0.05, 0.05, 0.5, 0.5, 0.5, 0.5]

        def sc(a, d):
            return [dark if a < 2 else dark] * 26 + [dark if a < 2 else bright] + [dark] * 25
        per = beatdrop.footage_scan(pl, sc, fl)
        self.assertEqual(per[0], [])
        self.assertEqual(per[26], [10], "the slowed piece's frame 2 shows at output frame 6 + 4")

    def test_v_only_from_the_v_canvas_recording(self):
        """D476: the V file is cut only from the V canvas recording; without one there is no V file (the H footage is
        never fitted, padded or cropped into 9:16)."""
        import beatdrop  # noqa: PLC0415
        from clip_common import ClipError  # noqa: PLC0415
        layouts = {"layouts": [{"id": "v-canvas", "kind": "canvas", "input": "v"},
                               {"id": "blurred-fill", "kind": "fill", "blur": 24}]}
        cfg = {"vertical": {"on": True, "layout": "v-canvas", "frame": {"width": 1080, "height": 1920}}}
        vi = {"width": 1080, "height": 1920, "has_audio": True}
        v = beatdrop.vertical_source(cfg, layouts, "s-v-1.mkv", vi)
        self.assertEqual((v["src"], v["layout"]["id"], v["iw"], v["ih"], v["audio_tracks"]),
                         ("s-v-1.mkv", "v-canvas", 1080, 1920, 1))
        self.assertIsNone(beatdrop.vertical_source(cfg, layouts), "no V recording: no V file")
        self.assertIsNone(beatdrop.vertical_source(cfg, layouts, "s-v-1.mkv", None), "an unreadable V recording")
        self.assertIsNone(beatdrop.vertical_source({"vertical": dict(cfg["vertical"], on=False)}, layouts, "v.mkv", vi))
        with self.assertRaises(ClipError):  # a layout that would frame the H recording is refused
            beatdrop.vertical_source({"vertical": dict(cfg["vertical"], layout="blurred-fill")}, layouts, "v.mkv", vi)
        vc = beatdrop.load_config()["vertical"]
        self.assertNotIn("fallback", vc)
        self.assertNotIn("bgSmoothFrames", vc)

    def test_calm_shots_only_inside_a_match(self):
        """R1 phase 6b (D455): the 25 Nov montage used a map vote, a result card and a defeat screen as calm shots."""
        import types  # noqa: PLC0415
        import beatdrop  # noqa: PLC0415
        game = beatdrop.load_game("codm")
        st = types.SimpleNamespace(activity=[100.0, 104.0, 110.0, 300.0], in_match=float(game["calmInMatchSec"]))
        inm = beatdrop._Planner._in_match
        self.assertTrue(inm(st, 105.0, 107.0), "between plays in a match")
        self.assertFalse(inm(st, 20.0, 23.0), "before the first play: lobby, map vote")
        self.assertFalse(inm(st, 115.0, 118.0), "after the last play: result and defeat screens")
        self.assertIn("killcam", [m for m in ("killcam",) if m not in game["matchActivityKinds"]])

    def test_guard_swaps_a_piece_with_flashing_footage(self):
        import beatdrop  # noqa: PLC0415
        from unittest import mock  # noqa: PLC0415
        pl = {"fps": 60, "pieces": [{"src": {"start": 10.0, "end": 12.0}, "speed": 1.0, "outStart": 0,
                                     "outFrames": 120}], "effects": [], "cuts": [], "log": []}
        swapped = {"fps": 60, "pieces": [{"src": {"start": 50.0, "end": 52.0}, "speed": 1.0, "outStart": 0,
                                          "outFrames": 120}], "effects": [], "cuts": [], "log": [], "retakes": []}

        def scan(a, d):  # gunfire: dark and bright every 6 frames in the first piece; the swapped-in one is calm
            flick = [0.05 if (j // 6) % 2 else 0.6 for j in range(120)]
            return [flick if a < 20 else [0.05] * 120] + [[0.05] * 120 for _ in range(25)]
        cfg = {"flash": {"maxPerSec": 3, "minGapSec": 0.34, "softenFrames": 3, "plannedTransitionsPerSec": 4,
                         "cutDelta": 0.1, "darkerBelow": 0.8}}
        with mock.patch.object(beatdrop, "retake", return_value=swapped) as rt:
            out, per = beatdrop.footage_guard(pl, scan, cfg, moments_doc={})
        rt.assert_called_once()
        self.assertEqual(out["pieces"][0]["src"]["start"], 50.0)
        self.assertEqual(per[0], [])
        self.assertIn("swapped", out["log"][-1])

    def test_strobe_footage_is_smoothed_to_the_limit(self):
        """A 0.45/0.78 strobe every 2 frames with no other moment to swap in is smoothed (tmix) over its span only,
        and planned at 3 flashes/s or less."""
        import beatdrop  # noqa: PLC0415
        import beatdrop_fx as bfx  # noqa: PLC0415
        pl = {"fps": 60, "pieces": [{"src": {"start": 10.0, "end": 14.0}, "speed": 1.0, "outStart": 0,
                                     "outFrames": 240}], "effects": [], "cuts": [], "log": []}

        def scan(a, d):  # calm for 1 s, strobing for 1 s, calm again
            s = [0.45] * 60 + [0.78 if (j // 2) % 2 else 0.45 for j in range(60)] + [0.45] * 120
            return [s] + [[0.45] * 240 for _ in range(25)]
        cfg = {"flash": {"maxPerSec": 3, "minGapSec": 0.34, "softenFrames": 3, "plannedTransitionsPerSec": 4,
                         "cutDelta": 0.1, "darkerBelow": 0.8, "footageDeltaScale": 0.75, "smoothFrames": [3, 4, 6]}}
        self.assertGreater(bfx.window_peak(beatdrop.footage_scan(pl, scan, cfg["flash"])[0], 60), 6)
        out, per = beatdrop.footage_guard(pl, scan, cfg, moments_doc=None)
        self.assertLessEqual(max(bfx.window_peak(r, 60) for r in per), 6, "3 flashes/s = 6 transitions")
        sm = [e for e in out["effects"] if e["fn"] == "footage-smooth"]
        self.assertTrue(sm)
        self.assertTrue(all(e["at"] >= 0.8 and e["end"] <= 2.3 for e in sm), "only the strobing second is smoothed")
        self.assertIn("smoothed", out["log"][-1])
        g = bfx.graph(sm, {"width": 160, "height": 90})
        self.assertIn(f"tmix=frames={sm[0]['params']['frames']}:weights=", g)
        self.assertNotIn(":enable", g.split("tmix=")[1].split("[")[0], "D461: never tmix with a timeline window")

    def test_replan_smooths_where_the_render_failed(self):
        """The render's check is the judge: a window it measured over the limit is smoothed in the new plan even when
        the scan saw it as calm."""
        import beatdrop  # noqa: PLC0415
        cfg = {"flash": {"maxPerSec": 3, "minGapSec": 0.34, "softenFrames": 3, "plannedTransitionsPerSec": 4,
                         "cutDelta": 0.1, "darkerBelow": 0.8, "smoothFrames": [3, 4, 6]}}
        tight = beatdrop.replan_config(cfg, [2.0, None])
        self.assertEqual(tight["flash"]["smoothAt"], [[1.9, 3.1]])
        self.assertNotIn("smoothAt", cfg["flash"])
        pl = {"fps": 60, "pieces": [{"src": {"start": 0.0, "end": 4.0}, "speed": 1.0, "outStart": 0,
                                     "outFrames": 240}], "effects": [], "cuts": [], "log": []}
        out, _ = beatdrop.footage_guard(pl, lambda a, d: [[0.4] * 240 for _ in range(26)], tight)
        sm = [e for e in out["effects"] if e["fn"] == "footage-smooth"]
        # D464: the fewest frames that fit (3), not the largest (6 frames ghosted the action in the 25 Nov run3)
        self.assertEqual([(e["at"], e["end"], e["params"]["frames"]) for e in sm], [(1.9, 3.1, 3)])

    def test_menu_moves_are_not_anchors(self):
        """D464: a flick with no own play within moveInMatchSec on both sides (the 25 Nov loadout menu at 376.5 s, no
        kill, hit or gunshot from 344.2 s on) is never an off-beat anchor; a flick between plays is."""
        import beatdrop  # noqa: PLC0415
        game = beatdrop.load_game("codm")
        cfg = beatdrop.load_config()
        w = float(game["moveInMatchSec"])
        ms = [{"kind": "hit", "frame": int(344.2 * 60), "strength": 0.5},
              {"kind": "flick", "frame": int(376.5 * 60), "strength": 1.0},
              {"kind": "slide", "frame": int(376.5 * 60), "strength": 0.46},
              {"kind": "kill", "frame": int(600.0 * 60), "strength": 0.7},
              {"kind": "flick", "frame": int((600.0 + w / 2) * 60), "strength": 0.8},
              {"kind": "gunshot", "frame": int((600.0 + w) * 60), "strength": 0.5}]
        doc = {"fps": 60, "seconds": 3600, "moments": ms}
        p = beatdrop._Planner(doc, {}, cfg, game, None, 60, 3600)
        self.assertEqual([round(m["frame"] / 60, 1) for m in p.offs], [round(600.0 + w / 2, 1)])

    def test_smooth_copy_is_never_trimmed(self):
        """D464: a trimmed smoothing copy made the overlay hold every frame before its span (the run4 render stalled);
        one untrimmed mixed copy per frame count, laid over inside all its spans."""
        import beatdrop_fx as bfx  # noqa: PLC0415
        g = ";".join(bfx.smooth_lines([(3, 10.0, 11.0), (3, 40.0, 41.0), (4, 20.0, 21.0)], "[i]", "[o]"))
        self.assertNotIn("trim", g)
        self.assertEqual(g.count("split=2"), 2)
        self.assertEqual(g.count("tmix=frames=3"), 1)
        self.assertTrue(g.endswith("[o]"))

    def test_smoothing_is_centre_heavy_narrow_and_spares_kills(self):
        """D464 update: weighted (centre-heavy) mix, only around the transitions that break the limit, never on a
        kill frame."""
        import beatdrop  # noqa: PLC0415
        import beatdrop_fx as bfx  # noqa: PLC0415
        self.assertEqual(bfx.mix_weights(3), [1, 2, 1])
        self.assertEqual(bfx.mix_weights(6), [1, 2, 3, 3, 2, 1])
        self.assertIn("weights='1 2 1'", ";".join(bfx.smooth_lines([(3, 1.0, 2.0)], "[i]", "[o]")))
        hot = list(range(120, 180, 12))  # 5 transitions inside one second: over a budget of 3
        per = [hot + [600]] + [[] for _ in range(25)]  # one lone transition at 10 s stays sharp
        spans = beatdrop.flash_spans(per, 60, 3, 4)
        self.assertTrue(all(2.0 - 0.1 <= a and b <= 3.1 for a, b in spans), spans)
        self.assertLess(sum(b - a for a, b in spans), 1.0, "not the whole window")
        cut = beatdrop.flash_spans(per, 60, 3, 4, keep_sharp=[144])
        self.assertFalse(any(a <= 144 / 60 < b for a, b in cut), cut)
        self.assertFalse(any(a <= 2.5 < b for a, b in beatdrop._split_at([(2.0, 3.0)], [150], 60)))
        s = beatdrop.smooth_series([[0.0, 0.0, 1.0, 0.0, 0.0]], [{"at": 0.0, "end": 5 / 60, "params": {"frames": 3}}], 60)
        self.assertAlmostEqual(s[0][3], 0.5)

    def test_whip_blur_keeps_action_readable(self):
        """D464: the 30 px whip-pan blur smeared whole frames; BeatDrop caps it at 12 px."""
        import beatdrop  # noqa: PLC0415
        cfg = beatdrop.load_config()
        pl = beatdrop._Planner.__new__(beatdrop._Planner)
        pl.cfg, pl.effects = cfg, []
        pl.fx("whip-pan", 0.0)
        self.assertLessEqual(pl.effects[0]["params"]["blur"], 12)

    def test_grade_is_light_by_default(self):
        """The default BeatDrop grade must not tint the game: beatdrop.json effectParams over the presets."""
        import beatdrop  # noqa: PLC0415
        with open(os.path.join(REPO, "data", "clip", "beatdrop.json"), encoding="utf-8") as f:
            cfg = json.load(f)
        over = cfg["effectParams"]
        self.assertLessEqual(over["bloom-grade"]["saturation"], 1.05)
        self.assertLessEqual(over["bloom-grade"]["glow"], 0.15)
        pl = beatdrop._Planner.__new__(beatdrop._Planner)
        pl.cfg, pl.effects = cfg, []
        pl.fx("bloom-grade", 0.0)
        self.assertEqual(pl.effects[0]["params"]["saturation"], over["bloom-grade"]["saturation"])


class EffectFlashTests(unittest.TestCase):
    """Each BD4 effect alone at its densest (every 0.25 s for 4 s), rendered and measured from frame luminance."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="ujw-bdfx-")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_letterbox_draws_bars_not_a_black_frame(self):
        """R1 phase 6b (D455): drawbox's `t` is the line thickness, not time; a t-based bar height blacked out the whole
        frame for the bars' window (every slowed piece of a real montage went black)."""
        import beatdrop_fx as bfx  # noqa: PLC0415
        p = bfx.params_for("letterbox")
        g = bfx.graph([{"fn": "letterbox", "at": 0.5, "end": 2.5, "params": p}], {"width": 160, "height": 90})
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=white:s=160x90:r=60:d=3",
                            "-filter_complex", "[0:v]format=yuv420p[fxin];" + g, "-map", "[fxout]", "-f", "rawvideo",
                            "-pix_fmt", "gray", "-"], capture_output=True, timeout=120, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-400:])
        n = 160 * 90
        rows = [sum(1 for y in range(90) if r.stdout[i * n + y * 160 + 80] < 64) for i in range(len(r.stdout) // n)]
        bar = int(round(90 * p["bar"])) // 2 * 2
        self.assertEqual(rows[15], 0, "before the window: no bars")
        self.assertEqual(rows[90], 2 * bar, "inside: two bars, the middle of the picture shows")
        self.assertLess(max(rows), 90)
        self.assertTrue(any(0 < x < 2 * bar for x in rows[30:60]), "the bars grow in")
        # every frame of the ease has its bars: they only grow, hold, then only shrink (no frame without bars, which
        # blinked as a strobe in the 25 Nov H file)
        mid = rows.index(max(rows))
        self.assertEqual(rows[30:mid + 1], sorted(rows[30:mid + 1]), "growing, never blinking off")
        self.assertEqual(rows[mid:], sorted(rows[mid:], reverse=True), "shrinking, never blinking off")

    def test_rendered_file_is_smoothed_where_it_fails(self):
        """The safety net after the render: a failing window is smoothed in the file itself, measured again, and each
        pass is recorded; it stops once the file passes."""
        import beatdrop  # noqa: PLC0415
        path = os.path.join(self.tmp, "net.mp4")
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                            "color=c=gray:s=64x36:r=60:d=3", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", path],
                           capture_output=True, timeout=120, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        seen = []

        def measure(f):
            seen.append(os.path.getsize(f))
            return {"pass": True, "peakFlashesPerSecond": 2, "limit": 3, "worstWindowStartSec": 1.0}
        fl = {"maxPerSec": 3, "smoothFrames": [3, 4, 6]}
        m, passes = beatdrop.smooth_rendered(path, {"pass": False, "peakFlashesPerSecond": 5, "limit": 3,
                                                    "worstWindowStartSec": 1.0}, measure, "ffmpeg",
                                             ["-c:v", "mpeg4", "-pix_fmt", "yuv420p"], fl)
        self.assertTrue(m["pass"])
        self.assertEqual(passes, [{"window": [0.9, 2.1], "frames": 3, "peakFlashesPerSecond": 2}])
        self.assertEqual(len(seen), 1)
        self.assertFalse(os.path.exists(path + ".smooth.mp4"))

    def _yuv_frames(self, path):
        """Per decoded frame: (mean Y, mean U, mean V) of the 4:2:0 planes."""
        out = []
        with av.open(path) as c:
            for fr in c.decode(c.streams.video[0]):
                a = fr.to_ndarray(format="yuv420p").astype(np.float64)
                h = a.shape[0] * 2 // 3
                ch = a[h:].reshape(2, -1)
                out.append((a[:h].mean(), ch[0].mean(), ch[1].mean()))
        return out

    @unittest.skipUnless(np is not None and HAVE_TOOLS, "numpy/PyAV, ffmpeg or node missing")
    def test_footage_smooth_renders_every_frame_with_true_colour(self):
        """D461: footage-smooth rendered on real moving colour pixels keeps every frame and its colour. With
        `tmix=...:enable=` ffmpeg 8.1 dropped frames and turned the window into green garbage (U and V near 20 instead
        of 128): 0.7 s of the 25 Nov BeatDrop render. The after-render smoothing pass is checked the same way."""
        import beatdrop  # noqa: PLC0415
        import beatdrop_fx as bfx  # noqa: PLC0415
        src = os.path.join(self.tmp, "colour.mp4")
        enc = ["-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p"]
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                            "testsrc2=s=160x90:r=60:d=3"] + enc + [src],
                           capture_output=True, timeout=120, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        g = bfx.graph([{"fn": "footage-smooth", "at": 0.6, "end": 1.2, "params": {"frames": 6}},
                       {"fn": "footage-smooth", "at": 1.6, "end": 2.2, "params": {"frames": 3}}],
                      {"width": 160, "height": 90})
        self.assertIn("[bdS0o]", g, "two spans: the chained path")
        fx = os.path.join(self.tmp, "smoothed.mp4")
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", src, "-filter_complex",
                            "[0:v]null[fxin];" + g, "-map", "[fxout]"] + enc + [fx],
                           capture_output=True, text=True, timeout=120, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        net = os.path.join(self.tmp, "net2.mp4")
        shutil.copyfile(src, net)
        beatdrop.smooth_rendered(net, {"pass": False, "peakFlashesPerSecond": 5, "limit": 3, "worstWindowStartSec": 1.0},
                                 lambda f: {"pass": True, "peakFlashesPerSecond": 2, "limit": 3}, "ffmpeg", enc,
                                 {"maxPerSec": 3, "smoothFrames": [6]})
        ref = self._yuv_frames(src)
        for name, path in (("effects graph", fx), ("after-render pass", net)):
            got = self._yuv_frames(path)
            self.assertEqual(len(got), len(ref), f"{name}: every frame kept")
            pf = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=pix_fmt",
                                 "-of", "csv=p=0", path], capture_output=True, text=True, creationflags=NOWIN)
            self.assertEqual(pf.stdout.strip(), "yuv420p", name)
            worst = max(max(abs(g_[k] - r_[k]) for k in range(3)) for g_, r_ in zip(got, ref))
            self.assertLess(worst, 12, f"{name}: plane means stay near the source (worst {worst:.1f})")
            moved = sum(1 for i, (g_, r_) in enumerate(zip(got, ref)) if 40 <= i <= 130 and g_ != r_)
            self.assertGreater(moved, 0, f"{name}: the window is smoothed")

    def test_whip_and_shake_never_show_a_black_edge(self):
        """R1 phase 6b (D455): the slide margin mirrors the picture; a black margin slid into one third of the frame."""
        import beatdrop_fx as bfx  # noqa: PLC0415
        fx = [{"fn": "whip-pan", "at": 0.5, "params": bfx.params_for("whip-pan")},
              {"fn": "shot-shake", "at": 1.5, "params": bfx.params_for("shot-shake")}]
        g = bfx.graph(fx, {"width": 160, "height": 90})
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=white:s=160x90:r=60:d=2.5",
                            "-filter_complex", "[0:v]format=yuv420p[fxin];" + g, "-map", "[fxout]", "-f", "rawvideo",
                            "-pix_fmt", "gray", "-"], capture_output=True, timeout=120, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-400:])
        self.assertGreater(min(r.stdout), 128, "no dark pixel anywhere in any frame")

    def test_each_effect_keeps_the_flash_limit(self):
        import beatdrop_fx as bfx  # noqa: PLC0415
        report = {}
        for fn in bfx.FUNCTIONS:
            p = bfx.params_for(fn)
            if fn == "letterbox":
                fx = [{"fn": fn, "at": a, "end": a + 0.9, "params": p} for a in (0.1, 1.1, 2.1, 3.1)]
            elif fn == "bloom-grade":
                fx = [{"fn": fn, "at": 0.0, "params": p}]
            else:
                fx = [{"fn": fn, "at": round(0.25 + 0.25 * i, 3), "params": p} for i in range(15)]
            fx = bfx.space_flashes(fx, int(p.get("maxPerSec", 3)), float(p.get("minGapSec", 0.34)))
            g = bfx.graph(fx, {"width": W, "height": H})
            out = os.path.join(self.tmp, f"{fn}.mp4")
            r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                                f"color=c=0x404040:s={W}x{H}:r=60:d=4.2", "-filter_complex",
                                "[0:v]format=yuv420p[fxin];" + g, "-map", "[fxout]", "-c:v", "libopenh264", "-b:v", "4000k", out],
                               capture_output=True, text=True, timeout=180, creationflags=NOWIN)
            self.assertEqual(r.returncode, 0, r.stderr[-400:])
            m = flash_measure(out)
            report[fn] = m["peakFlashesPerSecond"]
            self.assertTrue(m["pass"], f"{fn}: {m['peakFlashesPerSecond']} flashes/s")
        print("BD4 densest flash rates:", report)
        self.assertGreater(report["impact-flash"], 0, "the impact flash does flash (the measurement sees it)")
        # control: the same flashes every 0.25 s without re-spacing are measured above the limit
        p = bfx.params_for("impact-flash")
        raw = [{"fn": "impact-flash", "at": round(0.25 + 0.25 * i, 3), "params": p, "mode": "flash"} for i in range(15)]
        out = os.path.join(self.tmp, "unspaced.mp4")
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                            f"color=c=0x404040:s={W}x{H}:r=60:d=4.2", "-filter_complex",
                            "[0:v]format=yuv420p[fxin];" + bfx.graph(raw, {"width": W, "height": H}), "-map", "[fxout]",
                            "-c:v", "libopenh264", "-b:v", "4000k", out],
                           capture_output=True, text=True, timeout=180, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-400:])
        m = flash_measure(out)
        print(f"BD4 control (no re-spacing): {m['peakFlashesPerSecond']} flashes/s")
        self.assertFalse(m["pass"], "unspaced flashes must fail: the measurement is real")

    def _render_cut_list(self, name, effects, cuts, sec=4.2):
        """A dark picture with a bright full-frame panel between each pair of cuts (each cut a big brightness jump),
        plus the planned effects; measured with the real checker."""
        import beatdrop_fx as bfx  # noqa: PLC0415
        on = [(cuts[i]["at"], cuts[i + 1]["at"]) for i in range(0, len(cuts) - 1, 2)]
        panel = ",".join(f"drawbox=x=0:y=0:w=iw:h=ih:color=0xB0B0B0:t=fill:enable='between(t,{a:.4f},{b - 0.001:.4f})'"
                         for a, b in on)
        g = bfx.graph(effects, {"width": W, "height": H}) or "[fxin]null[fxout]"
        out = os.path.join(self.tmp, name)
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i",
                            f"color=c=0x101010:s={W}x{H}:r=60:d={sec}", "-filter_complex",
                            f"[0:v]format=yuv420p,{panel}[fxin];" + g, "-map", "[fxout]",
                            "-c:v", "libopenh264", "-b:v", "4000k", out],
                           capture_output=True, text=True, timeout=180, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-400:])
        return flash_measure(out)

    def test_flash_budget_plans_a_4_per_sec_cut_list_down(self):
        """R1 phase 6b (D455), the user's 28 Nov fail: hit flashes 0.34 s apart (the old rule's 3 per second) plus two
        big-jump cuts in the same second measure 4 flashes/s (8 transitions). The budget counts as the checker does
        (a flash = 2 transitions, a cut = 1), so the same cut list is planned down to <= 3/s, with headroom."""
        import beatdrop_fx as bfx  # noqa: PLC0415
        p = bfx.params_for("impact-flash")
        hits = [round(0.6 + 0.34 * i, 4) for i in range(9)]
        cuts = [{"at": a, "from": 0.006, "to": 0.43} if i % 2 == 0 else {"at": a, "from": 0.43, "to": 0.006}
                for i, a in enumerate((1.45, 1.55))]
        old = [{"fn": "impact-flash", "at": t, "params": p, "mode": "flash"} for t in hits]
        m_old = self._render_cut_list("budget-old.mp4", old, cuts)
        self.assertEqual(m_old["peakFlashesPerSecond"], 4, m_old)
        fx = bfx.space_flashes([{"fn": "impact-flash", "at": t, "params": p} for t in hits], 3, 0.34,
                               cuts=[dict(c) for c in cuts], fps=60, budget=4)
        kept = [e["at"] for e in fx if e["fn"] == "impact-flash" and e["mode"] == "flash"]
        self.assertGreater(len(kept), 0, "flashes still happen where they fit")
        frames = [round(c["at"] * 60) for c in cuts] + [f for t in kept for f in (round(t * 60), round(t * 60) + 2)]
        self.assertLessEqual(bfx.window_peak(frames, 60), 4, "planned transitions within the budget")
        m_new = self._render_cut_list("budget-new.mp4", fx, cuts)
        print(f"flash budget: old rule {m_old['peakFlashesPerSecond']}/s, planned {m_new['peakFlashesPerSecond']}/s")
        self.assertTrue(m_new["pass"], m_new)
        self.assertLessEqual(m_new["peakFlashesPerSecond"], 3)


@unittest.skipUnless(np is not None and HAVE_TOOLS, "numpy/PyAV, ffmpeg or node missing")
class RenderedMontageTests(unittest.TestCase):
    """The Done-when render: clipper.py beatdrop on the synthetic recording with the click track in the NCS folder."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="ujw-beatdrop-")
        cls.data = os.path.join(cls.tmp, "data")
        music = os.path.join(cls.tmp, "music")
        os.makedirs(cls.data)
        os.makedirs(music)
        write_click_track(os.path.join(music, "Test Artist - Click Drop [NCS Release].wav"))
        cls.rec = os.path.join(cls.tmp, "rec.mkv")
        write_recording(cls.rec)
        cls.out = os.path.join(cls.tmp, "run")
        os.makedirs(cls.out)
        with open(os.path.join(cls.out, "moments.json"), "w", encoding="utf-8") as f:
            json.dump(moments_doc(), f)
        write_detector_pass(cls.out, cls.rec)
        with open(os.path.join(cls.data, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"clips": {"montageMusic": {"on": True, "folder": music, "mode": "random", "avoidLast": 3}}}, f)
        with open(os.path.join(cls.data, "flags.local.json"), "w", encoding="utf-8") as f:
            json.dump({"flags": {"clip-pipeline": True, "reel-styles": False}}, f)
        profile = os.path.join(cls.tmp, "profile.json")  # BD5: placeholder-free test names, never the real profile
        with open(profile, "w", encoding="utf-8") as f:
            json.dump({"streamer": {"brand": "Test Brand", "name": "Test Streamer"}, "games": {"codm": {"ign": "TestPlayer"}}}, f)
        env = child_env(cls.data, cls.tmp)
        cls.proc = subprocess.run([sys.executable, "-I", os.path.join(CLIP, "clipper.py"), "--data-dir", cls.data, "beatdrop",
                                  "--out", cls.out, "--recording", cls.rec, "--encoder", "libopenh264",
                                  "--width", str(W), "--height", str(H), "--max-sec", "60", "--profile", profile],
                                 capture_output=True, text=True, timeout=900, env=env, creationflags=NOWIN)
        cls.wd = os.path.join(cls.out, "beatdrop", "clips", "B1")
        try:
            with open(os.path.join(cls.out, "beatdrop", "render.json"), encoding="utf-8") as f:
                cls.video = os.path.join(cls.wd, json.load(f)["clips"][0]["files"][0]["file"])
        except (OSError, ValueError, KeyError, IndexError):
            cls.video = None

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.assertEqual(self.proc.returncode, 0, self.proc.stderr[-1500:])

    def test_kills_on_beats_and_first_on_the_drop(self):
        with open(os.path.join(self.wd, "beatdrop-plan.json"), encoding="utf-8") as f:
            pl = json.load(f)
        on = green_onsets(self.video)
        drop = TRUE_DROP - pl["songStart"]
        n, within, err = anchored_on_beats(pl, on)
        share = within / max(1, n)
        first = on[0]
        print(f"BD3 measured: {len(on)} kills rendered, {n} piece kills, {within} rendered within one frame of a beat "
              f"({100 * share:.1f} %), max error {1000 * max(err):.1f} ms, first kill at {first:.4f} s, drop at "
              f"{drop:.4f} s (error {1000 * abs(first - drop):.1f} ms); planned stats {pl['stats']}")
        self.assertGreaterEqual(len(on), 20)
        self.assertGreaterEqual(n, 12)
        self.assertGreaterEqual(share, 0.80)
        self.assertLessEqual(abs(first - drop), 1 / 60 + 1e-3, "the first kill is on the first drop (none in the cold open)")

    def test_flash_limit_on_rendered_frames(self):
        m = flash_measure(self.video)
        print(f"BD3 montage flash: peak {m['peakFlashesPerSecond']} flashes/s over {m['frames']} frames (limit {m['limit']})")
        self.assertTrue(m["pass"])

    def test_one_audio_stream_and_length(self):
        r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration",
                            "-of", "json", self.video], capture_output=True, text=True, creationflags=NOWIN)
        info = json.loads(r.stdout)
        kinds = [s["codec_type"] for s in info["streams"]]
        self.assertEqual(kinds.count("audio"), 1)
        self.assertEqual(kinds.count("video"), 1)
        with open(os.path.join(self.wd, "beatdrop-plan.json"), encoding="utf-8") as f:
            pl = json.load(f)
        self.assertAlmostEqual(float(info["format"]["duration"]), pl["total"], delta=0.1)

    def test_bd5_title_on_the_last_downbeat_and_slots(self):
        """BD5 (D416): the song title appears on the intro's last downbeat (within one frame) in the rendered montage;
        hero and credits slots filled; the credits carry the music record's credit exactly."""
        with open(os.path.join(self.wd, "beatdrop-plan.json"), encoding="utf-8") as f:
            pl = json.load(f)
        with open(os.path.join(self.out, "beatdrop", "render.json"), encoding="utf-8") as f:
            row = json.load(f)["clips"][0]
        lines = pl["slots"]["title"]["content"]["lines"]
        self.assertEqual([ln["role"] for ln in lines], ["presents", "title"])
        drop_f = round(pl["song"]["dropAt"] * 60)
        last_down = max(d for d in pl["song"]["downbeats"] if d < pl["song"]["dropAt"] - 1e-6)
        self.assertEqual(lines[1]["from"], round(last_down * 60))
        # D476 track D: with Blender present the title is the 3D ice title (cyan-white), else the ASS title (orange)
        three_d = sum(1 for x in pl["log"] if x.startswith("title 3D: line") and "ASS title instead" not in x) == 2
        cnt = []
        with av.open(self.video) as c:
            for i, fr in enumerate(c.decode(c.streams.video[0])):
                if i > drop_f:
                    break
                a = fr.to_ndarray(format="rgb24").astype(np.int32)
                # the kill effects at the centre (particles, smoke, flash) are not the title: masked out (review LOW-9)
                a[H // 2 - 20:H // 2 + 20, W // 2 - 40:W // 2 + 40] = 0
                a = a[: int(0.6 * H)]
                if three_d:
                    cnt.append(int(((a[:, :, 2] > 180) & (a[:, :, 2] - a[:, :, 0] > 40)).sum()))
                else:
                    cnt.append(int(((a[:, :, 0] > 170) & (a[:, :, 0] - a[:, :, 2] > 100)).sum()))
        on = [i for i in range(1, len(cnt)) if cnt[i] > 8 and cnt[i - 1] <= 8]
        title_on = min(on, key=lambda i: abs(i - lines[1]["from"]))
        pres_on = min(on, key=lambda i: abs(i - lines[0]["from"]))
        segs = [s["place"] for ln in lines for s in ln["segments"]]
        print(f"BD5 montage: title onset frame {title_on} vs last downbeat frame {lines[1]['from']} "
              f"(error {abs(title_on - lines[1]['from'])} frame(s)); presents onset {pres_on} vs {lines[0]['from']}; "
              f"pin segments {segs}; log {[x for x in pl['log'] if x.startswith(('title', 'hero', 'credits'))]}")
        self.assertLessEqual(abs(title_on - lines[1]["from"]), 1)
        self.assertLessEqual(abs(pres_on - lines[0]["from"]), 1)
        self.assertEqual(max(cnt[drop_f - 1:drop_f + 1]), 0, "the title is gone by the drop")
        self.assertIsNone(pl["slots"]["credits"]["content"], "D476: no credit text in the video")
        self.assertEqual(pl["slots"]["hero"]["content"]["name"], "TestPlayer")
        self.assertTrue(any(e["fn"] == "hero-bw" for e in pl["effects"]))

    def test_music_record_in_render_json(self):
        with open(os.path.join(self.out, "beatdrop", "render.json"), encoding="utf-8") as f:
            doc = json.load(f)
        self.assertEqual(doc["musicRecords"], 1)
        row = doc["clips"][0]
        self.assertEqual(row["kind"], "beatdrop")
        self.assertEqual(row["music"]["source"], "ncs")
        self.assertRegex(row["music"]["trackId"], r"^[0-9a-f]{16}$")
        self.assertEqual(row["music"]["credit"]["artist"], "Test Artist")
        import clip_publish  # noqa: PLC0415
        self.assertEqual(clip_publish.music_provenance(row, records=True)["source"], "ncs")
        self.assertFalse(os.path.exists(os.path.join(self.wd, "music.wav")), "the bed is cleaned up")

    def test_flash_replan_is_recorded_in_render_json(self):
        """R1 phase 6b (D455): a first render over the limit, planned again and rendered once more, is recorded in
        render.json (the first rate and the smaller budget) with each file's measured rate."""
        out = os.path.join(self.tmp, "replan-run")
        os.makedirs(out)
        shutil.copyfile(os.path.join(self.out, "moments.json"), os.path.join(out, "moments.json"))
        write_detector_pass(out, self.rec)
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import beatdrop as bd, clipper; real = bd.measure_flash; n = [0]\n"
                "def m(*a, **k):\n"
                "    n[0] += 1; r = real(*a, **k)\n"
                # no worst window: the after-render smoothing (smooth_rendered) cannot place it, so the replan runs
                "    return dict(r, peakFlashesPerSecond=4.5, worstWindowStartSec=None, **{'pass': False}) if n[0] == 1 else r\n"
                "bd.measure_flash = m; sys.exit(clipper.main(sys.argv[2:]))")
        env = child_env(self.data, self.tmp)
        p = subprocess.run([sys.executable, "-I", "-c", code, CLIP, "--data-dir", self.data, "beatdrop", "--out", out,
                            "--recording", self.rec, "--encoder", "libopenh264", "--width", str(W), "--height", str(H),
                            "--max-sec", "60"], capture_output=True, text=True, timeout=900, env=env,
                           creationflags=NOWIN)
        self.assertEqual(p.returncode, 0, p.stderr[-1500:])
        with open(os.path.join(out, "beatdrop", "render.json"), encoding="utf-8") as f:
            row = json.load(f)["clips"][0]
        self.assertEqual(row["flashReplan"]["first"]["peakFlashesPerSecond"], 4.5)
        self.assertEqual(row["flashReplan"]["budget"], 2)
        h = next(f for f in row["files"] if f["layout"] == "beatdrop-h")
        self.assertTrue(h["flash"]["pass"])

    def test_render_is_measured_and_recorded(self):
        with open(os.path.join(self.out, "beatdrop", "render.json"), encoding="utf-8") as f:
            row = json.load(f)["clips"][0]
        self.assertTrue(row["flash"]["pass"])
        self.assertLessEqual(row["flash"]["peakFlashesPerSecond"], 3)
        with open(os.path.join(self.wd, "beatdrop-luma.json"), encoding="utf-8") as f:
            self.assertGreater(len(json.load(f)["values"]), 10, "cut edges probed and cached")

    def test_clean_source_with_its_time_offset(self):
        """D413 review L7/H3: the H cut read from a clean gameplay file whose time base is 0.5 s later than the H
        recording's (the same footage with 0.5 s more at its start): the plan stays in H time, the render reads the
        clean file at H time + 0.5 s, and the kills still land on the beats within one frame."""
        off = 0.5
        clean = os.path.join(self.tmp, "rec-g.mkv")
        # D513 follow-up (2026-12-11): tpad=start_duration left a 1-frame gap in the clone timestamps (Matroska's 1 ms
        # clock), so the clean file ran 0.5 s + 1 frame late and every kill rendered one frame after its beat (under the
        # impact flash, so the score hung on the green onset threshold: 100 % with Blender's sparks, 43.8 % with the 2D
        # ones). Whole frames cloned and restamped on the 60 fps grid give exactly `off`; checked below.
        r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", self.rec, "-vf",
                            f"tpad=start={int(round(off * FPS))}:start_mode=clone,setpts=N/({FPS}*TB)",
                            "-af", f"adelay={int(off * 1000)}:all=1",
                            "-c:v", "ffv1", "-c:a", "pcm_s16le", clean], capture_output=True, text=True, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-500:])
        self.assertEqual(first_green_at(clean, KILLS[10] / FPS + off - 0.05), round(KILLS[10] / FPS + off, 3),
                         "the clean file shows each kill exactly `off` later than the H recording")
        res = self._make(os.path.join(self.tmp, "clean"), live=lambda: False, render_src=clean, src_offset=off)
        self.assertEqual(res["status"], "done", res["reason"])
        argv = " ".join(map(str, res["argv"] or []))
        self.assertIn("rec-g.mkv", argv, "the H cut reads the clean file")
        self.assertNotIn(os.path.basename(self.rec) + " ", argv + " ")
        pl = res["plan"]
        on = green_onsets(os.path.join(self.tmp, "clean", res["file"]))
        beats = [b - pl["songStart"] for b in TRUE_BEATS]
        err = [min(abs(t - b) for b in beats) for t in on]
        share = sum(1 for e in err if e <= 1 / 60 + 1e-3) / max(1, len(on))
        print(f"D413 clean source: {len(on)} kills, {100 * share:.1f} % within one frame of a beat at offset {off} s")
        self.assertGreaterEqual(len(on), 20)
        self.assertGreaterEqual(share, 0.80)

    def _make(self, wd, **kw):
        import beatdrop  # noqa: PLC0415
        import clip_render as rnd  # noqa: PLC0415
        with open(os.path.join(self.out, "moments.json"), encoding="utf-8") as f:
            mdoc = json.load(f)
        os.makedirs(os.path.join(self.tmp, "lock"), exist_ok=True)
        return beatdrop.make(self.rec, mdoc, wd, self.data, "ffmpeg", rnd.ENCODERS["libopenh264"], rnd.AUDIO,
                             frame={"width": W, "height": H}, seed_parts=("rec.mkv", "beatdrop"), max_sec=60,
                             lock_dir=os.path.join(self.tmp, "lock"), **kw)

    def test_over_the_flash_limit_is_failed_not_published(self):
        wd = os.path.join(self.tmp, "gate")
        res = self._make(wd, live=lambda: False,
                         measure=lambda f, stop: {"pass": False, "peakFlashesPerSecond": 4.5, "limit": 3})
        self.assertEqual(res["status"], "failed")
        self.assertIn("flash limit", res["reason"])
        self.assertIsNone(res["file"])
        self.assertEqual([f for f in os.listdir(wd) if f.endswith((".mp4", ".part"))], [])
        self.assertEqual(res["flashReplan"]["budget"], 2, "planned again once with one flash per second fewer")

    def test_flash_fail_is_planned_again_and_rendered_once_more(self):
        """R1 phase 6b (D455): when the safety net still fires, the montage is planned with a smaller budget and
        rendered once more instead of dropped."""
        wd = os.path.join(self.tmp, "replan")
        calls = []

        def measure(f, stop):
            calls.append(f)
            return {"pass": len(calls) > 1, "peakFlashesPerSecond": 4 if len(calls) == 1 else 2, "limit": 3}
        res = self._make(wd, live=lambda: False, measure=measure)
        self.assertEqual(res["status"], "done", res["reason"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(res["flashReplan"]["first"]["peakFlashesPerSecond"], 4)
        self.assertEqual(res["flash"]["peakFlashesPerSecond"], 2)
        self.assertTrue(os.path.isfile(os.path.join(wd, res["file"])))
        import beatdrop  # noqa: PLC0415
        self.assertEqual(beatdrop.replan_config({"flash": {"maxPerSec": 3}})["flash"]["plannedTransitionsPerSec"], 4)

    def test_title_prepare_error_removes_the_bed_and_title_files(self):
        # Codex BD5 review: an error while the titles are prepared (after the music bed is made) leaves no temp files
        from unittest import mock  # noqa: PLC0415
        import beatdrop_titles as bt  # noqa: PLC0415
        from clip_common import ClipError  # noqa: PLC0415
        wd = os.path.join(self.tmp, "prep-err")
        real = bt.prepare

        def boom(wdir, *a, **k):
            real(wdir, *a, **k)  # the ASS file and fonts exist, then the error
            raise ClipError("font copy failed")
        with mock.patch.object(bt, "prepare", boom):
            with self.assertRaises(ClipError):
                self._make(wd, live=lambda: False)
        left = sorted(os.listdir(wd))
        for f in ("music.wav", bt.ASS_FILE, bt.FONT_SUBDIR, bt.TRACK_FILE):
            self.assertNotIn(f, left, left)
        self.assertEqual([f for f in left if f.endswith((".wav", ".cube", ".txt", ".part"))], [], left)

    def test_live_flip_mid_render_stops_it(self):
        wd = os.path.join(self.tmp, "flip")
        seen = {"rendering": False}

        def live():  # off air until the render has written its first bytes, then a stream starts
            parts = [f for f in os.listdir(wd) if f.endswith(".mp4.part")] if os.path.isdir(wd) else []
            if parts and os.path.getsize(os.path.join(wd, parts[0])) > 0:
                seen["rendering"] = True
                return True
            return False
        res = self._make(wd, live=live, poll_sec=0.2)
        self.assertTrue(seen["rendering"], "the flip happened during the render")
        self.assertEqual(res["status"], "stopped: on air")
        self.assertIsNone(res["file"])
        self.assertEqual([f for f in os.listdir(wd) if f.endswith((".mp4", ".part"))], [])
        # Codex BD7a: the plan is saved only with a finished video (a later retake starts from what the user got)
        self.assertFalse(os.path.exists(os.path.join(wd, "beatdrop-plan.json")))
        unknown = self._make(os.path.join(self.tmp, "unknown"), live=lambda: None)
        self.assertEqual(unknown["status"], "stopped: on air", "unknown counts as on air")

    def test_stream_during_probes_or_flash_check_stops_the_job(self):
        # review round 2, item 2: the brightness probes and the flash check run under the same stop
        wd = os.path.join(self.tmp, "probe-flip")
        probe = os.path.join(wd, "beatdrop-probe.rgb")
        seen = {"probe": False}

        def live():  # on air once a brightness probe has written its frame (seen by run_tool's look after the exit)
            if os.path.exists(probe):
                seen["probe"] = True
                return True
            return False
        res = self._make(wd, live=live, poll_sec=0.2)
        self.assertTrue(seen["probe"], "the stop came during a probe")
        self.assertFalse(os.path.exists(probe))
        n = {"calls": 0}

        def live_soon():  # on air from the 5th look: inside the music pick or the song map's own guard
            n["calls"] += 1
            return n["calls"] > 4
        res2 = self._make(os.path.join(self.tmp, "early-flip"), live=live_soon)
        self.assertEqual(res2["status"], "stopped: on air")
        self.assertEqual(res["status"], "stopped: on air")
        self.assertIsNone(res["file"])
        wd2 = os.path.join(self.tmp, "measure-flip")
        state = {"on": False}

        def measure(f, stop):  # a stream starts during the flash check
            state["on"] = True
            self.assertTrue(stop())
            return {"pass": True, "peakFlashesPerSecond": 1, "limit": 3}
        res = self._make(wd2, live=lambda: state["on"], measure=measure)
        self.assertEqual(res["status"], "stopped: on air")
        self.assertEqual([f for f in os.listdir(wd2) if f.endswith((".mp4", ".part"))], [])

    def test_rerender_new_name_then_old_removed_and_orphans_swept(self):
        # review round 2, item 3: render.json points at the new video before the old one goes; an orphan is swept
        render = os.path.join(self.out, "beatdrop", "render.json")
        with open(render, encoding="utf-8") as f:
            old = json.load(f)["clips"][0]["files"][0]["file"]
        orphan = os.path.join(self.wd, "beatdrop-000000000000.mp4")
        with open(orphan, "wb") as f:
            f.write(b"crash leftover")
        env = child_env(self.data, self.tmp)
        r = subprocess.run([sys.executable, "-I", os.path.join(CLIP, "clipper.py"), "--data-dir", self.data, "beatdrop",
                            "--out", self.out, "--recording", self.rec, "--encoder", "libopenh264",
                            "--width", str(W), "--height", str(H), "--max-sec", "60"],
                           capture_output=True, text=True, timeout=900, env=env, creationflags=NOWIN)
        self.assertEqual(r.returncode, 0, r.stderr[-800:])
        with open(render, encoding="utf-8") as f:
            row = json.load(f)["clips"][0]
        new = row["files"][0]["file"]
        self.assertNotEqual(new, old)
        self.assertEqual(row["music"]["source"], "ncs")
        vids = sorted(f for f in os.listdir(self.wd) if f.endswith((".mp4", ".part")))
        # BD7a: the V cut is rendered too (its canvas sibling exists), so render.json points at both videos
        self.assertEqual(vids, sorted(x["file"] for x in row["files"]), "only the videos render.json points at")
        type(self).video = os.path.join(self.wd, new)

    def test_flag_off_makes_nothing(self):
        data = os.path.join(self.tmp, "data-off")
        os.makedirs(data, exist_ok=True)
        with open(os.path.join(data, "flags.local.json"), "w", encoding="utf-8") as f:
            json.dump({"flags": {"clip-pipeline": True, "beatdrop": False}}, f)
        out = os.path.join(self.tmp, "run-off")
        os.makedirs(out, exist_ok=True)
        r = subprocess.run([sys.executable, "-I", os.path.join(CLIP, "clipper.py"), "--data-dir", data, "beatdrop",
                            "--out", out, "--recording", self.rec, "--moments", os.path.join(self.out, "moments.json")],
                           capture_output=True, text=True, timeout=120, creationflags=NOWIN,
                           env=child_env(data, self.tmp))
        self.assertEqual(r.returncode, 3, r.stderr[-300:])
        self.assertFalse(os.path.exists(os.path.join(out, "beatdrop")))


if __name__ == "__main__":
    unittest.main()
