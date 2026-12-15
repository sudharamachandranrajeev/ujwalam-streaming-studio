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
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QUEUE_NAME, RUN_NOW_NAME, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { COOKIE, DASH_NAME, POLL_MS, createDashboard, dashboardFile, readDashboardLink } from '../services/posting/dashboard.mjs';
import { IG_QUEUE_NAME, createInstagramQueue } from '../services/posting/instagram-queue.mjs';
import { createPostingMonitor, openInBrowser } from '../services/posting/monitor.mjs';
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

const dashes = [];
after(async () => { for (const d of dashes) await d.stop(); });
/** A dashboard on a temp data dir: sinks = the live status its buttons check (null: unreadable). */
async function boot({ sinks = [], flags = {}, dataDir = mk() } = {}) {
  const on = { posting: true, 'auto-post': true, 'instagram-autopost': true, ...flags };
  let status = sinks === null ? { unreadable: true } : { sinks };
  const d = createDashboard({ dataDir, nowMs: () => NOW, view: () => ({ paused: false, tip: 'Ujwalam posting: on', passes: 0 }), liveStatus: () => status, flagOn: (n) => on[n] === true });
  dashes.push(d);
  const { port } = await d.start();
  const auth = { 'x-ujwalam-token': d.token };
  const get = (u, headers = auth) => raw(port, { url: u, headers });
  const post = (u, b, headers = {}) => raw(port, { method: 'POST', url: u, body: JSON.stringify(b), headers: { ...auth, 'content-type': 'application/json', 'x-ujwalam-dash': '1', ...headers } });
  return { d, port, dataDir, get, post, setLive: (s) => { status = s; } };
}

