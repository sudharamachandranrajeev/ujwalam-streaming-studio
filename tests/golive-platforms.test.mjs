// SPDX-License-Identifier: GPL-3.0-or-later
// D520: the Go live window's platform list, the one shared "Go live here" switch, per-platform details and quality, and
// custom RTMP/RTMPS servers. Pure helpers plus the UI server over loopback with a fake host and in-memory credential
// stores. Never contacts a platform; nothing goes live.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createMemoryStores } from '../services/platform-connect/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { seedSetup } from '../services/studio-ui/stream-setup.mjs';
import { abilitiesOf, availableFromHostError, customProblem, platformRows, qualityChoices, qualityFit, rungsInUse } from '../services/studio-ui/golive-platforms.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'k'.repeat(48);
const SECRET = 'live_secret_key_value_123'; // lint-allow: secret (a made-up test marker, not a credential)
const tmp = [];
const servers = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8'), json() { return JSON.parse(this.text); } }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function boot() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-glp-')); tmp.push(dataDir);
  const f = createFlags({ dataDir });
  for (const id of ['stream-settings', 'outputs-panel']) f.set(id, true);
  const fake = createFakeHost({ outputsReady: true });
  const calls = [];
  const host = { describe: () => fake.describe(), call: async (m, p) => { if (m !== 'host.status' && m !== 'outputs.status') calls.push([m, p]); return fake.call(m, p); } };
  const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
  const mem = createMemoryStores({});
  const logs = [];
  const srv = createStudioServer({ uiRoot: path.join(REPO, 'ui'), core, host, launchKey: KEY, dataDir, limits: { statusPollMs: 30 },
    connect: { storeFor: mem.storeFor }, tcpAnswers: async () => false, botConfig: () => ({}), log: (l) => logs.push(String(l)) });
  servers.push(srv);
  const { port } = await srv.listen();
  const r = await new Promise((res, rej) => { http.get({ host: '127.0.0.1', port, path: `/login?k=${KEY}`, headers: { host: `127.0.0.1:${port}` } }, (x) => { x.resume(); res(x); }).on('error', rej); });
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).json().csrf;
  const get = (url) => raw(port, { url, headers: { cookie } });
  const post = (url, b) => raw(port, { method: 'POST', url, body: JSON.stringify(b),
    headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
  return { dataDir, fake, calls, mem, logs, get, post };
}
const settle = () => new Promise((r) => setTimeout(r, 120));
const rowsOf = async (c) => (await c.get('/ui/api/golive/platforms')).json();
const on = (b) => Object.fromEntries(b.rows.map((r) => [r.id, r.on]));
const allFiles = (d) => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? allFiles(p) : [p]; });

