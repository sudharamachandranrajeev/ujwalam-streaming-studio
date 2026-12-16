// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M3 analytics collector (services/posting/analytics-collector.mjs, analytics-fetchers.mjs): the schedule (first
// read after the start delay, then every 6 h, held while a stream is live or unreadable), each platform on its own (a
// failure backs off and never stops the others), the YouTube request cap, the states (needs-reconnect, not-connected,
// not-set-up), the readers against recorded answer shapes (placeholder ids, no real network), the one-shot Streamer.bot
// read, the dashboard's /api/analytics and the studio's analytics route and "Connect again".
// Light file: fake clocks and timers (test-rules.md: order, not time), temp dirs, in-process HTTP servers; no process is
// started and nothing reaches a platform.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKOFF_MS, CollectError, DB_NAME, EVERY_MS, FIRST_DELAY_MS, RECHECK_NAME, createAnalyticsCollector, openAnalyticsDb, readAnalyticsView, requestRecheck } from '../services/posting/analytics-collector.mjs';
import { classify, facebookFetcher, instagramFetcher, kickFetcher, oneShotGlobal, twitchFetcher, youtubeFetcher } from '../services/posting/analytics-fetchers.mjs';
import { createDashboard } from '../services/posting/dashboard.mjs';
import { postedVideos } from '../services/analytics/index.mjs';
import { LEDGER_NAME } from '../services/posting/index.mjs';
import { updateAccounts } from '../services/posting/accounts.mjs';
import { OWNER_NAME } from '../services/posting/monitor-owner.mjs';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { ANALYTICS_SCOPE, CAPTIONS_SCOPE, OAuthError, READONLY_SCOPE, SCOPE, createYoutubeAuth } from '../services/posting/oauth.mjs';
import { keepRunningOnStrayErrors } from '../services/posting/monitor.mjs';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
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
const ctx = (n = { units: 0 }, stillClear = async () => true) => ({ nowMs: NOW, yt: { check() {}, count: () => { n.units += 1; } }, stillClear });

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
  const c = createAnalyticsCollector({ dataDir, fetchers, liveStatus: async () => status, nowMs: () => clock.t, timers, log: (s) => logs.push(s), ...(ytCap !== undefined ? { ytCap } : {}) });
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
    const yt = async ({ yt: m }) => { for (let k = 0; k < 3; k += 1) { m.check(); m.count(); } return { totals: { subscribers: 1 } }; };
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
    assert.equal(n.units, seen.filter((x) => x.startsWith('/youtube/v3/')).length, 'only Data API requests count against the cap');
    assert.ok(seen.length > n.units, 'the Analytics API requests were sent but not counted');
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
  async function studio(t, { mainId = 'UCplaceholderMain00000001', channelId = mainId, gate = null, granted = [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE], before = [SCOPE], savedChannelId = null, saved: savedMode = 'ok', posted = [], videoOwner = null, clock = { t: NOW }, saveFails = false, saveGate = null } = {}) {
    const dataDir = mk();
    writeFileSync(path.join(dataDir, 'flags.local.json'), JSON.stringify({ flags: { posting: true } }));
    if (mainId) writeFileSync(path.join(dataDir, 'posting', 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'main', label: 'Main', enabled: true, channelId: mainId }] }));
    const db = openAnalyticsDb(path.join(dataDir, 'posting', DB_NAME));
    db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing' });
    db.close();
    const saved = { value: 'old-refresh-placeholder', sets: 0, get: async () => saved.value, set: async (v) => { startSave(); if (saveGate) await saveGate; if (mode.saveFails) throw new Error('store refused'); saved.sets += 1; saved.value = v; } };
    // resolved when the server reaches the store (a click in flight), awaited instead of polled
    let startSave; const saveStarted = new Promise((r) => { startSave = r; });
    // mutable between requests: the saved sign-in's state, a failing store
    const mode = { saved: savedMode, saveFails };
    const calls = { signIns: 0, reads: 0, scope: null };
    const makeAuth = (mem, scope) => { calls.scope = scope; return { signIn: async () => { calls.signIns += 1; if (gate) await gate; await mem.set('new-refresh-placeholder'); return { port: 1 }; },
      grantedScopes: async () => granted, accessToken: async () => 'tok-placeholder' }; };
    const ends = [];
    // the saved main sign-in reads with tok-saved (savedChannelId), the new sign-in with tok-placeholder (channelId)
    // videos.list for a posted video answers its owner (videoOwner; null: the read fails)
    const fetchImpl = async (url, init) => {
      calls.reads += 1;
      if (/\/videos\?part=snippet&id=/.test(String(url))) { calls.videoReads = (calls.videoReads ?? 0) + 1; calls.videoIds = decodeURIComponent(/id=([^&]*)/.exec(String(url))[1]).split(',');
        // videoOwner: one owner for every id, or { id: owner } (an id left out was deleted on YouTube)
        if (!videoOwner) return res(500, {});
        const own = (id) => (typeof videoOwner === 'string' ? videoOwner : videoOwner[id]);
        return res(200, { items: calls.videoIds.filter((id) => own(id)).map((id) => ({ id, snippet: { channelId: own(id) } })) }); }
      assert.match(String(url), /\/channels\?part=snippet&mine=true$/);
      const id = init?.headers?.Authorization === 'Bearer tok-saved' ? savedChannelId : channelId;
      return id ? res(200, { items: [{ id, snippet: { title: 'Placeholder Channel' } }] }) : res(500, {});
    };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const srv = createStudioServer({ uiRoot: UI, core, host: createFakeHost({ outputsReady: true }), launchKey: KEY, dataDir, feedbackDir: mk(), now: () => clock.t,
      analyticsReconnect: { makeAuth, saveStore: saved, fetchImpl, savedAuth: {
        grantedScopes: async () => { if (mode.saved !== 'ok') throw new OAuthError('oauth-reauth-needed', 'x'); return before; },
        accessToken: async () => { if (mode.saved === 'net') throw Object.assign(new Error('network'), { code: 'oauth-network' }); if (mode.saved === 'dead') throw Object.assign(new OAuthError('oauth-reauth-needed', 'x'), { transient: false }); return 'tok-saved'; } }, settled: (p) => ends.push(p), ...(posted === 'real' ? {} : { posted: () => { if (calls.postedThrows) throw new Error('ledger unreadable'); return posted; } }) },
      youtube: { auth: { status: async () => ({ signedIn: true, hasClient: true }) }, outputsStatus: async () => ({ sinks: [] }), fetchImpl: async () => { throw new Error('no network in tests'); } } });
    const { port } = await srv.listen();
    t.after(() => srv.close());
    const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).json().csrf;
    const get = () => raw(port, { url: '/ui/api/posts/analytics', headers: { cookie } }).then((r) => r.json());
    const post = (url = '/ui/api/posts/analytics/reconnect-youtube', { noCsrf = false, badOrigin = false } = {}) => raw(port, { method: 'POST', url, body: '{}', headers: { cookie, origin: badOrigin ? 'http://evil.invalid' : `http://127.0.0.1:${port}`, 'content-type': 'application/json', ...(noCsrf ? {} : { 'x-ujwalam-csrf': csrf }) } });
    /** Awaits the sign-in the last POST started (the server hands its promise to the test seam), then reads the status. */
    const settled = async () => { await ends.at(-1); return get(); };
    return { dataDir, saved, calls, get, post, settled, mode, clock, saveStarted };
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

  const OTHER = 'That Google account is a different channel; nothing changed. Sign in with the posting channel.';
  const UNCONFIRMED = 'The posting channel could not be confirmed; nothing changed. Try again.';
  for (const [name, o, code, text] of [
    ['a different channel', { channelId: 'UCplaceholderOther0000001' }, 'reconnect-other-channel', OTHER],
    ['an unknown main channel whose saved sign-in reads another channel', { mainId: null, savedChannelId: 'UCplaceholderMain00000001', channelId: 'UCplaceholderOther0000001' }, 'reconnect-other-channel', OTHER],
    ['a failed read of the new sign-in\'s channel', { channelId: null }, 'reconnect-channel-unconfirmed', UNCONFIRMED],
    ['an unknown main channel whose saved sign-in cannot be read', { mainId: null, savedChannelId: null, channelId: 'UCplaceholderMain00000001' }, 'reconnect-channel-unconfirmed', UNCONFIRMED]]) {
    test(`Connect again: ${name} keeps the old sign-in and says so in plain words`, async (t) => {
      const s = await studio(t, o);
      await s.post();
      const v = await s.settled();
      assert.equal(v.reconnect.error, code);
      assert.equal(v.reconnect.text, text);
      assert.equal(s.saved.value, 'old-refresh-placeholder'); assert.equal(s.saved.sets, 0, 'the saved sign-in is never written');
      assert.ok(!JSON.stringify(v).includes('UCplaceholder'), 'no channel id in the answer');
    });
  }

  test('Connect again: an unknown main channel is learned from the saved sign-in, recorded, then matched', async (t) => {
    const s = await studio(t, { mainId: null, savedChannelId: 'UCplaceholderMain00000001', channelId: 'UCplaceholderMain00000001' });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, null); assert.equal(s.saved.sets, 1);
    const acc = JSON.parse(readFileSync(path.join(s.dataDir, 'posting', 'accounts.json'), 'utf8'));
    assert.equal(acc.accounts.find((a) => a.id === 'main').channelId, 'UCplaceholderMain00000001');
  });

  // third review H1: the saved posting sign-in is dead and the main channel id unknown
  const MAINID = 'UCplaceholderMain00000001'; const ALL = [SCOPE, CAPTIONS_SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE];
  const mainVideo = [{ videoId: 'vidMain0001', uploadedAt: '2026-12-10', account: 'main' }, { videoId: 'vidAdded001', uploadedAt: '2026-12-11', account: 'ch-2' }];
  const accountId = (d) => { try { return JSON.parse(readFileSync(path.join(d, 'posting', 'accounts.json'), 'utf8')).accounts.find((a) => a.id === 'main')?.channelId ?? null; } catch { return null; } };

  test('H1: dead saved sign-in, a main video owned by the new channel: saved and the main id recorded', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: mainVideo, videoOwner: MAINID });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, null); assert.equal(s.saved.sets, 1); assert.equal(s.calls.videoReads, 1);
    assert.equal(accountId(s.dataDir), MAINID);
  });

  test('H1: dead saved sign-in, the main video belongs to another channel: refused as a different channel', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: 'UCplaceholderOther0000001', granted: ALL, posted: mainVideo, videoOwner: MAINID });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-other-channel'); assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
  });

  test('H1: dead saved sign-in, no main video: one click "Use this channel for posting" saves it and records the id', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [mainVideo[1]] });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-choose-channel');
    assert.deepEqual(v.reconnect.choose, { title: 'Placeholder Channel' });
    assert.match(v.reconnect.text, /Use this channel for posting/);
    assert.ok(!JSON.stringify(v).includes(MAINID) && !JSON.stringify(v).includes('new-refresh'), 'no id or token in the answer');
    assert.equal(s.saved.sets, 0, 'nothing saved before the click');
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 200);
    assert.equal(s.saved.value, 'new-refresh-placeholder'); assert.equal(accountId(s.dataDir), MAINID);
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel')).status, 409, 'used once');
  });

  const choose = async (t, o = {}) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [], ...o });
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-choose-channel');
    return s;
  };

  test('review 4 M1: the choice is checked again at the click: a main id learned meanwhile that differs refuses it', async (t) => {
    const s = await choose(t);
    writeFileSync(path.join(s.dataDir, 'posting', 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'main', label: 'Main', enabled: true, channelId: 'UCplaceholderOther0000001' }] }));
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-other-channel');
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), 'UCplaceholderOther0000001');
  });

  test('review 4 M1: the saved sign-in works again at the click: nothing changes and the choice is gone', async (t) => {
    const s = await choose(t);
    s.mode.saved = 'ok';
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-saved-works');
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
    assert.equal((await s.get()).reconnect.choose, undefined);
  });

  test('review 4 M1: the choice runs out after 15 minutes (fake clock): no button, no save', async (t) => {
    const s = await choose(t);
    s.clock.t = NOW + 15 * 60e3;
    assert.deepEqual((await s.get()).reconnect.choose, { title: 'Placeholder Channel' }, 'still offered at 15 minutes');
    s.clock.t = NOW + 15 * 60e3 + 1;
    const v = await s.get();
    assert.equal(v.reconnect.choose, undefined); assert.equal(v.reconnect.error, null); assert.match(v.reconnect.text, /ran out/);
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-nothing-to-use'); assert.equal(s.saved.sets, 0);
  });

  test('review 4 M2: the posted-video list cannot be read: unconfirmed, no choice offered', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL });
    // the seam stands for postedVideos; the server reads it through opts, so a throwing list is given here
    s.calls.postedThrows = true;
    const v = await (async () => { await s.post(); return s.settled(); })();
    assert.equal(v.reconnect.error, 'reconnect-channel-unconfirmed'); assert.equal(v.reconnect.choose, undefined);
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel')).status, 409, 'nothing to use');
  });

  test('review 4 LOW a: use-channel while Connect again runs: 409 and the running status is kept', async (t) => {
    let release; const gate = new Promise((r) => { release = r; });
    const s = await studio(t, { gate });
    await s.post();
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-running');
    assert.equal((await s.get()).reconnect.running, true, 'the sign-in still shows as running');
    release(); await s.settled();
  });

  test('review 4 LOW b: the store refuses the save: the main id goes back and the answer says nothing changed', async (t) => {
    const s = await choose(t);
    s.mode.saveFails = true;
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-save-failed'); assert.match(r.json().text, /nothing changed/);
    assert.equal(accountId(s.dataDir), null, 'no id left recorded for a sign-in that was not saved');
  });

  test('review 4 LOW c: the newest main video was deleted on YouTube: the next one names the owner', async (t) => {
    const older = { videoId: 'vidMain0000', uploadedAt: '2026-12-01', account: 'main' };
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [mainVideo[0], older], videoOwner: { vidMain0000: MAINID } });
    await s.post();
    assert.equal((await s.settled()).reconnect.error, null);
    assert.deepEqual(s.calls.videoIds, ['vidMain0001', 'vidMain0000'], 'one read for the newest main videos');
    assert.equal(s.saved.value, 'new-refresh-placeholder'); assert.equal(accountId(s.dataDir), MAINID);
  });

  test('review 4: permissions missing: no choice offered even with a dead saved sign-in', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: [SCOPE, READONLY_SCOPE] });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-scope-not-granted'); assert.equal(v.reconnect.choose, undefined);
  });

  test('review 4: use-channel without the CSRF header or from another origin is refused and changes nothing', async (t) => {
    const s = await choose(t);
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel', { noCsrf: true })).status, 403);
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel', { badOrigin: true })).status, 403);
    assert.equal(s.saved.sets, 0);
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel')).status, 200, 'the choice is still there for the real click');
  });

  test('review 5 M1: a corrupt ledger file is no answer: unconfirmed, no choice (the real postedVideos, strict)', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: 'real' });
    writeFileSync(path.join(s.dataDir, 'posting', LEDGER_NAME), '{"version":1,"entries":{');
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-channel-unconfirmed'); assert.equal(v.reconnect.choose, undefined);
    assert.equal(s.saved.sets, 0);
  });

  test('review 5 M1: with no posting files at all the real postedVideos still offers the choice', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: 'real' });
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-choose-channel');
  });

  test('review 5 M2: private uploads: the new channel sees 1 of 4 main videos (a mis-noted one it owns): unconfirmed', async (t) => {
    const four = [1, 2, 3, 4].map((n) => ({ videoId: `vidMain000${n}`, uploadedAt: `2026-12-1${n}`, account: 'main' }));
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: four, videoOwner: { vidMain0004: MAINID } });
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-channel-unconfirmed');
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
  });

  test('review 5 M2: owners that differ among the returned videos: unconfirmed', async (t) => {
    const two = [1, 2].map((n) => ({ videoId: `vidMain000${n}`, uploadedAt: `2026-12-1${n}`, account: 'main' }));
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: two, videoOwner: { vidMain0001: MAINID, vidMain0002: 'UCplaceholderOther0000001' } });
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-channel-unconfirmed'); assert.equal(s.saved.sets, 0);
  });

  test('review 5 M3: a corrupt channel list: Connect again is unconfirmed and the file is not rewritten', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [mainVideo[0]], videoOwner: MAINID });
    const f = path.join(s.dataDir, 'posting', 'accounts.json');
    writeFileSync(f, '{"version":1,"accounts":[{"id":"main"');
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-channel-unconfirmed');
    assert.equal(readFileSync(f, 'utf8'), '{"version":1,"accounts":[{"id":"main"', 'never rewritten from the defaults');
    assert.equal(s.saved.sets, 0);
  });

  test('review 5 M3: a channel list that turns corrupt before the click: refused, file kept, the choice stays', async (t) => {
    const s = await choose(t);
    const f = path.join(s.dataDir, 'posting', 'accounts.json');
    writeFileSync(f, 'not json');
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-channel-unconfirmed');
    assert.equal(readFileSync(f, 'utf8'), 'not json'); assert.equal(s.saved.sets, 0);
  });

  test('review 5 M3: updateAccounts never rewrites a list it cannot read (added channels kept)', () => {
    const d = mk();
    const f = path.join(d, 'posting', 'accounts.json');
    writeFileSync(f, '{"version":1,"accounts":[{"id":"main"},{"id":"ch-abcdef1"');
    assert.throws(() => updateAccounts(d, () => {}), { code: 'accounts-unreadable' });
    assert.equal(readFileSync(f, 'utf8'), '{"version":1,"accounts":[{"id":"main"},{"id":"ch-abcdef1"');
  });

  test('review 5 LOW a: a network error checking the saved sign-in at the click: try again, the choice stays', async (t) => {
    const s = await choose(t);
    s.mode.saved = 'net';
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-check-failed'); assert.match(r.json().text, /again/);
    assert.equal(s.saved.sets, 0);
    s.mode.saved = 'dead';
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel')).status, 200, 'the second click works');
  });

  test('review 5 LOW b/c: while a use-channel click runs: Connect again 409, a second click 409, the offer never runs out', async (t) => {
    let release; const gate = new Promise((r) => { release = r; });
    const s = await choose(t, { saveGate: gate });
    const first = s.post('/ui/api/posts/analytics/use-channel');
    await s.saveStarted; // the click is in flight: the server waits on the store
    s.clock.t = NOW + 16 * 60e3;
    assert.deepEqual((await s.get()).reconnect.choose, { title: 'Placeholder Channel' }, 'not "ran out" while the click runs');
    assert.equal((await s.post()).status, 409, 'Connect again waits');
    assert.equal((await s.post('/ui/api/posts/analytics/use-channel')).status, 409, 'a second click waits');
    release();
    assert.equal((await first).status, 200);
    assert.equal(s.saved.sets, 1); assert.equal(accountId(s.dataDir), MAINID);
  });

  test('review 5 LOW b: a failed save after the id changed meanwhile leaves the newer id alone', async (t) => {
    let release; const gate = new Promise((r) => { release = r; });
    const s = await choose(t, { saveGate: gate, saveFails: true });
    const first = s.post('/ui/api/posts/analytics/use-channel');
    const f = path.join(s.dataDir, 'posting', 'accounts.json');
    await s.saveStarted;
    assert.equal(accountId(s.dataDir), MAINID, 'recorded before the save');
    writeFileSync(f, JSON.stringify({ version: 1, accounts: [{ id: 'main', label: 'Main', enabled: true, channelId: 'UCplaceholderNewer0000001' }] }));
    release();
    assert.equal((await first).status, 409);
    assert.equal(accountId(s.dataDir), 'UCplaceholderNewer0000001', 'the rollback only undoes its own id');
  });

  // an added channel (YM6) whose channel id is the new sign-in's
  const addedIs = (d, channelId) => writeFileSync(path.join(d, 'posting', 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'main', label: 'Main', enabled: true }, { id: 'ch-abcdef1', label: 'Added', enabled: true, shortsOnly: true, channelId }] }));

  test('review 6: an added channel is never offered as main (no main video)', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [] });
    addedIs(s.dataDir, MAINID);
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-other-channel'); assert.equal(v.reconnect.choose, undefined);
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
  });

  test('review 6: an added channel that owns the main videos is not recorded as main (video-owner path)', async (t) => {
    const s = await studio(t, { mainId: null, saved: 'dead', channelId: MAINID, granted: ALL, posted: [mainVideo[0]], videoOwner: MAINID });
    addedIs(s.dataDir, MAINID);
    await s.post();
    assert.equal((await s.settled()).reconnect.error, 'reconnect-other-channel');
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
  });

  test('review 6: a channel added with the chosen id before the click: the click is refused', async (t) => {
    const s = await choose(t);
    addedIs(s.dataDir, MAINID);
    const r = await s.post('/ui/api/posts/analytics/use-channel');
    assert.equal(r.status, 409); assert.equal(r.json().error, 'reconnect-other-channel');
    assert.equal(s.saved.sets, 0); assert.equal(accountId(s.dataDir), null);
  });

  test('re-review 4: unreadable saved permissions: captions are asked for and required', async (t) => {
    const s = await studio(t, { saved: 'scopes', granted: [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE] });
    await s.post();
    assert.ok(s.calls.scope.includes(CAPTIONS_SCOPE));
    assert.equal((await s.settled()).reconnect.error, 'reconnect-scope-not-granted');
    assert.equal(s.saved.sets, 0);
  });

  test('Connect again: permissions not all given keep the old sign-in and say so; captions asked only if held before', async (t) => {
    const s = await studio(t, { granted: [SCOPE, READONLY_SCOPE] });
    await s.post();
    const v = await s.settled();
    assert.equal(v.reconnect.error, 'reconnect-scope-not-granted'); assert.match(v.reconnect.text, /tick every box/);
    assert.equal(s.saved.sets, 0);
    assert.ok(!s.calls.scope.includes(CAPTIONS_SCOPE), 'captions were not held and are off: not asked for');
    const c = await studio(t, { before: [SCOPE, CAPTIONS_SCOPE], granted: [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE] });
    await c.post();
    assert.ok(c.calls.scope.includes(CAPTIONS_SCOPE), 'held before: asked again');
    assert.equal((await c.settled()).reconnect.error, 'reconnect-scope-not-granted', 'captions held before must stay');
    assert.equal(c.saved.sets, 0);
  });

  test('Connect again success writes the recheck request; the collector reads needs-reconnect platforms at its next check', async (t) => {
    const s = await studio(t);
    await s.post();
    await s.settled();
    assert.ok(existsSync(path.join(s.dataDir, 'posting', RECHECK_NAME)));
    const yt = okFetcher({ subscribers: 2 });
    const c = createAnalyticsCollector({ dataDir: s.dataDir, fetchers: { youtube: yt }, liveStatus: async () => ({ sinks: [] }), nowMs: () => NOW + MIN, timers: fakeTimers() });
    t.after(() => c.stop());
    // the seeded state has no nextAt, so make it wait 6 h first, as a real needs-reconnect does
    const db = openAnalyticsDb(path.join(s.dataDir, 'posting', DB_NAME));
    db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing', lastTryAt: new Date(NOW - HOUR).toISOString(), nextAt: new Date(NOW + EVERY_MS).toISOString() });
    db.close();
    await c.runDue();
    assert.equal(yt.calls, 1, 'read early after Connect again');
    assert.ok(!existsSync(path.join(s.dataDir, 'posting', RECHECK_NAME)), 'the request is taken once');
  });
});

