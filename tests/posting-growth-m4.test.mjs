// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M4 growth dashboard: SQLite growth queries, windowing, rule-based insights, HTTP route security,
// and safe-DOM chart module checks. Synthetic data and loopback only.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DB_NAME, createAnalyticsCollector, openAnalyticsDb } from '../services/posting/analytics-collector.mjs';
import { ALLOWED_DAYS, DEFAULT_DAYS, TOP_POSTS_MAX, growthView, parseDays, readGrowthView } from '../services/posting/analytics-growth.mjs';
import { TOKEN_HEADER, createDashboard } from '../services/posting/dashboard.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-m4-')); dirs.push(d); return d; };

function req(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { body = text; }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

describe('D540 M4 growthView & insights', () => {
  test('parseDays clamps to allowed presets and defaults safely on invalid inputs', () => {
    for (const d of ALLOWED_DAYS) assert.equal(parseDays(String(d)), d);
    assert.equal(parseDays(undefined), DEFAULT_DAYS);
    assert.equal(parseDays(''), DEFAULT_DAYS);
    assert.equal(parseDays('14'), DEFAULT_DAYS);
    assert.equal(parseDays('-7'), DEFAULT_DAYS);
    assert.equal(parseDays('30; DROP TABLE daily'), DEFAULT_DAYS);
    assert.equal(parseDays('NaN'), DEFAULT_DAYS);
    assert.equal(Object.is(parseDays('-0'), 0), true, '-0 normalizes to +0');
    assert.equal(parseDays(false), DEFAULT_DAYS);
    assert.equal(parseDays([]), DEFAULT_DAYS);
  });

  test('empty database returns calm defaults and no errors', () => {
    const d = tmpDir();
    const store = openAnalyticsDb(path.join(d, 'posting', DB_NAME));
    try {
      const g = growthView(store.db, { days: 30, nowMs: Date.parse('2026-12-16T12:00:00Z') });
      assert.equal(g.days, 30);
      assert.equal(g.summary.totalAudience, null);
      assert.equal(g.summary.totalDelta, null);
      assert.deepEqual(g.audienceSeries, []);
      assert.deepEqual(g.engagementSeries, []);
      assert.deepEqual(g.topPosts, []);
      assert.equal(g.insights.length, 1);
      assert.match(g.insights[0].text, /No audience numbers recorded yet/);
    } finally { store.close(); }
    assert.equal(readGrowthView(tmpDir()), null);
  });

  test('windowed audience deltas, engagement series, top posts and rule-based insights', () => {
    const d = tmpDir();
    const store = openAnalyticsDb(path.join(d, 'posting', DB_NAME));
    const now = Date.parse('2026-12-16T12:00:00Z');
    try {
      // 40 days ago (outside 30d window, inside 90d & All)
      store.save({ platform: 'youtube', date: '2026-11-05', at: '2026-11-05T10:00:00Z', source: 'api', totals: { subscribers: 900, views28d: 8000 } });
      // Inside 30d window
      store.save({ platform: 'youtube', date: '2026-12-01', at: '2026-12-01T10:00:00Z', source: 'api', totals: { subscribers: 1000, views28d: 12000, watchMinutes28d: 3400 } });
      store.save({ platform: 'youtube', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api', totals: { subscribers: 1120, views28d: 15500, watchMinutes28d: 4200 } });
      store.save({ platform: 'instagram', date: '2026-12-01', at: '2026-12-01T10:00:00Z', source: 'api', totals: { followers: 500, reachDay: 220 } });
      store.save({ platform: 'instagram', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api', totals: { followers: 490, reachDay: 310 } });
      // 12 posts to verify TOP_POSTS_MAX cap, sorting, title resolution, safe URL, and momentum up
      const posts = [];
      for (let i = 1; i <= 12; i++) {
        const day = i <= 6 ? `2026-12-0${i}` : `2026-12-${String(i + 4).padStart(2, '0')}`;
        const views = i <= 6 ? 100 * i : 400 * i;
        posts.push({ mediaId: `vid00000${String(i).padStart(2, '0')}`, postId: `p-${i}`, views, likes: Math.round(views * 0.08), comments: 5, shares: 2, watchMinutes: 20 });
        store.save({ platform: 'youtube', date: day, at: `${day}T12:00:00Z`, source: 'api', posts: [posts[posts.length - 1]] });
      }
      // Invalid mediaId should never produce a YouTube URL
      store.save({ platform: 'youtube', date: '2026-12-15', at: '2026-12-15T12:00:00Z', source: 'api', posts: [{ mediaId: 'bad/id?x=1', postId: 'p-bad', views: 50 }] });
      store.setState('youtube', { state: 'ok', lastOkAt: '2026-12-16T10:00:00Z', posts: 12 });
      store.setState('instagram', { state: 'ok', lastOkAt: '2026-12-16T10:00:00Z', posts: 0 });
      store.setState('facebook', { state: 'needs-reconnect', reason: 'scope-missing' });
      store.setState('kick', { state: 'error', reason: 'streamerbot-off' });

      const g30 = growthView(store.db, { days: 30, nowMs: now, titleOf: (id) => (id === 'p-12' ? 'Clutch 5k SnD Highlight' : null) });
      assert.equal(g30.days, 30);
      assert.equal(g30.summary.totalAudience, 1610); // 1120 + 490
      assert.equal(g30.summary.totalDelta, 110); // +120 - 10
      assert.equal(g30.summary.youtubeViews28d, 15500);
      assert.equal(g30.summary.youtubeWatchMinutes28d, 4200);
      assert.equal(g30.summary.instagramReachDay, 310);

      const ytSeries = g30.audienceSeries.find((s) => s.platform === 'youtube');
      assert.equal(ytSeries.points.length, 2, '40-day-old row excluded from 30d window');
      assert.equal(g30.engagementSeries.length, 3);

      assert.equal(g30.topPosts.length, TOP_POSTS_MAX);
      assert.equal(g30.topPosts[0].title, 'Clutch 5k SnD Highlight');
      assert.equal(g30.topPosts[0].views, 4800);
      assert.equal(g30.topPosts[0].url, 'https://www.youtube.com/watch?v=vid0000012');
      assert.ok(g30.topPosts.every((p) => p.mediaId !== 'bad/id?x=1' || p.url === null));

      const texts = g30.insights.map((i) => i.text).join('\n');
      assert.match(texts, /YouTube grew by \+120 subscribers \(\+12%\)/);
      assert.match(texts, /Instagram dipped by -10 followers \(-2%\)/);
      assert.match(texts, /Top post in the last 30 days: "Clutch 5k SnD Highlight"/);
      assert.match(texts, /Recent posts are averaging .* up \d+%/);
      assert.match(texts, /Reconnect Facebook/);
      assert.match(texts, /Could not read Kick/);

      // All-time window includes the 2026-11-05 reading
      const gAll = growthView(store.db, { days: 0, nowMs: now });
      assert.equal(gAll.audienceSeries.find((s) => s.platform === 'youtube').points.length, 3);
      assert.equal(gAll.summary.platforms.find((p) => p.platform === 'youtube').delta, 220);

      // Read-only helper
      const ro = readGrowthView(d, { days: 30, nowMs: now });
      assert.equal(ro.summary.totalAudience, 1610);
    } finally { store.close(); }
  });

  test('review fixes: same-day post_stats never produce false negative momentum; steady/zero/single-day/null-eng edge cases', () => {
    const d = tmpDir();
    const store = openAnalyticsDb(path.join(d, 'posting', DB_NAME));
    const now = Date.parse('2026-12-16T12:00:00Z');
    try {
      // Single day of audience -> calm "One day" insight
      store.save({ platform: 'youtube', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api', totals: { subscribers: 500 } });
      // 6 posts all fetched on the SAME snapshot date (real collector behavior) with widely varying views
      store.save({
        platform: 'youtube', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api',
        posts: [
          { mediaId: 'sameDay0001', postId: 's1', views: 5000 },
          { mediaId: 'sameDay0002', postId: 's2', views: 4000 },
          { mediaId: 'sameDay0003', postId: 's3', views: 3000 },
          { mediaId: 'sameDay0004', postId: 's4', views: 100 },
          { mediaId: 'sameDay0005', postId: 's5', views: 50 },
          { mediaId: 'sameDay0006', postId: 's6', views: 10 },
        ],
      });
      const g1 = growthView(store.db, { days: 7, nowMs: now });
      const t1 = g1.insights.map((i) => i.text).join('\n');
      assert.match(t1, /One day of audience numbers/);
      assert.doesNotMatch(t1, /down \d+%/, 'same-day snapshots must never trigger false negative momentum');
      assert.equal(g1.topPosts[0].engagementPct, null, 'all-null likes/comments/shares gives null engagementPct');

      // Zero baseline -> deltaPct null; steady -> stayed steady
      store.save({ platform: 'twitch', date: '2026-12-10', at: '2026-12-10T10:00:00Z', source: 'api', totals: { followers: 0 } });
      store.save({ platform: 'twitch', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api', totals: { followers: 25 } });
      store.save({ platform: 'kick', date: '2026-12-10', at: '2026-12-10T10:00:00Z', source: 'api', totals: { followers: 40 } });
      store.save({ platform: 'kick', date: '2026-12-16', at: '2026-12-16T10:00:00Z', source: 'api', totals: { followers: 40 } });
      const g2 = growthView(store.db, { days: 365, nowMs: now });
      assert.equal(g2.summary.platforms.find((p) => p.platform === 'twitch').deltaPct, null);
      assert.equal(g2.summary.platforms.find((p) => p.platform === 'kick').delta, 0);
      assert.match(g2.insights.map((i) => i.text).join('\n'), /Kick stayed steady at 40 followers/);
    } finally { store.close(); }
  });
});

describe('D540 M4 dashboard HTTP route & static safety', () => {
  test('GET /api/analytics/growth enforces auth, 404 when off, clamps days, and serves /charts.js cleanly', async () => {
    const d = tmpDir();
    const now = Date.parse('2026-12-16T12:00:00Z');
    const col = createAnalyticsCollector({ dataDir: d, fetchers: {}, liveStatus: async () => ({ live: false }), nowMs: () => now });
    const dash = createDashboard({
      dataDir: d,
      liveStatus: async () => ({ live: false }),
      analytics: () => col.view(),
      growth: (opts) => col.growth(opts),
      nowMs: () => now,
    });
    const dashOff = createDashboard({ dataDir: d, liveStatus: async () => ({ live: false }), analytics: null, growth: null, nowMs: () => now });
    try {
      const { port } = await dash.start();
      const { port: portOff } = await dashOff.start();

      // Auth, Host, and Sec-Fetch-Site gates
      assert.equal((await req(port, '/api/analytics/growth')).status, 401);
      assert.equal((await req(port, '/charts.js')).status, 401);
      assert.equal((await req(port, '/api/analytics/growth', { host: 'evil.example:80', [TOKEN_HEADER]: dash.token })).status, 421);
      assert.equal((await req(port, '/api/analytics/growth', { 'sec-fetch-site': 'cross-site', [TOKEN_HEADER]: dash.token })).status, 403);
      // 404 when off
      assert.equal((await req(portOff, '/api/analytics/growth', { [TOKEN_HEADER]: dashOff.token })).status, 404);
      // 200 with token, clamps invalid days
      const ok = await req(port, '/api/analytics/growth?days=90', { [TOKEN_HEADER]: dash.token });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.days, 90);
      assert.ok(Array.isArray(ok.body.insights));
      const badDays = await req(port, '/api/analytics/growth?days=9999', { [TOKEN_HEADER]: dash.token });
      assert.equal(badDays.status, 200);
      assert.equal(badDays.body.days, DEFAULT_DAYS);

      // /charts.js served with CSP + nosniff
      const js = await req(port, '/charts.js', { [TOKEN_HEADER]: dash.token });
      assert.equal(js.status, 200);
      assert.match(String(js.headers['content-type']), /^text\/javascript/);
      assert.equal(js.headers['x-content-type-options'], 'nosniff');
      assert.match(String(js.headers['content-security-policy']), /script-src 'self'/);
    } finally {
      await dash.stop();
      await dashOff.stop();
      await col.stop();
    }
  });

  test('dashboard scripts never use innerHTML or external CDN URLs', () => {
    for (const f of ['charts.js', 'dashboard.js']) {
      const src = readFileSync(path.join(REPO, 'services', 'posting', 'dashboard', f), 'utf8');
      assert.doesNotMatch(src, /\.innerHTML\b/, `${f} must not use innerHTML`);
      assert.doesNotMatch(src, /https?:\/\/(?!www\.youtube\.com\/watch|www\.w3\.org\/2000\/svg)/, `${f} must not reference external URLs`);
    }
  });
});
