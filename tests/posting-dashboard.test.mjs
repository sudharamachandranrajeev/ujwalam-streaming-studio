// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M2 posting dashboard (services/posting/dashboard.mjs, served by the posting monitor's own process): the token
// (none, wrong, header, the one-time link and its cookie), the Host check (DNS rebinding), no CORS, the POST guard
// (CSRF), the state JSON per view from the queue files, the write actions (Schedule now with its cooldown and live
// refusal, Retry failed, per-row Retry and Clear), the link file, the poller pausing while the tab is hidden (fake
// timers in a vm), the tray's "Open dashboard" (fake spawn) and the studio's dashboard-link route.
// Light file: in-process HTTP servers on 127.0.0.1, temp dirs, a fixed clock; no process is started, nothing is posted.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QUEUE_NAME, RUN_NOW_NAME, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { EventEmitter } from 'node:events';
import { reconcileTask, UPLOAD_STALE_NOTE } from '../services/studio-ui/tasks.mjs';
import { CODE_MIN_LIFE_MS, CODE_REFRESH_MS, CODE_TTL_MS, SESSION_MS, DASH_NAME, MAX_CONNECTIONS, POLL_MS, cookieName, createDashboard, dashboardFile, etaOf, readDashboardLink, uploadTasks } from '../services/posting/dashboard.mjs';
import { OWNER_NAME } from '../services/posting/monitor-owner.mjs';
import { IG_QUEUE_NAME, createInstagramQueue } from '../services/posting/instagram-queue.mjs';
import { createPostingMonitor, openDashboardOr, openInBrowser, trayUrlOpener } from '../services/posting/monitor.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.resolve(HERE, '..', 'ui');
const MIN = 60e3; const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-15T12:00:00Z');
const iso = (t) => new Date(t).toISOString();
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-pdash-')); tmp.push(d); mkdirSync(path.join(d, 'posting'), { recursive: true }); return d; };
const ytQueue = (d) => createUploadQueue(path.join(d, 'posting', QUEUE_NAME), () => NOW);
const igQueue = (d) => createInstagramQueue(path.join(d, 'posting', IG_QUEUE_NAME), () => NOW);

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

/** Sends raw bytes and resolves with everything the server wrote back before closing. An error before any data rejects
 *  with its code (a real failure); one after data (the server closing) ends the read. The socket closes in t.after. */
function rawSocket(t, port, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(text));
    t.after(() => sock.destroy());
    let b = '';
    sock.on('data', (x) => { b += x; });
    sock.on('close', () => resolve(b));
    sock.on('error', (e) => { if (b === '') reject(new Error(`socket error before any answer: ${e?.code ?? e}`)); });
  });
}
/** The posting monitor's owner record (monitor.json) as the monitor writes it: readDashboardLink trusts only its pid. */
const own = (dataDir, pid = process.pid) => writeFileSync(path.join(dataDir, 'posting', OWNER_NAME), JSON.stringify({ pid, start: 1, token: 't', beatAt: NOW }));
const pathOf = (u) => { const x = new URL(u); return x.pathname + x.search; };
/** A dashboard on a temp data dir: sinks = the live status its buttons check (null: unreadable). clock.t: its time.
 *  Each test stops its own dashboard (t.after), so a failed test leaves no server behind. */
async function boot(t, { sinks = [], flags = {}, dataDir = mk(), view = { paused: false, tip: 'Ujwalam posting: on', passes: 0 } } = {}) {
  const on = { posting: true, 'auto-post': true, 'instagram-autopost': true, ...flags };
  let status = sinks === null ? { unreadable: true } : { sinks };
  const clock = { t: NOW };
  const timers = { ticks: [], setInterval(fn, ms) { this.ticks.push({ fn, ms }); return this.ticks.length; }, clearInterval(id) { this.ticks[id - 1] = null; } };
  own(dataDir);
  const d = createDashboard({ dataDir, nowMs: () => clock.t, view: () => view, liveStatus: () => status, flagOn: (n) => on[n] === true, timers, alive: () => true });
  t.after(() => d.stop());
  const { port } = await d.start();
  const auth = { 'x-ujwalam-token': d.token };
  const get = (u, headers = auth) => raw(port, { url: u, headers });
  /** token: false sends no token header (the browser path: the session cookie only). */
  const post = (u, b, headers = {}, { token = true } = {}) => raw(port, { method: 'POST', url: u, body: JSON.stringify(b), headers: { ...(token ? auth : {}), 'content-type': 'application/json', 'x-ujwalam-dash': '1', ...headers } });
  const link = () => readDashboardLink(dataDir, { nowMs: clock.t });
  return { d, port, dataDir, get, post, link, clock, timers, setLive: (s) => { status = s; } };
}

