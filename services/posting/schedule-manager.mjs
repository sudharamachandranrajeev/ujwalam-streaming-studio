// SPDX-License-Identifier: GPL-3.0-or-later
// Scheduling manager (SM1-SM4, plan docs/plan/2026-11-25-scheduling-manager.md): one flat list of every scheduled post for
// the studio's scheduling manager window, read from the same files the Settings card used (the upload queue, the saved
// channel times and the Instagram queue). No posting logic of its own; moving, removing and retrying use the existing
// routes. Node stdlib only.
//   scheduleManagerView(dataDir, { posts, nowMs, brief, channel }) -> { error, source, channelReadAt, counts, nextAt, channels, rows }
//   Row: { key, id, channel, channelText, platform, target, targetText, kind, title, state, stateText, reasonText, at, movable,
//          removable, retryable, postable, postText }
//   state: waiting | uploading | scheduled | held | failed | channel   (Instagram: waiting | posting | failed)
//   SM5 (YM6): `channel` is the local id of the YouTube channel the row goes to ('main', 'ch-...'; '' = not given to a
//   channel yet, and every Instagram row); channelText is its label. `channels` lists the channels ([{ id, label }]);
//   opts.channel ('' = all) keeps only that channel's rows (counts and nextAt follow the filter).
//   Instagram winners: every row has igScore (the clip's 48 h Instagram score or null); nextWeekToYoutube lists the
//   Reels the daily run would send to YouTube now ([{ id, title, score, rank }], a preview; nothing is recorded; the
//   name is kept from the weekly run, S1 D475).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { IG_DB_NAME, dailyWinners, igScores, openIgStore } from '../analytics/instagram.mjs';
import { QUEUE_NAME, createUploadQueue, reasonText, shownPublishAt } from './auto-chain.mjs';
import { schedulePreview } from './auto-settings.mjs';
import { createStoryPoster } from './stories.mjs';
import { createInstagramQueue, IG_QUEUE_NAME, igReasonText, readIgNextTries } from './instagram-queue.mjs';
import { MAIN, accountOf, channelLabel, readAccounts } from './accounts.mjs';
import { proofText, readProof } from './post-proof.mjs';
import { LEDGER_NAME, createLedger, postId } from './index.mjs';

export const TARGET_TEXT = Object.freeze({ 'youtube-shorts': 'YouTube Shorts', 'youtube-video': 'YouTube video', 'instagram-reels': 'Instagram Reels' });
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const clean = (s, n = 140) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n) : '');

const YT_STATE = Object.freeze({ queued: 'waiting', uploading: 'uploading', done: 'scheduled', failed: 'failed' });
const YT_TEXT = Object.freeze({ waiting: 'Waiting to upload', uploading: 'Uploading to YouTube', scheduled: 'Uploaded, goes public at its time', failed: 'Failed', held: 'Held for Instagram test' });
const IG_STATE = Object.freeze({ waiting: 'waiting', posting: 'posting', failed: 'failed' });
const IG_TEXT = Object.freeze({ waiting: 'Waiting to post', posting: 'Posting now', failed: 'Not posted' });
// 2026-12-08 (user: "don't know if it's uploaded and posted or don't know if it has problems"): a failed Instagram job
// whose post copy is gone can never be sent; the row says so in plain words, with where the clip is on YouTube, and
// offers Remove instead of a Retry that would fail the same way.
const IG_GONE = new Set(['unknown-post', 'package-missing']);
const GONE_TEXT = 'Not on Instagram. Its post copy was deleted by an old clean-up bug (fixed in 1.0.8), so it cannot be sent. Click Remove to take it off this list';
function youtubeText(e) {
  if (!e) return '';
  if (e.status === 'uploaded' && typeof e.videoId === 'string') return 'On YouTube: uploaded';
  if (e.status === 'uploaded') return 'On YouTube: marked uploaded';
  return 'Not on YouTube';
}

