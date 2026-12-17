// SPDX-License-Identifier: GPL-3.0-or-later
// D444 IP2: Instagram Reels jobs for the auto-post chain (user 2026-11-24: "same clips as Shorts", "maximum allowed posts
// a day"). Node stdlib only. Plan: docs/plan/2026-11-24-instagram-autopost.md.
//   createInstagramQueue(file)   -> the job list <data>/posting/instagram-queue.json (post ids, states, times, ids; no token)
//   createInstagramPoster(opts)  -> { wants(), sync(ytItems, store), pass(store), holdsFile(postId), summary(), resetPass() }
//   queueInstagramNow(dataDir, id) -> `cli.mjs instagram post`: that clip first, due now (every check still applies)
// Rules:
//   - Every clip the chain queues for YouTube Shorts (target youtube-shorts, not failed, file not deleted) gets one job,
//     only while Instagram is wanted (flag instagram-autopost on AND connected). Not wanted = nothing changes: the chain
//     behaves exactly as before.
//   - The Graph API has no scheduled publish: each job holds its own time (dueAt), at least the auto-post gap after the
//     latest other job's time. The running app publishes it when due; a time missed while the app was closed posts at the
//     next start, still at least the gap after the last real Instagram post (no burst). One post per pass.
//   - No daily cap of Ujwalam's own: Meta's moving-24 h limit is read before every post (instagram.mjs); none left = wait.
//   - Never while any stream output is live or starting, or when that cannot be read (the chain's liveBlock), checked
//     before the pass and again before each request that changes something.
//   - Data-loss rule: holdsFile(postId) is decided by the queue: a job not done (waiting, posting, failed) keeps the file
//     whatever the flag or connection say; only the user's one-click "Drop Instagram queue" (dropQueue) releases it. With
//     no job, only a Shorts post that sync would add is held (while wanted or unreadable). The chain's delete pass asks.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findFfmpeg, loadLimits } from './index.mjs';
import { IG_FLAG, InstagramError, loadIgConfig, metaErrorText, publishReel, reelCaption } from './instagram.mjs';
import { allowedOnDay, loadAudience, nextSlot, onDay, pacingConfig } from './instagram-pacing.mjs';
import { DEFAULT_SCHEDULE, loadScheduleConfig, localDayKey, userScheduleFile } from './schedule.mjs';

export const IG_QUEUE_NAME = 'instagram-queue.json';
const SHORTS = 'youtube-shorts';
const WAIT_MS = 30 * 60 * 1000;
const DEFAULT_STUCK_MS = 2 * 60 * 60 * 1000;
const LIMIT_WAIT_MS = 60 * 60 * 1000;
// media-rejected (R1 phase 6): Meta refused the video itself (format, size, aspect ratio); the same file fails the same way.
const FINAL = new Set(['over-limit', 'video-missing', 'not-approved', 'unknown-post', 'package-missing', 'media-rejected']);
// The user must act (Connect Instagram again, allow a permission, or the account is restricted): wait, tries not counted.
const NEEDS_USER = new Set(['reauth-needed', 'no-app', 'not-permitted', 'account-restricted']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const iso = (t) => new Date(t).toISOString();
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };

