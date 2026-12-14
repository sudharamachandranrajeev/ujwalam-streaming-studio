// SPDX-License-Identifier: GPL-3.0-or-later
// D530 post proof (user 2026-12-13: "check if posts has went through and what else is left to post"). Every post marked
// done is asked about on its platform, read only, and the answer is kept in <data>/posting/post-proof.json:
//   YouTube   videos.list part=status,processingDetails by id (youtube.mjs checkUploadStatus; 1 quota unit, metered by the
//             chain's quota-day budget) -> uploadStatus, privacyStatus, publishAt
//   Instagram Graph GET /<media-id>?fields=id,permalink,media_product_type,timestamp with the saved sign-in -> it exists
//             (permalink) or Graph error 100 / HTTP 404 (no such post)
// Nothing is posted, changed or deleted here. The chain runs proofPass on its idle cadence (PROOF_EVERY_MS), never while a
// stream is live or starting (the caller's fail-closed live check, asked again before every request), at most
// PROOF_PER_PASS reads per platform. A post never checked goes first, then the longest unchecked. A confirmed post is read
// again once a day while it is under CONFIRM_DAYS old; a missing or unclear one once an hour; nothing older than
// PROOF_DAYS is read. A newly missing post and a newly failed post each give one task-bar notice that says what to do.
//   readProof(dataDir) / writeProof(dataDir, proof)
//   proofDue({ ytItems, igItems, proof, nowMs })             -> [{ key, platform, id, ref }] (pure, in check order)
//   youtubeVerdict(status) / instagramVerdict(result|error)  -> { state, code, why, ... } (pure)
//   checkInstagramMedia({ fetchImpl, endpoints, cfg, token, mediaId }) -> { found, permalink, productType, timestamp }
//   proofPass({ dataDir, ytItems, igItems, ytCheck, igCheck, blocked, nowMs, log, writeTask }) -> { checked, missing, ... }
//   PROOF_TEXT / proofText(entry, platform)                  -> "Not on Instagram: <why>" and friends
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { graphBase, graphRequest } from './instagram.mjs';

export const PROOF_FILE = path.join('posting', 'post-proof.json');
export const PROOF_EVERY_MS = 30 * 60 * 1000;
export const PROOF_PER_PASS = 5;
export const PROOF_DAYS = 30;
export const CONFIRM_DAYS = 7;
const MIN = 60 * 1000; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
/** A Reel or upload younger than this is not asked about yet (the platform may still be finishing it). */
export const SETTLE_MS = 10 * MIN;
const RECHECK = Object.freeze({ confirmed: DAY, missing: DAY, pending: HOUR, unknown: HOUR });
const MEDIA_ID = /^\d{1,30}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;
const PLATFORM_TEXT = Object.freeze({ youtube: 'YouTube', instagram: 'Instagram' });
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const iso = (t) => new Date(t).toISOString();
const isPlain = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const clean = (s, n = 120) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/https?:\/\/\S+/g, '').trim().slice(0, n) : '');

export function readProof(dataDir) {
  try { const j = JSON.parse(readFileSync(path.join(dataDir, PROOF_FILE), 'utf8')); if (isPlain(j) && isPlain(j.items)) return { version: 1, items: j.items, announced: isPlain(j.announced) ? j.announced : {} }; } catch { /* none yet */ }
  return { version: 1, items: {}, announced: {} };
}
export function writeProof(dataDir, proof) {
  const f = path.join(dataDir, PROOF_FILE);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(`${f}.tmp`, JSON.stringify(proof));
  renameSync(`${f}.tmp`, f);
}

