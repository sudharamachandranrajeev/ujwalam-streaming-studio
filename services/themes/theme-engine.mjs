// SPDX-License-Identifier: GPL-3.0-or-later
// Automatic theme picks (theme packs plan 2026-12-13, TP4). Pure functions, no I/O, no clock of its own.
//
// Which themes may be picked (eligibleThemes), how well each suits the moment (scoreTheme: game affinity + how
// close the game feed's accent is to the theme's accent), the pick itself (pickTheme: seeded weighted pool with
// no-repeat-last-N, the settled pool method in overlay-server/guards.mjs) and when an automatic change may happen at
// all (autoChangeAllowed: lock, busy screen, minimum gap, only at a scene switch or a quiet moment).
// A manual pick never goes through autoChangeAllowed: it applies at once.

import { createPool } from '../overlay-server/guards.mjs';
import { deltaE, hexLab } from '../scene-builder/colour.mjs';

export const MIN_GAP_MS = 10 * 60 * 1000;
export const NO_REPEAT_LAST = 2;
/** Scene roles that show gameplay: light themes are left out of these (plan default). */
export const GAMEPLAY_ROLES = Object.freeze(['lobby', 'match', 'post-match']);
/** OKLab distance at which two accents count as unrelated (palette match 0). */
const FAR_DE = 0.35;
const HEX_RE = /^#[0-9a-f]{6}$/i;

/** "MM-DD" inside [from, to] (inclusive; a window may wrap the new year). date: a Date. */
export function inSeasonWindow(season, date) {
  if (!season || typeof season.from !== 'string' || typeof season.to !== 'string') return false;
  const md = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return season.from <= season.to ? md >= season.from && md <= season.to : md >= season.from || md <= season.to;
}

/** themes: [{ id, dark, season?: { from, to }, flag?: string }]. flags: { [id]: boolean }. -> the ids allowed now. */
export function eligibleThemes(themes, { role, flags = {}, date = new Date() } = {}) {
  return themes.filter((t) => {
    if (t.flag && flags[t.flag] !== true) return false;          // a pack whose own flag is off
    if (t.season && !inSeasonWindow(t.season, date)) return false; // seasonal: only in its window
    if (!t.dark && GAMEPLAY_ROLES.includes(role)) return false;   // light themes stay out of gameplay scenes
    return true;
  }).map((t) => t.id);
}

/** 0..1: how close the game feed's accent is to the theme's accent (1 = the same colour). null input -> 0. */
export function paletteMatch(feedAccentHex, themeAccentHex) {
  if (!HEX_RE.test(feedAccentHex ?? '') || !HEX_RE.test(themeAccentHex ?? '')) return 0;
  const d = deltaE(hexLab(feedAccentHex), hexLab(themeAccentHex));
  return Math.max(0, 1 - d / FAR_DE);
}

/** Pool weight for one theme: 1 (everyone has a chance) + 2 per game affinity + 1.5 x palette match. */
export function scoreTheme({ affinity = false, match = 0 } = {}) {
  return 1 + (affinity ? 2 : 0) + 1.5 * Math.min(1, Math.max(0, match));
}

/** candidates: [{ id, accent? }]. ctx: { suited?: string[] (game data), feedAccent?: hex, history?: ids, rng }.
 *  -> { id, weights: { [id]: number }, history } or null when there is nothing to pick. */
export function pickTheme(candidates, { suited = [], feedAccent = null, history = [], rng, noRepeatLast = NO_REPEAT_LAST } = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  if (typeof rng !== 'function') throw new TypeError('pickTheme needs a seeded rng');
  const suitedSet = new Set(suited);
  const weights = {};
  const items = candidates.map((c) => {
    const w = scoreTheme({ affinity: suitedSet.has(c.id), match: paletteMatch(feedAccent, c.accent) });
    weights[c.id] = Math.round(w * 1000) / 1000;
    return { id: c.id, weight: w };
  });
  const pool = createPool({ items, noRepeatLast, rng, history });
  const id = pool.pick();
  return { id, weights, history: pool.history() };
}

/** Whether an automatic change may happen now. -> { ok: true } or { ok: false, reason } (plain words for the log). */
export function autoChangeAllowed({ now, lastChangeAt = 0, locked = false, busy = false, atSceneSwitch = false, quiet = false, minGapMs = MIN_GAP_MS }) {
  if (locked) return { ok: false, reason: 'Keep this theme is on' };
  if (busy) return { ok: false, reason: 'a takeover, clutch, pop-up or alert is on screen' };
  if (now - lastChangeAt < minGapMs) return { ok: false, reason: `the last change was under ${Math.round(minGapMs / 60000)} minutes ago` };
  if (!atSceneSwitch && !quiet) return { ok: false, reason: 'waiting for a scene switch or a quiet moment' };
  return { ok: true };
}
