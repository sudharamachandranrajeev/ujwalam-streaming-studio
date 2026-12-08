// SPDX-License-Identifier: GPL-3.0-or-later
// Follower counts read directly from the platforms (D508, services/event-core/counters-direct.mjs). Mocked fetch and
// in-memory credential stores only: nothing here calls a real platform, reads Credential Manager or starts a process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BACKOFF_MS, MIN_INTERVAL_MS, SIGNED_OUT_MS, buildDirectReaders, cachedReader, facebookFollowersRead, instagramFollowersRead, twitchFollowersRead } from '../services/event-core/counters-direct.mjs';
import { randomBytes } from 'node:crypto';
import { checkCounterConfig, createAudienceCounters, directReaderMap } from '../services/event-core/counters.mjs';
import { createEventCore } from '../services/event-core/index.mjs';
import { createFileLock } from '../services/platform-connect/token-lock.mjs';
import { TARGETS as CONNECT_TARGETS } from '../services/platform-connect/index.mjs';
import { TOKEN_TARGET as IG_TOKEN_TARGET } from '../services/posting/instagram.mjs';
import { PAGE_TARGET } from '../services/posting/facebook-live.mjs';
import { PLATFORMS as EVENT_PLATFORMS } from '../services/event-core/model.mjs';
import { COUNTER_PLATFORMS as OVERLAY_COUNTER_PLATFORMS, createCounterCache } from '../services/overlay-server/index.mjs';
import { PLATFORMS as ELEMENT_PLATFORMS, loadCatalogue, resolveParams } from '../services/elements/index.mjs';
import { readFileSync } from 'node:fs';

const memStore = (v = null) => { let x = v; const s = { gets: 0, async get() { s.gets++; return x; }, async set(n) { x = n; }, async delete() { x = null; }, peek: () => x }; return s; };
const clock = (t = 1_000_000) => { const c = () => c.t; c.t = t; return c; };
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, async text() { return body === undefined ? '' : JSON.stringify(body); }, async json() { return body; } });
const IG_CFG = { graphVersion: 'v24.0' };
const SECRET = 'tok-SECRET-123';

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [match, fn] of routes) if (String(url).includes(match)) return fn(String(url), init);
    throw new Error(`unexpected ${url}`);
  };
  f.calls = calls;
  return f;
}
const noLock = async (fn) => fn();

// ---- the cache / backoff wrapper ------------------------------------------------------------------------------------

test('cachedReader: one request a minute; errors back off and double; signed out waits 10 min; never a guess; logs no secret', async () => {
  const now = clock();
  const log = [];
  let n = 0; let mode = 'ok';
  const read = async () => {
    n++;
    if (mode === 'err') { const e = new Error(`boom ${SECRET}`); e.code = 'http-5xx'; throw e; }
    if (mode === 'out') { const e = new Error('x'); e.code = 'not-signed-in'; throw e; }
    if (mode === 'junk') return 'lots';
    return 1234;
  };
  const r = cachedReader(read, { platform: 'twitch', now, log: (s) => log.push(s) });
  assert.equal(await r(), 1234);
  now.t += MIN_INTERVAL_MS - 1;
  assert.equal(await r(), 1234, 'cached');
  assert.equal(n, 1);
  now.t += 1; mode = 'err';
  assert.equal(await r(), null, 'an error gives null, not the old number');
  assert.equal(n, 2);
  now.t += BACKOFF_MS - 1;
  assert.equal(await r(), null); assert.equal(n, 2, 'backing off');
  now.t += 1;
  assert.equal(await r(), null); assert.equal(n, 3);
  now.t += BACKOFF_MS; assert.equal(await r(), null); assert.equal(n, 3, 'the wait doubled');
  now.t += BACKOFF_MS; mode = 'junk';
  assert.equal(await r(), null, 'a non-count is never shown'); assert.equal(n, 4);
  now.t += 4 * BACKOFF_MS; mode = 'out';
  assert.equal(await r(), null); assert.equal(n, 5);
  now.t += SIGNED_OUT_MS - 1; assert.equal(await r(), null); assert.equal(n, 5);
  now.t += 1; mode = 'ok';
  assert.equal(await r(), 1234); assert.equal(n, 6);
  assert.ok(log.every((l) => !l.includes(SECRET) && l.startsWith('[counters] twitch followers:')), JSON.stringify(log));
  assert.ok(log.some((l) => l.includes('http-5xx')) && log.some((l) => l.includes('not-signed-in')));
  // two callers at once share one request
  const slow = cachedReader(async () => { n++; await new Promise((res) => setTimeout(res, 10)); return 5; }, { platform: 'x', now: clock() });
  const before = n;
  assert.deepEqual(await Promise.all([slow(), slow()]), [5, 5]);
  assert.equal(n, before + 1);
});

