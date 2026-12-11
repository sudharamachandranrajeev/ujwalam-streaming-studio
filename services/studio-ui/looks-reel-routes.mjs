// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Reel looks and Settings > Music (D517 L5): routes. Model: services/looks/reels.mjs. POSTs pass the studio
// server's Origin + CSRF checks first. A click saves at once (D332); the clip renderer reads the store from its next reel.
// page: "reel-looks" | "music".
//   GET  /ui/api/look-settings/reels-music?page=
//        reel-looks -> { page, groups: { <group>: [card] }, choices: { <group>: choice|null }, effects: [card], extras: [card] }
//        music      -> { page, groups: { mode, source }: [card], choices: { mode, source, start, brb, end }, volumes: [card],
//                        tracks: [{ id, name, mood|null }] }   (the L0 library's music category; mood: made for scene music)
//        card: { id, name, help?, changed, preview: "clip"|"none" }
//   GET  /ui/api/look-settings/reels-music/item?page=&id= -> { id, name, group, help?, controls, defaults, values, overridden, note }
//   POST /ui/api/look-settings/reels-music/item {op: "save"|"reset", page, id, params?} -> the item as GET (refused: nothing saved)
//   POST /ui/api/look-settings/reels-music/choice {page, group, mode: "fixed"|"random", ticked} | {page, group, mode: "switches"}
//        -> { ok, choice }. Music start|brb|end: "Always this one" only (an imported track); the track is made ready for
//        scene music (<data>/music/track-<item id>.wav, ffmpeg, hidden) -> { ok, choice, mood }.
//   POST /ui/api/look-settings/reels-music/preview {page, id}
//        reel-looks: a short loop drawn by the clip renderer (transition sets, 2D names, captions), only on this click and
//        never on air (L0 queue); the rest say where they show. music: an imported track is made ready -> { mood }; the
//        page then plays a short excerpt with the scene music Listen (off air, monitor only), never the made-here bed.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { CHOICE_MODES, ID_RE, cleanLooks, loadGuards, loadRegistry, paramProblems, readLooks, writeLooks } from '../looks/overrides.mjs';
import { MUSIC_CATEGORY, MUSIC_GROUPS, MUSIC_USES, REEL_CATEGORY, REEL_GROUPS, groupChoice, loadReelLooks, pageItems, resolveReelItem } from '../looks/reels.mjs';
import { ITEM_ID, itemFile, readLibrary } from '../looks/elements.mjs';
import { previewKey } from '../looks/previews.mjs';
import { libraryDirOf } from '../project/scene-music.mjs';

const BASE = '/ui/api/look-settings/reels-music';
export const REEL_LOOK_ROUTES = Object.freeze([BASE, `${BASE}/item`, `${BASE}/choice`, `${BASE}/preview`]);
export const PAGES = Object.freeze([REEL_CATEGORY, MUSIC_CATEGORY]);
const MAX_TICKED = 64;
/** The largest imported track made ready for scene music. */
export const TRACK_MAX_BYTES = 200 * 1024 * 1024;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** The scene music mood of an imported track (services/project/scene-music.mjs MOOD_RE holds it). */
export const trackMood = (itemId) => `track-${itemId}`;
const CLIP_PREVIEW = Object.freeze({ transitions: 'transitions', name: 'name', captions: 'captions' });