describe('D540 M2 dashboard: who may open it', () => {
  test('no token, a wrong token and a wrong Host are refused; the right token is served; no CORS header ever', async (t) => {
    const c = await boot(t);
    const none = await c.get('/api/state', {});
    assert.equal(none.status, 401);
    assert.match(none.text, /Open the dashboard from the Ujwalam posting icon/);
    assert.equal((await c.get('/api/state', { 'x-ujwalam-token': 'f'.repeat(64) })).status, 401);
    assert.equal((await c.get('/api/state', { 'x-ujwalam-token': c.d.token.slice(1) })).status, 401, 'a shorter token is refused too');
    assert.equal((await c.get('/', { cookie: `${cookieName(c.port)}=nope` })).status, 401);
    assert.equal((await c.get('/', { cookie: `${cookieName(c.port)}=${c.d.token}` })).status, 401, 'the token is not a session id');
    assert.equal((await c.get('/api/state', { ...{ 'x-ujwalam-token': c.d.token }, 'sec-fetch-site': 'cross-site' })).status, 403, 'another site is refused even with the token');
    assert.equal((await c.get('/api/state', { 'x-ujwalam-token': c.d.token, 'sec-fetch-site': 'same-site' })).status, 403, 'same-site (another port) too');
    const rebound = await raw(c.port, { url: '/api/state', headers: { host: `evil.example:${c.port}`, 'x-ujwalam-token': c.d.token } });
    assert.equal(rebound.status, 421, 'a DNS-rebinding Host is refused even with the token');
    assert.equal((await raw(c.port, { url: '/api/state', headers: { host: '127.0.0.1:1', 'x-ujwalam-token': c.d.token } })).status, 421, 'another port in Host is refused');
    const ok = await c.get('/api/state');
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await c.get('/api/state', { host: `localhost:${c.port}`, 'x-ujwalam-token': c.d.token })).status, 200);
    for (const r of [none, rebound, ok]) {
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.match(r.headers['content-security-policy'], /script-src 'self'/);
      assert.equal(r.headers['cache-control'], 'no-store');
    }
    const pre = await raw(c.port, { method: 'OPTIONS', url: '/api/schedule-now', headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-ujwalam-dash' } });
    assert.equal(pre.status, 405);
    assert.equal(pre.headers['access-control-allow-origin'], undefined);
  });

  test('the one-time link sets an HttpOnly SameSite=Strict session cookie (not the token), then works only once; the link file follows it', async (t) => {
    const c = await boot(t);
    const first = c.link();
    assert.ok(first, 'the link file is written at start');
    assert.equal(first.port, c.port);
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/open\?c=[a-f0-9]{32}$/);
    const file = JSON.parse(readFileSync(dashboardFile(c.dataDir), 'utf8'));
    assert.equal(file.token, undefined, 'the session token itself is never in the file');
    assert.doesNotMatch(JSON.stringify(file), new RegExp(c.d.token));
    assert.equal((await c.get('/open?c=' + '0'.repeat(32), {})).status, 403, 'a wrong code');
    const used = await c.get(pathOf(first.url), {});
    assert.equal(used.status, 303);
    assert.equal(used.headers.location, '/');
    const set = used.headers['set-cookie'][0];
    assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\//);
    assert.ok(set.startsWith(`${cookieName(c.port)}=`), 'the cookie name carries the port');
    assert.doesNotMatch(set, new RegExp(c.d.token), 'the cookie is a session id, never the token');
    const cookie = set.split(';')[0];
    assert.equal((await c.get('/api/state', { cookie: `ujw_dash_1=x; ${cookie}` })).status, 200, 'every cookie of its name is checked; others are ignored');
    const page = await c.get('/', { cookie });
    assert.equal(page.status, 200);
    assert.match(page.text, /<script src="\/dashboard\.js"><\/script>/);
    assert.doesNotMatch(page.text, /https?:\/\/(?!127)/, 'no CDN or outside link in the page');
    assert.equal((await c.get('/api/state', { cookie })).status, 200);
    assert.equal((await c.get(pathOf(first.url), {})).status, 403, 'the same link again is refused');
    const next = c.link();
    assert.notEqual(next.url, first.url, 'a new code replaces the used one');
    const deep = await c.get(pathOf(next.url) + '&v=errors', {});
    assert.equal(deep.status, 303); assert.equal(deep.headers.location, '/#errors', 'a view name opens that view');
    const odd = c.link();
    assert.equal((await c.get(pathOf(odd.url) + '&v=//evil.example', {})).headers.location, '/', 'anything else opens Now');
    const fresh = c.d.link();
    assert.equal(c.link().url, fresh, 'each link request writes a fresh code');
    assert.equal((await c.get(pathOf(odd.url), {})).status, 403, 'and the one before it stops working');
    await c.d.stop();
    assert.equal(existsSync(dashboardFile(c.dataDir)), false, 'stop removes the link file');
  });

  test('the link code: valid until its own time + CODE_TTL_MS (a click spanning a refresh works), handed out only with 30 s left', async (t) => {
    const c = await boot(t);
    assert.ok(CODE_REFRESH_MS <= CODE_TTL_MS / 2);
    assert.deepEqual(c.timers.ticks.map((x) => x.ms), [CODE_REFRESH_MS / 4], 'one refresh timer, at a quarter of the refresh time');
    const tick = () => c.timers.ticks[0].fn();
    const a = c.link();
    c.clock.t = NOW + CODE_REFRESH_MS / 2; tick();
    assert.equal(c.link().url, a.url, 'not due yet: same code');
    c.clock.t = NOW + CODE_REFRESH_MS; tick();
    const b = c.link();
    assert.notEqual(b.url, a.url, 'due: the timer wrote a fresh code');
    assert.equal((await c.get(pathOf(a.url), {})).status, 303, 'the code read before the refresh still works (the click spans the tick)');
    assert.equal((await c.get(pathOf(a.url), {})).status, 403, 'once');
    // the studio's reader: at least CODE_MIN_LIFE_MS left of the newest code
    c.clock.t = NOW + CODE_REFRESH_MS + CODE_TTL_MS - CODE_MIN_LIFE_MS + 1;
    assert.deepEqual(c.link(), { tooOld: true, port: c.port }, 'less than 30 s left: not handed out, said to be too old');
    c.clock.t = NOW + CODE_REFRESH_MS + CODE_TTL_MS + 1;
    assert.equal((await c.get(pathOf(b.url), {})).status, 403, 'past its own time + TTL: refused');
    tick();
    assert.ok(c.link(), 'the next tick wrote a fresh one');
    await c.d.stop();
    assert.equal(c.timers.ticks[0], null, 'stop ends the refresh timer');
  });

  test('the link code with the clock moved back: refreshed, and an old code does not live longer', async (t) => {
    const c = await boot(t);
    const tick = () => c.timers.ticks[0].fn();
    const a = c.link(); // at NOW
    c.clock.t = NOW - CODE_REFRESH_MS; tick();
    const b = c.link();
    assert.notEqual(b.url, a.url, 'a clock moved back by the refresh time also writes a fresh code');
    c.clock.t = NOW - CODE_TTL_MS - 1;
    assert.equal((await c.get(pathOf(a.url), {})).status, 403, 'a code is not valid longer than its TTL in either direction');
    c.clock.t = NOW - CODE_REFRESH_MS;
    assert.equal((await c.get(pathOf(b.url), {})).status, 303);
  });

  test('the session cookie: Max-Age 12 h (also kept by the server); /open expires other dashboard cookies; huge headers get 431', async (t) => {
    const c = await boot(t);
    const r = await c.get(pathOf(c.link().url), { cookie: 'ujw_dash_1=x; ujw_dash_2=y; other=z; ujw_dash_note=q' });
    const set = r.headers['set-cookie'];
    assert.match(set[0], new RegExp(`^${cookieName(c.port)}=[a-f0-9]{64}; Max-Age=${SESSION_MS / 1000};`));
    assert.equal(SESSION_MS / 1000, 43200);
    assert.deepEqual(set.slice(1).map((x) => x.split(';').slice(0, 2).join(';')).sort(), ['ujw_dash_1=; Max-Age=0', 'ujw_dash_2=; Max-Age=0'], 'only other ujw_dash_<port> cookies are expired');
    const cookie = set[0].split(';')[0];
    c.clock.t = NOW + SESSION_MS;
    assert.equal((await c.get('/api/state', { cookie })).status, 200);
    c.clock.t = NOW + SESSION_MS + 1;
    assert.equal((await c.get('/api/state', { cookie })).status, 401, 'the server ends the session too');
    const big = await rawSocket(t, c.port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${c.port}\r\nCookie: ${'a'.repeat(9000)}\r\n\r\n`);
    assert.match(big, /^HTTP\/1\.1 431 /);
    assert.match(big, /too many cookies for 127\.0\.0\.1/);
  });

  test('the link file counts only for the live posting monitor: owner pid, alive, and an old file is removed at start', async (t) => {
    const dataDir = mk();
    writeFileSync(dashboardFile(dataDir), JSON.stringify({ pid: 999999, port: 5123, code: 'b'.repeat(32), codeAt: NOW }));
    own(dataDir, 999999);
    assert.equal(readDashboardLink(dataDir, { nowMs: NOW, pidAlive: () => true }).port, 5123);
    assert.equal(readDashboardLink(dataDir, { nowMs: NOW }), null, 'production check: pid 999999 is not running');
    own(dataDir, process.pid);
    assert.equal(readDashboardLink(dataDir, { nowMs: NOW, pidAlive: () => true }), null, 'its pid is not the owner\'s');
    const c = await boot(t, { dataDir });
    const l = c.link();
    assert.ok(l, 'start replaced the stale file');
    assert.equal(l.port, c.port);
    assert.equal(JSON.parse(readFileSync(dashboardFile(dataDir), 'utf8')).pid, process.pid);
  });

  test('the browser path: cookie + Origin, no token header; another Origin or no session is refused', async (t) => {
    const c = await boot(t);
    const cookie = (await c.get(pathOf(c.link().url), {})).headers['set-cookie'][0].split(';')[0];
    const y = ytQueue(c.dataDir); y.add('a'); y.patch('a', { state: 'failed', reason: 'quota' });
    const origin = `http://127.0.0.1:${c.port}`;
    const ok = await c.post('/api/retry', { platform: 'youtube', id: 'a' }, { cookie, origin, 'sec-fetch-site': 'same-origin' }, { token: false });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ytQueue(c.dataDir).get('a').state, 'queued');
    assert.equal((await c.post('/api/retry-failed', {}, { cookie, origin: 'http://localhost:1' }, { token: false })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { cookie, 'sec-fetch-site': 'cross-site' }, { token: false })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { origin }, { token: false })).status, 401, 'no session');
  });

  test('a body over 4 KB gets 413 and the connection closes (declared or streamed)', async (t) => {
    const c = await boot(t);
    const big = JSON.stringify({ platform: 'youtube', id: 'x'.repeat(5000) });
    const declared = await c.post('/api/retry', JSON.parse(big));
    assert.equal(declared.status, 413); assert.equal(declared.headers.connection, 'close');
    // streamed: more than 4096 bytes without a length; the answer is awaited, then the request is dropped (a later
    // socket error from the closed connection is expected and ignored)
    // an error before the answer fails the test with that error; one after it (the dropped connection) is ignored
    const streamed = await new Promise((resolve, reject) => {
      let settled = false;
      const req = http.request({ host: '127.0.0.1', port: c.port, method: 'POST', path: '/api/retry', headers: { host: `127.0.0.1:${c.port}`, 'x-ujwalam-token': c.d.token, 'content-type': 'application/json', 'x-ujwalam-dash': '1', 'transfer-encoding': 'chunked' } });
      req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
      req.once('response', (res) => { res.resume(); if (!settled) { settled = true; resolve(res.statusCode); } req.destroy(); });
      req.write(big);
    });
    assert.equal(streamed, 413);
    assert.equal((await c.get('/api/state')).status, 200, 'the server still answers');
  });

  test('server limits: header timeouts, connection cap', async (t) => {
    const c = await boot(t);
    // the limits as set on the server (read back, not waited for: no timing in the test)
    const s = c.d.server;
    assert.equal(s.headersTimeout, 5_000); assert.equal(s.requestTimeout, 10_000);
    assert.equal(s.maxConnections, MAX_CONNECTIONS); assert.equal(MAX_CONNECTIONS, 16);
    assert.equal(s.listenerCount('clientError'), 1);
    assert.equal(s.listenerCount('error'), 1, 'after listen: one logging error handler, not the start reject');
    const bad = await rawSocket(t, c.port, 'NOT HTTP\r\n\r\n');
    assert.match(bad, /^HTTP\/1\.1 400/);
  });

  test('a POST needs the dashboard header, a JSON body and its own Origin (CSRF)', async (t) => {
    const c = await boot(t);
    assert.equal((await c.post('/api/retry-failed', {}, { 'x-ujwalam-dash': '' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { 'content-type': 'text/plain' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { origin: `http://127.0.0.1:${c.port}` })).status, 200);
    assert.equal((await c.post('/api/retry-failed', { extra: 1 })).status, 400);
    assert.equal((await raw(c.port, { method: 'POST', url: '/api/retry-failed', body: '{}', headers: { 'content-type': 'application/json', 'x-ujwalam-dash': '1' } })).status, 401, 'no token');
  });
});

