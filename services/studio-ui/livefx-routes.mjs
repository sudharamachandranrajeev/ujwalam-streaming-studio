// SPDX-License-Identifier: GPL-3.0-or-later
// Live game effects (D493) in the studio: Settings > Game effects. POSTs pass the studio server's Origin + CSRF checks first.
//   GET  /ui/api/livefx            -> { canvases: { H: bool, V: bool } }: whether the active scene has the Live FX layer
//                                     of each canvas (false when no project is open)
//   POST /ui/api/livefx/add-layers {} -> { ok, added, note? }: the click on "Add game effects to this scene" puts one
//                                     full-canvas browser layer per canvas ("Live FX H", "Live FX V") on top of the
//                                     active scene (the element layer flow: refused while live, the note says so)
// The switches themselves are feature settings (data/flags.json page livefx), saved with the other Settings changes.
import { elementsQuery } from '../elements/index.mjs';

export const LIVEFX_OVERLAY = 'ujwalam-live-fx/index.html';
export const LIVEFX_PAGE = Object.freeze({ rel: LIVEFX_OVERLAY, overlay: 'Live FX', layer: 'Live FX', kind: 'livefx' });

/** Which canvases of the active scene already have the Live FX layer. */
export function liveFxLayers(doc) {
  const out = { H: false, V: false };
  const scene = doc?.scenes?.find?.((s) => s.id === doc.activeScene);
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === LIVEFX_OVERLAY);
  if (!scene || !ov) return out;
  for (const c of ['H', 'V']) out[c] = scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === elementsQuery(c));
  return out;
}

/** opts: { ensureLayers(canvases, page) (projectLayerOps), projectSync, loadProject } */
export function createLiveFxRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  async function handle(method, route, body, res) {
    if (method === 'GET' && route === '/ui/api/livefx') {
      let canvases = { H: false, V: false };
      try {
        const file = opts.projectSync?.status?.().file;
        if (typeof file === 'string') canvases = liveFxLayers(opts.loadProject(file).project);
      } catch { /* no project: none */ }
      json(res, 200, { canvases });
      return true;
    }
    if (method === 'POST' && route === '/ui/api/livefx/add-layers') {
      let r;
      try { r = await opts.ensureLayers(['H', 'V'], LIVEFX_PAGE); } catch (e) { r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      json(res, 200, { ok: true, added: r.added ?? 0, ...(r.note ? { note: r.note } : r.added ? {} : { note: 'This scene already has the game effects layers.' }) });
      return true;
    }
    return false;
  }
  return { handle };
}
