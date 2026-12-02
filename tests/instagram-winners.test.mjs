// SPDX-License-Identifier: GPL-3.0-or-later
// Instagram winners (2026-11-26; daily since S1, D475 2026-12-02): Reel insights reader, snapshot store, score, daily
// promoter (per-day cap, never a clip or footage already on YouTube) and the auto-post chain in youtubeSource
// 'instagram-winners' mode. Fakes only: an in-memory fake Graph (fetchImpl), temp data dirs. Never Meta.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { CORE_METRICS, DEFAULT_WINNERS_PER_DAY, IG_DB_NAME, REEL_METRICS, SHORT_PREFER_WITHIN, collectInstagram, dailyWinners, dayOf, igSummary, openIgStore, parseInsights, pickWinners, ranking, readReelInsights, reelScore, weekOf } from '../services/analytics/instagram.mjs';
import { youtubeCheck } from '../services/analytics/youtube-footage.mjs';
import { main as cliMain } from '../services/analytics/cli.mjs';
import { createPostChain, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { instagramPromotedIds, instagramWinnerCandidates, validateRules } from '../services/posting/auto-post.mjs';
import { videoBinding } from '../services/posting/clips-source.mjs';
import { createPostStore, postId } from '../services/posting/index.mjs';
import { createInstagramQueue } from '../services/posting/instagram-queue.mjs';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { READONLY_SCOPE } from '../services/posting/oauth.mjs';
import { scheduleManagerView } from '../services/posting/schedule-manager.mjs';
import { loadLimits, planCategory, storageRoots } from '../services/studio-ui/storage.mjs';

const H = 3_600_000; const D = 24 * H;
const cfg = loadIgConfig();
const endpoints = { graph: 'http://127.0.0.1:9' };
const tmp = [];
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-igw-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const res = (status, j) => ({ ok: status >= 200 && status < 300, status, json: async () => j });
const answer = (m) => ({ data: Object.entries(m).map(([name, value]) => ({ name, period: 'lifetime', values: [{ value }], title: name, id: `x/insights/${name}/lifetime` })) });
/** Fake Graph: per media id the metrics to answer; `reject` = a metric list error (100) for the full list. */
function fakeGraph({ media = {}, rejectFull = false, deny = false, rate = false } = {}) {
  const calls = [];
  const fetchImpl = async (u) => {
    const url = new URL(u); calls.push(url);
    if (deny) return res(403, { error: { code: 10, message: 'permission' } });
    if (rate) return res(400, { error: { code: 4 } });
    const m = url.pathname.match(/\/(\d+)\/insights$/);
    if (!m || !media[m[1]]) return res(400, { error: { code: 100 } });
    const asked = url.searchParams.get('metric').split(',');
    if (rejectFull && asked.includes('views')) return res(400, { error: { code: 100, message: 'metric not supported' } });
    return res(200, answer(Object.fromEntries(Object.entries(media[m[1]]).filter(([k]) => asked.includes(k)))));
  };
  return { fetchImpl, calls };
}
const auth = (over = {}) => ({ status: async () => ({ connected: true, insightsAllowed: true, ...over }), session: async () => ({ token: 'TOKEN-X', igUserId: '1784000000' }) });

function igQueue(dataDir, jobs) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', 'instagram-queue.json'));
  for (const j of jobs) { q.add(j.id, j.postedAt); q.patch(j.id, { state: 'done', mediaId: j.mediaId, postedAt: j.postedAt }); }
}

describe('insights parsing and reading', () => {
  test('parseInsights: values[0].value and total_value; junk ignored', () => {
    assert.deepEqual(parseInsights({ data: [{ name: 'views', values: [{ value: 120 }] }, { name: 'reach', total_value: { value: 90 } }, { name: 'Bad Name', values: [{ value: 1 }] }, { name: 'likes', values: [{ value: 'x' }] }] }), { views: 120, reach: 90 });
    assert.deepEqual(parseInsights(null), {});
  });

  test('asks the full Reels list; error 100 -> the core list; the token only as access_token', async () => {
    const g = fakeGraph({ media: { 111: { views: 500, reach: 400, likes: 20, saved: 3, shares: 4, comments: 1, total_interactions: 28, ig_reels_avg_watch_time: 6000, ig_reels_video_view_total_time: 3000000 } } });
    const m = await readReelInsights({ fetchImpl: g.fetchImpl, endpoints, cfg, token: 'TOKEN-X', mediaId: '111' });
    assert.equal(m.views, 500); assert.equal(m.ig_reels_avg_watch_time, 6000);
    assert.equal(g.calls[0].pathname, `/${cfg.graphVersion}/111/insights`);
    assert.deepEqual(g.calls[0].searchParams.get('metric').split(','), [...REEL_METRICS]);
    const g2 = fakeGraph({ media: { 111: { views: 5, reach: 4, likes: 1 } }, rejectFull: true });
    const m2 = await readReelInsights({ fetchImpl: g2.fetchImpl, endpoints, cfg, token: 'T', mediaId: '111' });
    assert.deepEqual(m2, { reach: 4, likes: 1 });
    assert.deepEqual(g2.calls[1].searchParams.get('metric').split(','), [...CORE_METRICS]);
  });

  test('a permission refusal (code 10) -> insights-scope-missing; a bad media id never reaches the network', async () => {
    const g = fakeGraph({ deny: true });
    await assert.rejects(readReelInsights({ fetchImpl: g.fetchImpl, endpoints, cfg, token: 'T', mediaId: '111' }), { code: 'insights-scope-missing' });
    await assert.rejects(readReelInsights({ fetchImpl: g.fetchImpl, endpoints, cfg, token: 'T', mediaId: '../me' }), { code: 'bad-media-id' });
    assert.equal(g.calls.length, 1);
  });
});