describe('D540 M2 dashboard: views and actions', () => {
  test('the state JSON: Now, Queue per platform, Posted with links, Errors with plain reasons', async (t) => {
    const c = await boot(t);
    const y = ytQueue(c.dataDir);
    y.add('q1'); y.patch('q1', { publishAt: iso(NOW + 2 * HOUR) });
    y.add('q0'); y.patch('q0', { publishAt: iso(NOW + HOUR) });
    y.add('done1'); y.patch('done1', { state: 'done', videoId: 'abcDEF12345', sentPublishAt: iso(NOW - HOUR) });
    y.add('bad1'); y.patch('bad1', { state: 'failed', reason: 'quota' });
    const g = igQueue(c.dataDir);
    g.add('ig1', iso(NOW + 3 * HOUR));
    g.add('ig2', iso(NOW - HOUR)); g.patch('ig2', { state: 'done', postedAt: iso(NOW - 30 * MIN), mediaId: 'm1' });
    g.add('ig3', iso(NOW - HOUR)); g.patch('ig3', { state: 'failed', reason: 'container-stuck' });
    mkdirSync(path.join(c.dataDir, 'tasks'), { recursive: true });
    writeFileSync(path.join(c.dataDir, 'tasks', 'upload-q9.json'), JSON.stringify({ id: 'upload-q9', state: 'running', updatedAt: NOW, title: 'Uploading a clip to YouTube (scheduled)', done: 5, total: 20, note: '5 of 20 MB sent' }));
    const s = (await c.get('/api/state')).json();
    assert.equal(s.pollMs, POLL_MS);
    assert.ok(s.pollMs <= 5000);
    assert.equal(s.now.doing, 'on'); assert.equal(s.now.held, false); assert.equal(s.now.autoPostOn, true);
    assert.match(s.now.youtube.line, /^Next YouTube post: /);
    assert.deepEqual(s.now.uploads.map((u) => [u.progress, u.note]), [[0.25, '5 of 20 MB sent']]);
    assert.deepEqual(s.queue.youtube.map((i) => [i.id, i.at]), [['q0', iso(NOW + HOUR)], ['q1', iso(NOW + 2 * HOUR)]], 'soonest first');
    assert.deepEqual(s.queue.instagram.map((i) => i.id), ['ig1']);
    assert.deepEqual(s.posted.map((i) => [i.platform, i.id, i.url]), [['instagram', 'ig2', null], ['youtube', 'done1', 'https://www.youtube.com/watch?v=abcDEF12345']]);
    assert.deepEqual(s.errors.map((i) => [i.platform, i.id]).sort(), [['instagram', 'ig3'], ['youtube', 'bad1']]);
    for (const e of s.errors) { assert.equal(typeof e.text, 'string'); assert.ok(e.text.length > 3); assert.doesNotMatch(e.text, /^[a-z-]+$/, 'a plain sentence, not a code'); }
  });

  test('the Now view says why posting holds, and why the write buttons are off', async (t) => {
    const c = await boot(t, { sinks: [{ id: 'yt', active: true }], view: { paused: false, tip: 'Ujwalam posting: waiting, a stream is live' } });
    const s = (await c.get('/api/state')).json();
    assert.equal(s.now.held, true);
    assert.deepEqual(s.now.headline, { state: 'held', text: 'Waiting: a stream is live' });
    assert.equal(s.now.doing, 'waiting, a stream is live');
    assert.equal(s.now.blocked.code, 'stream-live'); assert.match(s.now.blocked.text, /stream is live/);
    c.setLive({ unreadable: true });
    assert.equal((await c.get('/api/state')).json().now.blocked.code, 'output-state-unreadable');
    c.setLive({ sinks: [] });
    assert.equal((await c.get('/api/state')).json().now.blocked, null);
  });

  test('time left: from the first sample; null before 3 s or with no progress; 0 when done', () => {
    assert.equal(etaOf(null, 0.5, NOW), null);
    assert.equal(etaOf({ p: 0.2, at: NOW }, 0.4, NOW + 2000), null, 'under 3 s');
    assert.equal(etaOf({ p: 0.2, at: NOW }, 0.4, NOW + 10_000), 30_000, '0.2 in 10 s, 0.6 left: 30 s');
    assert.equal(etaOf({ p: 0.2, at: NOW }, 0.2, NOW + 10_000), null, 'no progress');
    assert.equal(etaOf({ p: 0.5, at: NOW }, 0.3, NOW + 10_000), null, 'went back');
    assert.equal(etaOf({ p: 0.5, at: NOW }, 1, NOW + 10_000), 0);
  });

  test('Uploading now: a task whose owner process is gone, or an old ownerless one, is not shown', () => {
    const dataDir = mk();
    const dir = path.join(dataDir, 'tasks'); mkdirSync(dir, { recursive: true });
    const w = (id, extra) => writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, kind: 'upload', title: 'Uploading', state: 'running', startedAt: NOW, updatedAt: NOW, ...extra }));
    w('upload-live', { owner: { pid: 4242, startMs: 1 } });
    w('upload-dead', { owner: { pid: 4343, startMs: 1 } });
    w('upload-old', { updatedAt: NOW - 60 * MIN });
    w('upload-new', {});
    const ids = uploadTasks(dataDir, NOW, (pid) => pid === 4242).map((x) => x.id).sort();
    assert.deepEqual(ids, ['upload-live', 'upload-new']);
  });

  test('Schedule now: refused while live or unreadable (nothing written), asked once, then the cooldown', async (t) => {
    const c = await boot(t, { sinks: [{ id: 'yt', active: true }] });
    const runNow = path.join(c.dataDir, 'posting', RUN_NOW_NAME);
    const live = await c.post('/api/schedule-now', {});
    assert.equal(live.status, 409); assert.equal(live.json().error, 'stream-live'); assert.match(live.json().text, /stream is live/);
    c.setLive({ unreadable: true });
    assert.equal((await c.post('/api/schedule-now', {})).json().error, 'output-state-unreadable');
    assert.equal(existsSync(runNow), false, 'a refusal writes nothing');
    c.setLive({ sinks: [{ id: 'rec', kind: 'record', active: true }] });
    const ok = await c.post('/api/schedule-now', {});
    assert.equal(ok.status, 200, ok.text);
    assert.equal(existsSync(runNow), true);
    assert.equal(JSON.parse(readFileSync(runNow, 'utf8')).fill, true);
    const again = await c.post('/api/schedule-now', {});
    assert.equal(again.status, 409); assert.equal(again.json().error, 'schedule-now-cooldown'); assert.ok(again.json().untilAt);
  });

  test('Schedule now is refused with auto post off', async (t) => {
    const c = await boot(t, { flags: { 'auto-post': false } });
    const r = await c.post('/api/schedule-now', {});
    assert.equal(r.status, 409); assert.equal(r.json().error, 'auto-post-off');
    const off = await boot(t, { flags: { posting: false } });
    const offState = (await off.get('/api/state')).json().now;
    assert.equal(offState.blocked.code, 'posting-off', 'the page then shows Clear off too');
    assert.deepEqual(offState.headline, { state: 'off', text: 'Off: posting is off (Ujwalam Settings > Features)' }, 'the header says off, not on');
    assert.deepEqual((await c.get('/api/state')).json().now.headline, { state: 'on', text: 'On: posts go out on time' });
    for (const u of ['/api/schedule-now', '/api/retry-failed']) assert.equal((await off.post(u, {})).json().error, 'posting-off');
    assert.equal((await off.post('/api/clear', { platform: 'youtube', id: 'a' })).json().error, 'posting-off');
  });

  test('Retry and Clear per row, and Retry failed for all; Retry is refused while live, Clear is not', async (t) => {
    const c = await boot(t, { sinks: [{ id: 'yt', active: true }] });
    const y = ytQueue(c.dataDir);
    for (const id of ['a', 'b', 'c']) { y.add(id); y.patch(id, { state: 'failed', reason: 'quota' }); }
    const g = igQueue(c.dataDir);
    g.add('i1', iso(NOW)); g.patch('i1', { state: 'failed', reason: 'container-stuck' });
    g.add('i2', iso(NOW)); g.patch('i2', { state: 'failed', reason: 'container-stuck' });
    assert.equal((await c.post('/api/retry', { platform: 'youtube', id: 'a' })).json().error, 'stream-live');
    assert.equal((await c.post('/api/retry', { platform: 'instagram', id: 'i2' })).json().error, 'stream-live');
    assert.equal(igQueue(c.dataDir).get('i2').state, 'failed');
    assert.equal(ytQueue(c.dataDir).get('a').state, 'failed');
    const clr = await c.post('/api/clear', { platform: 'youtube', id: 'b' });
    assert.equal(clr.status, 200, clr.text);
    assert.equal(ytQueue(c.dataDir).get('b').state, 'removed');
    assert.equal((await c.post('/api/clear', { platform: 'instagram', id: 'i1' })).status, 200);
    assert.equal(igQueue(c.dataDir).get('i1').state, 'dropped');
    c.setLive({ sinks: [] });
    const r = await c.post('/api/retry', { platform: 'youtube', id: 'a' });
    assert.equal(r.status, 200, r.text);
    assert.equal(ytQueue(c.dataDir).get('a').state, 'queued');
    const ri = await c.post('/api/retry', { platform: 'instagram', id: 'i2' });
    assert.equal(ri.status, 200, ri.text);
    assert.notEqual(igQueue(c.dataDir).get('i2').state, 'failed', 'the Instagram row is queued again');
    assert.equal((await c.post('/api/retry', { platform: 'instagram', id: 'i2' })).json().error, 'not-failed');
    assert.equal((await c.post('/api/retry', { platform: 'youtube', id: 'a' })).json().error, 'not-failed');
    assert.equal((await c.post('/api/retry', { platform: 'youtube', id: 'zz' })).status, 404);
    assert.equal((await c.post('/api/retry', { platform: 'tiktok', id: 'a' })).status, 400);
    assert.equal((await c.post('/api/clear', { platform: 'youtube', id: '../x' })).status, 400);
    const all = await c.post('/api/retry-failed', {});
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json().youtube.retried, 1, 'c was still failed');
    assert.equal(ytQueue(c.dataDir).get('c').state, 'queued');
  });
});

