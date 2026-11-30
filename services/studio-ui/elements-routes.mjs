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
//   POST /ui/api/elements/import-image { rel } -> { ok, image }: rel must be an image the assets listing offers right now;
//                                  the file is COPIED into <data>/elements/images (the original is never moved)
// Each action runs on its own click (D332). The instance goes into <data>/elements/instances.json; the element shows on
// the shared element page of each canvas it is on. When the active scene has no element layer for a canvas yet,
// opts.ensureLayers(canvases) adds it ("Elements H" / "Elements V"); refused while live (the instance is still saved and
// the note says the layer comes after the stream).
import path from 'node:path';
import { ELEMENTS_FLAG, catalogueView, createInstanceStore, emptyCanvases, ensureElementsLayers, importImage, listImages, loadCatalogue, readProfileHandles, removeElementsLayers } from '../elements/index.mjs';
import { listAssets } from './assets.mjs';

const ROUTES = new Set(['/ui/api/elements', '/ui/api/elements/add', '/ui/api/elements/remove', '/ui/api/elements/enable', '/ui/api/elements/import-image']);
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
      json(res, 200, { on: on(), catalogue: catalogueView(catalogue), elements: store.read().elements, handles: Object.keys(handles()), images: [...listImages(opts.dataDir)] });
      return true;
    }
    if (method !== 'POST' || route === '/ui/api/elements') { json(res, 405, { error: 'method' }); return true; }
    if (!on()) { json(res, 404, { error: 'elements-off' }); return true; }
    if (!isPlain(body)) { json(res, 400, { error: 'bad-params' }); return true; }
    if (route === '/ui/api/elements/add') {
      const keys = ['function', 'preset', 'canvases', 'name', 'overrides'];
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
    if (typeof body.id !== 'string' || !ID.test(body.id)) { json(res, 400, { error: 'bad-params' }); return true; }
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

/** The project side of add / remove (D240 rules: refused while live, live checked again right before the save; every
 *  scene change is named in the note). deps: { projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId }. */
export function projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId }) {
  return {
  ensureLayers: (async (canvases) => {
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return { added: 0, note: 'Saved. No project is open, so its layer is added when one is.' };
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    if (!hs) return { added: 0, note: 'Saved. The studio engine is not running; its layer is added on the next add.' };
    if (hs.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
    projectSync.reload();
    const doc = loadProject(file).project;
    const r = ensureElementsLayers(doc, doc.activeScene, canvases, newId);
    if (r.error) return { added: 0, note: `Saved. Its layer could not be added (${r.error}).` };
    if (!r.added.length) return { added: 0 };
    if (!validateProject(r.project).ok) return { added: 0, note: 'Saved. Its layer could not be added (project check).' };
    // live may have started since the first check: scenes never change while live (D240)
    let hs2 = null;
    try { hs2 = await host.call('host.status', {}); } catch { hs2 = null; }
    if (!hs2 || hs2.live !== false) return { added: 0, note: 'Saved. Its layer is added after the stream: scenes do not change while live.' };
    saveProject(file, r.project);
    projectSync.reload();
    let later = 0;
    for (const l of r.added) {
      try { await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: doc.activeScene, layer: l.id })); } catch { later += 1; }
    }
    const sceneName = doc.scenes.find((s) => s.id === doc.activeScene)?.name ?? 'the active scene';
    const names = r.added.map((l) => l.name).join(' and ');
    return { added: r.added.length, scene: sceneName, layerNames: r.added.map((l) => l.name),
      note: `Added layer ${names} to scene ${sceneName}.${later ? ' It shows after the next start.' : ''}` };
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