describe('collectInstagram', () => {
  test('missing scope fails closed before any request; not connected too', async () => {
    const dataDir = mk(); const g = fakeGraph();
    await assert.rejects(collectInstagram({ dataDir, auth: auth({ insightsAllowed: false }), fetchImpl: g.fetchImpl, endpoints, cfg }), { code: 'insights-scope-missing' });
    await assert.rejects(collectInstagram({ dataDir, auth: auth({ connected: false }), fetchImpl: g.fetchImpl, endpoints, cfg }), { code: 'reauth-needed' });
    assert.equal(g.calls.length, 0);
  });

  test('snapshots per posted Reel with age; hourly at most; 48 h / 7 d checkpoints; old Reels not read again', async () => {
    const dataDir = mk(); const t0 = Date.parse('2026-11-20T08:00:00Z');
    igQueue(dataDir, [{ id: 'p1', mediaId: '111', postedAt: new Date(t0).toISOString() }]);
    const g = fakeGraph({ media: { 111: { views: 10, reach: 8 } } });
    const posts = [{ id: 'p1', clipId: 'c1', startSec: 2, endSec: 14, status: 'approved' }];
    let now = t0 + 10 * H;
    const run = (force = false) => collectInstagram({ dataDir, auth: auth(), posts, fetchImpl: g.fetchImpl, endpoints, cfg, now: () => now, force });
    assert.equal((await run()).snapshots, 1);
    now += 30 * 60_000; assert.equal((await run()).skipped, 'recent'); assert.equal(g.calls.length, 1);
    for (const h of [49, 170]) { now = t0 + h * H; await run(); }
    const s = openIgStore(path.join(dataDir, IG_DB_NAME));
    try {
      const [r] = igSummary(s);
      assert.equal(r.lengthSec, 12); assert.equal(r.clipId, 'c1');
      assert.equal(r.at48h.ageHours, 49); assert.equal(r.at7d.ageHours, 170); assert.equal(r.latest.metrics.views, 10);
    } finally { s.close(); }
    now = t0 + 300 * H; const n = g.calls.length;
    assert.equal((await run()).snapshots, 0); assert.equal(g.calls.length, n);
  });

  test('a rate limit stops the run (kept); a deleted Reel is counted failed', async () => {
    const dataDir = mk(); const t0 = Date.parse('2026-11-20T08:00:00Z');
    igQueue(dataDir, [{ id: 'p1', mediaId: '111', postedAt: new Date(t0).toISOString() }, { id: 'p2', mediaId: '222', postedAt: new Date(t0).toISOString() }]);
    const g = fakeGraph({ media: { 222: { views: 1 } } });
    const r = await collectInstagram({ dataDir, auth: auth(), fetchImpl: g.fetchImpl, endpoints, cfg, now: () => t0 + 5 * H });
    assert.equal(r.failed, 1); assert.equal(r.snapshots, 1);
    const r2 = await collectInstagram({ dataDir, auth: auth(), fetchImpl: fakeGraph({ rate: true }).fetchImpl, endpoints, cfg, now: () => t0 + 7 * H });
    assert.equal(r2.stopped, 'rate-limited');
  });
});

