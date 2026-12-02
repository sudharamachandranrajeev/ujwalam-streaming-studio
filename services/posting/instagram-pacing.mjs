// SPDX-License-Identifier: GPL-3.0-or-later
// Instagram daily pacing (user 2026-11-30: "new reels go straight into the Instagram queue at 3-6 a day"). Node stdlib only.
// The same seeded random-daily placement as the YouTube backlog (D403, schedule.mjs dayCount / dayCandidates), with its own
// numbers from data/posting/instagram.json `pacing`: each local day gets a seeded count of posts (postsPerDayMin ..
// postsPerDayMax), spread over the day's window at least minGapMinutes apart. Never more than the account's live
// content_publishing_limit total when it has been read (liveTotal); unreadable = this count is the only cap. Pure.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayCandidates, dayCount, hash32, hhmmMinutes, localDayKey, windowEndMinutes } from './schedule.mjs';

const MINUTE = 60 * 1000;
export const AUDIENCE_FILE = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'data', 'posting', 'instagram-audience.json');

/** The audience table (data/posting/instagram-audience.json) or null when missing or malformed (then no weighting). */
export function loadAudience(file = AUDIENCE_FILE) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const ok = Array.isArray(j?.regions) && j.regions.length && j.regions.every((r) => Array.isArray(r.awakeUtc) && r.awakeUtc.length === 2 && r.awakeUtc.every(Number.isFinite) && Number.isFinite(r.weight) && r.weight >= 0);
    return ok ? j : null;
  } catch { return null; }
}
/** Sum of the weights of the regions awake at this instant (UTC hour of day, fractional). 0 without a table. */
export function audienceScore(t, audience) {
  if (!audience) return 0;
  const d = new Date(t); const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return audience.regions.reduce((n, r) => { const [a, b] = r.awakeUtc; return n + ((a <= b ? h >= a && h < b : h >= a || h < b) ? r.weight : 0); }, 0);
}
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The plain-word problem with a pacing block, or null. The block comes from data (instagram.json), never from code. */
export function pacingProblem(p) {
  if (!isPlain(p)) return 'pacing must be an object';
  const okInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!okInt(p.postsPerDayMin, 1, 25)) return 'pacing.postsPerDayMin must be a whole number from 1 to 25';
  if (!okInt(p.postsPerDayMax, p.postsPerDayMin ?? 1, 25)) return 'pacing.postsPerDayMax must be a whole number from postsPerDayMin to 25';
  if (!okInt(p.minGapMinutes, 1, 1440)) return 'pacing.minGapMinutes must be a whole number from 1 to 1440';
  const a = hhmmMinutes(p.windowStart); const b = windowEndMinutes(p.windowEnd);
  if (a === null || b === null || b <= a) return 'pacing.windowStart and windowEnd must be times like 09:00 and 23:00 (end after start)';
  if (p.timeZone !== undefined && p.timeZone !== null) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: p.timeZone }); } catch { return 'pacing.timeZone is not a known time zone'; }
  }
  if (p.reviveStuckAfterHours !== undefined && !okInt(p.reviveStuckAfterHours, 1, 720)) return 'pacing.reviveStuckAfterHours must be a whole number from 1 to 720';
  if (p.horizonDays !== undefined && !okInt(p.horizonDays, 1, 60)) return 'pacing.horizonDays must be a whole number from 1 to 60';
  return null;
}

/** schedule.mjs-shaped config for the Instagram days: the pacing block plus its own seed (the user's schedule seed, mixed
 *  with the word instagram so Instagram's days differ from YouTube's). */
export function pacingConfig(p, seed = 0) {
  return { postsPerDayMin: p.postsPerDayMin, postsPerDayMax: p.postsPerDayMax, minGapMinutes: p.minGapMinutes, windowStart: p.windowStart, windowEnd: p.windowEnd,
    timeZone: p.timeZone ?? null, seed: hash32(Number.isFinite(seed) ? seed : 0, 'instagram') };
}

const keyAfter = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10); };
const tzOf = (pc) => pc.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;

/** How many posts the local day of `key` may get: the seeded count, never above the account's live limit total. */
export const allowedOnDay = (key, pc, liveTotal = null) => Math.min(dayCount(key, pc), Number.isInteger(liveTotal) && liveTotal >= 0 ? liveTotal : Infinity);
/** Taken times (ms) that fall on the local day `key`. */
export const onDay = (times, key, pc) => times.filter((t) => localDayKey(t, tzOf(pc)) === key);

/**
 * The next free time (ms) for a new Instagram job, or null (nothing within `days`). taken = every time already given out
 * or posted (jobs' postedAt or dueAt, any state but dropped). From the local day of nowMs on: a day with room (its allowed
 * count minus the taken times on it) offers its seeded candidates in order (the spread ones first); the first at or after
 * nowMs and at least the gap from every taken time wins. Pure and seeded: the same inputs give the same time.
 */
export function nextSlot({ taken, nowMs, pc, liveTotal = null, days = 60, audience = null }) {
  const gap = pc.minGapMinutes * MINUTE;
  let key = localDayKey(nowMs, tzOf(pc));
  for (let n = 0; n < days; n++, key = keyAfter(key)) {
    const room = allowedOnDay(key, pc, liveTotal) - onDay(taken, key, pc).length;
    if (room <= 0) continue;
    const valid = dayCandidates(key, pc).filter((c) => c >= nowMs && !taken.some((t) => Math.abs(t - c) < gap));
    if (!valid.length) continue;
    if (!audience) return valid[0];
    // SM16: among the free slots within lookaheadMinutes of the first one, the hour with the most regions awake wins
    // (ties: the earlier candidate), so the day stays spread and the count and gap never change.
    const first = Math.min(...valid); const reach = first + (Number.isFinite(audience.lookaheadMinutes) ? audience.lookaheadMinutes : 0) * MINUTE;
    return valid.filter((c) => c <= reach).reduce((best, c) => (audienceScore(c, audience) > audienceScore(best, audience) ? c : best), valid.find((c) => c <= reach));
  }
  return null;
}
