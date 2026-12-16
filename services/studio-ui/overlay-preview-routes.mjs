// SPDX-License-Identifier: GPL-3.0-or-later
// Settings previews while the studio runs (user 2026-12-13, D527): the address of one overlay page that plays a look
// with the user's saved values, for the studio to open in the browser (Api.openOverlayPreview). The look previews of
// D517 render on a headless host that waits while the studio's engine runs; these pages run in the browser instead, on
// the overlay server the studio already started, so they work beside a running studio. Nothing is written; nothing goes
// on air (the browser is not a layer). Read only, so GET only.
//   GET /ui/api/overlay-preview?page=&id=&canvas=h|v -> { url }
//       page: game-effects | chat-effects | overlays | mission (id: a look or effect id on that page; game-effects also
//             takes a live effect key, e.g. kill-stinger) | theme (id: a stream theme id: the info panel in that theme)
//       404 unknown (no such item, or it has no page of its own: camera pops, elements, scene looks), 409 no-overlay
//       (the overlay server is not running: start the studio engine), 400 bad-params.
// The address is http://127.0.0.1:<static port>/overlays/ujwalam-<page>/index.html?<query>; the studio's bridge checks
// the same rules again before it opens anything (app/studio/src/qml_bridge.cpp openOverlayPreview).

export const OVERLAY_PREVIEW_ROUTE = '/ui/api/overlay-preview';
// the same rules as the bridge: the page folder, and the query's characters (%XX: a look's comma lists come encoded)
export const PREVIEW_PATH_RE = /^\/overlays\/ujwalam-[a-z0-9-]{1,40}\/index\.html$/;
export const PREVIEW_QUERY_RE = /^(?:[A-Za-z0-9_=&.,-]|%[0-9A-Fa-f]{2})*$/;
export const PREVIEW_QUERY_MAX = 8192;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const REL_RE = /^ujwalam-[a-z0-9-]{1,40}\/index\.html$/;

const OVERLAY_PREVIEW_TEXT = Object.freeze({
  'bad-params': 'That preview is not known.',
  unknown: 'This one has no page of its own to preview.',
  'no-overlay': 'The preview needs the studio engine running (it starts the overlay pages).',
});

/** The query on the other canvas: canvas=h|v and canvas=horizontal|vertical are swapped; without one, canvas= is added. */
export function onCanvas(query, cv) {
  const v = cv === 'v';
  const q = String(query ?? '');
  if (/(^|&)canvas=(horizontal|vertical)(&|$)/.test(q)) return q.replace(/(^|&)canvas=(horizontal|vertical)(?=&|$)/, `$1canvas=${v ? 'vertical' : 'horizontal'}`);
  if (/(^|&)canvas=[hv](&|$)/.test(q)) return q.replace(/(^|&)canvas=[hv](?=&|$)/, `$1canvas=${v ? 'v' : 'h'}`);
  return q ? `${q}&canvas=${v ? 'v' : 'h'}` : `canvas=${v ? 'v' : 'h'}`;
}

/** The browser address of a page link { rel, query } on canvas h|v, from the overlay server's ports; null when the
 *  overlay server is not running or the link breaks the bridge's rules. */
export function overlayPreviewUrl(ports, link, cv = 'h') {
  const p = ports?.staticPort;
  if (!Number.isInteger(p) || p < 1 || p > 65535 || !link || !REL_RE.test(link.rel)) return null;
  const query = onCanvas(link.query, cv);
  if (query.length > PREVIEW_QUERY_MAX || !PREVIEW_QUERY_RE.test(query)) return null;
  const pathname = `/overlays/${link.rel}`;
  if (!PREVIEW_PATH_RE.test(pathname)) return null;
  return `http://127.0.0.1:${p}${pathname}?${query}`;
}

/** opts: { ports: async () => overlay.status | null, links: { <page>: (page, id) => { rel, query } | null },
 *  themeIds: () => [id] (the stream themes the user can pick) } */
export function createOverlayPreviewRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e) => json(res, code, { error: e, text: OVERLAY_PREVIEW_TEXT[e] });

  function linkOf(page, id) {
    if (page === 'theme') return (opts.themeIds?.() ?? []).includes(id) ? { rel: 'ujwalam-panel/index.html', query: `canvas=h&theme=${id}` } : null;
    const f = opts.links?.[page];
    if (typeof f !== 'function') return null;
    try { return f(page, id) ?? null; } catch { return null; }
  }

  /** true when the route was handled. */
  async function handle(method, route, query, res) {
    if (route !== OVERLAY_PREVIEW_ROUTE || method !== 'GET') return false;
    const page = query.get('page'), id = query.get('id'), cv = query.get('canvas') ?? 'h';
    if (typeof page !== 'string' || !/^[a-z-]{1,40}$/.test(page) || typeof id !== 'string' || !ID_RE.test(id) || (cv !== 'h' && cv !== 'v')) { err(res, 400, 'bad-params'); return true; }
    const link = linkOf(page, id);
    if (!link) { err(res, 404, 'unknown'); return true; }
    let ports = null;
    try { ports = await opts.ports?.(); } catch { ports = null; }
    if (!Number.isInteger(ports?.staticPort)) { err(res, 409, 'no-overlay'); return true; }
    const url = overlayPreviewUrl(ports, link, cv);
    if (!url) { err(res, 404, 'unknown'); return true; }
    json(res, 200, { url });
    return true;
  }
  return { handle, linkOf };
}