export function scheduleManagerView(dataDir, { posts = [], nowMs = Date.now(), brief = false, channel = '', winnersPerDay } = {}) {
  const pv = schedulePreview(dataDir, { nowMs, count: 0 });
  let accounts; try { accounts = readAccounts(dataDir).accounts; } catch { accounts = [{ id: MAIN, label: 'Main channel' }]; }
  const chText = (id) => (id === '' ? '' : channelLabel(accounts, id));
  const byId = new Map(posts.map((p) => [p.id, p]));
  const rows = [];
  const queue = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs);
  for (const i of queue.items()) {
    // hold.mjs: an uploaded video taken off its schedule (private, no publish time) is listed as held, without a time
    const state = i.state === 'done' && typeof i.heldAt === 'string' ? 'held' : YT_STATE[i.state];
    if (!state) continue; // removed items are not listed
    const at = shownPublishAt(i);
    if (state === 'scheduled' && !(ms(at) > nowMs)) continue; // already public: history, not a schedule
    const p = byId.get(i.id);
    const reason = state === 'failed' || state === 'waiting' ? reasonText(i.reason) : state === 'held' ? reasonText('held-instagram-test') : null;
    const ch = accountOf(i) ?? '';
    rows.push({
      key: `yt:${i.id}`, id: i.id, channel: ch, channelText: ch === '' ? channelLabel(accounts, null) : chText(ch), platform: 'youtube', target: p?.target === 'youtube-video' ? 'youtube-video' : 'youtube-shorts',
      kind: clean(p?.kind, 40), title: clean(p?.title) || clean(p?.clipId) || 'Clip', state, stateText: YT_TEXT[state],
      reasonText: reason ? clean(reason, 200) : '', at: at ?? null,
      movable: i.state === 'queued' && !i.session && typeof at === 'string', removable: i.state === 'queued' || i.state === 'failed',
      retryable: i.state === 'failed', postable: i.state === 'queued', postText: 'Upload now',
    });
  }
  let igQueue = null;
  try { igQueue = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME)); } catch { igQueue = null; }
  const igItems = igQueue ? igQueue.items() : [];
  let ledgerById = new Map();
  if (igItems.some((i) => IG_STATE[i.state] === 'failed')) {
    try { ledgerById = new Map(createLedger(path.join(dataDir, 'posting', LEDGER_NAME)).list().filter((e) => typeof e?.sha256 === 'string' && typeof e?.target === 'string').map((e) => [postId(e), e])); } catch { ledgerById = new Map(); }
  }
  // D530 (user 2026-12-13: "never show a past time as the planned time"): a waiting Reel's time is its real next try
  // (the queue played forward: one post at a time, the gap, the day's count), so the list sorts by it; a post being sent
  // now shows now.
  const tries = igItems.some((i) => i.state === 'waiting') ? readIgNextTries(dataDir, { nowMs }) : new Map();
  const nowIso = new Date(nowMs).toISOString();
  for (const i of igItems) {
    const state = IG_STATE[i.state];
    if (!state) continue; // done or dropped
    const p = byId.get(i.id);
    const gone = state === 'failed' && !p && IG_GONE.has(i.reason); // a post copy made again (repackage-missing) can be retried
    const e = state === 'failed' ? ledgerById.get(i.id) : null;
    const why = gone ? GONE_TEXT : i.reason ? igReasonText(i.reason) : '';
    const yt = youtubeText(e);
    const nt = state === 'waiting' ? tries.get(i.id) ?? null : null;
    const behind = nt !== null && ms(i.dueAt) !== null && nt.at > ms(i.dueAt); // its planned time has passed or will
    const next = behind ? 'Behind the plan: it goes out in its turn, the oldest first' : '';
    const text = [next, why, yt].filter(Boolean).join('. ');
    rows.push({
      key: `ig:${i.id}`, id: i.id, channel: '', channelText: '', platform: 'instagram', target: 'instagram-reels', kind: clean(p?.kind, 40),
      title: clean(p?.title) || clean(p?.clipId) || clean(e?.clipId) || 'Clip', state, stateText: nt?.afterCurrent ? 'Next try: after the current post' : behind ? 'Next try' : IG_TEXT[state],
      reasonText: clean(text, 300), at: state === 'posting' ? nowIso : nt ? new Date(nt.at).toISOString() : state === 'waiting' ? null : i.dueAt ?? null, dueAt: i.dueAt ?? null,
      movable: false, removable: state === 'waiting' || state === 'failed', retryable: state === 'failed' && !gone, postable: state === 'waiting', postText: 'Post now',
      retryText: i.reason === 'media-processing-failed' ? 'Try again' : 'Retry',
    });
  }
  // D530 post proof: a post marked done that its platform says is not there is listed as failed, with why and Retry
  // (Instagram: posted again; YouTube: checked again, since a new upload is the user's call from the Posts view).
  const proof = readProof(dataDir);
  const ytById = new Map(queue.items().map((i) => [i.id, i]));
  const igById = new Map(igItems.map((i) => [i.id, i]));
  for (const [key, e] of Object.entries(proof.items)) {
    if (e?.state !== 'missing') continue;
    const yt = key.startsWith('yt:'); const id = key.slice(3);
    const it = yt ? ytById.get(id) : igById.get(id);
    if (!it || it.state !== 'done' || (yt ? it.videoId : String(it.mediaId ?? '')) !== e.ref) continue; // posted again since, or gone
    const p = byId.get(id);
    const ch = yt ? accountOf(it) ?? '' : '';
    rows.push({ key: `proof:${key}`, id, channel: ch, channelText: ch === '' ? '' : chText(ch), platform: yt ? 'youtube' : 'instagram', target: yt ? (p?.target === 'youtube-video' ? 'youtube-video' : 'youtube-shorts') : 'instagram-reels',
      kind: clean(p?.kind, 40), title: clean(p?.title) || clean(p?.clipId) || 'Clip', state: 'failed', stateText: yt ? 'Not on YouTube' : 'Not on Instagram',
      reasonText: clean(`${proofText(e, yt ? 'youtube' : 'instagram')}. Checked ${String(e.checkedAt ?? '').slice(0, 16).replace('T', ' ')} UTC`, 300), at: (yt ? it.sentPublishAt ?? it.doneAt : it.postedAt) ?? null,
      movable: false, removable: false, retryable: true, postable: false, postText: '', retryText: yt ? 'Check again' : 'Retry', proofKey: key });
  }
  for (const c of pv.channel) {
    rows.push({ key: `ch:${c}`, id: '', channel: MAIN, channelText: chText(MAIN), platform: 'youtube', target: 'youtube-video', kind: '', title: 'Already scheduled on your channel', state: 'channel',
      stateText: 'On the channel', reasonText: '', at: c, movable: false, removable: false, retryable: false, postable: false, postText: '' });
  }
  // Instagram winners (2026-11-26): the 48 h Instagram score of each row's clip, and the Reels the next daily run would
  // send to YouTube (a preview, nothing recorded; daily since S1, D475). Read only; no store yet = no scores.
  let nextWeek = [];
  if (existsSync(path.join(dataDir, IG_DB_NAME))) {
    let s = null;
    try {
      s = openIgStore(path.join(dataDir, IG_DB_NAME));
      const scores = igScores(s);
      for (const r of rows) r.igScore = Object.hasOwn(scores, r.id) ? scores[r.id] : null;
      nextWeek = dailyWinners({ dataDir, posts, nowMs, perDay: winnersPerDay, dryRun: true, store: s }).winners
        .map((w) => ({ id: w.postId, title: clean(w.title) || clean(w.clipId) || 'Clip', score: w.score, rank: w.rank }));
    } catch { nextWeek = []; } finally { s?.close(); }
  }
  for (const r of rows) if (!Object.hasOwn(r, 'igScore')) r.igScore = null;
  if (typeof channel === 'string' && channel) { const keep = rows.filter((r) => r.channel === channel); rows.length = 0; rows.push(...keep); }
  const times = rows.filter((r) => r.state !== 'failed').map((r) => ms(r.at)).filter((t) => t !== null && t > nowMs).sort((a, b) => a - b);
  const count = (s) => rows.filter((r) => r.state === s).length;
  const out = {
    error: pv.error, source: pv.source, channelReadAt: pv.channelReadAt,
    counts: { total: rows.length, waiting: count('waiting'), uploading: count('uploading'), scheduled: count('scheduled'), failed: count('failed'), channel: count('channel'), posting: count('posting'), held: count('held') },
    nextAt: times.length ? new Date(times[0]).toISOString() : null,
    channels: accounts.map((a) => ({ id: a.id, label: a.label })),
    nextWeekToYoutube: nextWeek,
    stories: (() => { try { return createStoryPoster({ dataDir }).summary(); } catch { return null; } })(),
  };
  if (!brief) out.rows = rows;
  return out;
}
