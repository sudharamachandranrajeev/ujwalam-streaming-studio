// SPDX-License-Identifier: GPL-3.0-or-later
// Element library routes (D463, phase 6f E1). Studio UI server; POSTs pass its Origin + CSRF checks first.
//   GET  /ui/api/elements          -> { on, catalogue: [{ id, name, ready, presets: [{ id, name }] }], elements: [...],
//                                       handles: [platform] (which platforms have a handle; never the handle itself) }
//   POST /ui/api/elements/add      { function, preset, canvases: ['H'|'V', ...], name?, overrides? }
//                                  -> { ok, element, layers: { added: n, note? } }
//   POST /ui/api/elements/remove   { id } -> { ok }
//   POST /ui/api/elements/enable   { id, on } -> { ok, element }
// Each action runs on its own click (D332). The instance goes into <data>/elements/instances.json; the element shows on
// the shared element page of each canvas it is on. When the active scene has no element layer for a canvas yet,
// opts.ensureLayers(canvases) adds it ("Elements H" / "Elements V"); refused while live (the instance is still saved and
// the note says the layer comes after the stream).
import { ELEMENTS_FLAG, catalogueView, createInstanceStore, loadCatalogue, readProfileHandles } from '../elements/index.mjs';

const ROUTES = new Set(['/ui/api/elements', '/ui/api/elements/add', '/ui/api/elements/remove', '/ui/api/elements/enable']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^el-[a-z0-9]{4,16}$/;

/** opts: { dataDir, flags?, catalogue?, handles?: () => object, ensureLayers?: async (canvases) => { added, note? } } */
export function createElementsRoutes(opts) {
  const catalogue = opts.catalogue ?? loadCatalogue();
  const store = createInstanceStore({ dataDir: opts.dataDir, catalogue });
  const handles = opts.handles ?? (() => readProfileHandles());
  const on = () => { try { return opts.flags ? opts.flags.isOn(ELEMENTS_FLAG) === true : true; } catch { return false; } };

  async function handle(method, route, body, res, json) {
    if (!ROUTES.has(route)) return false;
    if (method === 'GET' && route === '/ui/api/elements') {
      json(res, 200, { on: on(), catalogue: catalogueView(catalogue), elements: store.read().elements, handles: Object.keys(handles()) });
      return true;
    }
    if (method !== 'POST' || route === '/ui/api/elements') { json(res, 405, { error: 'method' }); return true; }
    if (!isPlain(body)) { json(res, 400, { error: 'bad-params' }); return true; }
    if (route === '/ui/api/elements/add') {
      const keys = ['function', 'preset', 'canvases', 'name', 'overrides'];
      if (Object.keys(body).some((k) => !keys.includes(k)) || typeof body.function !== 'string' || typeof body.preset !== 'string'
        || !Array.isArray(body.canvases) || body.canvases.length > 2 || ('overrides' in body && !isPlain(body.overrides))
        || ('name' in body && typeof body.name !== 'string')) { json(res, 400, { error: 'bad-params' }); return true; }
      if (JSON.stringify(body.overrides ?? {}).length > 4000) { json(res, 400, { error: 'bad-params' }); return true; }
      const r = store.add(body);
      if (r.error) { json(res, 409, { error: r.error, ...(r.problems ? { problems: r.problems } : {}) }); return true; }
      let layers = { added: 0 };
      if (opts.ensureLayers) {
        try { layers = await opts.ensureLayers(r.element.canvases); } catch (e) { layers = { added: 0, note: `The element is saved; its layer could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      }
      json(res, 200, { ok: true, element: r.element, layers });
      return true;
    }
    if (typeof body.id !== 'string' || !ID.test(body.id)) { json(res, 400, { error: 'bad-params' }); return true; }
    const r = route === '/ui/api/elements/remove' ? store.remove(body.id) : store.setEnabled(body.id, body.on === true);
    if (r.error) { json(res, 404, { error: r.error }); return true; }
    json(res, 200, { ok: true, ...(r.element ? { element: r.element } : {}) });
    return true;
  }
  return { handle, store };
}
