// SPDX-License-Identifier: GPL-3.0-or-later
// D511 BRB highlights: the state behind the BRB page (pages/ujwalam-brb). Values: data/live/brb-reel.json.
//
// The page asks /_ujwalam/brb.json?canvas=h|v[&after=<token>] every page.pollMs and gets the clip to play, the text and
// the socials. The clip is one of the user's own finished reels in the clips folder (<clips>/<YYYY-MM-DD>/<name>.mp4,
// names from services/clip/clip_names.py, services/posting/clips-source.mjs CLIP_NAME), picked with the seeded weighted
// pool (guards.mjs createPool, mulberry32: no repeat of the last noRepeatLast while another clip is free). The same
// clip stays until the page asks with after=<its token> (the clip ended): a reload or a second poll never skips one.
// The page gets a random token, never a path; /_ujwalam/brb-clip/<token> serves that one file (static.mjs), and only
// while it is still a plain file inside the clips folder.
// Canvas V plays the vertical reels (_v); canvas H plays a clip's _h file when there is one, else its _v (the page
// shows a vertical reel in a 9:16 frame beside the text).
// Socials: the handles from the local profile (services/elements profileHandles: placeholders and links are dropped),
// in the data's platform order. Flag brb-highlights off, or a broken data file: { on: false } (the page shows nothing).
//
//   createBrbReel({ cfg?, flagOn, clipsFolder: () => dir | null, handles: () => { <platform>: handle }, now?, seed?, list? })
//     .json(canvas, { after }) -> the page document     .file(token) -> real path | null

import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIP_NAME } from '../posting/clips-source.mjs';
import { createPool, mulberry32 } from './guards.mjs';
import { BRB_CLIP_PATH } from './static.mjs';

export const BRB_FLAG = 'brb-highlights';
export const DEFAULT_BRB_REEL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'live', 'brb-reel.json');
const KINDS = Object.freeze(['short', 'montage', 'won-reel', 'impact-play']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = /^[a-f0-9]{16}$/;
const TOKENS_KEPT = 8;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** data/live/brb-reel.json -> a frozen config; throws a plain-words error on a bad document. */
export function parseBrbReelConfig(j) {
  const bad = (m) => { throw new Error(`brb-reel: ${m}`); };
  if (!isPlain(j)) bad('not an object');
  const num = (o, k, min, max, where) => { const v = o?.[k]; if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad(`${where}${k} must be ${min}..${max}`); return v; };
  if (!isPlain(j.kinds) || !Object.keys(j.kinds).length) bad('kinds missing');
  const kinds = {};
  for (const [k, w] of Object.entries(j.kinds)) {
    if (!KINDS.includes(k)) bad(`kinds: unknown kind ${k}`);
    kinds[k] = num(j.kinds, k, 0.01, 100, 'kinds.');
  }
  const text = {};
  for (const k of ['title', 'subtitle', 'ask']) {
    const v = j.text?.[k];
    if (typeof v !== 'string' || !v.trim() || v.length > 60) bad(`text.${k} must be 1..60 characters`);
    text[k] = v.trim();
  }
  if (!Array.isArray(j.platforms) || j.platforms.some((p) => typeof p !== 'string' || !/^[a-z]{1,16}$/.test(p))) bad('platforms must be a list of platform ids');
  const page = { pollMs: num(j.page, 'pollMs', 500, 60_000, 'page.'), fadeInMs: num(j.page, 'fadeInMs', 0, 599, 'page.'), fadeOutMs: num(j.page, 'fadeOutMs', 0, 399, 'page.'),
    socialRotateSec: num(j.page, 'socialRotateSec', 2, 120, 'page.'), maxClipSec: num(j.page, 'maxClipSec', 10, 1800, 'page.') };
  return Object.freeze({ version: String(j.version ?? ''), status: String(j.status ?? ''), kinds: Object.freeze(kinds), maxAgeDays: num(j, 'maxAgeDays', 1, 3650, ''),
    maxClips: num(j, 'maxClips', 1, 2000, ''), noRepeatLast: Number.isInteger(j.noRepeatLast) ? num(j, 'noRepeatLast', 0, 50, '') : bad('noRepeatLast must be a whole number'), listCacheSec: num(j, 'listCacheSec', 1, 3600, ''),
    text: Object.freeze(text), platforms: Object.freeze([...new Set(j.platforms)]), page: Object.freeze(page) });
}

export function loadBrbReelConfig(file = DEFAULT_BRB_REEL_FILE) {
  return parseBrbReelConfig(JSON.parse(readFileSync(file, 'utf8')));
}

const realFile = (p) => { try { const s = lstatSync(p); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
const realDir = (p) => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };

/** The clips folder's own reels that the BRB reel may play, newest day first:
 *  [{ id: <day>/<name>, file, kind, stem, canvas: 'h' | 'v', day }]. Only plain _h / _v files of the kinds in cfg.kinds
 *  (style variants _v-<style> are the same clip again), days within maxAgeDays of now, at most maxClips. Reads only. */
export function listOwnClips(folder, cfg, now = Date.now()) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || !realDir(folder)) return [];
  const oldest = new Date(now - cfg.maxAgeDays * 86_400_000).toISOString().slice(0, 10);
  const out = [];
  let days;
  try { days = readdirSync(folder).filter((d) => DAY.test(d) && d >= oldest).sort().reverse(); } catch { return []; }
  for (const day of days) {
    const dir = path.join(folder, day);
    if (!realDir(dir)) continue;
    let names;
    try { names = readdirSync(dir).sort(); } catch { continue; }
    for (const name of names) {
      const m = CLIP_NAME.exec(name);
      if (!m || !Object.hasOwn(cfg.kinds, m[2]) || (m[6] !== 'h' && m[6] !== 'v')) continue;
      const file = path.join(dir, name);
      if (!realFile(file)) continue;
      out.push({ id: `${day}/${name}`, file, kind: m[2], stem: `${day}/${m[1]}_${m[2]}_${m[3]}_${m[4]}_${m[5]}`, canvas: m[6], day });
      if (out.length >= cfg.maxClips) return out;
    }
  }
  return out;
}

