# SPDX-License-Identifier: GPL-3.0-or-later
"""D476 guard (user 2026-12-03: "the music, background music - never ever use that music"): no clip render path makes
the made-here synth bed again (reel_music RP3 beds, BeatDrop's made-here song, the long video's theme loop from the
scene-music generator). A song comes only from the user's music folder, the free pack or a generated (ACE-Step) track;
without one the clip has no music bed. Posting still reads old records that say made-here.

This test fails when a render path gains a synth bed again: the synth functions are gone, the known fallbacks give no
music, and no clip module calls a synth generator or writes a made-here record without a generator."""

import os
import re
import sys
import tempfile
import unittest

HERE = os.path.dirname(__file__)
CLIP = os.path.normpath(os.path.join(HERE, "..", "..", "services", "clip"))
sys.path.insert(0, CLIP)

import beatdrop  # noqa: E402
import clip_common as cc  # noqa: E402
import clip_publish as pub  # noqa: E402
import clipper  # noqa: E402
import long_theme  # noqa: E402
import reel_music as rmu  # noqa: E402

OLD_BED = {"source": "made-here", "seed": 11, "total": 20.0, "intro": [0.0, 3.0], "outro": [16.0, 20.0], "bpm": 80}
ACE = {"source": "made-here", "generator": "ace-step-1.5", "track": "gen-0011223344556677"}


class Records(unittest.TestCase):
    def test_which_records_are_the_synth_bed(self):
        for m in (OLD_BED, {"source": "made-here"}, {"seed": 3, "intro": [0, 3]}):
            self.assertTrue(cc.synth_bed(m), m)
        for m in (ACE, {"source": "folder", "track": "t"}, {"source": "pack", "trackId": "p.wav"},
                  {"source": "ncs", "trackId": "x"}, None, "no-music", {}):
            self.assertFalse(cc.synth_bed(m), m)

    def test_posting_still_reads_old_records(self):
        self.assertEqual(pub.music_provenance({"music": OLD_BED}, True), {"source": "generated"})
        self.assertEqual(pub.music_provenance({"music": ACE}, True), {"source": "generated"})


class NoSynthAnywhere(unittest.TestCase):
    def test_the_synth_functions_are_gone(self):
        for name in ("plan", "synth", "prepare", "_segment", "_fade"):
            self.assertFalse(hasattr(rmu, name), f"reel_music.{name} makes the made-here bed")
        self.assertFalse(hasattr(beatdrop, "made_here_song"))
        for name in ("soundtrack", "balance"):
            self.assertFalse(hasattr(long_theme, name), f"long_theme.{name} renders the theme's synth loop")

    def test_reel_without_a_song_has_no_music_bed(self):
        ex = {"music": rmu.load_config()}  # reel music on, no track from the folder, the pack or the AI program
        ps = [{"start": 0.0, "end": 12.0, "kills": 2}, {"start": 20.0, "end": 32.0, "kills": 2}]
        with tempfile.TemporaryDirectory() as wd:
            for pk in (None, {"music": "intro-outro"}, {"music": "full-bed"}):
                self.assertEqual(clipper._music(wd, ps, 0.0, None, ex, "M1", "r.mkv", pk=pk), (None, None), pk)
            self.assertEqual(os.listdir(wd), [], "no bed file is written")
        self.assertEqual(clipper._music_note(ex, None, None), clipper.NO_SONG_NOTE)
        self.assertIsNone(clipper._music_note(ex, None, {"source": "folder"}))

    def test_recaption_of_an_old_bed_has_no_music(self):
        with tempfile.TemporaryDirectory() as wd:
            got = clipper._recaption_music(wd, wd, {"music": dict(OLD_BED)}, [{"start": 0.0, "end": 20.0}], 0.0, "M1")
            self.assertEqual(got, (None, clipper.NO_MUSIC))
            self.assertEqual(os.listdir(wd), [])

    def test_beatdrop_retake_of_an_old_bed_has_no_music(self):
        self.assertEqual(beatdrop.retake_song(None, dict(OLD_BED, bedSec=60.0), "wd", 60, beatdrop.load_config(), ()),
                         (None, None))

    def test_no_clip_module_makes_a_synth_bed(self):
        """Source scan of services/clip: no call into a synth generator (reel_music's old bed, scene_music.generate)
        and no made-here record without a generator. scene_music.py itself (studio scene beds, not clips) is left
        out; music_gen.record adds its generator and countdown keeps a combined record's generator."""
        calls = re.compile(r"\b(?:rmu|reel_music|rm)\.(?:plan|synth|prepare)\(|\b(?:sm|scene_music)\.generate\(|"
                           r"\bmade_here_song\(")
        made = re.compile(r"""source\s*=\s*["']made-here["']|["']source["']\s*:\s*["']made-here["']""")
        allowed_made = {"music_gen.py", "countdown.py"}
        bad = []
        for f in sorted(os.listdir(CLIP)):
            if not f.endswith(".py") or f == "scene_music.py":
                continue
            with open(os.path.join(CLIP, f), encoding="utf-8") as fh:
                for n, line in enumerate(fh, 1):
                    code = line.split("#", 1)[0]
                    if calls.search(code) or (made.search(code) and f not in allowed_made):
                        bad.append(f"{f}:{n}: {line.strip()[:120]}")
        self.assertEqual(bad, [], "a clip render path makes the made-here synth bed again (D476)")


if __name__ == "__main__":
    unittest.main()