/** When a done post went out: YouTube = when the upload finished; Instagram = postedAt. */
const ytPostedAt = (i) => ms(i.doneAt) ?? ms(i.updatedAt);
/** Every done post that can be asked about: [{ key, platform, id, ref, postedAt }]. */
export function proofCandidates({ ytItems = [], igItems = [] }) {
  const out = [];
  for (const i of ytItems) if (i?.state === 'done' && typeof i.videoId === 'string' && VIDEO_ID.test(i.videoId) && ytPostedAt(i) !== null) out.push({ key: `yt:${i.id}`, platform: 'youtube', id: i.id, ref: i.videoId, postedAt: ytPostedAt(i), item: i });
  for (const i of igItems) if (i?.state === 'done' && MEDIA_ID.test(String(i.mediaId ?? '')) && ms(i.postedAt) !== null) out.push({ key: `ig:${i.id}`, platform: 'instagram', id: i.id, ref: String(i.mediaId), postedAt: ms(i.postedAt), item: i });
  return out;
}
/** The posts to ask about now, in order (never checked first, then the longest unchecked). Pure. */
export function proofDue({ ytItems = [], igItems = [], proof = { items: {} }, nowMs }) {
  const due = [];
  for (const c of proofCandidates({ ytItems, igItems })) {
    const age = nowMs - c.postedAt;
    if (age < SETTLE_MS || age > PROOF_DAYS * DAY) continue;
    const e = proof.items?.[c.key];
    if (e && e.ref === c.ref) {
      if (e.state === 'confirmed' && age > CONFIRM_DAYS * DAY) continue; // proven, and old: not read again
      const last = ms(e.checkedAt) ?? 0;
      if (nowMs - last < (RECHECK[e.state] ?? HOUR)) continue;
      due.push({ ...c, last });
    } else due.push({ ...c, last: -1 });
  }
  return due.sort((a, b) => a.last - b.last || a.postedAt - b.postedAt).map(({ item, last, ...c }) => c);
}

