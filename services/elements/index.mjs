// SPDX-License-Identifier: GPL-3.0-or-later
// Element library (D463, design docs/plan/2026-11-29-element-library.md). Node stdlib only.
//
//   const cat = loadCatalogue();                         // element-* functions + presets from registry/
//   const store = createInstanceStore({ dataDir });      // <data>/elements/instances.json
//   elementsDoc({ catalogue, instances, canvas: 'H', profile, counters, on })  // what /_ujwalam/elements.json?canvas=H sends
//
// Instances never edit presets: params = function defaults <- preset params <- instance overrides, then checked
// against the function's params schema and clamped to its safeRanges. Handles come from the local profile at render
// time (handles.<platform>, else links.<platform>) and are never stored. A missing count is { value: null } and the page
// shows the note or hides the item (param `missing`), never an error.

import { cleanName } from './events.mjs';
import { APPROX_SIZE, approxRect } from './scheduler.mjs';
import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REGISTRY_DIR = path.join(REPO, 'registry');
export const PROFILE_FILE = path.join(REPO, 'data', 'profile.local.json');
export const INSTANCES_FILE = path.join('elements', 'instances.json');
export const NOW_PLAYING_FILE = path.join('elements', 'now-playing.json');
export const ELEMENTS_FLAG = 'elements';
/** Rotation group name (E3): instances with the same group take turns, one at a time. */
export const GROUP = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const ELEMENTS_OVERLAY = 'ujwalam-elements/index.html';
/** Functions the shared page can draw now (E1). The other element-* functions are planned. */
export const RENDERABLE = Object.freeze({ 'element-counter-row': 'counter-row', 'element-social-bar': 'social-bar', 'element-text-label': 'text-label',
  'element-cta-pill': 'cta-pill', 'element-sticker': 'sticker', 'element-image-badge': 'image-badge',
  // E5
  'element-goal-bar': 'goal-bar', 'element-timer': 'timer', 'element-ticker': 'ticker', 'element-now-playing': 'now-playing',
  'element-lower-third': 'lower-third', 'element-event-list': 'event-list', 'element-webcam-frame': 'webcam-frame' });
export const IMAGES_DIR = path.join('elements', 'images');
export const IMAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/;
export const IMAGES_URL = '/_ujwalam/element-images/';
export const PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'discord', 'instagram', 'tiktok', 'x', 'facebook']);
const ANCHORS = ['tl', 'tc', 'tr', 'cl', 'c', 'cr', 'bl', 'bc', 'br'];
const ANCHOR_ALIAS = Object.freeze({ ml: 'cl', mc: 'c', mr: 'cr' });
const MAX_INSTANCES = 64;
const HANDLE_MAX = 60;

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round4 = (n) => Math.round(n * 1e4) / 1e4;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const DEFAULT_CANVAS_SIZE = Object.freeze({ H: { width: 1920, height: 1080 }, V: { width: 1080, height: 1920 } });
const ANCHOR_POS = Object.freeze({ tl: [0, 0], tc: [0.5, 0], tr: [1, 0], cl: [0, 0.5], c: [0.5, 0.5], cr: [1, 0.5], bl: [0, 1], bc: [0.5, 1], br: [1, 1] });

function canvasDims(canvas, canvasSizes = DEFAULT_CANVAS_SIZE) {
  const cv = String(canvas ?? '').toUpperCase();
  const s = canvasSizes?.[cv] ?? DEFAULT_CANVAS_SIZE[cv];
  const width = Number.isFinite(s?.width) && s.width > 0 ? s.width : (cv === 'V' ? 1080 : 1920);
  const height = Number.isFinite(s?.height) && s.height > 0 ? s.height : (cv === 'V' ? 1920 : 1080);
  return { cv, width, height };
}

/** Tight, item-aware approximate [wFrac, hFrac] for preview Element Edit Mode boxes. */
function elementApproxSize(inst, cv, catalogue = null) {
  const kind = RENDERABLE[inst?.function];
  const base = APPROX_SIZE[cv]?.[kind] ?? [0.2, 0.06];
  if (kind === 'counter-row') {
    let n = 0;
    if (Array.isArray(inst?.overrides?.items) && inst.overrides.items.length) n = inst.overrides.items.length;
    else if (catalogue) {
      const r = resolveParams(catalogue, inst);
      if (!r.error && Array.isArray(r.params?.items)) n = r.params.items.length;
    }
    if (!n && typeof inst?.preset === 'string') {
      if (inst.preset.includes('single')) n = 1;
      else n = 3;
    }
    if (n <= 1) return cv === 'V' ? [0.34, 0.032] : [0.15, 0.055];
    if (n === 2) return cv === 'V' ? [0.58, 0.032] : [0.27, 0.055];
    return cv === 'V' ? [0.86, 0.032] : [Math.min(0.55, round4(0.14 * n)), 0.055];
  }
  return base;
}

/** Canvas-pixel { id, x, y, width, height } box for one enabled renderable element on `canvas`. */
export function elementPixelBox(inst, canvas, canvasSizes = DEFAULT_CANVAS_SIZE, catalogue = null) {
  const { cv, width: cw, height: ch } = canvasDims(canvas, canvasSizes);
  if (!inst || inst.enabled === false || !inst.canvases?.includes(cv)) return null;
  const pl = inst.placements?.[cv];
  const kind = RENDERABLE[inst.function];
  if (!pl || !kind) return null;
  const [w0, h0] = elementApproxSize(inst, cv, catalogue);
  const scale = Number.isFinite(pl.scale) ? pl.scale : 1;
  const width = Math.max(1, Math.round(w0 * cw * scale));
  const height = Math.max(1, Math.round(h0 * ch * scale));
  const [ax, ay] = ANCHOR_POS[pl.anchor ?? 'tl'] ?? [0, 0];
  const x = Math.round((pl.x ?? 0) * cw - ax * width);
  const y = Math.round((pl.y ?? 0) * ch - ay * height);
  return { id: inst.id, x, y, width, height };
}

/** Canvas-pixel { id, x, y, width, height } boxes for all enabled renderable elements on `canvas`. */
export function elementPixelBoxes(instances, canvas, canvasSizes = DEFAULT_CANVAS_SIZE, catalogue = null) {
  const out = [];
  for (const inst of instances?.elements ?? []) {
    const b = elementPixelBox(inst, canvas, canvasSizes, catalogue);
    if (b) out.push(b);
  }
  return out;
}