describe('platform rows (pure)', () => {
  test('what each platform can set here, and the plain reason where it cannot', () => {
    assert.match(abilitiesOf('kick').title, /^Set on Kick's website/);
    assert.match(abilitiesOf('twitch').category, /^Set on Twitch's website/);
    assert.ok(!abilitiesOf('youtube').title, 'YouTube titles are set here');
    const rows = platformRows(seedSetup());
    const k = rows.find((r) => r.id === 'kick');
    assert.equal(k.title.can, false);
    assert.match(k.title.reason, /Kick's website/);
  });

  test('quality: only sizes inside the platform limits (data/platforms), bitrate kept under its maximum', () => {
    const s = seedSetup();
    delete s.outputs.find((o) => o.id === 'twitch').video;
    const ch = qualityChoices(s, 'twitch');
    assert.deepEqual(ch.filter((c) => c.ok).map((c) => c.output), ['720p', '1080p']);
    for (const c of ch) assert.ok(c.bitrateKbps <= 6000, JSON.stringify(c));
    const row = platformRows(s).find((r) => r.id === 'twitch');
    assert.equal(row.quality.bitrateKbps, 6000, 'the current choice is one the list offers');
  });

  test("another output's fault never greys this output's sizes", () => {
    const s = seedSetup();
    s.outputs.push({ ...s.outputs[0] }); // a duplicate id: a fault of outputs[4], not of twitch
    assert.ok(qualityChoices(s, 'twitch').some((c) => c.ok));
  });

  test('identical qualities share one encoder; a new distinct quality adds one; too many for the card says so in words', () => {
    const s = seedSetup();
    const base = rungsInUse(s).length;
    const same = qualityFit(s, 'kick', { output: '1080p', bitrateKbps: 6000 }, { available: base });
    assert.equal(same.ok, true, 'twitch and kick at the same quality share one rung');
    const more = qualityFit(s, 'kick', { output: '720p', bitrateKbps: 4000 }, { available: base });
    assert.equal(more.ok, false);
    assert.equal(more.needed, base + 1);
    assert.match(more.text, /^This graphics card has room for /);
    assert.equal(more.nearest.output, '1080p');
    assert.equal(availableFromHostError('NVENC sessions available: 3, needed: 4'), 3);
  });

  test('custom server checks: rtmp(s) only, a key with no spaces', () => {
    assert.match(customProblem({ name: 'x', server: 'http://a', key: 'k' }), /rtmp:\/\/ or rtmps:\/\//);
    assert.match(customProblem({ name: 'x', server: 'rtmps://a/app', key: 'a b' }), /no spaces/);
    assert.match(customProblem({ name: 'x', server: 'rtmps://a/app', key: 'abc\x00def' }), /control characters/);
    assert.equal(customProblem({ name: 'x', server: 'rtmps://a/app', key: 'k' }), '');
  });
});

describe('one shared switch (server)', () => {
  test('off air: the switch saves; the next Go live window ticks exactly that set (last stream = pre-ticks)', async () => {
    const c = await boot();
    assert.equal((await c.post('/ui/api/outputs/toggle', { id: 'kick', on: false })).status, 200);
    const b = await rowsOf(c);
    assert.equal(on(b).kick, false);
    assert.equal(on(b).twitch, true);
    assert.equal(c.calls.filter(([m]) => m.startsWith('stream.')).length, 0, 'nothing started off air');
  });

  test('Settings Save never changes a switch flipped elsewhere', async () => {
    const c = await boot();
    const setup = (await c.get('/ui/api/stream/setup')).json().setup;
    assert.equal((await c.post('/ui/api/stream/setup', { setup })).status, 200);
    await c.post('/ui/api/outputs/toggle', { id: 'kick', on: false });
    // a Settings page opened before the flip saves its stale copy (kick still on)
    assert.equal((await c.post('/ui/api/stream/setup', { setup })).status, 200);
    assert.equal(on(await rowsOf(c)).kick, false);
  });

  test('live: switching one off stops only that one; switching it on joins only that one; the others are untouched', async () => {
    const c = await boot();
    await c.fake.call('stream.start', {});
    await settle();
    await c.post('/ui/api/outputs/toggle', { id: 'kick', on: false });
    assert.deepEqual(c.calls, [['stream.stop', { sinks: ['kick'] }]]);
    const live = await rowsOf(c);
    assert.equal(live.live, true);
    assert.equal(on(live).kick, false);
    assert.equal(on(live).twitch, true);
    await c.post('/ui/api/outputs/toggle', { id: 'kick', on: true });
    assert.deepEqual(c.calls.at(-1), ['stream.start', { sinks: ['kick'] }]);
    const st = Object.fromEntries((await c.fake.call('outputs.status', {})).sinks.map((x) => [x.id, x.state]));
    assert.deepEqual([st['youtube-h'], st['youtube-v'], st.twitch, st.kick], ['live', 'live', 'live', 'live']);
  });

  test('a title set for one platform overrides the shared one; Kick refuses a title with its reason', async () => {
    const c = await boot();
    assert.equal((await c.post('/ui/api/golive/platforms/details', { sharedTitle: 'Shared' })).status, 200);
    assert.equal((await c.post('/ui/api/golive/platforms/details', { id: 'youtube-h', title: 'Own' })).status, 200);
    const k = await c.post('/ui/api/golive/platforms/details', { id: 'kick', title: 'x' });
    assert.equal(k.status, 422);
    assert.match(k.text, /Kick's website/);
    const b = await rowsOf(c);
    assert.equal(b.sharedTitle, 'Shared');
    assert.equal(b.rows.find((r) => r.id === 'youtube-h').title.value, 'Own');
  });
});

describe('custom RTMP/RTMPS server', () => {
  test('the key goes to the credential store only: never in a file, a log line or an answer', async () => {
    const c = await boot();
    const r = await c.post('/ui/api/golive/custom', { name: 'Backup', server: 'rtmps://live.example.invalid/app', key: SECRET });
    assert.equal(r.status, 200, r.text);
    assert.ok(!r.text.includes(SECRET));
    const id = r.json().id;
    assert.equal(c.mem.map.get(`Ujwalam/stream/${id}`), SECRET);
    assert.equal(c.mem.map.get(`Ujwalam/stream/${id}-server`), 'rtmps://live.example.invalid/app');
    for (const f of allFiles(c.dataDir)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), f);
    assert.ok(!c.logs.join('\n').includes(SECRET));
    const b = await rowsOf(c);
    assert.ok(!JSON.stringify(b).includes(SECRET));
    assert.equal(b.rows.find((x) => x.id === id).platform, 'custom');
  });

  test('added while live: saved switched off, nothing joins (only the join card / outputs/toggle joins it)', async () => {
    const c = await boot();
    await c.fake.call('stream.start', {});
    await settle();
    const r = await c.post('/ui/api/golive/custom', { name: 'Backup', server: 'rtmps://live.example.invalid/app', key: SECRET });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json().enabled, false);
    await settle();
    assert.ok(!c.calls.some(([m, p]) => m === 'stream.start' && JSON.stringify(p).includes(r.json().id)), JSON.stringify(c.calls));
    const row = (await rowsOf(c)).rows.find((x) => x.id === r.json().id);
    assert.equal(row.on, false);
  });

  test('two adds at the same time: two ids, both keys intact', async () => {
    const c = await boot();
    const [a, b] = await Promise.all([
      c.post('/ui/api/golive/custom', { name: 'A', server: 'rtmps://a.example.invalid/app', key: 'keyA' }),
      c.post('/ui/api/golive/custom', { name: 'B', server: 'rtmps://b.example.invalid/app', key: 'keyB' }),
    ]);
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assert.notEqual(a.json().id, b.json().id);
    assert.equal(c.mem.map.get(`Ujwalam/stream/${a.json().id}`), 'keyA');
    assert.equal(c.mem.map.get(`Ujwalam/stream/${b.json().id}`), 'keyB');
    const ids = (await rowsOf(c)).rows.map((x) => x.id);
    assert.ok(ids.includes(a.json().id) && ids.includes(b.json().id));
  });

  test('quality route takes only id, output and an integer bitrate', async () => {
    const c = await boot();
    for (const b of [{ id: 'twitch', output: '720p', bitrateKbps: '6000' }, { id: 'twitch', output: '720p', bitrateKbps: 6000, x: 1 }, { id: 'twitch', bitrateKbps: 6000 }]) {
      assert.equal((await c.post('/ui/api/golive/platforms/quality', b)).status, 400, JSON.stringify(b));
    }
    assert.equal((await c.post('/ui/api/golive/platforms/quality', { id: 'twitch', output: '720p', bitrateKbps: 4500 })).status, 200);
  });

  test('server address path: plain URL characters only', () => {
    for (const s of ['rtmps://a.example/app?x=1', 'rtmps://a.example/a\u0007b', 'rtmps://a.example/a"b', 'rtmps://a.example/a#b']) {
      assert.match(customProblem({ name: 'x', server: s, key: 'k' }), /rtmp:\/\//, s);
    }
    assert.equal(customProblem({ name: 'x', server: 'rtmps://a.example:443/live-2/app_x.y~z', key: 'k' }), '');
  });

  test('a bad address is refused in words and nothing is stored', async () => {
    const c = await boot();
    const r = await c.post('/ui/api/golive/custom', { name: 'Backup', server: 'http://x', key: SECRET });
    assert.equal(r.status, 422);
    assert.match(r.text, /rtmp:\/\/ or rtmps:\/\//);
    assert.equal(c.mem.map.size, 0);
  });
});
