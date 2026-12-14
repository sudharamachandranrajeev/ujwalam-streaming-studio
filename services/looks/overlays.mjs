// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L3 (D517): Settings > Overlay and alert looks. The model the routes and the runtimes share. The user's values live
// in the L0 store (settings.json "looks", category "overlays"); presets, element instances and data files are never
// changed.
//   Element types: one per element function (registry/functions/element-*.json: counts, call to action, start/BRB/end
//     cards and lower thirds, ticker, badges, camera frames ...). Each style (a registry preset) has controls from the
//     element style schema (data/look-settings/overlay-looks.json styleKeys) and from the function's own plain settings
//     (numbers with bounds, lists, on/off; the words and pictures each element shows stay in the Elements panel).
//     A choice per type: every element of that type uses the style marked "Always this one", or one of the ticked
//     styles ("Random from the ticked": each element gets one of them, spread by the element's id, kept while the ticked
//     set stays the same; elements stay on screen, so a style never changes under a viewer every few seconds).
//     A graphic per type (graphicKinds): an imported picture from the imported elements library (Overlay elements or
//     Alerts category). The element's live words (a viewer name too) are drawn under or beside it; text baked into the
//     picture stays. Picking one copies it into the element pictures folder (services/elements importImage), the page
//     only loads pictures from there.
//   Viewer alerts: the alert page (pages/ujwalam-alert-box, the L3b port of legacy/overlays/alert-box) reads its options
//     and its per-kind graphics from /_ujwalam/looks.json?page=alerts at most once per alert (pageLooks).
//   looks.overlays["<element preset id>"].params        { style_<key>: v, <plain param>: v }
//   looks.overlays["choice-<kind without dashes>"]       { mode, ticked: [element preset ids of that function] }
//   looks.overlays["graphic-<kind without dashes>"].params { item: imported id, image: picture file name, place: under|beside }
//   looks.overlays["alert-box"].params                  { hold, max, follow ... donation }
// The elements runtime (services/overlay-server/index.mjs elementsJsonFn) reads it on every page poll, so a click shows
// from the next poll, also on air (D332).
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { REPO, cleanLooks, loadGuards, loadRegistry, schemaControls } from './overrides.mjs';
import { createLooksReader } from './effects.mjs';
import { createChatLooks, dataControls, resolveWith } from './chat.mjs';
import { chatLayerOptions, loadChatLayer } from './chat-layer.mjs';

export const OVERLAY_CATEGORY = 'overlays';
export const OVERLAY_LOOKS_FILE = path.join(REPO, 'data', 'look-settings', 'overlay-looks.json');
export const STYLE_PREFIX = 'style_';
export const GRAPHIC_PLACES = Object.freeze(['under', 'beside']);
const KINDS = Object.freeze({ 'element-counter-row': 'counter-row', 'element-social-bar': 'social-bar', 'element-text-label': 'text-label',
  'element-cta-pill': 'cta-pill', 'element-sticker': 'sticker', 'element-image-badge': 'image-badge', 'element-goal-bar': 'goal-bar', 'element-timer': 'timer',
  'element-ticker': 'ticker', 'element-now-playing': 'now-playing', 'element-lower-third': 'lower-third', 'element-event-list': 'event-list', 'element-webcam-frame': 'webcam-frame' });
