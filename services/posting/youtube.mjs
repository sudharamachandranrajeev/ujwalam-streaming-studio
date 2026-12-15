// SPDX-License-Identifier: GPL-3.0-or-later
// P16b step 2: YouTube resumable upload. Node stdlib `fetch` only (Node >=18), no googleapis package.
//
// uploadVideo(opts) -> { videoId } | throws UploadError
//   opts: { postId, store (createPostStore from ./index.mjs), auth (createYoutubeAuth from ./oauth.mjs),
//           outputsStatus: async () => { sinks: [...] } (live-refusal check), ledger (createLedger),
//           videoPath, coverPath?, now?, fetchImpl?, chunkSize? }
//
// Order, matching the plan exactly (docs/plan/2026-11-03-p16b-youtube-private-upload-plan.md step 3):
//   1. re-check: status approved, video sha256 unchanged, limits pass, no unresolved placeholders,
//      ledger has no 'uploaded' entry yet for this sha256+target (never upload the same video twice);
//   2. refuse while any stream sink is active (uploads never compete with the live upload);
//   3. POST the resumable "insert" session (privacyStatus hardcoded "private" -- never read from post.json);
//   4. PUT the video in chunks; a dropped connection resumes from the last byte Google acknowledged (a 308
//      response's Range header), never restarts the whole upload;
//   5. ledger entry { state: 'uploaded', videoId, at } + post.json status 'uploaded' written BEFORE the
//      thumbnail step, so a crash after the upload itself can never cause a second video upload;
//   6. best-effort thumbnails.set (Shorts may ignore it -- noted, not fatal).
//
// Tests inject fetchImpl; the plan's own rule: "No test touches Google".