describe('D540 M2 dashboard: the page refresh', () => {
  /** poller.js in a vm, with timers the test fires by hand. */
  function poller({ hidden = false } = {}) {
    const ctx = vm.createContext({ Promise });
    vm.runInContext(readFileSync(path.join(HERE, '..', 'services', 'posting', 'dashboard', 'poller.js'), 'utf8'), ctx);
    const t = { hidden, timers: new Map(), next: 1, loads: 0, gate: null };
    const p = ctx.createPoller({
      every: 5000, hidden: () => t.hidden,
      load: () => { t.loads++; return t.gate ? t.gate.promise : Promise.resolve(); },
      setTimer: (fn, ms) => { const id = t.next++; t.timers.set(id, { fn, ms }); return id; },
      clearTimer: (id) => { t.timers.delete(id); },
    });
    t.fire = async () => { const all = [...t.timers.values()]; t.timers.clear(); for (const x of all) await x.fn(); };
    return { p, t };
  }

  test('loads, waits 5 s, loads again; stops while hidden and loads at once when shown again', async () => {
    const { p, t } = poller();
    await p.start();
    assert.equal(t.loads, 1);
    assert.deepEqual([...t.timers.values()].map((x) => x.ms), [5000], 'one timer, at most every 5 s');
    await t.fire();
    assert.equal(t.loads, 2);
    t.hidden = true; await p.visibility();
    assert.equal(t.timers.size, 0, 'hidden: no timer');
    await t.fire();
    assert.equal(t.loads, 2, 'nothing loads while hidden');
    t.hidden = false; await p.visibility();
    assert.equal(t.loads, 3, 'shown again: loads at once');
    assert.equal(t.timers.size, 1);
    p.stop();
    assert.equal(t.timers.size, 0);
  });

  test('one load at a time: no timer runs while a load is in progress', async () => {
    const { p, t } = poller();
    let release; t.gate = { promise: new Promise((r) => { release = r; }) };
    const first = p.start();
    assert.equal(p.state().busy, true);
    await p.visibility();
    assert.equal(t.loads, 1, 'a second load does not start beside the first');
    assert.equal(t.timers.size, 0);
    t.gate = null; release(); await first;
    assert.equal(t.timers.size, 1, 'the next load is planned only after the first ended');
  });

  test('a hidden tab at start loads nothing until shown', async () => {
    const { p, t } = poller({ hidden: true });
    await p.start();
    assert.equal(t.loads, 0);
    assert.equal(t.timers.size, 0);
  });
});

