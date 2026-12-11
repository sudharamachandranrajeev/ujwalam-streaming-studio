// SPDX-License-Identifier: GPL-3.0-or-later
// Looks (D517, L0): the user's own values for each look, kept in <dataDir>/settings.json under "looks" (survives
// updates). Presets (registry/presets) and data files are never changed. Shape:
//   looks.<category>.<itemId>.params = { <param>: value }   only the params the user changed
//   looks.<category>.choice = { mode: "fixed" | "random", ticked: [itemId, ...] }
//   looks.<category>.choice-<scope> = the same, for one scope of a page (L1: choice-h, choice-v, one per canvas)
// One resolver: preset params, then the override, held to the function's schema ranges and safe ranges and to the
// flash guard (data/effects/guards.json flash.maxPerSecond). services/clip/looks.py is the Python twin (same rules).
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CATEGORIES_FILE = path.join(REPO, 'data', 'look-settings', 'categories.json');
export const GUARDS_FILE = path.join(REPO, 'data', 'effects', 'guards.json');
export const SETTINGS_FILE = 'settings.json';
export const LOOKS_KEY = 'looks';
export const CHOICE_MODES = Object.freeze(['fixed', 'random']);
export const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
// A param that sets how often something flashes may not pass the flash guard (at most N flashes per second).
export const FLASH_RATE_KEY = /^flash(es)?(PerSec|Rate|Hz)$/i;
const MAX_TICKED = 200;
/** "choice" or "choice-<scope>" (L1: one choice per canvas). */
export const CHOICE_KEY_RE = /^choice(-[a-z0-9]{1,16})?$/;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

export function loadCategories(file = CATEGORIES_FILE) {
  const j = readJson(file);
  return { categories: j.categories, elementCategories: j.elementCategories };
}
// read again only when the file changes: the camera pop sync resolves every pop on each status tick
const guardsSeen = new Map(); // file -> { sig, value }
export function loadGuards(file = GUARDS_FILE) {
  let sig = null;
  try { const st = statSync(file); sig = `${st.mtimeMs}:${st.size}`; } catch { sig = null; }
  const seen = guardsSeen.get(file);
  if (sig !== null && seen?.sig === sig) return seen.value;
  let value;
  try { const j = readJson(file); value = Object.freeze({ maxFlashPerSecond: Number(j.flash?.maxPerSecond) || 3 }); } catch { value = Object.freeze({ maxFlashPerSecond: 3 }); }
  if (sig !== null) guardsSeen.set(file, { sig, value });
  return value;
}

/** The registry: { functions: Map id -> fn, presets: Map id -> preset }. */
export function loadRegistry(root = path.join(REPO, 'registry')) {
  const functions = new Map(), presets = new Map();
  for (const [dir, map] of [['functions', functions], ['presets', presets]]) {
    for (const f of readdirSync(path.join(root, dir))) {
      if (!f.endsWith('.json')) continue;
      try { const j = readJson(path.join(root, dir, f)); if (typeof j.id === 'string') map.set(j.id, j); } catch { /* a broken file is skipped */ }
    }
  }
  return { functions, presets };
}

/** One control per editable param of a function schema (L0 kinds: number, boolean, enum, colour, string). A param the
 *  controls cannot edit ($ref, object, array, a number without both bounds) is left out: it keeps the preset value. */