import { createReadStream, lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { checkLimits, composeField, loadLimits, sha256File } from './index.mjs';
import { createLearningStore } from '../learning/store.mjs';
import { creditMissing, readProvenanceSince } from './post-text.mjs';

const UPLOAD_INIT_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const THUMBNAIL_URL = (videoId) => `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`;
const DEFAULT_CHUNK = 8 * 1024 * 1024; // 8 MiB, a multiple of 256 KiB as Google's resumable protocol requires
const MAX_RETRIES = 5;
const MAX_TIMER_MS = 2 ** 31 - 1; // largest delay setTimeout accepts
const FALLBACK_BPS = 8000; // 64 kbit/s: deliberately slow guess for the final-chunk estimate when no setting is passed
const VIDEOS_URL = (videoId) => `https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`;
const ACTIVE_STATES = new Set(['starting', 'live', 'retrying']);

/** True when an outputs.status result shows any stream sink running (either the `active` flag or a running state). */
export const isStreamLive = (outputs) => (Array.isArray(outputs?.sinks) ? outputs.sinks : []).some((s) => s?.kind === 'stream' && (s.active === true || ACTIVE_STATES.has(s.state)));

export class UploadError extends Error {
  constructor(code, message) { super(message ?? code); this.name = 'UploadError'; this.code = code; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Third Codex review (D409): every YouTube request has a deadline. Session start, progress queries, the cover and the
 *  status check: REQUEST_MS. Fourth Codex review: the deadline covers reading the answer's body too (timedFetch's read).
 *  Each chunk: chunkTimeoutMs (its size at the floor speed fallbackKbps from data/posting/schedule.json, plus
 *  REQUEST_MS for the answer), on top of the scheduled chunk deadline, which still aborts first when it is nearer. */
export const REQUEST_MS = 60 * 1000;
/** Per-chunk request deadline: bytes at the slower of the floor speed and the slowest chunk measured so far, plus
 *  REQUEST_MS. A healthy slow chunk is never cut at a fixed time. */
export function chunkTimeoutMs(bytes, floorBps, slowestBps = null) {
  const bps = Math.max(1, Math.min(floorBps, slowestBps ?? floorBps));
  return Math.ceil((bytes / bps) * 1000) + REQUEST_MS;
}
/**
 * fetch AND the read of its answer (read(res), e.g. res.json()) under one hard deadline. It settles at the deadline
 * even when fetchImpl or the body read ignores the abort signal (a race). -> read's result (default: the response).
 *   past ms             -> UploadError 'request-timeout' (the request is aborted)
 *   outer aborted       -> UploadError 'request-timeout' (the caller's pass was stopped, e.g. the lock hold's cap)
 *   guard aborted       -> an AbortError (the scheduled chunk deadline; the caller checks guard.aborted)
 */
function timedFetch(fetchImpl, url, init, ms, { outer = null, guard = null, read = (r) => r } = {}) {
  const ctl = new AbortController();
  return new Promise((resolve, reject) => {
    let done = false; let timer = null;
    const finish = (fn, v) => {
      if (done) return; done = true; clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter); guard?.removeEventListener('abort', onGuard);
      fn(v);
    };
    const onOuter = () => { ctl.abort(); finish(reject, new UploadError('request-timeout', 'the upload pass was stopped; nothing more is sent')); };
    const onGuard = () => { ctl.abort(); finish(reject, Object.assign(new Error('aborted at the chunk deadline'), { name: 'AbortError' })); };
    if (outer?.aborted) { onOuter(); return; }
    if (guard?.aborted) { onGuard(); return; }
    outer?.addEventListener('abort', onOuter, { once: true }); guard?.addEventListener('abort', onGuard, { once: true });
    timer = setTimeout(() => { ctl.abort(); finish(reject, new UploadError('request-timeout', `YouTube did not answer within ${Math.round(ms / 1000)} s`)); }, Math.min(ms, MAX_TIMER_MS));
    Promise.resolve().then(() => fetchImpl(url, { ...init, signal: ctl.signal })).then((r) => read(r)).then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}

/** Builds the fixed snippet from a post.json entry. privacyStatus is hardcoded here, never from `post`.
 *  publishAt (RFC 3339 UTC, from the post-schedule queue slot, D310 proposed) makes YouTube publish the private video at
 *  that time; it is never read from post.json and only accepted as a valid future-looking ISO string ending in Z. */
export function uploadMetadata(post, { publishAt = null } = {}) {
  // D409 (second Codex review, 2026-11-21): "Post now (public)" was removed. Every video goes up private; uploadVideo
  // refuses to send one without a publish time.
  const status = { privacyStatus: 'private', selfDeclaredMadeForKids: false };
  if (publishAt !== null) {
    if (typeof publishAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(publishAt) || !Number.isFinite(Date.parse(publishAt))) {
      throw new UploadError('bad-publish-at', 'the scheduled publish time is not a valid UTC time');
    }
    status.publishAt = publishAt;
  }
  return {
    snippet: { title: composeField(post, ['title']), description: composeField(post, ['description', 'hashtags']), tags: post.tags ?? [] },
    status,
  };
}

/** PT2: true when an error answer names a quota reason (errors[].reason quotaExceeded | uploadLimitExceeded | dailyLimitExceeded). */
export async function quotaReason(res) {
  return (await quotaReasonName(res)) !== null;
}
/** YM5: which quota reason the answer names (quotaExceeded | uploadLimitExceeded | dailyLimitExceeded), or null.
 *  uploadLimitExceeded is the channel's own upload limit; the others are the project's quota. */
export async function quotaReasonName(res) {
  let text = '';
  try { text = typeof res.text === 'function' ? await res.text() : ''; } catch { text = ''; }
  return /"reason"\s*:\s*"(quotaExceeded|uploadLimitExceeded|dailyLimitExceeded)"/.exec(String(text))?.[1] ?? null;
}

/** Starts a resumable session; returns the session URL from the Location header. */
async function initiateSession(fetchImpl, accessToken, metadata, bytes, net = {}) {
  const res = await timedFetch(fetchImpl, UPLOAD_INIT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(bytes) },
    body: JSON.stringify(metadata),
  }, net.requestMs ?? REQUEST_MS, { outer: net.outer,
    read: async (r) => ({ ok: r.ok, status: r.status, location: r.ok ? r.headers.get('location') : null, quota: !r.ok && r.status === 403 ? await quotaReasonName(r) : null }) });
  if (!res.ok) {
    // PT2 (D408): YouTube's quota answer (403 with reason quotaExceeded or uploadLimitExceeded) is its own code, so the
    // chain can fall back to the unit-sum quota model and wait for the next day instead of retrying.
    // YM5: the reason rides along (e.youtubeReason), so an added channel's own upload limit pauses only that channel.
    if (res.quota) throw Object.assign(new UploadError('quota-exceeded', 'YouTube says the upload quota for today is used up'), { youtubeReason: res.quota });
    throw new UploadError('upload-init-failed', `HTTP ${res.status} starting the resumable session`);
  }
  const loc = res.location;
  if (!loc) throw new UploadError('upload-init-failed', 'no session URL in the response');
  return loc;
}

/** Reads one byte range of a file into a Buffer. */
function readRange(file, start, end) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    createReadStream(file, { start, end: end - 1 })
      .on('data', (c) => chunks.push(c))
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });
}

/** Asks Google how many bytes of a resumable session it already has (for resuming after a drop).
 *  Returns a byte count, or { resource } when the session already finished (the answer to the last chunk was lost):
 *  Google answers a progress query on a completed session with the video resource (UNVERIFIED against real Google).
 *  404/410 = the session is gone (expired): code 'upload-session-gone'; any other failure is transient and keeps the session. */
