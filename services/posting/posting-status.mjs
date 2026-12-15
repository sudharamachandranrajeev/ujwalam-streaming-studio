// SPDX-License-Identifier: GPL-3.0-or-later
// D540 posting status (user 2026-12-15: "there are no scheduled posts on any social media from Ujwalam ... a user friendly
// UI where the user can run the scheduling if Ujwalam fails to do so"). One line set per platform for the Posting status
// card (Settings > Posting & growth) and the top of the scheduling manager, read from the files only (the upload queue
// with its last channel read, the Instagram queue and its pacing, the Instagram winners store, the studio exit log).
// Nothing is asked of any platform here and nothing is written.
//   postingStatus(dataDir, { nowMs, timeZone?, rules?, igOn?, startedAt? }) -> { at, youtube, instagram, closedText }
//   youtube:   { nextAt, line, nextText, heldText, sourceText, readText, readOk, waiting, uploading, failed }
//   instagram: { on, nextAt, line, nextText, whyText, todayText, postedToday, allowedToday, waiting, behind, retry, failed }
//   closedText: "Posting pauses while Ujwalam is closed ..." after a long close (studio-exits.jsonl), else ''; also ''
//               when the posting monitor (D540 M1) has run since before that close.
//   monitor:   { on, running, paused } and monitorText: the posting monitor in plain words (monitorView is the test seam).
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_WINNERS_PER_DAY, IG_DB_NAME, dayOf, openIgStore } from '../analytics/instagram.mjs';
import { MAIN } from './accounts.mjs';
import { QUEUE_NAME, createUploadQueue, reasonText, shownPublishAt } from './auto-chain.mjs';
import { igJobReasonText, igNextTries, igReasonText, readIgPacing } from './instagram-queue.mjs';
import { allowedOnDay, onDay } from './instagram-pacing.mjs';
import { whenWords } from './posting-plan.mjs';
import { monitorView as monitorViewOs } from './monitor-owner.mjs';
import { localDayKey } from './schedule.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
/** A close at least this long gets the "Posting pauses while Ujwalam is closed" line. */
export const CLOSED_LONG_MS = HOUR;
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "Waiting: could not ..." -> "could not ..." (the line already says Held). */
const bare = (t) => String(t ?? '').replace(/^Waiting:\s*/, '');

