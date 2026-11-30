// SPDX-License-Identifier: GPL-3.0-or-later
// Element library E6 (D463): move the legacy social ticker and the follower / subscriber counter layers onto the shared
// element page (one browser layer per canvas). Each legacy layer is its own browser source (its own browser process);
// after the move the scene keeps one "Elements H" / "Elements V" layer per canvas instead.
//
//   planLegacyMove(doc, instances?) -> { scenes: [{ id, name, layers: [{ id, name, kind, canvas }] }],
//                                         skipped: [{ id, name, why }], elements: [instance draft], sentence, browser: { before, after } }
//     Read only. The model scene is the active scene when it has legacy layers, else the first scene that has them; its
//     legacy layers become element instances placed where the old layer sat. Another scene is moved only when its legacy
//     layers are the same (same page, query and placement within 1 px) as the model's: instances are shared by every
//     scene, so a scene with a different ticker or counter spot is left exactly as it is (listed in skipped).
//   moveLegacyLayers(doc, newId, instances?) -> { project, elements, removed: [{ scene, layer }], added: [{ scene, layer }],
//                                                 sentence } | { error }
//     The input is never changed. Runs only on the user's click (the elements move route); the caller backs up the
//     project file first and writes the instances.
// Handles are never written: the scrolling ticker element reads them from the local profile at render time (D463 #8).
// The test broadcast and the effect pages are not moved (they have their own timing and flags).
// Refused (sentence names the scene) when a scene left as is already has an Elements layer: the shared instances would
// appear there unasked.
import { ELEMENTS_OVERLAY, PLATFORMS, ensureElementsLayers, elementsQuery, loadCatalogue, resolveParams } from './index.mjs';

export const LEGACY_PAGES = Object.freeze({ 'social-ticker/index.html': 'social-ticker', 'ujwalam-counter/index.html': 'counter' });
export const TICKER_PRESET = 'element-ticker-social';
export const COUNTER_PRESET = 'element-counter-single-plain';
const COUNTERS = new Set(['followers', 'subscribers']);
const COUNTER_PLATFORMS = new Set(['twitch', 'youtube', 'kick']);
const r4 = (n) => Math.round(n * 10000) / 10000;
const r2 = (n) => Math.round(n * 100) / 100;
let CAT = null;
/** Nominal drawn height (canvas px at scale 1) of a preset: one line of text plus its padding. An estimate, UNVERIFIED. */
function nominalHeight(fn, preset) {
  CAT ??= loadCatalogue();
  const r = resolveParams(CAT, { id: 'el-nominal0', function: fn, preset, canvases: ['H'], placements: { H: { x: 0, y: 0, anchor: 'tl', scale: 1 } } });
  const s = r.params?.style ?? {};
  return (s.sizePx ?? 36) * 1.35 + 2 * (s.padY ?? 6);
}
/** Scale that keeps the old layer's height, inside the instance schema's 0.25..4. */
export const scaleFor = (oldHeight, fn, preset) => r2(Math.min(4, Math.max(0.25, oldHeight / nominalHeight(fn, preset))));

function legacyKinds(doc) {
  const m = new Map();
  for (const o of doc.overlays ?? []) if (o.file?.base === 'overlays' && LEGACY_PAGES[o.file?.rel]) m.set(o.id, LEGACY_PAGES[o.file.rel]);
  return m;
}

/** Legacy layers of a scene: [{ layer, kind, canvas, place }] (one row per canvas the layer is placed on). */
function legacyOf(scene, kinds) {
  const out = [];
  for (const l of scene.layers) {
    const kind = l.type === 'browser' && kinds.get(l.source?.overlay);
    if (!kind) continue;
    for (const [canvas, place] of Object.entries(l.placements ?? {})) if (place && typeof place === 'object') out.push({ layer: l, kind, canvas, place });
  }
  return out;
}

const keyOf = (x) => `${x.kind}|${x.canvas}|${x.layer.source?.query ?? ''}`;
const samePlace = (a, b) => ['x', 'y', 'width', 'height'].every((k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) <= 1) && (a.visible !== false) === (b.visible !== false);