describe('D540 M2 dashboard: who may open it', () => {
  test('no token, a wrong token and a wrong Host are refused; the right token is served; no CORS header ever', async () => {
    const c = await boot();
    const none = await c.get('/api/state', {});
    assert.equal(none.status, 401);
    assert.match(none.text, /Open the dashboard from the Ujwalam posting icon/);
    assert.equal((await c.get('/api/state', { 'x-ujwalam-token': 'f'.repeat(64) })).status, 401);
    assert.equal((await c.get('/api/state', { 'x-ujwalam-token': c.d.token.slice(1) })).status, 401, 'a shorter token is refused too');
    assert.equal((await c.get('/', { cookie: `${COOKIE}=nope` })).status, 401);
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

  test('the one-time link sets an HttpOnly SameSite=Strict cookie, then works only once; the link file follows it', async () => {
    const c = await boot();
    const first = readDashboardLink(c.dataDir);
    assert.ok(first, 'the link file is written at start');
    assert.equal(first.port, c.port);
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/open\?c=[a-f0-9]{32}$/);
    assert.equal(first.url, c.d.link());
    const file = JSON.parse(readFileSync(dashboardFile(c.dataDir), 'utf8'));
    assert.equal(file.token, undefined, 'the session token itself is never in the file');
    assert.equal((await c.get('/open?c=' + '0'.repeat(32), {})).status, 403, 'a wrong code');
    const used = await c.get(new URL(first.url).pathname + new URL(first.url).search, {});
    assert.equal(used.status, 303);
    assert.equal(used.headers.location, '/');
    const set = used.headers['set-cookie'][0];
    assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\//);
    const cookie = set.split(';')[0];
    const page = await c.get('/', { cookie });
    assert.equal(page.status, 200);
    assert.match(page.text, /<script src="\/dashboard\.js"><\/script>/);
    assert.doesNotMatch(page.text, /https?:\/\/(?!127)/, 'no CDN or outside link in the page');
    assert.equal((await c.get('/api/state', { cookie })).status, 200);
    assert.equal((await c.get(new URL(first.url).pathname + new URL(first.url).search, {})).status, 403, 'the same link again is refused');
    const next = readDashboardLink(c.dataDir);
    assert.notEqual(next.url, first.url, 'a new code replaces the used one');
    assert.equal((await c.get(new URL(next.url).pathname + new URL(next.url).search, {})).status, 303);
    assert.equal(readDashboardLink(c.dataDir, { pidAlive: () => false }), null, 'a dead monitor\'s file is ignored');
    await c.d.stop();
    assert.equal(existsSync(dashboardFile(c.dataDir)), false, 'stop removes the link file');
  });

  test('a POST needs the dashboard header, a JSON body and its own Origin (CSRF)', async () => {
    const c = await boot();
    assert.equal((await c.post('/api/retry-failed', {}, { 'x-ujwalam-dash': '' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { 'content-type': 'text/plain' })).status, 403);
    assert.equal((await c.post('/api/retry-failed', {}, { origin: `http://127.0.0.1:${c.port}` })).status, 200);
    assert.equal((await c.post('/api/retry-failed', { extra: 1 })).status, 400);
    assert.equal((await raw(c.port, { method: 'POST', url: '/api/retry-failed', body: '{}', headers: { 'content-type': 'application/json', 'x-ujwalam-dash': '1' } })).status, 401, 'no token');
  });
});

describe('D540 M2 dashboard: views and actions', () => {
  test('the state JSON: Now, Queue per platform, Posted with links, Errors with plain reasons', async () => {
    const c = await boot();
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
    writeFileSync(path.join(c.dataDir, 'tasks', 'upload-q9.json'), JSON.stringify({ id: 'upload-q9', state: 'running', title: 'Uploading a clip to YouTube (scheduled)', done: 5, total: 20, note: '5 of 20 MB sent' }));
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

  test('the Now view says why posting holds', async () => {
    const dataDir = mk();
    const d = createDashboard({ dataDir, nowMs: () => NOW, view: () => ({ paused: false, tip: 'Ujwalam posting: waiting, a stream is live' }), liveStatus: () => ({ sinks: [] }), flagOn: () => true });
    dashes.push(d);
    const { port } = await d.start();
    const s = (await raw(port, { url: '/api/state', headers: { 'x-ujwalam-token': d.token } })).json();
    assert.equal(s.now.held, true);
    assert.equal(s.now.doing, 'waiting, a stream is live');
  });

  test('Schedule now: refused while live or unreadable (nothing written), asked once, then the cooldown', async () => {
    const c = await boot({ sinks: [{ id: 'yt', active: true }] });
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

  test('Schedule now is refused with auto post off', async () => {
    const c = await boot({ flags: { 'auto-post': false } });
    const r = await c.post('/api/schedule-now', {});
    assert.equal(r.status, 409); assert.equal(r.json().error, 'auto-post-off');
    const off = await boot({ flags: { posting: false } });
    for (const u of ['/api/schedule-now', '/api/retry-failed']) assert.equal((await off.post(u, {})).json().error, 'posting-off');
    assert.equal((await off.post('/api/clear', { platform: 'youtube', id: 'a' })).json().error, 'posting-off');
  });

  test('Retry and Clear per row, and Retry failed for all; Retry is refused while live, Clear is not', async () => {
    const c = await boot({ sinks: [{ id: 'yt', active: true }] });
    const y = ytQueue(c.dataDir);
    for (const id of ['a', 'b', 'c']) { y.add(id); y.patch(id, { state: 'failed', reason: 'quota' }); }
    const g = igQueue(c.dataDir);
    g.add('i1', iso(NOW)); g.patch('i1', { state: 'failed', reason: 'container-stuck' });
    assert.equal((await c.post('/api/retry', { platform: 'youtube', id: 'a' })).json().error, 'stream-live');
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
    assert.equal(openInBrowser('http://127.0.0.1:5000/open?c=' + 'a'.repeat(32), { spawnImpl }), true);
    assert.equal(openInBrowser('https://example.com/', { spawnImpl }), false);
    assert.equal(openInBrowser('http://127.0.0.1:5000/open?c=x" & calc', { spawnImpl }), false);
    assert.equal(openInBrowser(null, { spawnImpl }), false);
    assert.deepEqual(calls, [['rundll32.exe', ['url.dll,FileProtocolHandler', 'http://127.0.0.1:5000/open?c=' + 'a'.repeat(32)], true]]);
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
      writeFileSync(path.join(dataDir, 'posting', DASH_NAME), JSON.stringify({ pid: process.pid, port: 5123, code: 'b'.repeat(32), atMs: NOW }));
      const ok = await get();
      assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.json().url, `http://127.0.0.1:5123/open?c=${'b'.repeat(32)}`);
      running = false;
      assert.equal((await get()).status, 409, 'the monitor is not running: no link');
    } finally { await srv.close(); }
  });
});