/** Convert a committed canvas-pixel { x, y, width, height } box back into normalized { x, y, anchor, scale }. */
export function placementFromPixelBox(inst, canvas, box, canvasSizes = DEFAULT_CANVAS_SIZE, catalogue = null) {
  const { cv, width: cw, height: ch } = canvasDims(canvas, canvasSizes);
  const kind = RENDERABLE[inst?.function];
  if (!inst || !kind || !isPlain(box)) return null;
  const prev = inst.placements?.[cv] ?? DEFAULT_PLACEMENT[inst.function]?.[cv] ?? { x: 0.5, y: 0.5, anchor: 'c', scale: 1 };
  const anchor = Object.hasOwn(ANCHOR_POS, prev.anchor) ? prev.anchor : 'tl';
  const [ax, ay] = ANCHOR_POS[anchor];
  const [w0, h0] = elementApproxSize(inst, cv, catalogue);
  const baseW = w0 * cw;
  const baseH = h0 * ch;
  const prevScale = Number.isFinite(prev.scale) ? prev.scale : 1;
  const prevBw = Math.max(1, Math.round(baseW * prevScale));
  const prevBh = Math.max(1, Math.round(baseH * prevScale));
  const w = Number.isFinite(box.width) ? Math.max(1, Math.round(box.width)) : prevBw;
  const h = Number.isFinite(box.height) ? Math.max(1, Math.round(box.height)) : prevBh;
  let scale = prevScale;
  if (w !== prevBw || h !== prevBh) {
    const ratio = baseW >= baseH ? (w / baseW) : (h / baseH);
    scale = clamp(round4(ratio), 0.25, 3.0);
  }
  const bx = Number.isFinite(box.x) ? box.x : 0;
  const by = Number.isFinite(box.y) ? box.y : 0;
  const x = clamp(round4((bx + ax * w) / cw), 0, 1);
  const y = clamp(round4((by + ay * h) / ch), 0, 1);
  return { x, y, anchor, scale };
}

/** Normalize and validate one placement update ({ x?, y?, anchor?, scale? }) against a base placement.
 *  x, y in [0, 1]; scale in [0.25, 3.0]; anchor in tl..br (ml/mc/mr accepted as aliases for cl/c/cr). */
function normalizePlacement(pl, base) {
  if (!isPlain(pl)) return null;
  for (const k of Object.keys(pl)) if (!['x', 'y', 'anchor', 'scale'].includes(k)) return null;
  const out = { x: base.x, y: base.y, anchor: base.anchor ?? 'tl', scale: base.scale ?? 1 };
  if ('x' in pl) {
    if (typeof pl.x !== 'number' || !Number.isFinite(pl.x) || pl.x < 0 || pl.x > 1) return null;
    out.x = round4(pl.x);
  }
  if ('y' in pl) {
    if (typeof pl.y !== 'number' || !Number.isFinite(pl.y) || pl.y < 0 || pl.y > 1) return null;
    out.y = round4(pl.y);
  }
  if ('anchor' in pl) {
    if (typeof pl.anchor !== 'string') return null;
    const a = ANCHOR_ALIAS[pl.anchor] ?? pl.anchor;
    if (!ANCHORS.includes(a)) return null;
    out.anchor = a;
  }
  if ('scale' in pl) {
    if (typeof pl.scale !== 'number' || !Number.isFinite(pl.scale) || pl.scale < 0.25 || pl.scale > 3.0) return null;
    out.scale = round4(pl.scale);
  }
  return out;
}

/** Cache a file read by stat mtimeMs + size: returns the cached value while unchanged, re-reads immediately on write. */
export function createMtimeCache(filePath, read) {
  let sig = null;
  let has = false;
  let value;
  return () => {
    let nextSig = 'missing';
    if (filePath) {
      try { const st = statSync(filePath); nextSig = `${st.mtimeMs}:${st.size}`; } catch { nextSig = 'missing'; }
    }
    if (!has || nextSig !== sig) {
      sig = nextSig;
      has = true;
      try { value = read(); } catch { value = undefined; }
    }
    return value;
  };
}

/** { functions: Map<id, fn>, presets: Map<id, preset>, style: schema } from registry/ (element-* only). */
export function loadCatalogue(registryDir = REGISTRY_DIR) {
  const functions = new Map();
  const presets = new Map();
  for (const f of readdirSync(path.join(registryDir, 'functions')).filter((x) => /^element-[a-z0-9-]+\.json$/.test(x))) {
    const fn = readJson(path.join(registryDir, 'functions', f));
    functions.set(fn.id, fn);
  }
  for (const f of readdirSync(path.join(registryDir, 'presets')).filter((x) => /^element-[a-z0-9-]+\.json$/.test(x))) {
    const p = readJson(path.join(registryDir, 'presets', f));
    if (functions.has(p.function)) presets.set(p.id, p);
  }
  const style = readJson(path.join(registryDir, 'schema', 'element-style.schema.json'));
  return { functions, presets, style };
}

/** What the studio panel may edit per function (E4): the top-level params its schema has, of these. */
export const EDITABLE = Object.freeze(['text', 'subtext', 'bellText', 'command', 'prefix', 'platforms', 'showEverySec', 'showForSec', 'image', 'heightPx', 'missing',
  'title', 'subtitle', 'label', 'goal', 'target', 'platform', 'counter', 'items']);

/** The catalogue as the studio lists it: renderable functions with their presets. Each preset carries its resolved
 *  params (function defaults <- preset), so the panel can draw a style preview without the renderer page. */
export function catalogueView(cat) {
  return [...cat.functions.values()].map((fn) => ({
    id: fn.id, name: fn.name, status: fn.status, ready: Object.hasOwn(RENDERABLE, fn.id),
    kind: RENDERABLE[fn.id] ?? null,
    editable: EDITABLE.filter((k) => Object.hasOwn(fn.params?.schema?.properties ?? {}, k)),
    presets: [...cat.presets.values()].filter((p) => p.function === fn.id).map((p) => ({ id: p.id, name: p.name, params: merge(fn.params.defaults, p.params) })),
  }));
}

// ---- params: merge, check, clamp ----------------------------------------------------------------------------------

