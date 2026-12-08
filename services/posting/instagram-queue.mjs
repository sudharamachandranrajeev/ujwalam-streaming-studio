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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadLimits } from './index.mjs';
import { IG_FLAG, InstagramError, loadIgConfig, metaErrorText, publishReel, reelCaption } from './instagram.mjs';
import { allowedOnDay, loadAudience, nextSlot, onDay, pacingConfig } from './instagram-pacing.mjs';
import { localDayKey } from './schedule.mjs';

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
});
export const igReasonText = (code) => (code ? IG_REASON_TEXT[code] ?? `Instagram post failed (${String(code).slice(0, 40)})` : null);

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
    get: (id) => read().items[id] ?? null,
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
      const j = read(); const it = j.items[id]; if (!it) return null;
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
    if (it.state !== 'done') q.patch(id, { state: 'waiting', dueAt: iso(nowMs), nextAt: null, attempts: 0, reason: null });
  }
  return q.get(id);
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
    if (!recovered) { recovered = true; queue.recover(); }
    const t = nowMs();
    const due = queue.items().filter((i) => i.state === 'waiting' && ms(i.dueAt) !== null && ms(i.dueAt) <= t && (!i.nextAt || ms(i.nextAt) <= t))
      // Fairness (2026-11-27): a job already tried and deferred (nextAt set) goes behind every job not tried yet, so one stuck
      // job cannot win every pass. Untried jobs go by dueAt; deferred ones by nextAt (the longest-waiting retry first).
      .sort((a, b) => (a.nextAt ? 1 : 0) - (b.nextAt ? 1 : 0) || (a.nextAt ? ms(a.nextAt) - ms(b.nextAt) : ms(a.dueAt) - ms(b.dueAt)));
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
    try {
      const r = await publishReel({ auth: opts.auth, videoPath: video.file, caption: cap.caption, cfg, fetchImpl: opts.fetchImpl, endpoints: opts.endpoints, sleep: opts.sleep,
        resumeContainer: job.containerId ?? undefined,
        onContainer: (id) => queue.patch(job.id, id === job.containerId ? { containerId: id } : { containerId: id, containerSince: iso(nowMs()) }),
        beforeStep: async () => {
          if (opts.halted?.()) throw new InstagramError('stopped-by-user', 'stopped');
          const b = await opts.liveBlock();
          if (b) throw new InstagramError(b === 'output-live' ? 'stream-live' : b, 'a stream is live or starting');
        } });
      const at = iso(nowMs());
      if (Number.isInteger(r.total)) queue.setLive(r.total, at);
      queue.patch(job.id, { state: 'done', mediaId: r.mediaId, postedAt: at, reason: null, containerId: null, containerSince: null });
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
      else {
        const attempts = (job.attempts ?? 0) + 1;
        const drop = code === 'container-error' || code === 'container-expired' ? { containerId: null } : {};
        if (attempts >= cfg.maxAttempts) queue.patch(job.id, { state: 'failed', attempts, reason: code.slice(0, 40), ...drop });
        else later(cfg.retryMinutes * 60 * 1000 * 2 ** (attempts - 1), { attempts, ...drop });
      }
      log(`posting: Instagram: ${igReasonText(code)}${detail}`);
      return { skipped: code };
    }
  }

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
    const reason = waiting.find((i) => i.reason)?.reason ?? null;
    return { waiting: n('waiting'), posting: n('posting'), done: n('done'), failed: n('failed'), dropped: n('dropped'), story: n('story'), nextAt: waiting.map((i) => i.dueAt).filter(Boolean).sort()[0] ?? null,
      lastPostedAt: queue.lastPostedAt(), reason, reasonText: igReasonText(reason), supplyNote: supplyNote() };
  }

  // auth/net: the same sign-in and test seams for the insights reader (Instagram winners, 2026-11-26)
  return { queue, wants, sync, holdsFile, dropQueue, pass, summary, resetPass: () => { wantCache = null; },
    auth: opts.auth, net: { fetchImpl: opts.fetchImpl, endpoints: opts.endpoints, cfg: opts.cfg } };
}

/** Per-clip Instagram state for the posts list and the Settings section: { [postId]: { state, dueAt, postedAt, reason } }. */
export function readInstagramStates(dataDir) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME));
  return Object.fromEntries(q.items().map((i) => [i.id, { state: i.state, dueAt: i.dueAt ?? null, postedAt: i.postedAt ?? null, reason: i.reason ?? null }]));
}