/** YouTube's answer in plain words. confirmed | pending | missing. Pure. */
export function youtubeVerdict(s) {
  if (!s || s.found === false) return { state: 'missing', code: 'not-found', why: 'YouTube has no video with this id (it was deleted, or YouTube removed it)' };
  const reason = clean(s.rejectionReason || s.failureReason || '', 60);
  if (s.uploadStatus === 'rejected') return { state: 'missing', code: 'rejected', why: `YouTube rejected it${reason ? ` (${reason})` : ''}` };
  if (s.uploadStatus === 'failed') return { state: 'missing', code: 'failed', why: `the upload failed on YouTube${reason ? ` (${reason})` : ''}` };
  if (s.uploadStatus === 'deleted') return { state: 'missing', code: 'deleted', why: 'it was deleted on YouTube' };
  const extra = { privacy: typeof s.privacyStatus === 'string' ? s.privacyStatus : null, publishAt: typeof s.publishAt === 'string' ? s.publishAt : null };
  if (s.uploadStatus === 'uploaded') return { state: 'pending', code: 'processing', why: 'YouTube is still processing it', ...extra };
  if (s.uploadStatus === 'processed') return { state: 'confirmed', code: 'ok', why: extra.privacy === 'public' ? 'public on YouTube' : extra.publishAt ? 'on YouTube, private until its time' : 'on YouTube, private', ...extra };
  return { state: 'unknown', code: 'unclear', why: 'YouTube gave no clear status', ...extra };
}
/** Instagram's answer (or its error) in plain words. A refusal of the sign-in is 'stop' (nothing more is asked). Pure. */
export function instagramVerdict(r) {
  if (r instanceof Error || (r && typeof r.code === 'string' && !('found' in r))) {
    const e = r;
    if (e.status === 404 || e.metaCode === 100) return { state: 'missing', code: 'not-found', why: 'Instagram has no post with this id (it was deleted, or Instagram removed it)' };
    if (['reauth-needed', 'not-permitted', 'rate-limited'].includes(e.code)) return { state: 'stop', code: e.code, why: e.code === 'rate-limited' ? 'Instagram asked to slow down' : 'connect Instagram again to check posts' };
    return { state: 'unknown', code: String(e.code ?? 'error').slice(0, 40), why: 'Instagram could not be asked (it is checked again later)' };
  }
  if (r?.found) return { state: 'confirmed', code: 'ok', why: 'on Instagram', url: typeof r.permalink === 'string' && /^https:\/\/www\.instagram\.com\//.test(r.permalink) ? r.permalink.slice(0, 200) : null };
  return { state: 'missing', code: 'not-found', why: 'Instagram has no post with this id (it was deleted, or Instagram removed it)' };
}

/** Read-only Graph read of one published media. Throws InstagramError (status / metaCode kept) on a refusal. */
export async function checkInstagramMedia({ fetchImpl = fetch, endpoints, cfg, token, mediaId }) {
  if (!MEDIA_ID.test(String(mediaId))) return { found: false, permalink: null, productType: null, timestamp: null };
  const j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, cfg)}/${mediaId}`, { params: { fields: 'id,permalink,media_product_type,timestamp', access_token: token } });
  return { found: typeof j?.id === 'string' && j.id === String(mediaId), permalink: typeof j?.permalink === 'string' ? j.permalink : null,
    productType: typeof j?.media_product_type === 'string' ? j.media_product_type : null, timestamp: typeof j?.timestamp === 'string' ? j.timestamp : null };
}

/** "Not on Instagram: <why>" for a missing post, "On YouTube: public" for a confirmed one, '' when never checked. */
export function proofText(e, platform) {
  if (!e) return '';
  const name = PLATFORM_TEXT[platform] ?? platform;
  if (e.state === 'missing') return `Not on ${name}: ${e.why}`;
  if (e.state === 'confirmed') return `Checked: ${e.why}`;
  if (e.state === 'pending') return `Not confirmed yet: ${e.why}`;
  return `Not confirmed yet: ${e.why}`;
}

/** Task-bar words (one notice per batch): what happened and what to do. */
export const NOTICE_WHAT_TO_DO = Object.freeze({
  missing: 'What to do: open More > Scheduled posts. Rows marked "Not on ..." say why; press Retry to post it again.',
  failed: 'What to do: open More > Scheduled posts, read the reason on the failed rows, then press Retry (or Try again).',
});

/**
 * One pass: asks about the due posts, saves each answer, and gives one notice for posts newly found missing and one for
 * posts newly failed. opts: { dataDir, ytItems, igItems, ytCheck?: async (candidate) -> status | null (null = not asked:
 * no sign-in or quota), igCheck?: async (mediaId) -> result (throws on refusal), blocked: async () -> truthy while live,
 * nowMs, log?, writeTask? (task file writer), perPass? }. -> { checked, confirmed, missing, stopped }
 */
export async function proofPass({ dataDir, ytItems = [], igItems = [], ytCheck = null, igCheck = null, blocked = async () => null, nowMs, log = () => {}, writeTask = null, perPass = PROOF_PER_PASS }) {
  const proof = readProof(dataDir);
  const res = { checked: 0, confirmed: 0, missing: 0, stopped: null };
  if (await blocked()) return { ...res, stopped: 'live', newMissing: 0, newFailed: 0 }; // on air: nothing at all
  const due = proofDue({ ytItems, igItems, proof, nowMs });
  const take = { youtube: ytCheck ? due.filter((d) => d.platform === 'youtube').slice(0, perPass) : [], instagram: igCheck ? due.filter((d) => d.platform === 'instagram').slice(0, perPass) : [] };
  const fresh = [];
  for (const platform of ['youtube', 'instagram']) {
    for (const c of take[platform]) {
      if (await blocked()) { res.stopped = 'live'; break; }
      let v;
      if (platform === 'youtube') {
        let s; try { s = await ytCheck(c); } catch (e) { s = { error: e }; }
        if (s === null) break; // no sign-in or no quota today: asked again on a later pass
        v = s?.error ? { state: 'unknown', code: String(s.error?.code ?? 'error').slice(0, 40), why: 'YouTube could not be asked (it is checked again later)' } : youtubeVerdict(s);
      } else {
        let r; try { r = await igCheck(c.ref); } catch (e) { r = e; }
        v = instagramVerdict(r);
        if (v.state === 'stop') { res.stopped = v.code; log(`posting: post check: Instagram not asked (${v.why})`); break; }
      }
      // "not there" counts only once the same sign-in has proven it can see a post on this platform (one confirmed post):
      // Graph error 100 and an empty videos.list also come from a missing permission, and Retry posts the Reel again.
      if (v.state === 'missing' && !Object.values(proof.items).some((x) => x?.platform === platform && x.state === 'confirmed')) {
        v = { state: 'unknown', code: 'unproven', why: `${PLATFORM_TEXT[platform]} did not show it, and no other post could be read yet to rule out a sign-in problem` };
      }
      const before = proof.items[c.key];
      proof.items[c.key] = { platform, id: c.id, ref: c.ref, ...v, checkedAt: iso(nowMs), firstMissingAt: v.state === 'missing' ? (before?.state === 'missing' ? before.firstMissingAt : iso(nowMs)) : null };
      res.checked++;
      if (v.state === 'confirmed') res.confirmed++;
      if (v.state === 'missing') { res.missing++; if (before?.state !== 'missing') fresh.push(c); }
    }
  }
  // newly failed jobs on either queue (one notice per new batch; each failure is announced once)
  const failedNow = [...ytItems.filter((i) => i?.state === 'failed').map((i) => `yt:${i.id}`), ...igItems.filter((i) => i?.state === 'failed').map((i) => `ig:${i.id}`)];
  const newFailed = failedNow.filter((k) => !proof.announced[`failed:${k}`]);
  const newMissing = fresh.filter((c) => !proof.announced[`missing:${c.key}`]);
  for (const k of newFailed) proof.announced[`failed:${k}`] = iso(nowMs);
  for (const c of newMissing) proof.announced[`missing:${c.key}`] = iso(nowMs);
  // keep the announced list to what still exists (failed jobs and checked posts)
  const live = new Set([...failedNow.map((k) => `failed:${k}`), ...Object.keys(proof.items).map((k) => `missing:${k}`)]);
  for (const k of Object.keys(proof.announced)) if (!live.has(k)) delete proof.announced[k];
  try { writeProof(dataDir, proof); } catch (e) { log(`posting: post check: could not save the answers (${String(e?.code ?? 'error').slice(0, 40)})`); }
  if (res.checked) log(`posting: checked ${res.checked} post(s) on their platform: ${res.confirmed} confirmed${res.missing ? `, ${res.missing} not there` : ''}`);
  if (writeTask && newMissing.length) {
    const names = [...new Set(newMissing.map((c) => PLATFORM_TEXT[c.platform]))].join(' and ');
    writeTask({ id: `post-proof-missing-${nowMs}`, kind: 'upload', title: `Not on ${names}: ${newMissing.length} post${newMissing.length === 1 ? '' : 's'}`, state: 'failed', startedAt: nowMs, updatedAt: nowMs, note: NOTICE_WHAT_TO_DO.missing });
  }
  if (writeTask && newFailed.length) {
    writeTask({ id: `post-proof-failed-${nowMs}`, kind: 'upload', title: `${newFailed.length} post${newFailed.length === 1 ? '' : 's'} failed`, state: 'failed', startedAt: nowMs, updatedAt: nowMs, note: NOTICE_WHAT_TO_DO.failed });
  }
  return { ...res, newMissing: newMissing.length, newFailed: newFailed.length };
}

/**
 * Retry for a post its platform says is not there (the "Not on ..." row). Instagram: the job waits again, due now, so the
 * chain posts the Reel once more (its old media id is kept as repostOf). YouTube: the post is asked about again at the
 * next check (a new upload is the user's call from the Posts view). Only a post whose last answer was "missing" and
 * whose queue entry still holds that same id. -> { ok, action: 'reposting' | 'recheck' } or { error }.
 */
export function retryMissing(dataDir, key, { nowMs = Date.now(), igQueue, ytQueue } = {}) {
  if (typeof key !== 'string' || !/^(yt|ig):[A-Za-z0-9._:-]{1,64}$/.test(key)) return { error: 'bad-params' };
  const proof = readProof(dataDir);
  const e = proof.items[key];
  if (e?.state !== 'missing') return { error: 'not-missing' };
  const id = key.slice(3);
  if (key.startsWith('ig:')) {
    const it = igQueue?.get(id);
    if (!it || it.state !== 'done' || String(it.mediaId ?? '') !== e.ref) return { error: 'not-missing' };
    igQueue.patch(id, { state: 'waiting', dueAt: iso(nowMs), nextAt: null, attempts: 0, reason: null, mediaId: null, postedAt: null, containerId: null, containerSince: null, repostOf: e.ref });
    delete proof.items[key];
    writeProof(dataDir, proof);
    return { ok: true, action: 'reposting' };
  }
  const it = ytQueue?.get(id);
  if (!it || it.state !== 'done' || it.videoId !== e.ref) return { error: 'not-missing' };
  proof.items[key] = { ...e, checkedAt: iso(0) };
  writeProof(dataDir, proof);
  return { ok: true, action: 'recheck' };
}