function merge(base, over) {
  if (!isPlain(over)) return structuredClone(base);
  const out = structuredClone(base ?? {});
  for (const [k, v] of Object.entries(over)) out[k] = isPlain(v) && isPlain(out[k]) ? merge(out[k], v) : structuredClone(v);
  return out;
}

/** A small checker for the schema subset the element manifests use (type, enum, const, min/max, length, items,
 *  properties, required, additionalProperties false, $ref to the style schema). Returns a list of problems. */
export function checkValue(schema, v, cat, p = '') {
  const out = [];
  if (!schema || typeof schema !== 'object') return out;
  if (schema.$ref) return schema.$ref === 'element-style.schema.json' ? checkValue(cat.style, v, cat, p) : [`${p || '/'} unknown schema reference ${String(schema.$ref).slice(0, 80)}`];
  if (schema.enum && !schema.enum.includes(v)) { out.push(`${p || '/'} not one of ${schema.enum.join('|')}`); return out; }
  const t = schema.type;
  if (t === 'object' || schema.properties) {
    if (!isPlain(v)) return [`${p || '/'} must be an object`];
    for (const r of schema.required ?? []) if (!(r in v)) out.push(`${p}/${r} is required`);
    for (const [k, x] of Object.entries(v)) {
      const s = schema.properties?.[k];
      if (!s) { if (schema.additionalProperties === false) out.push(`${p}/${k} is not allowed`); continue; }
      out.push(...checkValue(s, x, cat, `${p}/${k}`));
    }
  } else if (t === 'array') {
    if (!Array.isArray(v)) return [`${p} must be a list`];
    if (schema.minItems !== undefined && v.length < schema.minItems) out.push(`${p} needs at least ${schema.minItems}`);
    if (schema.maxItems !== undefined && v.length > schema.maxItems) out.push(`${p} has more than ${schema.maxItems}`);
    if (schema.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) out.push(`${p} has repeats`);
    v.forEach((x, i) => out.push(...checkValue(schema.items, x, cat, `${p}/${i}`)));
  } else if (t === 'string') {
    if (typeof v !== 'string') return [`${p} must be text`];
    if (schema.minLength !== undefined && v.length < schema.minLength) out.push(`${p} is too short`);
    if (schema.maxLength !== undefined && v.length > schema.maxLength) out.push(`${p} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) out.push(`${p} has the wrong form`);
  } else if (t === 'integer' || t === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v) || (t === 'integer' && !Number.isInteger(v))) return [`${p} must be a number`];
    if (schema.minimum !== undefined && v < schema.minimum) out.push(`${p} below ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) out.push(`${p} above ${schema.maximum}`);
    if (schema.multipleOf && v % schema.multipleOf !== 0) out.push(`${p} not a multiple of ${schema.multipleOf}`);
  } else if (t === 'boolean') {
    if (typeof v !== 'boolean') return [`${p} must be true or false`];
  }
  return out;
}

/** Clamps every safeRanges key ("style.enterMs": [100, 550]) in place; a non-number takes the default. */
function clampSafe(params, fn) {
  for (const [key, [lo, hi]] of Object.entries(fn.params.safeRanges ?? {})) {
    const parts = key.split('.');
    let o = params;
    let d = fn.params.defaults;
    for (const k of parts.slice(0, -1)) { o = isPlain(o?.[k]) ? o[k] : null; d = d?.[k]; }
    const last = parts.at(-1);
    if (!o || !(last in o)) continue;
    const v = o[last];
    o[last] = typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : (d?.[last] ?? lo);
  }
  return params;
}

/** resolveParams(cat, instance) -> { params } | { error, problems? }. Merge, clamp, then check. */
export function resolveParams(cat, inst) {
  const fn = cat.functions.get(inst?.function);
  if (!fn) return { error: 'unknown-function' };
  if (!Object.hasOwn(RENDERABLE, fn.id)) return { error: 'not-ready' };
  const preset = cat.presets.get(inst.preset);
  if (!preset || preset.function !== fn.id) return { error: 'unknown-preset' };
  const params = clampSafe(merge(merge(fn.params.defaults, preset.params), inst.overrides), fn);
  const problems = checkValue(fn.params.schema, params, cat);
  return problems.length ? { error: 'bad-params', problems: problems.slice(0, 8) } : { params };
}

// ---- instances ----------------------------------------------------------------------------------------------------

/** Problems with an instances document (shape only; params are checked per element by resolveParams). */
export function instancesProblems(doc) {
  const out = [];
  if (!isPlain(doc) || doc.version !== 1 || !Array.isArray(doc.elements)) return ['not an element instances document'];
  if (doc.elements.length > MAX_INSTANCES) out.push(`more than ${MAX_INSTANCES} elements`);
  const ids = new Set();
  doc.elements.forEach((e, i) => {
    const p = `elements[${i}]`;
    if (!isPlain(e)) { out.push(`${p} must be an object`); return; }
    for (const k of Object.keys(e)) if (!['id', 'function', 'preset', 'name', 'enabled', 'group', 'canvases', 'placements', 'overrides'].includes(k)) out.push(`${p}.${k} is not allowed`);
    if (typeof e.id !== 'string' || !/^el-[a-z0-9]{4,16}$/.test(e.id)) out.push(`${p}.id`);
    else if (ids.has(e.id)) out.push(`${p}.id repeats`); else ids.add(e.id);
    if (typeof e.function !== 'string' || !/^element-[a-z0-9-]+$/.test(e.function)) out.push(`${p}.function`);
    if (typeof e.preset !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(e.preset)) out.push(`${p}.preset`);
    if ('name' in e && (typeof e.name !== 'string' || e.name.length < 1 || e.name.length > 80)) out.push(`${p}.name`);
    if ('enabled' in e && typeof e.enabled !== 'boolean') out.push(`${p}.enabled`);
    if ('group' in e && (typeof e.group !== 'string' || !GROUP.test(e.group))) out.push(`${p}.group`);
    if (!Array.isArray(e.canvases) || e.canvases.length < 1 || e.canvases.some((c) => c !== 'H' && c !== 'V') || new Set(e.canvases).size !== e.canvases.length) out.push(`${p}.canvases`);
    if (!isPlain(e.placements) || Object.keys(e.placements).length < 1) out.push(`${p}.placements`);
    else for (const [c, pl] of Object.entries(e.placements)) {
      if (c !== 'H' && c !== 'V') { out.push(`${p}.placements.${c}`); continue; }
      if (!isPlain(pl)) { out.push(`${p}.placements.${c}`); continue; }
      for (const k of Object.keys(pl)) if (!['x', 'y', 'anchor', 'scale'].includes(k)) out.push(`${p}.placements.${c}.${k} is not allowed`);
      for (const k of ['x', 'y']) if (typeof pl[k] !== 'number' || !(pl[k] >= 0 && pl[k] <= 1)) out.push(`${p}.placements.${c}.${k}`);
      if ('anchor' in pl && !ANCHORS.includes(pl.anchor)) out.push(`${p}.placements.${c}.anchor`);
      if ('scale' in pl && (typeof pl.scale !== 'number' || !(pl.scale >= 0.25 && pl.scale <= 4))) out.push(`${p}.placements.${c}.scale`);
    }
    if ('overrides' in e && !isPlain(e.overrides)) out.push(`${p}.overrides`);
  });
  return out;
}

