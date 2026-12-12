// SPDX-License-Identifier: GPL-3.0-or-later
// Imported element uses (D517 Looks follow-up, elements pack 2). Pure: reads data files only, no network, no timers.
// data/look-settings/element-uses.json says what an imported clip is good for (a suggested use from the words of its
// file name), which EXISTING events it may follow, and where it may show: a box in the game picture kept clear of the
// game's HUD zones (data/games/<id>/hud-zones.json), mapped onto the H or V canvas with the game layer's place
// (data/overlays/mission-theme.json). Only a use marked fullScreen (the game mode title) may cover the canvas.
// The user ticks or unticks each element in Looks; nothing here plays anything.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO } from './overrides.mjs';

export const USES_FILE = path.join(REPO, 'data', 'look-settings', 'element-uses.json');
export const MISSION_THEME_FILE = path.join(REPO, 'data', 'overlays', 'mission-theme.json');
export const hudZonesFile = (game) => path.join(REPO, 'data', 'games', game, 'hud-zones.json');
export const liveEventsFile = (game) => path.join(REPO, 'data', 'games', game, 'live-events.json');
/** The alert box kinds that have a graphic (services/overlay-server/pages/ujwalam-alert-box/alerts.js GRAPHIC_TYPES). */
// the alert box kinds (pages/ujwalam-alert-box/alerts.js); event-core names map onto them in overlay-server/element-pops.mjs
export const ALERT_KINDS = Object.freeze(['follow', 'sub', 'gift', 'raid', 'member', 'donation']);
/** Buttons and looks an element may follow besides game events (each exists in the studio already, or is the manual
 *  mode title button this pack adds: no detector event is made). */
export const OTHER_TRIGGERS = Object.freeze(['manual:mode-title', 'look:camera-pops']);
const USE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const BOX = (b) => Array.isArray(b) && b.length === 4 && b.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) && b[2] > 0 && b[3] > 0
  && b[0] + b[2] <= 1.0001 && b[1] + b[3] <= 1.0001;

/** Lower-case words of a file name or path ("Team_Deathmatch_typography" -> ["team", "deathmatch", "typography"]). */
export function words(s) { return String(s ?? '').toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '').split(/[^a-z0-9]+/).filter(Boolean); }
/** true when the phrase's words come one after another in ws. */
export function hasPhrase(ws, phrase) {
  const p = words(phrase);
  if (!p.length) return false;
  for (let i = 0; i + p.length <= ws.length; i++) if (p.every((w, j) => ws[i + j] === w)) return true;
  return false;
}

const overlaps = (a, z) => a[0] < z.x1 && a[0] + a[2] > z.x0 && a[1] < z.y1 && a[1] + a[3] > z.y0;