async function queryProgress(fetchImpl, sessionUrl, totalBytes, net = {}) {
  const res = await timedFetch(fetchImpl, sessionUrl, { method: 'PUT', headers: { 'Content-Range': `bytes */${totalBytes}` } }, net.requestMs ?? REQUEST_MS, { outer: net.outer,
    read: async (r) => {
      const out = { ok: r.ok, status: r.status, range: r.status === 308 ? r.headers.get('range') : null, resource: null };
      if (r.ok && r.status !== 308) { try { out.resource = await r.json(); } catch { /* no body */ } }
      return out;
    } });
  if (res.status === 308) {
    const range = res.range; // "bytes=0-12345" = bytes 0..12345 received
    const m = range ? /bytes=0-(\d+)/.exec(range) : null;
    return m ? Number(m[1]) + 1 : 0;
  }
  if (res.ok) return { resource: res.resource }; // already complete
  if (res.status === 404 || res.status === 410) throw new UploadError('upload-session-gone', `HTTP ${res.status}: the upload session no longer exists`);
  throw new UploadError('upload-resume-query-failed', `HTTP ${res.status} checking upload progress`);
}

/** After a chunk was aborted at its deadline: asks Google whether the session finished anyway (the last byte may have
 *  arrived just before the abort). Finished = its resource; otherwise (or unknown) stop with 'slot-passed-mid' and keep
 *  the session, so the next pass checks it again and drops it if it is still unfinished. */
async function afterDeadline(fetchImpl, sessionUrl, totalBytes, net = {}) {
  let p = null;
  try { p = await queryProgress(fetchImpl, sessionUrl, totalBytes, net); } catch { /* unknown: checked again on the next pass */ }
  if (p && typeof p === 'object') return p.resource;
  throw new UploadError('slot-passed-mid', 'the upload did not finish in time before the planned public time; stopped so it does not go public at once');
}

/** Uploads the whole file in chunks, resuming from the last acknowledged byte on a dropped connection.
 *  Returns the finished video resource (parsed JSON) once Google responds 200/201.
 *  guard (scheduled uploads only): { deadline (ms, on the nowMs clock), nowMs, fallbackBps, timer? }. timer: { set(fn, ms),
 *  clear(handle) } for the deadline's timer (default setTimeout/clearTimeout; a test fires it by order, D539). Every chunk request is
 *  aborted at the deadline, so no byte is sent after it: Google gets the final byte before the deadline or never. The
 *  final chunk only starts when its estimated transfer time (slowest chunk measured in this run, else fallbackBps) fits. */
async function uploadChunks(fetchImpl, sessionUrl, filePath, totalBytes, chunkSize, startOffset = 0, beforeChunk = null, guard = null, net = {}) {
  if (typeof startOffset === 'object') return startOffset.resource; // the session had already finished
  let offset = startOffset;
  let attempt = 0;
  let slowestBps = null; // bytes per second of the slowest accepted chunk in this run
  while (offset < totalBytes) {
    if (beforeChunk) await beforeChunk({ offset, total: totalBytes }); // progress for the task bar; throws to stop (a stream started); the session stays valid for a later resume
    const end = Math.min(offset + chunkSize, totalBytes);
    let stop = null; let timer = null;
    if (guard) {
      const left = guard.deadline - guard.nowMs();
      const needMs = end === totalBytes ? ((end - offset) / (slowestBps ?? guard.fallbackBps)) * 1000 : 0;
      if (left <= 0 || needMs > left) throw new UploadError('slot-passed-mid', 'the rest of the upload might not arrive before the planned public time; stopped so it does not go public at once');
      stop = new AbortController();
      // setTimeout takes at most 2^31-1 ms (about 24.8 days); a longer delay would fire after 1 ms. No chunk request
      // lasts that long, so a deadline further away needs no timer (the checks above still use the real deadline).
      if (left <= MAX_TIMER_MS) timer = (guard.timer?.set ?? setTimeout)(() => stop.abort(), left);
    }
    let res;
    const started = performance.now();
    try {
      const body = await readRange(filePath, offset, end);
      // Fourth Codex review (D409): the chunk's deadline grows with its size (floor speed from data), never a fixed time.
      const chunkMs = net.chunkRequestMs ?? chunkTimeoutMs(end - offset, net.floorBps ?? FALLBACK_BPS, slowestBps);
      res = await timedFetch(fetchImpl, sessionUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(body.length), 'Content-Range': `bytes ${offset}-${end - 1}/${totalBytes}` },
        body,
      }, chunkMs, { outer: net.outer, guard: stop?.signal ?? null,
        read: async (r) => { const out = { ok: r.ok, status: r.status, resource: null }; if (r.ok && r.status !== 308) out.resource = await r.json(); return out; } });
    } catch (e) {
      if (stop?.signal.aborted) return afterDeadline(fetchImpl, sessionUrl, totalBytes, net);
      if (e?.code === 'request-timeout' && !net.outer?.aborted) {
        // A chunk past its own deadline: ask Google how far it got. Measured progress = resume from there, no try used;
        // none (or unknown) = the item waits for this pass (the session is kept, no attempt).
        let p = null;
        try { p = await queryProgress(fetchImpl, sessionUrl, totalBytes, net); } catch { /* unknown */ }
        if (p && typeof p === 'object') return p.resource;
        if (typeof p === 'number' && p > offset) { offset = p; continue; }
        throw e;
      }
      // A stopped pass: the item fails for this pass (the session is kept).
      if (e?.code === 'request-timeout') throw e;
      attempt++;
      if (attempt > MAX_RETRIES) throw new UploadError('upload-failed', `network error after ${MAX_RETRIES} retries: ${e?.message ?? e}`);
      await sleep(Math.min(1000 * 2 ** attempt, 30000));
      const p = await queryProgress(fetchImpl, sessionUrl, totalBytes, net); // resume from Google's own count, not our guess
      if (typeof p === 'object') return p.resource;
      offset = p;
      continue;
    } finally {
      if (timer !== null) (guard?.timer?.clear ?? clearTimeout)(timer); // the request is over (answered or failed): no abort after this
    }
    if (res.status === 308) { // chunk accepted, more to send
      const bps = (end - offset) / Math.max((performance.now() - started) / 1000, 0.001);
      slowestBps = slowestBps === null ? bps : Math.min(slowestBps, bps);
      offset = end; attempt = 0; continue;
    }
    if (res.ok) return res.resource; // 200/201: upload complete (its body was read inside the deadline)
    if (res.status >= 500 || res.status === 0) {
      attempt++;
      if (attempt > MAX_RETRIES) throw new UploadError('upload-failed', `HTTP ${res.status} after ${MAX_RETRIES} retries`);
      await sleep(Math.min(1000 * 2 ** attempt, 30000));
      const p = await queryProgress(fetchImpl, sessionUrl, totalBytes, net);
      if (typeof p === 'object') return p.resource;
      offset = p;
      continue;
    }
    throw new UploadError('upload-failed', `HTTP ${res.status} (not retryable)`);
  }
  throw new UploadError('upload-failed', 'loop ended without a finished response'); // unreachable in practice
}

