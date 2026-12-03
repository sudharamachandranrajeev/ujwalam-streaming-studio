# SPDX-License-Identifier: GPL-3.0-or-later
"""Reel music settings (RP3, D363, D370; D476).

D476 (user 2026-12-03: "the music, background music - never ever use that music"): the made-here synth bed this module
used to make is gone. A reel's music comes only from the user's music folder, the free music pack or a generated
(ACE-Step) track (music_library, music_gen); without one the reel has no music bed (game sound only).

What is left: the flag reel-music (the music part of the clip look), data/clip/music.json (its version and the duck a
song is mixed under the studio mix with), seed_for (stable seeds, also used by scene_music and long_theme) and
cleanup (removes wd/music.wav, the file music_library.prepare writes).

  load_config(path=None) -> the music.json doc (duck checked)
  on(data_dir)           -> the reel-music flag
  seed_for(*parts)       -> a stable 32-bit seed
  cleanup(wd)
"""

from __future__ import annotations

import hashlib
import os

from clip_common import CLIP_DATA, ClipError, flag_on, load_json

DEFAULTS_FILE = os.path.join(CLIP_DATA, "music.json")
FLAG = "reel-music"
WAV = "music.wav"


def load_config(path=None):
    cfg = load_json(path or DEFAULTS_FILE)
    duck = cfg.get("duck")
    if not isinstance(duck, dict) or not all(k in duck for k in ("threshold", "ratio", "attackMs", "releaseMs")):
        raise ClipError("reel-music: the duck settings are missing")
    return cfg


def on(data_dir):
    return flag_on(data_dir, FLAG)


def seed_for(*parts):
    """A stable seed from the reel's id and source (the same reel always gets the same pick)."""
    return int.from_bytes(hashlib.sha256("|".join(str(p) for p in parts).encode("utf-8")).digest()[:4], "big")


def cleanup(wd):
    for n in (WAV, WAV + ".part"):
        try:
            os.remove(os.path.join(wd, n))
        except OSError:
            pass