export const emptyInstances = () => ({ version: 1, elements: [] });

/** Default spot per function and canvas (fractions of the canvas, anchor). Proposed, UNVERIFIED on a real layout. */
export const DEFAULT_PLACEMENT = Object.freeze({
  'element-counter-row': { H: { x: 0.5, y: 0.01, anchor: 'tc', scale: 1 }, V: { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 } },
  'element-social-bar': { H: { x: 0.5, y: 0.99, anchor: 'bc', scale: 1 }, V: { x: 0.5, y: 0.78, anchor: 'bc', scale: 1 } },
  'element-text-label': { H: { x: 0.98, y: 0.12, anchor: 'tr', scale: 1 }, V: { x: 0.5, y: 0.14, anchor: 'tc', scale: 1 } },
  'element-cta-pill': { H: { x: 0.6, y: 0.1, anchor: 'tc', scale: 1 }, V: { x: 0.5, y: 0.16, anchor: 'tc', scale: 1 } },
  'element-sticker': { H: { x: 0.98, y: 0.3, anchor: 'tr', scale: 1 }, V: { x: 0.5, y: 0.7, anchor: 'bc', scale: 1 } },
  'element-image-badge': { H: { x: 0.98, y: 0.98, anchor: 'br', scale: 1 }, V: { x: 0.95, y: 0.75, anchor: 'br', scale: 1 } },
  'element-goal-bar': { H: { x: 0.02, y: 0.12, anchor: 'tl', scale: 1 }, V: { x: 0.5, y: 0.2, anchor: 'tc', scale: 1 } },
  'element-timer': { H: { x: 0.02, y: 0.02, anchor: 'tl', scale: 1 }, V: { x: 0.04, y: 0.05, anchor: 'tl', scale: 1 } },
  'element-ticker': { H: { x: 0, y: 1, anchor: 'bl', scale: 1 }, V: { x: 0, y: 0.84, anchor: 'bl', scale: 1 } },
  'element-now-playing': { H: { x: 0.02, y: 0.9, anchor: 'bl', scale: 1 }, V: { x: 0.5, y: 0.8, anchor: 'bc', scale: 1 } },
  'element-lower-third': { H: { x: 0.04, y: 0.86, anchor: 'bl', scale: 1 }, V: { x: 0.5, y: 0.66, anchor: 'bc', scale: 1 } },
  'element-event-list': { H: { x: 0.98, y: 0.5, anchor: 'cr', scale: 1 }, V: { x: 0.96, y: 0.45, anchor: 'cr', scale: 1 } },
  'element-webcam-frame': { H: { x: 0.98, y: 0.98, anchor: 'br', scale: 1 }, V: { x: 0.5, y: 0.02, anchor: 'tc', scale: 1 } },
});

