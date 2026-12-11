# SPDX-License-Identifier: GPL-3.0-or-later
"""Looks (D517, L0): the user's own values per look, read by the clip pipeline. Twin of services/looks/overrides.mjs
(same rules): preset params, then <data>/settings.json looks.<category>.<itemId>.params on top, each value held to the
function schema ranges, the safe ranges and the flash guard (data/effects/guards.json flash.maxPerSecond). Read only:
presets and data files are never changed; the studio writes the overrides."""
import json
import math
import os
import re

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CATEGORIES_FILE = os.path.join(REPO, "data", "look-settings", "categories.json")
GUARDS_FILE = os.path.join(REPO, "data", "effects", "guards.json")
SETTINGS_FILE = "settings.json"
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,79}$")
KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,47}$")
# "choice" or "choice-<scope>" (L1: one choice per canvas), as overrides.mjs CHOICE_KEY_RE
CHOICE_KEY_RE = re.compile(r"choice(-[a-z0-9]{1,16})?")  # used with fullmatch: no trailing newline, as Node
HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
FLASH_RATE_KEY = re.compile(r"^flash(es)?(PerSec|Rate|Hz)$", re.I)


def _read(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and v not in (float("inf"), float("-inf"))


def load_guards(path=GUARDS_FILE):
    try:
        return {"maxFlashPerSecond": float(_read(path)["flash"]["maxPerSecond"])}
    except (OSError, ValueError, KeyError, TypeError):
        return {"maxFlashPerSecond": 3.0}


def load_registry(root=os.path.join(REPO, "registry")):
    out = {"functions": {}, "presets": {}}
    for d in ("functions", "presets"):
        for name in os.listdir(os.path.join(root, d)):
            if not name.endswith(".json"):
                continue
            try:
                j = _read(os.path.join(root, d, name))
            except (OSError, ValueError):
                continue
            if isinstance(j, dict) and isinstance(j.get("id"), str):
                out[d][j["id"]] = j
    return out


def schema_controls(fn):
    """The editable params of a function, as in overrides.mjs schemaControls (number, boolean, enum, colour, string)."""
    props = (((fn or {}).get("params") or {}).get("schema") or {}).get("properties")
    if not isinstance(props, dict):
        return []
    safe = (fn.get("params") or {}).get("safeRanges") or {}
    out = []
    for key, s in props.items():
        if not KEY_RE.match(key) or not isinstance(s, dict) or "$ref" in s:
            continue
        if isinstance(s.get("enum"), list):
            if all(isinstance(v, (str, int, float)) and not isinstance(v, bool) for v in s["enum"]):
                out.append({"key": key, "kind": "enum", "options": list(s["enum"])})
            continue
        t = s.get("type")
        if t == "boolean":
            out.append({"key": key, "kind": "boolean"})
        elif t in ("integer", "number"):
            lo = s.get("minimum") if _num(s.get("minimum")) else None
            hi = s.get("maximum") if _num(s.get("maximum")) else None
            sr = safe.get(key)
            if isinstance(sr, list) and len(sr) == 2 and all(_num(x) for x in sr):
                lo = sr[0] if lo is None else max(lo, sr[0])
                hi = sr[1] if hi is None else min(hi, sr[1])
            if lo is None or hi is None or lo > hi:
                continue
            out.append({"key": key, "kind": "number", "int": t == "integer", "min": lo, "max": hi})
        elif t == "string":
            if s.get("pattern") == HEX_RE.pattern or s.get("format") == "color":
                out.append({"key": key, "kind": "colour"})
            else:
                out.append({"key": key, "kind": "string", "maxLength": s.get("maxLength", 120) if isinstance(s.get("maxLength"), int) else 120,
                            "minLength": s.get("minLength", 0) if isinstance(s.get("minLength"), int) else 0, "pattern": s.get("pattern")})
    return out


def clamp_value(c, v, guards):
    """One value held to its control; None when it does not fit (the preset value stays)."""
    if c["kind"] == "number":
        if not _num(v):
            return None
        hi = c["max"]
        if FLASH_RATE_KEY.match(c["key"]):
            hi = min(hi, guards["maxFlashPerSecond"])
        x = math.floor(v + 0.5) if c["int"] else v  # as JS Math.round (Python round() rounds half to even)
        return min(hi, max(c["min"], x))
    if c["kind"] == "boolean":
        return v if isinstance(v, bool) else None
    if c["kind"] == "enum":
        return v if not isinstance(v, bool) and v in c["options"] else None  # True == 1 in Python; JS keeps them apart
    if c["kind"] == "colour":
        return v if isinstance(v, str) and HEX_RE.match(v) else None
    # len(): code points, as overrides.mjs [...v].length
    if not isinstance(v, str) or not (c["minLength"] <= len(v) <= c["maxLength"]) or re.search(r"[\x00-\x1f]", v):
        return None
    if c.get("pattern") and not re.search(c["pattern"], v):
        return None
    return v


def read_looks(data_dir):
    """settings.json looks, cleaned like overrides.mjs cleanLooks (anything malformed is dropped)."""
    try:
        v = _read(os.path.join(data_dir, SETTINGS_FILE)).get("looks")
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(v, dict):
        return {}
    out = {}
    for cat, c in v.items():
        if not isinstance(cat, str) or not ID_RE.match(cat) or not isinstance(c, dict):
            continue
        o = {}
        for k, x in c.items():
            if isinstance(k, str) and CHOICE_KEY_RE.fullmatch(k):
                if isinstance(x, dict) and x.get("mode") in ("fixed", "random") and isinstance(x.get("ticked"), list):
                    seen = []
                    for t in x["ticked"]:
                        if isinstance(t, str) and ID_RE.match(t) and t not in seen:
                            seen.append(t)
                    o[k] = {"mode": x["mode"], "ticked": seen[:200]}
            elif isinstance(k, str) and ID_RE.match(k) and isinstance(x, dict) and isinstance(x.get("params"), dict):
                p = {pk: pv for pk, pv in x["params"].items() if isinstance(pk, str) and KEY_RE.match(pk) and isinstance(pv, (int, float, str, bool))}
                if p:
                    o[k] = {"params": p}
        if o:
            out[cat] = o
    return out


def item_of(registry, category, item_id, categories_file=CATEGORIES_FILE):
    """{category, id, preset, fn} when item_id is a preset of the category's families, else None."""
    cats = {c["id"]: c for c in _read(categories_file)["categories"]}
    cat = cats.get(category)
    if not cat or not isinstance(item_id, str) or not ID_RE.match(item_id):
        return None
    preset = registry["presets"].get(item_id)
    if not preset or preset.get("family") not in cat["families"]:
        return None
    return {"category": category, "id": item_id, "preset": preset, "fn": registry["functions"].get(preset.get("function"))}


def resolve_look(item, looks, guards=None):
    """{"params", "overridden"} for an item (None for None), same as overrides.mjs resolveLook."""
    if item is None:
        return None
    guards = guards or load_guards()
    controls = {c["key"]: c for c in schema_controls(item["fn"])}
    params = json.loads(json.dumps(item["preset"].get("params") or {}))
    overridden = []
    for k, v in ((looks.get(item["category"]) or {}).get(item["id"]) or {}).get("params", {}).items():
        c = controls.get(k)
        if not c:
            continue
        x = clamp_value(c, v, guards)
        if x is not None:
            params[k] = x
            overridden.append(k)
    for c in controls.values():
        if c["kind"] == "number" and _num(params.get(c["key"])):
            params[c["key"]] = clamp_value(c, params[c["key"]], guards)
    return {"params": params, "overridden": overridden}


def look_params(data_dir, category, item_id, registry=None):
    """The params the clip pipeline uses for one look, or None for an unknown item."""
    reg = registry or load_registry()
    return resolve_look(item_of(reg, category, item_id), read_looks(data_dir))
