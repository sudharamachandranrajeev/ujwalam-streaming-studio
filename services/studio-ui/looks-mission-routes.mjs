// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Mission and mascot looks and Scene looks (D517 L4): routes. Models: services/looks/mission.mjs and
// services/looks/scenes.mjs. POSTs pass the studio server's Origin + CSRF checks first. A click acts, also on air (D332):
// the Mission page and the mascot read the store on their next poll, the SITREP on its next game moment, the Look panel
// when a filter is next switched on. A grade is applied to a scene only through the studio's one scene look op (POST
// /ui/api/project/structure, op scene.look): /pick only says which grade the choice gives. page: "mission" | "scene-looks".
//   GET  /ui/api/look-settings/mission-scenes?page=
//        mission     -> { page, tones: [card], palettes: [card], sitrep: [card], mascots: [card + {loop: {item, name}|null}],
//                         choices: { tone, palette, mascot }, imported: [{ id, name, preview }] }
//        scene-looks -> { page, grades: [card + {own, summary, swatch}], filters: [card], choice }
//        card: { id, name, help?, changed, preview (state only) }
//   GET  /ui/api/look-settings/mission-scenes/item?page=&id= -> { id, name, group, help?, controls, defaults, values, overridden, preview, note? }
//   GET  /ui/api/look-settings/mission-scenes/filter-starts -> { starts: { <effect type>: { <param>: value } } }
//   POST /ui/api/look-settings/mission-scenes/item {op: "save"|"reset", page, id, params?} -> the item as GET (refused: nothing saved)
//   POST /ui/api/look-settings/mission-scenes/choice {page, group, mode: "fixed"|"random", ticked} | {page, group, mode: "switches"}
//        group: mission tone|palette|mascot; scene-looks grade -> { ok, choice }
//   POST /ui/api/look-settings/mission-scenes/loop {page: "mission", kind: <pack id>, item: <imported id>|null} -> { ok, loop }
//        (the loop is copied into <data>/mascots/<pack>/<item id>.webm; an existing file is never replaced)
//   POST /ui/api/look-settings/mission-scenes/pick {page: "scene-looks"} -> { look: <look id>|null }
//   POST /ui/api/look-settings/mission-scenes/preview {page, id} -> the preview state (an imported loop shows its own file)
import { constants, createReadStream, existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { CHOICE_MODES, ID_RE, cleanLooks, loadGuards, loadRegistry, paramProblems, readLooks, writeLooks } from '../looks/overrides.mjs';
import { MISSION_CATEGORY, MISSION_GROUPS, linesOf, loadMissionLooks, mascotLoop, missionChoice, missionItems, missionKnown, resolveMission, sitrepListProblems } from '../looks/mission.mjs';
import { SCENE_CATEGORY, filterStarts, gradeChoice, loadSceneLooks, pickGrade, resolveScene, sceneItems } from '../looks/scenes.mjs';
import { ITEM_ID, itemFile, readLibrary } from '../looks/elements.mjs';
import { previewKey } from '../looks/previews.mjs';
import { isSafeMascotFile, mascotMediaRoot } from '../overlay-server/mascots.mjs';
import { MISSION_EFFECTS } from '../overlay-server/mission.mjs';
import { findOnPath } from '../assistant/providers.mjs';

const BASE = '/ui/api/look-settings/mission-scenes';
export const MISSION_LOOK_ROUTES = Object.freeze([BASE, `${BASE}/item`, `${BASE}/choice`, `${BASE}/loop`, `${BASE}/pick`, `${BASE}/preview`, `${BASE}/filter-starts`]);
export const PAGES = Object.freeze([MISSION_CATEGORY, SCENE_CATEGORY]);
export const MASCOT_IMPORT_CATEGORY = 'mascots';
/** Review LOW 5: the largest imported mascot loop copied (a few seconds of alpha video is far below this). */
export const MASCOT_LOOP_MAX_BYTES = 64 * 1024 * 1024;

/** ffprobe (FFPROBE or resolved exe on PATH, hidden, async): true only for a webm with a VP8 or VP9 video stream that carries alpha. */
export function probeMascotLoop(file) {
  const bin = process.env.FFPROBE || findOnPath('ffprobe').exe;
  if (!bin) return Promise.resolve(false);
  const args = ['-v', 'error', '-f', 'matroska', '-show_entries', 'format=format_name:stream=codec_type,codec_name,pix_fmt:stream_tags=alpha_mode', '-of', 'json', file];
  return new Promise((resolve) => {
    execFile(bin, args, { windowsHide: true, timeout: 20000, maxBuffer: 1 << 20 }, (e, out) => {
      if (e) return resolve(false);
      try {
        const j = JSON.parse(out);
        const v = (j.streams ?? []).find((s) => s.codec_type === 'video');
        const alpha = v && (String(v.tags?.alpha_mode ?? v.tags?.ALPHA_MODE ?? '') === '1' || /^yuva/.test(v.pix_fmt ?? ''));
        resolve(/webm/.test(j.format?.format_name ?? '') && ['vp8', 'vp9'].includes(v?.codec_name) && !!alpha);
      } catch { resolve(false); }
    });
  });
}
const sha256Of = (file) => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
});
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_TICKED = 64;

