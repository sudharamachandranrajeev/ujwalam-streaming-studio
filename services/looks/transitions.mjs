// SPDX-License-Identifier: GPL-3.0-or-later
// Transition looks (D517 L1): every scene transition as a look item, its controls, its values and the canvas choice.
//
// Items (ids fit the looks store, lower case):
//   a type:    cut, fade, slide, swipe, wipe, fade-color, move, blur-zoom, light-leak, motion-swipe, glitch, heartbeat, pop
//   a stinger: stinger.<id>     the built-in ones (data/transitions/stingers); they keep their own cut point
//   imported:  imported.<id>    an Imported element the user put in the Transitions category (alpha WebM), played as a
//                               stinger from base userluts (<data>/looks), rel elements/items/<file>; cut point in the middle
// Controls: the fields the project schema gives the type (data/schemas/project.schema.json canvas transition; limits as
// services/project/validate.mjs), with the plain labels, steps and page ranges of data/look-settings/transition-looks.json, in the
// control shape LookControls.qml draws (overrides.mjs schemaControls).
// One source of truth:
//   - "Always this one" is the canvas transition in the project file (the same record the Transitions panel and
//     Settings > Transitions edit); the page writes it through the same route, so it applies live the same way.
//   - The values of a type for "Random from the ones ticked" are the user's overrides in settings.json looks.transitions
//     (presets and data are never changed); the ticked list and the mode per canvas are looks.transitions.choice-h / -v.
//   - Random never picks move (D511 POOL_EXCLUDED_TRANSITIONS). The pick is seeded, with no repeat of the last one.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { POOL_EXCLUDED_TRANSITIONS, poolSafeTransitions } from '../event-core/auto-scenes.mjs';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';
import { REPO, cleanLooks, clampValue } from './overrides.mjs';

export const CATEGORY = 'transitions';
export const CANVASES = Object.freeze(['h', 'v']);
export const choiceKey = (canvas) => `choice-${canvas}`;
const LOOKS_FILE = path.join(REPO, 'data', 'look-settings', 'transition-looks.json');
const SCHEMA_FILE = path.join(REPO, 'data', 'schemas', 'project.schema.json');
const EASING_FILE = path.join(REPO, 'data', 'transitions', 'easing.json');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

// the type <-> item id map (ids are lower case in the store)
const TYPE_IDS = Object.freeze({ cut: 'cut', fade: 'fade', slide: 'slide', swipe: 'swipe', wipe: 'wipe', fadeColor: 'fade-color', move: 'move',
  blurZoom: 'blur-zoom', lightLeak: 'light-leak', motionSwipe: 'motion-swipe', glitch: 'glitch', heartbeat: 'heartbeat', pop: 'pop' });
export const idOfType = (type) => TYPE_IDS[type] ?? null;
export const typeOfId = (id) => Object.keys(TYPE_IDS).find((t) => TYPE_IDS[t] === id) ?? null;
// the fields each type takes besides durationMs (services/project/validate.mjs TRANSITION_OWN, easing: EASED_TYPES)
const SHADERS = ['blurZoom', 'lightLeak', 'motionSwipe', 'glitch', 'heartbeat', 'pop'];
export function fieldsOf(type, { fadeEasing = true } = {}) {
  if (type === 'cut') return [];
  const own = { slide: ['direction'], swipe: ['direction', 'swipeIn'], wipe: ['pattern', 'softness', 'invert'], fadeColor: ['color', 'pointPct'], motionSwipe: ['easing', 'direction'] }[type];
  if (own) return ['durationMs', ...own];
  if (type === 'fade') return fadeEasing ? ['durationMs', 'easing'] : ['durationMs'];
  if (SHADERS.includes(type)) return ['durationMs', 'easing'];
  return ['durationMs']; // move
}

let cache = null;
export function loadData() {
  if (cache) return cache;
  const looks = readJson(LOOKS_FILE);
  const schema = readJson(SCHEMA_FILE).$defs.canvas.properties.transition.properties;
  const easing = readJson(EASING_FILE);
  cache = { looks, schema, easing };
  return cache;
}

/** The look items of the page. env: { kinds: [{id,label,help,available,reason?}] (transitions.types view), stingers:
 *  [{id,label,description,pointMs}], imported: [library items in the Transitions category with a file] }. */
