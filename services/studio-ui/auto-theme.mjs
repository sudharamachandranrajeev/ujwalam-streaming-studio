// SPDX-License-Identifier: GPL-3.0-or-later
// Stream theme: the live picker, Keep this theme, Shuffle now and the automatic theme (theme packs plan 2026-12-13,
// TP4, D523). The studio UI server is the one writer of the live overlay theme (<dataDir>/live/overlay-theme.json,
// services/overlay-server/overlay-themes.mjs createThemeState); the overlay server serves it to every page.
//
// Themes: services/overlay-server/overlay-themes.mjs liveThemes(): the theme packs (data/overlay-themes, each with its
// own switch theme-pack-<id>), the brand themes (data/live/auto-theme.json brandThemes) and every studio colour theme
// (data/themes). A pack whose switch is off is not offered and not picked.
// Automatic (flag theme-auto, only while live): on the status tick, through the theme engine
// (services/themes/theme-engine.mjs):
//   which   eligibleThemes: pack switches, seasonal windows, light themes out of the lobby, match and post-match
//           (the automatic scenes state, services/studio-ui/auto-scenes.mjs view().state)
//   weight  game affinity (data/games/<profile game>/themes.json suited) + how close the game picture's main colour is
//           (the live clipper's picture-still state accent, <dataDir>/live/picture-still.state.json, at most
//           paletteStaleSec old; none while live clips are off) + seeded pool, no repeat of the last noRepeatLast
//   when    autoChangeAllowed: not with Keep this theme on, not while a camera pop or SITREP card is up, at least
//           minGapMinutes after the last change of any kind (a manual pick too), and only at a scene switch or a quiet
//           moment (in a match: only at a scene switch; going live counts as one)
// The user wins: a pick in the studio or on the control page applies at once; Shuffle now picks with the engine at once.
// The colours reach the pages on their next poll (relay/theme-follow.js, every 2 s), H and V alike.
// Log: the last 60 decisions in memory (GET /ui/api/theme; theme ids, reasons and times only).
//
// Routes (POSTs pass the server's Origin + CSRF checks first):
//   GET  /ui/api/theme          { on, flag, current, source, locked, at, role, themes: [{ id, name, dark, kind, accent,
//                                 eligible, suited }], config: { version, status, minGapMinutes }, log, error }
//   POST /ui/api/theme/set      { theme: id | null }   the user's pick (null: the pages' own brand theme)
//   POST /ui/api/theme/lock     { locked: bool }       Keep this theme
//   POST /ui/api/theme/shuffle  {}                     Shuffle now
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createThemeState, liveThemes, loadAutoThemeConfig } from '../overlay-server/overlay-themes.mjs';
import { autoChangeAllowed, eligibleThemes, pickTheme } from '../themes/theme-engine.mjs';
import { seededRandom } from '../event-core/auto-scenes.mjs';
import { PICTURE_STILL_FILE } from './auto-scenes.mjs';

export const AUTO_THEME_FLAG = 'theme-auto';
export const THEME_ROUTES = Object.freeze(['/ui/api/theme', '/ui/api/theme/set', '/ui/api/theme/lock', '/ui/api/theme/shuffle']);
const GAMES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'games');
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HEX_RE = /^#[0-9a-f]{6}$/;
const LIST_MS = 30_000; // the theme files are read again at most this often (and on every GET)
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** data/games/<id>/themes.json suited ids, or []. */
export function readSuited(gameId, dir = GAMES_DIR) {
  if (typeof gameId !== 'string' || !/^[a-z0-9-]{1,32}$/.test(gameId)) return [];
  try {
    const j = JSON.parse(readFileSync(path.join(dir, gameId, 'themes.json'), 'utf8'));
    return Array.isArray(j?.suited) ? j.suited.filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 64) : [];
  } catch { return []; }
}

/** The game picture's main colour from the live clipper's state file, when at most staleMs old; else null. */
export function readFeedAccent(dataDir, nowMs, staleMs) {
  if (typeof dataDir !== 'string') return null;
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, PICTURE_STILL_FILE), 'utf8'));
    if (!isPlain(j) || !Number.isFinite(j.atMs) || Math.abs(nowMs - j.atMs) > staleMs) return null;
    return typeof j.accent === 'string' && HEX_RE.test(j.accent) ? j.accent : null;
  } catch { return null; }
}

/** opts: { flags?: { isOn }, dataDir?, json, gameId?: () => id | null, autoScenes?: { view, moment }, now?, rng?, log?,
 *  cfg?, themes?: () => { list } (tests), packDir?, uiDir? } */