/** The instance draft for one legacy layer on one canvas, or null when its query cannot be read safely. */
export function draftFor(x, canvasDef) {
  const C = x.canvas.toUpperCase();
  const W = canvasDef.width; const H = canvasDef.height;
  const q = new URLSearchParams(x.layer.source?.query ?? '');
  const p = x.place;
  if (x.kind === 'counter') {
    const platform = q.get('platform'); const counter = q.get('counter');
    if (!COUNTER_PLATFORMS.has(platform) || !COUNTERS.has(counter)) return null;
    const item = { platform, counter };
    const label = (q.get('label') ?? '').trim().slice(0, 40); const noun = (q.get('noun') ?? '').trim().slice(0, 40);
    if (label) item.label = label;
    if (noun) item.noun = noun;
    return { function: 'element-counter-row', preset: COUNTER_PRESET, canvases: [C], name: String(x.layer.name ?? 'Counter').slice(0, 80),
      enabled: p.visible !== false, placements: { [C]: { x: r4(p.x / W), y: r4(p.y / H), anchor: 'tl', scale: scaleFor(p.height, 'element-counter-row', COUNTER_PRESET) } }, overrides: { items: [item] } };
  }
  // social ticker -> the scrolling ticker element showing the handles of the platforms its query named (the values are
  // ignored: handles come from the profile at render time)
  const named = PLATFORMS.filter((pl) => (q.get(pl) ?? '').trim());
  const platforms = named.length ? named : ['twitch', 'youtube', 'kick', 'discord'];
  return { function: 'element-ticker', preset: TICKER_PRESET, canvases: [C], name: String(x.layer.name ?? 'Social ticker').slice(0, 80),
    enabled: p.visible !== false, placements: { [C]: { x: r4(p.x / W), y: r4((p.y + p.height) / H), anchor: 'bl', scale: scaleFor(p.height, 'element-ticker', TICKER_PRESET) } },
    overrides: { platforms } };
}

const browserCount = (doc) => doc.scenes.reduce((s, x) => s + x.layers.filter((l) => l.type === 'browser').length, 0);