/** Instances file in the data dir: read (a broken or missing file reads as empty), add, remove, set enabled. */
export function createInstanceStore({ dataDir, catalogue } = {}) {
  const file = dataDir ? path.join(dataDir, INSTANCES_FILE) : null;
  const cat = () => catalogue ?? (catalogue = loadCatalogue());
  function read() {
    if (!file || !existsSync(file)) return emptyInstances();
    try { const d = readJson(file); return instancesProblems(d).length ? emptyInstances() : d; } catch { return emptyInstances(); }
  }
  function write(doc) {
    if (!file) throw new Error('no data dir');
    const bad = instancesProblems(doc);
    if (bad.length) throw new Error(`elements: ${bad[0]}`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(doc, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    return doc;
  }
  /** add({ function, preset, canvases, name?, overrides? }) -> { element } | { error, problems? } */
  function add(p = {}) {
    const canvases = Array.isArray(p.canvases) ? [...new Set(p.canvases)].filter((c) => c === 'H' || c === 'V') : [];
    if (!canvases.length) return { error: 'bad-canvases' };
    const doc = read();
    if (doc.elements.length >= MAX_INSTANCES) return { error: 'too-many-elements' };
    const base = DEFAULT_PLACEMENT[p.function] ?? { H: { x: 0.5, y: 0.5, anchor: 'c', scale: 1 }, V: { x: 0.5, y: 0.5, anchor: 'c', scale: 1 } };
    const stagger = (cv, def) => {
      const existing = doc.elements.filter((x) => x.enabled !== false && x.canvases?.includes(cv) && x.placements?.[cv]);
      const dir = (def.y ?? 0) > 0.75 ? -0.07 : 0.07;
      let y = def.y ?? 0.5;
      for (let step = 0; step < 10; step++) {
        const hit = existing.some((x) => Math.abs((x.placements[cv].x ?? 0) - (def.x ?? 0)) < 0.04 && Math.abs((x.placements[cv].y ?? 0) - y) < 0.04);
        if (!hit) break;
        y = clamp(round4(y + dir), 0.04, 0.92);
      }
      return { ...def, y };
    };
    const el = { id: `el-${randomBytes(4).toString('hex')}`, function: p.function, preset: p.preset, enabled: true, canvases,
      placements: Object.fromEntries(canvases.map((c) => [c, stagger(c, base[c])])), ...(isPlain(p.overrides) ? { overrides: p.overrides } : {}) };
    if (typeof p.name === 'string' && p.name.trim()) el.name = p.name.trim().slice(0, 80);
    if (p.group !== undefined && p.group !== '') { if (typeof p.group !== 'string' || !GROUP.test(p.group)) return { error: 'bad-group' }; el.group = p.group; }
    const r = resolveParams(cat(), el);
    if (r.error) return r;
    doc.elements.push(el);
    write(doc);
    return { element: el };
  }
  function remove(id) {
    const doc = read();
    const n = doc.elements.length;
    doc.elements = doc.elements.filter((e) => e.id !== id);
    if (doc.elements.length === n) return { error: 'unknown-element' };
    write(doc);
    return { ok: true };
  }
  /** update(id, { preset?, overrides?, group? ('' clears), canvases?, name?, placements? }) -> { element } | { error, problems? }.
   *  The result must still resolve (unknown preset or bad params: nothing is written). New canvases get the default spot. */
  function update(id, p = {}) {
    const doc = read();
    const e = doc.elements.find((x) => x.id === id);
    if (!e) return { error: 'unknown-element' };
    const next = structuredClone(e);
    const base = DEFAULT_PLACEMENT[next.function] ?? { H: { x: 0.5, y: 0.5, anchor: 'c', scale: 1 }, V: { x: 0.5, y: 0.5, anchor: 'c', scale: 1 } };
    if (typeof p.preset === 'string') next.preset = p.preset;
    if (isPlain(p.overrides)) { if (Object.keys(p.overrides).length) next.overrides = p.overrides; else delete next.overrides; }
    if (p.group !== undefined) {
      if (p.group === '') delete next.group;
      else if (typeof p.group === 'string' && GROUP.test(p.group)) next.group = p.group;
      else return { error: 'bad-group' };
    }
    if (typeof p.name === 'string') { if (p.name.trim()) next.name = p.name.trim().slice(0, 80); else delete next.name; }
    if (p.canvases !== undefined) {
      const cv = Array.isArray(p.canvases) ? [...new Set(p.canvases)].filter((c) => c === 'H' || c === 'V') : [];
      if (!cv.length) return { error: 'bad-canvases' };
      next.canvases = cv;
      next.placements = Object.fromEntries(cv.map((c) => [c, next.placements?.[c] ?? { ...base[c] }]));
    }
    if (p.placements !== undefined) {
      if (!isPlain(p.placements) || !Object.keys(p.placements).length) return { error: 'bad-placements' };
      for (const [rawCv, rawPl] of Object.entries(p.placements)) {
        const cv = rawCv === 'h' || rawCv === 'H' ? 'H' : rawCv === 'v' || rawCv === 'V' ? 'V' : null;
        if (!cv) return { error: 'bad-placements' };
        const norm = normalizePlacement(rawPl, next.placements?.[cv] ?? base[cv]);
        if (!norm) return { error: 'bad-placements' };
        if (next.canvases.includes(cv)) next.placements[cv] = norm;
      }
    }
    const r = resolveParams(cat(), next);
    if (r.error) return r;
    doc.elements[doc.elements.indexOf(e)] = next;
    write(doc);
    return { element: next };
  }
  function setEnabled(id, on) {
    const doc = read();
    const e = doc.elements.find((x) => x.id === id);
    if (!e) return { error: 'unknown-element' };
    e.enabled = on === true;
    write(doc);
    return { element: e };
  }
  /** addPlaced([{ function, preset, canvases, name?, enabled?, placements, overrides? }]) -> { elements } | { error }:
   *  E6 move of legacy layers. All or nothing: every draft must resolve and check, else nothing is written. */
  function addPlaced(list) {
    if (!Array.isArray(list) || !list.length) return { error: 'nothing-to-add' };
    const doc = read();
    if (doc.elements.length + list.length > MAX_INSTANCES) return { error: 'too-many-elements' };
    const made = [];
    for (const p of list) {
      const el = { id: `el-${randomBytes(4).toString('hex')}`, function: p.function, preset: p.preset, enabled: p.enabled !== false,
        canvases: [...p.canvases], placements: structuredClone(p.placements), ...(isPlain(p.overrides) ? { overrides: structuredClone(p.overrides) } : {}) };
      if (typeof p.name === 'string' && p.name.trim()) el.name = p.name.trim().slice(0, 80);
      const r = resolveParams(cat(), el);
      if (r.error) return r;
      made.push(el);
    }
    doc.elements.push(...made);
    write(doc);
    return { elements: made };
  }
  /** removeMany(ids): undo of addPlaced when the project step fails. */
  function removeMany(ids) {
    const doc = read();
    const s = new Set(ids);
    doc.elements = doc.elements.filter((e) => !s.has(e.id));
    write(doc);
    return { ok: true };
  }
  /** restore([{ element, index }]) -> { ok, restored } | { error }: undo of Remove copies. Each element goes back whole
   *  (same id, params, placements) at its old place in the list; all or nothing (an id already there, a full list, or
   *  an element that no longer resolves: nothing is written). */
  function restore(list) {
    if (!Array.isArray(list) || !list.length || list.some((x) => !isPlain(x?.element) || !Number.isInteger(x.index) || x.index < 0)) return { error: 'bad-params' };
    const doc = read();
    if (doc.elements.length + list.length > MAX_INSTANCES) return { error: 'too-many-elements' };
    const ids = new Set(doc.elements.map((e) => e.id));
    for (const x of list) {
      if (ids.has(x.element.id)) return { error: 'element-exists' };
      ids.add(x.element.id);
      if (resolveParams(cat(), x.element).error) return { error: 'bad-params' };
    }
    const next = [...doc.elements];
    for (const x of [...list].sort((a, b) => a.index - b.index)) next.splice(Math.min(x.index, next.length), 0, structuredClone(x.element));
    write({ ...doc, elements: next });
    return { ok: true, restored: list.length };
  }
  function clear() {
    const doc = read();
    const removed = doc.elements.length;
    const touched = [...new Set(doc.elements.flatMap((e) => e.canvases ?? []))];
    doc.elements = [];
    write(doc);
    return { ok: true, removed, emptyCanvases: touched };
  }
  return { file, read, write, add, addPlaced, removeMany, restore, remove, clear, setEnabled, update };
}

// ---- profile handles ----------------------------------------------------------------------------------------------

/** { <platform>: handle } from the local profile: handles.<p> (plus links.discord fallback when handles.discord is
 *  not set; never a URL on air); placeholder, empty or URL-looking values are left out. */
export function profileHandles(profile) {
  const out = {};
  for (const pl of PLATFORMS) {
    const x = profile?.handles?.[pl] ?? (pl === 'discord' ? profile?.links?.discord : undefined);
    const v = typeof x === 'string' && x.trim() && !/^<.*>$/.test(x.trim()) && !/:\/\/|^www\./i.test(x.trim()) ? x : null;
    if (v) out[pl] = v.trim().slice(0, HANDLE_MAX);
  }
  return out;
}

/** Reads the local profile (handles only); a missing or broken file reads as {}. */
export function readProfileHandles(file = PROFILE_FILE) {
  try { return profileHandles(readJson(file)); } catch { return {}; }
}

// ---- the page document ----------------------------------------------------------------------------------------------

function countOf(counters, platform, counter) {
  if (!counters || counters.on !== true || !isPlain(counters.counters)) return null;
  const v = counters.counters[platform]?.[counter];
  return Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * elementsDoc({ catalogue, instances, canvas, handles, counters, on, images }) -> the JSON the element page draws.
 * images: Set of imported image file names (an image badge whose file is missing is left out).
 * canvas: 'H' | 'V' (case-insensitive). counters: the /_ujwalam/counters.json body. on: flag `elements`.
 * -> { on, canvas, elements: [{ id, kind, anchor, x, y, scale, style, items?, text?, missing?, noteText? }] }
 * An element whose params do not check is left out (and counted in `skipped`), never drawn half.
 */
export function elementsDoc({ catalogue, instances, canvas, handles = {}, counters = null, on = true, images = new Set(), schedule = null, events = null, nowPlaying = null, now = Date.now, live = undefined }) {
  const cv = String(canvas ?? '').toUpperCase();
  if (cv !== 'H' && cv !== 'V') return { on: false, canvas: null, elements: [] };
  if (!on) return { on: false, canvas: cv, elements: [] };
  const elements = [];
  let skipped = 0;
  for (const inst of instances?.elements ?? []) {
    if (inst.enabled === false || !inst.canvases?.includes(cv) || !inst.placements?.[cv]) continue;
    const r = resolveParams(catalogue, inst);
    if (r.error) { skipped += 1; continue; }
    const pl = inst.placements[cv];
    const kind = RENDERABLE[inst.function];
    const el = { id: inst.id, kind, anchor: pl.anchor ?? 'tl', x: pl.x, y: pl.y, scale: pl.scale ?? 1, style: r.params.style };
    if (kind === 'counter-row') {
      el.missing = r.params.missing ?? 'hide';
      el.noteText = r.params.noteText ?? 'count not available';
      el.items = r.params.items.map((it) => ({ platform: it.platform, label: it.label ?? '', noun: it.noun ?? '', value: countOf(counters, it.platform, it.counter) }));
    } else if (kind === 'social-bar') {
      el.items = r.params.platforms.filter((pl2) => handles[pl2]).map((pl2) => ({ platform: pl2, handle: `${r.params.prefix ?? ''}${handles[pl2]}` }));
      if (!el.items.length) { skipped += 1; continue; }
    } else if (kind === 'text-label') {
      const src = LABEL_SOURCES[r.params.source ?? 'text'];
      if (src) {
        // latest follower / supporter: the viewer name is untrusted text (cut and cleaned in events.mjs; drawn as text)
        const who = events?.latest(src);
        if (!who) { skipped += 1; continue; }
        el.text = r.params.text.includes('{user}') ? r.params.text.split('{user}').join(who.user) : `${r.params.text} ${who.user}`;
        if (who.platform) el.platform = who.platform;
      } else el.text = r.params.text;
    } else if (kind === 'cta-pill') {
      Object.assign(el, { text: r.params.text, subtext: r.params.subtext ?? '', icons: r.params.icons ?? [], bellText: r.params.bellText ?? '', platform: r.params.platform ?? 'youtube' });
    } else if (kind === 'sticker') {
      Object.assign(el, { text: r.params.text.split('{command}').join(r.params.command ?? '!confetti'), arrow: r.params.arrow ?? 'none', sparkles: r.params.sparkles === true });
    } else if (kind === 'goal-bar') {
      Object.assign(el, { platform: r.params.platform, label: r.params.label ?? '', goal: r.params.goal, bar: r.params.bar ?? 'thin', segments: r.params.segments ?? 10,
        value: countOf(counters, r.params.platform, r.params.counter) });
    } else if (kind === 'timer') {
      const time = timerText(r.params, events, now());
      if (time === null) { skipped += 1; continue; }
      Object.assign(el, { label: time.label, time: time.text });
    } else if (kind === 'ticker') {
      // E6: a ticker with platforms scrolls the profile handles (as the old social ticker did); if the preset itself
      // provides fallback messages and handles are empty, fall back cleanly instead of hiding.
      if (Array.isArray(r.params.platforms)) {
        el.items = r.params.platforms.filter((pl2) => handles[pl2]).map((pl2) => ({ text: handles[pl2], platform: pl2 }));
        if (!el.items.length) {
          const presetMsgs = catalogue.presets.get(inst.preset)?.params?.messages;
          if (!inst.overrides?.platforms && Array.isArray(presetMsgs) && presetMsgs.length) {
            el.items = presetMsgs.map((text) => ({ text }));
          } else { skipped += 1; continue; }
        }
      } else el.items = r.params.messages.map((text) => ({ text }));
      el.mode = r.params.mode ?? 'scroll';
      el.speed = r.params.speedPxPerSec ?? 90;
      if (el.mode === 'rotate') el.style = { ...el.style, layout: 'rotate' };
    } else if (kind === 'now-playing') {
      const np = nowPlayingOf(nowPlaying);
      if (!np) { skipped += 1; continue; }
      Object.assign(el, { label: r.params.label ?? '', title: np.title, ...(np.artist ? { artist: np.artist } : {}), disc: r.params.disc === true });
    } else if (kind === 'lower-third') {
      Object.assign(el, { title: r.params.title, subtitle: r.params.subtitle ?? '', mode: r.params.mode ?? 'strip' });
    } else if (kind === 'event-list') {
      const rows = events?.recent(r.params.count ?? 5) ?? [];
      if (!rows.length) { skipped += 1; continue; }
      // viewer names: cleaned and capped in events.mjs, drawn as text only
      el.items = rows.map((x) => ({ platform: r.params.showPlatform === false ? null : x.platform, user: x.user, verb: EVENT_VERB[x.kind] ?? '', detail: x.detail ?? '' }));
    } else if (kind === 'webcam-frame') {
      Object.assign(el, { frame: r.params.frame ?? 'brackets', widthPx: r.params.widthPx ?? 480, heightPx: r.params.heightPx ?? 270, thicknessPx: r.params.thicknessPx ?? 6 });
    } else {
      if (!r.params.image || !images.has(r.params.image)) { skipped += 1; continue; }
      Object.assign(el, { src: IMAGES_URL + r.params.image, heightPx: r.params.heightPx ?? 160 });
    }
    // E3: the overlay server's scheduler decides shows and item rotation, the same for H and V.
    if (r.params.showOn) el.visible = schedule?.visible(inst.id) ?? false;
    else if (inst.group || isTimed(r.params)) el.visible = schedule?.visible(inst.id) ?? true;
    if (el.style.layout === 'rotate' && el.items?.length) el.rotateIndex = schedule ? schedule.rotateIndex(inst.id, el.style.rotateSec ?? 6, el.items.length) : 0;
    elements.push(el);
  }
  return { on: true, canvas: cv, ...(typeof live === 'boolean' ? { live } : {}), elements, ...(skipped ? { skipped } : {}) };
}

/** Event list words, by event kind (events.mjs). */
const EVENT_VERB = Object.freeze({ follow: 'followed', sub: 'subscribed', gift: 'gifted subs', member: 'became a member', tip: 'sent a tip', bits: 'cheered', raid: 'raided', redeem: 'redeemed' });

/** Now playing { title, artist } from the music source (a function returning a string, { title, artist?, playing? }, or null); null when none. */
function nowPlayingOf(src) {
  let t = null;
  try { t = typeof src === 'function' ? src() : null; } catch { t = null; }
  if (typeof t === 'string') {
    const s = cleanName(t, 80);
    return s ? { title: s, artist: '' } : null;
  }
  if (isPlain(t)) {
    if (t.playing === false) return null;
    const title = typeof t.title === 'string' ? cleanName(t.title, 80) : '';
    if (!title) return null;
    const artist = typeof t.artist === 'string' ? cleanName(t.artist, 80) : '';
    return { title, artist };
  }
  return null;
}

/** Reads <dataDir>/elements/now-playing.json; returns { title, artist } or null when stopped/missing/broken. */
export function readNowPlaying(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, NOW_PLAYING_FILE);
  if (!existsSync(file)) return null;
  try {
    const d = readJson(file);
    return nowPlayingOf(() => d);
  } catch { return null; }
}

/** Writes <dataDir>/elements/now-playing.json atomically (tmp + rename). Pass null or { playing: false } to clear. */
export function writeNowPlaying(dataDir, info) {
  if (!dataDir) return false;
  const file = path.join(dataDir, NOW_PLAYING_FILE);
  const playing = Boolean(info && info.playing !== false && typeof info.title === 'string' && cleanName(info.title, 80));
  const doc = playing
    ? { version: 1, playing: true, title: cleanName(info.title, 80), artist: typeof info.artist === 'string' ? cleanName(info.artist, 80) : '' }
    : { version: 1, playing: false, title: '', artist: '' };
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  try {
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return true;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
    return true;
  } catch { return false; }
}

const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
/** Countdown: after the target time of day the end text shows for END_SHOW_MIN minutes, then it counts to the next day. */
export const END_SHOW_MIN = 10;

/** { label, text } for a timer now, or null when it shows nothing (uptime off air; countdown ended with no end text). */
export function timerText(params, events, t) {
  if (params.mode === 'uptime') {
    const since = events?.liveSince?.();
    return Number.isFinite(since) ? { label: params.label ?? '', text: clock((t - since) / 1000) } : null;
  }
  const [hh, mm] = String(params.target ?? '20:00').split(':').map(Number);
  const d = new Date(t);
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime();
  if (t >= target && t < target + END_SHOW_MIN * 60000) return params.endText ? { label: '', text: params.endText } : null;
  const next = t < target ? target : new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hh, mm, 0, 0).getTime();
  return { label: params.label ?? '', text: clock((next - t) / 1000) };
}

/** Text label sources other than its own text: the trigger whose latest viewer it shows. */
const LABEL_SOURCES = Object.freeze({ 'latest-follower': 'follow', 'latest-supporter': 'support' });

/** A timed element: shows for showForSec every showEverySec (0 = always on). */
const isTimed = (params) => Number.isFinite(params.showEverySec) && params.showEverySec > 0 && params.showEverySec > (params.showForSec ?? 8);

/** The scheduler's view of every enabled, drawable instance on both canvases (E3). */
export function scheduleEntries({ catalogue, instances, handles = {}, images = new Set(), events = null, nowPlaying = null, now = Date.now, counters = undefined }) {
  const out = [];
  for (const inst of instances?.elements ?? []) {
    if (inst.enabled === false) continue;
    const r = resolveParams(catalogue, inst);
    if (r.error) continue;
    const kind = RENDERABLE[inst.function];
    if (kind === 'social-bar' && !r.params.platforms.some((p) => handles[p])) continue;
    if (kind === 'image-badge' && !(r.params.image && images.has(r.params.image))) continue;
    // E5: nothing to show, nothing to schedule (no live clock, no music title, no events yet, no latest viewer)
    if (kind === 'timer' && timerText(r.params, events, now()) === null) continue;
    if (kind === 'now-playing' && !nowPlayingOf(nowPlaying)) continue;
    if (kind === 'event-list' && !(events?.recent(1).length)) continue;
    if (kind === 'text-label' && LABEL_SOURCES[r.params.source ?? 'text'] && !events?.latest(LABEL_SOURCES[r.params.source])) continue;
    const rects = (inst.canvases ?? []).filter((c) => inst.placements?.[c]).map((c) => ({ canvas: c, r: approxRect(kind, c, inst.placements[c]) }));
    if (!rects.length) continue;
    let hidden = false;
    if (counters !== undefined) {
      if (kind === 'counter-row' && (r.params.missing ?? 'hide') === 'hide' && r.params.items.every((it) => countOf(counters, it.platform, it.counter) === null)) hidden = true;
      if (kind === 'goal-bar' && countOf(counters, r.params.platform, r.params.counter) === null) hidden = true;
    }
    const timed = !r.params.showOn && isTimed(r.params);
    out.push({ id: inst.id, kind, ...(r.params.showOn ? { showOn: r.params.showOn } : inst.group ? { group: inst.group } : {}), timed, showEverySec: timed ? r.params.showEverySec : 0, showForSec: r.params.showForSec ?? 8, ...(hidden ? { hidden: true } : {}), rects });
  }
  return out;
}

// ---- the renderer layers in a project -------------------------------------------------------------------------------

/** The query each canvas's element layer carries. */
export const elementsQuery = (canvasId) => `canvas=${String(canvasId).toLowerCase()}`;

/**
 * ensurePageLayers(doc, sceneId, canvases, newId, page, at) -> { project, added: [layer] } with the project overlay entry
 * for one of our own full-canvas pages and one browser layer per asked canvas ("<layer> H", "<layer> V") on top of the
 * scene, each placed on its own canvas only at full size, its query canvas=h|v. The input is never changed; a layer
 * that is already there is not added again. page: { rel, overlay (overlay entry name), layer (layer name), kind (id
 * prefix), place? ({ h|v: { x, y, width, height } } canvas fractions: a box-sized page, D535) }. at (optional): layer
 * index to insert at instead of on top.
 */
export const ELEMENTS_PAGE = Object.freeze({ rel: ELEMENTS_OVERLAY, overlay: 'Elements', layer: 'Elements', kind: 'elements' });
/** The shared element page's layers ("Elements H", "Elements V"). */
export function ensureElementsLayers(doc, sceneId, canvases, newId, at = null) {
  return ensurePageLayers(doc, sceneId, canvases, newId, ELEMENTS_PAGE, at);
}
export function ensurePageLayers(doc, sceneId, canvases, newId, page, at = null) {
  const project = structuredClone(doc);
  const scene = project.scenes.find((s) => s.id === sceneId);
  if (!scene) return { error: 'unknown-scene' };
  project.overlays ??= [];
  let ov = project.overlays.find((o) => o.file?.base === 'overlays' && o.file?.rel === page.rel);
  if (!ov) { ov = { id: newId('overlay'), name: page.overlay, file: { base: 'overlays', rel: page.rel } }; project.overlays.push(ov); }
  const added = [];
  for (const c of canvases.map((x) => String(x).toLowerCase())) {
    const cdef = project.canvases.find((x) => x.id === c);
    if (!cdef) continue;
    const q = elementsQuery(c);
    if (scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === q)) continue;
    if (scene.layers.length >= 64) return { error: 'too-many-layers' };
    // page.place (optional, D535): a box-sized page starts at { x, y, width, height } fractions of the canvas
    const f = page.place?.[c];
    const box = f ? { x: Math.round(f.x * cdef.width), y: Math.round(f.y * cdef.height), width: Math.max(1, Math.round(f.width * cdef.width)), height: Math.max(1, Math.round(f.height * cdef.height)) }
      : { x: 0, y: 0, width: cdef.width, height: cdef.height };
    const layer = { id: newId(page.kind), type: 'browser', name: `${page.layer} ${c.toUpperCase()}`,
      source: { overlay: ov.id, query: q, width: box.width, height: box.height },
      placements: { [c]: { visible: true, ...box } } };
    // at: index to insert at (E6: where the old layers sat, so the z order stays); default on top
    if (Number.isInteger(at) && at >= 0 && at <= scene.layers.length) scene.layers.splice(at + added.length, 0, layer);
    else scene.layers.push(layer);
    added.push(layer);
  }
  return { project, added };
}

