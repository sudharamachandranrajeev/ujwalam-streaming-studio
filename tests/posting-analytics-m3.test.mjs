// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M3 analytics collector (services/posting/analytics-collector.mjs, analytics-fetchers.mjs): the schedule (first
// read after the start delay, then every 6 h, held while a stream is live or unreadable), each platform on its own (a
// failure backs off and never stops the others), the YouTube request cap, the states (needs-reconnect, not-connected,
// not-set-up), the readers against recorded answer shapes (placeholder ids, no real network), the one-shot Streamer.bot
// read, the dashboard's /api/analytics and the studio's analytics route and "Connect again".
// Light file: fake clocks and timers (test-rules.md: order, not time), temp dirs, in-process HTTP servers; no process is
// started and nothing reaches a platform.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKOFF_MS, CollectError, DB_NAME, EVERY_MS, FIRST_DELAY_MS, createAnalyticsCollector, openAnalyticsDb, readAnalyticsView } from '../services/posting/analytics-collector.mjs';
import { facebookFetcher, instagramFetcher, kickFetcher, oneShotGlobal, twitchFetcher, youtubeFetcher } from '../services/posting/analytics-fetchers.mjs';
import { createDashboard } from '../services/posting/dashboard.mjs';
import { OWNER_NAME } from '../services/posting/monitor-owner.mjs';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { ANALYTICS_SCOPE, READONLY_SCOPE, SCOPE } from '../services/posting/oauth.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { writeFileSync } from 'node:fs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const NOW = Date.parse('2026-12-15T12:00:00Z');
const MIN = 60e3; const HOUR = 60 * MIN;
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-anl-')); tmp.push(d); mkdirSync(path.join(d, 'posting'), { recursive: true }); return d; };
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const FULL = [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE];

/** Fake timers: each setTimeout/setInterval is kept; fire(i) runs it. */
function fakeTimers() {
  const list = [];
  return {
    list,
    setTimeout(fn, ms) { list.push({ fn, ms, kind: 'timeout', on: true }); return list.length; },
    setInterval(fn, ms) { list.push({ fn, ms, kind: 'interval', on: true }); return list.length; },
    clearTimeout(id) { if (list[id - 1]) list[id - 1].on = false; },
    clearInterval(id) { if (list[id - 1]) list[id - 1].on = false; },
  };
}
const okFetcher = (totals, posts = []) => { const f = async () => { f.calls += 1; return { totals, posts, source: 'fake' }; }; f.calls = 0; return f; };

function boot(t, { fetchers, live = { sinks: [] }, ytCap } = {}) {
  const dataDir = mk();
  const clock = { t: NOW };
  const timers = fakeTimers();
  const logs = [];
  let status = live;
  const c = createAnalyticsCollector({ dataDir, fetchers, liveStatus: async () => status, nowMs: () => clock.t, timers, log: (s) => logs.push(s), ...(ytCap ? { ytCap } : {}) });
  t.after(() => c.stop());
  return { c, dataDir, clock, timers, logs, setLive: (s) => { status = s; } };
}
const byP = (v) => Object.fromEntries(v.platforms.map((p) => [p.platform, p]));

