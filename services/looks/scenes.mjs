// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L4 (D517): Settings > Scene looks. The model the routes and the scene look apply share, so what the page saves is
// what a scene gets. The user's values live in the L0 store (settings.json "looks", category "scene-looks"); data/looks,
// the user's own looks and the registry presets are never changed.
//   Grades: the 7 realism looks (D445, data/looks) and the user's own looks (RL5, <data>/looks). Controls: the strength
//     of each of the grade's effects (<type>_amount), in the range of that layer effect's registry schema; bloom only goes
//     calmer than shipped (it adds light). The studio server's scene look ops (scene.look, scene.realism, the look merge)
//     take the looks through gradesWithLooks, so a change shows the next time a grade is applied to a scene.
//   Which grade "Apply to a scene" uses: "Always this one" or "Random from the ticked" (choice, seeded, no repeat of the
//     last one). Applying goes through the studio's one scene look op (POST /ui/api/project/structure, op scene.look).
//   Layer filters: the layer filter presets (registry family layer-filters) with numbers to set. The Look panel takes a
//     changed filter's values as its starting values when the filter is next switched on for a layer (filterStarts).
//   looks["scene-looks"]["<look id | preset id>"].params   an item's changed values
//   looks["scene-looks"].choice                           { mode, ticked: [look ids] }
import { loadGuards, cleanLooks, clampValue, loadRegistry, pickItem } from './overrides.mjs';