describe('D540 M2 dashboard: the tray and the studio', () => {
  test('Open dashboard opens only a dashboard link, with no console window', () => {
    const calls = [];
    const spawnImpl = (exe, args, o) => { calls.push([exe, args, o.windowsHide]); return { unref() {} }; };
    assert.equal(openInBrowser('http://127.0.0.1:5000/open?c=' + 'a'.repeat(32), { spawnImpl, systemRoot: 'C:\\Windows' }), true);
    assert.equal(openInBrowser('https://example.com/', { spawnImpl }), false);
    assert.equal(openInBrowser('http://127.0.0.1:5000/open?c=x" & calc', { spawnImpl }), false);
    assert.equal(openInBrowser(null, { spawnImpl }), false);
    assert.deepEqual(calls, [['C:\\Windows\\explorer.exe', ['http://127.0.0.1:5000/open?c=' + 'a'.repeat(32)], true]], 'explorer.exe by its absolute path, no rundll32');
    calls.length = 0;
    openInBrowser('http://127.0.0.1:5000/open?c=' + 'a'.repeat(32), { spawnImpl, systemRoot: '..\\evil' });
    assert.equal(calls[0][0], 'C:\\Windows\\explorer.exe', 'a relative or odd SystemRoot is not used');
  });

  test('a browser start that fails later (spawn error) is logged and opens the studio, its notice to the tray', () => {
    const child = new EventEmitter(); child.unref = () => {};
    const seen = [];
    const fn = openDashboardOr({ isUp: () => true, link: () => 'http://127.0.0.1:5000/open?c=' + 'c'.repeat(32),
      open: (u, o) => openInBrowser(u, { ...o, spawnImpl: () => child }), studio: () => { seen.push('studio'); return 'Open Ujwalam from the Start menu.'; },
      log: (l) => seen.push(l), notify: (r) => seen.push(`notice ${r}`) });
    assert.equal(fn(), null, 'started: no notice yet');
    assert.deepEqual(seen, []);
    child.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }));
    assert.equal(seen.length, 3);
    assert.match(seen[0], /browser did not start \(ENOENT\)/);
    assert.deepEqual(seen.slice(1), ['studio', 'notice Open Ujwalam from the Start menu.']);
  });

  test('a stale upload task says the poster picks the upload up again', () => {
    const t = reconcileTask({ id: 'upload-x', kind: 'upload', state: 'running', owner: { pid: 4242, startMs: 1 } }, NOW, () => false);
    assert.equal(t.state, 'failed'); assert.equal(t.note, UPLOAD_STALE_NOTE);
    assert.match(UPLOAD_STALE_NOTE, /poster picks the upload up again/);
    assert.notEqual(reconcileTask({ id: 'clip-x', kind: 'clip', state: 'running', owner: { pid: 4242, startMs: 1 } }, NOW, () => false).note, UPLOAD_STALE_NOTE);
  });

  test('the tray\'s open: the dashboard while it is up, otherwise (or when opening fails) the studio', () => {
    const seen = [];
    let up = false; let opens = true;
    const fn = openDashboardOr({ isUp: () => up, link: () => { seen.push('link'); return 'L'; }, open: (u) => { seen.push(`open ${u}`); return opens; }, studio: () => { seen.push('studio'); return 'notice'; } });
    assert.equal(fn(), 'notice'); assert.deepEqual(seen, ['studio'], 'down: the studio, no link made');
    seen.length = 0; up = true;
    assert.equal(fn(), null); assert.deepEqual(seen, ['link', 'open L']);
    seen.length = 0; opens = false;
    assert.equal(fn(), 'notice'); assert.deepEqual(seen, ['link', 'open L', 'studio']);
  });

  test('tray open-studio fallback runs openFallback and sends its notice', async () => {
    const dataDir = mk();
    const notices = [];
    const m = createPostingMonitor({ dataDir, makeChain: () => ({ tick: async () => null, afterRun: async () => null, stopTasks() {} }), nowMs: () => NOW, mono: () => 0,
      timers: { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} }, tray: (l) => notices.push(l), openStudio: () => null, openFallback: () => 'Ujwalam is already open.', pidAlive: () => true, startCheck: () => 'same' });
    assert.equal(m.start().started, true);
    assert.equal(m.control('open-studio'), true);
    assert.ok(notices.includes('notice Ujwalam is already open.'));
    await m.stop('done');
  });
  test('trayUrlOpener emits open-url only for canonical loopback dashboard links', () => {
    const sent = [];
    const openViaTray = trayUrlOpener((l) => sent.push(l));
    const good = 'http://127.0.0.1:49684/open?c=' + 'a'.repeat(48);
    const fn = openDashboardOr({ isUp: () => true, link: () => good, open: openViaTray, studio: () => 'studio-fallback' });
    assert.equal(fn(), null);
    assert.deepEqual(sent, [`open-url ${good}`]);
    for (const badUrl of [
      null,
      'https://example.com/',
      'http://127.0.0.1:0/open?c=' + 'a'.repeat(32),
      'http://127.0.0.1:00080/open?c=' + 'a'.repeat(32),
      'http://127.0.0.1:65536/open?c=' + 'a'.repeat(32),
      'http://127.0.0.1:5000/open?c=' + 'a'.repeat(32) + '&x=1',
      'http://127.0.0.1:5000/open?c=' + 'a'.repeat(32) + '#frag',
      'http://127.0.0.1:5000/open?c=' + 'g'.repeat(32),
    ]) {
      const bad = openDashboardOr({ isUp: () => true, link: () => badUrl, open: openViaTray, studio: () => 'studio-fallback' });
      assert.equal(bad(), 'studio-fallback', `rejected ${String(badUrl)}`);
    }
    assert.equal(sent.length, 1);
  });
  test('the monitor\'s view and live check for the dashboard; the tray\'s open goes through openStudio', () => {
    const dataDir = mk();
    const notices = [];
    const m = createPostingMonitor({ dataDir, makeChain: () => ({ tick: async () => null, afterRun: async () => null, stopTasks() {} }), nowMs: () => NOW, mono: () => 0,
      timers: { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} }, tray: (l) => notices.push(l), openStudio: () => null, pidAlive: () => true, startCheck: () => 'same' });
    assert.deepEqual(m.view(), { paused: false, tip: '', passes: 0, stopped: false });
    assert.equal(m.liveStatus().unreadable, true, 'no process scan yet: unreadable, so a write is refused');
    assert.equal(m.control('open'), true);
    assert.deepEqual(notices, [], 'the dashboard opened: no notice');
  });

  test('GET ui/api/posts/dashboard-link: the link while the monitor runs, refused otherwise', async () => {
    const KEY = 'k'.repeat(48);
    const dataDir = mk();
    const flags = createFlags({ dataDir });
    for (const id of ['posting', 'auto-post']) flags.set(id, true);
    let running = true;
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const srv = createStudioServer({ uiRoot: UI, core, host: createFakeHost(), launchKey: KEY, dataDir, flags, feedbackDir: mk(), now: () => NOW,
      monitorView: () => ({ running, paused: false, since: NOW }),
      youtube: { auth: { status: async () => ({ signedIn: false, hasClient: true }) }, outputsStatus: async () => ({ sinks: [] }), fetchImpl: async () => { throw new Error('no network in tests'); } } });
    const { port } = await srv.listen();
    try {
      const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
      const get = () => raw(port, { url: '/ui/api/posts/dashboard-link', headers: { cookie } });
      assert.equal((await get()).json().error, 'dashboard-off', 'no link file yet');
      own(dataDir);
      writeFileSync(path.join(dataDir, 'posting', DASH_NAME), JSON.stringify({ pid: process.pid, port: 5123, code: 'b'.repeat(32), codeAt: NOW }));
      const ok = await get();
      assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.json().url, `http://127.0.0.1:5123/open?c=${'b'.repeat(32)}`);
      writeFileSync(path.join(dataDir, 'posting', DASH_NAME), JSON.stringify({ pid: process.pid, port: 5123, code: 'b'.repeat(32), codeAt: NOW - CODE_TTL_MS }));
      const old = await get();
      assert.equal(old.status, 409); assert.equal(old.json().error, 'dashboard-link-old');
      assert.match(old.json().text, /Try again in a few seconds/);
      running = false;
      assert.equal((await get()).status, 409, 'the monitor is not running: no link');
    } finally { await srv.close(); }
  });
});
