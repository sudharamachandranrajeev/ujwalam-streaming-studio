// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Chat effect looks and Overlay and alert looks (D517 L3): routes. Models: services/looks/chat.mjs and
// services/looks/overlays.mjs. POSTs pass the studio server's Origin + CSRF checks first. A click acts, also on air (D332):
// the spotlight reads the store on its next card, the elements page on its next poll, and the pages that read their
// options from their address (chat storm, chat charge, alerts) get them when they next load. Previews never render on
// air nor beside the studio's engine (L0 queue), and only on a click. page: "chat-effects" | "overlays".
//   GET  /ui/api/look-settings/chat?page=
//        chat-effects -> { page, spotlight: [card], storms: [card], charge: card|null, variants: [{id, name}],
//                          choices: { spotlight, storm, charge } ({mode, ticked}|null) }
//        overlays     -> { page, types: [{ kind, name, graphic: bool, styles: [card], choice, picked: {item, name, place}|null }],
//                          alerts: card|null, alertGraphics: [{ kind: alert-follow|alert-sub|alert-raid, name, picked }],
//                          imported: [{ id, name, category, preview }] }
//        card: { id, name, help?, changed, preview (state only) }
//   GET  /ui/api/look-settings/chat/item?page=&id= -> { id, name, group, help?, controls, defaults, values, overridden, preview (state only), note? }
//   POST /ui/api/look-settings/chat/item {op: "save"|"reset", page, id, params?} -> the item as GET (out of range: refused, nothing saved)
//   POST /ui/api/look-settings/chat/choice {page, group, mode: "fixed"|"random", ticked: [id]} | {page, group, mode: "switches"}
//        group: chat-effects spotlight|storm|charge; overlays: an element kind (lower-third ...) -> { ok, choice }
//   POST /ui/api/look-settings/chat/graphic {page: "overlays", kind, item: imported id, place: under|beside} | {page, kind, item: null}
//        kind: an element kind with a graphic, or alert-follow | alert-sub | alert-raid (L3b: the alert page's graphic per kind)
//        -> { ok, picked } (the picture is copied into the element pictures folder; the original is never changed)
//   POST /ui/api/look-settings/chat/preview {page, id} -> the preview state, with its frames once ready (an imported id
//        shows its own file)
import { readFileSync } from 'node:fs';
import { CHOICE_MODES, ID_RE, cleanLooks, loadGuards, paramProblems, readLooks, writeLooks } from '../looks/overrides.mjs';
import { CHAT_CATEGORY, CHAT_GROUPS, chatChoice, chatItems, chatKnown, legacyQuery, loadChatEffects, resolveChat } from '../looks/chat.mjs';
import { ALERT_GRAPHIC_KINDS, GRAPHIC_PLACES, OVERLAY_CATEGORY, alertGraphicKeyOf, alertGraphics, alertsQuery, choiceKeyOf, graphicKeyOf, loadOverlayLooks, overlayItems, resolveOverlay, typeChoice, typeGraphic } from '../looks/overlays.mjs';
import { ITEM_ID, itemFile, readLibrary } from '../looks/elements.mjs';
import { previewKey } from '../looks/previews.mjs';
import { importImage } from '../elements/index.mjs';

export const CHAT_LOOK_ROUTES = Object.freeze(['/ui/api/look-settings/chat', '/ui/api/look-settings/chat/item', '/ui/api/look-settings/chat/choice',
  '/ui/api/look-settings/chat/graphic', '/ui/api/look-settings/chat/preview']);
export const PAGES = Object.freeze([CHAT_CATEGORY, OVERLAY_CATEGORY]);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_TICKED = 64;
const KIND_RE = /^[a-z]{1,16}(-[a-z]{1,16})?$/;
const ALERT_GRAPHIC_NAMES = Object.freeze({ follow: 'Follow alert graphic', sub: 'Sub alert graphic', raid: 'Raid alert graphic' });

export const CHAT_LOOK_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That look is not in the list any more.',
  'unknown-page': 'That page is not known.',
  invalid: 'That value is not allowed.',
  'copy-failed': 'The picture could not be copied into the element pictures folder.',
});

const enc64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const qs = (o) => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');

