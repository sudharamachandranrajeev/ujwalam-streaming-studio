// SPDX-License-Identifier: GPL-3.0-or-later
// The chat layer (D535, user request 2026-12-14): Settings > Chat layer and the on-stream chat list page
// (services/overlay-server/pages/ujwalam-chat-list). One model for the routes and the overlay server, so what the page
// saves is what plays. Data, not code:
//   registry/functions/chat-list-rail.json   the options (params.schema), their limits and the shipped defaults
//   registry/presets/chat-list*.json         one preset per style (classic-rail is the legacy chat-list parity preset)
//   data/look-settings/chat-layer.json       style names and blurbs for the picker, the default places, suggested scenes
// The user's values live in the L0 looks store: settings.json "looks"["chat-layer"]["chat-list"].params (only values
// that differ from the shipped defaults). The page reads them through /_ujwalam/looks.json?page=chat (chatLayerOptions).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO, clampValue, cleanLooks, loadGuards, paramProblems, schemaControls } from './overrides.mjs';

export const CHAT_LAYER_FILE = path.join(REPO, 'data', 'look-settings', 'chat-layer.json');
export const CHAT_LAYER_FN_FILE = path.join(REPO, 'registry', 'functions', 'chat-list-rail.json');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const FRACTION_KEYS = ['x', 'y', 'width', 'height'];
const COLOUR_RE = /^#(?:[0-9a-fA-F]{2})?[0-9a-fA-F]{6}$/;
export const PREVIEW_ENTERS = Object.freeze(['slide', 'flicker', 'rise', 'type', 'pop', 'wipe', 'flip', 'scan']);
/** The Settings page's small moving preview of a style (data hints, not the page's real CSS). */
function previewOf(p) {
  const ok = isPlain(p) && ['plate', 'edge', 'name', 'text'].every((k) => COLOUR_RE.test(p[k])) && PREVIEW_ENTERS.includes(p.enter) && Number.isFinite(p.radius);
  return ok ? { plate: p.plate, edge: p.edge, name: p.name, text: p.text, radius: Math.max(0, Math.min(24, p.radius)), enter: p.enter } : null;
}

/** -> { category, item, overlay, styles: [{ id, name, blurb, preview }], places: { h, v }, suggest: [name], controls, defaults }.
 *  Throws when the data file and the function disagree (a broken install, caught by the tests). */
export function loadChatLayer({ file = CHAT_LAYER_FILE, fnFile = CHAT_LAYER_FN_FILE } = {}) {
  const d = readJson(file);
  const fn = readJson(fnFile);
  const ids = fn?.params?.schema?.properties?.style?.enum;
  const styles = (Array.isArray(d.styles) ? d.styles : []).map((s) => ({ id: String(s.id), name: String(s.name), blurb: String(s.blurb ?? ''), preview: previewOf(s.preview) }));
  if (!Array.isArray(ids) || ids.join(',') !== styles.map((s) => s.id).join(',')) throw new Error('chat layer: the styles in data/look-settings/chat-layer.json must match the chat-list-rail style list');
  const places = {};
  for (const c of ['h', 'v']) {
    const p = d.places?.[c];
    if (!isPlain(p) || !FRACTION_KEYS.every((k) => Number.isFinite(p[k]) && p[k] >= 0 && p[k] <= 1) || p.x + p.width > 1 || p.y + p.height > 1) throw new Error(`chat layer: bad place for canvas ${c}`);
    places[c] = { x: p.x, y: p.y, width: p.width, height: p.height };
  }
  const controls = schemaControls(fn).map((c) => (c.key === 'style' ? { ...c, labels: styles.map((s) => s.name) } : c));
  return { category: String(d.category), item: String(d.item), overlay: String(d.overlay), styles, places,
    suggest: (d.scenes?.suggest ?? []).map((s) => String(s).toLowerCase()), controls, defaults: { ...fn.params.defaults } };
}

/** The user's saved values (raw, as stored). */
const savedOf = (looks, m) => cleanLooks(looks)[m.category]?.[m.item]?.params ?? {};

/** -> { values, overridden }: the shipped defaults with the user's values on top, each held to its control (a bad value
 *  is dropped, a number out of range is clamped). */
export function chatLayerValues(looks, m, guards = loadGuards()) {
  const values = { ...m.defaults };
  const overridden = [];
  for (const [k, v] of Object.entries(savedOf(looks, m))) {
    const c = m.controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  return { values, overridden };
}

/** The page's options (/_ujwalam/looks.json?page=chat): every value as text, as the other look pages get them. */
export function chatLayerOptions(looks, m, guards = loadGuards()) {
  const { values } = chatLayerValues(looks, m, guards);
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)]));
}

/** Problems with a change { key: value } (strict: what Save may store); [] when fine. */
export function chatLayerProblems(params, m, guards = loadGuards()) {
  return paramProblems(m.controls, params, guards);
}

/** looks with the change merged over the saved values; a value equal to the shipped default is not stored. */
export function withChatLayer(looks, m, params) {
  const next = structuredClone(cleanLooks(looks));
  const merged = { ...savedOf(next, m), ...params };
  for (const [k, v] of Object.entries(merged)) if (m.defaults[k] === v) delete merged[k];
  next[m.category] ??= {};
  if (Object.keys(merged).length) next[m.category][m.item] = { params: merged };
  else delete next[m.category][m.item];
  if (!Object.keys(next[m.category]).length) delete next[m.category];
  return next;
}
/** looks with the chat layer back to the shipped defaults. */
export function withoutChatLayer(looks, m) {
  const next = structuredClone(cleanLooks(looks));
  if (next[m.category]) { delete next[m.category][m.item]; if (!Object.keys(next[m.category]).length) delete next[m.category]; }
  return next;
}

/** The page entry for projectLayerOps.ensureLayers / ensurePageLayers: "Chat H" and "Chat V" at the default places. */
export function chatLayerPage(m) {
  return Object.freeze({ rel: m.overlay, overlay: 'Chat', layer: 'Chat', kind: 'chat', place: m.places });
}

/** The scenes of a project for the Settings page: [{ id, name, active, suggested, has: { H, V } }] (has: the scene
 *  already holds the chat layer of that canvas). */
export function chatLayerScenes(doc, m) {
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === m.overlay);
  return (Array.isArray(doc?.scenes) ? doc.scenes : []).map((s) => {
    const first = String(s.name ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
    const has = { H: false, V: false };
    if (ov) for (const c of ['H', 'V']) has[c] = (s.layers ?? []).some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === `canvas=${c.toLowerCase()}`);
    return { id: String(s.id), name: String(s.name ?? s.id), active: s.id === doc.activeScene, suggested: m.suggest.includes(first), has };
  });
}