export const IG_REASON_TEXT = Object.freeze({
  'stream-live': 'Waiting until the stream ends',
  'output-state-unreadable': 'Waiting: could not confirm that no stream is live',
  'reauth-needed': 'Instagram is not connected (or the sign-in expired): click Connect',
  'no-app': 'Save the Meta App ID and App Secret, then click Connect',
  'limit-reached': "Waiting: Instagram's limit of posts in 24 hours is used up",
  'rate-limited': 'Waiting: Instagram asked to slow down',
  'processing-timeout': 'Instagram is still processing the video; checked again shortly',
  'over-limit': 'The caption is over an Instagram limit (2200 characters, 30 hashtags, 20 mentions); edit it in the Posts view',
  'video-missing': 'The video file is missing',
  'not-approved': 'The package is not approved',
  'unknown-post': 'The package was not found',
  // D498: the ledger knows the post but its post copy folder is gone (removed before Instagram had it)
  'package-missing': 'The post copy of this clip was removed before it went to Instagram; make it again with the posting tool (repackage-missing), then click Retry',
  'request-timeout': 'Waiting: Instagram did not answer in time',
  'network-error': 'Waiting: Instagram could not be reached',
  'container-stuck': 'Instagram never finished the upload; uploading it again',
  'container-unknown': 'Waiting: the started Instagram upload could not be checked; checked again shortly',
  'dropped-by-user': 'Dropped from the Instagram queue by you',
  'not-permitted': 'Instagram refused: a permission is missing. Click Connect Instagram again and allow every permission',
  'account-restricted': 'Instagram says this account cannot publish right now; check the Instagram app for a notice',
  'media-rejected': 'Instagram refused this video (format, size or shape); it is not tried again',
  'graph-transient': 'Waiting: Instagram had a temporary problem; trying again shortly',
  'container-gone': 'The Instagram upload expired; uploading it again',
  'daily-count': "Waiting: today's number of Instagram posts is reached; the next one is planned for another time",
  'overflow-story': 'Every Reel slot in the planned days is taken, so this clip goes out as a story',
  // 2026-12-08: codes the list showed as "Instagram post failed (code)", though the job still waits for its turn
  'graph-error': 'Not posted yet: Instagram could not process the video last time; it is tried again in its turn',
  'interrupted': 'Not posted yet: Ujwalam closed while posting it; it is tried again in its turn (never posted twice)',
  'container-error': 'Not posted yet: Instagram could not process the upload; it is uploaded again in its turn',
  'container-expired': 'Not posted yet: the Instagram upload expired; it is uploaded again in its turn',
  // D530: Meta's ProcessingFailedError at the upload, twice for the same clip (the second time a cleaned-up copy)
  'media-processing-failed': 'Not posted: Instagram could not process this video twice (the second time a cleaned-up copy was sent). Press Try again to send it once more',
  'media-processing-retry': 'Not posted yet: Instagram could not process the video; a cleaned-up copy is sent at its next try',
});
export const igReasonText = (code) => (code ? IG_REASON_TEXT[code] ?? `Instagram post failed (${String(code).slice(0, 40)})` : null);
/** D540: a stuck upload revived by sync keeps its old reason code (the revive tests rely on it); shown as it is now. */
export const IG_REVIVED_TEXT = 'Not posted yet: its last Instagram upload never finished, so it gets one fresh upload in its turn';
/** Plain words for a job's reason as the lists show it (a revived stuck job reads as waiting, not as failing now). */
export const igJobReasonText = (job) => (job?.state === 'waiting' && job.revived === true && job.reason === 'container-stuck' ? IG_REVIVED_TEXT : igReasonText(job?.reason));

function writeJsonAtomic(file, obj) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function createInstagramQueue(file, now = () => Date.now()) {
  const read = () => { try { const j = JSON.parse(readFileSync(file, 'utf8')); if (isPlain(j) && isPlain(j.items)) return j; } catch { /* new list */ } return { version: 1, items: {}, lastPostedAt: null }; };
  const write = (j) => writeJsonAtomic(file, j);
  return {
    file,
    items: () => Object.values(read().items),
    get: (id) => { const m = read().items; return Object.hasOwn(m, id) ? m[id] : null; },
    lastPostedAt: () => read().lastPostedAt ?? null,
    /** The account's own daily limit total, from the last successful limit read: { total, at } or null. */
    live: () => read().live ?? null,
    setLive(total, at) { const j = read(); j.live = { total, at }; write(j); },
    add(id, dueAt) {
      const j = read();
      if (Object.hasOwn(j.items, id)) return false;
      const at = iso(now());
      j.items[id] = { id, state: 'waiting', dueAt, attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: at, updatedAt: at };
      write(j); return true;
    },
    patch(id, fields) {
      const j = read(); const it = Object.hasOwn(j.items, id) ? j.items[id] : null; if (!it) return null;
      Object.assign(it, fields, { updatedAt: iso(now()) });
      if (fields.state === 'done' && fields.postedAt) j.lastPostedAt = fields.postedAt;
      write(j); return it;
    },
    /** A crash mid-post leaves 'posting': waiting again; its container id is kept, so the next try resumes it. */
    recover() {
      const j = read(); let n = 0;
      for (const it of Object.values(j.items)) if (it.state === 'posting') { it.state = 'waiting'; it.reason = 'interrupted'; n++; }
      if (n) write(j);
      return n;
    },
  };
}

/** `cli.mjs instagram post --id`: the clip goes first, due now (added if new; a failed job is tried again). */
export function queueInstagramNow(dataDir, id, nowMs = Date.now()) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME), () => nowMs);
  if (!q.add(id, iso(nowMs))) {
    const it = q.get(id);
    // D530: Try again after two processing failures sends the cleaned-up copy once more; one more failure is final again
    if (it.state !== 'done') q.patch(id, { state: 'waiting', dueAt: iso(nowMs), nextAt: null, attempts: 0, reason: null, ...(it.reason === 'media-processing-failed' ? { mediaFails: MEDIA_FAILS_MAX - 1 } : {}) });
  }
  return q.get(id);
}