export function itemsOf(env) {
  const out = [];
  for (const k of env.kinds ?? []) {
    if (k.id === 'stinger') continue; // a stinger is picked by clip, below
    const id = idOfType(k.id);
    if (!id) continue;
    out.push({ id, type: k.id, group: 'type', name: k.label, help: k.help ?? '', available: k.available !== false, ...(k.reason ? { reason: k.reason } : {}),
      randomOk: !POOL_EXCLUDED_TRANSITIONS.includes(k.id) });
  }
  const stingerOn = (env.kinds ?? []).find((k) => k.id === 'stinger');
  const stOk = stingerOn ? stingerOn.available !== false : true;
  for (const s of env.stingers ?? []) {
    out.push({ id: `stinger.${s.id}`, type: 'stinger', group: 'stinger', name: `Stinger: ${s.label}`, help: s.description ?? '', stinger: s.id, pointMs: s.pointMs,
      available: stOk, ...(stOk ? {} : { reason: stingerOn.reason }), randomOk: true });
  }
  for (const it of env.imported ?? []) {
    out.push({ id: `imported.${it.id}`, type: 'stinger', group: 'imported', name: `Your clip: ${it.name}`, help: 'A clip you imported (Imported elements, Transitions).',
      element: it.id, file: it.file, durationMs: Math.round((Number(it.durationSec) || 1) * 1000), available: stOk, ...(stOk ? {} : { reason: stingerOn.reason }), randomOk: true });
  }
  return out;
}

/** The controls of an item (LookControls shape). env: { wipes: [{id,label,available}], fadeEasing }. */
export function controlsOf(item, env = {}) {
  const { looks, schema, easing } = loadData();
  const f = looks.fields;
  const lbl = (k) => f[k]?.label ?? k;
  const num = (k, lo, hi, int) => {
    const r = f[k]?.range, s = schema[k] ?? {};
    let min = Number.isFinite(s.minimum) ? s.minimum : lo, max = Number.isFinite(s.maximum) ? s.maximum : hi;
    if (Array.isArray(r)) { min = Math.max(min, r[0]); max = Math.min(max, r[1]); }
    if (Number.isFinite(lo)) min = Math.max(min, lo);
    if (Number.isFinite(hi)) max = Math.min(max, hi);
    return { key: k, label: lbl(k) + (f[k]?.unit ? ` (${f[k].unit})` : ''), kind: 'number', int, min, max, step: f[k]?.step ?? (int ? 1 : 0.01) };
  };
  if (item.group === 'stinger') return []; // built-in: fully covered at its own cut point, made without sound
  if (item.group === 'imported') return [num('pointMs', 0, Math.min(10000, item.durationMs), true), { key: 'audio', label: lbl('audio'), kind: 'boolean' }];
  const out = [];
  for (const k of fieldsOf(item.type, env)) {
    if (k === 'durationMs') out.push(num(k, null, null, true));
    else if (k === 'easing') out.push({ key: k, label: lbl(k), kind: 'enum', options: easing.easing.map((e) => e.id), labels: easing.easing.map((e) => e.label) });
    else if (k === 'direction') { const o = schema.direction.enum; out.push({ key: k, label: lbl(k), kind: 'enum', options: [...o], labels: o.map((d) => looks.directionLabels[d] ?? d) }); }
    else if (k === 'pattern') {
      const w = (env.wipes ?? []).filter((x) => x.available !== false); // only the wipe pictures this engine has
      out.push({ key: k, label: lbl(k), kind: 'enum', options: w.map((x) => x.id), labels: w.map((x) => x.label) });
    } else if (k === 'softness') out.push(num(k, null, null, false));
    else if (k === 'pointPct') out.push(num(k, null, null, true));
    else if (k === 'color') out.push({ key: k, label: lbl(k), kind: 'colour' });
    else out.push({ key: k, label: lbl(k), kind: 'boolean' }); // swipeIn, invert
  }
  return out;
}

/** The starting values of an item (before the user's changes). */
export function defaultsOf(item, env = {}) {
  const d = loadData().looks.defaults;
  if (item.group === 'stinger') return {};
  if (item.group === 'imported') return { pointMs: Math.round(item.durationMs / 2), audio: d.imported?.audio !== false };
  const base = { ...(d[item.type] ?? {}) };
  const keep = fieldsOf(item.type, env);
  for (const k of Object.keys(base)) if (!keep.includes(k)) delete base[k];
  const pat = controlsOf(item, env).find((c) => c.key === 'pattern');
  if (pat && pat.options.length && !pat.options.includes(base.pattern)) base.pattern = pat.options[0];
  return base;
}