// ---- Twitch ---------------------------------------------------------------------------------------------------------

function twitchRig({ refresh = 'rt-1', clientId = 'cid', followers = () => reply(200, { total: 4321, data: [] }) } = {}) {
  const refreshStore = memStore(refresh);
  const clientIdStore = memStore(clientId);
  let rtN = 1;
  const f = fakeFetch([
    ['id.twitch.tv/oauth2/token', (_u, init) => {
      const form = new URLSearchParams(init.body);
      if (form.get('refresh_token') !== refreshStore.peek()) return reply(400, { message: 'Invalid refresh token' });
      rtN++;
      return reply(200, { access_token: `at-${rtN}`, refresh_token: `rt-${rtN}`, expires_in: 14400 });
    }],
    ['id.twitch.tv/oauth2/validate', () => reply(200, { user_id: '98765', login: 'placeholder' })],
    ['api.twitch.tv/helix/channels/followers', followers],
  ]);
  return { refreshStore, clientIdStore, f };
}

test('twitch: refreshes under the lock, stores the new single-use refresh token, reads helix total for the signed-in user', async () => {
  const { refreshStore, clientIdStore, f } = twitchRig();
  const now = clock();
  let locked = 0;
  const read = twitchFollowersRead({ clientIdStore, refreshStore, lock: async (fn) => { locked++; return fn(); }, fetchImpl: f, now });
  assert.equal(await read(), 4321);
  assert.equal(locked, 1);
  assert.equal(refreshStore.peek(), 'rt-2', 'rotated token saved');
  const helix = f.calls.find((c) => c.url.includes('/helix/'));
  assert.ok(helix.url.startsWith('https://api.twitch.tv/helix/channels/followers?broadcaster_id=98765&first=1'), helix.url);
  assert.equal(helix.init.headers.Authorization, 'Bearer at-2');
  assert.equal(helix.init.headers['Client-Id'], 'cid');
  assert.equal(helix.init.redirect, 'error');
  assert.ok(f.calls.every((c) => c.url.startsWith('https://')));
  // the access token is kept until near expiry: no second refresh, no second validate
  assert.equal(await read(), 4321);
  assert.equal(f.calls.filter((c) => c.url.includes('/token')).length, 1);
  assert.equal(f.calls.filter((c) => c.url.includes('/validate')).length, 1);
  now.t += (14400 - 300) * 1000;
  await read();
  assert.equal(f.calls.filter((c) => c.url.includes('/token')).length, 2, 'refreshed near expiry');
  assert.equal(refreshStore.peek(), 'rt-3');
});