/** Throws RangeError on a bad uses file (unknown events, a non-full-screen use over the canvas, a box over the HUD). */
export function validateUses(u, { liveEvents, hudZones }) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isPlain(u) || u.version !== 1) throw new RangeError('element uses: version must be 1');
  if (!(u.maxFlashPerSec > 0 && u.maxFlashPerSec <= 3)) bad('maxFlashPerSec must be above 0 and at most 3 (flash safety)');
  const known = new Set([...liveEvents, ...ALERT_KINDS.map((k) => `alert:${k}`), ...OTHER_TRIGGERS]);
  const places = isPlain(u.places) ? u.places : {};
  for (const [id, p] of Object.entries(places)) {
    if (!BOX(p?.box)) { bad(`places.${id}.box`); continue; }
    if (!['canvas', 'game', 'camera'].includes(p.space)) bad(`places.${id}.space`);
    if (p.vCanvasBox !== undefined && !BOX(p.vCanvasBox)) bad(`places.${id}.vCanvasBox`);
    if (p.space === 'game') {
      for (const z of hudZones) if (overlaps(p.box, z.box)) bad(`places.${id} covers the HUD zone ${z.id}`);
      if (!(p.maxAreaFrac > 0 && p.maxAreaFrac <= 0.12)) bad(`places.${id}.maxAreaFrac must be above 0 and at most 0.12`);
      else if (p.box[2] * p.box[3] > p.maxAreaFrac + 1e-9) bad(`places.${id} is bigger than its maxAreaFrac`);
    }
  }
  if (!isPlain(u.uses) || !Object.keys(u.uses).length) bad('uses');
  for (const [id, x] of Object.entries(isPlain(u.uses) ? u.uses : {})) {
    if (!USE_ID.test(id)) bad(`uses.${id}: id`);
    if (typeof x?.label !== 'string' || !x.label) bad(`uses.${id}.label`);
    if (typeof x?.fullScreen !== 'boolean') bad(`uses.${id}.fullScreen`);
    const p = places[x?.place];
    if (!p) bad(`uses.${id}.place: unknown place`);
    else if (p.space === 'canvas' && x.fullScreen !== true) bad(`uses.${id}: only a full-screen use may take the whole canvas`);
    if (!Array.isArray(x?.events) || !x.events.length) bad(`uses.${id}.events`);
    else for (const e of x.events) if (!known.has(e)) bad(`uses.${id}: event ${e} does not exist (events are never invented)`);
    const cap = x?.fullScreen ? 5000 : 3000;
    if (!Number.isInteger(x?.maxMs) || x.maxMs < 400 || x.maxMs > cap) bad(`uses.${id}.maxMs must be 400..${cap}`);
  }
  for (const r of Array.isArray(u.rules) ? u.rules : []) {
    if (!u.uses?.[r?.use]) bad(`rules: unknown use ${r?.use}`);
    if (!Array.isArray(r?.words) || !r.words.length) bad('rules: words');
  }
  for (const r of Array.isArray(u.faceRules) ? u.faceRules : []) {
    if (!Array.isArray(r?.words) || !r.words.length || !Array.isArray(r.events)) bad('faceRules');
    else for (const e of r.events) if (!u.uses?.['face-reaction']?.events.includes(e)) bad(`faceRules: event ${e} is not a face-reaction event`);
  }
  const face = u.uses?.['face-reaction'];
  if (face && (face.fullScreen !== false || face.private !== true || !(face.cooldownMs >= 45000) || face.oneAtATime !== true)) bad('uses.face-reaction: never full screen, private, one at a time, cooldown at least 45 s');
  for (const t of Array.isArray(u.chatTriggers?.rules) ? u.chatTriggers.rules : []) {
    if (typeof t?.id !== 'string' || !USE_ID.test(t.id)) bad('chatTriggers: id');
    if (t?.enabled === true && t?.approved !== true) bad(`chatTriggers.${t?.id}: a new trigger stays off until the user approves it`);
    if (!Array.isArray(t?.words) || !t.words.length || !t.words.every((w) => typeof w === 'string' && w.length <= 20)) bad(`chatTriggers.${t?.id}: words`);
    if (!Array.isArray(t?.reaction) || !t.reaction.length) bad(`chatTriggers.${t?.id}: reaction`);
    for (const e of t?.afterEvents ?? []) if (!liveEvents.includes(e)) bad(`chatTriggers.${t?.id}: event ${e} does not exist`);
  }
  if (u.chatTriggers) {
    const b = u.chatTriggers.burst;
    if (!Number.isInteger(b?.minViewers) || b.minViewers < 1 || b.minViewers > 5 || !(b?.windowSec >= 5 && b.windowSec <= 120) || !(b?.viewerRepeatSec >= 60)) bad('chatTriggers.burst: minViewers 1..5, windowSec 5..120, viewerRepeatSec at least 60');
  }
  if (!Array.isArray(u.modes) || !u.modes.every((m) => typeof m?.mode === 'string' && Array.isArray(m.words) && m.words.length)) bad('modes');
  if (!u.uses?.['mode-title']?.fullScreen) bad('uses.mode-title must exist and be full screen');
  if (errs.length) throw new RangeError(`invalid element uses: ${errs.join('; ')}`);
  return u;
}

/** Loads and checks the uses file with the game's live events and HUD zones. */
export function loadUses({ file = USES_FILE } = {}) {
  const u = JSON.parse(readFileSync(file, 'utf8'));
  const game = typeof u?.game === 'string' && /^[a-z0-9-]{1,32}$/.test(u.game) ? u.game : 'codm';
  const liveEvents = JSON.parse(readFileSync(liveEventsFile(game), 'utf8')).events.map((e) => e.id);
  const hudZones = JSON.parse(readFileSync(hudZonesFile(game), 'utf8')).zones;
  return validateUses(u, { liveEvents, hudZones });
}