/** Canvases ('H'/'V') of `asked` that no enabled-or-disabled instance uses any more (their element layer is empty). */
export function emptyCanvases(instances, asked) {
  return asked.filter((c) => !(instances?.elements ?? []).some((e) => e.canvases?.includes(c)));
}

/**
 * removeElementsLayers(doc, sceneId, canvases) -> { project, removed: [layer] }: takes the shared element layer of each
 * asked canvas out of the scene (only on the user's click: the remove route's removeLayers option). Input unchanged.
 */
export function removeElementsLayers(doc, sceneId, canvases) {
  const project = structuredClone(doc);
  const scene = project.scenes.find((s) => s.id === sceneId);
  if (!scene) return { error: 'unknown-scene' };
  const ov = (project.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === ELEMENTS_OVERLAY);
  if (!ov) return { project, removed: [] };
  const qs = new Set(canvases.map(elementsQuery));
  const removed = scene.layers.filter((l) => l.type === 'browser' && l.source?.overlay === ov.id && qs.has(l.source?.query));
  scene.layers = scene.layers.filter((l) => !removed.includes(l));
  return { project, removed };
}
// ---- user images (E2) -------------------------------------------------------------------------------------------------

/** Imported image names in <data>/elements/images (only names IMAGE_NAME accepts). */
export function listImages(dataDir) {
  try { return new Set(readdirSync(path.join(dataDir, IMAGES_DIR)).filter((n) => IMAGE_NAME.test(n))); } catch { return new Set(); }
}