export const SCENE_CATEGORY = 'scene-looks';
/** Effect types that add light: their strength only goes calmer than shipped (the flash rule). */
export const LIGHT_TYPES = Object.freeze(['bloom']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const KEY_RE = /^[a-z]{1,16}$/;

/** The number range of a layer effect param from its registry function (layer-<type>), or null. */
function rangeOf(reg, type, key) {
  for (const fn of reg.functions.values()) {
    const e = fn?.params?.schema?.properties?.effect?.properties;
    if (fn.family !== 'layer-filters' || !isPlain(e) || e.type?.const !== type) continue;
    const s = e[key];
    if (isPlain(s) && (s.type === 'number' || s.type === 'integer') && Number.isFinite(s.minimum) && Number.isFinite(s.maximum)) return { min: s.minimum, max: s.maximum, int: s.type === 'integer' };
  }
  return null;
}
const numControl = (key, label, r, cap = null) => {
  const max = cap === null ? r.max : Math.min(r.max, cap);
  return { key, label, kind: 'number', int: r.int, min: r.min, max, step: r.int ? Math.max(1, Math.round((r.max - r.min) / 100)) : Number(((r.max - r.min) / 100).toPrecision(2)) };
};
const typeLabel = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const LABELS = Object.freeze({ lut: 'Colour grade strength', sharpen: 'Sharpen', vignette: 'Vignette (dark edges)', grain: 'Film grain', bloom: 'Bloom (glow on bright parts)', clarity: 'Clarity (local contrast)', chromatic: 'Lens fringe' });

/** A grade as a looks item: { id, name, group: 'grade', own, summary, swatch, base, controls, look }. */
export function gradeItem(reg, look) {
  const base = {}, controls = [];
  for (const e of Array.isArray(look.effects) ? look.effects : []) {
    if (!isPlain(e) || typeof e.type !== 'string' || !KEY_RE.test(e.type) || typeof e.amount !== 'number') continue;
    const key = `${e.type}_amount`;
    if (key in base) continue;
    const r = rangeOf(reg, e.type, 'amount') ?? { min: 0, max: 1, int: false };
    base[key] = e.amount;
    controls.push(numControl(key, LABELS[e.type] ?? `${typeLabel(e.type)} strength`, r, LIGHT_TYPES.includes(e.type) ? e.amount : null));
  }
  return { id: look.id, name: String(look.name), group: 'grade', own: look.id.startsWith('user-'), summary: typeof look.summary === 'string' ? look.summary.slice(0, 300) : '',
    swatch: Array.isArray(look.swatch) ? look.swatch.filter((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)).slice(0, 6) : [], base, controls, look };
}

/** The layer filter items: { id (preset id), name, group: 'filter', type, base, controls }. */
export function filterItems(reg) {
  const out = [];
  for (const p of reg.presets.values()) {
    if (p.family !== 'layer-filters' || !isPlain(p.params?.effect) || typeof p.params.effect.type !== 'string') continue;
    const e = p.params.effect, base = {}, controls = [];
    for (const [k, v] of Object.entries(e)) {
      if (k === 'type' || typeof v !== 'number' || !KEY_RE.test(k)) continue;
      const r = rangeOf(reg, e.type, k);
      if (!r) continue;
      base[k] = v;
      controls.push(numControl(k, typeLabel(k), r, LIGHT_TYPES.includes(e.type) && k === 'amount' ? v : null));
    }
    if (controls.length) out.push({ id: p.id, name: String(p.name ?? p.id), group: 'filter', type: e.type, base, controls });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The page model. grades: the looks list (services/project/looks.mjs loadLooks, the built-in ones and the user's). */
export function loadSceneLooks({ registry = null, grades = [] } = {}) {
  const reg = registry ?? loadRegistry();
  return { grades: grades.map((l) => gradeItem(reg, l)), filters: filterItems(reg) };
}
export const sceneItems = (m) => [...m.grades, ...m.filters];

/** The values an item plays with: base, the user's override held to its control. -> { values, overridden, controls } */
export function resolveScene(item, looks, guards = loadGuards()) {
  const values = { ...item.base };
  const overridden = [];
  const ov = cleanLooks(looks)[SCENE_CATEGORY]?.[item.id]?.params;
  for (const [k, v] of Object.entries(isPlain(ov) ? ov : {})) {
    const c = item.controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  for (const c of item.controls) if (typeof values[c.key] === 'number') values[c.key] = clampValue(c, values[c.key], guards);
  return { values, overridden, controls: item.controls };
}

/** A grade (look) with the user's strengths in its effects; the same object when nothing changed. Never throws. */
export function gradeWithLooks(reg, look, looks, guards = loadGuards()) {
  try {
    if (!cleanLooks(looks)[SCENE_CATEGORY]?.[look.id]) return look;
    const it = gradeItem(reg, look);
    const r = resolveScene(it, looks, guards);
    if (!r.overridden.length) return look;
    const seen = new Set();
    const effects = look.effects.map((e) => {
      const key = `${e?.type}_amount`;
      if (!isPlain(e) || seen.has(key) || !r.overridden.includes(key)) return e;
      seen.add(key);
      return { ...e, amount: r.values[key] };
    });
    return { ...look, effects, shipped: look.effects }; // shipped: what an older apply may still carry (exact match only)
  } catch { return look; }
}
/** The looks list with the user's strengths (what the studio's scene look ops use). */
export const gradesWithLooks = (reg, list, looks, guards) => list.map((l) => gradeWithLooks(reg, l, looks, guards));

/** The grade choice ({ mode, ticked } held to the known grade ids) or null. */
export function gradeChoice(looks, m) {
  const ch = cleanLooks(looks)[SCENE_CATEGORY]?.choice;
  if (!ch) return null;
  const known = m.grades.map((g) => g.id);
  const ticked = ch.ticked.filter((t) => known.includes(t));
  if (!ticked.length) return null;
  return { mode: ch.mode, ticked: ch.mode === 'fixed' ? ticked.slice(0, 1) : ticked };
}
/** The grade "Apply to a scene" uses now, or null (no choice). history: the last picks (no repeat of the last one). */
export function pickGrade(looks, m, { seed = Date.now(), history = [] } = {}) {
  const ch = gradeChoice(looks, m);
  if (!ch) return null;
  return pickItem({ looks: { [SCENE_CATEGORY]: { choice: ch } }, category: SCENE_CATEGORY, seed, history, noRepeatLast: 1 });
}

/** The Look panel's starting values per effect type: { <type>: { <param>: value } } for each filter the user changed,
 *  when one filter preset alone stands for its type (two presets of a type, e.g. sepia and black and white: none). */
export function filterStarts(looks, m, guards = loadGuards()) {
  const count = new Map();
  for (const f of m.filters) count.set(f.type, (count.get(f.type) ?? 0) + 1);
  const out = {};
  for (const f of m.filters) {
    if (count.get(f.type) !== 1) continue;
    const r = resolveScene(f, looks, guards);
    if (r.overridden.length) out[f.type] = Object.fromEntries(f.controls.map((c) => [c.key, r.values[c.key]]));
  }
  return out;
}