test('twitch: not signed in, a revoked refresh token, a 401 and a 5xx are codes, never a number', async () => {
  const now = clock();
  const codeOf = async (p) => { try { await p; return 'no-error'; } catch (e) { return e.code; } };
  // no client id / no refresh token: no request at all
  const a = twitchRig({ clientId: null });
  assert.equal(await codeOf(twitchFollowersRead({ ...a, lock: noLock, fetchImpl: a.f, now })()), 'not-signed-in');
  const b = twitchRig({ refresh: null });
  assert.equal(await codeOf(twitchFollowersRead({ ...b, lock: noLock, fetchImpl: b.f, now })()), 'not-signed-in');
  assert.equal(a.f.calls.length + b.f.calls.length, 0);
  // the refresh token was used elsewhere / revoked: 400 from Twitch
  const c = twitchRig();
  await c.refreshStore.set('stale');
  c.refreshStore.peek = () => 'other';
  assert.equal(await codeOf(twitchFollowersRead({ ...c, lock: noLock, fetchImpl: c.f, now })()), 'signed-out');
  // 401 from helix drops the token; the next read refreshes again
  let first = true;
  const d = twitchRig({ followers: () => { if (first) { first = false; return reply(401, {}); } return reply(200, { total: 7 }); } });
  const rd = twitchFollowersRead({ ...d, lock: noLock, fetchImpl: d.f, now });
  assert.equal(await codeOf(rd()), 'unauthorized');
  assert.equal(await rd(), 7);
  assert.equal(d.f.calls.filter((x) => x.url.includes('/token')).length, 2);
  const e = twitchRig({ followers: () => reply(503, {}) });
  assert.equal(await codeOf(twitchFollowersRead({ ...e, lock: noLock, fetchImpl: e.f, now })()), 'http-5xx');
  const g = twitchRig({ followers: () => reply(429, {}) });
  assert.equal(await codeOf(twitchFollowersRead({ ...g, lock: noLock, fetchImpl: g.f, now })()), 'rate-limited');
});

test('token lock: one holder at a time across lock objects on the same file; a stale file is taken over; a busy one times out', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-lock-'));
  try {
    const file = path.join(dir, 'twitch-token.lock');
    const a = createFileLock(file, { stepMs: 5 });
    const b = createFileLock(file, { stepMs: 5 });
    const order = [];
    const job = (lock, name) => lock(async () => { order.push(`${name}+`); await new Promise((r) => setTimeout(r, 20)); order.push(`${name}-`); return name; });
    assert.deepEqual(await Promise.all([job(a, 'a'), job(b, 'b')]), ['a', 'b']);
    assert.ok(order.join() === 'a+,a-,b+,b-' || order.join() === 'b+,b-,a+,a-', order.join());
    assert.equal(existsSync(file), false, 'removed after use');
    // the file holds no token
    await a(async () => { assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), ['at', 'pid']); });
    // a crash left the file: older than staleMs is taken over
    writeFileSync(file, '{}');
    const old = new Date(Date.now() - 120_000);
    utimesSync(file, old, old);
    assert.equal(await createFileLock(file, { stepMs: 5 })(async () => 'ok'), 'ok');
    // a fresh file held by someone else: lock-busy after waitMs
    writeFileSync(file, '{}');
    await assert.rejects(createFileLock(file, { stepMs: 5, waitMs: 30 })(async () => 'never'), (e) => e.code === 'lock-busy');
    rmSync(file, { force: true });
    // an error inside still lets the lock go
    await assert.rejects(a(async () => { throw new Error('inner'); }), /inner/);
    assert.equal(existsSync(file), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- Instagram / Facebook -------------------------------------------------------------------------------------------

test('instagram: followers_count of the connected account; read only; expired or missing sign-in is no request', async () => {
  const now = clock(Date.UTC(2026, 11, 8));
  const tok = { token: SECRET, expiresAt: now.t + 86_400_000, igUserId: '17841400000000000', username: 'placeholder' };
  const tokenStore = memStore(JSON.stringify(tok));
  const f = fakeFetch([['graph.facebook.com', () => reply(200, { followers_count: 2500, id: tok.igUserId })]]);
  const read = instagramFollowersRead({ tokenStore, fetchImpl: f, cfg: IG_CFG, now });
  assert.equal(await read(), 2500);
  const u = new URL(f.calls[0].url);
  assert.equal(`${u.origin}${u.pathname}`, `https://graph.facebook.com/v24.0/${tok.igUserId}`);
  assert.equal(u.searchParams.get('fields'), 'followers_count');
  assert.equal(f.calls[0].init.method, 'GET');
  await read();
  assert.equal(tokenStore.gets, 1, 'the token is read from the store once per 10 min, not per poll');
  assert.equal(tokenStore.peek(), JSON.stringify(tok), 'never written');
  // expired: no request
  const exp = memStore(JSON.stringify({ ...tok, expiresAt: now.t - 1 }));
  const f2 = fakeFetch([]);
  await assert.rejects(instagramFollowersRead({ tokenStore: exp, fetchImpl: f2, cfg: IG_CFG, now })(), (e) => e.code === 'reauth-needed');
  await assert.rejects(instagramFollowersRead({ tokenStore: memStore(null), fetchImpl: f2, cfg: IG_CFG, now })(), (e) => e.code === 'not-signed-in');
  await assert.rejects(instagramFollowersRead({ tokenStore: memStore('not json'), fetchImpl: f2, cfg: IG_CFG, now })(), (e) => e.code === 'not-signed-in');
  assert.equal(f2.calls.length, 0);
  // a Graph error: a code, and the secret is not in the message
  const f3 = fakeFetch([['graph.facebook.com', () => reply(400, { error: { code: 190, message: 'Error validating access token' } })]]);
  await assert.rejects(instagramFollowersRead({ tokenStore: memStore(JSON.stringify(tok)), fetchImpl: f3, cfg: IG_CFG, now })(),
    (e) => e.code === 'reauth-needed' && !String(e.message).includes(SECRET));
  const f4 = fakeFetch([['graph.facebook.com', () => reply(403, { error: { code: 10, message: 'Permission denied' } })]]);
  await assert.rejects(instagramFollowersRead({ tokenStore: memStore(JSON.stringify(tok)), fetchImpl: f4, cfg: IG_CFG, now })(), (e) => e.code === 'not-permitted');
  const f5 = fakeFetch([['graph.facebook.com', () => { throw new Error('offline'); }]]);
  await assert.rejects(instagramFollowersRead({ tokenStore: memStore(JSON.stringify(tok)), fetchImpl: f5, cfg: IG_CFG, now })(), (e) => e.code === 'network-error');
});

test('facebook: the Live Page\'s followers_count with its Page token; fan_count is never asked for', async () => {
  const now = clock();
  const page = { pageId: '100000000000001', name: 'placeholder', token: SECRET };
  const f = fakeFetch([['graph.facebook.com', () => reply(200, { followers_count: 800, id: page.pageId })]]);
  assert.equal(await facebookFollowersRead({ pageStore: memStore(JSON.stringify(page)), fetchImpl: f, cfg: IG_CFG, now })(), 800);
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, `/v24.0/${page.pageId}`);
  assert.equal(u.searchParams.get('fields'), 'followers_count');
  assert.ok(!f.calls[0].url.includes('fan_count'));
  await assert.rejects(facebookFollowersRead({ pageStore: memStore(null), fetchImpl: f, cfg: IG_CFG, now })(), (e) => e.code === 'no-page');
  await assert.rejects(facebookFollowersRead({ pageStore: memStore(JSON.stringify({ ...page, pageId: '../x' })), fetchImpl: f, cfg: IG_CFG, now })(), (e) => e.code === 'no-page');
  assert.equal(f.calls.length, 1);
  // no followers_count in the answer: the wrapper shows nothing (never fan_count)
  const f2 = fakeFetch([['graph.facebook.com', () => reply(200, { fan_count: 999, id: page.pageId })]]);
  const r = cachedReader(facebookFollowersRead({ pageStore: memStore(JSON.stringify(page)), fetchImpl: f2, cfg: IG_CFG, now }), { platform: 'facebook', now });
  assert.equal(await r(), null);
});