describe('story winners (S4, D475)', () => {
  function storyQueue(dataDir, jobs) {
    mkdirSync(path.join(dataDir, 'posting'), { recursive: true });
    writeFileSync(path.join(dataDir, 'posting', 'instagram-stories.json'), JSON.stringify({ version: 1, items: jobs.map((j) => ({ id: `clip:${j.postId}`, kind: 'clip-story', state: 'done', ...j })) }));
  }
  test('a clip story is read once before it expires, with the story metrics', async () => {
    const dataDir = mk(); const t0 = Date.parse('2026-11-20T08:00:00Z');
    storyQueue(dataDir, [{ postId: 's1', mediaId: '555', postedAt: new Date(t0).toISOString() }]);
    const g = fakeGraph({ media: { 555: { reach: 3000, views: 3500, replies: 12, shares: 9, total_interactions: 30 } } });
    const run = (h) => collectInstagram({ dataDir, auth: auth(), fetchImpl: g.fetchImpl, endpoints, cfg, now: () => t0 + h * H, force: true });
    assert.equal((await run(6)).snapshots, 0, 'too early');
    assert.equal((await run(13)).snapshots, 1);
    assert.equal((await run(15)).snapshots, 0, 'read once');
    assert.ok(g.calls[0].searchParams.get('metric').split(',').includes('replies'));
    const s = openIgStore(path.join(dataDir, IG_DB_NAME));
    try { const [r] = igSummary(s); assert.equal(r.kind, 'story'); assert.equal(r.latest.metrics.replies, 12); } finally { s.close(); }
    // missed the window: never read after expiry
    const d2 = mk(); storyQueue(d2, [{ postId: 's2', mediaId: '556', postedAt: new Date(t0).toISOString() }]);
    const g2 = fakeGraph({ media: { 556: { reach: 1 } } });
    assert.equal((await collectInstagram({ dataDir: d2, auth: auth(), fetchImpl: g2.fetchImpl, endpoints, cfg, now: () => t0 + 30 * H })).snapshots, 0);
    assert.equal(g2.calls.length, 0);
  });
  test('a story with clearly higher reach outranks Reels and is promoted; a story without numbers says so', () => {
    const dataDir = mk(); const s = openIgStore(path.join(dataDir, IG_DB_NAME));
    const day = dayOf(Date.parse('2026-12-01T12:00:00Z'));
    const posted = new Date(day.startMs - 4 * D).toISOString();
    try {
      s.upsertReel({ mediaId: '1', postId: 'reel1', postedAt: posted, lengthSec: 20 });
      s.addSnapshot({ mediaId: '1', fetchedAt: posted, ageHours: 49, metrics: { views: 300, reach: 250, likes: 10, ig_reels_avg_watch_time: 8000 } });
      s.upsertReel({ mediaId: '2', postId: 'story1', postedAt: posted, kind: 'story' });
      s.addSnapshot({ mediaId: '2', fetchedAt: posted, ageHours: 13, metrics: { reach: 40000, views: 45000, replies: 300, shares: 200 } });
      s.upsertReel({ mediaId: '3', postId: 'story2', postedAt: posted, kind: 'story' });
      // a story with the same reach and engagement as the Reel does not beat it (no watch time)
      s.upsertReel({ mediaId: '4', postId: 'story3', postedAt: posted, kind: 'story' });
      s.addSnapshot({ mediaId: '4', fetchedAt: posted, ageHours: 13, metrics: { reach: 250, views: 300, replies: 5 } });
      const posts = ['reel1', 'story1', 'story2', 'story3'].map((id) => ({ id, status: 'approved', target: 'youtube-shorts', kind: 'short' }));
      const rows = ranking(s, { atMs: day.startMs, posts, check: () => null });
      assert.equal(rows[0].postId, 'story1'); assert.equal(rows[0].media, 'story'); assert.ok(rows[0].eligible);
      assert.equal(rows.find((r) => r.postId === 'story2').why, 'no-story-numbers');
      assert.ok(rows.findIndex((r) => r.postId === 'reel1') < rows.findIndex((r) => r.postId === 'story3'), 'same reach: the Reel first');
      const w = dailyWinners({ dataDir, posts, nowMs: day.startMs + 2 * H, perDay: 1, store: s, check: () => null });
      assert.deepEqual(w.winners.map((x) => x.postId), ['story1']);
    } finally { s.close(); }
  });
  test('the overflow clip file is held only while its story waits to post', async () => {
    const d = mk();
    const q = createInstagramQueue(path.join(d, 'posting', 'instagram-queue.json'));
    q.add('c1', null); q.patch('c1', { state: 'story' });
    const { createInstagramPoster } = await import('../services/posting/instagram-queue.mjs');
    let pending = true;
    const p = createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth: auth(), liveBlock: async () => null, cfg, storyPending: () => pending });
    assert.equal(await p.holdsFile('c1'), true);
    pending = false; assert.equal(await p.holdsFile('c1'), false);
  });
});

describe('reelScore', () => {
  test('watch time weighs most; shares and saves weigh more than likes; reach scales it', () => {
    const base = { views: 1000, reach: 900, likes: 0, comments: 0, saved: 0, shares: 0, ig_reels_avg_watch_time: 6000 };
    assert.equal(reelScore(base, 12), Math.round(Math.log10(1001) * (2 * 0.5) * 1000) / 1000);
    assert.ok(reelScore({ ...base, ig_reels_avg_watch_time: 12000 }, 12) > reelScore({ ...base, likes: 50 }, 12));
    assert.ok(reelScore({ ...base, shares: 10 }, 12) > reelScore({ ...base, likes: 30 }, 12));
    assert.ok(reelScore({ ...base, saved: 10 }, 12) > reelScore({ ...base, likes: 20 }, 12));
    assert.ok(reelScore({ ...base, views: 10000 }, 12) > reelScore(base, 12));
    assert.equal(reelScore({ ...base, ig_reels_avg_watch_time: 60000 }, 12), Math.round(Math.log10(1001) * 4 * 1000) / 1000, 'watch capped at 2');
    assert.equal(reelScore({ views: 0 }, 12), 0);
    assert.equal(reelScore({ ...base, ig_reels_avg_watch_time: undefined }, 12), 0);
    assert.equal(reelScore(null, 12), null);
  });
});

