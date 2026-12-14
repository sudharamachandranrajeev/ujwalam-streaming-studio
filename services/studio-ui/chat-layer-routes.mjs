// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Chat layer (D535, user request 2026-12-14): the live chat list on stream as a layer, its style and options.
// POSTs pass the studio server's Origin + CSRF checks first. The values live in the looks store (services/looks/
// chat-layer.mjs); the page reads them every few seconds, so a change shows at once, also while live (D332).
//   GET  /ui/api/chat-layer                 -> { styles, controls, values, defaults, overridden, places, scenes }
//        scenes: the open project's scenes [{ id, name, active, suggested, has: { H, V } }] ([] when no project is open)
//   POST /ui/api/chat-layer/save { params } -> the same view; 400 bad-params { problems } (nothing saved)
//   POST /ui/api/chat-layer/reset {}        -> the same view, back to the shipped values
//   POST /ui/api/chat-layer/add-layers { scenes: [id] } -> { ok, added, notes: [text] }: "Chat H" and "Chat V" at their
//        default places on each ticked scene (the element layer flow: refused while live, the note says so)
//   GET  /ui/api/chat-layer/preview?canvas=h|v&style=<id> -> { url }: the page with placeholder chat (demo=1) on the
//        overlay server the studio started, for the browser (Api.openOverlayPreview); 409 no-overlay. Read only.
import { readLooks, writeLooks } from '../looks/overrides.mjs';
import { chatLayerPage, chatLayerProblems, chatLayerScenes, chatLayerValues, loadChatLayer, withChatLayer, withoutChatLayer } from '../looks/chat-layer.mjs';

export const CHAT_LAYER_ROUTE = '/ui/api/chat-layer';
const MAX_SCENES = 32;
// the same rules as the studio bridge's openOverlayPreview (D527) and ui/api/overlay-preview
const PREVIEW_PATH_RE = /^\/overlays\/ujwalam-[a-z0-9-]{1,40}\/index\.html$/;
const PREVIEW_QUERY_RE = /^(?:[A-Za-z0-9_=&.,-]|%[0-9A-Fa-f]{2})*$/;

const TEXT = Object.freeze({
  'bad-params': 'Those settings are not allowed.',
  'bad-scenes': 'Tick at least one scene of the open project.',
  'no-overlay': 'The preview needs the studio engine running (it starts the overlay pages).',
  'save-failed': 'The settings could not be saved.',
});

/** The browser address of the chat page with placeholder chat, or null (no overlay server, or a bad style). */
export function chatPreviewUrl(ports, m, canvas, style) {
  const p = ports?.staticPort;
  if (!Number.isInteger(p) || p < 1 || p > 65535 || (canvas !== 'h' && canvas !== 'v')) return null;
  if (style !== undefined && style !== null && !m.styles.some((s) => s.id === style)) return null;
  const pathname = `/overlays/${m.overlay}`;
  const query = `canvas=${canvas}${style ? `&style=${style}` : ''}&demo=1`;
  if (!PREVIEW_PATH_RE.test(pathname) || !PREVIEW_QUERY_RE.test(query)) return null;
  return `http://127.0.0.1:${p}${pathname}?${query}`;
}

/** opts: { dataDir, ensureLayers(canvases, page, sceneId) (projectLayerOps), projectSync, loadProject,
 *  ports: async () => overlay.status | null, model? } */
export function createChatLayerRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: TEXT[e], ...extra });
  let model = opts.model ?? null;
  const m = () => (model ??= loadChatLayer());

  function project() {
    try {
      const file = opts.projectSync?.status?.().file;
      return typeof file === 'string' ? opts.loadProject(file).project : null;
    } catch { return null; }
  }
  function view(looks = readLooks(opts.dataDir)) {
    const mm = m();
    const { values, overridden } = chatLayerValues(looks, mm);
    const doc = project();
    return { styles: mm.styles, controls: mm.controls, values, defaults: mm.defaults, overridden, places: mm.places,
      scenes: doc ? chatLayerScenes(doc, mm) : [] };
  }

  /** true when the route was handled. query: URLSearchParams (GET). */
  async function handle(method, route, body, res, query = new URLSearchParams()) {
    if (!route.startsWith(CHAT_LAYER_ROUTE)) return false;
    if (method === 'GET' && route === CHAT_LAYER_ROUTE) { json(res, 200, view()); return true; }
    if (method === 'GET' && route === `${CHAT_LAYER_ROUTE}/preview`) {
      const cv = query.get('canvas') ?? 'h', style = query.get('style');
      if ((cv !== 'h' && cv !== 'v') || (style !== null && !m().styles.some((s) => s.id === style))) { err(res, 400, 'bad-params'); return true; }
      let ports = null;
      try { ports = await opts.ports?.(); } catch { ports = null; }
      const url = chatPreviewUrl(ports, m(), cv, style);
      if (!url) { err(res, 409, 'no-overlay'); return true; }
      json(res, 200, { url });
      return true;
    }
    if (method !== 'POST') return false;
    if (route === `${CHAT_LAYER_ROUTE}/save`) {
      const params = body?.params;
      const problems = chatLayerProblems(params, m());
      if (problems.length) { err(res, 400, 'bad-params', { problems }); return true; }
      try { writeLooks(opts.dataDir, withChatLayer(readLooks(opts.dataDir), m(), params)); } catch { err(res, 500, 'save-failed'); return true; }
      json(res, 200, view());
      return true;
    }
    if (route === `${CHAT_LAYER_ROUTE}/reset`) {
      try { writeLooks(opts.dataDir, withoutChatLayer(readLooks(opts.dataDir), m())); } catch { err(res, 500, 'save-failed'); return true; }
      json(res, 200, view());
      return true;
    }
    if (route === `${CHAT_LAYER_ROUTE}/add-layers`) {
      const asked = body?.scenes;
      const doc = project();
      const known = new Set((doc?.scenes ?? []).map((s) => s.id));
      if (!Array.isArray(asked) || !asked.length || asked.length > MAX_SCENES || !asked.every((id) => typeof id === 'string' && id.length <= 80 && known.has(id))) {
        err(res, 400, 'bad-scenes');
        return true;
      }
      let added = 0;
      const notes = [];
      for (const id of [...new Set(asked)]) {
        let r;
        try { r = await opts.ensureLayers(['H', 'V'], chatLayerPage(m()), id); } catch (e) { r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
        added += r.added ?? 0;
        const name = doc.scenes.find((s) => s.id === id)?.name ?? id;
        notes.push(r.note ?? (r.added ? `Added to ${name}.` : `Scene ${name} already has the chat layer.`));
      }
      json(res, 200, { ok: true, added, notes, ...view() });
      return true;
    }
    return false;
  }
  return { handle };
}