/** The clips one canvas plays: V the vertical reels; H a clip's _h file when there is one, else its _v. */
export function clipsForCanvas(clips, canvas) {
  if (canvas === 'v') return clips.filter((c) => c.canvas === 'v');
  const byStem = new Map();
  for (const c of clips) { const had = byStem.get(c.stem); if (!had || (had.canvas === 'v' && c.canvas === 'h')) byStem.set(c.stem, c); }
  return [...byStem.values()];
}

/** The handles in the data's platform order: [{ platform, handle }]. */
export function socialsList(handles, platforms) {
  const h = isPlain(handles) ? handles : {};
  return platforms.filter((p) => typeof h[p] === 'string' && h[p].trim()).map((p) => ({ platform: p, handle: h[p].trim().slice(0, 60) }));
}

export function createBrbReel(opts) {
  const now = opts.now ?? Date.now;
  let cfg = opts.cfg ?? null;
  let cfgError = null;
  if (!cfg) { try { cfg = loadBrbReelConfig(opts.configFile); } catch (e) { cfgError = String(e?.message ?? e).slice(0, 200); opts.log?.(`BRB highlights off (${cfgError})`); } }
  const rng = mulberry32(Number.isInteger(opts.seed) ? opts.seed : (now() >>> 0));
  const list = opts.list ?? ((folder) => listOwnClips(folder, cfg, now()));
  let cache = { at: -Infinity, folder: null, clips: [] };
  const canvases = { h: { key: '', pool: null, history: [], byId: new Map(), cur: null }, v: { key: '', pool: null, history: [], byId: new Map(), cur: null } };
  const tokens = new Map(); // token -> file, the last TOKENS_KEPT handed out
  const flagOn = () => { try { return opts.flagOn?.(BRB_FLAG) === true; } catch { return false; } };

  function clips() {
    let folder = null;
    try { folder = opts.clipsFolder?.() ?? null; } catch { folder = null; }
    const t = now();
    if (folder !== cache.folder || t - cache.at >= cfg.listCacheSec * 1000) cache = { at: t, folder, clips: list(folder) };
    return cache.clips;
  }
  function pick(cv, items) {
    const st = canvases[cv];
    const key = items.map((c) => c.id).join('|');
    if (key !== st.key) {
      st.key = key;
      st.byId = new Map(items.map((c) => [c.id, c]));
      // the no-repeat history carries over a list change (a new clip or a deleted one must not reset it)
      if (st.pool) st.history = st.pool.history();
      st.pool = items.length ? createPool({ items: items.map((c) => ({ id: c.id, weight: cfg.kinds[c.kind] })), noRepeatLast: Math.min(cfg.noRepeatLast, Math.max(0, items.length - 1)), rng, history: st.history }) : null;
      if (st.cur && !st.byId.has(st.cur.id)) st.cur = null;
    }
    if (!st.pool) { st.cur = null; return null; }
    const c = st.byId.get(st.pool.pick());
    const token = randomBytes(8).toString('hex');
    tokens.set(token, c.file);
    while (tokens.size > TOKENS_KEPT) tokens.delete(tokens.keys().next().value);
    st.cur = { id: c.id, token, kind: c.kind, shape: c.canvas };
    return st.cur;
  }

  return {
    /** The page document for one canvas. after: the token of the clip that just ended (the page wants the next). */
    json(canvas, { after = null } = {}) {
      const cv = String(canvas ?? '').toLowerCase();
      if (cv !== 'h' && cv !== 'v') return { on: false };
      if (!cfg || !flagOn()) return { on: false, canvas: cv };
      const items = clipsForCanvas(clips(), cv);
      const st = canvases[cv];
      // a list change drops a current clip that is gone (pick() rebuilds the pool); the same clip stays until it ended
      const want = !st.cur || !items.some((c) => c.id === st.cur.id) || (typeof after === 'string' && after === st.cur.token);
      const cur = want ? pick(cv, items) : st.cur;
      let handles = {};
      try { handles = opts.handles?.() ?? {}; } catch { handles = {}; }
      return {
        on: true, canvas: cv,
        clip: cur ? { src: `${BRB_CLIP_PATH}${cur.token}`, token: cur.token, kind: cur.kind, shape: cur.shape } : null,
        clips: items.length,
        text: { ...cfg.text },
        socials: socialsList(handles, cfg.platforms),
        page: { ...cfg.page },
      };
    },
    /** The real file behind a token, while it is still a plain file inside the clips folder; else null. */
    file(token) {
      if (typeof token !== 'string' || !TOKEN.test(token) || !tokens.has(token) || !cfg || !flagOn()) return null;
      const f = tokens.get(token);
      try {
        const root = realpathSync(cache.folder);
        const real = realpathSync(f);
        if (!realFile(f) || !real.startsWith(root + path.sep) || path.extname(real).toLowerCase() !== '.mp4') return null;
        return real;
      } catch { return null; }
    },
    error: () => cfgError,
  };
}