/** A safe file name for an imported image: lower case, [a-z0-9._-], keeps the extension. null for a non-image. */
export function imageName(srcName) {
  const ext = path.extname(String(srcName)).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) return null;
  const stem = path.basename(String(srcName), path.extname(String(srcName))).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 60) || 'image';
  return `${stem}${ext}`;
}

/** importImage({ dataDir, src }) -> { image } | { error }: COPIES src (an absolute file the caller has already checked is in
 *  the user's assets listing) into <data>/elements/images; the original is never moved or changed. At most 20 MB. */
export function importImage({ dataDir, src }) {
  const name = imageName(src);
  if (!name) return { error: 'not-an-image' };
  let st;
  try { st = statSync(src); } catch { return { error: 'unknown-asset' }; }
  if (!st.isFile() || st.size > 20 * 1024 * 1024) return { error: 'too-big' };
  const dir = path.join(dataDir, IMAGES_DIR);
  mkdirSync(dir, { recursive: true });
  // A short content hash in the name: the same picture reuses its file, a different one never overwrites it.
  const hash = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 8);
  const ext = path.extname(name);
  const out = `${name.slice(0, -ext.length)}-${hash}${ext}`;
  const dest = path.join(dir, out);
  if (existsSync(dest)) {
    const same = createHash('sha256').update(readFileSync(dest)).digest('hex').slice(0, 8) === hash;
    return same ? { image: out } : { error: 'name-taken' };
  }
  copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
  return { image: out };
}