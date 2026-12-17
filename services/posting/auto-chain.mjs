// SPDX-License-Identifier: GPL-3.0-or-later
// D300 auto-post chain: after a clip job renders, package -> auto-approve (rules) -> private YouTube upload, with no
// manual CLI step. Behind the flags `posting` + `auto-post` (both off by default) and an `autoUpload` rule file.
//   createPostChain({ dataDir, ... }) -> { afterRun(runDir, status), tick(status), summary() }
//   readQueueSummary(dataDir)         -> plain-language queue state for the control page (no ids of tokens, no text)
// Safety (all fail closed):
//   - nothing uploads while any stream sink is active/starting, or when the output state cannot be read; the check is
//     repeated before every 8 MiB chunk, so a stream that starts mid-upload stops it (the session is kept and resumes).
//   - a recording running does not block (D300): a local recording uses disk and the encoder, an upload uses network and
//     a little CPU; the stream sinks are what an upload must never compete with.
//   - the ledger (youtube.mjs) refuses a second upload of the same video; the queue only adds retries around it.
//   - queue states: queued -> uploading -> done | failed. A failed try backs off (5 min, doubling, capped at 6 h);
//     "not signed in" and "stream live" waits cost no attempts. After MAX_ATTEMPTS the item is failed (kept for the user).
//   - tokens are never written: the queue holds post ids, states, times, the video id and the resumable session URL.
// Source (D375): the finished videos in the clips folder (clips-source.mjs; scanned every SCAN_EVERY_MS) and each clip
// job's run (afterRun) are packaged; posts are approved and queued oldest first (madeAt, from the file name).
// Scheduled posting (flag `post-schedule`, off; D310, D375; settings data/posting/schedule.json and the user's own
// <data>/posting/schedule.json from Settings > Posting & growth > Auto-post):
//   - an automatic upload ALWAYS has a publish time: with post-schedule off the items wait ('schedule-off'), they are
//     never uploaded without one (D375, user 2026-11-13: "upload the post as scheduled (not as private)").
//   - every queued item gets a slot (publishAt, UTC) before its upload starts: the earliest free time that is at least the
//     gap away from every scheduled or recently published post on the channel (read once per pass, only when an item
//     needs a slot) and every time already in this queue (rule: schedule.mjs, planQueueSlots); slots are saved on the
//     item, so a retry or restart reuses the same slot.
//   - fail closed: no readonly scope, a failed or incomplete (page cap hit) channel read or a bad settings file -> the
//     item waits without a slot (no attempt used), nothing is uploaded and no slot is guessed.
//   - a slot is never given back: a failed upload keeps it (that time stays empty on the channel).
//   - the slot is re-checked right before a session starts or resumes (>= now + minLeadHours) and before every chunk
//     (>= now + marginMinutes) in youtube.mjs; every chunk request is aborted chunkDeadlineSeconds before the time,
//     and the final chunk only starts if its estimated transfer fits. Too close: the upload stops ('slot-passed' / 'slot-passed-mid'), an
//     unfinished session is dropped, and on the next pass the item gets the next free slot by the same rule (D314, D375);
//     other queued items keep their slots.
//   - a queued slot with no session yet is re-checked before its upload starts (Codex review 2026-11-13): a due item
//     triggers a fresh channel read, and a slot that is now within the gap of a channel post or another kept slot (the
//     channel changed, or the gap grew) gets a new slot by the same rule (schedule.mjs planQueueSlots). A failed read
//     keeps such an item waiting; it never uploads on an unchecked slot.
//     A slot more than maxAheadDays ahead is not given out; the item waits ('schedule-beyond-cap'). Nothing finishes with a
//     passed time. Each session's own publish time is saved (sessionPublishAt) and the time recorded as posted is the
//     one Google really got; a finished upload whose time had already passed is marked plainly ('went-public-early').
//   - live: nothing changes. Approvals, slots and uploads all wait for the stream to end (same fail-closed check).
// After posting (flag `post-delete-uploaded`, off; D375): a done item is checked on YouTube (videos.list) every
// STATUS_EVERY_MS; once processed, the uploaded clips-folder file is deleted permanently (delete-uploaded.mjs: every
// check and the log). Each check also saves lastStatus { uploadStatus, privacyStatus, checkedAt }, so the queue can tell
// whether a post went public at its time.
// Daily budget (quota-budget.mjs, Codex review 2026-11-13): every upload start or resume counts against the rules'
// maxUploadsPerDay (UTC day) and the quota units (Pacific day); every API read (schedule reads, status checks) counts 1
// unit. Over budget: the items wait ('daily-cap-reached' / 'quota-day-used'), no attempt is used.
// D444 (IP2): Instagram Reels, opt-in by the caller (opts.instagram: true | { auth, fetchImpl, endpoints, cfg, sleep }; the
// studio launcher passes true). Each Shorts clip in the queue gets an Instagram job (instagram-queue.mjs) while the flag
// instagram-autopost is on and Instagram is connected; one due job is posted per pass, never while live. The delete pass
// keeps a clip's file while Instagram still wants it (not posted yet, failed, or its state unreadable).
// D409 (second Codex review, 2026-11-21): this chain is the only sender. Every upload goes through sendGated (budget
// gate + quotaExceeded record) inside one schedule-lock hold per pass; every new session is preceded by a complete
// channel read in that hold and the 60-min check. The studio's Upload button and `cli.mjs youtube upload` only queue.
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../flags/index.mjs';
import { LEDGER_NAME, POSTING_FLAG, createPostStore, loadTemplates, packageRun, packageUploads, sha256File } from './index.mjs';
import { createTextHistory } from './post-text.mjs';
import { AI_TEXT_FLAG, withAiText } from './ai-text.mjs';
import { FLAG as LOCAL_MODEL_FLAG, createModelRunner } from '../local-model/runner.mjs';
import { AUTO_FLAG, AUTO_LOG_NAME, MAX_PER_DAY, NOTICE_TASK, NOTICE_TEXT, UPLOAD_TARGET, UPLOAD_TARGETS, createAutoLog, createRulesSource, instagramPromotedIds, instagramWinnerCandidates, liveBlock, oldestFirst, rankerMinScore, runAuto, youtubeFromWinners } from './auto-post.mjs';
import { scanClipsFolder } from './clips-source.mjs';
import { outputsOnAir } from '../studio-ui/record-clips.mjs';
import { DELETED_LOG_NAME, DELETE_FLAG, FINAL_KEEP, deleteUploadedFile } from './delete-uploaded.mjs';
import { clipsFolder } from '../studio-ui/user-settings.mjs';
import { createDataNotifier } from '../common/data-reload.mjs';
import { CAPTIONS_SCOPE, READONLY_SCOPE, createYoutubeAuth } from './oauth.mjs';
import { UploadError, checkUploadStatus, uploadCaptions, uploadPost } from './youtube.mjs';
import { DEFAULT_SCHEDULE, SCHEDULE_FLAG, ScheduleError, chunkDeadlineMs, fallbackBps, isRetry, loadScheduleConfig, marginMs, minLeadMs, planQueueSlots, slotClash, toIso, userScheduleFile } from './schedule.mjs';
import { readChannelSchedule } from './schedule-read.mjs';
import { ensureScheduleSeed } from './schedule-seed.mjs';
import { backlogOrder, clipFacts } from './backlog-order.mjs';
import { createQuotaBudget, exhaustedUntil, loadQuota, nextPacificMidnight, quotaFallback, recordQuotaExceeded } from './quota-budget.mjs';
import { MIX_FLAG, appliedKindShares } from '../learning/mix.mjs';
import { userKindShares } from './post-prefs.mjs';
import { SELF_OWNER, removeTaskFile, writeTaskFile } from '../studio-ui/tasks.mjs';
import { PROOF_EVERY_MS, checkInstagramMedia, proofPass } from './post-proof.mjs';
import { createInstagramAuth, loadIgConfig } from './instagram.mjs';
import { createInstagramPoster } from './instagram-queue.mjs';
import { createStoryPoster } from './stories.mjs';
import { createAnnouncer } from './announce.mjs';
import { createKillSnaps } from './kill-snaps.mjs';
import { createFacebookLive } from './facebook-live.mjs';
import { collectInstagram } from '../analytics/instagram.mjs';
import { GROWTH_FLAG, collect as collectGrowth } from '../analytics/index.mjs';
import { MAIN, accountOf, dayCap, dealPool, doneToday, nextUtcMidnight, pausedNow, readAccounts, readChannelState, refreshTargetFor, utcDay, waitingOf, writeChannelState } from './accounts.mjs';
import { createCredentialStore } from '../event-core/streamerbot/credential.mjs';
import { osProcStart, osProcStartAsync } from './monitor-owner.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const QUEUE_NAME = 'upload-queue.json';
export const BASE_DELAY_MS = 5 * 60 * 1000;
export const MAX_DELAY_MS = 6 * 60 * 60 * 1000;
export const SIGNIN_WAIT_MS = 30 * 60 * 1000;
export const MAX_ATTEMPTS = 8;
export const TICK_EVERY_MS = 30 * 1000;
/** D375: how often the clips folder is scanned for new videos, and how often a posted video's status is checked. */
export const SCAN_EVERY_MS = 15 * 60 * 1000;
export const GROWTH_EVERY_MS = 60 * 60 * 1000; // S2: one YouTube numbers read an hour at most
export const STATUS_EVERY_MS = 15 * 60 * 1000;
/** At most this many status checks per pass (1 quota unit each). */
export const STATUS_PER_PASS = 10;
const PERMANENT = new Set(['not-approved', 'video-changed', 'superseded', 'over-limit', 'unresolved-placeholders', 'unknown-post', 'package-missing', 'video-missing', 'bad-publish-at', 'publish-at-required', 'music-credit-missing', 'music-unchecked']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** PT3 (D408): the "Run auto-post now" request file (<dataDir>/posting/auto-run-now.json). The studio writes it (refused
 *  while live or starting); the chain's next tick takes it and runs a pass at once. Every live check still applies. */
export const RUN_NOW_NAME = 'auto-run-now.json';
/** fill (D540 "Schedule now"): the pass also makes the queued clips that wait on a read, a sign-in or a busy lock due at
 *  once (fillWaiting), so they get free times now. A fill request is never lost to a plain one written after it. */
export function requestRunNow(dataDir, nowMs = Date.now(), { fill = false } = {}) {
  const f = path.join(dataDir, 'posting', RUN_NOW_NAME);
  mkdirSync(path.dirname(f), { recursive: true });
  const had = fill ? null : readJson(f);
  writeFileSync(`${f}.tmp`, JSON.stringify({ atMs: nowMs, ...(fill || had?.fill === true ? { fill: true } : {}) }));
  renameSync(`${f}.tmp`, f);
}
/** -> null (no request) or { fill }. */
function takeRunNow(dataDir) {
  const f = path.join(dataDir, 'posting', RUN_NOW_NAME);
  if (!existsSync(f)) return null;
  const j = readJson(f);
  try { rmSync(f, { force: true }); } catch { return null; }
  return { fill: j?.fill === true };
}

/** D540: the waits "Schedule now" ends early. Never the day's caps, the quota day, a live stream or a held clip: those
 *  still hold, and the pass checks every rule (the 60-minute gap, the quota) again anyway. */
export const FILL_REASONS = Object.freeze(new Set(['schedule-read-failed', 'schedule-read-incomplete', 'schedule-read-bad-answer', 'schedule-scope-missing', 'schedule-config-bad',
  'schedule-off', 'schedule-busy', 'schedule-beyond-cap', 'schedule-clash', 'slot-passed', 'request-timeout', 'sender-elsewhere', 'not-signed-in', 'no-oauth-client',
  'credentials-unreadable', 'quota-busy', 'quota-unreadable', 'interrupted']));
/** Makes every queued clip waiting on a FILL_REASONS wait due now. -> number made due. */
export function fillWaiting(queue, nowMs) {
  let n = 0;
  for (const i of queue.items()) {
    if (i.state !== 'queued' || !i.nextAt || Date.parse(i.nextAt) <= nowMs || !FILL_REASONS.has(i.reason)) continue;
    queue.patch(i.id, { nextAt: null }); n++;
  }
  return n;
}
/** D540 review: "Schedule now" at most once per BASE_DELAY_MS, and not within BASE_DELAY_MS of the last channel read
 *  try (the pass would only read the channel again). -> null (allowed) or { code, text, untilMs }. */
export function scheduleNowCooldown(dataDir, nowMs) {
  const q = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs);
  const asked = Date.parse(q.fillAskedAt() ?? '');
  if (Number.isFinite(asked) && nowMs - asked < BASE_DELAY_MS && nowMs >= asked) {
    const m = Math.round((nowMs - asked) / 60000);
    return { code: 'schedule-now-cooldown', untilMs: asked + BASE_DELAY_MS, text: `Schedule now was asked ${m < 1 ? 'just now' : `${m} min ago`}; it works again in a few minutes.` };
  }
  const read = Date.parse(q.lastReadOf(MAIN)?.at ?? '');
  if (Number.isFinite(read) && nowMs - read < BASE_DELAY_MS && nowMs >= read) {
    return { code: 'schedule-now-cooldown', untilMs: read + BASE_DELAY_MS, text: 'The channel was read less than 5 minutes ago; Schedule now works again in a few minutes.' };
  }
  return null;
}
/** D540 "Schedule now": checks the cooldown, notes the ask and writes the run-now request with fill. -> null or the
 *  cooldown (nothing written). */
export function requestScheduleNow(dataDir, nowMs) {
  const cool = scheduleNowCooldown(dataDir, nowMs);
  if (cool) return cool;
  createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs).setFillAskedAt();
  requestRunNow(dataDir, nowMs, { fill: true });
  return null;
}
/** A resumable upload session lives about a week on Google's side (YouTube Data API "Resumable uploads": the session
 *  URI expires after one week); a failed upload with a session older than that may have finished there, so a bulk retry
 *  leaves it for its own row. */
export const RESUMABLE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const RETRY_SKIP_TEXT = Object.freeze({
  'needs-fix': 'needs a fix first; use Retry on that row',
  'not-winner': 'not an Instagram winner',
  'too-old': 'upload too old to resume safely; use Retry on that row after checking the channel',
});
/** D540 "Retry failed" for YouTube: every failed upload that can work again is queued again with a fresh try count
 *  (retryNow). Left for their own row: a failure that needs a fix first (PERMANENT: a changed or missing file, a newer
 *  version, text over a limit, ...), an upload with a session older than RESUMABLE_SESSION_MS, and (rules.youtubeSource
 *  'instagram-winners') a clip that is not an Instagram winner. -> { retried, skipped, why: { code: n } } */
export function retryFailedUploads(dataDir, nowMs = Date.now(), { rules = null } = {}) {
  const q = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs);
  const winners = youtubeFromWinners(rules) ? instagramPromotedIds(dataDir) : null;
  let retried = 0; let skipped = 0; const why = {};
  const skip = (code) => { skipped++; why[code] = (why[code] ?? 0) + 1; };
  for (const i of q.items()) {
    if (i.state !== 'failed') continue;
    if (PERMANENT.has(i.reason)) { skip('needs-fix'); continue; }
    if (winners && !winners.has(i.id)) { skip('not-winner'); continue; }
    const at = Date.parse(i.updatedAt ?? '');
    if (i.session && (!Number.isFinite(at) || nowMs - at > RESUMABLE_SESSION_MS)) { skip('too-old'); continue; }
    if (q.retryNow(i.id)) retried++;
  }
  return { retried, skipped, why };
}