describe('D540 M3 review fixes', () => {
  test('1: a store that throws never escapes runDue or the timers; the monitor logs a stray rejection and keeps running', async (t) => {
    const dataDir = mk();
    const logs = [];
    const bad = { getState() { throw Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR' }); }, setState() { throw new Error('x'); }, db: null, close() {} };
    const timers = fakeTimers();
    const c = createAnalyticsCollector({ dataDir, fetchers: { youtube: okFetcher({}) }, liveStatus: async () => ({ sinks: [] }), nowMs: () => NOW, timers, log: (l) => logs.push(l), store: bad });
    t.after(() => c.stop());
    assert.equal(await c.runDue(), 'error');
    c.start(); timers.list[0].fn(); timers.list[1].fn(); // the first-run and interval callbacks never throw
    await c.runDue();
    assert.ok(logs.some((l) => /run failed \(ERR_SQLITE_ERROR\); posting is not affected/.test(l)));
    // the process-level logger: a rejection is logged and the process is not ended; the 5th gives one tray notice
    const proc = new EventEmitter(); let exits = 0; proc.exit = () => { exits += 1; };
    const mlog = []; const notes = [];
    keepRunningOnStrayErrors((l) => mlog.push(l), { proc, notify: (n) => notes.push(n), noticeAfter: 5 });
    proc.emit('unhandledRejection', Object.assign(new Error('secret text'), { code: 'quota-busy' }));
    assert.equal(exits, 0); assert.deepEqual(mlog, ['posting monitor: a side job failed (quota-busy); posting keeps running']);
    for (let k = 0; k < 6; k += 1) proc.emit('unhandledRejection', new Error('secret text'));
    assert.equal(notes.length, 1, 'one notice, at the 5th'); assert.match(notes[0], /^notice /);
    // an uncaught exception: logged with its stack frames, never its message, then the process ends
    const err = new Error('secret text\nsecond secret line'); err.stack = 'Error: secret text\nsecond secret line\n    at a (C:\\Users\\<user> Spaced Name\\app\\x.mjs:1:1)\n    at file:///C:/Users/<user>/app/y.mjs:2:2\n    at D:\\work folder\\z.mjs:3:3\n    at b (C:\\Users\\<user> (Home)\\app\\w.mjs:4:4)';
    proc.emit('uncaughtException', err);
    assert.equal(exits, 1);
    assert.equal(mlog.at(-1), 'posting monitor: stopped by an error (Error) at a x.mjs:1:1 | y.mjs:2:2 | z.mjs:3:3 | b w.mjs:4:4');
    assert.ok(!mlog.join('\n').includes('secret'), 'no error text in the log, not even a second message line');
    assert.ok(!/<user>|Spaced|Name|work folder|Home/.test(mlog.join('\n')), 'no folder, not even part of a spaced name');
  });

  test('2: a stream that starts mid-run: the next platform and the next post are not read', async (t) => {
    let live = false;
    const order = [];
    const yt = async () => { order.push('youtube'); live = true; return { totals: { subscribers: 1 } }; };
    const tw = async () => { order.push('twitch'); return { totals: { followers: 1 } }; };
    const dataDir = mk();
    const c = createAnalyticsCollector({ dataDir, fetchers: { youtube: yt, twitch: tw }, liveStatus: async () => ({ sinks: live ? [{ id: 'yt', active: true }] : [] }), nowMs: () => NOW, timers: fakeTimers() });
    t.after(() => c.stop());
    assert.equal(await c.runDue(), 'held');
    assert.deepEqual(order, ['youtube']);
    assert.equal(byP(c.view()).twitch.state, 'held');
    // per post: Instagram asks between Reels
    const cfg = loadIgConfig(); const seen = [];
    const f = async (url) => { const u = new URL(url); seen.push(u.pathname);
      if (u.pathname.endsWith('/1000000000')) return res(200, { followers_count: 1 });
      if (u.pathname.endsWith('/1000000000/insights')) return res(200, { data: [] });
      return res(200, { data: [{ name: 'views', values: [{ value: 1 }] }] }); };
    let clear = 1;
    const store = { get: async () => JSON.stringify({ token: 'tok-placeholder', igUserId: '1000000000', expiresAt: NOW + 30 * 24 * HOUR }) };
    await assert.rejects(instagramFetcher({ tokenStore: store, fetchImpl: f, cfg, now: () => NOW, reels: () => [{ mediaId: '17890000000000001', postedAt: '2026-12-01' }, { mediaId: '17890000000000002', postedAt: '2026-12-02' }] })(
      ctx(undefined, async () => clear-- > 0)), (e) => e.state === 'held');
    assert.equal(seen.filter((x) => x.startsWith('/v') && x.includes('1789')).length, 1, 'only the first Reel was read');
  });

  test('3: errors classified by cause', () => {
    const st = (e) => classify(e).state;
    assert.equal(st(Object.assign(new OAuthError('oauth-reauth-needed', 'x'), { transient: false })), 'needs-reconnect', 'invalid_grant');
    assert.equal(st(Object.assign(new OAuthError('oauth-reauth-needed', 'x'), { transient: true })), 'error', 'the network or a 5xx at the token endpoint');
    assert.equal(st({ code: 'youtube-forbidden' }), 'error', 'a plain forbidden is not a sign-in problem');
    assert.equal(st({ code: 'youtube-unauthorized' }), 'needs-reconnect');
    assert.equal(classify({ code: 'youtube-quota' }).code, 'quota-exceeded'); assert.equal(st({ code: 'youtube-quota' }), 'error');
    assert.equal(st({ code: 'network-error' }), 'error'); assert.equal(st({ code: 'http-5xx' }), 'error');
    assert.equal(classify({ name: 'QuotaError', code: 'quota-busy' }).code, 'quota-blocked');
  });

  test('3: the token endpoint: a 400 invalid_grant is not transient; an unreachable endpoint is', async () => {
    const mk2 = (request) => createYoutubeAuth({ refreshStore: { get: async () => 'r-placeholder', set: async () => {} }, clientIdStore: { get: async () => 'cid' },
      clientSecretStore: { get: async () => 'cs' }, request, browserOpen: async () => {} });
    const bad = await mk2(async () => { throw new OAuthError('token-endpoint-failed', 'HTTP 400'); }).accessToken().catch((e) => e);
    const down = await mk2(async () => { throw new OAuthError('token-endpoint-failed', 'getaddrinfo ENOTFOUND'); }).accessToken().catch((e) => e);
    const five = await mk2(async () => { throw new OAuthError('token-endpoint-failed', 'HTTP 503'); }).accessToken().catch((e) => e);
    assert.equal(bad.code, 'oauth-reauth-needed'); assert.equal(bad.transient, false);
    assert.equal(down.transient, true); assert.equal(five.transient, true);
  });

  test('3: YouTube statistics answers: quota and rate limits back off; insufficientPermissions asks for Connect again', async () => {
    const yt = (status, reason) => youtubeFetcher({ makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), posted: () => [],
      fetchImpl: async (url) => (new URL(url).pathname.endsWith('/channels') ? res(200, { items: [{ statistics: { subscriberCount: '1' } }] }) : res(status, { error: { errors: [{ reason }] } })) })(ctx());
    await assert.rejects(yt(403, 'quotaExceeded'), (e) => e.state === 'error' && e.code === 'quota-exceeded');
    await assert.rejects(yt(403, 'rateLimitExceeded'), (e) => e.state === 'error' && e.code === 'rate-limited');
    await assert.rejects(yt(503, 'backendError'), (e) => e.state === 'error' && e.code === 'http-5xx');
    await assert.rejects(yt(403, 'insufficientPermissions'), (e) => e.state === 'needs-reconnect');
    await assert.rejects(yt(429, 'rateLimitExceeded'), (e) => e.state === 'error' && e.code === 'rate-limited');
    await assert.rejects(yt(403, 'accessNotConfigured'), (e) => e.state === 'error' && e.code === 'api-not-enabled');
    await assert.rejects(yt(403, 'forbidden'), (e) => e.state === 'error' && e.code === 'forbidden');
  });

  test('2: the channel read (Data API) is classified by its own answer, not the shared reader\'s code', async () => {
    const yt = (status, reason) => youtubeFetcher({ makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), posted: () => [],
      fetchImpl: async () => res(status, { error: { errors: [{ reason }] } }) })(ctx());
    await assert.rejects(yt(403, 'rateLimitExceeded'), (e) => e.code === 'rate-limited', 'a rate limit is not the daily quota');
    await assert.rejects(yt(403, 'quotaExceeded'), (e) => e.code === 'quota-exceeded');
    await assert.rejects(yt(403, 'forbidden'), (e) => e.state === 'error' && e.code === 'forbidden');
    await assert.rejects(yt(403, 'insufficientPermissions'), (e) => e.state === 'needs-reconnect');
    await assert.rejects(yt(401, ''), (e) => e.state === 'needs-reconnect');
  });

  test('6: postsTracked comes from the state row; an older file gets the posts column', async () => {
    const dataDir = mk();
    const file = path.join(dataDir, 'posting', DB_NAME);
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE state (platform TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT, last_try_at TEXT, last_ok_at TEXT, next_at TEXT, fails INTEGER NOT NULL DEFAULT 0)");
    old.exec("INSERT INTO state (platform, state) VALUES ('youtube', 'ok')"); old.close();
    const db = openAnalyticsDb(file);
    try {
      assert.equal(byP(readAnalyticsView(dataDir)).youtube.postsTracked, 0);
      db.setState('youtube', { state: 'ok', posts: 7 });
      assert.equal(byP(readAnalyticsView(dataDir)).youtube.postsTracked, 7);
      assert.ok(db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'daily_latest'").get());
    } finally { db.close(); }
  });

  test('7: the newest posts by upload time are read, whatever the list order', async () => {
    const asked = [];
    const f = async (url) => { const u = new URL(url);
      if (u.pathname.endsWith('/channels')) return res(200, { items: [{ statistics: { subscriberCount: '1' } }] });
      if (u.pathname.endsWith('/videos')) { asked.push(u.searchParams.get('id')); return res(200, { items: [] }); }
      return res(200, { columnHeaders: [], rows: [] }); };
    const posted = () => [{ videoId: 'vidNew00003', uploadedAt: '2026-12-03' }, { videoId: 'vidOld00001', uploadedAt: '2026-12-01' }, { videoId: 'vidMid00002', uploadedAt: '2026-12-02' }];
    await youtubeFetcher({ makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), fetchImpl: f, posted, postsMax: 2 })(ctx());
    assert.deepEqual(asked[0].split(',').sort(), ['vidMid00002', 'vidNew00003']);
  });

  test('8: a read the shared budget refuses is not counted; the cap stops before anything is sent', async (t) => {
    const ytF = (fetchImpl) => youtubeFetcher({ makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), fetchImpl, posted: () => [] });
    const refused = async () => { throw Object.assign(new Error('x'), { name: 'QuotaError', code: 'quota-busy' }); };
    const b = boot(t, { fetchers: { youtube: ytF(refused) } });
    await b.c.runDue();
    const v = byP(b.c.view()).youtube;
    assert.equal(v.state, 'error'); assert.equal(v.reason, 'quota-blocked');
    const db = openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME));
    try { assert.equal(db.units('2026-12-15'), 0, 'nothing counted'); } finally { db.close(); }
    let sent = 0;
    const b2 = boot(t, { fetchers: { youtube: ytF(async () => { sent += 1; return res(200, {}); }) }, ytCap: 0 });
    await b2.c.runDue();
    assert.equal(sent, 0); assert.equal(byP(b2.c.view()).youtube.reason, 'quota-cap');
  });

  test('9: held leaves a platform waiting for a reconnect or a connection as it is', async (t) => {
    const b = boot(t, { fetchers: { youtube: okFetcher({}), twitch: okFetcher({}) }, live: { sinks: [{ id: 'yt', active: true }] } });
    const db = openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME));
    db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing' });
    db.setState('twitch', { state: 'not-connected', reason: 'not-signed-in' });
    db.close();
    assert.equal(await b.c.runDue(), 'held');
    const v = byP(b.c.view());
    assert.equal(v.youtube.state, 'needs-reconnect'); assert.equal(v.twitch.state, 'not-connected');
  });

  test('re-review 5: the recheck file resets only the platform it names; it is removed after the state is saved', async (t) => {
    const yt = okFetcher({}); const ig = okFetcher({});
    const b = boot(t, { fetchers: { youtube: yt, instagram: ig } });
    const db = openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME));
    for (const p of ['youtube', 'instagram']) db.setState(p, { state: 'needs-reconnect', reason: 'x', nextAt: new Date(NOW + EVERY_MS).toISOString() });
    db.close();
    requestRecheck(b.dataDir, 'youtube', NOW);
    await b.c.runDue();
    assert.equal(yt.calls, 1); assert.equal(ig.calls, 0, 'a platform the file does not name keeps its wait');
    assert.ok(!existsSync(path.join(b.dataDir, 'posting', RECHECK_NAME)));
    // a save that fails leaves the file for the next check
    writeFileSync(path.join(b.dataDir, 'posting', RECHECK_NAME), JSON.stringify({ platform: 'instagram' }));
    const failing = { ...openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME)) };
    t.after(() => failing.close());
    failing.setState = () => { throw new Error('disk'); };
    const c2 = createAnalyticsCollector({ dataDir: b.dataDir, fetchers: { instagram: ig }, liveStatus: async () => ({ sinks: [] }), nowMs: () => NOW, timers: fakeTimers(), store: failing });
    t.after(() => c2.stop());
    await c2.runDue();
    assert.ok(existsSync(path.join(b.dataDir, 'posting', RECHECK_NAME)), 'kept for the next check');
  });

  test('re-review 2 (6a6196c5): a request that cannot be read or removed never blocks the reads', async (t) => {
    const yt = okFetcher({});
    const b = boot(t, { fetchers: { youtube: yt } });
    mkdirSync(path.join(b.dataDir, 'posting', RECHECK_NAME)); // a directory: unreadable, and rmSync without recursive throws
    assert.equal(await b.c.runDue(), 'ran');
    assert.equal(yt.calls, 1, 'the read still ran');
    assert.ok(b.logs.some((l) => /early-read request was not taken/.test(l)));
  });

  test('re-review 2: requestRecheck writes atomically (no temp file left); an unreadable file is no request', async (t) => {
    const d = mk();
    requestRecheck(d, 'youtube', NOW);
    assert.deepEqual(readdirSync(path.join(d, 'posting')), [RECHECK_NAME]);
    const yt = okFetcher({});
    const b = boot(t, { fetchers: { youtube: yt } });
    const db = openAnalyticsDb(path.join(b.dataDir, 'posting', DB_NAME));
    db.setState('youtube', { state: 'needs-reconnect', reason: 'x', nextAt: new Date(NOW + EVERY_MS).toISOString() });
    db.close();
    writeFileSync(path.join(b.dataDir, 'posting', RECHECK_NAME), '{"platform":"you'); // half a file
    await b.c.runDue();
    assert.equal(yt.calls, 0, 'no request: the wait stays');
  });


  test('re-review 2: an added channel\'s video is not read; a 403 on the per-video report keeps the totals', async () => {
    const asked = [];
    const f = async (url) => { const u = new URL(url);
      if (u.pathname.endsWith('/channels')) return res(200, { items: [{ statistics: { subscriberCount: '120' } }] });
      if (u.pathname.endsWith('/videos')) { asked.push(u.searchParams.get('id')); return res(200, { items: [{ id: 'vidMain0001', status: { privacyStatus: 'public' }, snippet: { publishedAt: '2026-12-10T10:00:00Z' }, statistics: { viewCount: '4' } }] }); }
      if (u.searchParams.get('dimensions') === 'video') return res(403, { error: { errors: [{ reason: 'forbidden' }] } });
      return res(200, { columnHeaders: [], rows: [] }); };
    const posted = () => [{ videoId: 'vidMain0001', uploadedAt: '2026-12-10', account: 'main' }, { videoId: 'vidAdded001', uploadedAt: '2026-12-11', account: 'ch-2' }];
    const r = await youtubeFetcher({ makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), fetchImpl: f, posted })(ctx());
    assert.deepEqual(asked, ['vidMain0001']);
    assert.equal(r.totals.subscribers, 120);
    assert.equal(r.posts[0].views, 4, 'the Data API count is kept');
  });

  test('L2: an early-read request that cannot be taken is logged once, not at every check', async (t) => {
    const b = boot(t, { fetchers: { youtube: okFetcher({}) } });
    mkdirSync(path.join(b.dataDir, 'posting', RECHECK_NAME));
    await b.c.runDue(); await b.c.runDue(); await b.c.runDue();
    assert.equal(b.logs.filter((l) => /early-read request was not taken/.test(l)).length, 1);
  });

  test('L3: a failed rename leaves no temp file behind', () => {
    const d = mk();
    mkdirSync(path.join(d, 'posting', RECHECK_NAME));
    writeFileSync(path.join(d, 'posting', RECHECK_NAME, 'keep'), 'x'); // a non-empty folder: the rename fails
    assert.throws(() => requestRecheck(d, 'youtube', NOW));
    assert.deepEqual(readdirSync(path.join(d, 'posting')), [RECHECK_NAME]);
  });

  test('M1: postedVideos takes the channel from uploads.json or the queue when the ledger has no note', () => {
    const d = mk();
    mkdirSync(path.join(d, 'clips'), { recursive: true });
    const run = 'run-placeholder';
    writeFileSync(path.join(d, 'clips', 'uploads.json'), JSON.stringify({ files: [{ run, file: 'x.mp4', posted: [{ platform: 'youtube', videoId: 'vidAddedA01', account: 'ch-2' }] }] }));
    writeFileSync(path.join(d, 'posting', 'upload-queue.json'), JSON.stringify({ items: { q1: { id: 'q1', videoId: 'vidAddedB01', account: 'ch-3' } } }));
    // the ledger records both uploads without an account note
    const ledger = path.join(d, 'posting', LEDGER_NAME);
    const e = (c, videoId, day) => ({ sha256: c.repeat(64), target: 'youtube-shorts', dir: path.join(d, 'gone'), clipId: `short-${c}`, status: 'uploaded', videoId, updatedAt: `2026-12-${day}T00:00:00Z` });
    const list = [e('a', 'vidAddedA01', '10'), e('b', 'vidAddedB01', '11'), e('c', 'vidMain0001', '12')];
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: Object.fromEntries(list.map((x) => [`${x.sha256}:youtube-shorts`, x])) }));
    const acc = Object.fromEntries(postedVideos(d).map((v) => [v.videoId, v.account]));
    assert.deepEqual(acc, { vidAddedA01: 'ch-2', vidAddedB01: 'ch-3', vidMain0001: 'main' });
  });

  test('M1: a dropped per-video batch is logged once until one works again', async () => {
    const logs = [];
    let fail = true;
    const f = async (url) => { const u = new URL(url);
      if (u.pathname.endsWith('/channels')) return res(200, { items: [{ statistics: { subscriberCount: '1' } }] });
      if (u.pathname.endsWith('/videos')) return res(200, { items: [{ id: 'vidMain0001', status: { privacyStatus: 'public' }, snippet: { publishedAt: '2026-12-10T10:00:00Z' }, statistics: { viewCount: '4' } }] });
      if (u.searchParams.get('dimensions') === 'video') return fail ? res(403, { error: { errors: [{ reason: 'forbidden' }] } }) : res(200, { columnHeaders: [], rows: [] });
      return res(200, { columnHeaders: [], rows: [] }); };
    const y = youtubeFetcher({ log: (l) => logs.push(l), makeAuth: () => ({ status: async () => ({ signedIn: true }), grantedScopes: async () => FULL, accessToken: async () => 't' }), fetchImpl: f, posted: () => [{ videoId: 'vidMain0001', uploadedAt: '2026-12-10' }] });
    await y(ctx()); await y(ctx());
    assert.equal(logs.length, 1); assert.match(logs[0], /per-video watch time and shares not read \(forbidden\)/);
    fail = false; await y(ctx()); fail = true; await y(ctx());
    assert.equal(logs.length, 2, 'said again after a batch worked');
  });
});