export const REEL_LOOK_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That look is not in the list any more.',
  'unknown-page': 'That page is not known.',
  invalid: 'That value is not allowed.',
  'no-python': 'The clip maker is missing, so no preview can be made. Run Ujwalam setup and choose Repair.',
  'track-failed': 'The track could not be made ready for scene music.',
  'track-too-big': 'That track is bigger than 200 MB.',
});
const NOTES = Object.freeze({
  bdfx: 'A BeatDrop effect. A change is used from the next BeatDrop reel. Flashes, glow and brightness only go calmer than shipped.',
  thumb: 'A change is used from the next reel thumbnail. Colour and brightness only go calmer than shipped.',
  sfxlevel: 'A change is used from the next reel with join sounds.',
  volume: 'Used the next time you click Use this one for this part. The scene music limits apply.',
});
const WHERE = Object.freeze({ sfx: 'Plays on the joins of the next reel.', name3d: 'Shows in the next reel (drawn in Blender, too slow for a preview card).',
  ko: 'Shows on the next long highlights video.', hook: 'Used to open the next reel.', title3d: 'Shows in the next BeatDrop reel.',
  extrude: 'Shows in the next BeatDrop reel.', theme: 'Used for the next long highlights video.', bdfx: 'Shows in the next BeatDrop reel.',
  thumb: 'Shows on the next reel thumbnail.', sfxlevel: 'Plays on the joins of the next reel.', mode: 'Used for the next reel with music.',
  source: 'Used for the next reel with music.', volume: '' });

/** Converts an imported audio file to the 48 kHz stereo WAV scene music plays (hidden, below normal; async). */
export function makeTrackWav(ffmpeg, src, dest) {
  const part = `${dest}.part.wav`;
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-i', src, '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-t', '1800', part],
      { windowsHide: true, timeout: 180_000, maxBuffer: 1 << 20 }, (e) => {
        if (e) { try { rmSync(part, { force: true }); } catch { /* gone */ } resolve(false); return; }
        try { renameSync(part, dest); resolve(true); } catch { resolve(false); }
      });
  });
}