/** opts: { dataDir, previews (L0 queue), registry? } */
export function createChatLooks(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: CHAT_LOOK_TEXT[e] ?? CHAT_LOOK_TEXT['bad-params'], ...extra });
  const guards = loadGuards();
  let chatModel = null, ovModel = null;
  const cm = () => (chatModel ??= loadChatEffects({ registry: opts.registry ?? null }));
  const om = () => (ovModel ??= loadOverlayLooks({ registry: opts.registry ?? null }));

  const itemOf = (page, id) => (typeof id !== 'string' || !ID_RE.test(id) ? null
    : (page === CHAT_CATEGORY ? chatItems(cm()) : overlayItems(om())).find((i) => i.id === id) ?? null);
  const resolve = (page, item, looks) => (page === CHAT_CATEGORY ? resolveChat(item, looks, guards) : resolveOverlay(item, looks, guards));
  const changedIds = (page, looks) => Object.keys(cleanLooks(looks)[page] ?? {});
  const imported = () => {
    const cats = om().graphicCategories;
    try { return readLibrary(opts.dataDir).items.filter((x) => x.kind === 'image' && x.file && cats.includes(x.category)); } catch { return []; }
  };

  // ---- previews ----
  function jobOf(page, item, values, looks) {
    if (page === CHAT_CATEGORY) {
      const m = cm();
      if (item.group === 'spotlight') {
        // a test card only (never a viewer's words)
        const cue = { effect: 'chat-spotlight', style: item.id, id: 'cs-preview', platform: 'twitch', user: 'Viewer', role: 'subscriber', text: 'A test message for the preview',
          keyword: values.keywordSlam === false ? '' : 'PREVIEW', rarity: 'rare', pinned: false, holdMs: values.holdMs, maxMs: values.holdMs + 500,
          enterMs: values.enterMs, exitMs: values.exitMs, ...(values.showHoldBar === false ? { showHoldBar: false } : {}) };
        const every = Math.min(15000, values.holdMs + 1500);
        return { kind: 'host-page', rel: 'ujwalam-chat-spotlight/index.html', query: `canvas=h&preview=${enc64url(JSON.stringify(cue))}&previewEvery=${every}`, loopMs: every };
      }
      // a storm or the charge as it plays with the user's values (all storms share chat-storm-pool's)
      const folder = item.group === 'charge' ? m.pages.charge : m.pages.storm;
      const q = { canvas: 'horizontal', sb: '0', test: '1', ...legacyQuery(folder, looks, m, guards) };
      if (item.group === 'storm') q.color = item.color;
      else if (item.group === 'storm-all') q.color = 'red';
      return { kind: 'host-page', rel: `${folder}/index.html`, query: qs(q), loopMs: 3000 };
    }
    if (item.group === 'alerts') return { kind: 'host-page', rel: `${item.page}/index.html`, query: qs({ demo: '1', ...alertsQuery(looks, om(), guards) }), loopMs: 8000 };
    return { none: 'Each element shows live in the Elements panel preview.' };
  }
  function previewOut(st, frames) {
    const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
    if (st.loop && frames) { out.fps = st.loop.fps; out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`); }
    return out;
  }
  function previewOf(page, item, values, looks, ask) {
    const j = jobOf(page, item, values, looks);
    if (j.none) return { state: 'none', text: j.none };
    const key = previewKey({ category: page, id: item.id, kind: j.kind, source: j.rel, params: { query: j.query } });
    return previewOut(ask ? opts.previews.request({ ...j, key, name: item.name, slot: `${page}/${item.id}` }) : opts.previews.status(key), ask);
  }
  function importedPreview(it, ask) {
    const src = itemFile(opts.dataDir, it);
    if (!src) return { state: 'none', text: 'The file is missing.' };
    const key = previewKey({ category: 'imported', id: it.id, kind: 'file', source: it.file });
    return previewOut(ask ? opts.previews.request({ key, kind: 'file', name: it.name, source: src, slot: `imported/${it.id}` }) : opts.previews.status(key), ask);
  }
  const stateOf = (page, item, looks) => { try { return previewOf(page, item, resolve(page, item, looks).values, looks, false).state; } catch { return 'none'; } };

  function itemView(page, id, looks) {
    const item = itemOf(page, id);
    if (!item) return null;
    const r = resolve(page, item, looks);
    const note = page === CHAT_CATEGORY && (item.group === 'storm' || item.group === 'storm-all' || item.group === 'charge')
      ? 'Strength and flash can only go calmer than shipped: the 3 flashes a second rule stays kept. A change plays from the next storm or charge.'
      : item.group === 'alerts' ? 'A change shows from the next alert.' : null;
    return { item, values: r.values, view: { page, id, name: item.name, group: item.group, ...(item.help ? { help: item.help } : {}), controls: r.controls,
      defaults: { ...item.base }, values: r.values, overridden: r.overridden, ...(note ? { note } : {}) } };
  }
  const card = (page, i, changed, looks) => ({ id: i.id, name: i.name, ...(i.help ? { help: i.help } : {}), changed: changed.includes(i.id), preview: stateOf(page, i, looks) });

  function pageView(page, looks) {
    const changed = changedIds(page, looks);
    if (page === CHAT_CATEGORY) {
      const m = cm();
      return { page, spotlight: m.spotlight.map((i) => card(page, i, changed, looks)), storms: m.storms.map((i) => ({ ...card(page, i, changed, looks), shared: i.group === 'storm-all' })),
        charge: m.charge ? card(page, m.charge, changed, looks) : null, variants: m.variants.map((v) => ({ id: v.id, name: v.name })),
        choices: { spotlight: chatChoice(looks, m, 'spotlight'), storm: chatChoice(looks, m, 'storm'), charge: chatChoice(looks, m, 'charge') } };
    }
    const m = om();
    const lib = imported();
    return { page, types: m.types.map((t) => {
      const g = typeGraphic(looks, t);
      return { kind: t.kind, name: t.name, graphic: t.graphic, styles: t.presets.map((p) => card(page, p, changed, looks)), choice: typeChoice(looks, t),
        picked: g ? { item: g.item, name: lib.find((x) => x.id === g.item)?.name ?? g.image, place: g.place } : null };
    }), alerts: m.alerts ? card(page, m.alerts, changed, looks) : null,
      alertGraphics: m.alerts ? (() => { const ag = alertGraphics(looks); return ALERT_GRAPHIC_KINDS.map((k) => ({ kind: `alert-${k}`, name: ALERT_GRAPHIC_NAMES[k], picked: ag[k] ? { item: ag[k].item, name: lib.find((x) => x.id === ag[k].item)?.name ?? ag[k].image, place: ag[k].place } : null })); })() : [],
      imported: lib.map((x) => ({ id: x.id, name: x.name, category: x.category, preview: importedPreview(x, false).state })) };
  }

  // ---- store edits ----
  function withValues(looks, page, item, params) {
    const next = structuredClone(cleanLooks(looks));
    const merged = { ...(next[page]?.[item.id]?.params ?? {}), ...params };
    for (const [k, v] of Object.entries(merged)) if (item.base[k] === v) delete merged[k];
    next[page] ??= {};
    if (Object.keys(merged).length) next[page][item.id] = { params: merged }; else delete next[page][item.id];
    if (!Object.keys(next[page]).length) delete next[page];
    return next;
  }
  function withoutKey(looks, page, key) {
    const next = structuredClone(cleanLooks(looks));
    if (next[page]) { delete next[page][key]; if (!Object.keys(next[page]).length) delete next[page]; }
    return next;
  }
  const typeOf = (kind) => (typeof kind === 'string' && KIND_RE.test(kind) ? om().types.find((t) => t.kind === kind) ?? null : null);
  // L3b: a graphic target, an element kind (lower-third ...) or an alert kind (alert-follow, alert-sub, alert-raid)
  const graphicTarget = (kind) => {
    if (typeof kind === 'string' && /^alert-[a-z]{1,16}$/.test(kind) && ALERT_GRAPHIC_KINDS.includes(kind.slice(6)) && om().alerts) return { key: alertGraphicKeyOf(kind.slice(6)) };
    const t = typeOf(kind);
    return t && t.graphic ? { key: graphicKeyOf(t.kind) } : null;
  };
  function choiceTarget(page, group) {
    if (page === CHAT_CATEGORY) return Object.hasOwn(CHAT_GROUPS, group) ? { key: CHAT_GROUPS[group], known: chatKnown(cm(), group) } : null;
    const t = typeOf(group);
    return t ? { key: choiceKeyOf(t.kind), known: t.presets.map((p) => p.id) } : null;
  }

  async function handle(method, route, body, res, query = null) {
    if (!CHAT_LOOK_ROUTES.includes(route)) return false;
    if (method !== 'GET' && method !== 'POST') return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'POST' && !isPlain(body)) { err(res, 400, 'bad-params'); return true; }
    const page = method === 'GET' ? q('page') : body.page;
    if (!PAGES.includes(page)) { err(res, 404, 'unknown-page'); return true; }
    const looks = readLooks(opts.dataDir);

    if (method === 'GET' && route === '/ui/api/look-settings/chat') { json(res, 200, pageView(page, looks)); return true; }
    if (method === 'GET' && route === '/ui/api/look-settings/chat/item') {
      const v = itemView(page, q('id'), looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, { ...v.view, preview: previewOf(page, v.item, v.values, looks, false) });
      return true;
    }
    if (method !== 'POST') return false;

    if (route === '/ui/api/look-settings/chat/item') {
      const { op, id } = body;
      if (!['save', 'reset'].includes(op) || Object.keys(body).some((k) => !['op', 'page', 'id', 'params'].includes(k)) || (op === 'reset' && body.params !== undefined)) { err(res, 400, 'bad-params'); return true; }
      const v = itemView(page, id, looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      if (op === 'reset') writeLooks(opts.dataDir, withoutKey(looks, page, id));
      else {
        const problems = paramProblems(v.view.controls, body.params, guards);
        if (!problems.length && !Object.keys(body.params).length) problems.push('nothing to save');
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withValues(looks, page, v.item, body.params));
      }
      const l2 = readLooks(opts.dataDir);
      const nv = itemView(page, id, l2);
      json(res, 200, { ok: true, ...nv.view, preview: previewOf(page, nv.item, nv.values, l2, false) });
      return true;
    }
    if (route === '/ui/api/look-settings/chat/choice') {
      const { group, mode } = body;
      const tgt = choiceTarget(page, group);
      if (!tgt || Object.keys(body).some((k) => !['page', 'group', 'mode', 'ticked'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      if (mode === 'switches') {
        if (body.ticked !== undefined) { err(res, 400, 'bad-params'); return true; }
        writeLooks(opts.dataDir, withoutKey(looks, page, tgt.key));
        json(res, 200, { ok: true, choice: null });
        return true;
      }
      const problems = [];
      if (!CHOICE_MODES.includes(mode)) problems.push('mode must be fixed, random or switches');
      if (!Array.isArray(body.ticked) || body.ticked.length > MAX_TICKED) problems.push('ticked must be a short list');
      else {
        for (const t of body.ticked) if (!tgt.known.includes(t)) problems.push(`unknown item ${String(t).slice(0, 80)}`);
        if (mode === 'fixed' && body.ticked.length !== 1) problems.push('"Always this one" needs exactly one');
        if (mode === 'random' && body.ticked.length < 1) problems.push('tick at least one');
      }
      if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
      const next = structuredClone(cleanLooks(looks));
      next[page] ??= {};
      next[page][tgt.key] = { mode, ticked: [...new Set(body.ticked)] };
      const saved = writeLooks(opts.dataDir, next);
      json(res, 200, { ok: true, choice: saved[page]?.[tgt.key] ?? null });
      return true;
    }
    if (route === '/ui/api/look-settings/chat/graphic') {
      const t = page === OVERLAY_CATEGORY ? graphicTarget(body.kind) : null;
      if (!t || Object.keys(body).some((k) => !['page', 'kind', 'item', 'place'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      if (body.item === null) {
        if (body.place !== undefined) { err(res, 400, 'bad-params'); return true; }
        writeLooks(opts.dataDir, withoutKey(looks, page, t.key));
        json(res, 200, { ok: true, picked: null });
        return true;
      }
      if (typeof body.item !== 'string' || !ITEM_ID.test(body.item) || (body.place !== undefined && !GRAPHIC_PLACES.includes(body.place))) { err(res, 400, 'bad-params'); return true; }
      const it = imported().find((x) => x.id === body.item);
      const src = it ? itemFile(opts.dataDir, it) : null;
      if (!src) { err(res, 404, 'unknown-item'); return true; }
      const r = importImage({ dataDir: opts.dataDir, src });
      if (!r.image) { err(res, 400, 'copy-failed'); return true; }
      const next = structuredClone(cleanLooks(looks));
      next[page] ??= {};
      next[page][t.key] = { params: { item: it.id, image: r.image, place: body.place ?? 'under' } };
      writeLooks(opts.dataDir, next);
      json(res, 200, { ok: true, picked: { item: it.id, name: it.name, place: body.place ?? 'under' } });
      return true;
    }
    if (route === '/ui/api/look-settings/chat/preview') {
      if (Object.keys(body).some((k) => !['page', 'id'].includes(k)) || typeof body.id !== 'string') { err(res, 400, 'bad-params'); return true; }
      if (page === OVERLAY_CATEGORY && ITEM_ID.test(body.id)) {
        const it = imported().find((x) => x.id === body.id);
        if (!it) { err(res, 404, 'unknown-item'); return true; }
        json(res, 200, importedPreview(it, true));
        return true;
      }
      const v = itemView(page, body.id, looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, previewOf(page, v.item, v.values, looks, true));
      return true;
    }
    return false;
  }
  /** Settings previews while the studio runs (D527): the overlay page and query this look plays on with the user's saved
   *  values (the same as its preview job), for the browser; null when it has no page of its own (elements). */
  function pageLink(page, id) {
    if (!PAGES.includes(page)) return null;
    const looks = readLooks(opts.dataDir);
    const v = itemView(page, id, looks);
    if (!v) return null;
    const j = jobOf(page, v.item, v.values, looks);
    return j.none ? null : { rel: j.rel, query: j.query };
  }
  return { handle, pageLink };
}
