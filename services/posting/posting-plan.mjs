// SPDX-License-Identifier: GPL-3.0-or-later
// D530 posting plan (user 2026-12-13: "let user know how far ahead the posting is scheduled for. social media outreach
// is paramount"). One overview per platform, read from the files only (the YouTube upload queue, the Instagram queue and
// the post proof cache): nothing is asked of any platform here.
//   postingPlan(dataDir, { nowMs, timeZone? }) -> { at, platforms: [row], until, untilText, failed, stripText }
//   row: { platform, name, postedToday, postedWeek, confirmedToday, confirmedWeek, missing, waiting, failed, failedText,
//          until, daysAhead, untilText, nextAt, pacePerDay, runsOutAt, runsOutText }
// "posted" = marked done in the queue; "confirmed" = the platform said so (post-proof.mjs). Scheduled up to: the latest
// planned time still ahead (YouTube: the publish times given to YouTube and the queued slots; Instagram: the real next
// try of the last waiting Reel, instagram-queue.mjs igNextTries). Runs out: the day the waiting posts are used up at the
// pace of the last 7 days (posts gone out per day), never before the last planned time.
import path from 'node:path';
import { QUEUE_NAME, createUploadQueue, reasonText, shownPublishAt } from './auto-chain.mjs';
import { IG_QUEUE_NAME, createInstagramQueue, igReasonText, readIgNextTries } from './instagram-queue.mjs';
import { readProof } from './post-proof.mjs';