/** The game mode a name is a title for (lower case, e.g. "search and destroy"), or null. */
export function modeOf(uses, name) {
  const ws = words(name);
  for (const m of uses.modes) if (m.words.some((p) => hasPhrase(ws, p))) return m.mode;
  return null;
}

/** The suggested use of an imported item from its file name and source path: { use, mode } (mode only for titles),
 *  or null (no rule matched: the user picks). A file in a game mode folder or with title words and no known mode is
 *  the generic title (mode null). */
export function suggestUse(uses, item) {
  if (item?.kind !== 'video') return null;
  const name = `${item.name ?? ''}`;
  const src = `${item.source ?? ''}`;
  const sw = words(src.replaceAll('\\', '/').split('/').slice(0, -1).join(' '));
  const ws = words(name);
  if ((uses.faceFolderWords ?? []).some((p) => hasPhrase(sw, p))) { // the streamer's own face: local only, never shown in full
    const r = (uses.faceRules ?? []).find((x) => x.words.some((p) => hasPhrase(ws, p)));
    return { use: 'face-reaction', mode: null, private: true, events: r ? [...r.events] : [] };
  }
  const mode = modeOf(uses, name);
  if (mode) return { use: 'mode-title', mode };
  if ((uses.modeFolderWords ?? []).some((p) => hasPhrase(sw, p))) return { use: 'mode-title', mode: null };
  if ((uses.genericTitleWords ?? []).some((p) => hasPhrase(ws, p) && ws[0] === words(p)[0])) return { use: 'mode-title', mode: null };
  for (const r of uses.rules) if (r.words.some((p) => hasPhrase(ws, p))) return { use: r.use, mode: null };
  return null;
}

/** The title to show for a mode: the ticked title of that mode, else a ticked generic title, else null.
 *  entries: [{ id, use, mode, ticked }]. Several matching: the first by id (stable). */
export function modeTitleFor(entries, mode) {
  const titles = entries.filter((e) => e.use === 'mode-title' && e.ticked !== false).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const m = typeof mode === 'string' ? mode.trim().toLowerCase() : null;
  return (m && titles.find((e) => e.mode === m)) || titles.find((e) => !e.mode) || null;
}

/** Elements that may play for an event: ticked, with a use that lists the event. */
export function elementsFor(uses, entries, event) {
  return entries.filter((e) => e.ticked !== false && uses.uses[e.use]?.events.includes(event) && (!Array.isArray(e.events) || e.events.includes(event)));
}

/** Face reactions: one at a time and at most one per cooldownMs. state: { lastAt, showingUntil }; -> true when one may
 *  start at `now` (the caller then sets lastAt and showingUntil). The shared effect budget still decides after this. */
export function faceMayPlay(uses, state, now) {
  const u = uses.uses['face-reaction'];
  if (!u) return false;
  if (Number.isFinite(state?.showingUntil) && now < state.showingUntil) return false;
  return !Number.isFinite(state?.lastAt) || now - state.lastAt >= u.cooldownMs;
}

/** Does one chat message hold a word of the rule? Whole words, case ignored; an emoji word matches anywhere. The text
 *  is only tested here, never kept or shown. */