/**
 * Fourth Codex review 2026-11-21 (D409): ONE sender. The studio's posting chain (createPostChain, started once by
 * services/studio-ui/launch.mjs) is the only code that starts upload sessions or sends chunks: uploadPost has no other
 * caller; `cli.mjs youtube upload`, the studio's Upload button and "Run auto-post now" only queue the clip and write the
 * run-now request file. The whole pass (channel reads, the 60-min check, the upload charge, every session start and
 * chunk) runs in one hold:
 *   1. an in-process mutex per lock file: two passes in this process never overlap (a second waits up to waitMs, then
 *      throws code 'schedule-busy'; nothing is sent);
 *   2. the file <dataDir>/posting/schedule.lock, created exclusively, only as a guard against a SECOND sender process
 *      (e.g. a second studio on the same data folder: no single-instance guard exists in the launcher, UNVERIFIED that
 *      one is ever started). A lock that is present and not provably ours is never taken over: the pass refuses with
 *      code 'sender-elsewhere' (plain-words notice; nothing sent). The one exception: a lock whose process is dead (or
 *      a leftover of this very process, which holds the in-process mutex) may be removed by the process that will then
 *      hold it, under an exclusive claim file for that exact lock, followed by an exclusive create. Any failure on
 *      that path (claim taken, file changed, create lost) refuses. No rename, no takeover of a live holder.
 * fn gets { held(), signal }: held() is false once the file is no longer this hold's, so the holder stops before it sends.
 */
export const LOCK_NAME = 'schedule.lock';
/** D540 M1: the whole-pass lock (createPostChain opts.passGuard; posting-switch.mjs, monitor.mjs). The same machinery
 *  as schedule.lock (withScheduleLock lockName), held around each chain pass, so the studio and the posting monitor never
 *  run a pass (Instagram included, which runs outside schedule.lock) at the same time, also at a hand-over. */
export const PASS_LOCK_NAME = 'pass.lock';
const LOCK_NAMES = [LOCK_NAME, PASS_LOCK_NAME];
const pidAlive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
/** Third Codex review (D409): the whole hold is capped (a pass never blocks posting for longer); past it the hold is
 *  given up (held() false, hold.signal aborted, the file released) and withScheduleLock rejects with
 *  code 'schedule-hold-cap'. */
export const LOCK_MAX_HOLD_MS = 60 * 60 * 1000;
const readRaw = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const parseOr = (raw) => { try { return JSON.parse(raw); } catch { return null; } };
const inProcess = new Map(); // lock file -> Promise settled when this process's current hold of it ends
const refuse = (file) => Object.assign(new Error('another sender holds the posting lock; nothing was sent'), { code: 'sender-elsewhere', lockFile: file });

const claimFileOf = (f, token) => `${f}.${String(token).replace(/[^A-Za-z0-9-]/g, '').slice(0, 80)}.claim`;
/** This process's start time (ms), written into the lock and the claim. */
const MY_START = Math.round(performance.timeOrigin);
const START_SLACK_MS = 5000; // an OS start this much after the recorded one (Node's timeOrigin) is another process
// osProcStart (another process's start time, ms or null): monitor-owner.mjs, shared with the posting monitor (D540 M1).
/**
 * 'dead' | 'alive' | 'unknown' for a recorded owner { pid, start? }. Dead = the pid is gone, or the pid now belongs to a
 * process created after the recorded start (pid reused). One-way (D540 M1 review, round 3): the recorded start is
 * Node's clock origin, taken some time after Windows created the process, so an OS start before it is the same
 * process (a slow Node start-up), never proof of another. A live pid with no recorded start (an older claim that holds only
 * a number) counts as alive; a live pid whose start cannot be read now is 'unknown'. Only 'dead' is ever cleared.
 */
function ownerState(owner, procStart = osProcStart, alive = pidAlive) {
  const pre = ownerPre(owner, alive);
  return pre ?? startState(owner, owner.pid === process.pid ? MY_START : procStart(owner.pid));
}
/** ownerState without blocking (D540 M1 review: the lock's dead-holder check runs on the studio's tick). */
async function ownerStateAsync(owner, procStart = osProcStartAsync, alive = pidAlive) {
  const pre = ownerPre(owner, alive);
  return pre ?? startState(owner, owner.pid === process.pid ? MY_START : await procStart(owner.pid));
}
function ownerPre(owner, alive) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return 'unknown';
  if (!alive(owner.pid)) return 'dead';
  if (!Number.isFinite(owner.start)) return 'alive';
  return null;
}
function startState(owner, now) {
  if (!Number.isFinite(now)) return 'unknown';
  return now - owner.start > START_SLACK_MS ? 'dead' : 'alive';
}
/** A claim's owner: { pid, start } JSON, or (the 7b5c7ec format, never shipped) a bare pid number -> { pid, start: null }. */
function parseClaim(raw) {
  if (raw === null) return null;
  const j = parseOr(raw);
  if (Number.isInteger(j)) return { pid: j, start: null };
  return j && typeof j === 'object' ? j : null;
}
const claimsOf = (f) => { try { const base = path.basename(f); return readdirSync(path.dirname(f)).filter((n) => n.startsWith(`${base}.`) && n.endsWith('.claim')).map((n) => path.join(path.dirname(f), n)); } catch { return []; } };
/**
 * Fifth/sixth Codex review (D409): a stuck posting lock = a claim file whose claimant is provably dead, and the lock it
 * names either absent (the crash came after the old lock was removed) or held by a dead process (the crash came
 * before). Never removed automatically: the notice offers one click, "Clear stuck posting lock" (D332).
 * -> null | { id, lockFile, claimFile, lockRaw (null = absent), claimRaw }.
 */
/** Eighth Codex review: an empty or unparseable file (a torn write from an older build) is dead-owned once it is older
 *  than this (no writer takes that long between create and write); younger counts as alive (wait). */
export const TORN_DEAD_MS = 60 * 1000;
const tornState = (file, nowMs = Date.now()) => { try { return nowMs - statSync(file).mtimeMs > TORN_DEAD_MS ? 'dead' : 'alive'; } catch { return 'alive'; } };
export function stuckLock(dataDir, { procStart = osProcStart } = {}) {
  // D540 M1: schedule.lock first, then the pass lock (the same rules; one click clears the one shown).
  for (const name of LOCK_NAMES) {
    const s = stuckLockAt(path.resolve(dataDir, 'posting', name), procStart);
    if (s) return s;
  }
  return null;
}
function stuckLockAt(f, procStart) {
  const lockRaw = readRaw(f); const lock = lockRaw === null ? null : parseOr(lockRaw);
  const lockOk = lock && typeof lock === 'object' && typeof lock.token === 'string' && Number.isInteger(lock.pid);
  // Seventh Codex review: general rule, no token matching. Stuck = EVERY claim's claimant dead, and the lock absent or
  // held by a dead owner (old or new token: a crash at any point of the dead-lock replacement). Eighth: a torn claim or
  // lock older than TORN_DEAD_MS counts as dead-owned; with no claim, a torn old lock alone is also stuck (acquire
  // refuses it and never removes it on its own).
  const claimFiles = claimsOf(f).sort();
  const lockTorn = lockRaw !== null && !lockOk;
  if (!claimFiles.length && !lockTorn) return null;
  const claims = [];
  for (const claimFile of claimFiles) {
    const claimRaw = readRaw(claimFile); const claim = parseClaim(claimRaw);
    const st = claim ? ownerState(claim, procStart) : tornState(claimFile);
    if (st !== 'dead') return null;
    claims.push({ file: claimFile, raw: claimRaw });
  }
  if (lockRaw !== null && (lockTorn ? tornState(f) : ownerState(lock, procStart)) !== 'dead') return null;
  // The id names every file as seen: a click made on an older view is refused as 'changed'.
  const id = `${claimFiles.map((c) => path.basename(c)).join(',')}:${lockRaw === null ? 'no-lock' : lockTorn ? 'torn' : lock.token}`;
  return { id, lockFile: f, claims, lockRaw };
}
/** Eighth Codex review: create `target` with its full content or not at all. The content goes to a unique temp file in
 *  the same folder, fsynced, then hard-linked to the target (atomic and exclusive: EEXIST = lost); the temp is removed. */
function createWhole(target, body) {
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = openSync(tmp, 'wx');
  // Ninth Codex review: writeSync may write less than asked; loop until every byte is in the temp file.
  try {
    const buf = Buffer.from(body);
    for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { linkSync(tmp, target); } finally { try { rmSync(tmp, { force: true }); } catch { /* removed as stale on a later start */ } }
}
/** On start: temp files of the lock and its claims older than 10 min (a crash between write and link) are removed. */
export function removeStaleLockTemps(dataDir, nowMs = Date.now()) {
  const dir = path.resolve(dataDir, 'posting');
  let names = []; try { names = readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!name.startsWith(`${LOCK_NAME}.`) || !name.endsWith('.tmp')) continue;
    const p = path.join(dir, name);
    try { if (nowMs - statSync(p).mtimeMs > 10 * 60 * 1000) { rmSync(p); n++; } } catch { /* gone or in use */ }
  }
  return n;
}
/**
 * The click: in the in-process mutex (never during this process's pass), re-verifies the same stuck lock (id) with dead
 * owners, then removes the verified lock file (compare-before-delete: if it now differs or is gone, nothing else is
 * removed) and the claim LAST. While the claim exists every acquire refuses, so no new lock can appear in between.
 * -> { cleared: true } | { cleared: false, code }.
 */
export async function clearStuckLock(dataDir, id, opts = {}) {
  // The mutex of the lock file the id names (schedule.lock or the pass lock, D540 M1); re-checked inside.
  const named = stuckLock(dataDir, opts);
  const f = named?.id === id ? named.lockFile : path.resolve(dataDir, 'posting', LOCK_NAME);
  let endMutex;
  try { endMutex = await takeMutex(f, opts.waitMs ?? 5000); } catch { return { cleared: false, code: 'busy' }; }
  try {
    const s = stuckLock(dataDir, opts);
    if (!s) return { cleared: false, code: 'not-stuck' };
    if (s.id !== id) return { cleared: false, code: 'changed' };
    if (s.claims.some((c) => readRaw(c.file) !== c.raw)) return { cleared: false, code: 'changed' };
    if (s.lockRaw !== null) {
      if (readRaw(s.lockFile) !== s.lockRaw) return { cleared: false, code: 'changed' };
      try { rmSync(s.lockFile); } catch { return { cleared: false, code: 'changed' }; }
    } else if (readRaw(s.lockFile) !== null) return { cleared: false, code: 'changed' };
    // Every dead claim, last (compare-before-delete each).
    for (const c of s.claims) {
      if (readRaw(c.file) !== c.raw) return { cleared: false, code: 'changed' };
      try { rmSync(c.file); } catch { return { cleared: false, code: 'changed' }; }
    }
    return { cleared: true };
  } finally { endMutex(); }
}
/** The in-process mutex per lock file (passes and the clear click). -> release function; throws code 'schedule-busy'. */
async function takeMutex(f, waitMs) {
  const waitStart = Date.now();
  while (inProcess.has(f)) {
    const left = waitMs - (Date.now() - waitStart);
    if (left <= 0) throw Object.assign(new Error('schedule busy'), { code: 'schedule-busy' });
    let t; await Promise.race([inProcess.get(f), new Promise((r) => { t = setTimeout(r, left); })]); clearTimeout(t);
  }
  let end; const mine = new Promise((r) => { end = r; }); inProcess.set(f, mine);
  return () => { if (inProcess.get(f) === mine) inProcess.delete(f); end(); };
}

/** Exclusive create of the lock file; on an existing file, the dead-holder path or a refusal. -> true | throws.
 *  seams: { pidAlive, procStart (async) } for tests. */
async function createLock(f, body, { pidAlive: alive = pidAlive, procStart = osProcStartAsync } = {}) {
  // Sixth Codex review: while ANY claim for this lock exists (another process is replacing a dead lock, or a crash left
  // one), refuse, even when the lock file is absent.
  if (claimsOf(f).length) throw refuse(f);
  try { createWhole(f, body); return true; } catch (e) { if (e?.code !== 'EEXIST') throw refuse(f); }
  const raw = readRaw(f);
  const cur = raw === null ? null : parseOr(raw);
  // Provably not held: this process's own leftover (this process holds the mutex), or its process has ended. D540 M1
  // review: never a bare pid: a live pid that now belongs to a process created after the recorded start (pid reused) is
  // dead too; a live pid whose start cannot be read, or that was created before the recorded start, is not (refuse).
  const dead = cur && typeof cur.token === 'string' && Number.isInteger(cur.pid)
    && (cur.pid === process.pid || (await ownerStateAsync(cur, procStart, alive)) === 'dead');
  if (!dead) throw refuse(f);
  const claim = claimFileOf(f, cur.token);
  // Fifth Codex review: the claim names its claimant (pid + process start time), so a crash-left claim can be proven dead.
  try { createWhole(claim, JSON.stringify({ pid: process.pid, start: MY_START })); } catch { throw refuse(f); } // another process judges the same lock
  try {
    if (readRaw(f) !== raw) throw refuse(f); // changed since it was judged
    rmSync(f);
    try { createWhole(f, body); } catch { throw refuse(f); } // a create in between won: refuse
    return true;
  } finally { try { rmSync(claim, { force: true }); } catch { /* a leftover claim names a lock that no longer exists */ } }
}

// setTimer/clearTimer: the cap's timer (default the real setTimeout/clearTimeout). A test passes its own to fire the cap
// at a chosen point of the pass instead of racing a short real cap against the work inside the hold (D539).
export async function withScheduleLock(dataDir, fn, { waitMs = 30 * 1000, maxHoldMs = LOCK_MAX_HOLD_MS, lockName = LOCK_NAME, pidAlive: alive, procStart, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!LOCK_NAMES.includes(lockName)) throw new Error(`unknown posting lock ${lockName}`);
  const f = path.resolve(dataDir, 'posting', lockName);
  mkdirSync(path.dirname(f), { recursive: true });
  // 1. In-process mutex.
  const endMutex = await takeMutex(f, waitMs);
  const token = `${process.pid}-${randomUUID()}`;
  // 2. The file guard against a second sender process.
  try { await createLock(f, JSON.stringify({ pid: process.pid, start: MY_START, token, at: Date.now() }), { ...(alive ? { pidAlive: alive } : {}), ...(procStart ? { procStart } : {}) }); } catch (e) { endMutex(); throw e; }
  let lost = false;
  const stop = new AbortController();
  const mine = () => parseOr(readRaw(f))?.token === token;
  // Only this hold ever changes a file carrying its token (nobody takes over a live holder), so check-then-remove is safe.
  const release = () => { if (mine()) { try { rmSync(f, { force: true }); } catch { /* the next pass sees it as this process's leftover */ } } };
  const hold = { held: () => !lost && mine(), signal: stop.signal };
  let capTimer = null;
  const cap = new Promise((_, reject) => {
    capTimer = setTimer(() => {
      lost = true; stop.abort(); release();
      reject(Object.assign(new Error('the schedule lock hold passed its cap'), { code: 'schedule-hold-cap' }));
    }, maxHoldMs);
    capTimer?.unref?.();
  });
  try { return await Promise.race([fn(hold), cap]); } finally {
    clearTimer(capTimer);
    lost = true;
    release();
    endMutex();
  }
}

/**
 * C1 (user 2026-11-24: long video captions "burned in and uploaded"): after a video's upload, its package's caption
 * file (captions.srt, long highlights only) goes up as the video's caption track. Needs the youtube.force-ssl
 * permission and quota.json captionUnits from today's budget, reserved right before the request (a sent request keeps
 * its charge). Never fails or repeats the upload: -> null (no caption file) | 'sent' | why not.
 */