// ---- D530: order, real next try, processing failures ------------------------------------------------------------
/** The order pass() takes due jobs in: by planned time, the oldest first (ties: the one added first). */
export const byPlan = (a, b) => (ms(a.dueAt) ?? Infinity) - (ms(b.dueAt) ?? Infinity) || String(a.enqueuedAt ?? '').localeCompare(String(b.enqueuedAt ?? '')) || String(a.id).localeCompare(String(b.id));
/** Two processing failures of the same clip are final (the second with the cleaned-up copy). */
export const MEDIA_FAILS_MAX = 2;
export const IG_TMP_DIR = 'ig-tmp';
/** Meta's "could not process the video" answer (rupload or Graph: type ProcessingFailedError). */
export const processingFailed = (meta) => meta?.type === 'ProcessingFailedError';
/** Processing failures so far: the job's count, or 1 for a job whose last error was one (queue files from before D530). */
export const mediaFailsOf = (job) => (Number.isInteger(job?.mediaFails) && job.mediaFails >= 0 ? job.mediaFails : processingFailed(job?.lastError?.meta) ? 1 : 0);
const HOUR = 3600 * 1000;
/**
 * The real next try of every waiting job (user 2026-12-13: "never show a past time as the planned time"). Pure: it plays
 * pass() forward. One post at a time, the gap after the last post (and after the one posting now), jobs taken by planned
 * time (the oldest first) once their time and retry wait are over, and with pacing no more posts on a local day than its
 * seeded count. -> Map(id -> { at (ms, never before nowMs), afterCurrent (true: it waits for the post being sent now) }).
 * An estimate: a stream, Meta's 24 h limit or a failure can move it later.
 */
export function igNextTries(items, { nowMs, gapMs, lastPostedAt = null, pc = null, liveTotal = null } = {}) {
  const out = new Map();
  const list = Array.isArray(items) ? items : [];
  const posting = list.some((i) => i?.state === 'posting');
  const last = ms(lastPostedAt);
  const g = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : HOUR;
  let t = Math.max(nowMs, last !== null ? last + g : nowMs, posting ? nowMs + g : nowMs);
  const tz = pc ? pc.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone : null;
  const perDay = new Map();
  if (pc) for (const i of list) { const p = i?.state === 'done' ? ms(i.postedAt) : null; if (p !== null) { const k = localDayKey(p, tz); perDay.set(k, (perDay.get(k) ?? 0) + 1); } }
  const ready = (i) => Math.max(ms(i.dueAt), ms(i.nextAt) ?? 0);
  const left = list.filter((i) => i?.state === 'waiting' && ms(i.dueAt) !== null).sort(byPlan);
  let first = true;
  for (let guard = 0; left.length && guard < left.length * 4 + 400; guard++) {
    if (pc) {
      const k = localDayKey(t, tz);
      if ((perDay.get(k) ?? 0) >= allowedOnDay(k, pc, liveTotal)) { let n = 0; while (localDayKey(t, tz) === k && n++ < 30) t = Math.ceil((t + 1) / HOUR) * HOUR; continue; }
    }
    const at = left.findIndex((i) => ready(i) <= t);
    if (at < 0) { t = Math.max(t, Math.min(...left.map(ready))); continue; }
    const [job] = left.splice(at, 1);
    out.set(job.id, { at: t, afterCurrent: posting && first });
    first = false;
    if (pc) { const k = localDayKey(t, tz); perDay.set(k, (perDay.get(k) ?? 0) + 1); }
    t += g;
  }
  return out;
}
/** The arguments of the cleaned-up copy: picture copied, AAC 128 kbps 48 kHz stereo, no edit list, moov first, one thread. */
export const reelsCopyArgs = (src, out) => ['-v', 'error', '-nostdin', '-y', '-threads', '1', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy',
  '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-use_editlist', '0', '-movflags', '+faststart', '-threads', '1', out];
/** Makes the cleaned-up copy (one thread, no window, 10 minutes at most). Resolves true when the copy is there. */
export function conformForReels({ src, out, ffmpeg = null, spawnFn = spawn }) {
  return new Promise((resolve) => {
    let exe; try { exe = ffmpeg ?? findFfmpeg(); } catch { return resolve(false); }
    try { mkdirSync(path.dirname(out), { recursive: true }); } catch { return resolve(false); }
    let p; try { p = spawnFn(exe, reelsCopyArgs(src, out), { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true }); } catch { return resolve(false); }
    const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 10 * 60 * 1000);
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('close', (code) => { clearTimeout(timer); let ok = false; try { ok = code === 0 && statSync(out).size > 0; } catch { ok = false; } resolve(ok); });
  });
}
/** Leftover copies (a crash mid-post) are removed at the first pass. */
function sweepTmp(dir) {
  try { for (const n of readdirSync(dir)) if (/\.mp4(\.tmp)?$/i.test(n)) rmSync(path.join(dir, n), { force: true }); } catch { /* no folder */ }
}

/**
 * opts: { dataDir, flags ({ isOn }), auth (createInstagramAuth), liveBlock: async () => code|null, gapMs: () => ms,
 *         nowMs?, log?, fetchImpl?, endpoints?, cfg?, sleep?, limits?, halted?: () => bool }
 */