/** A store with reels posted `daysAgo` before `at`, each with a 48 h snapshot. */
function seed(dataDir, at, reels) {
  const s = openIgStore(path.join(dataDir, IG_DB_NAME));
  for (const r of reels) {
    const posted = at - r.daysAgo * D;
    s.upsertReel({ mediaId: r.mediaId, postId: r.postId, postedAt: new Date(posted).toISOString(), lengthSec: 10 });
    if (r.metrics) s.addSnapshot({ mediaId: r.mediaId, fetchedAt: new Date(posted + 49 * H).toISOString(), ageHours: 49, metrics: r.metrics });
  }
  return s;
}
const m = (watchMs, views = 1000) => ({ views, reach: views, likes: 10, ig_reels_avg_watch_time: watchMs });


describe('ranking and daily winners (S1, D475)', () => {
  const DAY0 = dayOf(Date.parse('2026-11-30T12:00:00Z')).startMs;
  test('weekOf: Monday 00:00 local; dayOf: 00:00 local', () => {
    const MON = weekOf(DAY0).startMs; const w = new Date(MON);
    assert.equal(w.getDay(), 1); assert.equal(w.getHours(), 0);
    assert.equal(weekOf(MON + 6 * D + 23 * H).startMs, MON);
    assert.equal(dayOf(DAY0 + 23 * H).startMs, DAY0); assert.equal(new Date(DAY0).getHours(), 0);
  });

  test('window 9..2 days back, best first, reasons; at most perDay a day, recorded once a day, never twice', () => {
    const dataDir = mk();
    const s = seed(dataDir, DAY0, [
      { postId: 'a', mediaId: '1', daysAgo: 3, metrics: m(5000) }, { postId: 'b', mediaId: '2', daysAgo: 8, metrics: m(9000) },
      { postId: 'c', mediaId: '3', daysAgo: 4, metrics: m(7000) }, { postId: 'old', mediaId: '4', daysAgo: 10, metrics: m(9900) },
      { postId: 'new', mediaId: '5', daysAgo: 1, metrics: m(9900) }, { postId: 'up', mediaId: '6', daysAgo: 5, metrics: m(9800) },
      { postId: 'none', mediaId: '7', daysAgo: 5 }, { postId: 'draft', mediaId: '8', daysAgo: 5, metrics: m(9700) },
    ]);
    const posts = ['a', 'b', 'c', 'old', 'new'].map((id) => ({ id, status: 'approved', title: id })).concat([{ id: 'up', status: 'uploaded' }, { id: 'none', status: 'approved' }, { id: 'draft', status: 'draft' }]);
    try {
      const r = ranking(s, { atMs: DAY0, posts });
      assert.deepEqual(r.map((x) => x.postId), ['up', 'draft', 'b', 'c', 'a', 'none']);
      assert.deepEqual(r.filter((x) => !x.eligible).map((x) => [x.postId, x.why]), [['up', 'on-youtube'], ['draft', 'not-approved'], ['none', 'no-48h-numbers']]);
      const w = dailyWinners({ dataDir, posts, nowMs: DAY0 + 3 * H, perDay: 2, store: s, check: null });
      assert.equal(w.ran, true); assert.deepEqual(w.winners.map((x) => [x.postId, x.rank]), [['b', 1], ['c', 2]]);
      assert.equal(w.ranked.find((x) => x.postId === 'a').waits, 'day-cap');
      // same day: the same list, nothing new recorded
      const again = dailyWinners({ dataDir, posts, nowMs: DAY0 + 20 * H, perDay: 5, store: s, check: null });
      assert.equal(again.ran, false); assert.deepEqual(again.winners.map((x) => x.postId), ['b', 'c']);
      // next day: b and c never again; 'new' is only 2 days old at 00:00, so not yet
      assert.deepEqual(dailyWinners({ dataDir, posts, nowMs: DAY0 + D + H, perDay: 2, store: s, check: null }).winners.map((x) => x.postId), ['a']);
      assert.deepEqual(dailyWinners({ dataDir, posts, nowMs: DAY0 + 2 * D + H, perDay: 2, store: s, check: null }).winners.map((x) => x.postId), ['new']);
      assert.equal(s.promotions().length, 4);
    } finally { s.close(); }
  });

  test('per-day cap: default 2 a day; the weekly cap on top; a dry run records nothing', () => {
    const dataDir = mk();
    const reels = Array.from({ length: 30 }, (_, i) => ({ postId: `p${i}`, mediaId: String(100 + i), daysAgo: 3 + (i % 5), metrics: m(1000 + i * 100) }));
    const s = seed(dataDir, DAY0, reels);
    const posts = reels.map((r) => ({ id: r.postId, status: 'approved', kind: 'short' }));
    try {
      const d = dailyWinners({ dataDir, posts, nowMs: DAY0, dryRun: true, store: s, check: null });
      assert.equal(DEFAULT_WINNERS_PER_DAY, 2);
      assert.equal(d.winners.length, 2); assert.equal(d.winners[0].postId, 'p29');
      assert.equal(d.ranked.filter((r) => r.waits === 'day-cap').length, 28);
      assert.equal(s.promotions().length, 0); assert.equal(s.meta('lastDay'), null);
      const perDay = [0, 1, 2].map((k) => dailyWinners({ dataDir, posts, nowMs: DAY0 + k * D + H, perWeek: 5, store: s, check: null }).winners.length);
      assert.deepEqual(perDay, [2, 2, 1], 'two a day until the weekly cap of 5');
      const full = dailyWinners({ dataDir, posts, nowMs: DAY0 + 3 * D + H, perWeek: 5, dryRun: true, store: s, check: null });
      assert.equal(full.winners.length, 0); assert.ok(full.ranked.some((r) => r.waits === 'week-cap'));
    } finally { s.close(); }
  });

  test('a single-moment short goes first only on a near tie', () => {
    const row = (postId, kind, score) => ({ postId, kind, score, eligible: true });
    assert.equal(SHORT_PREFER_WITHIN, 0.05);
    assert.deepEqual(pickWinners([row('m', 'montage', 10), row('s', 'short', 9.6), row('x', 'short', 5)], 2).map((r) => r.postId), ['s', 'm']);
    assert.deepEqual(pickWinners([row('m', 'montage', 10), row('s', 'short', 9), row('x', 'montage', 8)], 1).map((r) => r.postId), ['m']);
    assert.deepEqual(pickWinners([row('m', 'montage', 10), { ...row('n', 'short', 9.9), eligible: false }], 2).map((r) => r.postId), ['m']);
  });

  test('instagramWinnerCandidates: none without a data dir; today\'s winners otherwise; rules youtubeWinnersPerDay', () => {
    assert.deepEqual(instagramWinnerCandidates({}), []);
    const dataDir = mk();
    seed(dataDir, DAY0, [{ postId: 'a', mediaId: '1', daysAgo: 3, metrics: m(5000) }, { postId: 'b', mediaId: '2', daysAgo: 4, metrics: m(8000) }]).close();
    const store = { list: () => [{ id: 'a', status: 'approved' }, { id: 'b', status: 'approved' }] };
    assert.deepEqual(instagramWinnerCandidates({ dataDir, store, nowMs: DAY0 + H, perDay: 1 }), ['b']);
    assert.deepEqual(instagramWinnerCandidates({ dataDir, store, nowMs: DAY0 + 2 * H, perDay: 5 }), ['b'], 'recorded once a day');
    assert.deepEqual([...instagramPromotedIds(dataDir)], ['b']);
    const r = { autoUpload: true, rules: [{ id: 'top', target: 'youtube-shorts', minScore: 5, maxPerDay: 5 }] };
    assert.equal(validateRules({ ...r, youtubeWinnersPerWeek: 14 }).youtubeWinnersPerWeek, 14);
    assert.equal(validateRules({ ...r, youtubeWinnersPerDay: 1 }).youtubeWinnersPerDay, 1);
    assert.throws(() => validateRules({ ...r, youtubeWinnersPerWeek: 0 }));
    assert.throws(() => validateRules({ ...r, youtubeWinnersPerDay: 0 }));
    assert.throws(() => validateRules({ ...r, youtubeWinnersPerDay: 1.5 }));
  });
});