export async function sendCaptions({ store, id, videoId, auth, budget, fetchImpl, signal = null }) {
  const sub = store.media(id, 'subtitles');
  if (!sub) return null;
  let accessToken;
  try {
    const scopes = typeof auth.grantedScopes === 'function' ? await auth.grantedScopes() : null;
    if (!Array.isArray(scopes) || !scopes.includes(CAPTIONS_SCOPE)) return 'captions-scope-missing';
    accessToken = await auth.accessToken();
  } catch { return 'not-signed-in'; }
  const why = budget.reserveCaption();
  if (why) return why;
  try { await uploadCaptions({ videoId, accessToken, srtPath: sub.file, fetchImpl, signal }); return 'sent'; } catch (e) { return String(e?.code ?? 'captions-failed'); }
}

/** C1 retry (handover open item "no retry for a caption track that failed", 2026-12-10): a long video whose caption
 *  track was not added is tried again on a later pass, CAPTION_RETRY_MS apart. A wait for sign-in or quota sends
 *  nothing and uses no try (the user may sign in again any day); a refused or failed send uses one of CAPTION_TRIES. */
export const CAPTION_TRIES = 3;
export const CAPTION_RETRY_MS = 6 * 60 * 60 * 1000;
export const CAPTION_WAITS = new Set(['captions-scope-missing', 'not-signed-in', 'quota-day-used', 'quota-exceeded', 'quota-unreadable', 'quota-busy']);
const CAPTION_DONE = new Set(['sent', 'no-file']);

/** The queue patch after a caption answer (null = no caption file). Pure. */
export function captionPatch(item, cap, nowMs) {
  const tries = (Number.isInteger(item?.captionTries) ? item.captionTries : 0) + (cap === null || cap === 'sent' || CAPTION_WAITS.has(cap) ? 0 : 1);
  return { captions: cap ?? 'no-file', captionTries: tries, captionAt: new Date(nowMs + CAPTION_RETRY_MS).toISOString() };
}

/** Uploaded items whose caption track is due another try. Items from before C1 (no captions field) are never tried. */
export function captionsDue(items, nowMs) {
  return items.filter((i) => i.state === 'done' && typeof i.videoId === 'string' && i.videoId && typeof i.captions === 'string' && !CAPTION_DONE.has(i.captions)
    && (Number.isInteger(i.captionTries) ? i.captionTries : 0) < CAPTION_TRIES && (!i.captionAt || Date.parse(i.captionAt) <= nowMs));
}

/**
 * D409 (second Codex review): the ONE function every upload goes through. It checks and charges today's upload budget
 * (quota-budget.mjs reserveUpload) right before the send, and records YouTube's quotaExceeded answer
 * (recordQuotaExceeded: the wait until the next Pacific midnight, persisted for every pass and the studio).
 * -> { blocked: why } (nothing sent) | { result } ; a quota answer rethrows with e.exhaustedUntil (ms | null).
 * send() must pass a publishAt to uploadPost (uploadPost refuses one without).
 */
// YM5: YouTube's uploadLimitExceeded answer is the channel's own daily limit (main's too), not the project's quota: it
// rethrows as 'upload-limit-exceeded' and records nothing, so only that channel pauses and the others keep posting. Every
// other quota answer (quotaExceeded, dailyLimitExceeded...) records the project-wide wait (PT2).
export async function sendGated({ dataDir, budget, capOf = null, nowMs = Date.now, send }) {
  const why = budget.reserveUpload(capOf);
  if (why) return { blocked: why };
  try { return { result: await send() }; } catch (e) {
    if (e?.code === 'quota-exceeded' && e.youtubeReason === 'uploadLimitExceeded') { e.code = 'upload-limit-exceeded'; throw e; }
    if (e?.code === 'quota-exceeded') {
      let until = null;
      try { until = Date.parse(recordQuotaExceeded(dataDir, nowMs()).exhaustedUntil); } catch { /* the budget still blocks on the next quota answer */ }
      e.exhaustedUntil = Number.isFinite(until) ? until : null;
    }
    throw e;
  }
}

export const backoffMs =(attempts) => Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));

/** Only stream sinks matter for an upload (D300). A malformed sink or answer still reads as "unreadable" (fail closed). */
export function streamOnly(outputsStatus) {
  return async () => {
    const st = await outputsStatus();
    if (!isPlain(st) || !Array.isArray(st.sinks)) return st;
    return { ...st, sinks: st.sinks.filter((s) => !isPlain(s) || s.kind !== 'record') };
  };
}

function writeJsonAtomic(file, obj) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, file);
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

/** D434: the saved channel read when it may be used again now, else null. Only a complete read (truncated exactly false,
 *  every list present) saved less than cfg.readReuseMinutes ago (and not in the future: a clock moved back never makes
 *  an old read look new) qualifies. -> { times, recent, last } (ms). Pure. */
export function reusableRead(s, nowMs, cfg) {
  const reuse = cfg?.readReuseMinutes;
  if (!Number.isInteger(reuse) || reuse <= 0 || !isPlain(s) || s.truncated !== false) return null;
  const at = typeof s.readAt === 'string' ? Date.parse(s.readAt) : NaN;
  if (!Number.isFinite(at) || at > nowMs || nowMs - at >= reuse * 60 * 1000) return null; // Codex D434: never a future time
  if (!Array.isArray(s.channelTimes) || !Array.isArray(s.recentTimes)) return null;
  const list = (a) => a.map((v) => Date.parse(v));
  const times = list(s.channelTimes); const recent = list(s.recentTimes);
  if (![...times, ...recent].every(Number.isFinite)) return null;
  const last = typeof s.channelLast === 'string' ? Date.parse(s.channelLast) : null;
  if (last !== null && !Number.isFinite(last)) return null;
  return { times, recent, last };
}

// ---------------------------------------------------------------- queue

export function createUploadQueue(file, now = () => Date.now()) {
  const read = () => { const j = readJson(file); return isPlain(j) && isPlain(j.items) ? j : { version: 1, items: {}, note: null }; };
  const write = (j) => writeJsonAtomic(file, j);
  return {
    file,
    items: () => Object.values(read().items),
    get: (id) => { const m = read().items; return Object.hasOwn(m, id) ? m[id] : null; },
    note: () => read().note ?? null,
    setNote(note) { const j = read(); j.note = note ? { ...note, at: new Date(now()).toISOString() } : null; write(j); },
    /** Last channel schedule read (post-schedule): { channelLast, count, scanned, truncated, readAt }. Used by the preview. */
    schedule: () => read().schedule ?? null,
    setSchedule(s) { const j = read(); j.schedule = s; write(j); },
    /** YM1: the last channel read of an added channel (main keeps `schedule` above). */
    scheduleOf: (acct) => (acct === MAIN ? read().schedule ?? null : read().schedules?.[acct] ?? null),
    setScheduleOf(acct, s) { if (acct === MAIN) { this.setSchedule(s); return; } const j = read(); j.schedules = { ...(isPlain(j.schedules) ? j.schedules : {}), [acct]: s }; write(j); },
    /** D540: the result of the last channel read try per channel: { at, ok, code, detail, scanned, count } (the status card). */
    lastReadOf: (acct) => { const r = read().lastRead; return isPlain(r) && isPlain(r[acct]) ? r[acct] : null; },
    setLastReadOf(acct, r) { const j = read(); j.lastRead = { ...(isPlain(j.lastRead) ? j.lastRead : {}), [acct]: { ...r, at: new Date(now()).toISOString() } }; write(j); },
    /** D540: when "Schedule now" was last asked (its cooldown). */
    fillAskedAt: () => { const v = read().fillAskedAt; return typeof v === 'string' ? v : null; },
    setFillAskedAt() { const j = read(); j.fillAskedAt = new Date(now()).toISOString(); write(j); },
    /** Adds a queued item unless the id is already known (in any state). YM1: a new item starts in the pool (account
     *  null); the chain deals it to a channel (accounts.mjs dealPool). */
    add(id) {
      const j = read();
      if (Object.hasOwn(j.items, id)) return false;
      const at = new Date(now()).toISOString();
      j.items[id] = { id, state: 'queued', attempts: 0, nextAt: null, reason: null, videoId: null, session: null, account: null, enqueuedAt: at, updatedAt: at };
      write(j); return true;
    },
    patch(id, fields) {
      const j = read(); const it = Object.hasOwn(j.items, id) ? j.items[id] : null; if (!it) return null;
      Object.assign(it, fields, { updatedAt: new Date(now()).toISOString() });
      write(j); return it;
    },
    /** "Retry now" (D301): a failed or waiting item is queued again at once with a fresh attempt count. Returns the item or null. */
    retryNow(id) {
      const j = read(); const it = Object.hasOwn(j.items, id) ? j.items[id] : null;
      if (!it || (it.state !== 'failed' && it.state !== 'queued')) return null;
      Object.assign(it, { state: 'queued', attempts: 0, nextAt: null, reason: null, updatedAt: new Date(now()).toISOString() });
      write(j); return it;
    },
    /** A crash mid-upload leaves 'uploading': it is just queued again (the saved session resumes it). */
    recover() {
      const j = read(); let n = 0;
      for (const it of Object.values(j.items)) if (it.state === 'uploading') { it.state = 'queued'; it.reason ??= 'interrupted'; n++; }
      if (n) write(j);
      return n;
    },
  };
}

/** C1: why a long video's caption track was not added, in plain words (the auto-post log). */
const CAPTION_TEXT = {
  'captions-scope-missing': 'sign in again and allow Ujwalam to manage your YouTube account (node services/posting/cli.mjs youtube signin)',
  'captions-not-permitted': 'YouTube refused; sign in again and allow managing your YouTube account',
  'not-signed-in': 'not signed in to YouTube',
  'quota-day-used': "today's YouTube quota has no room left for it",
  'quota-exceeded': 'the YouTube quota is used up for today',
  'quota-unreadable': 'the quota settings could not be read',
  'quota-busy': 'the quota counter was busy',
  'captions-failed': 'YouTube did not accept the caption file',
};

const REASON_TEXT = {
  'no-oauth-client': 'Not signed in to YouTube: the Google sign-in client is not set up yet',
  'not-signed-in': 'Not signed in to YouTube',
  'stream-live': 'Waiting until the stream ends',
  'output-state-unreadable': 'Waiting: could not confirm that no stream is live',
  'credentials-unreadable': 'Not signed in to YouTube: the saved sign-in could not be read',
  interrupted: 'Resuming after a restart',
  'schedule-scope-missing': 'Sign in again to allow reading scheduled posts (node services/posting/cli.mjs youtube signin)',
  'schedule-read-failed': 'Waiting: could not read the scheduled posts in YouTube Studio; will try again',
  'schedule-config-bad': 'Waiting: the schedule settings are not valid (Settings > Posting & growth > Auto-post, or data/posting/schedule.json)',
  'schedule-read-incomplete': 'Waiting: Ujwalam could not read far enough back in the channel uploads to see every scheduled post; raise maxPages in data/posting/schedule.json',
  'schedule-read-bad-answer': "Waiting: YouTube's answer about the scheduled posts was incomplete or late; tried again in a few minutes",
  'schedule-off': 'Waiting: switch on Scheduled posting; automatic uploads always go up with a publish time',
  'slot-passed': 'Getting a new public time: the planned one came too close before the upload could finish',
  'schedule-beyond-cap': 'Waiting: the next free public time is further ahead than the schedule allows (days ahead, Settings > Posting & growth > Auto-post); planned again later',
  'stopped-by-user': 'Stopped by you; tried again at the next start',
  'daily-cap-reached': "Waiting: today's uploads per day are used up (Settings > Posting & growth > Auto-post); continues tomorrow (UTC)",
  'quota-day-used': "Waiting: today's YouTube quota is used up; continues after midnight Pacific time (ask Google for more: docs/plan/2026-11-12-growth-setup-notes.md)",
  'quota-unreadable': "Waiting: the YouTube quota settings or today's count could not be read (data/posting/quota.json, Settings > Posting & growth > Auto-post, posting/quota-day.sqlite)",
  'quota-busy': "Waiting: today's YouTube quota count was busy; tried again shortly",
  'quota-exceeded': 'Waiting: YouTube said the upload quota is used up for today; tried again tomorrow, counted the old way (1,650 units each) until then',
  'schedule-clash': 'Getting a new public time: a post was scheduled on the channel within an hour of the planned one',
  'schedule-busy': 'Waiting: another post is being scheduled or sent right now; tried again in a few minutes',
  'request-timeout': 'Waiting: YouTube did not answer in time; tried again in a few minutes',
  'channel-day-full': "Waiting: this channel's uploads for today are used up (Settings > Posting & growth > YouTube channels); continues tomorrow (UTC)",
  'channel-upload-limit': 'YouTube said this channel reached its own upload limit for today; it waits until the limit resets (another channel takes new clips meanwhile)',
  'channel-off': 'Waiting: this channel is switched off, signed out or paused; the clip goes to another channel',
  'held-instagram-test': 'Held for Instagram test: private on YouTube, no publish time',
  'sender-elsewhere': 'Not sending: another copy of Ujwalam is uploading, or left its posting lock behind. Close the other copy; tried again in a few minutes',
};

/** Plain words for a queue reason code (or a failure code). */
const FAIL_TEXT = {
  'over-limit': 'The text is over a platform limit; edit it in the Posts view',
  'unresolved-placeholders': 'The text still has an unfilled placeholder; fill it in the Posts view',
  'video-changed': 'The video file changed after it was approved',
  superseded: 'The clip was made again (a retake or new captions); the newer version is posted instead',
  'video-missing': 'The video file is missing',
  'not-approved': 'The package is not approved',
  'music-unchecked': "This package's music was never checked; package the clip again (or re-render it) to post it",
  'music-credit-missing': 'The montage song credit (artist and title) is missing from the description; add it in Settings > Clips > Montage music',
  'unknown-post': 'The package was not found',
  'package-missing': 'The post copy of this clip was removed before it was sent; make it again with the posting tool (repackage-missing)',
  'went-public-early': 'Uploaded, but its planned public time had already passed, so YouTube may have made it public at once; check it in YouTube Studio',
};
export function reasonText(code) {
  if (!code) return null;
  return REASON_TEXT[code] ?? FAIL_TEXT[code] ?? `Upload failed (${String(code).slice(0, 40)})`;
}

/** The publish time to show for a queue item: for an uploaded one, the time Google really got (null = none). */
// A held item (hold.mjs: taken off its YouTube schedule, still private) has no publish time any more.
export const shownPublishAt = (i) => (typeof i?.heldAt === 'string' ? null : i?.state === 'done' ? (i.sentPublishAt ?? null) : (i?.publishAt ?? null));

/** Plain-language state for the control page. Counts and short fixed texts only. */
export function readQueueSummary(dataDir, flags = null, nowMs = Date.now()) {
  const q = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME));
  const items = q.items();
  const count = (s) => items.filter((i) => i.state === s).length;
  const waiting = items.filter((i) => i.state === 'queued');
  const reason = waiting.find((i) => i.reason && REASON_TEXT[i.reason])?.reason ?? q.note()?.blocked ?? null;
  const failed = items.filter((i) => i.state === 'failed');
  const s = { enabled: flags ? flags.isOn(POSTING_FLAG) && flags.isOn(AUTO_FLAG) : null, queued: count('queued'), uploading: count('uploading'), done: count('done'), failed: failed.length,
    reason, message: null, nextAt: waiting.map((i) => i.nextAt).filter(Boolean).sort()[0] ?? null, nextPublishAt: null, lastPublishAt: null };
  // post-schedule: the earliest and latest publish time still ahead (UTC ISO; the page shows them in local time).
  const ahead = items.filter((i) => i.state !== 'failed').map(shownPublishAt).filter((p) => typeof p === 'string' && Date.parse(p) > nowMs).sort();
  if (ahead.length) { s.nextPublishAt = ahead[0]; s.lastPublishAt = ahead[ahead.length - 1]; }
  if (s.uploading) s.message = `Uploading ${s.uploading} clip(s) to YouTube (scheduled)`;
  else if (s.queued) s.message = `${s.queued} clip(s) waiting to upload. ${REASON_TEXT[reason] ?? (s.nextAt ? 'Will retry after an error' : 'Waiting for its turn')}`;
  else if (s.failed) s.message = `${s.failed} upload(s) failed; see the Posts view`;
  else if (s.done) s.message = `${s.done} clip(s) uploaded to YouTube (scheduled)`;
  s.attention = items.filter((i) => i.reason === 'went-public-early').length;
  if (s.attention) s.message = `${s.attention} clip(s) may have gone public early (planned time had passed); check YouTube Studio. ${s.message ?? ''}`.trim();
  return s;
}