// ---- the map, the builder and the counters loop ---------------------------------------------------------------------

test('buildDirectReaders: one reader per platform from the right stores; kick has none (Streamer.bot only)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-direct-'));
  try {
    const stores = {
      [CONNECT_TARGETS.twitchClientId]: memStore('cid'), [CONNECT_TARGETS.twitchRefresh]: memStore('rt-1'),
      [IG_TOKEN_TARGET]: memStore(JSON.stringify({ token: 'a', expiresAt: Date.now() + 86_400_000, igUserId: '1784' })),
      [PAGE_TARGET]: memStore(JSON.stringify({ pageId: '1000', token: 'b' })),
    };
    const f = fakeFetch([
      ['id.twitch.tv/oauth2/token', () => reply(200, { access_token: 'at', refresh_token: 'rt-2', expires_in: 3600 })],
      ['id.twitch.tv/oauth2/validate', () => reply(200, { user_id: '42' })],
      ['api.twitch.tv/helix', () => reply(200, { total: 11 })],
      ['/1784', () => reply(200, { followers_count: 22 })],
      ['/1000', () => reply(200, { followers_count: 33 })],
    ]);
    const readDirect = buildDirectReaders({ dataDir: dir, storeFor: (t) => stores[t] ?? memStore(null), fetchImpl: f });
    assert.equal(await readDirect('twitch', 'followers'), 11);
    assert.equal(await readDirect('instagram', 'followers'), 22);
    assert.equal(await readDirect('facebook', 'followers'), 33);
    assert.equal(await readDirect('kick', 'followers'), null);
    assert.equal(await readDirect('youtube', 'subscribers'), null, 'no YouTube sign-in given');
    assert.equal(await readDirect('twitch', 'subscribers'), null);
    assert.equal(stores[CONNECT_TARGETS.twitchRefresh].peek(), 'rt-2');
    assert.equal(existsSync(path.join(dir, 'twitch-token.lock')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('counters loop: a direct count wins; without one the Streamer.bot global is read; direct-only platforms never ask Streamer.bot', async () => {
  const core = createEventCore({ key: randomBytes(32) }); // the real model: an instagram / facebook system.counter must validate
  const events = [];
  core.bus.subscribe({ name: 'collect', kinds: ['system.counter'], handler: (e) => { events.push(e); } });
  const asked = [];
  const config = { pollMs: 60_000, variables: { twitch: { followers: 'tw_f' }, kick: { followers: 'k_f' }, instagram: { followers: null }, facebook: { followers: null } } };
  const readDirect = directReaderMap({ twitch: { followers: async () => 500 }, instagram: { followers: async () => 900 }, facebook: { followers: async () => null } });
  const c = createAudienceCounters({ core, readDirect, readGlobal: async (n) => { asked.push(n); return n === 'k_f' ? 70 : 1; }, flags: { isOn: () => true }, config,
    setTimer: () => null, clearTimer: () => {} });
  c.start();
  const t0 = Date.now();
  while (events.length < 3 && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 10));
  c.stop();
  assert.deepEqual(events.map((e) => [e.platform, e.source, e.value]).sort(), [['instagram', 'api', 900], ['kick', 'streamerbot', 70], ['twitch', 'api', 500]].sort());
  assert.deepEqual(asked, ['k_f'], 'only kick asked Streamer.bot');
  assert.throws(() => checkCounterConfig({ pollMs: 60_000, variables: { instagram: { followers: 'bad name!' } } }), /variable name/);
});

test('platform list end to end: instagram and facebook are counter platforms in event-core, the overlay cache, the element schema and page', () => {
  for (const p of ['instagram', 'facebook']) {
    assert.ok(EVENT_PLATFORMS.includes(p), `event model ${p}`);
    assert.ok(OVERLAY_COUNTER_PLATFORMS.includes(p), `overlay ${p}`);
    assert.ok(ELEMENT_PLATFORMS.includes(p), `elements ${p}`);
  }
  const schema = JSON.parse(readFileSync(new URL('../services/event-core/schema/event.schema.json', import.meta.url), 'utf8'));
  assert.ok(JSON.stringify(schema).includes('"instagram"'));
  const cache = createCounterCache();
  cache.onEvent({ kind: 'system.counter', platform: 'facebook', counter: 'followers', value: 12 });
  cache.onEvent({ kind: 'system.counter', platform: 'instagram', counter: 'followers', value: 34 });
  assert.deepEqual(cache.json({ isOn: () => true }).counters, { facebook: { followers: 12 }, instagram: { followers: 34 } });
  const cat = loadCatalogue();
  const ok = resolveParams(cat, { id: 'el-0000fff1', function: 'element-counter-row', preset: 'element-counter-single-ring', canvases: ['H'], placements: {},
    overrides: { items: [{ platform: 'instagram', counter: 'followers' }, { platform: 'facebook', counter: 'followers' }] } });
  assert.ok(!ok.error, JSON.stringify(ok));
  const js = readFileSync(new URL('../services/overlay-server/pages/ujwalam-elements/elements.js', import.meta.url), 'utf8');
  assert.match(js, /facebook: 'M/);
  assert.match(js, /instagram: 'M/);
  assert.doesNotMatch(js, /https:\/\//, 'no CDN');
});