function mostCommon(list) {
  const n = new Map(); for (const x of list) if (x) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** The last channel read in plain words, per reason code (D540: the page cap and a bad answer have their own words; only
 *  the page cap says to raise maxPages). */
export const READ_TEXT = Object.freeze({
  'schedule-read-incomplete': 'stopped at the page limit before the end of your uploads; raise maxPages in data/posting/schedule.json',
  'schedule-read-bad-answer': "YouTube's answer was incomplete or late; tried again in a few minutes",
  'schedule-read-failed': 'YouTube could not be read; tried again in a few minutes',
  'schedule-scope-missing': 'sign in to YouTube again and allow reading scheduled posts',
  'not-signed-in': 'not signed in to YouTube',
  'no-oauth-client': 'the Google sign-in client is not set up yet',
});
export const readResultText = (code) => READ_TEXT[code] ?? (code ? bare(reasonText(code)) : 'not read');

function readLine(q, nowMs, tz) {
  const last = q.lastReadOf(MAIN);
  if (last && ms(last.at) !== null) {
    const when = whenWords(ms(last.at), nowMs, tz);
    if (last.ok) return { ok: true, text: `Channel last read ${when}: fine${Number.isInteger(last.scanned) ? `, ${plural(last.scanned, 'upload')} checked` : ''}` };
    const detail = typeof last.detail === 'string' && last.detail && last.code !== 'schedule-scope-missing' ? ` (${last.detail.slice(0, 160)})` : '';
    return { ok: false, text: `Channel last read ${when}: ${readResultText(last.code)}${detail}` };
  }
  const saved = q.schedule();
  if (saved && ms(saved.readAt) !== null) {
    const when = whenWords(ms(saved.readAt), nowMs, tz);
    return saved.truncated === true ? { ok: false, text: `Channel last read ${when}: ${READ_TEXT['schedule-read-incomplete']}` } : { ok: true, text: `Channel last read ${when}: fine` };
  }
  return { ok: null, text: 'Channel not read yet' };
}

function sourceLine(dataDir, rules, nowMs) {
  if (rules?.youtubeSource !== 'instagram-winners') return { text: 'YouTube gets: every approved clip', source: 'clips' };
  const perDay = Number.isInteger(rules?.youtubeWinnersPerDay) ? rules.youtubeWinnersPerDay : DEFAULT_WINNERS_PER_DAY;
  let picked = null;
  if (existsSync(path.join(dataDir, IG_DB_NAME))) {
    let s = null;
    try { s = openIgStore(path.join(dataDir, IG_DB_NAME)); const key = dayOf(nowMs).key; picked = s.meta('lastDay') === key ? s.promotions(key).length : null; } catch { picked = null; } finally { s?.close(); }
  }
  const next = picked === null ? 'next pick at the next check' : `today's pick is done (${picked}); next pick after midnight`;
  return { text: `YouTube gets: Instagram winners, ${perDay} a day; ${next}`, source: 'instagram-winners', perDay, pickedToday: picked };
}

export function youtubeStatus(dataDir, { nowMs, timeZone, rules = null } = {}) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const q = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs);
  const items = q.items();
  const queued = items.filter((i) => i.state === 'queued');
  const failed = items.filter((i) => i.state === 'failed');
  const ahead = items.filter((i) => i.state !== 'failed' && i.state !== 'removed').map((i) => ms(shownPublishAt(i))).filter((t) => t !== null && t > nowMs).sort((a, b) => a - b);
  const nextAt = ahead[0] ?? null;
  // Held: the clips that wait on something (a sign-in, a read, the quota ...); the most common reason speaks for them
  // D540 review: a clip with a public time that is due now is not held, whatever its last reason said
  const held = queued.filter((i) => i.reason && i.reason !== 'interrupted' && (!i.publishAt || (ms(i.nextAt) ?? 0) > nowMs));
  const why = mostCommon(held.map((i) => i.reason));
  const heldText = why ? `Held: ${bare(reasonText(why))}${held.length > 1 ? ` (${plural(held.length, 'clip')})` : ''}` : '';
  const nextText = nextAt !== null ? `Next YouTube post: ${whenWords(nextAt, nowMs, tz)}` : queued.length ? `${plural(queued.length, 'clip')} waiting, no public time yet` : 'Nothing waiting for YouTube';
  const read = readLine(q, nowMs, tz);
  const src = sourceLine(dataDir, rules, nowMs);
  return {
    nextAt: iso(nextAt), line: nextAt === null && heldText ? heldText : nextText, nextText, heldText,
    sourceText: src.text, source: src.source, readText: read.text, readOk: read.ok,
    waiting: queued.length, uploading: items.filter((i) => i.state === 'uploading').length, failed: failed.length,
    failedText: failed.length ? `${plural(failed.length, 'upload')} failed: ${reasonText(mostCommon(failed.map((i) => i.reason)))}` : '',
  };
}

export function instagramStatus(dataDir, { nowMs, timeZone, igOn = true, cfg = null, seed = null } = {}) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  let p;
  try { p = readIgPacing(dataDir, { nowMs, cfg, seed }); } catch { p = null; }
  const items = p ? p.q.items() : [];
  const base = { on: igOn !== false, nextAt: null, waiting: 0, behind: 0, retry: 0, failed: 0, postedToday: 0, allowedToday: null, whyText: '', todayText: '', failedText: '' };
  if (igOn === false) return { ...base, line: 'Instagram posting is off', nextText: 'Instagram posting is off' };
  if (!p) return { ...base, line: 'The Instagram queue could not be read', nextText: 'The Instagram queue could not be read' };
  const { pc, gapMs, liveTotal } = p;
  const last = ms(p.q.lastPostedAt());
  const tries = igNextTries(items, { nowMs, gapMs, lastPostedAt: p.q.lastPostedAt(), pc, liveTotal });
  const times = [...tries.values()].map((x) => x.at).sort((a, b) => a - b);
  const nextAt = times[0] ?? null;
  const waiting = items.filter((i) => i.state === 'waiting');
  const failed = items.filter((i) => i.state === 'failed');
  const posting = items.some((i) => i.state === 'posting');
  const dayTz = pc?.timeZone || tz;
  const key = localDayKey(nowMs, dayTz);
  const doneTimes = items.filter((i) => i.state === 'done').map((i) => ms(i.postedAt)).filter((t) => t !== null);
  const postedToday = pc ? onDay(doneTimes, key, pc).length : doneTimes.filter((t) => localDayKey(t, dayTz) === key).length;
  const allowedToday = pc ? allowedOnDay(key, pc, liveTotal) : null;
  const behind = waiting.filter((i) => tries.has(i.id) && ms(i.dueAt) !== null && tries.get(i.id).at > ms(i.dueAt)).length;
  const retry = waiting.filter((i) => (i.attempts ?? 0) > 0 || (ms(i.nextAt) ?? 0) > nowMs || i.revived === true).length;
  // why the next post is at that time
  let whyText = '';
  if (nextAt !== null) {
    const gapEnd = last !== null ? last + gapMs : null;
    if (posting) whyText = 'after the post being sent now';
    else if (allowedToday !== null && postedToday >= allowedToday && localDayKey(nextAt, dayTz) !== key) whyText = `today's ${plural(allowedToday, 'post')} are done (daily limit reached)`;
    else if (gapEnd !== null && gapEnd > nowMs && nextAt <= gapEnd + MIN) whyText = `${Math.round(gapMs / MIN)} min after the last post`;
    else if (nextAt <= nowMs + MIN) whyText = 'due now';
    else whyText = 'its planned time';
  }
  const nextText = nextAt !== null ? `Next Instagram post: ${whenWords(nextAt, nowMs, tz)}` : waiting.length ? `${plural(waiting.length, 'Reel')} waiting, no time yet` : 'Nothing waiting for Instagram';
  const todayText = `Today ${postedToday} of ${allowedToday ?? '?'} · ${waiting.length} waiting · ${behind} behind plan · ${retry} will retry`;
  const firstWhy = waiting.find((i) => i.reason) ?? null;
  return {
    on: true, nextAt: iso(nextAt), line: whyText ? `${nextText} (${whyText})` : nextText, nextText, whyText, todayText,
    postedToday, allowedToday, waiting: waiting.length, behind, retry, failed: failed.length,
    reasonText: firstWhy ? igJobReasonText(firstWhy) : '',
    failedText: failed.length ? `${plural(failed.length, 'Reel')} failed: ${igReasonText(mostCommon(failed.map((i) => i.reason)))}` : '',
  };
}