// ---------------------------------------------------------------- uploads.json (the finished-video list)

/** Fills `posted` on the uploads.json row(s) whose file is the uploaded video. Matches by run + content hash. */
export async function markPosted({ dataDir, run, sha256, postIdValue, videoId, at, privacy = 'private', target = UPLOAD_TARGET, publishAt = null, account = MAIN }) {
  const file = path.join(dataDir, 'clips', 'uploads.json');
  const first = readJson(file);
  if (!isPlain(first) || !Array.isArray(first.files)) return 0;
  // Codex BD7c: hash first (awaits), then read the list again and change only the matching rows right before the write,
  // so a row or supersededBy that clip_publish.py added meanwhile is kept
  const hits = new Set();
  for (const row of first.files) {
    if (!isPlain(row) || row.run !== run || typeof row.file !== 'string' || !existsSync(row.file)) continue;
    if (Array.isArray(row.posted) && row.posted.some((p) => p?.platform === 'youtube' && p?.videoId === videoId)) continue;
    let h; try { h = await sha256File(row.file); } catch { continue; }
    if (h === sha256) hits.add(row.file);
  }
  if (!hits.size) return 0;
  // Codex BD7c: the queue item is already done, so this write has no later retry: wait (without blocking) past the stale
  // limit, so a lock left by a writer that died is always taken over; any other failure writes nothing
  const end = Date.now() + UPLOADS_LOCK_STALE_MS + 15_000;
  for (;;) {
    try { return withUploadsLock(file, () => markRows(file, hits, run, { target, postIdValue, videoId, at, privacy, publishAt, account }), 0); } catch (e) {
      if (e?.code !== 'uploads-busy' || Date.now() > end) return 0;
      await sleep(100);
    }
  }
}

function markRows(file, hits, run, { target, postIdValue, videoId, at, privacy, publishAt, account = MAIN }) {
  const doc = readJson(file);
  if (!isPlain(doc) || !Array.isArray(doc.files)) return 0;
  let n = 0;
  for (const row of doc.files) {
    if (!isPlain(row) || row.run !== run || !hits.has(row.file)) continue;
    if (!Array.isArray(row.posted)) row.posted = [];
    if (row.posted.some((p) => p?.platform === 'youtube' && p?.videoId === videoId)) continue;
    row.posted.push({ platform: 'youtube', target, id: postIdValue, videoId, url: `https://youtu.be/${videoId}`, at, privacy, ...(publishAt ? { publishAt } : {}), ...(account && account !== MAIN ? { account } : {}) });
    n++;
  }
  if (n) writeJsonAtomic(file, doc);
  return n;
}

const UPLOADS_LOCK_STALE_MS = 30_000; // services/clip/clip_publish.py uploads_lock uses the same lock file and limit
const UPLOADS_LOCK_WAIT_MS = 10_000;

/** Codex BD7c: one writer of uploads.json at a time across processes (clip_publish.py add_uploads and this file):
 *  <uploads.json>.lock created exclusively with this writer's token around one synchronous read-change-write (well
 *  under a second); taken over when older than UPLOADS_LOCK_STALE_MS (takeStaleLock); released only while it still holds
 *  this writer's token. Busy past waitMs (or a lock that keeps failing): throws code 'uploads-busy' (nothing written). */