/** The values an item plays with in the random mix: defaults, the user's overrides on top, each held to its control. */
export function resolveItem(item, looks, env = {}) {
  const controls = controlsOf(item, env);
  const values = defaultsOf(item, env);
  const ov = cleanLooks(looks)[CATEGORY]?.[item.id]?.params ?? {};
  const overridden = [];
  for (const [k, v] of Object.entries(ov)) {
    const c = controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  return { values, overridden, controls };
}

/** The project transition of an item with its values on a canvas. */
export function transitionOf(item, values, canvas) {
  if (item.group === 'stinger') return { type: 'stinger', durationMs: 0, file: { base: 'data', rel: `transitions/stingers/${item.stinger}-${canvas}.webm` }, pointMs: item.pointMs };
  if (item.group === 'imported') return { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: `elements/${item.file}` }, pointMs: values.pointMs, ...(values.audio === false ? { audio: false } : {}) };
  const t = { type: item.type, durationMs: item.type === 'cut' ? 0 : values.durationMs };
  for (const k of fieldsOf(item.type)) if (k !== 'durationMs' && values[k] !== undefined) t[k] = values[k];
  if (t.easing === 'linear') delete t.easing;
  return t;
}
/** The body of POST /ui/api/project/transition for an item (the route the Transitions panel uses). */
export function editBodyOf(item, values, canvas) {
  if (item.group === 'stinger') return { canvas, type: 'stinger', preset: item.stinger };
  if (item.group === 'imported') return { canvas, type: 'stinger', element: item.element, pointMs: values.pointMs, ...(values.audio === false ? { audio: false } : {}) };
  return { canvas, ...transitionOf(item, values, canvas) }; // a type has no file or pointMs
}

/** Which item a project transition is, with its values: { id, values } or null (a video from the stream assets folder). */
export function itemOfTransition(t, items) {
  if (!isPlain(t)) return { id: 'cut', values: {} };
  if (t.type === 'stinger') {
    const rel = String(t.file?.rel ?? '');
    const m = /^transitions\/stingers\/([a-z0-9-]+)-[hv]\.webm$/.exec(rel);
    if (t.file?.base === 'data' && m) { const it = items.find((x) => x.group === 'stinger' && x.stinger === m[1]); return it ? { id: it.id, values: {} } : null; }
    if (t.file?.base === 'userluts') {
      const it = items.find((x) => x.group === 'imported' && `elements/${x.file}` === rel);
      return it ? { id: it.id, values: { pointMs: t.pointMs, audio: t.audio !== false } } : null;
    }
    return null;
  }
  const id = idOfType(t.type);
  if (!id) return null;
  const values = { ...(t.type === 'cut' ? {} : { durationMs: t.durationMs }) };
  for (const k of fieldsOf(t.type)) if (k !== 'durationMs') values[k] = t[k];
  if (fieldsOf(t.type).includes('easing') && values.easing === undefined) values.easing = 'linear';
  for (const k of Object.keys(values)) if (values[k] === undefined) delete values[k];
  return { id, values };
}

/** The canvas's choice: { mode: 'fixed' | 'random', ticked: [ids] } (fixed when none is stored). */
export function choiceOf(looks, canvas) {
  const c = cleanLooks(looks)[CATEGORY]?.[choiceKey(canvas)];
  return c ? { mode: c.mode, ticked: c.ticked } : { mode: 'fixed', ticked: [] };
}
/** Problems with a random mix: [] when fine. items: the page's items. */
export function tickedProblems(ticked, items) {
  if (!Array.isArray(ticked) || ticked.length > 200) return ['ticked must be a list'];
  const out = [];
  for (const t of ticked) {
    const it = items.find((x) => x.id === t);
    if (!it) out.push(`unknown item ${String(t).slice(0, 80)}`);
    else if (!it.randomOk) out.push(`${it.name} is never in the random mix`);
  }
  return out;
}

/** Picks the next transition of a random canvas: a seeded pick from the ticked items that are available and allowed in
 *  a pool (never move), no repeat of the last one. -> { id, transition } or null (nothing to pick). */
export function pickRandom({ looks, canvas, items, env = {}, seed = Date.now(), history = [] }) {
  const ch = choiceOf(looks, canvas);
  if (ch.mode !== 'random') return null;
  const ok = ch.ticked.map((id) => items.find((x) => x.id === id)).filter((it) => it && it.available && it.randomOk);
  const safe = poolSafeTransitions(ok.map((it) => ({ type: it.type, id: it.id }))).map((x) => x.id); // D511: never move
  if (!safe.length) return null;
  const pool = createPool({ items: safe.map((id) => ({ id, weight: 1 })), noRepeatLast: Math.min(1, safe.length - 1), rng: mulberry32(seed), history });
  const id = pool.pick();
  const it = items.find((x) => x.id === id);
  return { id, transition: transitionOf(it, resolveItem(it, looks, env).values, canvas) };
}