export function planLegacyMove(doc, instances = { elements: [] }) {
  const kinds = legacyKinds(doc);
  const empty = { scenes: [], skipped: [], elements: [], sentence: 'Nothing to move: no scene has the old social ticker or counter layers.', browser: { before: browserCount(doc), after: browserCount(doc) } };
  if (!kinds.size) return empty;
  const withLegacy = doc.scenes.filter((s) => legacyOf(s, kinds).length);
  if (!withLegacy.length) return empty;
  const model = withLegacy.find((s) => s.id === doc.activeScene) ?? withLegacy[0];
  const rows = legacyOf(model, kinds);
  const elements = [];
  const unreadable = [];
  for (const x of rows) {
    const cdef = doc.canvases.find((c) => c.id === x.canvas);
    const d = cdef && draftFor(x, cdef);
    if (d) elements.push(d); else unreadable.push(x.layer.id);
  }
  if (unreadable.length) return { ...empty, skipped: [{ id: model.id, name: model.name, why: 'unreadable-layer' }], sentence: `Nothing moved: layer ${unreadable[0]} could not be read.` };
  const modelSig = rows.map((x) => ({ key: keyOf(x), place: x.place })).sort((a, b) => a.key.localeCompare(b.key));
  const scenes = []; const skipped = [];
  for (const s of withLegacy) {
    const own = legacyOf(s, kinds).map((x) => ({ key: keyOf(x), place: x.place })).sort((a, b) => a.key.localeCompare(b.key));
    const same = own.length === modelSig.length && own.every((o, i) => o.key === modelSig[i].key && samePlace(o.place, modelSig[i].place));
    if (s !== model && !same) { skipped.push({ id: s.id, name: s.name, why: 'different-layout' }); continue; }
    const ls = [...new Map(legacyOf(s, kinds).map((x) => [x.layer.id, x])).values()];
    scenes.push({ id: s.id, name: s.name, layers: ls.map((x) => ({ id: x.layer.id, name: x.layer.name, kind: x.kind, canvas: x.canvas })) });
  }
  // an element that is already there (same function, preset, canvas, items/platforms, spot) is not added twice
  const sig = (e) => JSON.stringify([e.function, e.canvases, e.placements, e.overrides ?? null]);
  const have = new Set((instances?.elements ?? []).map(sig));
  const fresh = elements.filter((e) => !have.has(sig(e)));
  // browser layers after: each moved scene loses its legacy layers and gains at most one element layer per canvas
  const canvasesUsed = [...new Set(elements.map((e) => e.canvases[0].toLowerCase()))];
  let after = browserCount(doc);
  const ovId = (doc.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === ELEMENTS_OVERLAY)?.id;
  // a scene that is not moved but already has an Elements layer would show the new shared elements unasked: refuse
  const moved = new Set(scenes.map((s) => s.id));
  const blocker = ovId && doc.scenes.find((s) => !moved.has(s.id) && s.layers.some((l) => l.type === 'browser' && l.source?.overlay === ovId && canvasesUsed.some((c) => l.source?.query === elementsQuery(c))));
  if (blocker) {
    return { ...empty, skipped: [...skipped, { id: blocker.id, name: blocker.name, why: 'has-elements-layer' }],
      sentence: `Nothing moved: scene ${blocker.name} keeps its own layout but already has an Elements layer, so the moved elements would show there too. Remove that layer or match the layouts first.` };
  }
  for (const sc of scenes) {
    const s = doc.scenes.find((x) => x.id === sc.id);
    after -= sc.layers.length;
    for (const c of canvasesUsed) if (!s.layers.some((l) => l.type === 'browser' && ovId && l.source?.overlay === ovId && l.source?.query === elementsQuery(c))) after += 1;
  }
  const n = scenes.reduce((t, s) => t + s.layers.length, 0);
  const sentence = `Replaces ${n} old ticker and counter layer${n === 1 ? '' : 's'} in ${scenes.length} scene${scenes.length === 1 ? '' : 's'} with ${fresh.length} element${fresh.length === 1 ? '' : 's'} on the shared Elements layer`
    + ` (${canvasesUsed.map((c) => c.toUpperCase()).join(' and ')}), at the same spots and sizes. The ticker keeps scrolling your handles. Browser layers: ${browserCount(doc)} before, ${after} after. A backup of the project is kept.`
    + (skipped.length ? ` ${skipped.length} scene${skipped.length === 1 ? ' is' : 's are'} left as is (a different layout).` : '');
  return { scenes, skipped, elements: fresh, sentence, browser: { before: browserCount(doc), after } };
}

export function moveLegacyLayers(doc, newId, instances = { elements: [] }) {
  const plan = planLegacyMove(doc, instances);
  if (!plan.scenes.length) return { error: 'nothing-to-move' };
  let project = structuredClone(doc);
  const removed = []; const added = [];
  const canvases = [...new Set(plan.scenes.flatMap((s) => s.layers.map((l) => l.canvas)))];
  for (const sc of plan.scenes) {
    const ids = new Set(sc.layers.map((l) => l.id));
    const s = project.scenes.find((x) => x.id === sc.id);
    const at = s.layers.findIndex((l) => ids.has(l.id)); // the Elements layers go where the lowest old layer sat
    s.layers = s.layers.filter((l) => !ids.has(l.id));
    for (const id of ids) removed.push({ scene: sc.id, layer: id });
    const r = ensureElementsLayers(project, sc.id, canvases, newId, at);
    if (r.error) return { error: r.error };
    project = r.project;
    for (const l of r.added) added.push({ scene: sc.id, layer: l.id });
  }
  return { project, elements: plan.elements, removed, added, sentence: plan.sentence, browser: plan.browser, skipped: plan.skipped };
}