export function createAutoTheme(opts) {
  const now = opts.now ?? Date.now;
  const say = opts.log ?? (() => {});
  const flagOn = (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  let cfg = null; let cfgError = null;
  try { cfg = opts.cfg ?? loadAutoThemeConfig(); } catch (e) { cfgError = String(e?.message ?? e).slice(0, 200); say(`[studio-ui] auto-theme: brand themes and automatic picks off (${cfgError})`); }
  const rng = opts.rng ?? seededRandom(now() >>> 0);
  let memo = { at: -Infinity, list: [] };
  const allThemes = (fresh = false) => {
    if (fresh || now() - memo.at >= LIST_MS) {
      try { memo = { at: now(), list: (opts.themes ?? (() => liveThemes({ packDir: opts.packDir, uiDir: opts.uiDir, cfg })))().list }; } catch (e) { say(`[studio-ui] auto-theme: theme list (${e?.message ?? e})`); }
    }
    return memo.list;
  };
  const packFlags = (list) => Object.fromEntries(list.filter((t) => t.flag).map((t) => [t.flag, flagOn(t.flag)]));
  /** Listed themes the user may pick now: a pack only while its own switch is on. */
  const available = (fresh = false) => { const list = allThemes(fresh); const f = packFlags(list); return list.filter((t) => !t.flag || f[t.flag] === true); };
  const state = createThemeState({ dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null, list: () => available(), now });
  let history = [];
  const log = [];
  let lastWhy = null;
  let lastActive = null;
  let wasLive = false;
  let busy = null;

  function note(e) {
    log.push({ at: new Date(now()).toISOString(), ...e });
    if (log.length > 60) log.splice(0, log.length - 60);
  }
  const role = () => { try { return opts.autoScenes?.view?.()?.state ?? null; } catch { return null; } };
  const remember = (id) => { if (id) history = [...history.filter((x) => x !== id), id].slice(-8); };

  /** The engine's pick for the role now, or null. */
  function pick(r) {
    const list = allThemes();
    const ids = new Set(eligibleThemes(list, { role: r, flags: packFlags(list), date: new Date(now()) }));
    const cands = list.filter((t) => ids.has(t.id)).map((t) => ({ id: t.id, accent: t.accent }));
    const cur = state.current();
    const pool = cands.length > 1 ? cands.filter((c) => c.id !== cur) : cands; // a change is a change
    const feedAccent = cfg ? readFeedAccent(opts.dataDir, now(), cfg.paletteStaleSec * 1000) : null;
    let gameId = null;
    try { gameId = opts.gameId?.() ?? null; } catch { gameId = null; }
    const r2 = pickTheme(pool, { suited: readSuited(gameId), feedAccent, history, rng, noRepeatLast: Math.min(cfg?.noRepeatLast ?? 2, Math.max(0, pool.length - 1)) });
    return r2 ? { ...r2, feedAccent, game: gameId } : null;
  }

  function step(hs) {
    const live = hs?.live === true;
    const active = Array.isArray(hs?.canvases) ? hs.canvases.map((c) => (typeof c?.active === 'string' ? c.active : '')).join('|') : '';
    const switched = lastActive !== null && active !== lastActive;
    lastActive = active;
    const wentLive = live && !wasLive;
    wasLive = live;
    if (dropSwitchedOffPack(live)) return;
    if (!live || !cfg || !flagOn(AUTO_THEME_FLAG)) { lastWhy = null; return; }
    const r = role();
    const m = (() => { try { return opts.autoScenes?.moment?.() ?? {}; } catch { return {}; } })();
    const isBusy = hs?.campop?.up === true || m.cameraPop === true || m.sitrep === true;
    const st = state.state();
    const g = autoChangeAllowed({ now: now(), lastChangeAt: st.at, locked: st.locked, busy: isBusy, atSceneSwitch: switched || wentLive, quiet: !isBusy && r !== 'match', minGapMs: cfg.minGapMinutes * 60_000 });
    if (!g.ok) {
      if (g.reason !== lastWhy) { lastWhy = g.reason; note({ kind: 'wait', role: r, why: g.reason }); }
      return;
    }
    const p = pick(r);
    if (!p) { noteOnce({ kind: 'skip', role: r, why: 'no theme can be picked now' }); return; }
    // touch: picking the theme already on air (the only one that fits) counts as done, so the gap starts again
    // instead of the same pick on every 1 s tick
    const res = state.set(p.id, { source: 'auto', touch: true });
    if (!res.ok) { noteOnce({ kind: 'skip', role: r, why: `not set (${res.reason})` }); return; }
    history = p.history;
    if (!res.changed) { noteOnce({ kind: 'keep', role: r, theme: p.id, why: 'the theme on air is the only one that fits' }); return; }
    lastWhy = null;
    note({ kind: 'auto', role: r, theme: p.id, why: switched || wentLive ? 'at a scene switch' : 'at a quiet moment', weights: p.weights, ...(p.feedAccent ? { feedAccent: p.feedAccent } : {}) });
  }

  /** A log line only when the reason changed since the last one (wait, skip and keep would repeat every tick). */
  function noteOnce(e) {
    if (e.why === lastWhy) return;
    lastWhy = e.why;
    note(e);
  }

  /** The theme on air belongs to a pack whose switch was just turned off: pick again through the engine (automatic
   *  theme on and live) or go back to the pages' own brand theme. True when it changed something. */
  function dropSwitchedOffPack(live) {
    const cur = state.current();
    if (!cur) return false;
    const t = allThemes().find((x) => x.id === cur);
    if (!t?.flag || flagOn(t.flag)) return false;
    const p = live && cfg && flagOn(AUTO_THEME_FLAG) ? pick(role()) : null;
    const res = state.set(p ? p.id : null, { source: 'auto' });
    if (!res.ok) return false;
    if (p) history = p.history;
    lastWhy = null;
    note({ kind: 'pack-off', role: role(), theme: p ? p.id : null, why: `the ${t.name} pack was switched off` });
    return true;
  }

  /** Status tick (hs = host.status). Never throws; one at a time. */
  async function sync(hs) {
    if (!isPlain(hs) || busy) return;
    busy = Promise.resolve().then(() => step(hs)).catch((e) => say(`[studio-ui] auto-theme: ${String(e?.message ?? e).slice(0, 120)}`)).finally(() => { busy = null; });
    await busy;
  }

  // D523 TP3 clips: the plain notes of the live pack's clips (what falls back to the shared look and why), shown under the
  // Theme pack clips switch; [] while the switch is off or the theme has no pack
  function packNotes() {
    try { const n = opts.packNotes?.(); return Array.isArray(n) ? n.filter((x) => typeof x === 'string').slice(0, 12) : []; } catch { return []; }
  }
  function view(fresh = false) {
    const list = allThemes(fresh);
    const r = role();
    const f = packFlags(list);
    const ok = new Set(eligibleThemes(list, { role: r, flags: f, date: new Date(now()) }));
    let gameId = null;
    try { gameId = opts.gameId?.() ?? null; } catch { gameId = null; }
    const suited = new Set(readSuited(gameId));
    const st = state.state();
    return {
      on: flagOn(AUTO_THEME_FLAG), flag: AUTO_THEME_FLAG, current: st.theme, source: st.source, locked: st.locked, at: st.at, role: r,
      themes: list.filter((t) => !t.flag || f[t.flag] === true).map((t) => ({ id: t.id, name: t.name, dark: t.dark, kind: t.kind, accent: t.accent, eligible: ok.has(t.id), suited: suited.has(t.id) })),
      config: cfg ? { version: cfg.version, status: cfg.status, minGapMinutes: cfg.minGapMinutes } : null, log: log.slice(-60), error: cfgError,
      packNotes: packNotes(),
    };
  }

  async function handle(method, route, body, res) {
    if (!THEME_ROUTES.includes(route)) return false;
    const { json } = opts;
    if (method === 'GET' && route === '/ui/api/theme') { json(res, 200, view(true)); return true; }
    if (method !== 'POST' || route === '/ui/api/theme') return false;
    if (typeof opts.dataDir !== 'string') { json(res, 409, { error: 'no-data-dir' }); return true; }
    const bad = () => { json(res, 400, { error: 'bad-params' }); return true; };
    if (!isPlain(body)) return bad();
    try {
      if (route === '/ui/api/theme/set') {
        if (Object.keys(body).some((k) => k !== 'theme') || !(body.theme === null || (typeof body.theme === 'string' && ID_RE.test(body.theme) && body.theme.length <= 40))) return bad();
        available(true);
        const r = state.set(body.theme, { source: 'manual' });
        if (!r.ok) { json(res, 404, { error: r.reason }); return true; }
        remember(body.theme);
        note({ kind: 'manual', theme: body.theme, why: 'picked by the user' });
        json(res, 200, { ok: true, changed: r.changed, theme: view() });
        return true;
      }
      if (route === '/ui/api/theme/lock') {
        if (Object.keys(body).some((k) => k !== 'locked') || typeof body.locked !== 'boolean') return bad();
        state.lock(body.locked);
        note({ kind: 'lock', why: body.locked ? 'Keep this theme on' : 'Keep this theme off' });
        json(res, 200, { ok: true, theme: view() });
        return true;
      }
      if (route === '/ui/api/theme/shuffle') {
        if (Object.keys(body).length) return bad();
        allThemes(true);
        const p = pick(role());
        if (!p) { json(res, 409, { error: 'no-theme' }); return true; }
        const r = state.set(p.id, { source: 'manual' });
        if (!r.ok) { json(res, 404, { error: r.reason }); return true; }
        history = p.history;
        note({ kind: 'shuffle', theme: p.id, why: 'Shuffle now', weights: p.weights });
        json(res, 200, { ok: true, theme: view() });
        return true;
      }
    } catch (e) {
      json(res, 500, { error: 'not-saved', detail: String(e?.code ?? e?.message ?? e).slice(0, 80) });
      return true;
    }
    return false;
  }

  /** For the status snapshot (ids only, no file reads beyond the cached state). */
  // For the status snapshot: no flag read here (a flag read on every snapshot re-checks settings.json and turned the
  // user's own settings save into an extra data-reload task, studio-tasks test).
  function brief() {
    const st = state.state();
    return { current: st.theme, locked: st.locked };
  }

  /** The theme ids the user may pick now (Settings previews, D527). */
  const themeIds = () => available().map((t) => t.id);
  return { sync, view, brief, handle, state, themeIds };
}
