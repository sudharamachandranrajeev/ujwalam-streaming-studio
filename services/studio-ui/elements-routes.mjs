// SPDX-License-Identifier: GPL-3.0-or-later
// Element library routes (D463, phase 6f E1). Studio UI server; POSTs pass its Origin + CSRF checks first.
//   GET  /ui/api/elements          -> { on, catalogue: [{ id, name, ready, presets: [{ id, name }] }], elements: [...],
//                                       handles: [platform] (which platforms have a handle; never the handle itself) }
//   POST /ui/api/elements/add      { function, preset, canvases: ['H'|'V', ...], name?, overrides? }
//                                  -> { ok, element, layers: { added: n, note? } }
//   POST /ui/api/elements/remove   { id, removeLayers? } -> { ok, emptyCanvases: ['H'|'V'], layers? }: when the last element of a
//                                  canvas goes, its empty element layer stays unless the click asked removeLayers: true
//   POST /ui/api/elements/clear    { removeLayers? } -> { ok, removed, emptyCanvases: ['H'|'V'], layers? }: removes every element in one click
//   POST /ui/api/elements/tidy     {} -> { ok, moved, canvases: { H: n, V: n } }: the Tidy click spreads elements that overlap on
//                                  a canvas (services/elements/tidy.mjs), H and V at once; ONE undo step (opts.onPlacementBatch).
//                                  409 nothing-to-tidy when no two elements overlap. Allowed while live, like the panel's
//                                  placement Save (elements are the element page's data, not scenes).
//   POST /ui/api/elements/remove-copies {} -> { ok, removed, counters }: the Remove copies click takes away every element
//                                  that is a copy of another (services/elements/copies.mjs: same count or content as a
//                                  newer element that is on the same canvases); the newest of each set stays. ONE undo
//                                  step (opts.onElementsRemoved: Ctrl+Z puts them back whole, at their old place). 409
//                                  no-copies when there are none. Allowed while live, like Tidy.
// Every POST answers 404 { error: 'elements-off' } while flag `elements` is off. Writes to instances.json run one at a
// time (an in-process queue), so two clicks never lose an element.
//   POST /ui/api/elements/enable   { id, on } -> { ok, element }
//   POST /ui/api/elements/update   { id, preset?, overrides?, group?, canvases?, name? } -> { ok, element, layers? } (E4 panel's
//                                  Save; a canvas newly added gets its element layer as on add)
//   POST /ui/api/elements/remove-layers { canvases } -> { ok, layers }: the click on Remove layer; only canvases with no
//                                  element left are touched
//   GET also gives copies { count, counters, ids } (elements that are copies of another: the Remove copies line and
//   button), overlaps { H, V } (elements that overlap another on that canvas: Tidy's enabled state), assetImages (image files the assets listing offers, to import) and previewUrls { H, V } (the element
//   page with preview=1 on the overlay server, or null when it is not running).
//   GET  /ui/api/elements/move-plan -> { sentence, scenes, skipped, elements: n, browser: { before, after } } (E6, read only)
//   POST /ui/api/elements/move-legacy {} -> { ok, sentence, removed, added, elements, backup? }: the click on Move: old social
//                                  ticker and counter layers become elements on the shared layer (services/elements/migrate.mjs);
//                                  refused while live; the project file is copied to projects/_old/ first
//   POST /ui/api/elements/import-image { rel } -> { ok, image }: rel must be an image the assets listing offers right now;
//                                  the file is COPIED into <data>/elements/images (the original is never moved)
// Each action runs on its own click (D332). The instance goes into <data>/elements/instances.json; the element shows on
// the shared element page of each canvas it is on. When the active scene has no element layer for a canvas yet,
// opts.ensureLayers(canvases) adds it ("Elements H" / "Elements V"); refused while live (the instance is still saved and
// the note says the layer comes after the stream).
import path from 'node:path';
import { ELEMENTS_FLAG, ELEMENTS_PAGE, catalogueView, createInstanceStore, elementPixelBoxes, elementsQuery, emptyCanvases, ensurePageLayers, importImage, listImages, loadCatalogue, placementFromPixelBox, readProfileHandles, removeElementsLayers } from '../elements/index.mjs';
import { planLegacyMove, moveLegacyLayers } from '../elements/migrate.mjs';
import { overlapCount, tidyPlan } from '../elements/tidy.mjs';
import { findCopies } from '../elements/copies.mjs';
import { listAssets } from './assets.mjs';

