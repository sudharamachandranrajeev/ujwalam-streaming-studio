// SPDX-License-Identifier: GPL-3.0-or-later
// Imported element pops (D521, elements pack 2): the director of the Element pops page
// (pages/ujwalam-element-pops). It picks one of the user's ticked imported clips for an EXISTING event (live game
// events: kill, death, medal, multikill, win, mvp, revenge, loss; alert follow/sub/raid; the Mode title button; the
// D521 chat bursts) and asks the shared effect guards to play it (bridge.publishEffect: budget, claimed region,
// cooldown, flash, brake). The page reads /_ujwalam/element-pops.json?canvas=h|v and plays what was admitted, in the
// box of its use (never full screen, except the game mode title). Clip files are served by token only.
// Chat text is untrusted: it is only matched against the trigger words (element-uses chatMatches), never kept or sent.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createChatBurst, deathReacts, elementsFor, faceMayPlay, hasPhrase, loadUses, MISSION_THEME_FILE, modeTitleFor, placeRect, activeChatTriggers, useEntries, useSettings, words } from '../looks/element-uses.mjs';
import { itemFile, readLibrary } from '../looks/elements.mjs';
import { readLooks } from '../looks/overrides.mjs';
import { mulberry32 } from './guards.mjs';

export const ELEMENT_POPS_PATH = '/_ujwalam/element-pops.json';
export const ELEMENT_POP_FILE_PATH = '/_ujwalam/element-pop/';
export const POP_FLAGS = Object.freeze({ master: 'element-pops', face: 'element-face-reactions' });
/** use -> guard effect name (data/effects/guards.json) */
export const USE_EFFECTS = Object.freeze({ 'mode-title': 'el-mode-title', 'kill-pop': 'el-kill-pop', 'ko-pop': 'el-ko-pop', 'streak-badge': 'el-streak-badge',
  'win-badge': 'el-win-badge', sweep: 'el-sweep', 'alert-banner': 'el-alert-banner', 'camera-frame': 'el-cam-frame', 'face-reaction': 'el-face' });
/** event-core alert kinds -> the alert box kinds (services/overlay-server/pages/ujwalam-alert-box/alerts.js) */
export const ALERT_KIND_MAP = Object.freeze({ 'alert.follow': 'follow', 'alert.sub': 'sub', 'alert.resub': 'sub', 'alert.giftsub': 'gift', 'alert.raid': 'raid',
  'alert.membership': 'member', 'alert.bits': 'donation', 'alert.superchat': 'donation' });
const CACHE_MS = 5000;
const KEEP_MS = 10_000;