export function createInstagramPoster(opts) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const queue = createInstagramQueue(path.join(opts.dataDir, 'posting', IG_QUEUE_NAME), nowMs);
  let recovered = false;
  // One Credential Manager read per pass (resetPass): 'yes' | 'no' | 'unknown'
  let wantCache = null;
  async function wants() {
    if (!opts.flags.isOn(IG_FLAG)) return 'no';
    if (wantCache) return wantCache;
    try { const s = await opts.auth.status(); wantCache = s?.connected === true ? 'yes' : 'no'; } catch { wantCache = 'unknown'; }
    return wantCache;
  }
  const gap = () => { const g = opts.gapMs?.(); return Number.isFinite(g) && g > 0 ? g : 60 * 60 * 1000; };
  /** The gap pass() keeps between two posts: the pacing gap, or the old auto-post gap with no pacing. */
  const minGap = () => { const p = pacing(); return p ? p.pc.minGapMinutes * 60 * 1000 : gap(); };
  /** D530: { id -> { at, afterCurrent } } the real next try of each waiting job (see igNextTries). */
  const nextTries = () => igNextTries(queue.items(), { nowMs: nowMs(), gapMs: minGap(), lastPostedAt: queue.lastPostedAt(), pc: pacing()?.pc ?? null, liveTotal: liveTotal() });

  // 2026-11-30: the daily pacing block of instagram.json (3-6 a day, seeded). null = none configured (the old gap rule).
  const cfgOf = () => { try { return opts.cfg ?? loadIgConfig(); } catch { return null; } };
  function pacing() {
    const c = cfgOf();
    if (!c?.pacing) return null;
    let seed = 0; try { seed = opts.seed?.() ?? 0; } catch { seed = 0; }
    return { pc: pacingConfig(c.pacing, seed), reviveMs: Number.isInteger(c.pacing.reviveStuckAfterHours) ? c.pacing.reviveStuckAfterHours * 3600 * 1000 : null,
      horizonDays: Number.isInteger(c.pacing.horizonDays) ? c.pacing.horizonDays : null };
  }
  const LIVE_TOTAL_MS = 24 * 3600 * 1000;
  const liveTotal = () => { const l = queue.live(); return l && Number.isInteger(l.total) && ms(l.at) !== null && nowMs() - ms(l.at) < LIVE_TOTAL_MS ? l.total : null; };
  /** The time of every job that holds a place on a day (anything not dropped or failed): posted, else due. */
  const takenTimes = () => queue.items().filter((i) => i.state !== 'dropped' && i.state !== 'failed').map((i) => ms(i.postedAt) ?? ms(i.dueAt)).filter((t) => t !== null);
  /** The due time for one more job: the next seeded pacing slot, or the old rule (the gap after the latest job) with no pacing.
   *  D475 S3: with pacing.horizonDays set, null when no slot is free inside the horizon (the clip overflows to a story). */
  function slotNow(p) {
    const taken = takenTimes();
    if (p) {
      const at = nextSlot({ taken, nowMs: nowMs(), pc: p.pc, liveTotal: liveTotal(), audience: opts.audience === undefined ? loadAudience() : opts.audience, ...(p.horizonDays ? { days: p.horizonDays } : {}) });
      if (at !== null) return at;
      if (p.horizonDays) return null;
    }
    return Math.max(nowMs(), taken.length ? Math.max(...taken) + gap() : nowMs());
  }

  /** Adds a job for each Shorts clip in the YouTube queue that has none (only while Instagram is wanted). -> added count.
   *  Then a clip that failed for good as container-stuck gets its one fresh upload once reviveStuckAfterHours have passed. */
  async function sync(ytItems, store) {
    if ((await wants()) !== 'yes') return 0;
    let added = 0; let storied = 0; let noCopy = 0;
    const p = pacing();
    const known = new Set(queue.items().map((i) => i.id));
    for (const it of ytItems) {
      if (known.has(it.id) || it.state === 'failed' || it.deleteState === 'deleted') continue;
      const post = store.get(it.id);
      if (!post || post.target !== SHORTS) continue;
      // D498: never a job for a clip whose post copy (its video) is gone: it could only fail. Not added, said once a pass.
      if (!store.media(it.id, 'video')) { noCopy++; continue; }
      const at = slotNow(p);
      if (at === null) {
        // D475 S3: the next horizonDays are full. The clip goes out as a story instead (once; its job keeps the state
        // 'story' so it is never added again). Stories not allowed or off: it waits here until a Reel slot opens.
        if (opts.onOverflow?.(it.id) === true && queue.add(it.id, null)) { queue.patch(it.id, { state: 'story', reason: 'overflow-story' }); storied++; known.add(it.id); }
        continue;
      }
      if (queue.add(it.id, iso(at))) { added++; known.add(it.id); }
    }
    if (added) log(`posting: ${added} clip(s) added to the Instagram queue`);
    if (noCopy) log(`posting: ${noCopy} clip(s) not added to the Instagram queue: their post copy is missing`);
    if (storied) log(`posting: ${storied} clip(s) go out as Instagram stories (the next ${p.horizonDays} days of Reels are full)`);
    if (p?.reviveMs) {
      let revived = 0;
      const failedAt = (i) => ms(i.failedAt) ?? ms(i.updatedAt) ?? nowMs();
      const stuck = queue.items().filter((i) => i.state === 'failed' && i.reason === 'container-stuck' && !i.revived && nowMs() - failedAt(i) >= p.reviveMs)
        .sort((a, b) => failedAt(a) - failedAt(b));
      for (const i of stuck) {
        const post = store.get(i.id);
        if (!post || (post.status !== 'approved' && post.status !== 'uploaded') || !store.media(i.id, 'video')) continue; // nothing left to upload again
        queue.patch(i.id, { state: 'waiting', reason: 'container-stuck', attempts: 0, containerId: null, containerSince: null, nextAt: null, revived: true, dueAt: iso(slotNow(p)) });
        revived++;
      }
      if (revived) log(`posting: ${revived} clip(s) whose Instagram upload never finished get one fresh upload`);
    }
    return added;
  }

  /** True while the clip's file must be kept for Instagram (review D444):
   *   - a job exists: decided by the queue alone (kept until done or dropped by the user), whatever the flag or the
   *     connection says now, so switching Instagram off never deletes a file it was still going to post;
   *   - no job yet: kept only when sync would add one (a Shorts post not failed on YouTube) and Instagram is wanted or its
   *     state cannot be read. Long videos and YouTube-failed items are never held. */
  async function holdsFile(postId, { target = null, ytState = null } = {}) {
    const job = queue.get(postId);
    // S4: a clip sent out as a story is held while its story still waits to post (opts.storyPending; unknown = held)
    if (job?.state === 'story') { try { return opts.storyPending ? opts.storyPending(postId) !== false : true; } catch { return true; } }
    if (job) return job.state !== 'done' && job.state !== 'dropped';
    if (target !== SHORTS || ytState === 'failed') return false;
    return (await wants()) !== 'no';
  }

  /** "Drop Instagram queue" (one click, D332): every job not posted yet is dropped (never posted, never re-added), so its
   *  file is no longer held. Posted jobs stay. -> number dropped. */
  function dropQueue() {
    let n = 0;
    for (const it of queue.items()) if (it.state !== 'done' && it.state !== 'dropped') { queue.patch(it.id, { state: 'dropped', reason: 'dropped-by-user', nextAt: null }); n++; }
    if (n) log(`posting: dropped ${n} clip(s) from the Instagram queue`);
    return n;
  }

  /** Posts at most one due job. -> { posted?: id, skipped?: reason } */
  async function pass(store) {
    if ((await wants()) !== 'yes') return { skipped: 'not-wanted' };
    if (opts.halted?.()) return { skipped: 'stopped' };
    if (!recovered) { recovered = true; queue.recover(); sweepTmp(tmpDir()); }
    const t = nowMs();
    // D530 (user 2026-12-13: past-due posts first, oldest first): every job whose time and retry wait are over, by its
    // planned time, the oldest first. The 2026-11-27 order put a job tried once (nextAt set) behind every job not tried
    // yet; posting runs behind the plan, so an untried job was always due and a retry never got its turn (29 jobs since
    // early December). A job that keeps failing still cannot win every pass: its retry wait (nextAt) and its tries
    // (maxAttempts, or two processing failures) bound it.
    const due = queue.items().filter((i) => i.state === 'waiting' && ms(i.dueAt) !== null && ms(i.dueAt) <= t && (!i.nextAt || ms(i.nextAt) <= t))
      .sort(byPlan);
    if (!due.length) return { skipped: 'none-due' };
    const p = pacing();
    const last = ms(queue.lastPostedAt());
    if (last !== null && t - last < (p ? p.pc.minGapMinutes * 60 * 1000 : gap())) return { skipped: 'gap' };
    if (p) {
      // the day's seeded count (never above the account's live limit total): a job due beyond it waits for its own later slot
      const key = localDayKey(t, p.pc.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone);
      const posted = onDay(queue.items().filter((i) => i.state === 'done').map((i) => ms(i.postedAt)).filter((x) => x !== null), key, p.pc).length;
      if (posted >= allowedOnDay(key, p.pc, liveTotal())) {
        for (const i of due) if (i.reason !== 'daily-count') queue.patch(i.id, { reason: 'daily-count' });
        return { skipped: 'daily-count' };
      }
    }
    const blocked = await opts.liveBlock();
    if (blocked) { const why = blocked === 'output-live' ? 'stream-live' : blocked; for (const i of due) if (i.reason !== why) queue.patch(i.id, { reason: why }); return { skipped: why }; }
    const job = due[0];
    const post = store.get(job.id);
    const fail = (code) => { queue.patch(job.id, { state: 'failed', reason: code }); log(`posting: Instagram: ${igReasonText(code)}`); return { skipped: code }; };
    if (!post) return fail(store.missing?.(job.id) ? 'package-missing' : 'unknown-post');
    if (post.status !== 'approved' && post.status !== 'uploaded') return fail('not-approved');
    const cap = reelCaption(post, opts.limits ?? loadLimits());
    if (!cap.ok) return fail('over-limit');
    const video = store.media(job.id, 'video');
    if (!video) return fail('video-missing');
    let cfg;
    try { cfg = opts.cfg ?? loadIgConfig(); } catch { queue.patch(job.id, { reason: 'bad-config', nextAt: iso(t + WAIT_MS) }); return { skipped: 'bad-config' }; }
    queue.patch(job.id, { state: 'posting', reason: null });
    // D530: after Instagram could not process this clip once, a cleaned-up copy goes instead (Meta's Reels rules: AAC at
    // 128 kbps, no edit lists, moov atom first; the picture is copied as it is). Made in a temp folder, deleted after.
    let sendFile = video.file; let copy = null;
    const fails = mediaFailsOf(job);
    if (fails > 0 && !job.containerId) {
      copy = path.join(tmpDir(), `${String(job.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)}.mp4`);
      let ok = false;
      try { ok = await (opts.conformVideo ?? conformForReels)({ src: video.file, out: copy, ffmpeg: opts.ffmpeg }); } catch { ok = false; }
      if (ok && existsSync(copy)) { sendFile = copy; log('posting: Instagram: sending a cleaned-up copy of the video (Instagram could not process it last time)'); }
      else { try { rmSync(copy, { force: true }); } catch { /* none made */ } copy = null; log('posting: Instagram: the cleaned-up copy could not be made; the video is sent as it is'); }
    }
    try {
      const r = await publishReel({ auth: opts.auth, videoPath: sendFile, caption: cap.caption, cfg, fetchImpl: opts.fetchImpl, endpoints: opts.endpoints, sleep: opts.sleep,
        resumeContainer: job.containerId ?? undefined,
        onContainer: (id) => queue.patch(job.id, id === job.containerId ? { containerId: id } : { containerId: id, containerSince: iso(nowMs()) }),
        beforeStep: async () => {
          if (opts.halted?.()) throw new InstagramError('stopped-by-user', 'stopped');
          const b = await opts.liveBlock();
          if (b) throw new InstagramError(b === 'output-live' ? 'stream-live' : b, 'a stream is live or starting');
        } });
      const at = iso(nowMs());
      if (Number.isInteger(r.total)) queue.setLive(r.total, at);
      queue.patch(job.id, { state: 'done', mediaId: r.mediaId, postedAt: at, reason: null, containerId: null, containerSince: null, nextAt: null });
      try { opts.onPosted?.(job.id); } catch { /* a story problem never undoes a posted reel */ }
      log(`posting: posted 1 clip to Instagram${Number.isFinite(r.left) ? ` (${r.left} left in Instagram's 24 hours)` : ''}`);
      return { posted: job.id };
    } catch (e) {
      const code = typeof e?.code === 'string' ? e.code : 'error';
      // Meta's own reason (cleaned: no tokens, no URLs) goes to the log and the job, so a failure can be understood later.
      const why = metaErrorText(e?.meta);
      const detail = `${e?.step ? ` at ${e.step}` : ''}${why ? `: ${why}` : ''}`;
      if (e?.meta || e?.step) queue.patch(job.id, { lastError: { code: code.slice(0, 40), step: e?.step ?? null, meta: e?.meta ?? null, at: iso(nowMs()) } });
      const later = (w, extra = {}) => queue.patch(job.id, { state: 'waiting', reason: code, nextAt: iso(nowMs() + w), ...extra });
      if (['stream-live', 'output-state-unreadable', 'stopped-by-user'].includes(code)) later(0);
      else if (NEEDS_USER.has(code)) { wantCache = null; later(WAIT_MS); }
      else if (code === 'limit-reached' || code === 'rate-limited') later(LIMIT_WAIT_MS);
      else if ((code === 'processing-timeout' || code === 'container-unknown') && job.containerId) {
        // A container Instagram never finishes is not retried for ever: past stuckContainerMs on the same container id
        // (clock = containerSince; old queue files lack it, so it starts at the first such failure) the id is dropped, the
        // next try uploads again, and it counts as an attempt.
        const since = ms(job.containerSince) ?? nowMs();
        if (nowMs() - since < (cfg.stuckContainerMs ?? DEFAULT_STUCK_MS)) later(cfg.pollEveryMs * 12, { containerSince: iso(since) });
        else {
          const attempts = (job.attempts ?? 0) + 1;
          const drop = { attempts, containerId: null, containerSince: null };
          // one fresh upload only (sync revives it after reviveStuckAfterHours): a revived job that gets stuck again is final
          if (attempts >= cfg.maxAttempts || job.revived) queue.patch(job.id, { state: 'failed', reason: 'container-stuck', failedAt: iso(nowMs()), ...drop });
          else later(cfg.retryMinutes * 60 * 1000 * 2 ** (attempts - 1), { reason: 'container-stuck', ...drop });
          log(`posting: Instagram: ${igReasonText('container-stuck')}`);
          return { skipped: 'container-stuck' };
        }
      }
      else if (code === 'processing-timeout' || code === 'request-timeout'|| code === 'network-error' || code === 'container-unknown') later(cfg.pollEveryMs * 12);
      // review 2026-11-29: "not ready" that escapes the publish loop is only a wait (no try counted); a "gone" answer from
      // media_publish keeps the container id, so the next try reads its status first (PUBLISHED = done, only NOT_FOUND,
      // ERROR or EXPIRED upload again) and a post that did go out is never posted twice
      else if (code === 'container-not-ready') later(cfg.pollEveryMs * 12);
      else if (code === 'container-gone' && e?.step === 'publish' && queue.get(job.id)?.containerId) later(cfg.pollEveryMs * 12);
      else if (code === 'graph-transient' || code === 'container-gone') {
        // retryable: a growing wait (1 min, 2, 4 ... at most retryMinutes), counted, failed after maxAttempts; a gone
        // container is dropped so the next try uploads again
        const attempts = (job.attempts ?? 0) + 1;
        const drop = code === 'container-gone' ? { containerId: null, containerSince: null } : {};
        if (attempts >= cfg.maxAttempts) queue.patch(job.id, { state: 'failed', attempts, reason: code, ...drop });
        else later(Math.min(cfg.retryMinutes * 60 * 1000, cfg.pollEveryMs * 12 * 2 ** (attempts - 1)), { attempts, ...drop });
      }
      else if (FINAL.has(code)) fail(code);
      else if (processingFailed(e?.meta)) {
        // D530: Instagram could not process the video. The next try sends a cleaned-up copy; a second failure of the same
        // clip is final (plain words and Try again on the Schedule list), so it never blocks the queue.
        const n = fails + 1;
        if (n >= MEDIA_FAILS_MAX) queue.patch(job.id, { state: 'failed', reason: 'media-processing-failed', mediaFails: n, attempts: (job.attempts ?? 0) + 1, failedAt: iso(nowMs()), containerId: null, containerSince: null, nextAt: null });
        else later(cfg.retryMinutes * 60 * 1000, { reason: 'media-processing-retry', mediaFails: n, attempts: (job.attempts ?? 0) + 1, containerId: null, containerSince: null });
        log(`posting: Instagram: ${igReasonText(n >= MEDIA_FAILS_MAX ? 'media-processing-failed' : 'media-processing-retry')}${detail}`);
        return { skipped: code };
      }
      else {
        const attempts = (job.attempts ?? 0) + 1;
        const drop = code === 'container-error' || code === 'container-expired' ? { containerId: null } : {};
        if (attempts >= cfg.maxAttempts) queue.patch(job.id, { state: 'failed', attempts, reason: code.slice(0, 40), ...drop });
        else later(cfg.retryMinutes * 60 * 1000 * 2 ** (attempts - 1), { attempts, ...drop });
      }
      log(`posting: Instagram: ${igReasonText(code)}${detail}`);
      return { skipped: code };
    } finally {
      if (copy) { try { rmSync(copy, { force: true }); } catch { /* the next start's sweep removes it */ } }
    }
  }
  const tmpDir = () => path.join(opts.dataDir, 'posting', IG_TMP_DIR);

  /** SM6/D472: when today has fewer unused reels than its count, say so in plain words (supply-limited: fewer post, never a repeat). */
  function supplyNote() {
    const p = pacing(); if (!p) return null;
    const t = nowMs(); const tz = p.pc.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone; const key = localDayKey(t, tz);
    const items = queue.items();
    const posted = onDay(items.filter((i) => i.state === 'done').map((i) => ms(i.postedAt)).filter((x) => x !== null), key, p.pc).length;
    const waiting = items.filter((i) => i.state === 'waiting').length;
    const want = allowedOnDay(key, p.pc, liveTotal());
    if (posted + waiting >= want) return null;
    return `Fewer reels today: ${want} are planned but only ${posted + waiting} unused reel${posted + waiting === 1 ? ' is' : 's are'} ready. A reel is never posted twice from the same footage, so fewer go out until new reels are made.`;
  }

  function summary() {
    const items = queue.items();
    const n = (s) => items.filter((i) => i.state === s).length;
    const waiting = items.filter((i) => i.state === 'waiting');
    const withReason = waiting.find((i) => i.reason) ?? null;
    const reason = withReason?.reason ?? null;
    // D530: the real next try (never a planned time that is already past)
    const first = [...nextTries().values()].map((x) => x.at).sort((a, b) => a - b)[0];
    return { waiting: n('waiting'), posting: n('posting'), done: n('done'), failed: n('failed'), dropped: n('dropped'), story: n('story'), nextAt: first === undefined ? null : iso(first),
      lastPostedAt: queue.lastPostedAt(), reason, reasonText: igJobReasonText(withReason), supplyNote: supplyNote() };
  }

  // auth/net: the same sign-in and test seams for the insights reader (Instagram winners, 2026-11-26)
  return { queue, wants, sync, holdsFile, dropQueue, pass, summary, nextTries, resetPass: () => { wantCache = null; },
    auth: opts.auth, net: { fetchImpl: opts.fetchImpl, endpoints: opts.endpoints, cfg: opts.cfg } };
}

/** D530: the real next try of every waiting job, read from the files only (no sign-in): the queue, the pacing block of
 *  instagram.json and the schedule seed. -> Map(id -> { at, afterCurrent }); empty when the queue cannot be read. */
export function readIgNextTries(dataDir, { nowMs = Date.now(), cfg = null, seed = null } = {}) {
  try {
    const { q, pc, gapMs, liveTotal } = readIgPacing(dataDir, { nowMs, cfg, seed });
    return igNextTries(q.items(), { nowMs, gapMs, lastPostedAt: q.lastPostedAt(), pc, liveTotal });
  } catch { return new Map(); }
}

/** The queue and its pacing as pass() uses them, from the files only: { q, pc (null = no pacing block), gapMs,
 *  liveTotal (the account's limit total read in the last 24 h, else null) }. Throws when the queue cannot be read. */
export function readIgPacing(dataDir, { nowMs = Date.now(), cfg = null, seed = null } = {}) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME));
  let c = cfg; if (!c) { try { c = loadIgConfig(); } catch { c = null; } }
  let sd = seed;
  if (sd === null) { try { const sc = loadScheduleConfig(DEFAULT_SCHEDULE, { userFile: userScheduleFile(dataDir) }); sd = Number.isFinite(sc?.seed) ? sc.seed : 0; } catch { sd = 0; } }
  const pc = c?.pacing ? pacingConfig(c.pacing, sd) : null;
  const l = q.live(); const liveTotal = l && Number.isInteger(l.total) && ms(l.at) !== null && nowMs - ms(l.at) < 24 * HOUR ? l.total : null;
  return { q, pc, gapMs: pc ? pc.minGapMinutes * 60 * 1000 : HOUR, liveTotal };
}