/** The last studio close before this start, from <data>/logs/studio-exits.jsonl (its last 64 KB; an update's window swap
 *  is not a close). -> ms or null. */
export function lastCloseBefore(dataDir, t) {
  const f = path.join(dataDir, 'logs', 'studio-exits.jsonl');
  let fd = null;
  try {
    fd = openSync(f, 'r');
    const size = fstatSync(fd).size; const n = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(n); readSync(fd, buf, 0, n, size - n);
    let best = null;
    for (const line of buf.toString('utf8').split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      const at = ms(r?.at);
      if (at === null || at > t || r.swap === true) continue;
      if (best === null || at > best) best = at;
    }
    return best;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}

export function closedLine(dataDir, { startedAt, nowMs, timeZone } = {}) {
  if (!Number.isFinite(startedAt)) return '';
  const closed = lastCloseBefore(dataDir, startedAt);
  if (closed === null || startedAt - closed < CLOSED_LONG_MS) return '';
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const total = Math.round((startedAt - closed) / MIN); const h = Math.floor(total / 60); const m = total % 60; // never "1 h 60 min"
  return `Posting pauses while Ujwalam is closed. It was closed for ${h} h${m ? ` ${m} min` : ''} (${whenWords(closed, nowMs, tz)} to ${whenWords(startedAt, nowMs, tz)}): uploads and Instagram posts waited until it opened again.`;
}

/** D540 M1: the posting monitor's line on the card. */
export function monitorLine({ on, running, paused }) {
  if (running && paused) return 'Posting monitor: paused. Nothing is posted until you right-click the Ujwalam posting icon in the taskbar tray and click Resume posting.';
  if (running) return 'Posting monitor: on. Posts go out on time also while Ujwalam is closed (Ujwalam posting icon in the taskbar tray).';
  if (on) return 'Posting monitor: not running, so posting runs only while Ujwalam is open. It starts again when you sign in to Windows.';
  return 'Keep posting when Ujwalam is closed is off: posting runs only while Ujwalam is open.';
}

export function postingStatus(dataDir, { nowMs = Date.now(), timeZone, rules = null, igOn = true, startedAt = null, igCfg = null, seed = null, monitorOn = true, monitorView = monitorViewOs } = {}) {
  let mv = { running: false, paused: false, since: null };
  try { mv = monitorView(dataDir, { nowMs }); } catch { /* shown as not running */ }
  const closed = lastCloseBefore(dataDir, Number.isFinite(startedAt) ? startedAt : nowMs);
  // The monitor posted through the close when it has run since before it.
  const monitorCovered = mv.running && Number.isFinite(mv.since) && closed !== null && mv.since <= closed;
  return {
    at: iso(nowMs),
    youtube: youtubeStatus(dataDir, { nowMs, timeZone, rules }),
    instagram: instagramStatus(dataDir, { nowMs, timeZone, igOn, cfg: igCfg, seed }),
    closedText: monitorCovered ? '' : closedLine(dataDir, { startedAt, nowMs, timeZone }),
    monitor: { on: monitorOn === true, running: mv.running === true, paused: mv.paused === true },
    monitorText: monitorLine({ on: monitorOn === true, running: mv.running === true, paused: mv.paused === true }),
  };
}