export function chatMatches(rule, text) {
  const t = String(text ?? '').slice(0, 500).toLowerCase();
  const ws = new Set(t.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  return rule.words.some((w) => (/^[\p{L}\p{N}]+$/u.test(w) ? ws.has(w.toLowerCase()) : t.includes(w)));
}

/** Creates a burst counter for one rule: hit(viewerKey, text, now) -> true when minViewers (setting 1-5, default 1) DIFFERENT viewers sent a
 *  matching word within windowSec (one viewer repeating counts once). Keeps only viewer keys and times. After a
 *  burst fires the window starts again. afterEvents: the rule counts only within afterWithinSec of one of those
 *  events (gameEvent(name, now) tells it). */
export function createChatBurst(rule, burst) {
  const seen = new Map(); // viewer -> last match time
  const fired = new Map(); // viewer -> when a burst they were in fired (the same viewer cannot loop the rule)
  let lastEventAt = -Infinity;
  return {
    gameEvent(name, now) { if ((rule.afterEvents ?? []).includes(name)) lastEventAt = now; },
    hit(viewer, text, now) {
      if (rule.afterEvents?.length && now - lastEventAt > (rule.afterWithinSec ?? 120) * 1000) return false;
      if (typeof viewer !== 'string' || !viewer || !chatMatches(rule, text)) return false;
      const repeatMs = (burst.viewerRepeatSec ?? 300) * 1000;
      for (const [k, at] of fired) if (now - at >= repeatMs) fired.delete(k); // D521 review: the map never grows past the window
      if (now - (fired.get(viewer) ?? -Infinity) < repeatMs) return false;
      for (const [k, at] of seen) if (now - at > burst.windowSec * 1000) seen.delete(k);
      seen.set(viewer, now);
      if (seen.size >= burst.minViewers) { for (const k of seen.keys()) fired.set(k, now); seen.clear(); return true; }
      return false;
    },
    /** Viewers still inside the repeat window (tests). */
    firedCount: () => fired.size,
  };
}

/** D521 death rule: a death starts a face reaction only after a streak of at least streakMin ended, or on the
 *  quickDeaths-th death within quickWithinSec. state: { streak, deaths: [times] } (the caller keeps it). */
export function deathReacts(uses, state, now) {
  const r = uses.deathRule;
  if (!r) return false;
  const deaths = [...(state.deaths ?? []).filter((t) => now - t <= r.quickWithinSec * 1000), now];
  state.deaths = deaths;
  const streakEnded = (state.streak ?? 0) >= r.streakMin;
  state.streak = 0;
  return streakEnded || deaths.length >= r.quickDeaths;
}

// ---- the user's picks (settings.json looks["element-uses"], written by the Looks routes) ----
// Stored as overrides of defaults only: { "<item id>": { params: { on: false } }, "<trigger id>": { params: { on: false } },
// "burst": { params: { minViewers: n } } }. Elements and triggers are on unless switched off (user-requested, D521).
export const USES_LOOKS_KEY = 'element-uses';
export const BURST_RANGE = Object.freeze([1, 5]);
export function useSettings(looks, uses) {
  const c = looks?.[USES_LOOKS_KEY] ?? {};
  const off = new Set(Object.entries(c).filter(([, x]) => x?.params?.on === false).map(([k]) => k));
  const n = c.burst?.params?.minViewers;
  const base = uses?.chatTriggers?.burst?.minViewers ?? 1;
  const d = c.death?.params ?? {};
  const deathRule = { ...(uses?.deathRule ?? {}) };
  for (const [k, [lo, hi]] of Object.entries(DEATH_RANGES)) if (Number.isInteger(d[k]) && d[k] >= lo && d[k] <= hi) deathRule[k] = d[k];
  return { off, minViewers: Number.isInteger(n) && n >= BURST_RANGE[0] && n <= BURST_RANGE[1] ? n : base, deathRule };
}
/** The death rule numbers the user may change in Looks (D521: agent values until the user confirms them). */
export const DEATH_RANGES = Object.freeze({ streakMin: [2, 10], quickDeaths: [2, 5], quickWithinSec: [15, 300] });
/** looks with the death rule numbers set (only the ones that differ from the shipped file), or null on a bad value. */
export function withDeathRule(looks, uses, rule) {
  if (!rule || typeof rule !== 'object' || Object.keys(rule).some((k) => !DEATH_RANGES[k])) return null;
  for (const [k, v] of Object.entries(rule)) if (!Number.isInteger(v) || v < DEATH_RANGES[k][0] || v > DEATH_RANGES[k][1]) return null;
  const next = structuredClone(looks ?? {});
  const c = (next[USES_LOOKS_KEY] ??= {});
  const p = { ...(c.death?.params ?? {}), ...rule };
  for (const k of Object.keys(p)) if (p[k] === uses?.deathRule?.[k]) delete p[k];
  if (Object.keys(p).length) c.death = { params: p }; else delete c.death;
  if (!Object.keys(c).length) delete next[USES_LOOKS_KEY];
  return next;
}
/** looks with one switch set (id: an element id or a chat trigger id); on = the default, so it is removed. */
export function withSwitch(looks, id, on) {
  const next = structuredClone(looks ?? {});
  const c = (next[USES_LOOKS_KEY] ??= {});
  if (on) delete c[id]; else c[id] = { params: { on: false } };
  if (!Object.keys(c).length) delete next[USES_LOOKS_KEY];
  return next;
}
export function withBurst(looks, uses, n) {
  if (!Number.isInteger(n) || n < BURST_RANGE[0] || n > BURST_RANGE[1]) return null;
  const next = structuredClone(looks ?? {});
  const c = (next[USES_LOOKS_KEY] ??= {});
  if (n === (uses?.chatTriggers?.burst?.minViewers ?? 1)) delete c.burst; else c.burst = { params: { minViewers: n } };
  if (!Object.keys(c).length) delete next[USES_LOOKS_KEY];
  return next;
}

/** Library items with their suggested use: [{ id, name, use, mode, events?, private, ticked, admitted, why }]. */
export function useEntries(uses, items, looks) {
  const { off } = useSettings(looks, uses);
  const out = [];
  for (const it of items) {
    const s = suggestUse(uses, it);
    if (!s || !it.file) continue;
    const a = admit(uses, it, s.use);
    out.push({ id: it.id, name: it.name, file: it.file, use: s.use, mode: s.mode ?? null, ...(s.events ? { events: s.events } : {}), private: s.private === true,
      flashPerSec: Number.isFinite(it.flashPerSec) ? it.flashPerSec : null,
      ticked: !off.has(it.id) && a.ok, admitted: a.ok, ...(a.ok ? { ms: a.ms } : { why: a.why }) });
  }
  return out;
}

/** The chat triggers that may run: only ones the user approved and switched on (none ship that way). */
export function activeChatTriggers(uses, looks = null) {
  const { off } = useSettings(looks, uses);
  return (uses.chatTriggers?.rules ?? []).filter((t) => t.enabled === true && t.approved === true && !off.has(t.id));
}

/** The canvas rect [x, y, w, h] (fractions) of a place on canvas 'h' or 'v'. theme: mission-theme.json canvases;
 *  camera: the camera rect when known (else the theme's). */
export function placeRect(uses, placeId, canvas, theme, camera = null) {
  const p = uses.places[placeId];
  const cv = theme?.[canvas];
  if (!p || !cv) return null;
  if (p.space === 'canvas') return [...p.box];
  if (p.space === 'camera') { const c = camera ?? cv.camera; return [c[0] + p.box[0] * c[2], c[1] + p.box[1] * c[3], p.box[2] * c[2], p.box[3] * c[3]]; }
  if (canvas === 'v' && p.vCanvasBox) return [...p.vCanvasBox];
  const [gx, gy, gw, gh] = cv.game;
  const [c0, c1] = Array.isArray(cv.gameCrop) ? cv.gameCrop : [0, 1];
  const x0 = Math.max(p.box[0], c0), x1 = Math.min(p.box[0] + p.box[2], c1);
  if (x1 <= x0) return null;
  const sx = gw / (c1 - c0);
  return [gx + (x0 - c0) * sx, gy + p.box[1] * gh, (x1 - x0) * sx, p.box[3] * gh];
}

/** May an imported clip play as a use? Refuses a clip whose measured flash rate is unknown or above the limit, and
 *  a full-screen look for a use that is not full screen (placement always comes from the use, never the file). */
export function admit(uses, item, use) {
  const u = uses.uses[use];
  if (!u) return { ok: false, why: 'unknown-use' };
  if (!Number.isFinite(item?.flashPerSec)) return { ok: false, why: 'flash-unmeasured' };
  if (item.flashPerSec > uses.maxFlashPerSec) return { ok: false, why: 'flash' };
  return { ok: true, ms: Math.min(u.maxMs, Number.isFinite(item.durationSec) ? Math.round(item.durationSec * 1000) : u.maxMs) };
}