export function withUploadsLock(file, fn, waitMs = UPLOADS_LOCK_WAIT_MS) {
  const lock = `${file}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const end = Date.now() + waitMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { writeFileSync(lock, token, { flag: 'wx' }); break; } catch { // held, or being removed (Windows: EPERM while a delete is pending)
      if (takeStaleLock(lock)) continue;
      if (Date.now() > end) throw Object.assign(new Error('uploads.json is busy (another writer)'), { code: 'uploads-busy' });
      Atomics.wait(nap, 0, 0, 50);
    }
  }
  try { return fn(); } finally {
    try { if (readFileSync(lock, 'utf8') === token) rmSync(lock, { force: true }); } catch { /* gone */ }
  }
}

/** Removes a lock older than the limit. Only the holder of <lock>.takeover (created exclusively) checks and removes, so
 *  no writer can remove a lock another writer has just taken. A takeover file older than the limit (its process died in
 *  those few milliseconds) is removed. Returns true only when this call removed the lock: try to take it again at once. */
function takeStaleLock(lock) {
  const guard = `${lock}.takeover`;
  try { closeSync(openSync(guard, 'wx')); } catch {
    try { if (Date.now() - statSync(guard).mtimeMs > UPLOADS_LOCK_STALE_MS) rmSync(guard, { force: true }); } catch { /* gone */ }
    return false;
  }
  try {
    if (Date.now() - statSync(lock).mtimeMs <= UPLOADS_LOCK_STALE_MS) return false;
    rmSync(lock);
    return true;
  } catch {
    return false; // gone (the caller waits and tries again) or cannot be removed
  } finally {
    rmSync(guard, { force: true });
  }
}
// ---------------------------------------------------------------- the chain

/**
 * opts: { dataDir, log?, now?(ms), flags?, rulesFile?, profileFile?, ffmpeg?, fetchImpl?, auth?, chunkSize?,
 *         packageImpl? (tests), tickEveryMs?, rulesSource? (createRulesSource; default: one for dataDir/rulesFile) }
 * status arguments are the host's outputs.status answers (the launcher feeds one every 5 s).
 */
export function createPostChain(opts) {
  const dataDir = opts.dataDir;
  const log = opts.log ?? (() => {});
  const nowMs = opts.now ?? (() => Date.now());
  const ledgerFile = path.join(dataDir, 'posting', LEDGER_NAME);
  const autoLogFile = path.join(dataDir, 'posting', AUTO_LOG_NAME);
  const queue = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), nowMs);
  const flags = opts.flags ?? createFlags({ dataDir });
  try { removeStaleLockTemps(dataDir); } catch { /* best effort; temp files are ignored by the lock anyway */ }
  let latest = null; let busy = false; let lastTick = 0; let recovered = false; let halted = false; let lastScan = -Infinity;
  // D540 M1 review: yielded = the posting monitor took over (pausePasses): the pass in progress stops at its next step
  // like Stop all, but only until the studio posts again. halted (Stop all) lasts the session.
  let yielded = false;
  const stopping = () => halted || yielded;
  let growthTriedAt = -Infinity; let growthNote = null; // S2 (D475): the hourly YouTube numbers read
  const readProfile = () => { const pf = opts.profileFile ?? path.join(REPO, 'data', 'profile.local.json'); return existsSync(pf) ? (readJson(pf) ?? {}) : {}; };
  const flagsOn = () => flags.isOn(POSTING_FLAG) && flags.isOn(AUTO_FLAG);
  // LU2: the rules reload when the file changes; a broken file keeps the last good rules (notice in the task area).
  const rulesSrc = opts.rulesSource ?? createRulesSource({ dataDir, explicit: opts.rulesFile, report: createDataNotifier({ dataDir, writeTask: writeTaskFile, log }) });
  const scheduleOn = () => flags.isOn(SCHEDULE_FLAG);
  // D443 T2: AI post text. Opt-in by the caller (opts.aiText: true | { runner, ... }; the studio launcher passes true) so
  // tests never start a model. One model start per packaging pass (withAiText); never on air (the runner refuses).
  let aiRunner = null;
  const packVideos = (args) => {
    const impl = opts.packageUploadsImpl ?? packageUploads;
    if (!opts.aiText) return impl(args);
    const o = opts.aiText === true ? {} : opts.aiText;
    aiRunner ??= o.runner ?? createModelRunner({ isOn: () => flags.isOn(LOCAL_MODEL_FLAG), log });
    return withAiText({ runner: aiRunner, isOn: () => flags.isOn(AI_TEXT_FLAG), ...o },
      (ai, why, stats) => impl({ ...args, ...(ai ? { aiText: ai } : { aiWhy: why }) }).then((r) => {
        if (ai && (stats.used || stats.rejected)) log(`posting: AI text used for ${stats.used} draft(s), template for ${stats.rejected}${stats.rejected ? ` (${Object.entries(stats.rejects).map(([k, n]) => `${k} x${n}`).join(', ')})` : ''}`);
        return r;
      }));
  };
  const allOutputs = async () => { if (!latest) throw new Error('no output status yet'); return latest; };
  const outputsStatus = streamOnly(allOutputs);
  // D375 daily budget: uploads per day and quota units, persisted; every API read goes through apiFetch and is counted.
  // opts.quotaFile (tests): another quota data file than data/posting/quota.json.
  const budget = opts.budget ?? createQuotaBudget({ dataDir, nowMs, ...(opts.quotaFile ? { quota: () => loadQuota(dataDir, opts.quotaFile, { nowMs: nowMs() }) } : {}) });
  const apiFetch = budget.meter(opts.fetchImpl ?? fetch);
  // D444: Instagram poster (null = not opted in: the chain behaves exactly as before)
  const ig = !opts.instagram ? null : createInstagramPoster({
    dataDir, flags, log, nowMs, liveBlock: () => liveBlock(outputsStatus), halted: () => stopping(), onPosted: (id) => stories?.enqueueReel(id),
    onOverflow: (id) => stories?.enqueueClip(id) === true, // D475 S3: no Reel slot inside the horizon -> the clip as a story
    // S4: its file is held only while that story still waits to post (posted, failed or dropped -> released)
    storyPending: (id) => { const s = stories?.queue.get(`clip:${id}`); return !s || !['done', 'failed', 'dropped'].includes(s.state); },
    seed: () => { const c = scheduleCfg(); return c && Number.isFinite(c.seed) ? c.seed : 0; }, // 2026-11-30: Instagram's seeded 3-6 a day
    gapMs: () => { const c = scheduleCfg(); return c && Number.isFinite(c.intervalHours) ? c.intervalHours * 60 * 60 * 1000 : null; },
    auth: opts.instagram === true || !opts.instagram.auth ? createInstagramAuth({ browserOpen: async () => { throw new Error('sign-in is never started from the background'); } }) : opts.instagram.auth,
    ...(opts.instagram === true ? {} : { fetchImpl: opts.instagram.fetchImpl, endpoints: opts.instagram.endpoints, cfg: opts.instagram.cfg, sleep: opts.instagram.sleep }),
  });
  // D472: stories for every posted reel, going-live and stream-ended announcements (opts.stories: false = off; test seams
  // opts.stories = { render, facebook, ffmpeg, storiesCfg }). The reel story waits for the reel, never the other way round.
  const igAuth = ig?.auth ?? null;
  const stories = !ig || opts.stories === false ? null : createStoryPoster({
    dataDir, nowMs, log, auth: igAuth, ffmpeg: opts.stories?.ffmpeg ?? opts.ffmpeg ?? 'ffmpeg', liveBlock: () => liveBlock(outputsStatus),
    facebook: opts.stories?.facebook ?? createFacebookLive({ dataDir, ...(opts.instagram === true ? {} : { fetchImpl: opts.instagram.fetchImpl, endpoints: opts.instagram.endpoints, cfg: opts.instagram.cfg }) }),
    ...(opts.stories ? { render: opts.stories.render, storiesCfg: opts.stories.storiesCfg } : {}),
    ...(opts.instagram === true ? {} : { fetchImpl: opts.instagram.fetchImpl, endpoints: opts.instagram.endpoints, cfg: opts.instagram.cfg, sleep: opts.instagram.sleep }),
  });
  // SM15 (D474): kill snaps while live (opts.killSnaps: false = off; test seams { run, cfg, looks, lag }). Off the stream path.
  const killSnaps = stories && opts.killSnaps !== false ? (() => { try { return createKillSnaps({ dataDir, story: stories, profile: readProfile, nowMs, log, ffmpeg: opts.stories?.ffmpeg ?? opts.ffmpeg ?? 'ffmpeg', storiesCfg: opts.stories?.storiesCfg, halted: () => stopping(), ...(opts.killSnaps ?? {}) }); } catch (e) { log(`posting: kill snaps off (${String(e?.message ?? 'error').slice(0, 60)})`); return null; } })() : null;
  const announcer = stories ? createAnnouncer({ story: stories, profile: readProfile, nowMs, log, getStatus: () => outputsStatus(), storiesCfg: opts.stories?.storiesCfg }) : null;
  const getAuth = () => opts.auth ?? createYoutubeAuth({ browserOpen: async () => { throw new Error('sign-in is never started from the background'); } });
  // YM2: each channel's own sign-in (its own refresh token in Credential Manager; the OAuth client is shared).
  // opts.authFor(acct) is the test seam; main keeps getAuth (opts.auth) so every single-channel caller is unchanged.
  const authFor = (acct) => {
    if (typeof opts.authFor === 'function') { const a = opts.authFor(acct); if (a) return a; }
    if (acct === MAIN) return getAuth();
    return createYoutubeAuth({ refreshStore: createCredentialStore(refreshTargetFor(acct)), browserOpen: async () => { throw new Error('sign-in is never started from the background'); } });
  };
  const allQueue = queue;

  const sessions = {
    get: (sha) => queue.items().find((i) => i.sha === sha)?.session ?? null,
    // The session's own publish time (null = sent without one) is saved with it: it is what Google will apply.
    set: (sha, url, publishAt = null) => { const it = queue.items().find((i) => i.sha === sha); if (it) queue.patch(it.id, { session: url, sessionPublishAt: url ? publishAt : null }); },
    publishAtOf: (sha) => queue.items().find((i) => i.sha === sha)?.sessionPublishAt ?? null,
  };
  // The shipped settings plus the user's own (Settings > Posting & growth > Auto-post), read again on every pass.
  // D403: the random-daily plan's seed is made once and saved in the user's schedule.json before the first plan.
  const scheduleCfg = () => { try { if (opts.ensureSeed !== false) ensureScheduleSeed(dataDir); return loadScheduleConfig(opts.scheduleFile ?? DEFAULT_SCHEDULE, { userFile: userScheduleFile(dataDir) }); } catch { return null; } };

  /** D403: the backlog order for this pass (random-daily placement), or null (oldest first). The first clip differs in
   *  kind from the clip queued last. */
  function backlogOrderFn(store) {
    const cfg = scheduleCfg();
    if (!cfg || (cfg.placement !== 'random-daily' && cfg.placement !== 'custom')) return null; // custom times post the backlog in the same mixed order
    const items = queue.items();
    const lastId = items.length ? items[items.length - 1].id : null;
    const lastPost = lastId ? store.list().find((p) => p.id === lastId) ?? null : null;
    const prevKind = lastPost ? clipFacts(lastPost).kind : null;
    return (posts) => backlogOrder(posts, { seed: cfg.seed, prevKind });
  }

  /** YM1-YM5: one channel's view of the upload queue: its own items, its own saved channel read. Everything below (slots,
   *  the re-checks, the upload pass) runs per channel, unchanged, on this view; the budget (one shared quota) and the
   *  sender lock stay shared. */
  function channelView(acct) {
    const mine = (i) => i !== null && accountOf(i) === acct;
    return { ...allQueue, items: () => allQueue.items().filter(mine), get: (id) => { const i = allQueue.get(id); return mine(i) ? i : null; },
      schedule: () => allQueue.scheduleOf(acct), setSchedule: (s) => allQueue.setScheduleOf(acct, s) };
  }
  const channels = new Map();
  const channelOf = (acct) => { if (!channels.has(acct)) channels.set(acct, makeChannel(acct)); return channels.get(acct); };

  function makeChannel(acct) {
  const queue = channelView(acct);
  const getAuth = () => authFor(acct);
  /** post-schedule: every queued item without a usable slot gets the next slot, in queue order. The channel is read once,
   *  and only when some item needs a slot or a due item's slot must be re-checked before its upload starts (dueIds).
   *  On any doubt (scope, read, settings) the items wait without a slot; a due item to re-check waits with its slot. */
  // D409 (second Codex review): state of the CURRENT schedule-lock hold (reset when a hold starts; a pass runs in one).
  //   holdTimes: channel times of the last complete read made in this hold (null = none yet); a resumed session's
  //     publishAt is checked against it.
  //   freshUnused: that read has not served a new upload session yet (one read serves at most one new session; D434: a
  //     saved complete read younger than readReuseMinutes counts as a new read, so it can serve the next session too).
  //   readFail: the reason code of the last read that failed or was incomplete in this hold.
  //   curHold: the current hold ({ held() }); every channel read is followed by an ownership check.
  let holdTimes = null; let holdReadAt = null; let freshUnused = false; let readFail = null; let curHold = null;
  async function ensureSlots(auth, dueIds = new Set(), { force = false } = {}) {
    const t = nowMs();
    const queued = queue.items().filter((i) => i.state === 'queued');
    const cfg = scheduleCfg();
    if (!cfg) {
      for (const i of queued) queue.patch(i.id, { reason: 'schedule-config-bad', nextAt: new Date(t + SIGNIN_WAIT_MS).toISOString() });
      log(`posting: ${REASON_TEXT['schedule-config-bad']}`);
      return null;
    }
    // A slot is needed by a new item or a D314 retry (too close, no session). An item waiting past the 2-year cap does not
    // trigger a channel read before its own wait ends (it is still re-planned when a read happens anyway).
    const capWait = (i) => i.reason === 'schedule-beyond-cap' && i.nextAt && Date.parse(i.nextAt) > t;
    const need = queued.filter((i) => !i.publishAt || isRetry(i, t, cfg));
    const recheck = queued.filter((i) => dueIds.has(i.id) && i.publishAt && !i.session && !isRetry(i, t, cfg));
    if (!force && !need.some((i) => !capWait(i)) && !recheck.length) return cfg;
    // D540: detail = the reader's own message (logged and kept with the last read result, never dropped).
    const wait = (code, delay, detail = null) => {
      readFail = code; freshUnused = false; holdTimes = null; holdReadAt = null; // Codex D434: a failed read voids the older one
      if (NOTICE_TEXT[code]) notice(code);
      // A too-close slot is dropped here (it can no longer be used) and marked for the D314 retry; nothing else is released.
      for (const i of need) queue.patch(i.id, { publishAt: null, reason: code, nextAt: new Date(t + delay).toISOString(), ...(isRetry(i, t, cfg) ? { reslot: true } : {}) });
      // A slot that could not be re-checked is kept but not used: the item waits for the next read.
      for (const i of recheck) queue.patch(i.id, { reason: code, nextAt: new Date(t + delay).toISOString() });
      log(`posting: ${REASON_TEXT[code] ?? code}${detail ? ` (${String(detail).slice(0, 200)})` : ''}; ${need.length + recheck.length} clip(s) wait for a checked publish time`);
    };
    const noteRead = (r) => { try { queue.setLastReadOf(acct, r); } catch { /* the status card only */ } };
    // D434 (user 2026-11-22, up to 100 uploads a day): a COMPLETE channel read saved by this chain less than
    // readReuseMinutes ago is used again instead of a new read (a read can cost 401 units; one before every session
    // capped the day at 21). Slots given out since that read are in the queue, so they stay taken. An incomplete
    // (truncated) read is never reused: it blocks as before. readReuseMinutes 0 = always read (D409).
    const saved = reusableRead(queue.schedule(), t, cfg);
    if (saved) {
      if (curHold && !curHold.held()) { wait('schedule-busy', BASE_DELAY_MS); return cfg; }
      return planFrom({ ...saved, readAt: Date.parse(queue.schedule().readAt) }, t, cfg);
    }
    // The read costs 1 unit per call: channels.list + 2 per page at most (a quick look first; reserved below).
    const readWhy = budget.readBlock(1 + 2 * cfg.maxPages);
    if (readWhy) { wait(readWhy, SIGNIN_WAIT_MS); return cfg; }
    let accessToken;
    try {
      const scopes = typeof auth.grantedScopes === 'function' ? await auth.grantedScopes() : null;
      if (!Array.isArray(scopes) || !scopes.includes(READONLY_SCOPE)) { noteRead({ ok: false, code: 'schedule-scope-missing', detail: null }); wait('schedule-scope-missing', SIGNIN_WAIT_MS); return cfg; }
      accessToken = await auth.accessToken();
    } catch (e) {
      // YM2: an added channel whose token fails pauses; its clips go back to the pool on the next pass.
      if (acct !== MAIN) pauseChannel(acct, t + SIGNIN_WAIT_MS, 'not-signed-in');
      const code = e?.code === 'oauth-no-client' ? 'no-oauth-client' : 'not-signed-in';
      noteRead({ ok: false, code, detail: e?.message ?? null });
      wait(code, SIGNIN_WAIT_MS, e?.message); return cfg;
    }
    let read;
    // The whole read's units are reserved before the first request (locked check + charge); unused ones are given back.
    let scan;
    try { scan = budget.reserveScan(1 + 2 * cfg.maxPages, opts.fetchImpl ?? fetch); } catch (e) { wait(String(e?.code ?? 'quota-unreadable'), SIGNIN_WAIT_MS); return cfg; }
    // Third Codex review (D409): the reader takes its reference time from the clock AFTER the read completes (readAt), so a
    // video that went public while the pages were read still counts; that later time is also the planning time below.
    try { read = await readChannelSchedule({ accessToken, fetchImpl: scan.fetch, nowMs, cfg, ...(opts.readDeadlineMs ? { deadlineMs: opts.readDeadlineMs } : {}) }); } catch (e) {
      const code = e instanceof ScheduleError ? e.code : 'schedule-read-failed';
      const detail = typeof e?.message === 'string' && e.message ? e.message : null;
      noteRead({ ok: false, code, detail });
      wait(code, code === 'schedule-scope-missing' ? SIGNIN_WAIT_MS : BASE_DELAY_MS, detail);
      return cfg;
    } finally { scan.done(); }
    // The lock may have been taken over while the read ran: the read then serves nothing (the holder stops).
    if (curHold && !curHold.held()) { wait('schedule-busy', BASE_DELAY_MS); return cfg; }
    const tr = Number.isFinite(read.readAt) ? Math.max(read.readAt, t) : nowMs();
    queue.setSchedule({ channelLast: read.last !== null ? toIso(read.last) : null, channelTimes: (read.times ?? []).map(toIso), recentTimes: (read.recent ?? []).map(toIso),
      count: read.count, scanned: read.scanned, truncated: read.truncated, readAt: toIso(tr) });
    // Page cap hit: an older scheduled post could be past the pages read, so no slot is given out (never a guess).
    if (read.truncated) {
      const detail = `stopped after ${read.pages ?? cfg.maxPages} pages (${read.scanned} uploads) with more uploads left`;
      noteRead({ ok: false, code: 'schedule-read-incomplete', detail, scanned: read.scanned });
      wait('schedule-read-incomplete', SIGNIN_WAIT_MS, detail); return cfg;
    }
    noteRead({ ok: true, code: null, detail: null, scanned: read.scanned, count: read.count });
    return planFrom({ times: read.times ?? [], recent: read.recent ?? [], last: read.last ?? null, readAt: tr }, tr, cfg, t);
  }

  /** Plans slots from a complete channel read (fresh, or a saved one young enough to reuse). tr: the planning time. */
  function planFrom(read, tr, cfg, t = tr) {
    holdTimes = [...read.times, ...read.recent, ...(read.last !== null ? [read.last] : [])]; holdReadAt = read.readAt;
    freshUnused = true; readFail = null;
    // D375 slots for new items and D314 retries: the gaps around the channel's scheduled and recent posts (schedule.mjs).
    const plan = planQueueSlots({ items: queue.items(), channelLast: read.last, channelTimes: [...read.times, ...read.recent], nowMs: tr, cfg });
    let given = 0; let moved = 0; let capped = 0;
    for (const p of plan) {
      const i = queue.get(p.id); if (!i || i.state !== 'queued') continue; // moved or removed by the card meanwhile
      const clear = typeof i.reason === 'string' && (i.reason.startsWith('schedule-') || i.reason === 'slot-passed' || i.reason === 'not-signed-in' || i.reason === 'no-oauth-client');
      if (p.at === null) {
        // Past maxAheadDays: no slot is given; the clip waits (no attempt used) and is planned again later.
        queue.patch(i.id, { publishAt: null, reslot: null, reason: 'schedule-beyond-cap', nextAt: new Date(t + MAX_DELAY_MS).toISOString() });
        capped++; continue;
      }
      const at = toIso(p.at);
      if (i.publishAt === at && !i.reslot) {
        // a slot that did not change; D540: a read wait it had is over now (the read worked), so it no longer reads as held
        if (clear && (i.reason !== null || i.nextAt)) queue.patch(i.id, { reason: null, nextAt: null });
        continue;
      }
      if (i.publishAt) moved++; else given++;
      queue.patch(i.id, { publishAt: at, slotAt: toIso(tr), reslot: null, ...(clear ? { reason: null, nextAt: null } : {}) });
    }
    if (given || moved) log(`posting: gave ${given} clip(s) a publish time and moved ${moved} (at least ${Math.round(cfg.intervalHours * 60)} min apart)`);
    if (capped) log(`posting: ${REASON_TEXT['schedule-beyond-cap']}; ${capped} clip(s) wait`);
    return cfg;
  }

  /** limit: at most this many uploads in this pass (0 = no limit; several channels: 1 each, taking turns). cap: the
   *  channel's own uploads for today, counted per channel (null = none: one channel only, the shared counter holds the
   *  rules' uploads per day). ownCap: added channels are listed, so the shared counter guards the project quota only. */
  async function processQueue(store, rules, { limit = 0, cap = null, ownCap = false } = {}) {
    const due = queue.items().filter((i) => i.state === 'queued' && (!i.nextAt || Date.parse(i.nextAt) <= nowMs()));
    if (!due.length) return;
    // D375: an automatic upload always has a publish time. Without scheduled posting nothing uploads: the items wait.
    if (!scheduleOn()) {
      for (const i of due) queue.patch(i.id, { reason: 'schedule-off', nextAt: new Date(nowMs() + SIGNIN_WAIT_MS).toISOString() });
      log(`posting: ${REASON_TEXT['schedule-off']}; ${due.length} clip(s) wait`);
      return;
    }
    const blocked = await liveBlock(outputsStatus);
    if (blocked) {
      const why = blocked === 'output-live' ? 'stream-live' : blocked;
      queue.setNote({ blocked: why });
      for (const i of due) if (i.reason !== why) queue.patch(i.id, { reason: why });
      return;
    }
    queue.setNote(null);
    const auth = getAuth();
    let st;
    try { st = await auth.status(); } catch { st = null; }
    const stateReason = !st ? 'credentials-unreadable' : !st.hasClient ? 'no-oauth-client' : !st.signedIn ? 'not-signed-in' : null;
    if (stateReason) {
      // YM2: an added channel that is not signed in pauses; its clips go back to the pool on the next pass (never blocks).
      if (acct !== MAIN) pauseChannel(acct, nowMs() + SIGNIN_WAIT_MS, stateReason);
      for (const i of due) queue.patch(i.id, { reason: stateReason, nextAt: new Date(nowMs() + SIGNIN_WAIT_MS).toISOString() });
      log(`posting: ${REASON_TEXT[stateReason]}; ${due.length} clip(s) stay queued`);
      return;
    }
    // The daily budget first: a pass that cannot upload anything does not read the channel either.
    // Review 2026-11-26: with added channels listed, each channel is held to its OWN count (cap, counted per channel:
    // main = the rules' uploads per day, added = 3-6); the shared counter then guards the project quota only.
    const capOf = !ownCap && Number.isInteger(rules?.maxUploadsPerDay) ? rules.maxUploadsPerDay : null;
    const overBudget = (items, why) => {
      // After YouTube's quotaExceeded the items wait until the next Pacific midnight (one wait, no attempt used).
      const until = why === 'quota-exceeded' ? (exhaustedUntil(dataDir, nowMs()) ?? nowMs() + SIGNIN_WAIT_MS) : nowMs() + SIGNIN_WAIT_MS;
      for (const i of items) queue.patch(i.id, { reason: why, nextAt: new Date(until).toISOString() });
      log(`posting: ${REASON_TEXT[why]}; ${items.length} clip(s) wait`);
    };
    const firstWhy = budget.uploadBlock(capOf);
    if (firstWhy) { overBudget(due, firstWhy); return; }
    // YM3: an added channel's own count for today (3-6 by default); the rest waits for the next UTC day.
    if (cap !== null && doneToday(allQueue.items(), acct, nowMs()) >= cap) {
      const until = new Date(nextUtcMidnight(nowMs())).toISOString();
      const why = acct === MAIN ? 'daily-cap-reached' : 'channel-day-full';
      for (const i of due) queue.patch(i.id, { reason: why, nextAt: until });
      log(`posting: ${REASON_TEXT[why]}; ${due.length} clip(s) wait`);
      return;
    }
    const busyWait = (items) => { for (const i of items) queue.patch(i.id, { reason: 'schedule-busy', nextAt: new Date(nowMs() + BASE_DELAY_MS).toISOString() }); };
    // D409 (second Codex review): the whole pass (reads, checks, budget charge, every session start) runs in ONE hold of
    // the schedule lock, so no channel read is reused after the lock was let go.
    try { await withScheduleLock(dataDir, (hold) => uploadPass({ store, auth, due, capOf, overBudget, busyWait, hold, limit, cap }), opts.lockOpts); } catch (e) {
      if (e?.code === 'schedule-hold-cap') {
        // Third Codex review (D409): the pass held the lock past its cap (a request hung). The lock is released, the hold's
        // requests are aborted and nothing more is sent in it; the item in flight waits (no attempt used) for the next pass.
        for (const i of due) { const c = queue.get(i.id); if (c?.state === 'uploading') queue.patch(i.id, { state: 'queued', reason: 'request-timeout', nextAt: new Date(nowMs() + BASE_DELAY_MS).toISOString() }); }
        log(`posting: ${REASON_TEXT['request-timeout']}`);
        return;
      }
      if (e?.code === 'sender-elsewhere') {
        // Fourth Codex review (D409): a lock that is not provably ours: refuse, never take it over. Plain-words notice.
        for (const i of due) queue.patch(i.id, { reason: 'sender-elsewhere', nextAt: new Date(nowMs() + BASE_DELAY_MS).toISOString() });
        // Fifth Codex review: a crash-left claim with a dead lock: the notice offers the one-click clear (never automatic).
        let stuck = null; try { stuck = stuckLock(dataDir, opts.procStart ? { procStart: opts.procStart } : {}); } catch { stuck = null; }
        if (stuck) notice('sender-stuck'); else notice('sender-elsewhere', e.lockFile ?? null);
        log(`posting: ${REASON_TEXT['sender-elsewhere']}`);
        return;
      }
      if (e?.code !== 'schedule-busy') throw e;
      busyWait(due);
    } finally { curHold = null; }
  }

  /** Read failures that keep an item waiting (no attempt used) when they stop a session start. */
  const READ_WAITS = new Set(['schedule-read-failed', 'schedule-read-incomplete', 'schedule-read-bad-answer','schedule-scope-missing', 'schedule-config-bad', 'quota-day-used', 'quota-unreadable', 'quota-busy', 'not-signed-in', 'no-oauth-client', 'schedule-busy', 'request-timeout']);

  async function uploadPass({ store, auth, due, capOf, overBudget, busyWait, hold, limit = 0, cap = null }) {
    let started = 0;
    holdTimes = null; freshUnused = false; readFail = null; curHold = hold; // a new hold: nothing read in it yet
    const cfg = await ensureSlots(auth, new Set(due.map((i) => i.id)));
    if (!cfg) return; // no valid settings: nothing can be re-checked, so nothing uploads
    const clashOf = (it) => slotClash({ item: it, items: queue.items(), channelTimes: holdTimes ?? [], cfg });
    const reslot = async (id) => {
      queue.patch(id, { publishAt: null, reslot: true, reason: 'schedule-clash', nextAt: null });
      log(`posting: ${id}: ${REASON_TEXT['schedule-clash']}`);
      await ensureSlots(auth);
    };
    for (const [n, item] of due.entries()) {
      if (stopping()) return;
      if (limit && started >= limit) return; // several channels: one upload each, then the next channel's turn
      if (cap !== null && doneToday(allQueue.items(), acct, nowMs()) >= cap) return;
      if (await liveBlock(outputsStatus)) { queue.setNote({ blocked: 'stream-live' }); return; }
      // The item as it is now: the card may have moved or removed it since this pass began (D375).
      const cur = queue.get(item.id);
      if (!cur || cur.state !== 'queued') continue;
      const post = store.get(item.id);
      if (!post) { queue.patch(item.id, { state: 'failed', reason: store.missing?.(item.id) ? 'package-missing' : 'unknown-post' }); continue; }
      if (post.status === 'uploaded') {
        queue.patch(item.id, { state: 'done', videoId: post.videoId, reason: null, session: null });
        // the channel is noted here too, so statistics never read an added channel's video as main's
        let psha = item.sha ?? null; let prun = item.run ?? null;
        if (!psha && post.videoId && acct !== MAIN) {
          // an older item without its sha: read it from post.json (as the upload path below does)
          const dir = store.dir(item.id);
          const pj = dir ? readJson(path.join(dir, 'post.json')) : null;
          psha = pj?.source?.sha256 ?? null; prun = prun ?? pj?.source?.run ?? null;
        }
        if (post.videoId && psha && acct !== MAIN) {
          try { store.ledger.annotate(psha, post.target, { account: acct }); } catch { /* uploads.json below names it too */ }
          try { await markPosted({ dataDir, run: prun, sha256: psha, postIdValue: item.id, videoId: post.videoId, at: new Date(nowMs()).toISOString(), target: post.target, account: acct }); } catch (e) {
            log(`posting: ${item.id}: the clips list could not note its channel (${String(e?.code ?? 'error').slice(0, 40)}); the pass goes on`);
          }
        }
        continue;
      }
      // Only an item with a slot uploads (the slot is fixed before the upload starts, never guessed).
      const publishAt = cur.publishAt ?? null;
      if (!publishAt) continue;
      let sha = item.sha; let run = item.run;
      if (!sha) {
        const dir = store.dir(item.id);
        const pj = dir ? readJson(path.join(dir, 'post.json')) : null;
        sha = pj?.source?.sha256 ?? null; run = pj?.source?.run ?? null;
        queue.patch(item.id, { sha, run });
      }
      // A slot that was due for its re-check but could not be checked (or was moved later) waits for its turn.
      if (cur.nextAt && Date.parse(cur.nextAt) > nowMs()) continue;
      // PT2 (D408) the one hard rule, right before this upload (D409, both Codex reviews), all in this one lock hold:
      //  - a NEW session needs a complete channel read made in this hold that no other session used yet; else the channel
      //    is read again now. A failed or incomplete read keeps the item waiting (fail closed, no attempt used). The slot
      //    is re-planned against that read, then must be at least the gap from every channel time and every other queue
      //    time. If the saved session turns out expired, youtube.mjs calls beforeNewSession and the read is made again.
      //  - a RESUMED session's time must have been checked by a complete read in this hold (never released since).
      if (!hold.held()) { busyWait(due.slice(n).filter((i) => queue.get(i.id)?.state === 'queued')); return; }
      let checkedFor = null;
      if (!cur.session) {
        if (!freshUnused) {
          await ensureSlots(auth, new Set([item.id]), { force: true });
          if (!freshUnused) continue; // ensureSlots marked it waiting with the read's reason
        }
        const again = queue.get(item.id);
        if (!again || again.state !== 'queued' || again.publishAt !== publishAt || (again.nextAt && Date.parse(again.nextAt) > nowMs())) continue;
        if (clashOf(again) !== null) { await reslot(item.id); continue; }
        freshUnused = false; checkedFor = publishAt; // this read now serves this session only
      } else {
        // Codex D434: a read reused past readReuseMinutes during a long pass is stale: read again before the resume.
        const stale = holdTimes !== null && cfg.readReuseMinutes > 0 && !(nowMs() - holdReadAt < cfg.readReuseMinutes * 60 * 1000);
        if (holdTimes === null || stale) {
          holdTimes = null;
          await ensureSlots(auth, new Set([item.id]), { force: true });
          if (holdTimes === null) { queue.patch(item.id, { reason: readFail ?? 'schedule-read-failed', nextAt: new Date(nowMs() + BASE_DELAY_MS).toISOString() }); continue; }
        }
        const again = queue.get(item.id);
        if (!again || again.state !== 'queued' || again.publishAt !== publishAt) continue;
        if (clashOf(again) !== null) { await reslot(item.id); continue; }
      }
      // Third Codex review (D409): ownership again right before any session starts or resumes (a read above may have
      // taken long enough for a takeover).
      if (!hold.held()) { busyWait(due.slice(n).filter((i) => queue.get(i.id)?.state === 'queued')); return; }
      queue.patch(item.id, { state: 'uploading', reason: null, nextAt: null });
      started++;
      /** Runs in uploadVideo right before any new resumable session. The time checked above serves it once; any other new
       *  session (a restart after an expired one) gets a fresh read and the check now. Throws to stop (nothing sent). */
      const beforeNewSession = async (at) => {
        if (!hold.held()) throw new UploadError('schedule-busy', 'the schedule lock was lost; nothing was sent');
        if (checkedFor !== null && checkedFor === at) { checkedFor = null; return; }
        checkedFor = null;
        await ensureSlots(auth, new Set(), { force: true });
        if (!hold.held()) throw new UploadError('schedule-busy', 'the schedule lock was lost during the read; nothing was sent');
        if (!freshUnused) throw new UploadError(readFail ?? 'schedule-read-failed', 'no complete channel read right before the session');
        freshUnused = false;
        const it = queue.get(item.id);
        if (!it || it.publishAt !== at) throw new UploadError('schedule-clash', 'the time changed');
        if (clashOf(it) !== null) throw new UploadError('schedule-clash', 'another post is within the gap of this time');
      };
      // Task bar and tray (D311 proposed): an upload in progress is a task with its own progress (MB sent of MB).
      const task = { id: `upload-${String(item.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}`, kind: 'upload', title: 'Uploading a clip to YouTube (scheduled)', startedAt: nowMs(),
        stage: 'upload', stages: ['upload'], stageText: 'Uploading to YouTube', unit: 'MB', owner: SELF_OWNER };
      // owner: this process; a file it leaves behind (crash) is shown as ended, not "uploading" (tasks.mjs, D502)
      task.activeAt = task.startedAt;
      let progressAt = null; // last chunk sent (the task panel's stall warning, 2026-11-10)
      const taskSay = (p) => writeTaskFile(dataDir, { ...task, updatedAt: nowMs(), progressAt, ...p });
      taskSay({ state: 'running', note: 'Starting the upload' });
      let taskEnd = { state: 'failed', note: 'Did not finish; it will be tried again' };
      try {
        // Every upload start or resume goes through sendGated: today's budget is checked and charged right before it,
        // and YouTube's quota answer is recorded there.
        const g = await sendGated({ dataDir, budget, capOf, nowMs, send: () => uploadPost({
          id: item.id, store, auth, outputsStatus, fetchImpl: opts.fetchImpl, chunkSize: opts.chunkSize, sessions, publishAt, beforeNewSession,
          // Third Codex review (D409): every YouTube request has a deadline, and the hold's cap aborts them all.
          signal: hold.signal, ...(opts.requestMs ? { requestMs: opts.requestMs } : {}), ...(opts.chunkRequestMs ? { chunkRequestMs: opts.chunkRequestMs } : {}),
          minLeadMs: minLeadMs(cfg), marginMs: marginMs(cfg), chunkDeadlineMs: chunkDeadlineMs(cfg), fallbackBps: fallbackBps(cfg), nowMs,
          // D539: the chunk deadline's timer ({ set, clear }); a test fires it by order. Default: the real timers.
          ...(opts.deadlineTimer ? { deadlineTimer: opts.deadlineTimer } : {}),
          // Runs before every chunk, ahead of youtube.mjs's own slot check (post-schedule): Stop all, the live pause, progress.
          beforeChunk: async (pr) => {
            if (halted) { taskEnd = { state: 'failed', note: 'Stopped by you; it is tried again at the next start' }; throw new UploadError('stopped-by-user', 'stopped'); }
            // D540 M1 review: the posting monitor took over; it resumes this upload (the session is kept)
            if (yielded) { taskEnd = { state: 'waiting', note: 'Handed to the posting monitor; it carries on from here' }; throw new UploadError('stopped-by-user', 'handed over'); }
            if (!hold.held()) throw new UploadError('schedule-busy', 'the schedule lock was lost; no further chunk is sent');
            const b = await liveBlock(outputsStatus);
            if (b) { taskEnd = { state: 'waiting', note: 'Paused while the stream runs; it resumes after' }; throw new UploadError('stream-active', b); }
            if (pr && Number.isFinite(pr.total) && pr.total > 0) {
              const mb = (n) => Math.round(n / 1048576);
              progressAt = nowMs();
              taskSay({ state: 'running', done: mb(pr.offset), total: Math.max(1, mb(pr.total)), note: `${mb(pr.offset)} of ${mb(pr.total)} MB sent` });
            }
          },
        }) });
        if (g.blocked) {
          taskEnd = { state: 'waiting', note: 'Waiting: daily budget' };
          queue.patch(item.id, { state: 'queued' });
          overBudget(due.slice(n).filter((i) => queue.get(i.id)?.state === 'queued'), g.blocked);
          return;
        }
        const r = g.result;
        // Record only the time Google really got with this video (the session's), never the planned one.
        const sent = r.publishAt ?? null;
        const early = sent !== null && Date.parse(sent) <= nowMs();
        taskEnd = { state: 'done', note: early ? 'Uploaded; its public time had passed, check it in YouTube Studio' : sent ? 'Uploaded (scheduled: goes public at its time)' : 'Uploaded (private)' };
        queue.patch(item.id, { state: 'done', videoId: r.videoId, reason: early ? 'went-public-early' : null, session: null, sentPublishAt: sent, doneAt: new Date(nowMs()).toISOString() });
        // D375: the ledger keeps the publish time Google got next to the video id (the delete check needs both).
        // YM4: an added channel's upload is recorded with its channel too (main's entries stay as before).
        if (sent || acct !== MAIN) { try { store.ledger.annotate(sha, post.target, { ...(sent ? { publishAt: sent } : {}), ...(acct !== MAIN ? { account: acct } : {}) }); } catch { /* the delete check then keeps the file */ } }
        await markPosted({ dataDir, run, sha256: sha, postIdValue: item.id, videoId: r.videoId, at: new Date(nowMs()).toISOString(), target: post.target, publishAt: sent, account: acct });
        log(`posting: uploaded ${item.id} (private${sent ? `, goes public ${sent}` : ''}${early ? '; its time had passed, check it in YouTube Studio' : ''})`);
        // C1: the long video's caption track (one try; the video stays uploaded whatever this answers)
        const cap = await sendCaptions({ store, id: item.id, videoId: r.videoId, auth, budget, fetchImpl: opts.fetchImpl, signal: hold.signal });
        if (cap) {
          queue.patch(item.id, captionPatch(item, cap, nowMs()));
          log(cap === 'sent' ? `posting: ${item.id}: captions added` : `posting: ${item.id}: captions not added (${CAPTION_TEXT[cap] ?? cap})`);
        }
      } catch (e) {
        const code = String(e?.code ?? 'error');
        if (code === 'already-uploaded') {
          // Uploaded earlier (e.g. by hand): which publish time it carried is unknown here, so none is recorded.
          taskEnd = { state: 'done', note: 'Already uploaded' };
          const v = store.get(item.id)?.videoId ?? null;
          queue.patch(item.id, { state: 'done', videoId: v, reason: null, session: null });
          // the channel is noted here too, so statistics never read an added channel's video as main's
          if (v && acct !== MAIN) { try { store.ledger.annotate(sha, post.target, { account: acct }); } catch { /* uploads.json below names it too */ } }
          if (v) await markPosted({ dataDir, run, sha256: sha, postIdValue: item.id, videoId: v, at: new Date(nowMs()).toISOString(), target: post.target, account: acct });
        } else if (code === 'stopped-by-user') {
          queue.patch(item.id, { state: 'queued', reason: halted ? 'stopped-by-user' : null });
          return;
        } else if (code === 'slot-passed') {
          // No session runs now: the slot is too close to use; the next pass gives it now + lead + margin and re-chains the
          // later queued clips (D314; no attempt used).
          taskEnd = { state: 'waiting', note: 'Waiting: new public time' };
          queue.patch(item.id, { state: 'queued', publishAt: null, reslot: true, reason: 'slot-passed', nextAt: null });
          log(`posting: ${item.id}: ${REASON_TEXT['slot-passed']}`);
        } else if (code === 'slot-passed-mid') {
          // Stopped between chunks or aborted at the chunk deadline (not a failure); the next try drops the unfinished
          // session and gets a new slot.
          taskEnd = { state: 'waiting', note: 'Waiting: new public time' };
          queue.patch(item.id, { state: 'queued', reason: 'slot-passed', nextAt: null });
          log(`posting: ${item.id}: ${REASON_TEXT['slot-passed']}`);
        } else if (code === 'stream-active') {
          taskEnd = { state: 'waiting', note: 'Paused while the stream runs; it resumes after' }; // also the check before the first chunk
          queue.patch(item.id, { state: 'queued', reason: 'stream-live' });
          queue.setNote({ blocked: 'stream-live' });
          return;
        } else if (code === 'upload-limit-exceeded') {
          // YM5: a channel (main too) reached YouTube's own upload limit for it: only this channel pauses until the next
          // Pacific midnight; the clip (no session was made) waits (an added channel's goes back to the pool), the others
          // keep posting.
          taskEnd = { state: 'waiting', note: 'Waiting: this channel reached its upload limit for today' };
          pauseChannel(acct, nextPacificMidnight(nowMs()), 'upload-limit');
          queue.patch(item.id, { state: 'queued', reason: 'channel-upload-limit', nextAt: null });
          log(`posting: ${item.id}: ${REASON_TEXT['channel-upload-limit']}`);
          return;
        } else if (code === 'quota-exceeded') {
          // PT2 (D408): YouTube's own quota answer. The bucket model falls back to the unit sum for today and tomorrow
          // (quota-budget.mjs), the user is told in plain words, and the item waits (no attempt used; its slot is kept
          // and re-checked before the next try). Nothing else uploads in this pass.
          taskEnd = { state: 'waiting', note: 'Waiting: the YouTube upload quota is used up for today' };
          // Codex review 2026-11-21: the wait ends at the next Pacific midnight (when Google resets the quota), persisted
          // in quota-model.json by sendGated so every pass and the studio see it; a repeated answer never extends the fallback.
          const until = e.exhaustedUntil;
          notice('quota-fallback');
          queue.patch(item.id, { state: 'queued', reason: 'quota-exceeded', nextAt: new Date(Number.isFinite(until) ? until : nowMs() + MAX_DELAY_MS).toISOString() });
          log(`posting: ${REASON_TEXT['quota-exceeded']}`);
          return;
        } else if (code === 'schedule-clash') {
          // D409: the check right before a new session found another post within the gap: a new slot, no attempt used.
          taskEnd = { state: 'waiting', note: 'Waiting: new public time' };
          queue.patch(item.id, { state: 'queued', publishAt: null, reslot: true, reason: 'schedule-clash', nextAt: null });
          log(`posting: ${item.id}: ${REASON_TEXT['schedule-clash']}`);
        } else if (READ_WAITS.has(code)) {
          // D409: no complete channel read right before a new session (or the lock was lost): waits, no attempt used.
          taskEnd = { state: 'waiting', note: 'Waiting: the scheduled posts could not be checked' };
          queue.patch(item.id, { state: 'queued', reason: code, nextAt: new Date(nowMs() + BASE_DELAY_MS).toISOString() });
          log(`posting: ${item.id}: ${REASON_TEXT[code] ?? code}`);
        } else if (code === 'oauth-no-client' || code === 'oauth-reauth-needed') {
          if (acct !== MAIN) pauseChannel(acct, nowMs() + SIGNIN_WAIT_MS, 'not-signed-in'); // YM2: its token failed; the others go on
          queue.patch(item.id, { state: 'queued', reason: code === 'oauth-no-client' ? 'no-oauth-client' : 'not-signed-in', nextAt: new Date(nowMs() + SIGNIN_WAIT_MS).toISOString() });
          return;
        } else if (PERMANENT.has(code)) {
          queue.patch(item.id, { state: 'failed', reason: code });
        } else {
          const attempts = (queue.get(item.id)?.attempts ?? 0) + 1;
          if (attempts >= MAX_ATTEMPTS) queue.patch(item.id, { state: 'failed', attempts, reason: code.slice(0, 40) });
          else queue.patch(item.id, { state: 'queued', attempts, reason: code.slice(0, 40), nextAt: new Date(nowMs() + backoffMs(attempts)).toISOString() });
          log(`posting: upload of ${item.id} failed (${code}); retry ${attempts < MAX_ATTEMPTS ? 'later' : 'not planned'}`);
        }
      } finally {
        // A paused or re-slotted upload leaves the task bar: it is queued again (resumes after the stream, at the next
        // start, or with its new public time) and the control page's upload queue shows it.
        if (taskEnd.state === 'waiting') removeTaskFile(dataDir, task.id); else taskSay(taskEnd);
      }
    }
  }

  return { processQueue };
  }

  /** YM2/YM5: a channel stops taking clips until untilMs (an added one's token failed, or YouTube's upload limit for it). */
  function pauseChannel(acct, untilMs, reason) {
    try { const st = readChannelState(dataDir); st.paused[acct] = { until: new Date(untilMs).toISOString(), reason }; writeChannelState(dataDir, st); } catch { /* the next failure pauses it again */ }
    log(`posting: channel ${acct} takes no clips until ${new Date(untilMs).toISOString()} (${reason})`);
  }

  /** YM1-YM5: which channels may take clips now. main: while switched on (its own pass says why it waits, as before).
   *  An added channel: switched on, not paused, signed in. -> Map id -> true|false */
  async function readiness(accounts, state, t) {
    const ready = new Map();
    for (const a of accounts) {
      if (a.id === MAIN) { ready.set(MAIN, a.enabled !== false && !pausedNow(state, MAIN, t)); continue; }
      let ok = a.enabled !== false && !pausedNow(state, a.id, t);
      if (ok) { try { const st = await authFor(a.id).status(); ok = st?.signedIn === true && st?.hasClient === true; } catch { ok = false; } }
      ready.set(a.id, ok);
    }
    return ready;
  }

  /**
   * YM1-YM5, every pass with auto-upload on:
   *  1. clips of a removed channel, and clips not started yet (no session) of an added channel that cannot take clips now,
   *     go back to the pool (publish time dropped: the next channel plans its own). Uploaded clips never move (YM4).
   *  2. the pool is dealt in turn (accounts.mjs dealPool). One channel only (main): every clip goes to main, as before.
   *     Several: each channel takes clips up to its count for today (main: the rules' uploads per day).
   *  3. each channel's own pass (slots, checks, upload) in turn; with several channels one upload each per pass, and the
   *     first channel changes every pass. One shared quota budget and sender lock for all.
   */
  /** Review 2026-11-26: "Uploads per day" stays main's own count (YM3). Approvals are counted per day for all channels
   *  together (auto-post.mjs planAuto), so each switched-on added channel adds its most a day (3-6 -> 6) to the approval
   *  caps; each channel's uploads stay held to its own count (runChannels). One channel only: the rules as they are. */
  function approvalRules(rules) {
    let extra = 0;
    try { for (const a of readAccounts(dataDir).accounts) if (a.id !== MAIN && a.enabled !== false && a.postsPerDay) extra += a.postsPerDay.max; } catch { extra = 0; }
    if (!extra) return rules;
    const up = (n) => (Number.isInteger(n) ? n + extra : n);
    return { ...rules, ...(Number.isInteger(rules.maxUploadsPerDay) ? { maxUploadsPerDay: up(rules.maxUploadsPerDay) } : {}), rules: rules.rules.map((r) => ({ ...r, maxPerDay: up(r.maxPerDay) })) };
  }

  let passTurn = 0;
  async function runChannels(store, rules) {
    const t = nowMs();
    let accounts; let state;
    try { accounts = readAccounts(dataDir).accounts; } catch { accounts = [{ id: MAIN, enabled: true }]; }
    try { state = readChannelState(dataDir); } catch { state = { version: 1, turn: null, paused: {} }; }
    const known = new Set(accounts.map((a) => a.id));
    const ready = await readiness(accounts, state, t);
    for (const i of allQueue.items()) {
      const acc = accountOf(i);
      if (acc === null || acc === MAIN || (i.state !== 'queued' && i.state !== 'failed')) continue;
      const gone = !known.has(acc);
      if (!gone && (ready.get(acc) || i.session || i.state !== 'queued')) continue;
      allQueue.patch(i.id, { account: null, publishAt: null, slotAt: null, reslot: null, session: null, sessionPublishAt: null,
        ...(i.state === 'queued' ? { reason: gone ? null : 'channel-off', nextAt: null } : {}) });
    }
    const multi = accounts.some((a) => a.id !== MAIN && ready.get(a.id));
    // Review 2026-11-26: any added channel listed (ready or not) = every channel takes only its count for today; what
    // nobody can take stays in the pool, so clips of a paused channel are not swallowed by main for good.
    const listed = accounts.some((a) => a.id !== MAIN);
    const items = allQueue.items();
    const pool = items.filter((i) => accountOf(i) === null && i.state === 'queued');
    if (pool.length) {
      const mainCap = Number.isInteger(rules?.maxUploadsPerDay) ? rules.maxUploadsPerDay : MAX_PER_DAY;
      const chans = accounts.filter((a) => ready.get(a.id)).map((a) => {
        const cap = a.id === MAIN ? mainCap : dayCap(a, utcDay(t)) ?? mainCap;
        return { id: a.id, shortsOnly: a.shortsOnly === true, room: listed ? cap - doneToday(items, a.id, t) - waitingOf(items, a.id) : Infinity };
      });
      const { assign, turn } = dealPool({ pool: pool.map((i) => ({ id: i.id, target: store.get(i.id)?.target ?? null })), channels: chans, turn: state.turn });
      for (const [id, acc] of assign) allQueue.patch(id, { account: acc, ...(allQueue.get(id)?.reason === 'channel-off' ? { reason: null } : {}) });
      if (assign.length && turn !== state.turn) { try { writeChannelState(dataDir, { ...readChannelState(dataDir), turn }); } catch { /* the turn starts from main again */ } }
      if (assign.length && multi) log(`posting: dealt ${assign.length} clip(s) to ${new Set(assign.map((x) => x[1])).size} channel(s) in turn`);
    }
    const order = accounts.filter((a) => ready.get(a.id));
    if (!order.length) return;
    const first = multi ? passTurn++ % order.length : 0;
    for (let k = 0; k < order.length; k++) {
      if (stopping()) return;
      const a = order[(first + k) % order.length];
      const own = a.id === MAIN ? (Number.isInteger(rules?.maxUploadsPerDay) ? rules.maxUploadsPerDay : MAX_PER_DAY) : dayCap(a, utcDay(nowMs()));
      await channelOf(a.id).processQueue(store, rules, !listed ? {} : { limit: multi ? 1 : 0, cap: own, ownCap: true });
    }
  }

  /** D375: package the clips folder's videos that have no package yet (every SCAN_EVERY_MS). Never fails the pass. */
  async function scanFolder(profile) {
    // Codex verify (D414): the scan reads and hashes videos; never while streaming or recording (unknown = on air)
    let st = null; try { st = await allOutputs(); } catch { /* unknown = on air */ }
    if (outputsOnAir(st)) return 0;
    try {
      const { rows } = scanClipsFolder({ dataDir, folder: opts.clipsFolder ?? clipsFolder(dataDir), ...(opts.probeSeconds ? { probeSeconds: opts.probeSeconds } : {}) });
      if (!rows.length) return 0;
      const r = await packVideos({ dataDir, ledgerFile, profile, ffmpeg: opts.ffmpeg, rows });
      if (r.packaged.length) log(`posting: packaged ${r.packaged.length} video(s) from the clips folder`);
      return r.packaged.length;
    } catch (e) { log(`posting: could not read the clips folder (${String(e?.code ?? e?.message ?? 'error').slice(0, 80)})`); return 0; }
  }

  /**
   * D375 (flag post-delete-uploaded): for each uploaded item, ask YouTube for its status (every STATUS_EVERY_MS, at most
   * STATUS_PER_PASS per pass) and delete the uploaded clips-folder file once it is processed (delete-uploaded.mjs).
   * Nothing happens while a stream runs or its state cannot be read. Any doubt keeps the file. -> number deleted.
   */
  async function deletePass(store) {
    if (!flags.isOn(DELETE_FLAG)) return 0;
    const t = nowMs();
    const due = queue.items().filter((i) => i.state === 'done' && typeof i.videoId === 'string' && i.videoId && i.deleteState !== 'deleted' && i.deleteState !== 'kept'
      && (!i.deleteCheckAt || Date.parse(i.deleteCheckAt) <= t)).slice(0, STATUS_PER_PASS);
    if (!due.length) return 0;
    if (await liveBlock(outputsStatus)) return 0;
    if (budget.readBlock(due.length)) return 0; // today's quota: checked again on a later pass
    // YM7: each uploaded clip is checked with the sign-in of the channel it went to (main for items made before YM1).
    const tokens = new Map();
    const tokenOf = async (acct) => {
      if (!tokens.has(acct)) { let tok = null; try { tok = await authFor(acct).accessToken(); } catch { tok = null; } tokens.set(acct, tok); }
      return tokens.get(acct);
    };
    const folder = opts.clipsFolder ?? clipsFolder(dataDir);
    const names = [];
    for (const item of due) {
      const later = new Date(t + STATUS_EVERY_MS).toISOString();
      // D444 data-loss rule: Instagram still wants this clip (not posted, failed, or its state unreadable): keep the file.
      if (ig && await ig.holdsFile(item.id, { target: store.get(item.id)?.target ?? null, ytState: item.state })) { queue.patch(item.id, { deleteReason: 'instagram-pending', deleteCheckAt: later }); continue; }
      const accessToken = accountOf(item) ? await tokenOf(accountOf(item)) : null;
      if (!accessToken) continue; // not signed in (or a removed channel): checked again on a later pass
      let status;
      try { status = await checkUploadStatus({ videoId: item.videoId, accessToken, fetchImpl: apiFetch }); } catch {
        queue.patch(item.id, { deleteReason: 'status-unreadable', deleteCheckAt: later }); continue;
      }
      queue.patch(item.id, { lastStatus: { uploadStatus: status.uploadStatus, privacyStatus: status.privacyStatus, checkedAt: toIso(t) } });
      const dir = store.dir(item.id);
      const pj = dir ? readJson(path.join(dir, 'post.json')) : null;
      const target = typeof pj?.target === 'string' ? pj.target : null;
      const ledgerEntry = target && item.sha ? store.ledger.get(item.sha, target) : null;
      const r = await deleteUploadedFile({ flagOn: flags.isOn(DELETE_FLAG), status, item: queue.get(item.id), ledgerEntry, file: pj?.source?.file ?? null,
        folder, logFile: path.join(dataDir, 'posting', DELETED_LOG_NAME), nowMs: t });
      if (r.deleted) { queue.patch(item.id, { deleteState: 'deleted', deletedAt: r.at, deleteReason: null, deleteCheckAt: null }); names.push(path.basename(pj.source.file)); continue; }
      if (FINAL_KEEP.has(r.reason)) queue.patch(item.id, { deleteState: 'kept', deleteReason: r.reason, deleteCheckAt: null });
      else queue.patch(item.id, { deleteReason: r.reason, deleteCheckAt: later });
    }
    if (names.length) {
      // One task bar line per batch (D375).
      writeTaskFile(dataDir, { id: `post-deleted-${t}`, kind: 'upload', title: `Deleted ${names.length} posted clip file(s)`, state: 'done', startedAt: t, updatedAt: t,
        note: `Deleted permanently after YouTube processed them: ${names.join(', ')}` });
      log(`posting: deleted ${names.length} posted clip file(s) from the clips folder (listed in posting/${DELETED_LOG_NAME})`);
    }
    return names.length;
  }

  /**
   * D530 post proof: on the idle cadence (PROOF_EVERY_MS), never while a stream is live or starting, asks YouTube and
   * Instagram, read only, whether the posts marked done are really there (post-proof.mjs). YouTube reads use the channel's
   * own sign-in and count against the quota day (apiFetch; a used-up day skips them); Instagram reads use the saved
   * sign-in only while it is connected. A missing or failed post gives one task-bar notice that says what to do.
   */
  let proofAt = 0;
  async function proofStep() {
    if (opts.proof === false || nowMs() - proofAt < PROOF_EVERY_MS) return null;
    if (await liveBlock(outputsStatus)) return null;
    proofAt = nowMs();
    const tokens = new Map();
    const ytCheck = async (c) => {
      if (budget.readBlock(1)) return null;
      const acct = accountOf(c.item ?? queue.get(c.id)) ?? MAIN;
      if (!tokens.has(acct)) { let tok = null; try { tok = await authFor(acct).accessToken(); } catch { tok = null; } tokens.set(acct, tok); }
      const accessToken = tokens.get(acct);
      return accessToken ? checkUploadStatus({ videoId: c.ref, accessToken, fetchImpl: apiFetch }) : null;
    };
    let igCheck = null;
    if (ig && (await ig.wants()) === 'yes') {
      igCheck = async (mediaId) => {
        const s = await ig.auth.session();
        return checkInstagramMedia({ ...(ig.net.fetchImpl ? { fetchImpl: ig.net.fetchImpl } : {}), endpoints: ig.net.endpoints, cfg: ig.net.cfg ?? loadIgConfig(), token: s.token, mediaId });
      };
    }
    return proofPass({ dataDir, ytItems: queue.items(), igItems: ig ? ig.queue.items() : [], ytCheck, igCheck, blocked: () => liveBlock(outputsStatus), nowMs: nowMs(), log,
      writeTask: (t) => writeTaskFile(dataDir, t) });
  }

  /** C1 retry: at most 2 caption tracks per pass, never while a stream is live or starting (unknown = live), each with
   *  the sign-in of the channel the video went to. The video itself is never touched. -> number sent. */
  async function captionPass(store) {
    const due = captionsDue(queue.items(), nowMs()).slice(0, 2);
    if (!due.length || await liveBlock(outputsStatus)) return 0;
    let sent = 0;
    for (const item of due) {
      if (stopping()) break;
      const cap = await sendCaptions({ store, id: item.id, videoId: item.videoId, auth: authFor(accountOf(item) ?? MAIN), budget, fetchImpl: opts.fetchImpl });
      queue.patch(item.id, captionPatch(item, cap, nowMs()));
      if (cap === 'sent') sent++;
      log(cap === 'sent' ? `posting: ${item.id}: captions added (on a later try)` : `posting: ${item.id}: captions not added (${CAPTION_TEXT[cap] ?? cap ?? 'no caption file'})`);
    }
    return sent;
  }

  /** Never silent (user 2026-11-20): one task-bar line while auto-post is on but cannot upload; null clears it. */
  // Written again on every pass while it holds (the task bar drops a task not updated for 10 minutes).
  let noticeNow = null; let noticeSince = 0;
  function notice(code, detail = null) {
    if (!code) { if (noticeNow) removeTaskFile(dataDir, NOTICE_TASK); noticeNow = null; return; }
    const t = nowMs();
    if (code !== noticeNow) { noticeNow = code; noticeSince = t; }
    writeTaskFile(dataDir, { id: NOTICE_TASK, kind: 'upload', title: NOTICE_TEXT[code], state: 'waiting', startedAt: noticeSince, updatedAt: t,
      note: code === 'no-rules' || code === 'bad-rules' ? `Settings > Posting & growth > Auto-post${detail ? `: ${detail}` : ''}`
        : code === 'unfilled-placeholders' ? `Posts view, or your profile${detail ? `: ${detail}` : ''}`
        : code === 'sender-stuck' ? 'Settings > Posting & growth > Auto-post: click "Clear stuck posting lock"'
        : code === 'sender-elsewhere' ? `Close the other Ujwalam. If none is open, restart the studio${detail ? `; lock file: ${detail}` : ''}` : 'Settings > Posting & growth > Auto-post' });
  }

  /** Approvals by the rules, enqueue of auto-approved posts, then the due uploads. Safe to call often. */
  async function step() {
    if (!flagsOn()) return { skipped: 'flag-off' };
    if (stopping()) return { skipped: 'stopped' };
    let rules;
    try { rules = rulesSrc.get(); } catch (e) { notice('bad-rules', e?.message); return { skipped: 'bad-rules', detail: e?.code ?? 'error' }; }
    if (!rules.rules.length) { notice('no-rules'); return { skipped: 'no-rules' }; }
    // rules fine; a sign-in wait below says so again. PT2: the quotaExceeded fallback is said while it lasts.
    if (quotaFallback(dataDir, nowMs())) notice('quota-fallback'); else notice(null);
    if (!recovered) { recovered = true; queue.recover(); }
    if (opts.scanFolder !== false && nowMs() - lastScan >= (opts.scanEveryMs ?? SCAN_EVERY_MS)) { lastScan = nowMs(); await scanFolder(readProfile()); }
    const store = createPostStore({ ledgerFile, dataDir });
    // Drafts packaged before the profile was found get its values now; what the profile cannot fill is said, not skipped
    // in silence (2026-11-20: 263 drafts waited on {handles.youtube} and {links.discord} with no word in the app).
    const filled = store.fillPlaceholders(readProfile());
    if (filled) log(`posting: filled the profile placeholders of ${filled} clip(s)`);
    // PT1 (D408): older drafts get the fact-based text once (facts from uploads.json when the draft has none).
    try {
      const templates = opts.templates ?? loadTemplates();
      const hist = createTextHistory(dataDir, Number.isInteger(templates.recentLines) ? templates.recentLines : 20);
      const rows = new Map();
      const up = readJson(path.join(dataDir, 'clips', 'uploads.json'));
      for (const r of Array.isArray(up?.files) ? up.files : []) if (typeof r?.file === 'string') rows.set(path.resolve(r.file).toLowerCase(), r);
      const redrafted = store.redraftOnce({ templates, profile: readProfile(), recent: hist.recent, used: hist.add, gamesDir: opts.gamesDir,
        factsFor: (p) => { const r = typeof p.source?.file === 'string' ? rows.get(path.resolve(p.source.file).toLowerCase()) : null; return { facts: r?.facts ?? {}, game: r?.game ?? null }; } });
      if (redrafted) log(`posting: wrote new post text for ${redrafted} older draft(s)`);
    } catch (e) { log(`posting: could not redraft older drafts (${String(e?.code ?? 'error').slice(0, 40)})`); }
    const blocked = store.list().filter((p) => p.status === 'draft' && p.unresolved.length);
    // Approvals are local file work, but they share the fail-closed live check (unreadable state -> nothing happens).
    // RP5 (D373): the learned kind order only while the flag self-learning is on and a learned mix is in use
    let kindShares = null;
    if (flags.isOn(MIX_FLAG)) { try { kindShares = appliedKindShares(dataDir); } catch { kindShares = null; } }
    // PT5 (D410): without a learned mix in use, the user's own kind shares (Settings > Posting & growth) set the order; even
    // shares (the default) keep the order exactly as before. Only the order changes, never the count or the gap.
    if (!kindShares) { try { kindShares = userKindShares(dataDir); } catch { kindShares = null; } }
    // D403: with the random-daily placement the backlog goes out shuffled (seeded), kinds mixed, split reels in part order.
    const order = backlogOrderFn(store);
    const r = await runAuto({ store, rules: approvalRules(rules), outputsStatus, logFile: autoLogFile, now: () => new Date(nowMs()), kindShares, unscoredFloor: rankerMinScore(), order });
    // S2 (D475): the studio records its own YouTube numbers. Until now they were read only by the Growth window's Refresh
    // button, so the store stayed empty. With the flag growth on: at most one try an hour (a failed try waits the hour
    // too), never while a stream is live or starting, reads only; Data API reads count against the quota day (apiFetch).
    // A repeated failure is logged once, not every step.
    if (opts.growth !== false && flags.isOn(GROWTH_FLAG) && nowMs() - growthTriedAt >= GROWTH_EVERY_MS && !(await liveBlock(outputsStatus))) {
      growthTriedAt = nowMs();
      try {
        const g = await collectGrowth({ dataDir, auth: opts.growth?.auth ?? getAuth(), fetchImpl: apiFetch, now: nowMs });
        growthNote = null;
        if (!g.skipped) log(`posting: read the YouTube numbers of ${g.snapshots} video(s)`);
      } catch (e) {
        const code = String(e?.code ?? 'error').slice(0, 40);
        if (code !== growthNote) { growthNote = code; log(`posting: could not read YouTube numbers (${code})`); }
      }
    }
    let igFeed = null;
    if (rules.autoUpload && youtubeFromWinners(rules)) {
      // 2026-11-26 (user: "Hold all for Instagram test"): clips no longer go straight to YouTube. Only what the
      // Instagram-winner promoter returns is queued; with none, nothing in the YouTube queue is sent (a clip queued
      // before the switch waits too). Instagram is still fed the auto-approved Shorts, as the YouTube queue fed it before.
      const autoApproved = new Set(createAutoLog(autoLogFile).list().filter((e) => e.action === 'approve').map((e) => e.id));
      // The posted Reels' insights first (at most once an hour, reads only; never while a stream is live or starting).
      if (ig && (await ig.wants()) === 'yes' && !(await liveBlock(outputsStatus))) {
        try {
          const got = await collectInstagram({ dataDir, auth: ig.auth, posts: store.list(), now: nowMs, ...(ig.net.fetchImpl ? { fetchImpl: ig.net.fetchImpl } : {}), endpoints: ig.net.endpoints, cfg: ig.net.cfg });
          if (!got.skipped && got.snapshots) log(`posting: read the Instagram numbers of ${got.snapshots} Reel(s)`);
        } catch (e) { log(`posting: could not read Instagram numbers (${String(e?.code ?? 'error').slice(0, 40)})`); }
      }
      const winners = instagramWinnerCandidates({ dataDir, store, nowMs: nowMs(), perDay: rules.youtubeWinnersPerDay, perWeek: rules.youtubeWinnersPerWeek });
      for (const id of winners) { const p = store.get(id); if (p && p.status === 'approved' && UPLOAD_TARGETS.includes(p.target)) queue.add(id); }
      // S1: a winner of an earlier day that could not upload yet (quota, sign-in) still gets its pass on a day with none
      const promoted = winners.length ? null : instagramPromotedIds(dataDir);
      if (winners.length || queue.items().some((i) => i.state === 'queued' && promoted.has(i.id))) await runChannels(store, rules);
      const inQueue = new Set(queue.items().map((i) => i.id));
      igFeed = [...queue.items(), ...(order ?? oldestFirst)(store.list()).filter((p) => p.status === 'approved' && autoApproved.has(p.id) && !inQueue.has(p.id)).map((p) => ({ id: p.id, state: 'queued' }))];
    } else if (rules.autoUpload) {
      const autoApproved = new Set(createAutoLog(autoLogFile).list().filter((e) => e.action === 'approve').map((e) => e.id));
      // Oldest clip first (D375), or the backlog order (D403): the queue's order is the order slots are given out in.
      for (const p of (order ?? oldestFirst)(store.list())) if (p.status === 'approved' && UPLOAD_TARGETS.includes(p.target) && autoApproved.has(p.id)) queue.add(p.id);
      await runChannels(store, rules);
    } else if (ig) {
      // 2026-11-30: rules that only approve (autoUpload off) still feed Instagram, like the winners hold above: the
      // Instagram queue never depends on what YouTube is sent.
      const autoApproved = new Set(createAutoLog(autoLogFile).list().filter((e) => e.action === 'approve').map((e) => e.id));
      igFeed = (order ?? oldestFirst)(store.list()).filter((p) => p.status === 'approved' && autoApproved.has(p.id)).map((p) => ({ id: p.id, state: 'queued' }));
    }
    if (ig) {
      ig.resetPass();
      try { await ig.sync(igFeed ?? queue.items(), store); await ig.pass(store); if (stories) await stories.pass(store); } catch (e) { log(`posting: Instagram error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`); }
    }
    try { await captionPass(store); } catch (e) { log(`posting: caption retry error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`); }
    const deleted = await deletePass(store);
    try { await proofStep(); } catch (e) { log(`posting: post check error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`); }
    // Last, and only when nothing this pass said more (a sign-in wait outranks it).
    if (blocked.length && !noticeNow) notice('unfilled-placeholders', `${blocked.length} clip(s): ${[...new Set(blocked.flatMap((p) => p.unresolved))].join(', ')}`);
    return { refused: r.refused, approved: r.done.filter((d) => d.action === 'approve').length, ...(deleted ? { deleted } : {}) };
  }

  async function guarded(fn) {
    if (busy) return { skipped: 'busy' };
    busy = true;
    // D540 M1: opts.passGuard(fn) runs the pass inside the cross-process pass lock (posting-switch.mjs passGuard), or
    // answers { skipped: 'other-sender' } without running it when the other posting process is in a pass.
    try { return await (opts.passGuard ? opts.passGuard(fn) : fn()); } catch (e) { log(`posting: chain error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`); return { skipped: 'error' }; } finally { busy = false; }
  }

  return {
    queue,
    summary: () => readQueueSummary(dataDir, flags, nowMs()),
    /** After a successful clip job: package the run's finished clips, then step(). */
    afterRun(runDir, status) {
      if (status) latest = status;
      // D472: the going-live announcer watches every host status, not only the throttled pass (an upload in progress must not delay it)
      if (announcer) void outputsStatus().then((o) => announcer.observe(o)).catch(() => {});
      return guarded(async () => {
        if (!flagsOn()) return { skipped: 'flag-off' };
        const profile = readProfile();
        const pack = opts.packageImpl ?? packageRun;
        const runName = path.basename(runDir);
        // 1. Shorts with the clipper's scores (candidates.json + report.json). A montage-only run has neither: not an error.
        let packedClips = 0;
        try { packedClips = (await pack({ runDir, ledgerFile, profile, dataDir, ffmpeg: opts.ffmpeg, targets: [UPLOAD_TARGET] })).packaged.length; } catch (e) {
          if (!['no-candidates', 'no-report'].includes(e?.code)) log(`posting: could not package clips of ${runName}: ${String(e?.message ?? 'error').slice(0, 120)}`);
        }
        // 2. Every validated published video of this run in uploads.json (short | montage | won-reel); same-bytes files are skipped.
        let packedVideos = 0;
        try { packedVideos = (await packVideos({ dataDir, ledgerFile, profile, ffmpeg: opts.ffmpeg, run: runName })).packaged.length; } catch (e) {
          log(`posting: could not package the finished videos of ${runName}: ${String(e?.message ?? 'error').slice(0, 120)}`);
          if (!packedClips) return { skipped: 'package-failed' };
        }
        log(`posting: packaged ${packedClips} clip(s) and ${packedVideos} finished video(s) from ${runName}`);
        lastTick = nowMs();
        return { packaged: packedClips + packedVideos, ...(await step()) };
      });
    },
    /** The tray's Stop all (D311 proposed): the upload in progress stops at its next chunk; nothing new starts this session. */
    stopTasks() { halted = true; },
    /** D540 M1 review: remembers a host status without a pass (the studio while the posting monitor posts: a pass of
     *  this chain still ending checks the stream state of now, never an old one). */
    observe(status) { if (status) latest = status; },
    /** D540 M1 review: true = the posting monitor took over (the pass in progress stops at its next step, nothing new
     *  starts); false = this chain posts again. Stop all (stopTasks) is not undone by it. */
    pausePasses(on) { yielded = on === true; },
    /** Called with each host status: remembers it, and every TICK_EVERY_MS retries what is due. */
    tick(status) {
      if (status) latest = status;
      if (killSnaps) void Promise.all([outputsStatus(), allOutputs()]).then(([o, all]) => killSnaps.observe(o, all)).catch(() => {}); // D492: all = records too (3D snaps render only off air)
      // PT3 "Run auto-post now": the studio's request file starts a full pass (folder scan included) on this tick.
      const runNow = takeRunNow(dataDir);
      if (runNow && busy) { requestRunNow(dataDir, nowMs(), { fill: runNow.fill }); return Promise.resolve({ skipped: 'busy' }); } // kept for the next tick
      if (runNow) { lastScan = -Infinity; log(`posting: auto-post pass started by ${runNow.fill ? 'Schedule now' : 'Run auto-post now'}`); }
      if (!runNow && nowMs() - lastTick < (opts.tickEveryMs ?? TICK_EVERY_MS)) return Promise.resolve({ skipped: 'throttled' });
      lastTick = nowMs();
      // D540 M1: a request taken on a tick whose pass the pass lock refused is kept for the next tick.
      const keep = (r) => { if (runNow && r?.skipped === 'other-sender') requestRunNow(dataDir, nowMs(), { fill: runNow.fill }); return r; };
      if (runNow?.fill) {
        // D540 Schedule now: clips waiting on a read, a sign-in or a busy lock are due now; the pass gives them free times
        // (every rule still applies: the gap, the quota, the day's caps, the live check)
        return guarded(async () => {
          const n = fillWaiting(queue, nowMs());
          if (n) log(`posting: Schedule now: ${n} waiting clip(s) get their free times in this pass`);
          return step();
        }).then(keep);
      }
      return guarded(step).then(keep);
    },
  };
}
