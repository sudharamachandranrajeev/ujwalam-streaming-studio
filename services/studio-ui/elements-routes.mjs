// SPDX-License-Identifier: GPL-3.0-or-later
// Element library routes (D463, phase 6f E1). Studio UI server; POSTs pass its Origin + CSRF checks first.
//   GET  /ui/api/elements          -> { on, catalogue: [{ id, name, ready, presets: [{ id, name }] }], elements: [...],
//                                       handles: [platform] (which platforms have a handle; never the handle itself) }
//   POST /ui/api/elements/add      { function, preset, canvases: ['H'|'V', ...], name?, overrides? }
//                                  -> { ok, element, layers: { added: n, note? } }
//   POST /ui/api/elements/remove   { id, removeLayers? } -> { ok, emptyCanvases: ['H'|'V'], layers? }: when the last element of a
//                                  canvas goes, its empty element layer stays unless the click asked removeLayers: true
// Every POST answers 404 { error: 'elements-off' } while flag `elements` is off. Writes to instances.json run one at a
// time (an in-process queue), so two clicks never lose an element.
//   POST /ui/api/elements/enable   { id, on } -> { ok, element }
//   POST /ui/api/elements/update   { id, preset?, overrides?, group?, canvases?, name? } -> { ok, element, layers? } (E4 panel's
//                                  Save; a canvas newly added gets its element layer as on add)
//   POST /ui/api/elements/remove-layers { canvases } -> { ok, layers }: the click on Remove layer; only canvases with no
//                                  element left are touched
//   GET also gives assetImages (image files the assets listing offers, to import) and previewUrls { H, V } (the element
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
import { ELEMENTS_FLAG, ELEMENTS_PAGE, catalogueView, createInstanceStore, elementsQuery, emptyCanvases, ensurePageLayers, importImage, listImages, loadCatalogue, readProfileHandles, removeElementsLayers } from '../elements/index.mjs';
import { planLegacyMove, moveLegacyLayers } from '../elements/migrate.mjs';
import { listAssets } from './assets.mjs';

const ROUTES = new Set(['/ui/api/elements', '/ui/api/elements/add', '/ui/api/elements/remove', '/ui/api/elements/enable', '/ui/api/elements/import-image',
  '/ui/api/elements/update', '/ui/api/elements/remove-layers', '/ui/api/elements/move-plan', '/ui/api/elements/move-legacy']);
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

  async function handle(method, route, body, res, json) {
    if (!ROUTES.has(route)) return false;
    if (method === 'GET' && route === '/ui/api/elements') {
      let assetImages = [];
      try { assetImages = opts.assetsDir ? (opts.listAssets ?? listAssets)(opts.assetsDir).filter((a) => a.kind === 'image').map((a) => a.rel).slice(0, 500) : []; } catch { assetImages = []; }
      let previewUrls = null;
      try { previewUrls = opts.overlayPorts ? previewUrlsFor(await opts.overlayPorts()) : null; } catch { previewUrls = null; }
      json(res, 200, { on: on(), catalogue: catalogueView(catalogue), elements: store.read().elements, handles: Object.keys(handles()), images: [...listImages(opts.dataDir)],
        assetImages, previewUrls });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/elements/move-plan') {
      if (!opts.movePlan) { json(res, 404, { error: 'no-project' }); return true; }
      const r = await opts.movePlan(store.read());
      json(res, r.error ? 409 : 200, r.error ? { error: r.error } : { sentence: r.sentence, scenes: r.scenes, skipped: r.skipped, elements: r.elements.length, browser: r.browser });
      return true;
    }
    if (method !== 'POST' || route === '/ui/api/elements' || route === '/ui/api/elements/move-plan') { json(res, 405, { error: 'method' }); return true; }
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
      json(res, 200, { ok: true, element: r.element, layers });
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
        return out.error ? out : { ...out, added: before ? out.element.canvases.filter((c) => !before.canvases.includes(c)) : [] };
      });
      if (r.error) { json(res, r.error === 'unknown-element' ? 404 : 409, { error: r.error, ...(r.problems ? { problems: r.problems } : {}) }); return true; }
      let layers;
      if (r.added.length && opts.ensureLayers) {
        try { layers = await opts.ensureLayers(r.added); } catch (e) { layers = { added: 0, note: `Saved; its layer could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      }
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
      json(res, 200, { ...r, ...(layers ? { layers } : {}) });
      return true;
    }
    const r = await serial(() => store.setEnabled(body.id, body.on === true));
    if (r.error) { json(res, 404, { error: r.error }); return true; }
    json(res, 200, { ok: true, element: r.element });
    return true;
  }
  return { handle, store };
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
  // page (optional, D493): another of our own full-canvas pages (ensurePageLayers), else the element page
  ensureLayers: (async (canvases, page = ELEMENTS_PAGE) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { added: 0, note: 'Saved. No project is open, so its layer is added when one is.' };
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    if (!hs) return { added: 0, note: 'Saved. The studio engine is not running; its layer is added on the next add.' };
    if (hs.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
    projectSync.reload();
    const doc = loadProject(file).project;
    const r = ensurePageLayers(doc, doc.activeScene, canvases, newId, page);
    if (r.error) return { added: 0, note: `Saved. Its layer could not be added (${r.error}).` };
    const sceneName = doc.scenes.find((s) => s.id === doc.activeScene)?.name ?? 'the active scene';
    // Find already-in-project page layers for the asked canvases so a transient host addFromProject failure is reconciled
    // on the next add instead of deadlocking because .project.json already has the layer ID.
    const toPush = [...r.added];
    const addedIds = new Set(r.added.map((l) => l.id));
    const projScene = r.project.scenes.find((s) => s.id === doc.activeScene);
    const ov = (r.project.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === page.rel);
    if (projScene && ov) {
      for (const c of canvases.map((x) => String(x).toLowerCase())) {
        const q = elementsQuery(c);
        const existing = projScene.layers.find((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === q);
        if (!existing || addedIds.has(existing.id)) continue;
        let listed = null;
        try { listed = await host.call('layers.list', { scene: doc.activeScene, canvas: c }); } catch { listed = null; }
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
        await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: doc.activeScene, layer: l.id }));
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