describe('D540 M3 collector: schedule', () => {
  test('nothing before the start delay; then every due platform is read once, one at a time, and stored', async (t) => {
    const yt = okFetcher({ subscribers: 120, views: 5000 }, [{ mediaId: 'vidA0000001', postId: 'post-1', views: 40, likes: 3, comments: 1, shares: null, watchMinutes: 12.5 }]);
    const tw = okFetcher({ followers: 77 });
    const b = boot(t, { fetchers: { youtube: yt, twitch: tw } });
    b.c.start();
    assert.equal(b.timers.list.length, 1); assert.equal(b.timers.list[0].ms, FIRST_DELAY_MS);
    assert.equal(yt.calls, 0, 'nothing read at start');
    b.timers.list[0].fn();
    await b.c.runDue(); // the first run is in progress or done; this waits for it (busy) or finds nothing due
    assert.equal(yt.calls, 1); assert.equal(tw.calls, 1);
    const v = byP(b.c.view());
    assert.equal(v.youtube.state, 'ok'); assert.equal(v.youtube.totals.subscribers, 120); assert.equal(v.youtube.postsTracked, 1);
    assert.equal(v.youtube.nextAt, new Date(NOW + EVERY_MS).toISOString());
    assert.equal(v.twitch.totals.followers, 77);
    assert.equal(v.tiktok.state, 'not-set-up');
    assert.equal(v.kick.state, 'waiting', 'a platform with no reader stays waiting');
    assert.equal(b.timers.list[1].kind, 'interval');
    // not due again until 6 h later
    b.clock.t = NOW + EVERY_MS - MIN; await b.c.runDue();
    assert.equal(yt.calls, 1);
    b.clock.t = NOW + EVERY_MS; await b.c.runDue();
    assert.equal(yt.calls, 2);
    // one row per day and metric: a second read the same day replaces the value
    const db = openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME));
    try {
      const rows = db.db.prepare("SELECT * FROM daily WHERE platform = 'youtube' AND metric = 'subscribers'").all();
      assert.equal(rows.length, 1); assert.equal(rows[0].source, 'fake');
      const p = db.db.prepare('SELECT * FROM post_stats').all();
      assert.equal(p.length, 1); assert.equal(p[0].post_id, 'post-1'); assert.equal(p[0].watch_minutes, 12.5);
    } finally { db.close(); }
  });

  test('held while a stream is live or the stream state is unreadable; read once it ends', async (t) => {
    const yt = okFetcher({ subscribers: 1 });
    const b = boot(t, { fetchers: { youtube: yt }, live: { sinks: [{ id: 'yt', active: true }] } });
    assert.equal(await b.c.runDue(), 'held');
    assert.equal(yt.calls, 0);
    assert.equal(byP(b.c.view()).youtube.state, 'held');
    b.setLive({ unreadable: true });
    assert.equal(await b.c.runDue(), 'held', 'unreadable: fail closed');
    b.setLive({ sinks: [] });
    assert.equal(await b.c.runDue(), 'ran');
    assert.equal(yt.calls, 1); assert.equal(byP(b.c.view()).youtube.state, 'ok');
  });

  test('a failing platform backs off (15, 30 min ...) and never stops the others; quiet states wait 6 h', async (t) => {
    const tw = async () => { throw Object.assign(new Error('x'), { code: 'network-error' }); };
    const ig = async () => { throw new CollectError('insights-scope-missing', 'needs-reconnect'); };
    const fb = okFetcher({ followers: 9 });
    const b = boot(t, { fetchers: { twitch: tw, instagram: ig, facebook: fb } });
    await b.c.runDue();
    let v = byP(b.c.view());
    assert.equal(v.facebook.state, 'ok', 'the others are still read');
    assert.equal(v.twitch.state, 'error'); assert.match(v.twitch.stateText, /could not be reached/);
    assert.equal(v.twitch.nextAt, new Date(NOW + BACKOFF_MS).toISOString());
    assert.equal(v.instagram.state, 'needs-reconnect'); assert.match(v.instagram.stateText, /Connect again/);
    assert.equal(v.instagram.nextAt, new Date(NOW + EVERY_MS).toISOString());
    b.clock.t = NOW + BACKOFF_MS; await b.c.runDue();
    v = byP(b.c.view());
    assert.equal(v.twitch.nextAt, new Date(NOW + BACKOFF_MS + 2 * BACKOFF_MS).toISOString(), 'the wait doubles');
    assert.ok(b.logs.some((l) => l === 'analytics: twitch not read (network-error)'));
  });

  test('the YouTube request cap: a run past it is refused (quota-cap) until the next Pacific day', async (t) => {
    const yt = async ({ ytRequest }) => { ytRequest(); ytRequest(); ytRequest(); return { totals: { subscribers: 1 } }; };
    const b = boot(t, { fetchers: { youtube: yt }, ytCap: 2 });
    await b.c.runDue();
    const v = byP(b.c.view());
    assert.equal(v.youtube.state, 'error'); assert.equal(v.youtube.reason, 'quota-cap');
    assert.match(v.youtube.stateText, /daily YouTube read limit/);
  });

  test('stop() before the start delay: nothing is ever read', async (t) => {
    const yt = okFetcher({ subscribers: 1 });
    const b = boot(t, { fetchers: { youtube: yt } });
    b.c.start();
    await b.c.stop();
    assert.equal(b.timers.list[0].on, false);
    assert.equal(await b.c.runDue(), 'stopped');
    assert.equal(yt.calls, 0);
  });
});