// a function's plain settings that are content, not look (they stay in the Elements panel, per element)
const CONTENT = new Set(['text', 'subtext', 'bellText', 'command', 'prefix', 'platforms', 'image', 'title', 'subtitle', 'label', 'goal', 'target', 'platform', 'counter',
  'items', 'messages', 'noteText', 'endText', 'showEverySec', 'showForSec', 'showOn', 'source', 'icons', 'mode']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const scope = (kind) => kind.replace(/-/g, '');
export const choiceKeyOf = (kind) => `choice-${scope(kind)}`;
export const graphicKeyOf = (kind) => `graphic-${scope(kind)}`;

/** The style schema as plain controls (weight as a list: the element checker wants whole hundreds). */
function styleControls(styleSchema, keys) {
  const props = {};
  for (const k of keys) {
    const s = styleSchema?.properties?.[k];
    if (!isPlain(s)) continue;
    props[`${STYLE_PREFIX}${k}`] = s.multipleOf ? { enum: Array.from({ length: Math.floor((s.maximum - s.minimum) / s.multipleOf) + 1 }, (_, i) => s.minimum + i * s.multipleOf), title: labelOfStyle(k) } : { ...s, title: labelOfStyle(k) };
  }
  return schemaControls({ params: { schema: { properties: props } } });
}
const STYLE_LABELS = Object.freeze({ colourMode: 'Colours', font: 'Font', weight: 'Boldness', italic: 'Italic', upper: 'Capital letters', sizePx: 'Text size',
  outlinePx: 'Outline', glowPx: 'Glow', shape: 'Shape', background: 'Background', radiusPx: 'Corner roundness', padX: 'Space left and right', padY: 'Space above and below',
  enter: 'How it comes in', enterMs: 'Coming in (ms)', exit: 'How it goes', exitMs: 'Going (ms)', loop: 'Slow movement', loopMs: 'Movement length (ms)' });
function labelOfStyle(k) { return STYLE_LABELS[k] ?? k; }

/** The overlays page: { types: [{ fn, kind, name, presets: [item], graphic: bool }], alerts: item|null, styleKeys }.
 *  item: { id (preset id), name, group: element|alerts, fn, kind, controls, base (flat: style_* and plain params) } */
export function loadOverlayLooks({ registry = null, file = OVERLAY_LOOKS_FILE, registryRoot = path.join(REPO, 'registry') } = {}) {
  const reg = registry ?? loadRegistry(registryRoot);
  const data = readJson(file);
  let styleSchema = {};
  try { styleSchema = readJson(path.join(registryRoot, 'schema', 'element-style.schema.json')); } catch { styleSchema = {}; }
  const sKeys = (data.styleKeys ?? []).filter((k) => typeof k === 'string');
  const sControls = styleControls(styleSchema, sKeys);
  const types = [];
  for (const [fnId, kind] of Object.entries(KINDS)) {
    const fn = reg.functions.get(fnId);
    if (!fn) continue;
    const own = schemaControls(fn).filter((c) => !CONTENT.has(c.key) && c.kind !== 'string');
    const defaults = fn.params?.defaults ?? {};
    const presets = [...reg.presets.values()].filter((p) => p.function === fnId).sort((a, b) => String(a.name).localeCompare(String(b.name))).map((p) => {
      const params = { ...structuredClone(defaults), ...structuredClone(p.params ?? {}) };
      const style = { ...(isPlain(defaults.style) ? defaults.style : {}), ...(isPlain(p.params?.style) ? p.params.style : {}) };
      const base = {};
      for (const c of own) if (params[c.key] !== undefined) base[c.key] = params[c.key];
      for (const k of sKeys) if (style[k] !== undefined) base[`${STYLE_PREFIX}${k}`] = style[k];
      return { id: p.id, name: String(p.name ?? p.id), group: 'element', fn: fnId, kind, controls: [...own.filter((c) => base[c.key] !== undefined), ...sControls], base };
    });
    if (presets.length) types.push({ fn: fnId, kind, name: String(data.typeNames?.[fnId] ?? fn.name ?? fnId), presets, graphic: (data.graphicKinds ?? []).includes(kind) });
  }
  const a = data.alerts;
  const alerts = a && reg.presets.has(a.preset) ? { id: a.preset, name: String(a.name), help: String(a.help ?? ''), group: 'alerts', controls: dataControls(a.schema), base: { ...(a.defaults ?? {}) }, schema: a.schema ?? {}, page: a.page } : null;
  return { types, alerts, graphicCategories: (data.graphicCategories ?? []).filter((c) => typeof c === 'string') };
}

export const overlayItems = (m) => [...m.types.flatMap((t) => t.presets), ...(m.alerts ? [m.alerts] : [])];
export const resolveOverlay = (item, looks, guards) => resolveWith(item, cleanLooks(looks)[OVERLAY_CATEGORY]?.[item.id]?.params, guards);

/** A stored style choice of a type: { mode, ticked } or null. */
export function typeChoice(looks, type) {
  const ch = cleanLooks(looks)[OVERLAY_CATEGORY]?.[choiceKeyOf(type.kind)];
  if (!ch) return null;
  const known = type.presets.map((p) => p.id);
  const ticked = ch.ticked.filter((t) => known.includes(t));
  if (!ticked.length) return null;
  return { mode: ch.mode, ticked: ch.mode === 'fixed' ? ticked.slice(0, 1) : ticked };
}
/** A type's graphic: { item, image, place } or null. */
export function typeGraphic(looks, type) {
  if (!type.graphic) return null;
  const p = cleanLooks(looks)[OVERLAY_CATEGORY]?.[graphicKeyOf(type.kind)]?.params;
  if (!isPlain(p) || typeof p.image !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/.test(p.image)) return null;
  return { item: String(p.item ?? ''), image: p.image, place: GRAPHIC_PLACES.includes(p.place) ? p.place : 'under' };
}

/** A style's changed values as element params (style_* back into the style block). */
function paramsOf(values, keys) {
  const out = {};
  for (const k of keys) {
    if (k.startsWith(STYLE_PREFIX)) { out.style ??= {}; out.style[k.slice(STYLE_PREFIX.length)] = values[k]; } else out[k] = values[k];
  }
  return out;
}
/** Which of the ticked styles an element gets (a random choice): spread by the element's id, the same on every poll. */
const picks = new Map(); // `${id}|${ticked}` -> pick: one hash per element and choice, not one per poll
export function spreadPick(instId, ticked) {
  const k = `${instId}|${ticked.join(',')}`;
  let v = picks.get(k);
  if (v === undefined) {
    v = ticked[createHash('sha256').update(k).digest().readUInt32BE(0) % ticked.length];
    if (picks.size > 2000) picks.clear();
    picks.set(k, v);
  }
  return v;
}

/** The catalogue and instances the elements page draws, with the user's looks: each preset's params get the user's
 *  changes (a new catalogue; the registry is not changed), an instance of a type with a choice gets the chosen style,
 *  and graphics maps element ids to { url, place }. Nothing stored: the same catalogue and instances come back. */
export function applyOverlayLooks({ catalogue, instances, looks, model, guards = loadGuards(), imagesUrl = '/_ujwalam/element-images/', images = null }) {
  const cat = cleanLooks(looks)[OVERLAY_CATEGORY];
  if (!cat) return { catalogue, instances, graphics: {} };
  let presets = null;
  for (const t of model.types) {
    for (const it of t.presets) {
      if (!cat[it.id]) continue;
      const pre = catalogue.presets.get(it.id);
      if (!pre) continue;
      const r = resolveOverlay(it, looks, guards);
      if (!r.overridden.length) continue;
      const add = paramsOf(r.values, r.overridden);
      presets ??= new Map(catalogue.presets);
      const params = structuredClone(pre.params ?? {});
      if (add.style) params.style = { ...(isPlain(params.style) ? params.style : {}), ...add.style };
      for (const [k, v] of Object.entries(add)) if (k !== 'style') params[k] = v;
      presets.set(it.id, { ...pre, params });
    }
  }
  const byFn = new Map(model.types.map((t) => [t.fn, t]));
  const graphics = {};
  let changed = false;
  const els = (instances?.elements ?? []).map((inst) => {
    const t = byFn.get(inst?.function);
    if (!t) return inst;
    const g = typeGraphic(looks, t);
    if (g && (!images || images.has(g.image))) graphics[inst.id] = { url: imagesUrl + g.image, place: g.place, image: g.image };
    const ch = typeChoice(looks, t);
    let next = inst;
    if (ch) {
      const pick = ch.mode === 'fixed' ? ch.ticked[0] : spreadPick(String(inst.id), ch.ticked);
      if (pick !== inst.preset) next = { ...inst, preset: pick };
    }
    // a badge's picture is the graphic itself
    if (g && t.kind === 'image-badge' && graphics[inst.id]) next = { ...next, overrides: { ...(next.overrides ?? {}), image: g.image } };
    if (next !== inst) changed = true;
    return next;
  });
  return { catalogue: presets ? { ...catalogue, presets } : catalogue, instances: changed ? { ...instances, elements: els } : instances, graphics };
}

const qv = (c, v) => (c.kind === 'boolean' ? (v ? '1' : '0') : String(v));
/** The alert page's options ({ option: text }): what the user changed; the shown alert kinds as types=. */
export function alertsQuery(looks, model, guards = loadGuards()) {
  const a = model.alerts;
  if (!a) return {};
  const { values, overridden } = resolveOverlay(a, looks, guards);
  const out = {};
  let typesChanged = false;
  for (const k of overridden) {
    const c = a.controls.find((x) => x.key === k);
    const s = a.schema[k] ?? {};
    if (typeof s.types === 'string') typesChanged = true;
    else if (c && typeof s.query === 'string') out[s.query] = qv(c, values[k]);
  }
  if (typesChanged) {
    const on = Object.entries(a.schema).filter(([k, s]) => typeof s.types === 'string' && values[k] === true).map(([, s]) => s.types);
    // none ticked: a one-word type no alert has, so the page shows none (types= empty would mean all)
    out.types = on.length ? on.join(',') : 'none';
  }
  return out;
}

// L3b: the alert page can show an imported graphic per kind (follow, sub, raid), picked on the Overlay looks page.
//   looks.overlays["graphic-alert<kind>"].params { item: imported id, image: picture file name, place: under|beside }
export const ALERT_GRAPHIC_KINDS = Object.freeze(['follow', 'sub', 'raid']);
export const alertGraphicKeyOf = (kind) => `graphic-alert${kind}`;
const IMAGE_RE = /^[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/;
/** The alert graphics: { follow?: { item, image, place }, sub?, raid? } (a bad or missing entry is left out). */
export function alertGraphics(looks) {
  const cat = cleanLooks(looks)[OVERLAY_CATEGORY] ?? {};
  const out = {};
  for (const k of ALERT_GRAPHIC_KINDS) {
    const p = cat[alertGraphicKeyOf(k)]?.params;
    if (!isPlain(p) || typeof p.image !== 'string' || !IMAGE_RE.test(p.image)) continue;
    out[k] = { item: String(p.item ?? ''), image: p.image, place: GRAPHIC_PLACES.includes(p.place) ? p.place : 'under' };
  }
  return out;
}

/** The pages /_ujwalam/looks.json serves (?page=): the repo ports of the storm, charge and alert pages, and the chat
 *  layer (D535, Settings > Chat layer). */
export const LOOK_PAGES = Object.freeze({ storm: 'ujwalam-chat-storm', charge: 'ujwalam-chat-charge', alerts: 'ujwalam-alert-box', chat: 'ujwalam-chat-list' });

/** The charge page's edge strip in px per canvas ({ h, v }) from data/effects/guards.json regions.edge.bandPx, or null. */
export function edgeBandPx(file = path.join(REPO, 'data', 'effects', 'guards.json')) {
  try {
    const b = JSON.parse(readFileSync(file, 'utf8'))?.regions?.edge?.bandPx;
    const ok = (n) => Number.isFinite(n) && n > 0 && n <= 600;
    return ok(b?.h) && ok(b?.v) ? { h: b.h, v: b.v } : null;
  } catch { return null; }
}

/** The overlay server's view of the looks: pageLooks(page) for the storm, charge and alert pages (L3b ports; they fetch it
 *  at most once per play), legacyQuery(folder) (the same options keyed by page folder, for previews), and apply() for the
 *  elements page. Read from the store on each call (cached by settings.json time and size); any error answers "as
 *  shipped". opts: { dataDir | readLooks, model?, chatModel?, imagesDir? (element pictures: a graphic is only offered
 *  when its file is there) } */
export function createOverlayLooks(opts = {}) {
  const read = opts.readLooks ?? createLooksReader(opts.dataDir);
  let model = opts.model ?? null;
  const m = () => (model ??= loadOverlayLooks());
  const chat = createChatLooks({ readLooks: read, ...(opts.chatModel ? { model: opts.chatModel } : {}) });
  let layerModel = opts.chatLayerModel ?? null;
  const lm = () => (layerModel ??= loadChatLayer());
  const guards = loadGuards();
  let applied = { looks: null, catalogue: null, sig: null, out: null };
  const legacy = (folder) => {
    try {
      if (folder === m().alerts?.page) return alertsQuery(read(), m(), guards);
      return chat.legacyQuery(folder);
    } catch { return {}; }
  };
  const pageCache = new Map(); // page -> { looks, out }: one build per settings.json change
  const hasImage = (name) => {
    if (typeof opts.imagesDir !== 'string' || !opts.imagesDir) return true;
    try { return statSync(path.join(opts.imagesDir, name)).isFile(); } catch { return false; }
  };
  return {
    warm() { try { m(); chat.warm(); } catch { /* answered as shipped */ } },
    legacyQuery: legacy,
    /** -> { page, options: { option: text }, graphics?: { kind: { url, place } } }; an unknown page -> null. A failing read
     *  answers { page, options: {} }: the page then plays its shipped values. */
    pageLooks(page) {
      if (typeof page !== 'string' || !Object.hasOwn(LOOK_PAGES, page)) return null;
      try {
        const looks = read();
        const c = pageCache.get(page);
        if (c && c.looks === looks) return c.out;
        const out = { page, options: page === 'chat' ? chatLayerOptions(looks, lm(), guards) : { ...legacy(LOOK_PAGES[page]) } };
        if (page === 'charge') { const b = edgeBandPx(); if (b) out.limits = { band: b }; }
        if (page === 'alerts') {
          const g = {};
          for (const [k, v] of Object.entries(alertGraphics(looks))) if (hasImage(v.image)) g[k] = { url: `/_ujwalam/element-images/${v.image}`, place: v.place };
          out.graphics = g;
        }
        pageCache.set(page, { looks, out });
        return out;
      } catch { return { page, options: {} }; }
    },
    /** -> { catalogue, instances, graphics } (the same objects again while nothing changed: one build per change). */
    apply(catalogue, instances, images = null) {
      try {
        const looks = read();
        const a = applied;
        // a cheap signature, not object identity: the element source may hand a fresh object on every poll
        const sig = `${JSON.stringify(instances)}|${images ? [...images].join(',') : ''}`;
        if (a.looks === looks && a.catalogue === catalogue && a.sig === sig && a.out) return a.out;
        const out = applyOverlayLooks({ catalogue, instances, looks, model: m(), guards, images });
        applied = { looks, catalogue, sig, out };
        return out;
      } catch { return { catalogue, instances, graphics: {} }; }
    },
  };
}
