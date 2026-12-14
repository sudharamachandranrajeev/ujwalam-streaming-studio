// SPDX-License-Identifier: GPL-3.0-or-later
// CODM lucky draw (D526) in the studio: Settings > Chat. POSTs pass the studio server's Origin + CSRF checks first.
//   GET  /ui/api/lucky-draw            -> { canvases: { H: bool, V: bool } }: whether the active scene has the Lucky
//                                         Draw layer of each canvas (false when no project is open)
//   POST /ui/api/lucky-draw/add-layers {} -> { ok, added, note? }: the click on "Add lucky draw to this scene" puts one
//                                         full-canvas browser layer per canvas ("Lucky Draw H", "Lucky Draw V") on top of
//                                         the active scene (the element layer flow: refused while live, the note says so)
// The switches are feature settings (data/flags.json lucky-draw, lucky-draw-youtube, -twitch, -kick, page chat).
import { elementsQuery } from '../elements/index.mjs';

export const LUCKY_DRAW_OVERLAY = 'ujwalam-lucky-draw/index.html';
export const LUCKY_DRAW_PAGE = Object.freeze({ rel: LUCKY_DRAW_OVERLAY, overlay: 'Lucky Draw', layer: 'Lucky Draw', kind: 'lucky-draw' });

/** Which canvases of the active scene already have the Lucky Draw layer. */
export function luckyDrawLayers(doc) {
  const out = { H: false, V: false };
  const scene = doc?.scenes?.find?.((s) => s.id === doc.activeScene);
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === LUCKY_DRAW_OVERLAY);
  if (!scene || !ov) return out;
  for (const c of ['H', 'V']) out[c] = scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === elementsQuery(c));
  return out;
}

/** opts: { ensureLayers(canvases, page) (projectLayerOps), projectSync, loadProject } */
export function createLuckyDrawRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  async function handle(method, route, body, res) {
    if (method === 'GET' && route === '/ui/api/lucky-draw') {
      let canvases = { H: false, V: false };
      try {
        const file = opts.projectSync?.status?.().file;
        if (typeof file === 'string') canvases = luckyDrawLayers(opts.loadProject(file).project);
      } catch { /* no project: none */ }
      json(res, 200, { canvases });
      return true;
    }
    if (method === 'POST' && route === '/ui/api/lucky-draw/add-layers') {
      let r;
      try { r = await opts.ensureLayers(['H', 'V'], LUCKY_DRAW_PAGE); } catch (e) { r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      json(res, 200, { ok: true, added: r.added ?? 0, ...(r.note ? { note: r.note } : r.added ? {} : { note: 'This scene already has the lucky draw layers.' }) });
      return true;
    }
    return false;
  }
  return { handle };
}
