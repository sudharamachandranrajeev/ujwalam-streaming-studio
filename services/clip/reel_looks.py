# SPDX-License-Identifier: GPL-3.0-or-later
"""Looks L5 (D517): Settings > Reel looks and Music, read by the clip renderer from its next reel. Python twin of
services/looks/reels.mjs (same rules; shared fixture tests/fixtures/looks-parity.json "reels").

The store is <data>/settings.json "looks" (categories "reel-looks" and "music"), read through looks.read_looks and
cached by the file's time and size. Any failure gives the shipped answer (no choice, no change), never an error: a
broken settings file never stops a reel.

  apply_clip_look(look, store)      the clip look (clip_look.effective) with the choices laid over it
  override(preset_id, fn, params)   a registry preset's params with the user's values (beatdrop_fx.params_for)
  preset_choice(store, group, known), pick(choice, seed_parts)   which preset of a group plays
  sfx_kinds(set_sfx, store), sfx_gain_db(store), thumb_picture(pic, store), theme_ids(ids, store)
"""
import copy
import hashlib
import json
import math
import os
import random
import re

import looks as lk

REEL = "reel-looks"
MUSIC = "music"
CLIP_DATA = os.path.join(lk.REPO, "data", "clip")
SFX_KINDS = ("whoosh", "soft-whoosh", "impact", "riser", "boom")
CALMER_RE = re.compile(r"^(alpha|pulseAlpha|maxPerSec|glow|glowAlpha|sweepAlpha|opacity|emissionStrength|burstsPerSec|amplitude|shift|splitPx|saturation|brightness)$")
OVERLAY_MAX = {"inMs": 599, "outMs": 399}  # AGENTS.md overlay rule: entrances under 600 ms, exits under 400 ms
PRESET_GROUPS = {"name3d": "name-3d-", "ko": "ko-card-", "captions": "reel-captions-", "hook": "reel-hook-",
                 "title3d": "title-3d-", "extrude": "title-extrude-"}

_bound = {"dir": None}
_seen = {}  # data dir -> (sig, store)


def bind(data_dir):
    """The data folder the reel job works in (set by clip_look.effective, which every reel job calls first)."""
    if data_dir:
        _bound["dir"] = data_dir


def bound():
    if _bound["dir"]:
        return _bound["dir"]
    try:
        from clip_common import resolve_data_dir  # noqa: PLC0415
        return resolve_data_dir()
    except Exception:  # noqa: BLE001 - no data folder: the shipped looks
        return None


def read(data_dir=None):
    """The cleaned looks store, cached by settings.json time and size; {} on any failure."""
    d = data_dir or bound()
    if not d:
        return {}
    try:
        st = os.stat(os.path.join(d, lk.SETTINGS_FILE))
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    hit = _seen.get(d)
    if hit and hit[0] == sig:
        return hit[1]
    try:
        store = lk.read_looks(d)
    except Exception:  # noqa: BLE001 - a bad file: the shipped looks
        store = {}
    _seen[d] = (sig, store)
    return store


def reel_controls(fn, base):
    """As reels.mjs reelControls: number, on/off and list controls only; inMs/outMs held to the overlay rule; calmer
    keys capped at the shipped value."""
    out = []
    for c in lk.schema_controls(fn):
        if c["kind"] not in ("number", "boolean", "enum"):
            continue
        c = dict(c)
        if c["kind"] == "number" and c["key"] in OVERLAY_MAX and c["max"] > OVERLAY_MAX[c["key"]]:
            c["max"] = max(c["min"], OVERLAY_MAX[c["key"]])
        if c["kind"] == "number" and CALMER_RE.match(c["key"]) and lk._num(base.get(c["key"])):
            c["max"] = max(c["min"], min(c["max"], base[c["key"]]))
        out.append(c)
    return out


def resolve(fn, base, over, guards):
    """base with the override held to reel_controls -> (values, overridden keys)."""
    vals = dict(base)
    done = []
    controls = {c["key"]: c for c in reel_controls(fn, base)}
    for k, v in (over or {}).items():
        c = controls.get(k)
        if not c:
            continue
        x = lk.clamp_value(c, v, guards)
        if x is not None:
            vals[k] = x
            done.append(k)
    return vals, done


def override(preset_id, fn, params, data_dir=None):
    """params (manifest defaults + the preset) with the user's Reel looks values for preset_id; unchanged on any
    failure or when the preset has no override."""
    try:
        over = ((read(data_dir).get(REEL) or {}).get(preset_id) or {}).get("params")
        if not over:
            return params
        vals, _ = resolve(fn, params, over, lk.load_guards())
        return vals
    except Exception:  # noqa: BLE001 - the shipped look
        return params


def _mapped(store, category, group, prefix):
    ch = (store.get(category) or {}).get(f"choice-{group}")
    if not ch:
        return None
    ids = [t[len(prefix):] for t in ch["ticked"] if t.startswith(prefix)]
    if not ids:
        return None
    return {"mode": ch["mode"], "ids": ids[:1] if ch["mode"] == "fixed" else ids}