/** Best-effort cover upload. Returns true on success, false on any failure (never throws: not fatal). */
async function setThumbnail(fetchImpl, accessToken, videoId, coverPath, net = {}) {
  try {
    const bytes = statSync(coverPath).size;
    const body = await readRange(coverPath, 0, bytes);
    return await timedFetch(fetchImpl, THUMBNAIL_URL(videoId), { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'image/jpeg', 'Content-Length': String(bytes) }, body }, net.requestMs ?? REQUEST_MS, { outer: net.outer, read: (r) => r.ok });
  } catch { return false; }
}

// C1 (user 2026-11-24: "burned in and uploaded" for the long video): captions.insert, multipart (metadata + the .srt).
// Needs the youtube.force-ssl permission (oauth.mjs CAPTIONS_SCOPE; UNVERIFIED against real Google). Quota: quota.json
// captionUnits, reserved by the caller before this request.
const CAPTIONS_URL = 'https://www.googleapis.com/upload/youtube/v3/captions?uploadType=multipart&part=snippet';
/** The track's language tag and the name viewers see in the player's CC menu. Manglish is mostly English words with
 *  Malayalam ones mixed in (agent choice 2026-11-24; UNVERIFIED as the best tag for it). */
export const CAPTION_TRACK = Object.freeze({ language: 'en', name: 'Captions' });

/** Uploads one .srt as a caption track of videoId. -> { id } or throws UploadError: 'captions-not-permitted' (401/403
 *  without a quota reason: sign in again and allow managing the account), 'quota-exceeded', 'captions-failed'. */
export async function uploadCaptions({ videoId, accessToken, srtPath, fetchImpl, requestMs = REQUEST_MS, signal = null }) {
  const f = fetchImpl ?? fetch;
  const srt = readFileSync(srtPath);
  const boundary = `ujwalam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const meta = JSON.stringify({ snippet: { videoId, language: CAPTION_TRACK.language, name: CAPTION_TRACK.name, isDraft: false } });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    srt, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r = await timedFetch(f, CAPTIONS_URL, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}`, 'Content-Length': String(body.length) }, body },
    requestMs, { outer: signal, read: async (res) => ({ status: res.status, json: await res.json().catch(() => null) }) });
  if (r.status >= 200 && r.status < 300 && typeof r.json?.id === 'string') return { id: r.json.id };
  const reasons = (r.json?.error?.errors ?? []).map((e) => e?.reason);
  if (reasons.includes('quotaExceeded') || reasons.includes('dailyLimitExceeded')) throw new UploadError('quota-exceeded', 'YouTube quota used up; the captions were not sent');
  if (r.status === 401 || r.status === 403) throw new UploadError('captions-not-permitted', 'sign in again and allow Ujwalam to manage your YouTube account to send captions');
  throw new UploadError('captions-failed', `captions upload answered ${r.status}`);
}