export const MISSION_LOOK_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That look is not in the list any more.',
  'unknown-page': 'That page is not known.',
  invalid: 'That value is not allowed.',
  'copy-failed': 'The loop could not be copied into the mascot folder.',
});
const NOTES = Object.freeze({
  tone: 'The Mission page shows the choice from its next update, also while live.',
  palette: 'The Mission page shows the choice from its next update, also while live.',
  sitrep: 'Lines use letters, digits, spaces and . , ! ? \' - only, 90 characters at most. Values: {streak} {kills} {deaths} {tier} {medal} {op} {callsign}. A change is used from the next game moment, also while live.',
  mascot: 'Colours are theme colours only. The mascot shows a change from its next update, also while live.',
  grade: 'A change is used the next time this grade is applied to a scene. Bloom only goes calmer than shipped.',
  filter: 'A change is used the next time you switch this filter on for a layer in the Look panel.',
});

/** opts: { dataDir, previews (L0 queue), registry?, grades() -> [look] (the studio's allLooks), seed? } */
export function createMissionLooks(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: MISSION_LOOK_TEXT[e] ?? MISSION_LOOK_TEXT['bad-params'], ...extra });
  const guards = loadGuards();
  let reg = opts.registry ?? null;
  const registry = () => (reg ??= loadRegistry());
  let mModel = null;
  const mm = () => (mModel ??= loadMissionLooks({ registry: registry() }));
  // grades are read again on each page or item read (the user's own looks can be added or renamed at any time)
  const sm = () => loadSceneLooks({ registry: registry(), grades: typeof opts.grades === 'function' ? opts.grades() : [] });
  const model = (page) => (page === MISSION_CATEGORY ? mm() : sm());
  const items = (page, m) => (page === MISSION_CATEGORY ? missionItems(m) : sceneItems(m));
  const resolve = (page, item, looks) => (page === MISSION_CATEGORY ? resolveMission(item, looks, guards) : resolveScene(item, looks, guards));
  const itemOf = (page, m, id) => (typeof id !== 'string' || !ID_RE.test(id) ? null : items(page, m).find((i) => i.id === id) ?? null);
  const changedIds = (page, looks) => Object.keys(cleanLooks(looks)[page] ?? {});
  const imported = () => { try { return readLibrary(opts.dataDir).items.filter((x) => x.kind === 'video' && x.file && x.category === MASCOT_IMPORT_CATEGORY && /\.webm$/i.test(x.file)); } catch { return []; } };
  const pickHistory = [];

  // ---- previews: only an imported loop has one (its own file); the rest show live on their page ----
  function importedPreview(it, ask) {
    const src = itemFile(opts.dataDir, it);
    if (!src) return { state: 'none', text: 'The file is missing.' };
    const key = previewKey({ category: 'imported', id: it.id, kind: 'file', source: it.file });
    const st = ask ? opts.previews.request({ key, kind: 'file', name: it.name, source: src, slot: `imported/${it.id}` }) : opts.previews.status(key);
    const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
    if (st.loop && ask) { out.fps = st.loop.fps; out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`); }
    return out;
  }
  const noPreview = (item) => ({ state: 'none', text: item.group === 'grade' || item.group === 'filter' ? 'Shows on the scene when applied: the studio preview is the real look.'
    : item.group === 'mascot' ? 'Shows live on the Mascot layer.' : 'Shows live on the Mission page.' });

  function itemView(page, m, id, looks) {
    const item = itemOf(page, m, id);
    if (!item) return null;
    const r = resolve(page, item, looks);
    return { item, view: { page, id, name: item.name, group: item.group, ...(item.help ? { help: item.help } : {}), controls: r.controls,
      defaults: { ...item.base }, values: r.values, overridden: r.overridden, note: NOTES[item.group] ?? '', preview: noPreview(item) } };
  }
  const card = (i, changed) => ({ id: i.id, name: i.name, ...(i.help ? { help: i.help } : {}), changed: changed.includes(i.id), preview: 'none' });

  function pageView(page, looks) {
    const changed = changedIds(page, looks);
    if (page === MISSION_CATEGORY) {
      const m = mm();
      const lib = imported();
      return { page, tones: m.tones.map((i) => card(i, changed)), palettes: m.palettes.map((i) => card(i, changed)), sitrep: m.sitrep.map((i) => card(i, changed)),
        mascots: m.mascots.map((i) => { const f = mascotLoop(looks, i.id); const it = f ? lib.find((x) => `${x.id}.webm` === f) : null; return { ...card(i, changed), loop: f ? { item: it?.id ?? null, name: it?.name ?? f } : null }; }),
        choices: { tone: missionChoice(looks, m, 'tone'), palette: missionChoice(looks, m, 'palette'), mascot: missionChoice(looks, m, 'mascot') },
        imported: lib.map((x) => ({ id: x.id, name: x.name, preview: importedPreview(x, false).state })) };
    }
    const m = sm();
    return { page, grades: m.grades.map((g) => ({ ...card(g, changed), own: g.own, summary: g.summary, swatch: g.swatch })), filters: m.filters.map((f) => card(f, changed)), choice: gradeChoice(looks, m) };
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
  function withoutKey(looks, page, key, keep = null) {
    const next = structuredClone(cleanLooks(looks));
    if (next[page]?.[key]) {
      // a reset keeps the mascot's imported loop (it is picked apart from the values)
      const kept = keep && next[page][key].params?.[keep] !== undefined ? { [keep]: next[page][key].params[keep] } : null;
      if (kept) next[page][key] = { params: kept }; else delete next[page][key];
      if (!Object.keys(next[page]).length) delete next[page];
    }
    return next;
  }
  function choiceTarget(page, m, group) {
    if (page === MISSION_CATEGORY) return Object.hasOwn(MISSION_GROUPS, group) ? { key: MISSION_GROUPS[group], known: missionKnown(m, group) } : null;
    return group === 'grade' ? { key: 'choice', known: m.grades.map((g) => g.id) } : null;
  }

  async function handle(method, route, body, res, query = null) {
    if (!MISSION_LOOK_ROUTES.includes(route)) return false;
    if (method !== 'GET' && method !== 'POST') return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'POST' && !isPlain(body)) { err(res, 400, 'bad-params'); return true; }
    const looks = readLooks(opts.dataDir);
    if (method === 'GET' && route === `${BASE}/filter-starts`) {
      try { json(res, 200, { starts: filterStarts(looks, sm(), guards) }); } catch { json(res, 200, { starts: {} }); }
      return true;
    }
    const page = method === 'GET' ? q('page') : body.page;
    if (!PAGES.includes(page)) { err(res, 404, 'unknown-page'); return true; }

    if (method === 'GET' && route === BASE) { json(res, 200, pageView(page, looks)); return true; }
    if (method === 'GET' && route === `${BASE}/item`) {
      const v = itemView(page, model(page), q('id'), looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, v.view);
      return true;
    }
    if (method !== 'POST') return false;

    if (route === `${BASE}/item`) {
      const { op, id } = body;
      if (!['save', 'reset'].includes(op) || Object.keys(body).some((k) => !['op', 'page', 'id', 'params'].includes(k)) || (op === 'reset' && body.params !== undefined)) { err(res, 400, 'bad-params'); return true; }
      const m = model(page);
      const v = itemView(page, m, id, looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      if (op === 'reset') writeLooks(opts.dataDir, withoutKey(looks, page, id, v.item.group === 'mascot' ? 'loop' : null));
      else {
        const problems = paramProblems(v.view.controls, body.params, guards);
        if (!problems.length && !Object.keys(body.params).length) problems.push('nothing to save');
        if (!problems.length && v.item.group === 'sitrep') problems.push(...sitrepListProblems(v.item.moment, linesOf({ ...v.view.values, ...body.params })));
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withValues(looks, page, v.item, body.params));
      }
      const nv = itemView(page, model(page), id, readLooks(opts.dataDir));
      json(res, 200, { ok: true, ...nv.view });
      return true;
    }
    if (route === `${BASE}/choice`) {
      const { group, mode } = body;
      const m = model(page);
      const tgt = choiceTarget(page, m, group);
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
    if (route === `${BASE}/loop`) {
      const m = page === MISSION_CATEGORY ? mm() : null;
      const pack = m && typeof body.kind === 'string' && ID_RE.test(body.kind) ? m.mascots.find((x) => x.id === body.kind) : null;
      if (!pack || Object.keys(body).some((k) => !['page', 'kind', 'item'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const cur = structuredClone(cleanLooks(looks));
      const params = { ...(cur[page]?.[pack.id]?.params ?? {}) };
      if (body.item === null) {
        delete params.loop;
      } else {
        if (typeof body.item !== 'string' || !ITEM_ID.test(body.item)) { err(res, 400, 'bad-params'); return true; }
        const it = imported().find((x) => x.id === body.item);
        const src = it ? itemFile(opts.dataDir, it) : null;
        if (!src) { err(res, 404, 'unknown-item'); return true; }
        const name = `${it.id}.webm`;
        const root = mascotMediaRoot(opts.dataDir);
        if (!root || !isSafeMascotFile(name)) { err(res, 400, 'copy-failed'); return true; }
        const dest = path.join(root, pack.id, name);
        try {
          // review LOW 5: async (the server never waits on a big file), a size cap, and only a webm VP8/VP9 with alpha
          const st = await stat(src);
          if (!st.isFile() || st.size > MASCOT_LOOP_MAX_BYTES) { err(res, 413, 'loop-too-big'); return true; }
          if (!(await (opts.probeLoop ?? probeMascotLoop)(src))) { err(res, 415, 'not-an-alpha-webm'); return true; }
          await mkdir(path.dirname(dest), { recursive: true });
          // the item id names the file; one already there is kept only when it is the same import (same content)
          if (!existsSync(dest)) await copyFile(src, dest, constants.COPYFILE_EXCL);
          else if (await sha256Of(dest) !== await sha256Of(src)) { err(res, 409, 'copy-failed'); return true; }
        } catch { err(res, 400, 'copy-failed'); return true; }
        params.loop = name;
      }
      cur[page] ??= {};
      if (Object.keys(params).length) cur[page][pack.id] = { params }; else delete cur[page][pack.id];
      if (!Object.keys(cur[page]).length) delete cur[page];
      writeLooks(opts.dataDir, cur);
      const it = body.item ? imported().find((x) => x.id === body.item) : null;
      json(res, 200, { ok: true, loop: it ? { item: it.id, name: it.name } : null });
      return true;
    }
    if (route === `${BASE}/pick`) {
      if (page !== SCENE_CATEGORY || Object.keys(body).some((k) => k !== 'page')) { err(res, 400, 'bad-params'); return true; }
      const look = pickGrade(looks, sm(), { seed: (opts.seed ?? Date.now()) + pickHistory.length, history: pickHistory.slice(-4) });
      if (look) { pickHistory.push(look); if (pickHistory.length > 8) pickHistory.shift(); }
      json(res, 200, { look });
      return true;
    }
    if (route === `${BASE}/preview`) {
      if (Object.keys(body).some((k) => !['page', 'id'].includes(k)) || typeof body.id !== 'string') { err(res, 400, 'bad-params'); return true; }
      if (page === MISSION_CATEGORY && ITEM_ID.test(body.id)) {
        const it = imported().find((x) => x.id === body.id);
        if (!it) { err(res, 404, 'unknown-item'); return true; }
        json(res, 200, importedPreview(it, true));
        return true;
      }
      const item = itemOf(page, model(page), body.id);
      if (!item) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, noPreview(item));
      return true;
    }
    return false;
  }
  /** Settings previews while the studio runs (D527): the page a mission look or mascot shows on, for the browser. The
   *  Mission page plays one card from what is saved now (the briefing; a SITREP line: the SITREP card); a mascot: the
   *  Mascot page. Scene looks show on the scene itself: null. */
  function pageLink(page, id) {
    if (page !== MISSION_CATEGORY) return null;
    const item = itemOf(page, mm(), id);
    if (!item) return null;
    if (item.group === 'mascot') return { rel: 'ujwalam-mascot/index.html', query: 'canvas=h' };
    return { rel: 'ujwalam-mission/index.html', query: `canvas=h&fire=${item.group === 'sitrep' ? MISSION_EFFECTS.sitrep : MISSION_EFFECTS.briefing}` };
  }
  return { handle, pageLink };
}