export function schemaControls(fn) {
  const props = fn?.params?.schema?.properties;
  if (!isPlain(props)) return [];
  const safe = isPlain(fn.params.safeRanges) ? fn.params.safeRanges : {};
  const out = [];
  for (const [key, s] of Object.entries(props)) {
    if (!KEY_RE.test(key) || !isPlain(s) || s.$ref) continue;
    const label = s.title ? String(s.title) : labelOf(key);
    if (Array.isArray(s.enum)) {
      if (s.enum.every((v) => typeof v === 'string' || typeof v === 'number')) out.push({ key, label, kind: 'enum', options: [...s.enum] });
      continue;
    }
    if (s.type === 'boolean') { out.push({ key, label, kind: 'boolean' }); continue; }
    if (s.type === 'integer' || s.type === 'number') {
      let lo = Number.isFinite(s.minimum) ? s.minimum : null, hi = Number.isFinite(s.maximum) ? s.maximum : null;
      const sr = safe[key];
      if (Array.isArray(sr) && sr.length === 2 && sr.every(Number.isFinite)) { lo = lo === null ? sr[0] : Math.max(lo, sr[0]); hi = hi === null ? sr[1] : Math.min(hi, sr[1]); }
      if (lo === null || hi === null || lo > hi) continue;
      const int = s.type === 'integer';
      out.push({ key, label, kind: 'number', int, min: lo, max: hi, step: int ? Math.max(1, Math.round((hi - lo) / 100)) : Number(((hi - lo) / 100).toPrecision(2)) });
      continue;
    }
    if (s.type === 'string') {
      if (s.pattern === HEX_RE.source || s.format === 'color') { out.push({ key, label, kind: 'colour' }); continue; }
      out.push({ key, label, kind: 'string', maxLength: Number.isInteger(s.maxLength) ? s.maxLength : 120, minLength: Number.isInteger(s.minLength) ? s.minLength : 0, ...(typeof s.pattern === 'string' ? { pattern: s.pattern } : {}) });
    }
  }
  return out;
}
/** "showMs" -> "Show ms", "flash_peak" -> "Flash peak". */
export function labelOf(key) {
  const s = key.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The effective range of a number control after the flash guard. */
function limitsOf(c, guards) {
  let hi = c.max;
  if (FLASH_RATE_KEY.test(c.key)) hi = Math.min(hi, guards.maxFlashPerSecond);
  return [c.min, hi];
}

/** Problems with an override { key: value } against the controls (strict: what Save may store); [] when fine. */
export function paramProblems(controls, params, guards = loadGuards()) {
  if (!isPlain(params)) return ['params must be an object'];
  const out = [];
  for (const [k, v] of Object.entries(params)) {
    const c = controls.find((x) => x.key === k);
    if (!c) { out.push(`unknown setting ${String(k).slice(0, 48)}`); continue; }
    if (c.kind === 'number') {
      const [lo, hi] = limitsOf(c, guards);
      if (typeof v !== 'number' || !Number.isFinite(v)) out.push(`${k} must be a number`);
      else if (c.int && !Number.isInteger(v)) out.push(`${k} must be a whole number`);
      else if (v < lo || v > hi) out.push(`${k} must be between ${lo} and ${hi}`);
    } else if (c.kind === 'boolean') { if (typeof v !== 'boolean') out.push(`${k} must be on or off`); }
    else if (c.kind === 'enum') { if (!c.options.includes(v)) out.push(`${k} must be one of the list`); }
    else if (c.kind === 'colour') { if (typeof v !== 'string' || !HEX_RE.test(v)) out.push(`${k} must be a colour like #33aaff`); }
    else if (c.kind === 'string') {
      if (typeof v !== 'string') out.push(`${k} must be text`);
      // length in code points, as looks.py len()
      else if ([...v].length > c.maxLength || [...v].length < c.minLength) out.push(`${k} must be ${c.minLength} to ${c.maxLength} characters`);
      else if (/[\u0000-\u001f]/.test(v)) out.push(`${k} may not hold control characters`);
      else if (c.pattern && !new RegExp(c.pattern).test(v)) out.push(`${k} is not in the right form`);
    }
  }
  return out;
}

/** One value held to its control: a number clamped (and rounded for integers), anything else invalid -> undefined. */
export function clampValue(c, v, guards = loadGuards()) {
  if (c.kind === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    const [lo, hi] = limitsOf(c, guards);
    const x = Math.min(hi, Math.max(lo, c.int ? Math.round(v) : v));
    return x;
  }
  return paramProblems([c], { [c.key]: v }, guards).length ? undefined : v;
}

/** The look item of a category: a registry preset whose family belongs to the category. null when unknown. */
export function itemOf(reg, cats, category, itemId) {
  const cat = cats.categories.find((c) => c.id === category);
  if (!cat || typeof itemId !== 'string' || !ID_RE.test(itemId)) return null;
  const preset = reg.presets.get(itemId);
  if (!preset || !cat.families.includes(preset.family)) return null;
  const fn = reg.functions.get(preset.function) ?? null;
  return { category, id: itemId, name: String(preset.name ?? itemId), preset, fn };
}

/** The items of a category (id, name), A-Z by name. */
export function itemsOf(reg, cats, category) {
  const cat = cats.categories.find((c) => c.id === category);
  if (!cat) return [];
  return [...reg.presets.values()].filter((p) => cat.families.includes(p.family))
    .map((p) => ({ id: p.id, name: String(p.name ?? p.id) })).sort((a, b) => a.name.localeCompare(b.name));
}

// ---- the store (settings.json "looks") ----
/** The valid part of a looks value (anything malformed is dropped; a bad file never stops Ujwalam). */
export function cleanLooks(v) {
  if (!isPlain(v)) return {};
  const out = {};
  for (const [cat, c] of Object.entries(v)) {
    if (!ID_RE.test(cat) || !isPlain(c)) continue;
    const o = {};
    for (const [k, x] of Object.entries(c)) {
      if (CHOICE_KEY_RE.test(k)) {
        if (isPlain(x) && CHOICE_MODES.includes(x.mode) && Array.isArray(x.ticked)) o[k] = { mode: x.mode, ticked: [...new Set(x.ticked.filter((t) => typeof t === 'string' && ID_RE.test(t)))].slice(0, MAX_TICKED) };
      } else if (ID_RE.test(k) && isPlain(x) && isPlain(x.params)) {
        const p = Object.fromEntries(Object.entries(x.params).filter(([pk, pv]) => KEY_RE.test(pk) && ['number', 'string', 'boolean'].includes(typeof pv)));
        if (Object.keys(p).length) o[k] = { params: p };
      }
    }
    if (Object.keys(o).length) out[cat] = o;
  }
  return out;
}

export function readLooks(dataDir) {
  try { return cleanLooks(readJson(path.join(dataDir, SETTINGS_FILE))[LOOKS_KEY]); } catch { return {}; }
}

/** Writes settings.json "looks" (atomic), keeping every other key. */
export function writeLooks(dataDir, looks) {
  const f = path.join(dataDir, SETTINGS_FILE);
  let j = {};
  try { j = readJson(f); } catch { j = {}; }
  if (!isPlain(j)) j = {};
  const clean = cleanLooks(looks);
  if (Object.keys(clean).length) j[LOOKS_KEY] = clean; else delete j[LOOKS_KEY];
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(`${f}.tmp`, JSON.stringify(j, null, 2));
  renameSync(`${f}.tmp`, f);
  return clean;
}

/** looks with item's override set to params (merged over its earlier override). Values equal to the preset are not stored. */
export function withOverride(looks, item, params) {
  const next = structuredClone(cleanLooks(looks));
  const base = item.preset.params ?? {};
  const cur = next[item.category]?.[item.id]?.params ?? {};
  const merged = { ...cur, ...params };
  for (const [k, v] of Object.entries(merged)) if (base[k] === v) delete merged[k];
  next[item.category] ??= {};
  if (Object.keys(merged).length) next[item.category][item.id] = { params: merged };
  else delete next[item.category][item.id];
  if (!Object.keys(next[item.category]).length) delete next[item.category];
  return next;
}
/** looks with the item back to its preset (Reset to default). */
export function withoutOverride(looks, category, itemId) {
  const next = structuredClone(cleanLooks(looks));
  if (next[category]) { delete next[category][itemId]; if (!Object.keys(next[category]).length) delete next[category]; }
  return next;
}
/** Problems with a category choice { mode, ticked }; [] when fine. ticked must be items of the category. */
export function choiceProblems(choice, known) {
  if (!isPlain(choice)) return ['choice must be an object'];
  const out = [];
  for (const k of Object.keys(choice)) if (!['mode', 'ticked'].includes(k)) out.push(`unknown choice setting ${String(k).slice(0, 32)}`);
  if (!CHOICE_MODES.includes(choice.mode)) out.push('mode must be fixed or random');
  if (!Array.isArray(choice.ticked)) out.push('ticked must be a list');
  else {
    if (choice.ticked.length > MAX_TICKED) out.push('too many ticked');
    for (const t of choice.ticked) if (!known.includes(t)) out.push(`unknown item ${String(t).slice(0, 80)}`);
    if (choice.mode === 'fixed' && choice.ticked.length !== 1) out.push('"Always this one" needs exactly one item');
    if (choice.mode === 'random' && choice.ticked.length < 1) out.push('tick at least one item');
  }
  return out;
}
export function withChoice(looks, category, choice, key = 'choice') {
  if (!CHOICE_KEY_RE.test(key)) throw new RangeError('bad choice key');
  const next = structuredClone(cleanLooks(looks));
  next[category] ??= {};
  next[category][key] = { mode: choice.mode, ticked: [...new Set(choice.ticked)] };
  return next;
}

/** The params a look plays with: preset params, the user's override on top, each held to the schema, safe ranges and
 *  flash guard. A stored value that no longer fits (a schema changed in an update) is clamped or falls back.
 *  -> { params, overridden: [keys], controls } or null for an unknown item. */
export function resolveLook({ item, looks, guards = loadGuards() }) {
  if (!item) return null;
  const controls = schemaControls(item.fn);
  const params = structuredClone(item.preset.params ?? {});
  const ov = cleanLooks(looks)[item.category]?.[item.id]?.params ?? {};
  const overridden = [];
  for (const [k, v] of Object.entries(ov)) {
    const c = controls.find((x) => x.key === k);
    if (!c) continue; // a setting the function no longer has
    const x = clampValue(c, v, guards);
    if (x !== undefined) { params[k] = x; overridden.push(k); }
  }
  // the preset itself is held to the flash guard too
  for (const c of controls) if (c.kind === 'number' && typeof params[c.key] === 'number') params[c.key] = clampValue(c, params[c.key], guards);
  return { params, overridden, controls };
}

/** The item to play for a category choice: fixed -> the ticked one; random -> a seeded pick from the ticked ones with no
 *  repeat of the last noRepeatLast (the pool rules). null when no choice is stored. */
export function pickItem({ looks, category, seed = Date.now(), history = [], noRepeatLast = 1 }) {
  const ch = cleanLooks(looks)[category]?.choice;
  if (!ch || !ch.ticked.length) return null;
  if (ch.mode === 'fixed') return ch.ticked[0];
  const pool = createPool({ items: ch.ticked.map((id) => ({ id, weight: 1 })), noRepeatLast: Math.min(noRepeatLast, ch.ticked.length - 1), rng: mulberry32(seed), history });
  return pool.pick();
}