/** opts: { dataDir, flagOn(id), publish(name, meta) -> { ok }, uses?, theme?, now?, seed?, log?, camera?: () => { h, v } rects } */
export function createElementPops(opts) {
  const uses = opts.uses ?? loadUses();
  const theme = opts.theme ?? JSON.parse(readFileSync(MISSION_THEME_FILE, 'utf8')).canvases;
  const now = opts.now ?? Date.now;
  const rng = mulberry32(opts.seed ?? 20261212);
  const on = (id) => { try { return opts.flagOn(id) === true; } catch { return false; } };
  const tokens = new Map(); // token -> item id
  const tokenOf = new Map(); // item id -> token
  const plays = []; // { seq, effect, id, use, token, at, ms }
  const face = { lastAt: -Infinity, showingUntil: -Infinity };
  const deaths = { streak: 0, deaths: [] };
  const bursts = new Map(); // trigger id -> burst counter (rebuilt when the burst size changes)
  let seq = 0, cache = null;
  // A new id per process: seq numbers restart at 1 after an overlay restart, so the page clears its seen list when it changes.
  const startId = opts.startId ?? randomBytes(4).toString('hex');

  function state() {
    const t = now();
    if (cache && t - cache.at < CACHE_MS) return cache;
    let items = [], looks = {};
    try { items = readLibrary(opts.dataDir).items; } catch { items = []; }
    try { looks = readLooks(opts.dataDir); } catch { looks = {}; }
    cache = { at: t, items, looks, entries: useEntries(uses, items, looks) };
    return cache;
  }
  const ruleUses = () => ({ ...uses, deathRule: useSettings(state().looks, uses).deathRule });
  const pick = (list) => list[Math.floor(rng() * list.length)] ?? null;
  function tokenFor(id) {
    if (!tokenOf.has(id)) { const k = randomBytes(8).toString('hex'); tokenOf.set(id, k); tokens.set(k, id); }
    return tokenOf.get(id);
  }
  function play(entry, source) {
    const effect = USE_EFFECTS[entry.use];
    if (!effect || !entry.ticked) return { ok: false, reason: 'off' };
    let r;
    // D521 review: the clip's measured flash rate counts toward the canvas limit (unknown: the most a clip may have)
    const flashesPerSec = entry.flashPerSec ?? uses.maxFlashPerSec ?? 3;
    try { r = opts.publish(effect, { source, flashesPerSec }); } catch { r = { ok: false, reason: 'error' }; }
    if (!r?.ok) return r ?? { ok: false };
    const t = now();
    plays.push({ seq: ++seq, effect, id: entry.id, use: entry.use, token: tokenFor(entry.id), at: t, ms: entry.ms ?? uses.uses[entry.use].maxMs });
    while (plays.length && t - plays[0].at > KEEP_MS) plays.shift();
    if (entry.use === 'face-reaction') { face.lastAt = t; face.showingUntil = t + (entry.ms ?? 3000); }
    return { ok: true, seq };
  }
  function playFace(list, source) {
    if (!on(POP_FLAGS.master) || !on(POP_FLAGS.face) || !list.length || !faceMayPlay(uses, face, now())) return { ok: false, reason: 'face-rest' };
    return play(pick(list), source);
  }
  function onEvent(event, source) {
    if (!on(POP_FLAGS.master)) return { ok: false, reason: 'flag-off' };
    const all = elementsFor(uses, state().entries.filter((e) => e.ticked), event);
    const faces = all.filter((e) => e.use === 'face-reaction');
    const pops = all.filter((e) => e.use !== 'face-reaction');
    const r = pops.length ? play(pick(pops), source) : { ok: false, reason: 'none' };
    let f = null;
    if (faces.length && (event !== 'death' || deathReacts(ruleUses(), deaths, now()))) f = playFace(faces, source);
    return { ...r, face: f };
  }
  function playModeTitle(mode, source = 'manual') {
    if (!on(POP_FLAGS.master)) return { ok: false, reason: 'flag-off' };
    const e = modeTitleFor(state().entries.filter((x) => x.ticked), typeof mode === 'string' ? mode.slice(0, 40) : null);
    return e ? play(e, source) : { ok: false, reason: 'no-title' };
  }

  return {
    /** D494 live game event frame data { event, ... }. */
    onGame(d) {
      const ev = d?.event;
      if (typeof ev !== 'string') return null;
      if (ev === 'kill') deaths.streak++;
      if (ev === 'win' || ev === 'loss') for (const b of bursts.values()) b.gameEvent(ev, now());
      // keep the death count even with the pops off (D521 review), so turning them on mid-match judges the right streak
      if (ev === 'death' && (!on(POP_FLAGS.master) || !state().entries.some((e) => e.use === 'face-reaction' && e.ticked && e.events?.includes('death')))) deathReacts(ruleUses(), deaths, now()); // keep the count
      if (ev === 'match_mode') return playModeTitle(typeof d?.label === 'string' ? d.label : null, 'game');
      return onEvent(ev, 'game');
    },
    /** event-core alert (kind alert.*). */
    onAlert(e) {
      const k = ALERT_KIND_MAP[e?.kind];
      return k ? onEvent(`alert:${k}`, 'alert') : null;
    },
    /** chat.message: matched against the D521 triggers the user has on; the text is never kept. */
    onChat(e) {
      const who = e?.user?.platformUserId ?? e?.user?.displayName;
      if (!on(POP_FLAGS.master) || !on(POP_FLAGS.face) || typeof who !== 'string' || !who) return null;
      const viewer = `${String(e.platform ?? '')}:${who}`;
      const st = state();
      const { minViewers } = useSettings(st.looks, uses);
      for (const t of activeChatTriggers(uses, st.looks)) {
        const key = `${t.id}:${minViewers}`;
        if (!bursts.has(key)) bursts.set(key, createChatBurst(t, { ...uses.chatTriggers.burst, minViewers }));
        if (!bursts.get(key).hit(viewer, e?.text, now())) continue;
        const faces = st.entries.filter((x) => x.use === 'face-reaction' && x.ticked && t.reaction.some((w) => hasPhrase(words(x.name), w)));
        return { trigger: t.id, ...playFace(faces, 'chat') };
      }
      return null;
    },
    /** The Mode title button or match_mode game event: mode (e.g. "control") or null for the generic title. */
    modeTitle(mode, source = 'manual') { return playModeTitle(mode, source); },
    /** A use effect by name (host effect.fire, the fx test): one ticked clip of that use, through the guards. */
    fire(name) {
      if (!on(POP_FLAGS.master)) return { ok: false, reason: 'flag-off' };
      const use = Object.keys(USE_EFFECTS).find((u) => USE_EFFECTS[u] === name);
      if (!use) return { ok: false, reason: 'unknown-effect' };
      const list = state().entries.filter((e) => e.ticked && e.use === use);
      return list.length ? play(pick(list), 'manual') : { ok: false, reason: 'none' };
    },
    /** The page's snapshot: the admitted plays still running, each with its box on this canvas. Numbers and tokens only. */
    json(canvas) {
      const cv = canvas === 'v' ? 'v' : 'h';
      const t = now();
      const cam = typeof opts.camera === 'function' ? opts.camera()?.[cv] ?? null : null;
      const live = plays.filter((p) => t - p.at < p.ms);
      return { on: on(POP_FLAGS.master), start: startId, plays: live.map((p) => ({ seq: p.seq, use: p.use, url: `${ELEMENT_POP_FILE_PATH}${p.token}`,
        rect: placeRect(uses, uses.uses[p.use].place, cv, theme, cam), ms: p.ms, elapsedMs: Math.round(t - p.at) })) };
    },
    /** token -> the clip's real file (.webm inside the library folder only) or null. */
    file(token) {
      const id = tokens.get(token);
      if (!id) return null;
      const it = state().items.find((x) => x.id === id);
      const f = it ? itemFile(opts.dataDir, it) : null;
      return f && path.extname(f).toLowerCase() === '.webm' && existsSync(f) && statSync(f).isFile() ? f : null;
    },
    /** use -> { h, v } normalised box of its place on the default theme (the guard region rects). */
    placeOf(use) {
      const u = uses.uses[use];
      if (!u) return null;
      const h = placeRect(uses, u.place, 'h', theme), v = placeRect(uses, u.place, 'v', theme);
      return h && v ? { h, v } : null;
    },
    entries: () => state().entries,
    forget() { cache = null; },
  };
}