const DAY = 24 * 3600 * 1000;
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const iso = (t) => (t === null ? null : new Date(t).toISOString());
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Local parts of a time in a zone (default: this PC's). */
function parts(t, timeZone) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = Object.fromEntries(f.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  return { y: Number(o.year), m: Number(o.month), d: Number(o.day), dow: o.weekday, hh: o.hour, mm: o.minute };
}
const dayKey = (t, tz) => { const p = parts(t, tz); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
/** "Fri 19 Dec" */
export const dayWords = (t, tz) => { const p = parts(t, tz); return `${p.dow} ${p.d} ${MON[p.m - 1]}`; };
/** "today 23:40" / "tomorrow 09:10" / "Fri 19 Dec 14:00" */
export function whenWords(t, nowMs, tz) {
  const p = parts(t, tz); const clock = `${p.hh}:${p.mm}`;
  if (dayKey(t, tz) === dayKey(nowMs, tz)) return `today ${clock}`;
  if (dayKey(t, tz) === dayKey(nowMs + DAY, tz)) return `tomorrow ${clock}`;
  return `${dayWords(t, tz)} ${clock}`;
}

function mostCommon(list) {
  const n = new Map(); for (const x of list) if (x) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function row({ platform, name, posted, waitingTimes, waiting, failed, failedText, proof, keys, nowMs, tz, nextAt }) {
  const today = dayKey(nowMs, tz);
  const weekAgo = nowMs - 7 * DAY;
  const isToday = (p) => dayKey(p.t, tz) === today;
  const inWeek = (p) => p.t > weekAgo;
  const conf = (p) => proof.items[p.key]?.state === 'confirmed';
  const until = waitingTimes.length ? Math.max(...waitingTimes) : null;
  const pacePerDay = Math.round((posted.filter(inWeek).length / 7) * 10) / 10;
  let runsOutAt = null;
  if (waiting > 0 && pacePerDay > 0) runsOutAt = Math.max(nowMs + (waiting / pacePerDay) * DAY, until ?? 0);
  else if (waiting === 0) runsOutAt = until; // nothing left to post after the last planned one
  const daysAhead = until === null ? 0 : Math.max(0, Math.ceil((until - nowMs) / DAY));
  const missing = keys.filter((k) => proof.items[k]?.state === 'missing').length;
  return {
    platform, name,
    postedToday: posted.filter(isToday).length, postedWeek: posted.filter(inWeek).length,
    confirmedToday: posted.filter((p) => isToday(p) && conf(p)).length, confirmedWeek: posted.filter((p) => inWeek(p) && conf(p)).length,
    missing, waiting, failed, failedText: failedText ?? '',
    until: iso(until), daysAhead, untilText: until === null ? 'Nothing scheduled' : `Scheduled up to: ${dayWords(until, tz)} (${daysAhead} day${daysAhead === 1 ? '' : 's'} ahead)`,
    nextAt: iso(nextAt), nextText: nextAt === null ? 'No next post planned' : `Next post: ${whenWords(nextAt, nowMs, tz)}`,
    pacePerDay, runsOutAt: iso(runsOutAt),
    runsOutText: runsOutAt === null ? (waiting > 0 ? 'No posts went out in the last 7 days, so no run-out date' : 'Nothing waiting') : `Runs out on ${dayWords(runsOutAt, tz)} at the current pace (${pacePerDay} a day)`,
  };
}

export function postingPlan(dataDir, { nowMs = Date.now(), timeZone } = {}) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const proof = readProof(dataDir);
  const platforms = [];
  // YouTube: a done upload goes out at its publish time (or when it finished, with no time); waiting = queued + uploading
  let yt = [];
  try { yt = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs).items(); } catch { yt = []; }
  if (yt.length) {
    const done = yt.filter((i) => i.state === 'done' && typeof i.heldAt !== 'string');
    const outAt = (i) => ms(shownPublishAt(i)) ?? ms(i.doneAt);
    const posted = done.map((i) => ({ key: `yt:${i.id}`, t: outAt(i) })).filter((p) => p.t !== null && p.t <= nowMs);
    const ahead = yt.filter((i) => i.state !== 'failed' && i.state !== 'removed').map((i) => ms(shownPublishAt(i))).filter((t) => t !== null && t > nowMs);
    const waiting = yt.filter((i) => i.state === 'queued' || i.state === 'uploading').length + done.filter((i) => (outAt(i) ?? 0) > nowMs).length;
    const failed = yt.filter((i) => i.state === 'failed');
    platforms.push(row({ platform: 'youtube', name: 'YouTube', posted, waitingTimes: ahead, waiting, failed: failed.length, failedText: reasonText(mostCommon(failed.map((i) => i.reason))) ?? '',
      proof, keys: done.map((i) => `yt:${i.id}`), nowMs, tz, nextAt: ahead.length ? Math.min(...ahead) : null }));
  }
  // Instagram: posted = done jobs; waiting jobs at their real next try (never a past time)
  let ig = [];
  try { ig = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME)).items(); } catch { ig = []; }
  if (ig.length) {
    const tries = readIgNextTries(dataDir, { nowMs });
    const times = [...tries.values()].map((x) => x.at);
    const done = ig.filter((i) => i.state === 'done');
    const failed = ig.filter((i) => i.state === 'failed');
    platforms.push(row({ platform: 'instagram', name: 'Instagram Reels', posted: done.map((i) => ({ key: `ig:${i.id}`, t: ms(i.postedAt) })).filter((p) => p.t !== null),
      waitingTimes: times, waiting: ig.filter((i) => i.state === 'waiting' || i.state === 'posting').length, failed: failed.length,
      failedText: igReasonText(mostCommon(failed.map((i) => i.reason))) ?? '', proof, keys: done.map((i) => `ig:${i.id}`), nowMs, tz, nextAt: times.length ? Math.min(...times) : null }));
  }
  const untilAll = platforms.map((p) => ms(p.until)).filter((t) => t !== null);
  const until = untilAll.length ? Math.max(...untilAll) : null;
  const failedAll = platforms.reduce((n, p) => n + p.failed + p.missing, 0);
  const stripText = platforms.length === 0 ? '' : `${until === null ? 'No posts planned' : `Posts planned until ${dayWords(until, tz)}`}${failedAll ? ` · ${failedAll} failed` : ''}`;
  return { at: iso(nowMs), platforms, until: iso(until), untilText: until === null ? 'Nothing scheduled' : dayWords(until, tz), failed: failedAll, stripText };
}