describe('D540 M3 readers (recorded answer shapes, placeholder ids)', () => {
  const ytAuth = (scopes, signedIn = true) => ({ status: async () => ({ signedIn }), grantedScopes: async () => scopes, accessToken: async () => 'tok-placeholder' });
  const ctx = (n = { units: 0 }) => ({ nowMs: NOW, ytRequest: () => { n.units += 1; } });

  test('YouTube: not signed in -> not-connected; without the statistics permission -> needs-reconnect, nothing fetched', async () => {
    let fetched = 0;
    const f = async () => { fetched += 1; return res(500, {}); };
    await assert.rejects(youtubeFetcher({ makeAuth: () => ytAuth(FULL, false), fetchImpl: f, posted: () => [] })(ctx()), (e) => e.state === 'not-connected');
    await assert.rejects(youtubeFetcher({ makeAuth: () => ytAuth([SCOPE, READONLY_SCOPE]), fetchImpl: f, posted: () => [] })(ctx()), (e) => e.state === 'needs-reconnect' && e.code === 'analytics-scope-missing');
    assert.equal(fetched, 0);
  });

  test('YouTube: channel totals, 28-day report and per video numbers; every request counted', async () => {
    const seen = [];
    const f = async (url) => {
      const u = new URL(url); seen.push(u.pathname);
      if (u.pathname.endsWith('/channels')) return res(200, { items: [{ statistics: { subscriberCount: '120', viewCount: '5000', videoCount: '30', hiddenSubscriberCount: false } }] });
      if (u.pathname.endsWith('/videos')) return res(200, { items: [{ id: 'vidA0000001', status: { privacyStatus: 'public' }, snippet: { publishedAt: '2026-12-10T10:00:00Z' }, statistics: { viewCount: '40', likeCount: '3', commentCount: '1' } }] });
      if (u.searchParams.get('dimensions') === 'video') return res(200, { columnHeaders: [{ name: 'video' }, { name: 'views' }, { name: 'estimatedMinutesWatched' }, { name: 'shares' }], rows: [['vidA0000001', 42, 12.5, 2]] });
      return res(200, { columnHeaders: [{ name: 'views' }, { name: 'estimatedMinutesWatched' }, { name: 'subscribersGained' }], rows: [[900, 3100, 15]] });
    };
    const n = { units: 0 };
    const r = await youtubeFetcher({ makeAuth: () => ytAuth(FULL), fetchImpl: f, posted: () => [{ videoId: 'vidA0000001', postId: 'post-1' }] })(ctx(n));
    assert.deepEqual(r.totals, { subscribers: 120, views: 5000, videos: 30, views28d: 900, watchMinutes28d: 3100, subscribersGained28d: 15 });
    assert.deepEqual(r.posts, [{ mediaId: 'vidA0000001', postId: 'post-1', views: 42, likes: 3, comments: 1, shares: 2, watchMinutes: 12.5 }]);
    assert.equal(n.units, seen.length, 'each request is counted before it is sent');
  });

  test('YouTube: a 403 on the statistics report -> needs-reconnect', async () => {
    const f = async (url) => (new URL(url).pathname.endsWith('/channels') ? res(200, { items: [{ statistics: { subscriberCount: '1' } }] }) : res(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }));
    await assert.rejects(youtubeFetcher({ makeAuth: () => ytAuth(FULL), fetchImpl: f, posted: () => [] })(ctx()), (e) => e.state === 'needs-reconnect');
  });

  const igStore = (v) => ({ get: async () => (v ? JSON.stringify(v) : null) });
  test('Instagram: followers, reach and per Reel insights; no sign-in -> not-connected; expired -> needs-reconnect', async () => {
    const cfg = loadIgConfig();
    const f = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/1000000000')) return res(200, { followers_count: 250 });
      if (u.pathname.endsWith('/1000000000/insights')) return res(200, { data: [{ name: 'reach', values: [{ value: 600 }] }] });
      if (u.pathname.endsWith('/17890000000000001/insights')) return res(200, { data: [{ name: 'views', values: [{ value: 300 }] }, { name: 'likes', values: [{ value: 20 }] }, { name: 'ig_reels_video_view_total_time', values: [{ value: 120000 }] }] });
      return res(404, { error: { code: 100, message: 'x' } });
    };
    const good = igStore({ token: 'tok-placeholder', igUserId: '1000000000', expiresAt: NOW + 30 * 24 * HOUR });
    const r = await instagramFetcher({ tokenStore: good, fetchImpl: f, cfg, now: () => NOW, reels: () => [{ mediaId: '17890000000000001', postId: 'ig-1' }] })(ctx());
    assert.deepEqual(r.totals, { followers: 250, reachDay: 600 });
    assert.deepEqual(r.posts, [{ mediaId: '17890000000000001', postId: 'ig-1', views: 300, likes: 20, comments: null, shares: null, watchMinutes: 2 }]);
    await assert.rejects(instagramFetcher({ tokenStore: igStore(null), fetchImpl: f, cfg, now: () => NOW, reels: () => [] })(ctx()), (e) => e.state === 'not-connected');
    await assert.rejects(instagramFetcher({ tokenStore: igStore({ token: 't', igUserId: '1000000000', expiresAt: NOW - 1 }), fetchImpl: f, cfg, now: () => NOW, reels: () => [] })(ctx()), (e) => e.state === 'needs-reconnect');
  });

  test('Facebook: no Page token -> not-connected; Twitch: not signed in -> not-connected', async () => {
    const f = async () => res(500, {});
    await assert.rejects(facebookFetcher({ pageStore: igStore(null), fetchImpl: f, cfg: loadIgConfig(), now: () => NOW })(ctx()), (e) => e.state === 'not-connected');
    await assert.rejects(twitchFetcher({ clientIdStore: { get: async () => null }, refreshStore: { get: async () => null }, lock: (fn) => fn(), fetchImpl: f, now: () => NOW })(ctx()), (e) => e.state === 'not-connected');
  });

  test('Kick: the Streamer.bot global (a digit string counts); Streamer.bot off -> error with a plain reason', async () => {
    const r = await kickFetcher({ name: 'placeholder_kick_followers', readGlobal: async (n) => (n === 'placeholder_kick_followers' ? '321' : null) })(ctx());
    assert.deepEqual(r.totals, { followers: 321 }); assert.equal(r.source, 'streamerbot-global');
    await assert.rejects(kickFetcher({ name: 'x', readGlobal: async () => null })(ctx()), (e) => e.code === 'streamerbot-off' && e.state === 'error');
    await assert.rejects(kickFetcher({ name: null, readGlobal: async () => 1 })(ctx()), (e) => e.state === 'not-set-up');
  });

  test('oneShotGlobal: reads after connected and always stops; no connection within the wait -> null', async () => {
    const order = [];
    const fake = (connects) => (o) => ({ start() { order.push('start'); if (connects) o.onNote('info', 'connected'); }, readGlobal: async (n) => { order.push(`read ${n}`); return 5; }, stop() { order.push('stop'); } });
    assert.equal(await oneShotGlobal({ connect: fake(true) })('g1'), 5);
    assert.deepEqual(order, ['start', 'read g1', 'stop']);
    order.length = 0;
    const timers = { setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {} }; // the wait ends at once
    assert.equal(await oneShotGlobal({ connect: fake(false), timers })('g1'), null);
    assert.deepEqual(order, ['start', 'stop']);
  });
});

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text: Buffer.concat(chunks).toString('utf8'), json() { return JSON.parse(this.text); } }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('D540 M3 dashboard and studio', () => {
  test('GET /api/analytics: the collector view with the token; 401 without; 404 when analytics is off', async (t) => {
    const dataDir = mk();
    writeFileSync(path.join(dataDir, 'posting', OWNER_NAME), JSON.stringify({ pid: process.pid, start: 1, token: 't', beatAt: NOW }));
    const timers = { setInterval: () => 1, clearInterval() {} };
    const d = createDashboard({ dataDir, nowMs: () => NOW, liveStatus: () => ({ sinks: [] }), timers, alive: () => true, analytics: () => ({ platforms: [{ platform: 'youtube', state: 'ok' }], everyHours: 6 }) });
    t.after(() => d.stop());
    const { port } = await d.start();
    assert.equal((await raw(port, { url: '/api/analytics' })).status, 401);
    const ok = await raw(port, { url: '/api/analytics', headers: { 'x-ujwalam-token': d.token } });
    assert.equal(ok.status, 200); assert.equal(ok.json().platforms[0].state, 'ok');
    const off = createDashboard({ dataDir: mk(), nowMs: () => NOW, liveStatus: () => ({ sinks: [] }), timers, alive: () => true });
    t.after(() => off.stop());
    const p2 = (await off.start()).port;
    assert.equal((await raw(p2, { url: '/api/analytics', headers: { 'x-ujwalam-token': off.token } })).status, 404);
  });

  const KEY = 'k'.repeat(48);
  /** A studio server whose Connect again uses fakes: the sign-in puts newToken in the store it is given (memory), the
   *  channel read answers channelId (null: the read fails), saveStore is the "saved main sign-in". */
  async function studio(t, { mainId = 'UCplaceholderMain00000001', channelId = mainId, gate = null } = {}) {
    const dataDir = mk();
    writeFileSync(path.join(dataDir, 'flags.local.json'), JSON.stringify({ flags: { posting: true } }));
    if (mainId) writeFileSync(path.join(dataDir, 'posting', 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'main', label: 'Main', enabled: true, channelId: mainId }] }));
    const db = openAnalyticsDb(path.join(dataDir, 'posting', DB_NAME));
    db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing' });
    db.close();
    const saved = { value: 'old-refresh-placeholder', sets: 0, get: async () => saved.value, set: async (v) => { saved.sets += 1; saved.value = v; } };
    const calls = { signIns: 0, reads: 0 };
    const makeAuth = (mem) => ({ signIn: async () => { calls.signIns += 1; if (gate) await gate; await mem.set('new-refresh-placeholder'); return { port: 1 }; }, accessToken: async () => 'tok-placeholder' });
    const fetchImpl = async (url) => { calls.reads += 1; assert.match(String(url), /\/channels\?part=id&mine=true$/); return channelId ? res(200, { items: [{ id: channelId }] }) : res(500, {}); };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const srv = createStudioServer({ uiRoot: UI, core, host: createFakeHost({ outputsReady: true }), launchKey: KEY, dataDir, feedbackDir: mk(), now: () => NOW,
      analyticsReconnect: { makeAuth, saveStore: saved, fetchImpl },
      youtube: { auth: { status: async () => ({ signedIn: true, hasClient: true }) }, outputsStatus: async () => ({ sinks: [] }), fetchImpl: async () => { throw new Error('no network in tests'); } } });
    const { port } = await srv.listen();
    t.after(() => srv.close());
    const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).json().csrf;
    const get = () => raw(port, { url: '/ui/api/posts/analytics', headers: { cookie } }).then((r) => r.json());
    const post = () => raw(port, { method: 'POST', url: '/ui/api/posts/analytics/reconnect-youtube', body: '{}', headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    /** Waits (event turns, no clock) until the sign-in in progress has settled. */
    const settled = async () => { let v = await get(); for (let k = 0; k < 50 && v.reconnect.running; k += 1) { await new Promise((r) => setImmediate(r)); v = await get(); } return v; };
    return { dataDir, saved, calls, get, post, settled };
  }

  test('studio: GET ui/api/posts/analytics reads the monitor file read only; never signs in by itself; one sign-in at a time', async (t) => {
    let release; const gate = new Promise((r) => { release = r; });
    const s = await studio(t, { gate });
    assert.equal(byP(readAnalyticsView(s.dataDir)).youtube.state, 'needs-reconnect');
    assert.equal((await s.get()).platforms.find((p) => p.platform === 'youtube').state, 'needs-reconnect');
    assert.equal(s.calls.signIns, 0, 'reading never signs in');
    const a = await s.post();
    assert.equal(a.status, 202); assert.match(a.json().text, /Google opened/);
    assert.equal((await s.post()).status, 409, 'one sign-in at a time');
    release();
    const v = await s.settled();
    assert.equal(v.reconnect.error, null); assert.equal(v.reconnect.doneAt, new Date(NOW).toISOString());
  });

  test('Connect again: the same channel replaces the saved main sign-in', async (t) => {
    const s = await studio(t);
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, null); assert.match(v.reconnect.text, /Connected again/);
    assert.equal(s.saved.value, 'new-refresh-placeholder'); assert.equal(s.saved.sets, 1);
  });

  for (const [name, o] of [['a different channel', { channelId: 'UCplaceholderOther0000001' }], ['an unknown main channel', { mainId: null, channelId: 'UCplaceholderOther0000001' }],
    ['a failed channel read', { channelId: null }]]) {
    test(`Connect again: ${name} keeps the old sign-in and says so in plain words`, async (t) => {
      const s = await studio(t, o);
      await s.post();
      const v = await s.settled();
      assert.equal(v.reconnect.error, 'reconnect-other-channel');
      assert.equal(v.reconnect.text, 'That Google account is a different channel; nothing changed. Sign in with the posting channel.');
      assert.equal(s.saved.value, 'old-refresh-placeholder'); assert.equal(s.saved.sets, 0, 'the saved sign-in is never written');
      assert.ok(!JSON.stringify(v).includes('UCplaceholder'), 'no channel id in the answer');
    });
  }
});
