# SPDX-License-Identifier: GPL-3.0-or-later
"""One versioned theme per long render: colours, joins, grade and card styles.

D476: the theme's own music loop (made on this PC by the scene-music generator, a made-here synth bed) is never
rendered; the long video keeps the game sound only. The theme files keep their music settings as data."""

from __future__ import annotations

import os
import re

from clip_common import CLIP_DATA, ClipError, flag_on, load_json
from reel_music import seed_for

FLAG = "long-video-themes"
THEME_MOODS_DIR = os.path.join(CLIP_DATA, "themes", "moods")  # theme-only songs, kept out of the scene-music library


def pick(cfg, recording_name):
    """The theme id for this recording. cfg "theme" is one id or a list (user 2026-11-22: one theme per long video);
    a list is picked from by a seed of the recording's name, so a re-render keeps its theme."""
    ids = cfg["theme"] if isinstance(cfg["theme"], list) else [cfg["theme"]]
    if not ids or not all(isinstance(i, str) and re.fullmatch(r"[a-z][a-z0-9-]{0,47}", i) for i in ids):
        raise ClipError("invalid long video theme id")
    import reel_looks as rl  # noqa: PLC0415 - D517 L5: the themes chosen on Settings > Reel looks
    ids = rl.theme_ids(ids, rl.read())
    return ids[seed_for("long-video-theme", recording_name) % len(ids)]


def active(data_dir, cfg, recording_name=""):
    if not flag_on(data_dir, FLAG):
        return None
    theme_id = pick(cfg, recording_name)
    theme = load_json(os.path.join(CLIP_DATA, "themes", theme_id + ".json"))
    tr, music = theme["transition"], theme["music"]
    if (theme["id"] != theme_id or not all(re.fullmatch(r"#[0-9a-fA-F]{6}", v) for v in theme["palette"].values())
            or tr["xfade"] not in ("fade", "slideleft", "slideright", "smoothleft", "smoothright")
            or not 0 < tr["ms"] < 600 or not 0 <= theme["padSec"] <= 10
            or not all(-1 <= v <= 1 for v in theme["grade"].values())
            or not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", music["mood"])
            or not 1 <= music["bars"] <= 16 or not -40 <= music["targetLufs"] <= -24
            or not 6 <= music["underGameDb"] <= 24):
        raise ClipError("invalid long video theme colour, timing or music settings")
    return theme