/** opts: { dataDir, previews (L0 queue), python?: () => exe|null, registry?, libraryDir?, ffmpeg?, makeTrack? } */
export function createReelLooks(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: REEL_LOOK_TEXT[e] ?? REEL_LOOK_TEXT['bad-params'], ...extra });
  const guards = loadGuards();
  let model = null;
  const m = () => (model ??= loadReelLooks({ registry: opts.registry ?? loadRegistry() }));
  const libraryDir = opts.libraryDir ?? libraryDirOf(opts.dataDir);
  const tracks = () => { try { return readLibrary(opts.dataDir).items.filter((x) => x.kind === 'audio' && x.file && x.category === 'music'); } catch { return []; } };
  const madeMood = (id) => { try { return statSync(path.join(libraryDir, `${trackMood(id)}.wav`)).size > 44; } catch { return false; } };
  const itemOf = (page, id) => (typeof id !== 'string' || !ID_RE.test(id) ? null : pageItems(m(), page).find((i) => i.id === id) ?? null);
  const groupItems = (page, g) => (page === REEL_CATEGORY ? m().reel.groups[g] : m().music.groups[g]) ?? [];
  const known = (page, g) => (page === MUSIC_CATEGORY && MUSIC_USES.includes(g) ? tracks().map((t) => t.id) : groupItems(page, g).map((i) => i.id));
  const changedIds = (page, looks) => Object.keys(cleanLooks(looks)[page] ?? {});
  const card = (i, changed) => ({ id: i.id, name: i.name, ...(i.help ? { help: i.help } : {}), changed: changed.includes(i.id), preview: CLIP_PREVIEW[i.group] ? 'clip' : 'none' });

  function pageView(page, looks) {
    const ch = changedIds(page, looks);
    if (page === REEL_CATEGORY) {
      const r = m().reel;
      return { page, groups: Object.fromEntries(REEL_GROUPS.map((g) => [g, (r.groups[g] ?? []).map((i) => card(i, ch))])),
        choices: Object.fromEntries(REEL_GROUPS.map((g) => [g, groupChoice(looks, page, g, known(page, g))])),
        effects: r.effects.map((i) => card(i, ch)), extras: r.extras.map((i) => card(i, ch)) };
    }
    const mm = m().music;
    return { page, groups: { mode: mm.groups.mode.map((i) => card(i, ch)), source: mm.groups.source.map((i) => card(i, ch)) },
      choices: Object.fromEntries(MUSIC_GROUPS.map((g) => [g, groupChoice(looks, page, g, known(page, g))])),
      volumes: mm.extras.map((i) => ({ ...card(i, ch), use: i.use, volumeDb: resolveReelItem(page, i, looks, guards).values.volumeDb })),
      tracks: tracks().map((t) => ({ id: t.id, name: t.name, mood: madeMood(t.id) ? trackMood(t.id) : null })) };
  }
  function itemView(page, id, looks) {
    const item = itemOf(page, id);
    if (!item) return null;
    const r = resolveReelItem(page, item, looks, guards);
    return { item, view: { page, id, name: item.name, group: item.group, ...(item.help ? { help: item.help } : {}), controls: r.controls,
      defaults: { ...item.base }, values: r.values, overridden: r.overridden, note: NOTES[item.group] ?? (item.controls.length ? 'A change is used from the next reel.' : '') } };
  }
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
    if (next[page]?.[key]) { delete next[page][key]; if (!Object.keys(next[page]).length) delete next[page]; }
    return next;
  }
  /** Makes an imported track ready for scene music: <library>/track-<id>.wav (kept once made). -> mood | error id
   *  Two quick clicks on one track share one conversion (review LOW-A1): both would write the same .part file. */
  const trackJobs = new Map();
  function readyTrack(id) {
    if (trackJobs.has(id)) return trackJobs.get(id);
    const job = makeTrack(id).finally(() => trackJobs.delete(id));
    trackJobs.set(id, job);
    return job;
  }
  async function makeTrack(id) {
    const it = tracks().find((t) => t.id === id);
    const src = it ? itemFile(opts.dataDir, it) : null;
    if (!src) return { error: 'unknown-item' };
    const mood = trackMood(id);
    if (madeMood(id)) return { mood };
    try { if (statSync(src).size > TRACK_MAX_BYTES) return { error: 'track-too-big' }; } catch { return { error: 'unknown-item' }; }
    try { mkdirSync(libraryDir, { recursive: true }); } catch { return { error: 'track-failed' }; }
    const ok = await (opts.makeTrack ?? ((s, d) => makeTrackWav(opts.ffmpeg ?? process.env.FFMPEG ?? 'ffmpeg', s, d)))(src, path.join(libraryDir, `${mood}.wav`));
    return ok && madeMood(id) ? { mood } : { error: 'track-failed' };
  }

  async function handle(method, route, body, res, query = null) {
    if (!REEL_LOOK_ROUTES.includes(route)) return false;
    if (method !== 'GET' && method !== 'POST') return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'POST' && !isPlain(body)) { err(res, 400, 'bad-params'); return true; }
    const page = method === 'GET' ? q('page') : body.page;
    if (!PAGES.includes(page)) { err(res, 404, 'unknown-page'); return true; }
    const looks = readLooks(opts.dataDir);
    if (method === 'GET' && route === BASE) { json(res, 200, pageView(page, looks)); return true; }
    if (method === 'GET' && route === `${BASE}/item`) {
      const v = itemView(page, q('id'), looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, v.view);
      return true;
    }
    if (method !== 'POST') return false;

    if (route === `${BASE}/item`) {
      const { op, id } = body;
      if (!['save', 'reset'].includes(op) || Object.keys(body).some((k) => !['op', 'page', 'id', 'params'].includes(k)) || (op === 'reset' && body.params !== undefined)) { err(res, 400, 'bad-params'); return true; }
      const v = itemView(page, id, looks);
      if (!v || !v.item.controls.length) { err(res, 404, 'unknown-item'); return true; }
      if (op === 'reset') writeLooks(opts.dataDir, withoutKey(looks, page, id));
      else {
        const problems = paramProblems(v.view.controls, body.params, guards);
        if (!problems.length && !Object.keys(body.params).length) problems.push('nothing to save');
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withValues(looks, page, v.item, body.params));
      }
      json(res, 200, { ok: true, ...itemView(page, id, readLooks(opts.dataDir)).view });
      return true;
    }
    if (route === `${BASE}/choice`) {
      const { group, mode } = body;
      const groups = page === REEL_CATEGORY ? REEL_GROUPS : MUSIC_GROUPS;
      if (typeof group !== 'string' || !groups.includes(group) || Object.keys(body).some((k) => !['page', 'group', 'mode', 'ticked'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const key = `choice-${group}`;
      if (mode === 'switches') {
        if (body.ticked !== undefined) { err(res, 400, 'bad-params'); return true; }
        writeLooks(opts.dataDir, withoutKey(looks, page, key));
        json(res, 200, { ok: true, choice: null });
        return true;
      }
      const use = page === MUSIC_CATEGORY && MUSIC_USES.includes(group);
      const ok = known(page, group);
      const problems = [];
      if (!CHOICE_MODES.includes(mode) || (use && mode !== 'fixed')) problems.push(use ? 'pick one track' : 'mode must be fixed, random or switches');
      if (!Array.isArray(body.ticked) || body.ticked.length > MAX_TICKED) problems.push('ticked must be a short list');
      else {
        for (const t of body.ticked) if (!ok.includes(t)) problems.push(`unknown item ${String(t).slice(0, 80)}`);
        if (mode === 'fixed' && body.ticked.length !== 1) problems.push('"Always this one" needs exactly one');
        if (mode === 'random' && body.ticked.length < 1) problems.push('tick at least one');
      }
      if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
      let mood = null;
      if (use) {
        const r = await readyTrack(body.ticked[0]);
        if (r.error) { err(res, r.error === 'unknown-item' ? 404 : 400, r.error); return true; }
        mood = r.mood;
      }
      const next = structuredClone(cleanLooks(readLooks(opts.dataDir)));
      next[page] ??= {};
      next[page][key] = { mode, ticked: [...new Set(body.ticked)] };
      const saved = writeLooks(opts.dataDir, next);
      json(res, 200, { ok: true, choice: saved[page]?.[key] ?? null, ...(use ? { mood } : {}) });
      return true;
    }
    if (route === `${BASE}/preview`) {
      if (Object.keys(body).some((k) => !['page', 'id'].includes(k)) || typeof body.id !== 'string') { err(res, 400, 'bad-params'); return true; }
      if (page === MUSIC_CATEGORY) {
        if (!ITEM_ID.test(body.id)) { err(res, 404, 'unknown-item'); return true; }
        const r = await readyTrack(body.id);
        if (r.error) { err(res, r.error === 'unknown-item' ? 404 : 400, r.error); return true; }
        json(res, 200, { state: 'ready', mood: r.mood });
        return true;
      }
      const item = itemOf(page, body.id);
      if (!item) { err(res, 404, 'unknown-item'); return true; }
      const kind = CLIP_PREVIEW[item.group];
      if (!kind) { json(res, 200, { state: 'none', text: WHERE[item.group] ?? 'Shows in the next reel.' }); return true; }
      const py = opts.python?.() ?? null;
      if (!py) { err(res, 409, 'no-python'); return true; }
      const params = kind === 'captions' ? resolveReelItem(page, item, looks, guards).values : {};
      const lookJob = { kind, id: item.option, params: kind === 'captions' ? Object.fromEntries(Object.entries(params).filter(([k]) => item.controls.some((c) => c.key === k))) : {} };
      const key = previewKey({ category: page, id: item.id, kind: 'clip', params: lookJob.params });
      const st = opts.previews.request({ key, kind: 'clip', name: item.name, slot: `${page}/${item.id}`, python: py, look: lookJob });
      const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
      if (st.loop) { out.fps = st.loop.fps; out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`); }
      json(res, 200, out);
      return true;
    }
    return false;
  }
  return { handle };
}