// D443 T4: rewrite the text of a scheduled video. videos.list part=snippet,status (1 unit) then videos.update part=snippet
// (50 units, quota.json updateUnits; UNVERIFIED against real Google). videos.update REPLACES the whole snippet, so the caller
// reads it first, keeps every writable field and changes only title, description and tags.
const VIDEO_SNIPPET_URL = (videoId) => `https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${encodeURIComponent(videoId)}`;
const VIDEO_UPDATE_URL = 'https://www.googleapis.com/youtube/v3/videos?part=snippet';
/** The snippet fields videos.update accepts back; the rest of a read snippet (publishedAt, channelId, thumbnails, ...) is read only. */
export const WRITABLE_SNIPPET = Object.freeze(['title', 'description', 'tags', 'categoryId', 'defaultLanguage', 'defaultAudioLanguage']);
// definite = YouTube answered 4xx (not 408/429): nothing was written. A timeout, a dropped connection or a 5xx may have applied it.
const quotaOrDenied = (r, what) => Object.assign(quotaOrDenied0(r, what), { definite: r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429 });
const quotaOrDenied0 = (r, what) => {
  const reasons = (r.json?.error?.errors ?? []).map((e) => e?.reason);
  if (reasons.includes('quotaExceeded') || reasons.includes('dailyLimitExceeded')) return new UploadError('quota-exceeded', 'YouTube quota used up; nothing more is sent');
  if (r.status === 401 || r.status === 403) return new UploadError('update-not-permitted', 'sign in again and allow Ujwalam to manage your YouTube account');
  return new UploadError(`${what}-failed`, `${what} answered ${r.status}`);
};
/** -> { found, snippet, privacyStatus, publishAt } (snippet complete as YouTube sent it) or throws UploadError. */
export async function getVideoSnippet({ videoId, accessToken, fetchImpl, requestMs = REQUEST_MS, signal = null }) {
  const r = await timedFetch(fetchImpl ?? fetch, VIDEO_SNIPPET_URL(videoId), { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
    requestMs, { outer: signal, read: async (res) => ({ status: res.status, json: await res.json().catch(() => null) }) });
  if (r.status < 200 || r.status >= 300) throw quotaOrDenied(r, 'read');
  const it = r.json?.items?.[0];
  if (!it) return { found: false, snippet: null, privacyStatus: null, publishAt: null, status: null };
  return { found: true, snippet: it.snippet ?? null, privacyStatus: it.status?.privacyStatus ?? null, publishAt: it.status?.publishAt ?? null, status: it.status ?? null };
}

// Hold (2026-11-26): take a private video off its schedule. videos.update part=status (50 units, same updateUnits as the
// snippet update) REPLACES the whole status part: a writable field left out goes back to its default, and publishAt left
// out means "no scheduled publish time" (the video stays private). So the read status is carried over field by field,
// privacyStatus is forced to 'private' and publishAt is left out. UNVERIFIED against real Google: that omitting publishAt
// clears the schedule (the API reference says publishAt "can only be set if the privacy status of the video is private"
// and that update overwrites the part's mutable values; null is not sent, as a null value is not documented to clear it).
const VIDEO_STATUS_UPDATE_URL = 'https://www.googleapis.com/youtube/v3/videos?part=status';
export const WRITABLE_STATUS = Object.freeze(['embeddable', 'license', 'publicStatsViewable', 'selfDeclaredMadeForKids', 'containsSyntheticMedia']);
/** Sends status { privacyStatus: 'private', carried writable fields } with no publishAt. -> { ok: true } or throws UploadError. */
export async function clearVideoSchedule({ videoId, status, accessToken, fetchImpl, requestMs = REQUEST_MS, signal = null, publishAt = null }) {
  const body = { privacyStatus: 'private' };
  // unhold (2026-11-26): the same update with a publishAt puts the private video back on a schedule (verified live: the
  // hold's update without publishAt left the video private with no publish time)
  if (typeof publishAt === 'string') body.publishAt = publishAt;
  for (const k of WRITABLE_STATUS) if (status?.[k] !== undefined) body[k] = status[k];
  const text = JSON.stringify({ id: videoId, status: body });
  const r = await timedFetch(fetchImpl ?? fetch, VIDEO_STATUS_UPDATE_URL, { method: 'PUT', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, body: text },
    requestMs, { outer: signal, read: async (res) => ({ status: res.status, json: await res.json().catch(() => null) }) });
  if (r.status >= 200 && r.status < 300) return { ok: true };
  throw quotaOrDenied(r, 'update');
}
/** Sends `snippet` (writable fields only, whole) for videoId. -> { ok: true } or throws UploadError. */
export async function updateVideoSnippet({ videoId, snippet, accessToken, fetchImpl, requestMs = REQUEST_MS, signal = null }) {
  const body = {};
  for (const k of WRITABLE_SNIPPET) if (snippet?.[k] !== undefined) body[k] = snippet[k];
  if (typeof body.title !== 'string' || !body.title || typeof body.categoryId !== 'string') throw new UploadError('bad-snippet', 'a title and a category are required; nothing was sent');
  const text = JSON.stringify({ id: videoId, snippet: body });
  const r = await timedFetch(fetchImpl ?? fetch, VIDEO_UPDATE_URL, { method: 'PUT', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' }, body: text },
    requestMs, { outer: signal, read: async (res) => ({ status: res.status, json: await res.json().catch(() => null) }) });
  if (r.status >= 200 && r.status < 300) return { ok: true };
  throw quotaOrDenied(r, 'update');
}

/** true when uploads.json marks the package's clips-folder file superseded (clip_publish.py supersede_uploads); null
 *  when the list exists but cannot be read (the caller waits and tries again, never sends blind); else false. */
export function supersededSource(dataDir, source) {
  if (typeof source?.file !== 'string') return false;
  let doc;
  try { doc = JSON.parse(readFileSync(path.join(dataDir, 'clips', 'uploads.json'), 'utf8')); } catch (e) { return e?.code === 'ENOENT' ? false : null; }
  if (!Array.isArray(doc?.files)) return null;
  const want = path.resolve(source.file).toLowerCase();
  return doc.files.some((r) => r && typeof r.file === 'string' && path.resolve(r.file).toLowerCase() === want && r.supersededBy !== undefined);
}

/** True when source.file (the clips-folder video a package came from) still exists and its bytes differ from source.sha256. */
export async function sourceReplaced(source) {
  const file = typeof source?.file === 'string' && path.isAbsolute(source.file) ? source.file : null;
  if (!file || typeof source.sha256 !== 'string') return false;
  let st; try { st = lstatSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  return (await sha256File(file)) !== source.sha256;
}

/**
 * Uploads one approved post package. opts: { post, sha256, videoPath, coverPath?, accessToken, ledger,
 *   outputsStatus: async () => { sinks }, fetchImpl?, chunkSize?, now? }
 * `post` is the full post.json object (status/target/sha256 already re-checked by the caller against the
 * ledger before calling this -- see services/posting/cli.mjs `youtube upload`).
 */
export async function uploadVideo(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date().toISOString());
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK;
  // Third Codex review (D409): request deadlines, and the caller's stop signal (the schedule-lock hold's cap).
  // Fourth Codex review: floorBps (fallbackKbps from data/posting/schedule.json) sizes each chunk's own deadline.
  const net = { requestMs: opts.requestMs, chunkRequestMs: opts.chunkRequestMs, outer: opts.signal ?? null, floorBps: opts.fallbackBps ?? FALLBACK_BPS };

  // D409 (second Codex review, 2026-11-21): no code path sends a video without a publish time. Refused before anything
  // is read or sent, whoever the caller is.
  if (typeof opts.publishAt !== 'string' || !opts.publishAt) throw new UploadError('publish-at-required', 'every upload needs a checked publish time; nothing was sent');
  if (opts.post.status !== 'approved') throw new UploadError('not-approved', 'only approved packages can be uploaded');
  if (opts.post.source?.sha256 !== opts.sha256) throw new UploadError('video-changed', 'the video changed since it was approved');
  // BD7c: the clips-folder file this package was made from now holds other bytes (a BeatDrop retake or new captions
  // replaced it in place): the newer version gets its own package; this one is never sent. A moved or deleted source
  // (tidy, post-delete-uploaded) is not a newer version and does not stop the upload.
  if (await sourceReplaced(opts.post.source)) throw new UploadError('superseded', 'the clip was made again; the newer version is posted instead; nothing was sent');
  if (!checkLimits(opts.post, opts.limits).ok) throw new UploadError('over-limit', 'the post is over a platform limit');
  if ((opts.post.unresolved ?? []).length) throw new UploadError('unresolved-placeholders', 'unresolved template placeholders remain');
  // D414: a montage with an NCS track is never sent without its credit in the description (fail closed)
  const mg = creditMissing(opts.post, Number.isFinite(opts.provenanceSince) ? opts.provenanceSince : null);
  if (mg === 'music-credit-missing') throw new UploadError(mg, 'the montage song credit is missing from the description; nothing was sent');
  if (mg) throw new UploadError(mg, "the package's music was never checked; package it again; nothing was sent");
  const existing = opts.ledger.get(opts.sha256, opts.post.target);
  if (existing?.status === 'uploaded') throw new UploadError('already-uploaded', `already uploaded as ${existing.videoId}`);

  const live = await opts.outputsStatus();
  if (isStreamLive(live)) throw new UploadError('stream-active', 'a stream sink is active; uploads never compete with a live stream');

  const bytes = statSync(opts.videoPath).size;
  const publishAt = opts.publishAt;
  const metadata = uploadMetadata(opts.post, { publishAt });
  // post-schedule (D310 proposed): the publish time must still be minLeadMs ahead when a session starts or resumes, and
  // marginMs ahead before every chunk, so an upload never finishes with a passed time (YouTube would publish at once).
  const nowMs = opts.nowMs ?? (() => Date.now());
  const ahead = (iso, need) => iso === null || Date.parse(iso) - nowMs() >= need;
  // opts.sessions ({ get(sha), set(sha, url, publishAt), publishAtOf?(sha) }) keeps the resumable session across a stop
  // or restart (D300): a known session is asked how many bytes Google has and continues from there; a dead one (expired)
  // starts a new session. The session's own publish time is saved with it: it is what Google will apply, never a guess.
  let sessionUrl = opts.sessions?.get(opts.sha256) ?? null;
  let sent = sessionUrl ? (opts.sessions?.publishAtOf?.(opts.sha256) ?? null) : null;
  let offset = 0;
  if (sessionUrl) {
    // Only a vanished session starts a new one. Any other failure keeps it: a second session could upload the video twice.
    try { offset = await queryProgress(fetchImpl, sessionUrl, bytes, net); } catch (e) { if (e?.code !== 'upload-session-gone') throw e; sessionUrl = null; offset = 0; }
    // An unfinished session whose publish time differs from the slot (e.g. started before scheduling was switched on) or
    // is now too close is dropped: Google never turns an unfinished resumable upload into a video (UNVERIFIED against
    // real Google), so this cannot post twice. A FINISHED session is recorded with the time it really carried.
    if (sessionUrl && typeof offset !== 'object' && (sent !== publishAt || !ahead(sent, opts.minLeadMs ?? 0))) {
      sessionUrl = null; offset = 0; opts.sessions?.set(opts.sha256, null, null);
    }
  }
  if (!sessionUrl) {
    // D409: every NEW session (the first, or a restart after an expired one) is preceded by the caller's check (a fresh
    // channel read and the 60-min rule, inside its schedule lock). It throws to stop; the lead check below runs after it.
    if (typeof opts.beforeNewSession === 'function') await opts.beforeNewSession(publishAt);
    if (!ahead(publishAt, opts.minLeadMs ?? 0)) throw new UploadError('slot-passed', 'the planned public time is too close to start this upload');
    sessionUrl = await initiateSession(fetchImpl, opts.accessToken, metadata, bytes, net);
    sent = publishAt;
    opts.sessions?.set(opts.sha256, sessionUrl, sent);
  }
  // The caller's hook (live pause, Stop all, task-bar progress) runs first and gets { offset, total }; then the slot check.
  const beforeChunk = async (progress) => {
    if (opts.beforeChunk) await opts.beforeChunk(progress);
    if (!ahead(sent, opts.marginMs ?? 0)) throw new UploadError('slot-passed-mid', 'the planned public time came too close during the upload; stopped so it does not go public at once');
  };
  // A scheduled session's chunks must end opts.chunkDeadlineMs before its time (aborted otherwise; see uploadChunks).
  // FALLBACK_BPS only applies when a caller passes no setting (auto-chain always passes data/posting/schedule.json's).
  const guard = sent === null ? null : { deadline: Date.parse(sent) - (opts.chunkDeadlineMs ?? 0), nowMs, fallbackBps: opts.fallbackBps ?? FALLBACK_BPS, timer: opts.deadlineTimer ?? null };
  const resource = await uploadChunks(fetchImpl, sessionUrl, opts.videoPath, bytes, chunkSize, offset, beforeChunk, guard, net);
  const videoId = resource?.id;
  if (typeof videoId !== 'string' || !videoId) throw new UploadError('upload-failed', 'no video id in the finished response');

  // Ledger + post.json first, before the thumbnail step: a crash after this point can never upload twice.
  const at = now();
  if (existing) opts.ledger.setStatus(opts.sha256, opts.post.target, 'uploaded', at);
  else opts.ledger.put({ sha256: opts.sha256, target: opts.post.target, status: 'uploaded', dir: opts.post.$dir ?? null, clipId: opts.post.source?.clipId, createdAt: at, updatedAt: at });
  if (typeof opts.recordUploaded === 'function') await opts.recordUploaded({ videoId, at });

  let thumbnailOk = null;
  if (opts.coverPath) thumbnailOk = await setThumbnail(fetchImpl, opts.accessToken, videoId, opts.coverPath, net);

  // publishAt = the time this video was really sent with (the session's), which may differ from opts.publishAt.
  return { videoId, thumbnailOk, uploadStatus: typeof resource?.status?.uploadStatus === 'string' ? resource.status.uploadStatus : null, publishAt: sent };
}

/**
 * Uploads one post package by id. D409: its only caller is the auto-post chain's gated send (auto-chain.mjs sendGated);
 * the studio's Upload button and `cli.mjs youtube upload` queue the clip for it instead.
 * opts: { id, store (createPostStore), auth (createYoutubeAuth), outputsStatus, publishAt (required), fetchImpl?, limits?, now? }
 * Persists the video id in the ledger entry (so the status check can find it later). Throws UploadError.
 */
export async function uploadPost(opts) {
  const { id, store, auth } = opts;
  if (typeof opts.publishAt !== 'string' || !opts.publishAt) throw new UploadError('publish-at-required', 'every upload needs a checked publish time; nothing was sent');
  const dir = store.dir(id);
  if (!dir) throw new UploadError('unknown-post', `unknown post id ${id}`);
  const post = JSON.parse(readFileSync(path.join(dir, 'post.json'), 'utf8'));
  const video = store.media(id, 'video');
  if (!video) throw new UploadError('video-missing', 'the video file is missing or was tampered with');
  const cover = store.media(id, 'cover');
  const sha256 = post.source.sha256;
  // BD7c: a package made before a BeatDrop retake is never sent once uploads.json marks its clip superseded
  const sup = typeof store.dataDir === 'string' ? supersededSource(store.dataDir, post.source) : false;
  if (sup === true) throw new UploadError('superseded', 'the clip was made again; the newer version is posted instead; nothing was sent');
  if (sup === null) throw new UploadError('uploads-unreadable', 'the finished-video list could not be read; tried again later; nothing was sent');
  const accessToken = await auth.accessToken();
  const r = await uploadVideo({
    post, sha256, videoPath: video.file, coverPath: cover?.file, accessToken,
    ledger: store.ledger, limits: opts.limits ?? loadLimits(), provenanceSince: readProvenanceSince(store.dataDir), outputsStatus: opts.outputsStatus, fetchImpl: opts.fetchImpl, now: opts.now, sessions: opts.sessions, publishAt: opts.publishAt, minLeadMs: opts.minLeadMs, marginMs: opts.marginMs, chunkDeadlineMs: opts.chunkDeadlineMs, deadlineTimer: opts.deadlineTimer, fallbackBps: opts.fallbackBps, nowMs: opts.nowMs, beforeChunk: opts.beforeChunk, beforeNewSession: opts.beforeNewSession, chunkSize: opts.chunkSize, signal: opts.signal, requestMs: opts.requestMs, chunkRequestMs: opts.chunkRequestMs,
    recordUploaded: async ({ videoId }) => { store.ledger.annotate(sha256, post.target, { videoId }); },
  });
  // LL2 (D338): a "posted" label row in the local learning store when the store knows the data folder. Never fails the upload.
  if (typeof store.dataDir === 'string') {
    try {
      createLearningStore({ dataDir: store.dataDir }).add({ action: 'posted', source: 'posting', session: post.source?.run ?? 'unknown-run',
        ref: { post: id, target: post.target, clipId: post.source?.clipId ?? null, kind: post.source?.kind ?? null, platform: 'youtube' } });
    } catch { /* label rows are best effort */ }
  }
  return { ...r, hasCover: !!cover };
}

/** GET videos.list for one video. Returns { found, uploadStatus, processingStatus, privacyStatus, failureReason, rejectionReason }.
 *  UNVERIFIED: videos.list may need a broader scope than youtube.upload; a 401/403 is reported as 'status-not-permitted'. */
export async function checkUploadStatus({ videoId, accessToken, fetchImpl, requestMs = REQUEST_MS, signal = null }) {
  const f = fetchImpl ?? fetch;
  // Fourth Codex review (D409): the request and the read of its body share one deadline (timedFetch).
  const res = await timedFetch(f, VIDEOS_URL(videoId), { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }, requestMs, { outer: signal,
    read: async (r) => ({ ok: r.ok, status: r.status, json: r.ok ? await r.json() : null }) });
  if (res.status === 401 || res.status === 403) throw new UploadError('status-not-permitted', `HTTP ${res.status}: the sign-in scope may not allow reading video status`);
  if (!res.ok) throw new UploadError('status-check-failed', `HTTP ${res.status} reading the video status`);
  const j = res.json;
  const item = Array.isArray(j?.items) ? j.items[0] : null;
  if (!item) return { found: false, uploadStatus: null, processingStatus: null, privacyStatus: null, failureReason: null, rejectionReason: null };
  const str = (v) => (typeof v === 'string' ? v : null);
  return {
    found: true, uploadStatus: str(item.status?.uploadStatus), processingStatus: str(item.processingDetails?.processingStatus),
    privacyStatus: str(item.status?.privacyStatus), failureReason: str(item.status?.failureReason ?? item.processingDetails?.processingFailureReason), rejectionReason: str(item.status?.rejectionReason),
    publishAt: str(item.status?.publishAt), // D530 post proof: the time a private video goes public
  };
}

/** Status check for an uploaded post (by id): reads the video id from the ledger, asks YouTube. */
export async function checkPostStatus({ id, store, auth, fetchImpl }) {
  const post = store.get(id);
  if (!post) throw new UploadError('unknown-post', `unknown post id ${id}`);
  if (post.status !== 'uploaded' || !post.videoId) throw new UploadError('not-uploaded', 'this post has not been uploaded from here');
  return { videoId: post.videoId, ...(await checkUploadStatus({ videoId: post.videoId, accessToken: await auth.accessToken(), fetchImpl })) };
}