/** A data dir with a post ledger, a YouTube queue and a used-footage ledger (the clip worker's schema, the columns read). */
const hex = (c) => c.repeat(64);
const pid = (sha, target = 'youtube-shorts') => `${sha.slice(0, 16)}.${target}`;
function footageDir({ outputs, ledger = [], queue = [], garbage = false }) {
  const dataDir = mk();
  mkdirSync(path.join(dataDir, 'posting'), { recursive: true }); mkdirSync(path.join(dataDir, 'clips'), { recursive: true });
  const entries = {};
  for (const e of ledger) entries[`${e.sha}:${e.target ?? 'youtube-shorts'}`] = { sha256: e.sha, target: e.target ?? 'youtube-shorts', status: e.status, dir: path.join(dataDir, 'posting', 'packages', 'gone', e.sha.slice(0, 8)), createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' };
  writeFileSync(path.join(dataDir, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries }));
  writeFileSync(path.join(dataDir, 'posting', 'upload-queue.json'), JSON.stringify({ version: 1, items: queue }));
  const file = path.join(dataDir, 'clips', 'footage-ledger.sqlite');
  if (garbage) { writeFileSync(file, 'not a database'.repeat(20)); return dataDir; }
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE output (id INTEGER PRIMARY KEY, run TEXT, scope TEXT, out_id TEXT, kind TEXT, form TEXT, recording TEXT, created_at REAL, superseded INTEGER DEFAULT 0);
    CREATE TABLE segment (output_id INTEGER, rec TEXT, t0 REAL, t1 REAL, w0 REAL, w1 REAL);
    CREATE TABLE file (output_id INTEGER, layout TEXT, path TEXT, sha256 TEXT);`);
  for (const o of outputs) {
    db.prepare('INSERT INTO output (id, run, scope, out_id, kind, form, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(o.id, 'run1', 'clips', `c${o.id}`, o.kind ?? 'short', o.kind === 'long' ? 'long' : 'short', 1);
    for (const sp of o.spans) db.prepare('INSERT INTO segment VALUES (?, ?, ?, ?, ?, ?)').run(o.id, sp.rec, sp.t0, sp.t1, sp.w0 ?? null, sp.w1 ?? null);
    for (const sha of o.shas) db.prepare('INSERT INTO file VALUES (?, ?, ?, ?)').run(o.id, 'v', `x-${o.id}.mp4`, sha);
  }
  db.close();
  return dataDir;
}

describe('never a clip or footage already on YouTube (S1)', () => {
  const X = hex('1'); const Q = hex('2'); const Y = hex('3'); const W = hex('4'); const Z = hex('5'); const U = hex('6'); const L = hex('7'); const T = hex('8'); const V = hex('9');
  const outputs = [
    { id: 1, shas: [X, W], spans: [{ rec: 'r1', t0: 10, t1: 20, w0: 1010, w1: 1020 }] }, // on YouTube (X); W = its other layout
    { id: 2, shas: [Y], spans: [{ rec: 'r1', t0: 15, t1: 25 }] }, // 5 s shared with X
    { id: 3, shas: [Z], spans: [{ rec: 'r1', t0: 100, t1: 110 }] }, // only inside the long video
    { id: 4, kind: 'long', shas: [L], spans: [{ rec: 'r1', t0: 90, t1: 200 }] }, // the long video on YouTube
    { id: 5, shas: [T], spans: [{ rec: 'r1', t0: 19.5, t1: 30 }] }, // 0.5 s: padding at a cut, not a repeat
    { id: 6, shas: [V], spans: [{ rec: 'save-1', t0: 0, t1: 10, w0: 1012, w1: 1022 }] }, // a live clip: same moment on the wall clock
  ];
  const ledger = [{ sha: X, status: 'uploaded' }, { sha: L, target: 'youtube-video', status: 'uploaded' }, { sha: Q, status: 'approved' }, { sha: Y, status: 'approved' }, { sha: Z, status: 'approved' }];
  const queue = [{ id: pid(Q), state: 'queued' }];

  test('youtubeCheck: same video (ledger, queue, promoted), overlapping footage, other layout, wall clock; tolerance; long video left out', () => {
    const dataDir = footageDir({ outputs, ledger, queue });
    const c = youtubeCheck({ dataDir });
    assert.equal(c.why(pid(X)), 'on-youtube');
    assert.equal(c.why(pid(Q)), 'on-youtube', 'waiting in the YouTube queue');
    assert.equal(c.why(pid(Y)), 'footage-on-youtube');
    assert.equal(c.why(pid(W)), 'footage-on-youtube', 'another layout of the same clip');
    assert.equal(c.why(pid(V)), 'footage-on-youtube', 'same moment on the wall clock');
    assert.equal(c.why(pid(Z)), null, 'a long highlights video does not block a short');
    assert.equal(c.why(pid(T)), null, 'within postedToleranceSec');
    assert.equal(c.why(pid(U)), null, 'not in the footage ledger');
    assert.equal(youtubeCheck({ dataDir, promotedIds: [pid(Z)] }).why(pid(Z)), 'on-youtube', 'promoted before');
    const off = youtubeCheck({ dataDir, flagOn: false });
    assert.equal(off.why(pid(Y)), null); assert.equal(off.why(pid(X)), 'on-youtube');
    const bad = youtubeCheck({ dataDir: footageDir({ outputs: [], ledger, queue, garbage: true }) });
    assert.equal(bad.why(pid(Y)), 'footage-unknown', 'an unreadable footage ledger fails closed');
    assert.equal(youtubeCheck({ dataDir: mk() }).why(pid(Y)), null, 'no ledgers at all: nothing known');
  });

  test('dailyWinners skips the best Reel when its footage is on YouTube and promotes the next', () => {
    const dataDir = footageDir({ outputs, ledger, queue });
    const DAY0 = dayOf(Date.parse('2026-11-30T12:00:00Z')).startMs;
    const s = seed(dataDir, DAY0, [{ postId: pid(Y), mediaId: '31', daysAgo: 3, metrics: m(9000) }, { postId: pid(X), mediaId: '32', daysAgo: 3, metrics: m(9500) }, { postId: pid(Z), mediaId: '33', daysAgo: 4, metrics: m(3000) }]);
    try {
      const posts = [{ id: pid(Y), status: 'approved', kind: 'short' }, { id: pid(Z), status: 'approved', kind: 'short' }]; // X: its package is gone
      const w = dailyWinners({ dataDir, posts, nowMs: DAY0 + H, store: s });
      assert.deepEqual(w.winners.map((x) => x.postId), [pid(Z)]);
      assert.deepEqual(w.ranked.filter((x) => !x.eligible).map((x) => [x.postId, x.why]), [[pid(X), 'on-youtube'], [pid(Y), 'footage-on-youtube']]);
    } finally { s.close(); }
  });

  test('package of an Instagram-posted clip is kept while it can still win (never uploaded = never cleared)', async () => {
    const dataDir = mk();
    const dir = path.join(dataDir, 'posting', 'packages', 'run1', 'c1', 'youtube-shorts'); mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'post.json'), '{}'); writeFileSync(path.join(dir, 'v.mp4'), 'x');
    const old = '2026-10-01T00:00:00.000Z';
    writeFileSync(path.join(dataDir, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries: { [`${Y}:youtube-shorts`]: { sha256: Y, target: 'youtube-shorts', status: 'approved', dir, createdAt: old, updatedAt: old } } }));
    writeFileSync(path.join(dataDir, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, items: { [pid(Y)]: { id: pid(Y), state: 'done', mediaId: '1', postedAt: old } } }));
    const p = await planCategory('packages', { roots: storageRoots({ dataDir, installRoot: null }), limits: loadLimits(), nowMs: Date.parse('2026-12-02T00:00:00Z') });
    assert.deepEqual(p.items.map((i) => i.reason), ['not-uploaded']);
  });
});

/** Fake Graph for the whole flow: publishing gives each Reel its own media id; insights answer per media id. */
function fakeIgFlow(metricsFor) {
  let n = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (u.pathname.endsWith('/content_publishing_limit')) return ok({ data: [{ quota_usage: 0, config: { quota_total: 100 } }] });
    if (u.pathname.endsWith('/42/media')) return ok({ id: '777' });
    if (u.pathname.startsWith('/ig-api-upload/')) return ok({ success: true });
    if (u.pathname.endsWith('/777') && init.method === 'GET') return ok({ status_code: 'FINISHED' });
    if (u.pathname.endsWith('/media_publish')) { n += 1; return ok({ id: String(9000 + n) }); }
    const ins = u.pathname.match(/\/(\d+)\/insights$/);
    if (ins && metricsFor(ins[1])) return ok(answer(metricsFor(ins[1])));
    return { ok: false, status: 404, json: async () => ({ error: { code: 100 } }) };
  };
  const auth = { status: async () => ({ connected: true, insightsAllowed: true }), session: async () => ({ token: 'fake-ig-token', igUserId: '42' }) };
  return { auth, fetchImpl, endpoints: { graph: 'http://127.0.0.1:9', dialog: 'http://127.0.0.1:9', rupload: 'http://127.0.0.1:9' }, cfg: { ...cfg, pollEveryMs: 1000, pollMaxMs: 0, maxAttempts: 2, pacing: { ...cfg.pacing, timeZone: 'UTC' } }, sleep: async () => {} };
}

describe('chain in instagram-winners mode', () => {
  test('a new clip: Instagram Reel -> 48 h numbers -> daily winner -> YouTube queue; one a day; package there when promoted', async () => {
    const NOW = Date.parse('2026-12-01T06:00:00Z');
    const dataDir = mk(); const clips = mk();
    mkdirSync(path.join(dataDir, 'music'), { recursive: true });
    const NCS = 'Alex Skrindo - Jumbo ｜ House ｜ NCS - Copyright Free Music [v4Za061pQac].opus';
    writeFileSync(path.join(dataDir, 'music', 'library.json'), JSON.stringify({ version: 1, folder: 'C:\\Music', tracks: [{ id: '434d9dcafe17414b', file: `C:\\Music\\${NCS}`, name: 'x' }] }));
    const rows = ['codm_short_20261129-142630_triple-kill_01_v.mp4', 'codm_short_20261129-144000_double-kill_03_v.mp4'].map((name, i) => {
      const file = path.join(clips, name); writeFileSync(file, Buffer.from(`${name}-${i}`.repeat(8)));
      return { file, label: 'x', seconds: 20, kind: 'short', music: { source: 'user-folder', track: '434d9dcafe17414b' }, video: videoBinding(file), run: 'run1', recording: 'r', posted: [], game: 'codm', addedAt: '2026-11-29T09:00:00.000Z' };
    });
    mkdirSync(path.join(dataDir, 'clips', 'runs', 'run1'), { recursive: true });
    writeFileSync(path.join(dataDir, 'clips', 'uploads.json'), JSON.stringify({ version: 1, files: rows }));
    const rulesFile = path.join(dataDir, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ autoUpload: true, youtubeSource: 'instagram-winners', youtubeWinnersPerDay: 1, rules: [{ id: 'all', target: 'youtube-shorts', minScore: 0, kinds: ['short'], maxPerDay: 20 }] }));
    const profileFile = path.join(dataDir, 'profile.json');
    writeFileSync(profileFile, JSON.stringify({ handles: { youtube: '@example-channel', twitch: 'example-channel' }, links: { discord: 'https://example.invalid/d' } }));
    const scheduleFile = path.join(dataDir, 'schedule.json');
    writeFileSync(scheduleFile, JSON.stringify({ intervalHours: 6, placement: 'fill-gaps', alignMinutes: 1, lookbackDays: 120, minLeadHours: 1, marginMinutes: 15, chunkDeadlineSeconds: 120, fallbackKbps: 1000, maxPages: 20, pageSize: 50, maxAheadDays: 730 }));
    const clock = { t: NOW };
    // the first Reel posted does better on Instagram than the second
    const instagram = fakeIgFlow((id) => (id === '9001' ? m(9000, 2000) : id === '9002' ? m(4000, 800) : null));
    const chain = createPostChain({ dataDir, flags: { isOn: (id) => id !== 'post-delete-uploaded' }, rulesFile, auth: { status: async () => ({ signedIn: true, hasClient: true }), accessToken: async () => 'tok', grantedScopes: async () => [READONLY_SCOPE] },
      fetchImpl: async () => { throw new Error('no network in this test'); }, now: () => clock.t, tickEveryMs: 0, profileFile, ffmpeg: process.execPath, scheduleFile, instagram });
    const IDLE = { sinks: [{ id: 'yt', kind: 'stream', state: 'stopped' }, { id: 'rec', kind: 'record', state: 'stopped' }] };
    const igJobs = () => Object.values(JSON.parse(readFileSync(path.join(dataDir, 'posting', 'instagram-queue.json'), 'utf8')).items);
    const ytQueue = () => createUploadQueue(path.join(dataDir, 'posting', 'upload-queue.json')).items().map((i) => i.id);
    const store = () => createPostStore({ ledgerFile: path.join(dataDir, 'posting', 'ledger.json') });

    await chain.afterRun(path.join(dataDir, 'clips', 'runs', 'run1'), IDLE);
    assert.equal(store().list().filter((p) => p.status === 'approved').length, 2, 'approved');
    for (const j of igJobs().sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))) { clock.t = Math.max(clock.t, Date.parse(j.dueAt) + 60_000); await chain.tick(IDLE); }
    const posted = igJobs();
    assert.deepEqual(posted.map((j) => j.state), ['done', 'done'], 'both posted on Instagram');
    assert.deepEqual(ytQueue(), [], 'nothing goes to YouTube before it has won');
    const byMedia = Object.fromEntries(posted.map((j) => [j.mediaId, j]));
    const best = byMedia['9001']; const second = byMedia['9002'];

    // one pass a day (02:00 local) for twelve days: numbers are read, each day's winner is queued
    const queuedOn = {}; const kept = {};
    const start = dayOf(clock.t).startMs;
    for (let k = 1; k <= 12; k++) {
      clock.t = start + k * D + 2 * H;
      await chain.tick(IDLE);
      for (const id of ytQueue()) if (!(id in queuedOn)) { queuedOn[id] = clock.t; kept[id] = !!store().media(id, 'video'); }
    }
    assert.deepEqual(Object.keys(queuedOn).sort(), [best.id, second.id].sort(), 'both reach YouTube in the end; nothing else');
    assert.ok(queuedOn[best.id] < queuedOn[second.id], 'the better Reel first');
    assert.ok(queuedOn[second.id] - queuedOn[best.id] >= D, 'one a day (youtubeWinnersPerDay 1)');
    for (const j of [best, second]) {
      const age = (queuedOn[j.id] - Date.parse(j.postedAt)) / D;
      assert.ok(age >= 2 && age < 10, `promoted ${age.toFixed(1)} days after the Reel`);
      assert.equal(kept[j.id], true, 'its package video was still there');
    }
    const st = openIgStore(path.join(dataDir, IG_DB_NAME));
    try { assert.deepEqual(st.promotions().map((p) => p.postId), [best.id, second.id]); } finally { st.close(); }
    // scheduling manager: IG score on the row, preview list present
    const v = scheduleManagerView(dataDir, { posts: store().list(), nowMs: clock.t });
    const row = v.rows.find((r) => r.id === best.id);
    assert.ok(row && row.igScore > 0); assert.ok(Array.isArray(v.nextWeekToYoutube));
    chain.stop?.();
  });
});

describe('cli', () => {
  test('instagram winners --dry-run says each skip in plain words; flag off -> exit 3', async () => {
    const dataDir = mk();
    const lines = []; const errs = [];
    writeFileSync(path.join(dataDir, 'flags.local.json'), JSON.stringify({ flags: { 'instagram-autopost': false } }));
    assert.equal(await cliMain(['instagram', 'winners', '--dry-run', '--data-dir', dataDir], (s) => lines.push(s), (s) => errs.push(s)), 3);
    // the 2026-12-01 situation: the Reels came from the YouTube backlog (uploaded, post copy gone), one has no post at all
    const X = hex('a'); const N = hex('b');
    const d2 = footageDir({ outputs: [], ledger: [{ sha: X, status: 'uploaded' }] });
    writeFileSync(path.join(d2, 'flags.local.json'), JSON.stringify({ flags: { 'instagram-autopost': true } }));
    const now = Date.parse('2026-12-02T12:00:00Z');
    seed(d2, now, [{ postId: pid(X), mediaId: '41', daysAgo: 3, metrics: m(9000) }, { postId: pid(N), mediaId: '42', daysAgo: 4, metrics: m(8000) }, { postId: 'p3', mediaId: '43', daysAgo: 4 }]).close();
    lines.length = 0;
    assert.equal(await cliMain(['instagram', 'winners', '--dry-run', '--data-dir', d2], (s) => lines.push(s), (s) => errs.push(s), { now: () => now }), 0, errs.join('\n'));
    const out = lines.join('\n');
    assert.match(out, /dry run/); assert.match(out, /at most 2 a day/); assert.match(out, /none goes to YouTube/);
    assert.match(out, new RegExp(`${pid(X)} .*not sent: this clip is already on YouTube`));
    assert.match(out, new RegExp(`${pid(N)} .*not sent: its post copy is gone`));
    assert.match(out, /p3 .*not sent: its post copy is gone/);
  });
});