def _known_ids():
    try:
        with open(os.path.join(CLIP_DATA, "look.json"), encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError):
        return {"transitions": [], "name": [], "cards": [], "music": [], "sources": []}
    ids = lambda g: [o["id"] for o in ((j.get("groups") or {}).get(g) or {}).get("options") or []]  # noqa: E731
    return {"transitions": ids("transitions"), "name": ids("name"), "cards": ids("cards"), "music": ids("music"),
            "sources": [s["id"] for s in j.get("sources") or []]}


KNOWN_IDS = _known_ids()


def apply_clip_look(look, store):
    """As reels.mjs applyClipLook. A part switched off on the Clips page (no ticks) stays off."""
    out = copy.deepcopy(look)

    def lay(part, ticks_key, ch, allow_lock=True):
        gv = out.get(part)
        if not ch or not isinstance(gv, dict) or not isinstance(gv.get(ticks_key), list) or not gv[ticks_key]:
            return
        ids = [x for x in ch["ids"] if x in KNOWN_IDS[part]]
        if not ids:
            return
        gv[ticks_key] = ids
        if allow_lock and "lock" in gv:
            gv["lock"] = ids[0] if ch["mode"] == "fixed" else None

    lay("transitions", "styles", _mapped(store, REEL, "transitions", "tr-"))
    lay("name", "styles", _mapped(store, REEL, "name", "name-"))
    lay("cards", "styles", _mapped(store, REEL, "ko", "ko-card-"), False)
    lay("music", "modes", _mapped(store, MUSIC, "mode", "mode-"))
    src = _mapped(store, MUSIC, "source", "src-")
    m = out.get("music")
    if src and isinstance(m, dict) and isinstance(m.get("sources"), list) and m["sources"]:
        ids = [x for x in src["ids"] if x in KNOWN_IDS["sources"]]
        if ids:
            m["sources"] = ids
    return out


def sfx_kinds(set_sfx, store):
    """As reels.mjs sfxKinds."""
    ch = _mapped(store, REEL, "sfx", "sfx-")
    if not ch:
        return list(set_sfx)
    keep = [k for k in set_sfx if k in ch["ids"]]
    if keep:
        return keep
    return [ch["ids"][0]] * len(set_sfx) if ch["mode"] == "fixed" and ch["ids"][0] in SFX_KINDS else list(set_sfx)


def sfx_gain_db(store):
    """The join sound volume change (dB, -12..0; quieter only)."""
    v = (((store.get(REEL) or {}).get("sfx-level") or {}).get("params") or {}).get("gainDb")
    return float(min(0, max(-12, math.floor(v + 0.5)))) if lk._num(v) else 0.0  # JS Math.round


def preset_choice(store, group, known):
    """As reels.mjs presetChoice: {"mode", "ids"} of the ticked presets in known, or None (all)."""
    ch = _mapped(store, REEL, group, "")
    if not ch:
        return None
    ids = [x for x in ch["ids"] if x in known]
    return {"mode": ch["mode"], "ids": ids} if ids else None


def pick(choice, seed_parts):
    """One id of a choice: the fixed one, or a seeded pick of the ticked."""
    if not choice:
        return None
    if choice["mode"] == "fixed" or len(choice["ids"]) == 1:
        return choice["ids"][0]
    h = hashlib.sha256("|".join([*(str(p) for p in seed_parts), "reel-looks"]).encode("utf-8")).digest()
    return random.Random(int.from_bytes(h[:8], "little")).choice(choice["ids"])


def thumb_picture(pic, store):
    """The thumbnail's picture values (data/clip/thumbnail.json picture) with the user's: colour and brightness only
    calmer than shipped."""
    over = (((store.get(REEL) or {}).get("thumb-picture") or {}).get("params")) or {}
    out = dict(pic)
    try:
        sat, bri = float(pic["saturation"]), float(pic["brightness"])
        if lk._num(over.get("saturation")):
            out["saturation"] = min(max(0.8, sat), max(0.8, float(over["saturation"])))
        if lk._num(over.get("brightness")):
            out["brightness"] = min(max(-2.0, bri), max(-2.0, float(over["brightness"])))
        if lk._num(over.get("sharpen")):
            out["sharpen"] = min(1.5, max(0.0, float(over["sharpen"])))
        if isinstance(over.get("vignette"), bool):
            out["vignette"] = over["vignette"]
    except (KeyError, TypeError, ValueError):
        return dict(pic)
    return out


def preset_ids(group, registry=None):
    """The registry preset ids of a preset group (family clipping, id starting with the group's prefix), A-Z."""
    prefix = PRESET_GROUPS.get(group)
    if not prefix:
        return []
    root = os.path.join(registry or os.path.join(lk.REPO, "registry"), "presets")
    out = []
    try:
        names = os.listdir(root)
    except OSError:
        return []
    for n in names:
        if n.startswith(prefix) and n.endswith(".json"):
            try:
                with open(os.path.join(root, n), encoding="utf-8") as f:
                    j = json.load(f)
            except (OSError, ValueError):
                continue
            if isinstance(j, dict) and j.get("id") == n[:-5] and j.get("family") == "clipping" and lk.ID_RE.match(j["id"]):
                out.append(j["id"])
    return sorted(out)


def theme_ids(ids, store):
    """The long-video themes kept by the Looks choice (ids the config lists only); none left -> ids."""
    ch = _mapped(store, REEL, "theme", "theme-")
    if not ch:
        return list(ids)
    keep = [i for i in ch["ids"] if i in ids]
    return keep or list(ids)
