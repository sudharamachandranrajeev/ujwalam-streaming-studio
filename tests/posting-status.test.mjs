// SPDX-License-Identifier: GPL-3.0-or-later
// D540 Posting status (user 2026-12-15: run the scheduling when Ujwalam did not): the status builder (next times, held
// reasons, the last channel read, the YouTube source, Instagram pacing, the closed line) on a fixed clock; the split of a
// page-cap read from a bad answer; the revived stuck Reel shown as waiting; "YouTube gets" in saveRulesEdit; Schedule now
// (fill) and Retry failed, in the chain's helpers and through the routes. Temp data dirs, fake host, no network.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QUEUE_NAME, RESUMABLE_SESSION_MS, RETRY_SKIP_TEXT, RUN_NOW_NAME, createPostChain, createUploadQueue, fillWaiting, reasonText, requestRunNow, requestScheduleNow,
  retryFailedUploads, scheduleNowCooldown } from '../services/posting/auto-chain.mjs';
import { IG_DB_NAME, openIgStore } from '../services/analytics/instagram.mjs';
import { userRulesFile } from '../services/posting/auto-post.mjs';
import { readAutoPostSettings, readRulesEditor, saveAutoPostSettings, saveRulesEdit } from '../services/posting/auto-settings.mjs';
import { IG_QUEUE_NAME, IG_REVIVED_TEXT, createInstagramQueue, igJobReasonText, igReasonText, retryFailedInstagram } from '../services/posting/instagram-queue.mjs';
import { closedLine, instagramStatus, postingStatus, youtubeStatus } from '../services/posting/posting-status.mjs';
import { BAD_ANSWER, readChannelSchedule } from '../services/posting/schedule-read.mjs';
import { DEFAULT_SCHEDULE, loadScheduleConfig } from '../services/posting/schedule.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createFlags } from '../services/flags/index.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MIN = 60e3; const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-15T12:00:00Z');
const TZ = 'UTC';
const iso = (t) => new Date(t).toISOString();
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-pstatus-')); tmp.push(d); mkdirSync(path.join(d, 'posting'), { recursive: true }); return d; };
const ytQueue = (d, at = NOW) => createUploadQueue(path.join(d, 'posting', QUEUE_NAME), () => at);
const igQueue = (d, at = NOW) => createInstagramQueue(path.join(d, 'posting', IG_QUEUE_NAME), () => at);
const IG_CFG = { pacing: { postsPerDayMin: 2, postsPerDayMax: 2, minGapMinutes: 60, windowStart: '09:00', windowEnd: '23:00', timeZone: TZ } };

describe('D540 reason split: a page-cap read and a bad answer have their own codes and words', () => {
  test('a malformed answer throws the bad-answer code with its message; only the page cap says raise maxPages', async () => {
    const cfg = loadScheduleConfig(DEFAULT_SCHEDULE);
    const fetchImpl = async (u) => {
      const p = new URL(u).pathname;
      const body = p.endsWith('/channels') ? { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] } : p.endsWith('/playlistItems') ? { nextPageToken: 'x' } : {};
      return { ok: true, status: 200, json: async () => body };
    };
    await assert.rejects(readChannelSchedule({ accessToken: 'x', fetchImpl, nowMs: NOW, cfg }), (e) => e.code === BAD_ANSWER && /no playlist items list/.test(e.message));
    assert.equal(BAD_ANSWER, 'schedule-read-bad-answer');
    assert.match(reasonText('schedule-read-incomplete'), /raise maxPages/);
    assert.doesNotMatch(reasonText('schedule-read-bad-answer'), /maxPages/);
    assert.match(reasonText('schedule-read-bad-answer'), /incomplete or late/);
  });
});