/** D540 "Retry failed": a failed job that can work again (not a final refusal such as a missing file). */
export const igRetryable = (job) => job?.state === 'failed' && !FINAL.has(job.reason);
/** D540 "Retry failed" for Instagram: every retryable failed job waits again with a fresh try count. Its time is its own
 *  when that is still ahead, else the next free pacing slot (as a new job gets; the gap rule with no pacing), so a bulk
 *  retry never piles up at once; pass() still keeps the gap and the day's count. opts (tests): { cfg, seed, audience }.
 *  -> { retried, skipped } */
export function retryFailedInstagram(dataDir, nowMs = Date.now(), { cfg = null, seed = null, audience } = {}) {
  const { pc, gapMs, liveTotal } = readIgPacing(dataDir, { nowMs, cfg, seed });
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME), () => nowMs);
  let aud = audience;
  if (aud === undefined) { try { aud = loadAudience(); } catch { aud = null; } }
  const taken = () => q.items().filter((i) => i.state !== 'dropped' && i.state !== 'failed').map((i) => ms(i.postedAt) ?? ms(i.dueAt)).filter((t) => t !== null);
  const slot = () => {
    const t = taken();
    const at = pc ? nextSlot({ taken: t, nowMs, pc, liveTotal, audience: aud }) : null;
    return at ?? Math.max(nowMs, t.length ? Math.max(...t) + gapMs : nowMs);
  };
  let retried = 0; let skipped = 0;
  for (const it of q.items()) {
    if (it.state !== 'failed') continue;
    if (!igRetryable(it)) { skipped++; continue; }
    const own = ms(it.dueAt);
    const dueAt = own !== null && own > nowMs ? own : slot();
    // as the row's Retry (queueInstagramNow): a kept container id is checked first on the next try, so nothing posts twice
    q.patch(it.id, { state: 'waiting', dueAt: iso(dueAt), nextAt: null, attempts: 0, reason: null, ...(it.reason === 'media-processing-failed' ? { mediaFails: MEDIA_FAILS_MAX - 1 } : {}) });
    retried++;
  }
  return { retried, skipped };
}

/** Per-clip Instagram state for the posts list and the Settings section: { [postId]: { state, dueAt, nextTryAt, postedAt, reason } }.
 *  D530: nextTryAt is the real next try of a waiting job (never a past time), afterCurrent: it waits for the post being sent. */
export function readInstagramStates(dataDir, { nowMs = Date.now() } = {}) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME));
  const tries = readIgNextTries(dataDir, { nowMs });
  return Object.fromEntries(q.items().map((i) => [i.id, { state: i.state, dueAt: i.dueAt ?? null, nextTryAt: tries.has(i.id) ? iso(tries.get(i.id).at) : null,
    afterCurrent: tries.get(i.id)?.afterCurrent === true, postedAt: i.postedAt ?? null, reason: i.reason ?? null }]));
}
