// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Word Slam (D522) in the studio: Settings > Chat. POSTs pass the studio server's Origin + CSRF checks first.
//   GET  /ui/api/word-slam            -> { canvases: { H: bool, V: bool } }: whether the active scene has the Word Slam
//                                        layer of each canvas (false when no project is open)
//   POST /ui/api/word-slam/add-layers {} -> { ok, added, note? }: the click on "Add word slam to this scene" puts one
//                                        full-canvas browser layer per canvas ("Word Slam H", "Word Slam V") on top of
//                                        the active scene (the element layer flow: refused while live, the note says so)
// The switches are feature settings (data/flags.json chat-word-slam, chat-word-slam-sound, page chat).
import { elementsQuery } from '../elements/index.mjs';

export const WORD_SLAM_OVERLAY = 'ujwalam-word-slam/index.html';
export const WORD_SLAM_PAGE = Object.freeze({ rel: WORD_SLAM_OVERLAY, overlay: 'Word Slam', layer: 'Word Slam', kind: 'word-slam' });

/** Which canvases of the active scene already have the Word Slam layer. */
export function wordSlamLayers(doc) {
  const out = { H: false, V: false };
  const scene = doc?.scenes?.find?.((s) => s.id === doc.activeScene);
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === WORD_SLAM_OVERLAY);
  if (!scene || !ov) return out;
  for (const c of ['H', 'V']) out[c] = scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === elementsQuery(c));
  return out;
}

/** opts: { ensureLayers(canvases, page) (projectLayerOps), projectSync, loadProject } */
export function createWordSlamRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  async function handle(method, route, body, res) {
    if (method === 'GET' && route === '/ui/api/word-slam') {
      let canvases = { H: false, V: false };
      try {
        const file = opts.projectSync?.status?.().file;
        if (typeof file === 'string') canvases = wordSlamLayers(opts.loadProject(file).project);
      } catch { /* no project: none */ }
      json(res, 200, { canvases });
      return true;
    }
    if (method === 'POST' && route === '/ui/api/word-slam/add-layers') {
      let r;
      try { r = await opts.ensureLayers(['H', 'V'], WORD_SLAM_PAGE); } catch (e) { r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      json(res, 200, { ok: true, added: r.added ?? 0, ...(r.note ? { note: r.note } : r.added ? {} : { note: 'This scene already has the word slam layers.' }) });
      return true;
    }
    return false;
  }
  return { handle };
}