describe('D540 status builder (fixed clock, files only)', () => {
  test('YouTube: the next public time; held clips say why; the last read says its real result', () => {
    const d = mk();
    const q = ytQueue(d, NOW - 10 * MIN);
    q.add('a'); q.patch('a', { publishAt: iso(NOW + 2 * HOUR) });
    q.add('b'); q.patch('b', { reason: 'schedule-read-bad-answer', nextAt: iso(NOW + 5 * MIN) });
    q.setLastReadOf('main', { ok: false, code: 'schedule-read-bad-answer', detail: 'the channel answer was incomplete (video details missing)' });
    let y = youtubeStatus(d, { nowMs: NOW, timeZone: TZ });
    assert.equal(y.nextText, 'Next YouTube post: today 14:00'); assert.equal(y.line, y.nextText);
    assert.equal(y.heldText, "Held: YouTube's answer about the scheduled posts was incomplete or late; tried again in a few minutes");
    assert.equal(y.readText, "Channel last read today 11:50: YouTube's answer was incomplete or late; tried again in a few minutes (the channel answer was incomplete (video details missing))");
    assert.equal(y.readOk, false); assert.doesNotMatch(y.readText, /maxPages/);
    assert.equal(y.sourceText, 'YouTube gets: every approved clip');
    // no public time at all: the line is the held reason; a page-cap read says raise maxPages
    q.patch('a', { state: 'removed', publishAt: null });
    q.setLastReadOf('main', { ok: false, code: 'schedule-read-incomplete', detail: 'stopped after 200 pages (10000 uploads) with more uploads left' });
    y = youtubeStatus(d, { nowMs: NOW, timeZone: TZ });
    assert.equal(y.line, y.heldText);
    assert.match(y.readText, /stopped at the page limit .* raise maxPages .*stopped after 200 pages/);
    // a good read
    q.setLastReadOf('main', { ok: true, code: null, detail: null, scanned: 40, count: 3 });
    assert.equal(youtubeStatus(d, { nowMs: NOW, timeZone: TZ }).readText, 'Channel last read today 11:50: fine, 40 uploads checked');
  });

  test('held counts only clips with no public time yet or whose wait is still ahead (an old reason on a due slot is not held)', () => {
    const d = mk();
    const q = ytQueue(d);
    q.add('due'); q.patch('due', { publishAt: iso(NOW + 2 * HOUR), reason: 'schedule-read-failed', nextAt: null });
    q.add('past'); q.patch('past', { publishAt: iso(NOW + 3 * HOUR), reason: 'schedule-read-failed', nextAt: iso(NOW - MIN) });
    assert.equal(youtubeStatus(d, { nowMs: NOW, timeZone: TZ }).heldText, '', 'slots with a reason left over are not held');
    q.patch('past', { nextAt: iso(NOW + 5 * MIN) });
    assert.match(youtubeStatus(d, { nowMs: NOW, timeZone: TZ }).heldText, /^Held: /, 'a wait still ahead is held');
    q.add('none'); q.patch('none', { reason: 'not-signed-in' });
    assert.match(youtubeStatus(d, { nowMs: NOW, timeZone: TZ }).heldText, /\(2 clips\)$/, 'no public time yet: held');
  });

  test('YouTube source: Instagram winners with its count a day; nothing waiting is said plainly', () => {
    const d = mk();
    const y = youtubeStatus(d, { nowMs: NOW, timeZone: TZ, rules: { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 3 } });
    assert.equal(y.sourceText, 'YouTube gets: Instagram winners, 3 a day; next pick at the next check');
    assert.equal(y.line, 'Nothing waiting for YouTube'); assert.equal(y.readText, 'Channel not read yet');
  });

  test('Instagram: the next post comes the gap after the last one; Today X of Y and the counts', () => {
    const d = mk();
    const q = igQueue(d);
    q.add('done1', iso(NOW - 2 * HOUR)); q.patch('done1', { state: 'done', postedAt: iso(NOW - 20 * MIN) });
    q.add('w1', iso(NOW - HOUR));
    q.add('w2', iso(NOW + 3 * HOUR)); q.patch('w2', { attempts: 1, reason: 'graph-transient' });
    q.add('f1', iso(NOW - 5 * HOUR)); q.patch('f1', { state: 'failed', reason: 'graph-transient' });
    const s = instagramStatus(d, { nowMs: NOW, timeZone: TZ, cfg: IG_CFG, seed: 0 });
    assert.equal(s.nextAt, iso(NOW + 40 * MIN));
    assert.equal(s.line, 'Next Instagram post: today 12:40 (60 min after the last post)');
    // w1 was due an hour ago; w2 (due at 15:00) waits for tomorrow, as today's two are then used: both behind the plan
    assert.equal(s.todayText, 'Today 1 of 2 · 2 waiting · 2 behind plan · 1 will retry');
    assert.equal(s.failed, 1);
  });

  test("Instagram: today's count reached moves the next post to another day and says so; off says off", () => {
    const d = mk();
    const q = igQueue(d);
    q.add('d1', iso(NOW - 4 * HOUR)); q.patch('d1', { state: 'done', postedAt: iso(NOW - 3 * HOUR) });
    q.add('d2', iso(NOW - 3 * HOUR)); q.patch('d2', { state: 'done', postedAt: iso(NOW - 2 * HOUR) });
    q.add('w1', iso(NOW - HOUR));
    const s = instagramStatus(d, { nowMs: NOW, timeZone: TZ, cfg: IG_CFG, seed: 0 });
    assert.match(s.line, /^Next Instagram post: tomorrow \d\d:\d\d \(today's 2 posts are done \(daily limit reached\)\)$/);
    assert.match(s.todayText, /^Today 2 of 2 · 1 waiting/);
    assert.equal(instagramStatus(d, { nowMs: NOW, timeZone: TZ, igOn: false }).line, 'Instagram posting is off');
  });

  test('a revived stuck Reel reads as waiting for its fresh upload, not as failing now', () => {
    const job = { state: 'waiting', revived: true, reason: 'container-stuck' };
    assert.equal(igJobReasonText(job), IG_REVIVED_TEXT);
    assert.equal(igJobReasonText({ ...job, revived: false }), igReasonText('container-stuck'));
    assert.equal(igJobReasonText({ ...job, state: 'failed' }), igReasonText('container-stuck'));
  });

  test('the closed line: only after a long close (from studio-exits.jsonl; an update swap is not a close)', () => {
    const d = mk();
    mkdirSync(path.join(d, 'logs'), { recursive: true });
    const exits = path.join(d, 'logs', 'studio-exits.jsonl');
    const start = NOW - 10 * MIN;
    writeFileSync(exits, `${JSON.stringify({ at: iso(start - 9 * HOUR - 30 * MIN), code: 0 })}\nnot json\n${JSON.stringify({ at: iso(start - MIN), code: 0, swap: true })}\n`);
    assert.equal(closedLine(d, { startedAt: start, nowMs: NOW, timeZone: TZ }),
      'Posting pauses while Ujwalam is closed. It was closed for 9 h 30 min (today 02:20 to today 11:50): uploads and Instagram posts waited until it opened again.');
    writeFileSync(exits, `${JSON.stringify({ at: iso(start - 20 * MIN), code: 0 })}\n`);
    assert.equal(closedLine(d, { startedAt: start, nowMs: NOW, timeZone: TZ }), '', 'a short close says nothing');
    assert.equal(postingStatus(mk(), { nowMs: NOW, timeZone: TZ, startedAt: start }).closedText, '', 'no exit log: nothing');
  });
});

describe('D540 YouTube gets (saveRulesEdit)', () => {
  const RULES = { version: '0.2.0', autoUpload: true, maxUploadsPerDay: 6, rules: [{ id: 'all-shorts', target: 'youtube-shorts', minScore: 0, kinds: ['short'], maxPerDay: 6 }] };
  test('a source-only edit changes only the source and the winners count; bad values are refused and write nothing', () => {
    const d = mk();
    writeFileSync(userRulesFile(d), JSON.stringify(RULES));
    assert.equal(readRulesEditor(d).youtubeSource, 'clips', 'the default stays what the file says');
    const before = readFileSync(userRulesFile(d), 'utf8');
    assert.equal(saveRulesEdit(d, { youtubeSource: 'everything' }).ok, false);
    assert.equal(saveRulesEdit(d, { youtubeWinnersPerDay: 0 }).ok, false);
    assert.equal(saveRulesEdit(d, {}).ok, false);
    assert.equal(readFileSync(userRulesFile(d), 'utf8'), before);
    const r = saveRulesEdit(d, { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 3 });
    assert.equal(r.ok, true); assert.equal(r.rules.youtubeSource, 'instagram-winners'); assert.equal(r.rules.youtubeWinnersPerDay, 3);
    const now = JSON.parse(readFileSync(userRulesFile(d), 'utf8'));
    assert.deepEqual(now, { ...RULES, youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 3 });
    // a card save that writes a new rules file keeps the choice
    const card = { autoUpload: true, kinds: ['short'], minScore: 0, maxPerDay: 6 };
    assert.equal(saveAutoPostSettings(d, { card, resetRules: true }).ok, true);
    assert.equal(JSON.parse(readFileSync(userRulesFile(d), 'utf8')).youtubeSource, 'instagram-winners');
  });

  test('a source-only save with no rules file of the user writes the card defaults plus the source (the card stays in charge)', () => {
    const d = mk();
    assert.equal(readAutoPostSettings(d).exists, false);
    const r = saveRulesEdit(d, { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 2 });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const s = readAutoPostSettings(d);
    assert.equal(s.exists, true); assert.equal(s.custom, false, 'not "your own rules"'); assert.equal(s.error, null);
    const doc = JSON.parse(readFileSync(userRulesFile(d), 'utf8'));
    assert.deepEqual([doc.youtubeSource, doc.youtubeWinnersPerDay], ['instagram-winners', 2]);
    assert.match(doc.$comment, /Written by Settings > Posting & growth > Auto-post/, 'the card\'s own file, not the shipped template');
  });
});

describe('D540 Schedule now and Retry failed (chain helpers)', () => {
  test('fill makes only the read, sign-in and busy waits due; caps and the quota day still hold', () => {
    const d = mk();
    const q = ytQueue(d);
    const later = iso(NOW + HOUR);
    for (const [id, reason] of [['r', 'schedule-read-failed'], ['s', 'not-signed-in'], ['c', 'daily-cap-reached'], ['k', 'quota-day-used']]) { q.add(id); q.patch(id, { reason, nextAt: later }); }
    assert.equal(fillWaiting(q, NOW), 2);
    assert.equal(q.get('r').nextAt, null); assert.equal(q.get('s').nextAt, null);
    assert.equal(q.get('c').nextAt, later); assert.equal(q.get('k').nextAt, later);
  });

  test('a fill request is kept by a plain one after it, and the chain makes the waits due on its next tick', async () => {
    const d = mk(); // every flag off: the pass itself does nothing, the fill comes first
    requestRunNow(d, NOW, { fill: true }); requestRunNow(d, NOW);
    assert.equal(JSON.parse(readFileSync(path.join(d, 'posting', RUN_NOW_NAME), 'utf8')).fill, true);
    const q = ytQueue(d);
    q.add('r'); q.patch('r', { reason: 'schedule-read-bad-answer', nextAt: iso(NOW + HOUR) });
    const chain = createPostChain({ dataDir: d, now: () => NOW, scanFolder: false, tickEveryMs: 10 * MIN });
    await chain.tick({ sinks: [] });
    assert.equal(ytQueue(d).get('r').nextAt, null);
  });

  test('fill never ends a wait YouTube or the stream set: quota, channel limit, live, caps and backoff stay', () => {
    const d = mk();
    const q = ytQueue(d);
    const later = iso(NOW + HOUR);
    const kept = ['quota-exceeded', 'channel-upload-limit', 'stream-live', 'daily-cap-reached', 'quota-day-used', 'upload-failed', 'http-503'];
    for (const reason of kept) { q.add(reason); q.patch(reason, { reason, nextAt: later, attempts: reason.startsWith('u') || reason.startsWith('h') ? 2 : 0 }); }
    assert.equal(fillWaiting(q, NOW), 0);
    for (const reason of kept) assert.equal(q.get(reason).nextAt, later, reason);
  });

  test('Schedule now at most once in 5 minutes, and not within 5 minutes of a channel read; nothing written when refused', () => {
    const d = mk();
    assert.equal(scheduleNowCooldown(d, NOW), null);
    assert.equal(requestScheduleNow(d, NOW), null);
    const runNow = path.join(d, 'posting', RUN_NOW_NAME);
    assert.equal(JSON.parse(readFileSync(runNow, 'utf8')).fill, true);
    rmSync(runNow);
    const again = requestScheduleNow(d, NOW + 2 * MIN);
    assert.equal(again.code, 'schedule-now-cooldown'); assert.equal(again.untilMs, NOW + 5 * MIN);
    assert.equal(again.text, 'Schedule now was asked 2 min ago; it works again in a few minutes.');
    assert.equal(existsSync(runNow), false, 'a refused ask writes no request');
    assert.equal(requestScheduleNow(d, NOW + 5 * MIN), null, 'allowed again after 5 minutes');
    // a channel read a minute ago (the pass would only read again)
    const e = mk();
    ytQueue(e, NOW - MIN).setLastReadOf('main', { ok: false, code: 'schedule-read-failed', detail: null });
    assert.match(requestScheduleNow(e, NOW).text, /^The channel was read less than 5 minutes ago/);
    assert.equal(requestScheduleNow(e, NOW + 3 * MIN).code, 'schedule-now-cooldown');
    assert.equal(requestScheduleNow(e, NOW + 4 * MIN), null, '5 minutes after the read');
  });

  test('Retry failed queues what can work again and leaves what needs a fix first; a second click retries nothing', () => {
    const d = mk();
    const q = ytQueue(d);
    q.add('ok'); q.patch('ok', { state: 'failed', reason: 'request-timeout', attempts: 5 });
    q.add('fix'); q.patch('fix', { state: 'failed', reason: 'video-missing' });
    assert.deepEqual(retryFailedUploads(d, NOW), { retried: 1, skipped: 1, why: { 'needs-fix': 1 } });
    assert.equal(q.get('ok').state, 'queued'); assert.equal(q.get('ok').attempts, 0); assert.equal(q.get('fix').state, 'failed');
    assert.deepEqual(retryFailedUploads(d, NOW), { retried: 0, skipped: 1, why: { 'needs-fix': 1 } }, 'idempotent');
  });

  test('Retry failed in winners mode retries only Instagram winners; the others say why', () => {
    const d = mk();
    mkdirSync(path.join(d, 'analytics'), { recursive: true });
    const s = openIgStore(path.join(d, IG_DB_NAME));
    try { s.promote({ postId: 'win', mediaId: 'm1', week: '2026-12-14', promotedAt: iso(NOW - HOUR), score: 1, rank: 1 }); } finally { s.close(); }
    const q = ytQueue(d);
    for (const id of ['win', 'other']) { q.add(id); q.patch(id, { state: 'failed', reason: 'request-timeout' }); }
    const rules = { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 1 };
    assert.deepEqual(retryFailedUploads(d, NOW, { rules }), { retried: 1, skipped: 1, why: { 'not-winner': 1 } });
    assert.equal(q.get('win').state, 'queued'); assert.equal(q.get('other').state, 'failed');
    assert.equal(RETRY_SKIP_TEXT['not-winner'], 'not an Instagram winner');
    assert.deepEqual(retryFailedUploads(d, NOW, { rules }), { retried: 0, skipped: 1, why: { 'not-winner': 1 } }, 'idempotent');
    // every clip mode: both would go
    assert.equal(retryFailedUploads(d, NOW, { rules: { youtubeSource: 'clips' } }).retried, 1);
  });

  test('Retry failed leaves an upload whose session is older than a week (it may have finished on YouTube)', () => {
    const d = mk();
    const old = ytQueue(d, NOW - RESUMABLE_SESSION_MS - MIN);
    old.add('old'); old.patch('old', { state: 'failed', reason: 'request-timeout', session: 'https://example.invalid/s1' });
    const fresh = ytQueue(d, NOW - HOUR);
    fresh.add('new'); fresh.patch('new', { state: 'failed', reason: 'request-timeout', session: 'https://example.invalid/s2' });
    fresh.add('none'); fresh.patch('none', { state: 'failed', reason: 'request-timeout' });
    const r = retryFailedUploads(d, NOW);
    assert.deepEqual(r, { retried: 2, skipped: 1, why: { 'too-old': 1 } });
    assert.equal(ytQueue(d).get('old').state, 'failed');
    assert.equal(RETRY_SKIP_TEXT['too-old'], 'upload too old to resume safely; use Retry on that row after checking the channel');
  });

  test('Instagram Retry failed keeps the container id and a future time; a past time gets the next pacing slot, not now', () => {
    const d = mk();
    const ig = igQueue(d);
    ig.add('posted', iso(NOW - HOUR)); ig.patch('posted', { state: 'done', postedAt: iso(NOW - 10 * MIN) });
    ig.add('a', iso(NOW - HOUR)); ig.patch('a', { state: 'failed', reason: 'graph-transient', attempts: 5, containerId: 'c1' });
    ig.add('f', iso(NOW + 3 * HOUR)); ig.patch('f', { state: 'failed', reason: 'graph-transient' });
    ig.add('b', iso(NOW - HOUR)); ig.patch('b', { state: 'failed', reason: 'media-rejected' });
    assert.deepEqual(retryFailedInstagram(d, NOW, { cfg: IG_CFG, seed: 0, audience: null }), { retried: 2, skipped: 1 });
    const a = igQueue(d).get('a');
    assert.equal(a.state, 'waiting'); assert.equal(a.attempts, 0); assert.equal(a.containerId, 'c1');
    assert.ok(Date.parse(a.dueAt) >= NOW + 50 * MIN, `the 60-minute gap after the last post holds (${a.dueAt})`);
    assert.equal(igQueue(d).get('f').dueAt, iso(NOW + 3 * HOUR), 'a time still ahead is kept');
    assert.equal(igQueue(d).get('b').state, 'failed');
    // no pacing configured: the old gap rule (after the latest job), never now
    const e = mk(); const q2 = igQueue(e);
    q2.add('p', iso(NOW - HOUR)); q2.patch('p', { state: 'done', postedAt: iso(NOW - 10 * MIN) });
    q2.add('x', iso(NOW - HOUR)); q2.patch('x', { state: 'failed', reason: 'graph-transient' });
    retryFailedInstagram(e, NOW, { cfg: {}, seed: 0, audience: null });
    assert.equal(igQueue(e).get('x').dueAt, iso(NOW + 50 * MIN));
  });
});

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = []; res.on('data', (x) => chunks.push(x));
      res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, text: buf.toString('utf8'), headers: res.headers, json: () => JSON.parse(buf.toString('utf8')) }); });
    });
    req.on('error', reject); req.end(body);
  });
}