const ROUTES = new Set(['/ui/api/elements', '/ui/api/elements/add', '/ui/api/elements/remove', '/ui/api/elements/clear', '/ui/api/elements/enable', '/ui/api/elements/import-image',
  '/ui/api/elements/update', '/ui/api/elements/remove-layers', '/ui/api/elements/move-plan', '/ui/api/elements/move-legacy',
  '/ui/api/elements/preview-mode', '/ui/api/elements/tidy', '/ui/api/elements/remove-copies']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^el-[a-z0-9]{4,16}$/;

/** opts: { dataDir, flags?, catalogue?, handles?: () => object, ensureLayers?: async (canvases) => { added, note? },
 *  removeLayers?: async (canvases) => { removed, note? } } */
export function createElementsRoutes(opts) {
  const catalogue = opts.catalogue ?? loadCatalogue();
  const store = createInstanceStore({ dataDir: opts.dataDir, catalogue });
  const handles = opts.handles ?? (() => readProfileHandles());
  const on = () => { try { return opts.flags ? opts.flags.isOn(ELEMENTS_FLAG) === true : true; } catch { return false; } };

  let queue = Promise.resolve();
  const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };
  const modeState = { H: { active: false, selected: null }, V: { active: false, selected: null } };
  const canvasSizesNow = () => { try { return opts.canvasSizes?.(); } catch { return undefined; } };

  async function syncPreviewBoxes(canvas, { includeSelected = false } = {}) {
    const cv = String(canvas ?? '').toUpperCase();
    if (cv !== 'H' && cv !== 'V') return null;
    const active = modeState[cv].active && on();
    const boxes = active ? elementPixelBoxes(store.read(), cv, canvasSizesNow(), catalogue) : [];
    const params = {
      canvas: cv,
      active,
      boxes,
      ...(active && includeSelected ? { selected: modeState[cv].selected } : {}),
    };
    if (!opts.host) return params;
    try {
      return await opts.host.call('preview.setElementBoxes', params);
    } catch {
      return null;
    }
  }

  async function syncActiveCanvases() {
    for (const cv of ['H', 'V']) {
      if (modeState[cv].active) await syncPreviewBoxes(cv);
    }
  }

  async function clearPreviewMode() {
    modeState.H = { active: false, selected: null };
    modeState.V = { active: false, selected: null };
    if (!opts.host) return;
    for (const cv of ['H', 'V']) {
      try { await opts.host.call('preview.setElementBoxes', { canvas: cv, active: false, boxes: [] }); } catch { /* host may be off */ }
    }
  }

  async function applyPreviewPlacement(elementId, canvas, box) {
    const cv = String(canvas ?? '').toUpperCase();
    if ((cv !== 'H' && cv !== 'V') || !ID.test(String(elementId ?? '')) || !isPlain(box)) return { error: 'bad-params' };
    return await serial(() => {
      const cur = store.read().elements.find((e) => e.id === elementId);
      if (!cur || !cur.canvases?.includes(cv)) return { error: 'unknown-element' };
      const beforePlacement = structuredClone(cur.placements?.[cv] ?? {});
      const nextPl = placementFromPixelBox(cur, cv, box, canvasSizesNow(), catalogue);
      if (!nextPl) return { error: 'bad-placement' };
      const r = store.update(elementId, { placements: { [cv]: nextPl } });
      if (r.error) return r;
      if (modeState[cv].active) modeState[cv].selected = elementId;
      return {
        ok: true,
        element: r.element,
        canvas: cv,
        beforePlacement,
        afterPlacement: structuredClone(r.element.placements[cv]),
      };
    });
  }

  async function applyStoredPlacement(elementId, placements) {
    if (!ID.test(String(elementId ?? '')) || !isPlain(placements)) return { error: 'bad-params' };
    return await serial(() => {
      const cur = store.read().elements.find((e) => e.id === elementId);
      if (!cur) return { error: 'unknown-element' };
      const r = store.update(elementId, { placements });
      if (r.error) return r;
      return { ok: true, element: r.element };
    });
  }

  /** Undo / redo of one Tidy click: every element's placements in one serial step. items: [{ elementId, placements }]. */
  async function applyStoredPlacements(items) {
    if (!Array.isArray(items) || !items.length || items.some((x) => !ID.test(String(x?.elementId ?? '')) || !isPlain(x?.placements))) return { error: 'bad-params' };
    return await serial(() => {
      const ids = new Set(store.read().elements.map((e) => e.id));
      if (items.some((x) => !ids.has(x.elementId))) return { error: 'unknown-element' };
      for (const x of items) {
        const r = store.update(x.elementId, { placements: x.placements });
        if (r.error) return r;
      }
      return { ok: true };
    });
  }

  /** Undo of one Remove copies click: the removed elements back whole at their old places. removed: [{ element, index }]. */
  async function restoreElements(removed) {
    const r = await serial(() => store.restore(removed));
    if (r.ok) await syncActiveCanvases();
    return r;
  }
  /** Redo of one Remove copies click: the same elements out again (all must still be there). */
  async function removeElements(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.some((x) => !ID.test(String(x ?? '')))) return { error: 'bad-params' };
    const r = await serial(() => {
      const have = new Set(store.read().elements.map((e) => e.id));
      if (ids.some((x) => !have.has(x))) return { error: 'unknown-element' };
      store.removeMany(ids);
      return { ok: true };
    });
    if (r.ok) await syncActiveCanvases();
    return r;
  }
  const copiesView = (doc) => {
    const list = findCopies(doc, catalogue);
    const byId = new Map(doc.elements.map((e) => [e.id, e]));
    return { count: list.length, counters: list.filter((c) => byId.get(c.id)?.function === 'element-counter-row').length, ids: list.map((c) => c.id) };
  };

  async function handle(method, route, body, res, json) {
    if (!ROUTES.has(route)) return false;
    if (method === 'GET' && route === '/ui/api/elements') {
      let assetImages = [];
      try { assetImages = opts.assetsDir ? (opts.listAssets ?? listAssets)(opts.assetsDir).filter((a) => a.kind === 'image').map((a) => a.rel).slice(0, 500) : []; } catch { assetImages = []; }
      let previewUrls = null;
      try { previewUrls = opts.overlayPorts ? previewUrlsFor(await opts.overlayPorts()) : null; } catch { previewUrls = null; }
      const doc = store.read();
      const sizes = canvasSizesNow();
      json(res, 200, { on: on(), catalogue: catalogueView(catalogue), elements: doc.elements, handles: Object.keys(handles()), images: [...listImages(opts.dataDir)],
        assetImages, previewUrls, overlaps: { H: overlapCount(doc, 'H', sizes, catalogue), V: overlapCount(doc, 'V', sizes, catalogue) }, copies: copiesView(doc) });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/elements/move-plan') {
      if (!opts.movePlan) { json(res, 404, { error: 'no-project' }); return true; }
      const r = await opts.movePlan(store.read());
      json(res, r.error ? 409 : 200, r.error ? { error: r.error } : { sentence: r.sentence, scenes: r.scenes, skipped: r.skipped, elements: r.elements.length, browser: r.browser });
      return true;
    }
    if (method !== 'POST' || route === '/ui/api/elements' || route === '/ui/api/elements/move-plan') { json(res, 405, { error: 'method' }); return true; }
    if (route === '/ui/api/elements/preview-mode') {
      if (!isPlain(body)) { json(res, 400, { error: 'bad-params' }); return true; }
      const keys = ['canvas', 'active', 'selected'];
      const rawCv = typeof body.canvas === 'string' ? body.canvas.toUpperCase() : '';
      const validSelected = body.selected === undefined || body.selected === null || body.selected === '' || (typeof body.selected === 'string' && ID.test(body.selected));
      if (Object.keys(body).some((k) => !keys.includes(k)) || (rawCv !== 'H' && rawCv !== 'V') || typeof body.active !== 'boolean' || !validSelected) {
        json(res, 400, { error: 'bad-params' }); return true;
      }
      if (body.active && !on()) { json(res, 404, { error: 'elements-off' }); return true; }
      const nextSelected = body.active ? (body.selected === undefined ? modeState[rawCv].selected : (body.selected || null)) : null;
      modeState[rawCv] = { active: body.active, selected: nextSelected };
      const r = await syncPreviewBoxes(rawCv, { includeSelected: !body.active || body.selected !== undefined });
      const boxes = body.active ? elementPixelBoxes(store.read(), rawCv, canvasSizesNow(), catalogue) : [];
      json(res, 200, { ok: true, canvas: rawCv, active: body.active, selected: body.active ? (r?.elementId ?? nextSelected ?? null) : null, boxes });
      return true;
    }
    if (!on()) { json(res, 404, { error: 'elements-off' }); return true; }
    if (!isPlain(body)) { json(res, 400, { error: 'bad-params' }); return true; }
    if (route === '/ui/api/elements/add') {
      const keys = ['function', 'preset', 'canvases', 'name', 'overrides', 'group'];
      if (Object.keys(body).some((k) => !keys.includes(k)) || typeof body.function !== 'string' || typeof body.preset !== 'string'
        || !Array.isArray(body.canvases) || body.canvases.length > 2 || ('overrides' in body && !isPlain(body.overrides))
        || ('name' in body && typeof body.name !== 'string')) { json(res, 400, { error: 'bad-params' }); return true; }
      if (JSON.stringify(body.overrides ?? {}).length > 4000) { json(res, 400, { error: 'bad-params' }); return true; }
      const r = await serial(() => store.add(body));
      if (r.error) { json(res, 409, { error: r.error, ...(r.problems ? { problems: r.problems } : {}) }); return true; }
      let layers = { added: 0 };
      if (opts.ensureLayers) {
        try { layers = await opts.ensureLayers(r.element.canvases); } catch (e) { layers = { added: 0, note: `The element is saved; its layer could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      }
      await syncActiveCanvases();
      json(res, 200, { ok: true, element: r.element, layers });
      return true;
    }
    if (route === '/ui/api/elements/tidy') {
      if (Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      const r = await serial(() => {
        const doc = store.read();
        const sizes = canvasSizesNow();
        const byId = new Map();
        const canvases = { H: 0, V: 0 };
        for (const cv of ['H', 'V']) {
          for (const m of tidyPlan(doc, cv, sizes, catalogue)) {
            const e = byId.get(m.id) ?? { elementId: m.id, before: {}, after: {} };
            e.before[cv] = m.before;
            e.after[cv] = m.after;
            byId.set(m.id, e);
            canvases[cv] += 1;
          }
        }
        if (!byId.size) return { error: 'nothing-to-tidy' };
        const done = [];
        for (const e of byId.values()) {
          const u = store.update(e.elementId, { placements: e.after });
          if (u.error) {
            // all or nothing: put back what this click already moved
            for (const d of done) store.update(d.elementId, { placements: d.before });
            return { error: u.error };
          }
          e.name = u.element.name || u.element.id;
          done.push(e);
        }
        return { ok: true, items: done, canvases };
      });
      if (r.error) { json(res, 409, { error: r.error }); return true; }
      if (opts.onPlacementBatch) {
        opts.onPlacementBatch({ label: 'Tidy elements', items: r.items.map((e) => ({ elementId: e.elementId, before: { placements: e.before }, after: { placements: e.after } })) });
      }
      await syncActiveCanvases();
      json(res, 200, { ok: true, moved: r.items.length, canvases: r.canvases });
      return true;
    }
    if (route === '/ui/api/elements/remove-copies') {
      if (Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      const r = await serial(() => {
        const doc = store.read();
        const copies = findCopies(doc, catalogue);
        if (!copies.length) return { error: 'no-copies' };
        const ids = new Set(copies.map((c) => c.id));
        const removed = [];
        doc.elements.forEach((element, index) => { if (ids.has(element.id)) removed.push({ element: structuredClone(element), index }); });
        store.removeMany([...ids]);
        return { ok: true, removed };
      });
      if (r.error) { json(res, 409, { error: r.error }); return true; }
      const counters = r.removed.filter((x) => x.element.function === 'element-counter-row').length;
      if (opts.onElementsRemoved) {
        const n = r.removed.length;
        opts.onElementsRemoved({ label: `Remove ${n} cop${n === 1 ? 'y' : 'ies'}`, removed: r.removed });
      }
      await syncActiveCanvases();
      json(res, 200, { ok: true, removed: r.removed.length, counters });
      return true;
    }
    if (route === '/ui/api/elements/import-image') {
      if (Object.keys(body).some((k) => k !== 'rel') || typeof body.rel !== 'string' || body.rel.length > 260 || !opts.assetsDir) { json(res, 400, { error: 'bad-params' }); return true; }
      const hit = (opts.listAssets ?? listAssets)(opts.assetsDir).find((a) => a.rel === body.rel && a.kind === 'image');
      if (!hit) { json(res, 409, { error: 'unknown-asset' }); return true; }
      const r = importImage({ dataDir: opts.dataDir, src: path.join(opts.assetsDir, ...body.rel.split('/')) });
      if (r.error) { json(res, 409, { error: r.error }); return true; }
      json(res, 200, { ok: true, image: r.image });
      return true;
    }
    if (route === '/ui/api/elements/move-legacy') {
      if (Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      if (!opts.moveLegacy) { json(res, 404, { error: 'no-project' }); return true; }
      const r = await serial(() => opts.moveLegacy({ instances: store.read(), addInstances: (l) => store.addPlaced(l), undoInstances: (ids) => store.removeMany(ids) }));
      if (!r.error) await syncActiveCanvases();
      json(res, r.error ? 409 : 200, r);
      return true;
    }
    if (route === '/ui/api/elements/remove-layers') {
      if (Object.keys(body).some((k) => k !== 'canvases') || !Array.isArray(body.canvases) || !body.canvases.length || body.canvases.some((c) => c !== 'H' && c !== 'V')) { json(res, 400, { error: 'bad-params' }); return true; }
      const empty = emptyCanvases(store.read(), body.canvases);
      if (!empty.length) { json(res, 409, { error: 'not-empty' }); return true; }
      let layers = { removed: 0 };
      if (opts.removeLayers) {
        try { layers = await opts.removeLayers(empty); } catch (e) { layers = { removed: 0, note: `The layer could not be removed (${String(e?.message ?? e).slice(0, 120)}).` }; }
      }
      json(res, 200, { ok: true, layers });
      return true;
    }
    if (route === '/ui/api/elements/clear') {
      if (Object.keys(body).some((k) => k !== 'removeLayers') || ('removeLayers' in body && typeof body.removeLayers !== 'boolean')) {
        json(res, 400, { error: 'bad-params' }); return true;
      }
      const r = await serial(() => store.clear());
      let layers;
      if (r.emptyCanvases.length && body.removeLayers === true && opts.removeLayers) {
        try { layers = await opts.removeLayers(r.emptyCanvases); } catch (e) { layers = { removed: 0, note: `All elements removed; empty layers could not be removed (${String(e?.message ?? e).slice(0, 120)}).` }; }
      } else if (r.emptyCanvases.length) {
        layers = { removed: 0, note: `Removed ${r.removed} element${r.removed === 1 ? '' : 's'}. No elements left on ${r.emptyCanvases.join(' and ')}.` };
      }
      await syncActiveCanvases();
      json(res, 200, { ...r, ...(layers ? { layers } : {}) });
      return true;
    }
    if (typeof body.id !== 'string' || !ID.test(body.id)) { json(res, 400, { error: 'bad-params' }); return true; }
    if (route === '/ui/api/elements/update') {
      const keys = ['id', 'preset', 'overrides', 'group', 'canvases', 'name', 'placements'];
      if (Object.keys(body).some((k) => !keys.includes(k)) || ('preset' in body && typeof body.preset !== 'string') || ('overrides' in body && !isPlain(body.overrides))
        || ('group' in body && typeof body.group !== 'string') || ('canvases' in body && (!Array.isArray(body.canvases) || body.canvases.length > 2))
        || ('name' in body && typeof body.name !== 'string') || ('placements' in body && !isPlain(body.placements))
        || JSON.stringify(body.overrides ?? {}).length > 4000 || JSON.stringify(body.placements ?? {}).length > 1000) { json(res, 400, { error: 'bad-params' }); return true; }
      const { id, ...change } = body;
      const r = await serial(() => {
        const before = store.read().elements.find((e) => e.id === id);
        const out = store.update(id, change);
        return out.error ? out : {
          ...out,
          beforePlacements: before ? structuredClone(before.placements) : null,
          added: before ? out.element.canvases.filter((c) => !before.canvases.includes(c)) : [],
        };
      });
      if (r.error) { json(res, r.error === 'unknown-element' ? 404 : 409, { error: r.error, ...(r.problems ? { problems: r.problems } : {}) }); return true; }
      let layers;
      if (r.added.length && opts.ensureLayers) {
        try { layers = await opts.ensureLayers(r.added); } catch (e) { layers = { added: 0, note: `Saved; its layer could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      }
      if (change.placements && r.beforePlacements && opts.onPlacementEdit) {
        opts.onPlacementEdit({ element: r.element, beforePlacements: r.beforePlacements, changedCanvases: Object.keys(change.placements) });
      }
      await syncActiveCanvases();
      json(res, 200, { ok: true, element: r.element, ...(layers ? { layers } : {}) });
      return true;
    }
    if (route === '/ui/api/elements/remove') {
      if ('removeLayers' in body && typeof body.removeLayers !== 'boolean') { json(res, 400, { error: 'bad-params' }); return true; }
      const r = await serial(() => {
        const before = store.read().elements.find((e) => e.id === body.id);
        const out = store.remove(body.id);
        return out.error ? out : { ok: true, emptyCanvases: emptyCanvases(store.read(), before.canvases) };
      });
      if (r.error) { json(res, 404, { error: r.error }); return true; }
      let layers;
      if (r.emptyCanvases.length && body.removeLayers === true && opts.removeLayers) {
        try { layers = await opts.removeLayers(r.emptyCanvases); } catch (e) { layers = { removed: 0, note: `The element is removed; its empty layer could not be removed (${String(e?.message ?? e).slice(0, 120)}).` }; }
      } else if (r.emptyCanvases.length) {
        layers = { removed: 0, note: `No elements left on ${r.emptyCanvases.join(' and ')}. The empty Elements layer stays in the scene; click Remove layer to take it out.` };
      }
      await syncActiveCanvases();
      json(res, 200, { ...r, ...(layers ? { layers } : {}) });
      return true;
    }
    const r = await serial(() => store.setEnabled(body.id, body.on === true));
    if (r.error) { json(res, 404, { error: r.error }); return true; }
    await syncActiveCanvases();
    json(res, 200, { ok: true, element: r.element });
    return true;
  }
  return { handle, store, syncPreviewBoxes, clearPreviewMode, applyPreviewPlacement, applyStoredPlacement, applyStoredPlacements, restoreElements, removeElements, modeState: () => structuredClone(modeState) };
}

/** { H, V } live-preview URLs of the element page (preview=1: plain notes for missing counts) from overlay.status
 *  ports; null when the overlay server is not running. Only 127.0.0.1. */
export function previewUrlsFor(ports) {
  const p = ports?.staticPort;
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  const u = (c) => `http://127.0.0.1:${p}/overlays/ujwalam-elements/index.html?canvas=${c}&preview=1`;
  return { H: u('h'), V: u('v') };
}

/** The project side of add / remove (D240 rules: refused while live, live checked again right before the save; every
 *  scene change is named in the note). deps: { projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId }. */
export function projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId, backup }) {
  const notLive = async () => { try { const hs = await host.call('host.status', {}); return hs ? hs.live === false : null; } catch { return null; } };
  return {
  // E6: what the move would change (read only, also while live)
  movePlan: (async (instances) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { error: 'no-project-file' };
    try { return planLegacyMove(loadProject(file).project, instances); } catch { return { error: 'project-unreadable' }; }
  }),
  // E6: the click on Move. Backup first, then the instances, then the project; a failure after the instances undoes them.
  moveLegacy: (async ({ instances, addInstances, undoInstances }) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { error: 'no-project-file' };
    const ok = await notLive();
    if (ok !== true) return { error: ok === null ? 'host-unavailable' : 'live-locked' };
    projectSync.reload();
    let doc;
    try { doc = loadProject(file).project; } catch { return { error: 'project-unreadable' }; }
    const r = moveLegacyLayers(doc, newId, instances);
    if (r.error) return { error: r.error };
    if (!validateProject(r.project).ok) return { error: 'invalid' };
    let copy = null;
    try { copy = backup ? backup(file, 'before-elements-move') : null; } catch { return { error: 'backup-failed' }; }
    let made = [];
    if (r.elements.length) {
      const a = addInstances(r.elements);
      if (a.error) return { error: a.error };
      made = a.elements.map((e) => e.id);
    }
    const ok2 = await notLive();
    if (ok2 !== true) { if (made.length) undoInstances(made); return { error: ok2 === null ? 'host-unavailable' : 'live-locked' }; }
    try { saveProject(file, r.project); } catch { if (made.length) undoInstances(made); return { error: 'save-failed' }; }
    projectSync.reload();
    let later = 0;
    // live may have started during the save: the host scenes are then left alone; the file applies at the next start
    if (await notLive() === true) {
      for (const x of r.removed) await host.call('layers.remove', { scene: x.scene, layer: x.layer }).catch(() => { later += 1; });
      for (const x of r.added) {
        try { await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: x.scene, layer: x.layer })); } catch { later += 1; }
      }
    } else later = r.removed.length + r.added.length;
    return { ok: true, sentence: r.sentence, removed: r.removed.length, added: r.added.length, elements: made.length, browser: r.browser,
      skipped: r.skipped, ...(copy ? { backup: path.basename(copy) } : {}), ...(later ? { note: 'Saved. Some layers change in the studio after the next start.' } : {}) };
  }),
  // page (optional, D493): another of our own full-canvas pages (ensurePageLayers), else the element page.
  // sceneId (optional, D535): that scene of the project instead of the active one (the chat layer's scene ticks)
  ensureLayers: (async (canvases, page = ELEMENTS_PAGE, sceneId = null) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { added: 0, note: 'Saved. No project is open, so its layer is added when one is.' };
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    if (!hs) return { added: 0, note: 'Saved. The studio engine is not running; its layer is added on the next add.' };
    if (hs.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
    projectSync.reload();
    const doc = loadProject(file).project;
    const sid = typeof sceneId === 'string' && sceneId ? sceneId : doc.activeScene;
    const r = ensurePageLayers(doc, sid, canvases, newId, page);
    if (r.error) return { added: 0, note: `Saved. Its layer could not be added (${r.error}).` };
    const sceneName = doc.scenes.find((s) => s.id === sid)?.name ?? 'the active scene';
    // Find already-in-project page layers for the asked canvases so a transient host addFromProject failure is reconciled
    // on the next add instead of deadlocking because .project.json already has the layer ID.
    const toPush = [...r.added];
    const addedIds = new Set(r.added.map((l) => l.id));
    const projScene = r.project.scenes.find((s) => s.id === sid);
    const ov = (r.project.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === page.rel);
    if (projScene && ov) {
      for (const c of canvases.map((x) => String(x).toLowerCase())) {
        const q = elementsQuery(c);
        const existing = projScene.layers.find((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === q);
        if (!existing || addedIds.has(existing.id)) continue;
        let listed = null;
        try { listed = await host.call('layers.list', { scene: sid, canvas: c }); } catch { listed = null; }
        if (Array.isArray(listed?.layers) && !listed.layers.some((x) => x.id === existing.id)) toPush.push(existing);
      }
    }
    if (!r.added.length && !toPush.length) return { added: 0 };
    if (r.added.length) {
      if (!validateProject(r.project).ok) return { added: 0, note: 'Saved. Its layer could not be added (project check).' };
      // live may have started since the first check: scenes never change while live (D240)
      let hs2 = null;
      try { hs2 = await host.call('host.status', {}); } catch { hs2 = null; }
      if (!hs2 || hs2.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
      saveProject(file, r.project);
      projectSync.reload();
    } else {
      // Reconciling into the running host only: re-check live right before mutating host layers.
      let hs2 = null;
      try { hs2 = await host.call('host.status', {}); } catch { hs2 = null; }
      if (!hs2 || hs2.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
    }
    let later = 0;
    let lastErr = '';
    const pushed = [];
    for (const l of toPush) {
      try {
        await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: sid, layer: l.id }));
        pushed.push(l);
      } catch (e) {
        later += 1;
        lastErr = String(e?.message ?? e).slice(0, 100);
      }
    }
    const named = r.added.length ? r.added : pushed;
    if (!named.length) {
      return { added: 0, note: `Saved. Layer ${toPush.map((l) => l.name).join(' and ')} could not be added to the running studio${lastErr ? ` (${lastErr})` : ''}.` };
    }
    const names = named.map((l) => l.name).join(' and ');
    return { added: named.length, scene: sceneName, layerNames: named.map((l) => l.name),
      note: `Added layer ${names} to scene ${sceneName}.${later ? ` It could not be loaded right now${lastErr ? ` (${lastErr})` : ''}; it shows after the next start or add.` : ''}` };
  }),
  removeLayers: (async (canvases) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { removed: 0, note: 'No project is open.' };
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    if (!hs || hs.live !== false) return { removed: 0, note: hs ? 'Scenes do not change while live: remove the layer after the stream.' : 'The studio engine is not running.' };
    projectSync.reload();
    const doc = loadProject(file).project;
    const r = removeElementsLayers(doc, doc.activeScene, canvases);
    if (r.error || !r.removed.length) return { removed: 0 };
    if (!validateProject(r.project).ok) return { removed: 0, note: 'The layer could not be removed (project check).' };
    saveProject(file, r.project);
    projectSync.reload();
    for (const l of r.removed) await host.call('layers.remove', { scene: doc.activeScene, layer: l.id }).catch(() => {});
    const sceneName = doc.scenes.find((s) => s.id === doc.activeScene)?.name ?? 'the active scene';
    return { removed: r.removed.length, note: `Removed layer ${r.removed.map((l) => l.name).join(' and ')} from scene ${sceneName}.` };
  }),
  };
}
