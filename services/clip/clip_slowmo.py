# SPDX-License-Identifier: GPL-3.0-or-later
"""D459 slow motion on every edit type (user 2026-11-29): one half-speed moment on the first kill, then the piece
catches up and keeps its length (the speed-ramp core function, registry/functions/speed-ramp.json; rendered by
clip_montage._ramp_video/_ramp_audio).

  Settings > Clips > Slow motion, per edit type, in <data>/settings.json
  clips.slowMotion = {"byType": {<type>: {"on": true | false, "factor": 0.5 .. 0.9}}}
    on      false = no slow motion on that type at all (a reel style's own slow motion included)
    factor  the playback speed of the slow part (0.5 = half speed)
  Nothing saved for a type = data/clip/reel-edit-defaults.json slowMotion (on, factor 0.5, about 0.5 s). A saved type
  that breaks the rules falls back to that default (logged). services/studio-ui/user-settings.mjs checks the same
  value with the same rules (slowMotionProblems).

  Precedence (ramp_spec): the user's off wins over everything; else a reel style that brings its own slow motion keeps
  its ramp (its factor and length); else the default ramp at the user's factor.
  Where: reel, impact, montage (clipper._style_render_plan: the first kill the ramp fits around), beatdrop (the
  ragdoll slow motion: its own rhythm, on/off and factor from here), long (the first kill of each segment, at most
  longMaxPerVideo per video). countdown has none of its own: its entries already carry their type's slow motion.
  With burned-in captions no ramp is added (the words would fall out of step with the slowed picture and sound).

  problems(v) / effective(data_dir) / for_type(data_dir, type) / ramp_spec(setting, style_ramp)
"""

from __future__ import annotations

import os
import sys

from clip_common import SETTINGS_FILE, ClipError, load_json
import clip_realism as rreal

SETTINGS_KEY = "slowMotion"


def defaults():
    return rreal.load_defaults()


def types(d=None):
    return tuple((d or defaults())["slowMotionTypes"])


def _range(d):
    r = d["slowMotion"]["factorRange"]
    return float(r["min"]), float(r["max"])


def problems(v, d=None):
    """Problems with a clips.slowMotion value; [] when fine."""
    d = d or defaults()
    if not isinstance(v, dict):
        return ["clips.slowMotion must be an object"]
    out = [f"unknown clips.slowMotion setting {k}" for k in v if k != "byType"]
    bt = v.get("byType", {})
    if not isinstance(bt, dict):
        return out + ["clips.slowMotion.byType must be an object"]
    lo, hi = _range(d)
    for t, x in bt.items():
        w = f"clips.slowMotion.byType.{t}"
        if t not in types(d):
            out.append(f"clips.slowMotion.byType: unknown edit type {t}")
            continue
        if not isinstance(x, dict):
            out.append(f"{w} must be an object")
            continue
        out += [f"unknown {w} setting {k}" for k in x if k not in ("on", "factor")]
        if "on" in x and not isinstance(x["on"], bool):
            out.append(f"{w}.on must be true or false")
        if "factor" in x:
            f = x["factor"]
            if isinstance(f, bool) or not isinstance(f, (int, float)) or not lo <= float(f) <= hi:
                out.append(f"{w}.factor must be a number from {lo:g} to {hi:g}")
    return out


def default_for(d=None):
    s = (d or defaults())["slowMotion"]
    return {"on": bool(s["on"]), "factor": float(s["factor"]), "sec": float(s["sec"]),
            "catchUp": float(s["catchUp"]), "audio": s["audio"], "preset": s["preset"]}


def effective(data_dir, d=None):
    """{type: {"on", "factor", "sec", "catchUp", "audio", "preset"}} for every slow-motion type; a type with nothing
    (valid) saved has the default; a saved type with a problem falls back to the default (logged)."""
    d = d or defaults()
    out = {t: default_for(d) for t in types(d)}
    if not data_dir:
        return out
    try:
        j = load_json(os.path.join(data_dir, SETTINGS_FILE))
    except (OSError, ClipError, ValueError):
        return out
    c = j.get("clips") if isinstance(j, dict) else None
    v = c.get(SETTINGS_KEY) if isinstance(c, dict) else None
    if v is None:
        return out
    if not isinstance(v, dict) or not isinstance(v.get("byType", {}), dict):
        print("slow motion: the saved setting is not readable; every type uses its default", file=sys.stderr)
        return out
    for t, x in (v.get("byType") or {}).items():
        if t not in out:
            continue
        bad = problems({"byType": {t: x}}, d)
        if bad:
            print(f"slow motion: {t}: the saved setting is not usable ({bad[0]}); the default is used", file=sys.stderr)
            continue
        out[t] = dict(out[t], **{k: (bool(x[k]) if k == "on" else float(x[k])) for k in ("on", "factor") if k in x})
    return out


def for_type(data_dir, t):
    """This type's slow motion, or None for a type without one (countdown, unknown)."""
    return effective(data_dir).get(t)


def ramp_spec(setting, style_ramp=None):
    """The ramp a reel gets -> {"preset", "factor", "sec"} (reel_style.ramp_for's input) or None.
    setting None (an unknown type): only the style's ramp. setting off: None, style included. Style ramp: kept as is.
    Else the default ramp at the user's factor."""
    if setting is not None and not setting.get("on"):
        return None
    if style_ramp:
        return style_ramp
    if setting is None:
        return None
    return {"preset": setting["preset"], "factor": float(setting["factor"]), "sec": float(setting["sec"]),
            "catchUp": float(setting["catchUp"]), "source": "settings"}