describe('D540 routes', () => {
  const KEY = 'k'.repeat(48);
  const servers = [];
  after(async () => { for (const s of servers) await s.close(); });
  async function boot({ sinks = [], flagIds = ['posting', 'auto-post'], extra = {} } = {}) {
    const dataDir = mk();
    const flags = createFlags({ dataDir });
    for (const id of flagIds) flags.set(id, true);
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const srv = createStudioServer({ uiRoot: UI, core, host: createFakeHost(), launchKey: KEY, dataDir, flags, feedbackDir: mk(), now: () => NOW,
      youtube: { auth: { status: async () => ({ signedIn: false, hasClient: true }) }, outputsStatus: async () => ({ sinks }), fetchImpl: async () => { throw new Error('no network in tests'); } }, ...extra });
    servers.push(srv);
    const { port } = await srv.listen();
    const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).json().csrf;
    const get = (u) => raw(port, { url: u, headers: { cookie } });
    const post = (u, b) => raw(port, { method: 'POST', url: u, body: JSON.stringify(b), headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    return { dataDir, get, post };
  }

  test('D540 M1: the Keep posting when Ujwalam is closed switch applies the sign-in start (fake), and the card shows the monitor', async () => {
    const calls = [];
    const c = await boot({ extra: { keepPosting: (a) => { calls.push([a.on, typeof a.dataDir]); return { applied: false, why: 'not-installed' }; },
      monitorView: () => ({ running: true, paused: true, since: NOW - HOUR }) } });
    const r = await c.post('/ui/api/flags/set', { id: 'posting-monitor', on: false });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(calls, [[false, 'string']]);
    const s = (await c.get('/ui/api/posts/posting-status')).json();
    assert.deepEqual(s.monitor, { on: false, running: true, paused: true });
    assert.match(s.monitorText, /^Posting monitor: paused\./);
  });

  test('GET posting-status answers both platforms from the files', async () => {
    const c = await boot();
    ytQueue(c.dataDir).add('a'); ytQueue(c.dataDir).patch('a', { publishAt: iso(NOW + HOUR) });
    const r = await c.get('/ui/api/posts/posting-status');
    assert.equal(r.status, 200, r.text);
    const b = r.json();
    assert.equal(b.youtube.nextAt, iso(NOW + HOUR)); assert.equal(b.autoPostOn, true);
    assert.equal(b.instagram.on, true, 'the Instagram flag is on by default'); assert.equal(b.instagram.line, 'Nothing waiting for Instagram');
    assert.equal(typeof b.closedText, 'string');
  });

  test('Schedule now writes a fill request; refused while live or starting and with auto-post off', async () => {
    for (const state of ['live', 'starting']) {
      const c = await boot({ sinks: [{ kind: 'stream', id: 'yt', state }] });
      const r = await c.post('/ui/api/posts/auto/schedule-now', {});
      assert.equal(r.status, 409); assert.equal(r.json().error, 'stream-live');
    }
    const off = await boot({ flagIds: ['posting'] });
    assert.equal((await off.post('/ui/api/posts/auto/schedule-now', {})).json().error, 'auto-post-off');
    const noPosting = await boot({ flagIds: ['auto-post'] });
    const np = await noPosting.post('/ui/api/posts/auto/schedule-now', {});
    assert.equal(np.status, 404); assert.equal(np.json().error, 'posting-off', 'refused with every posting route');
    assert.equal(existsSync(path.join(noPosting.dataDir, 'posting', RUN_NOW_NAME)), false);
    const c = await boot();
    assert.equal((await c.post('/ui/api/posts/auto/schedule-now', { x: 1 })).status, 400);
    const r = await c.post('/ui/api/posts/auto/schedule-now', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.parse(readFileSync(path.join(c.dataDir, 'posting', RUN_NOW_NAME), 'utf8')).fill, true);
    // a second click within 5 minutes: refused in plain words, with the time it works again
    const again = await c.post('/ui/api/posts/auto/schedule-now', {});
    assert.equal(again.status, 409);
    assert.deepEqual([again.json().error, again.json().text, again.json().untilAt], ['schedule-now-cooldown', 'Schedule now was asked just now; it works again in a few minutes.', iso(NOW + 5 * MIN)]);
  });

  test('Retry failed retries both queues and says when they go; refused while live', async () => {
    const live = await boot({ sinks: [{ kind: 'stream', id: 'yt', state: 'live' }] });
    assert.equal((await live.post('/ui/api/posts/retry-failed', {})).json().error, 'stream-live');
    const c = await boot();
    const q = ytQueue(c.dataDir); q.add('a'); q.patch('a', { state: 'failed', reason: 'request-timeout' });
    const ig = igQueue(c.dataDir); ig.add('b', iso(NOW - HOUR)); ig.patch('b', { state: 'failed', reason: 'graph-transient' });
    const r = await c.post('/ui/api/posts/retry-failed', {});
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json().youtube, { retried: 1, skipped: 0, why: {} }); assert.deepEqual(r.json().instagram, { retried: 1, skipped: 0 });
    assert.equal(typeof r.json().youtubeNext, 'string'); assert.equal(r.json().skippedText, '');
    assert.equal(ytQueue(c.dataDir).get('a').state, 'queued'); assert.equal(igQueue(c.dataDir).get('b').state, 'waiting');
    // winners mode (saved in the user's rules): a failed clip that is no Instagram winner stays, with its reason in words
    assert.equal((await c.post('/ui/api/posts/auto/rules', { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 1 })).status, 200);
    const q2 = ytQueue(c.dataDir); q2.add('c'); q2.patch('c', { state: 'failed', reason: 'request-timeout' });
    const w = (await c.post('/ui/api/posts/retry-failed', {})).json();
    assert.deepEqual(w.youtube, { retried: 0, skipped: 1, why: { 'not-winner': 1 } });
    assert.equal(w.skippedText, '1 YouTube: not an Instagram winner');
    assert.equal(ytQueue(c.dataDir).get('c').state, 'failed');
  });

  test('POST auto/rules takes a source-only edit', async () => {
    const c = await boot();
    const r = await c.post('/ui/api/posts/auto/rules', { youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 2 });
    assert.equal(r.status, 200, r.text); assert.equal(r.json().youtubeSource, 'instagram-winners');
    assert.equal((await c.post('/ui/api/posts/auto/rules', { youtubeSource: 'x' })).status, 400);
  });
});
