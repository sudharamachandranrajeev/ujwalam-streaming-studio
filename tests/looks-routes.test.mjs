// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Looks routes (D517, L0) through the real studio server: read an item's schema and values, save (checked
// against the schema; anything else refused), reset, category choice, previews (never on air; retry once, then a plain
// message; cached by item + params), and the elements library (category confirm, scan refused on air).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createTasks } from '../services/studio-ui/tasks.mjs';
import { createPreviewQueue, defaultRenderers, previewKey } from '../services/looks/previews.mjs';
import { runScan } from '../services/looks/elements.mjs';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const UI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'ui');
const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function req(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    if (payload !== null) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(payload); }
    const r = http.request({ host: '127.0.0.1', port, method, path: route, headers: h }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let json = null; try { json = raw ? JSON.parse(raw) : null; } catch { json = null; } resolve({ status: res.statusCode, json, headers: res.headers }); });
    });
    r.on('error', reject);
    if (payload !== null) r.write(payload);
    r.end();
  });
}
async function login(port, key) {
  const r = await req(port, 'GET', `/login?k=${key}`);
  const raw = String(r.headers['set-cookie']?.[0] ?? '').split(';')[0];
  const s = await req(port, 'GET', '/ui/api/session', { headers: { Cookie: raw } });
  const origin = `http://127.0.0.1:${port}`;
  return {
    get: (p) => req(port, 'GET', p, { headers: { Cookie: raw, 'Sec-Fetch-Site': 'same-origin' } }),
    post: (p, body) => req(port, 'POST', p, { headers: { Cookie: raw, Origin: origin, 'X-Ujwalam-Csrf': s.json.csrf, 'Sec-Fetch-Site': 'same-origin' }, body }),
  };
}
const until = async (fn, ms = 3000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await new Promise((r) => setTimeout(r, 20)); } };

describe('Looks routes (D517 L0)', () => {
  const dirs = [];
  const servers = [];
  after(() => { servers.forEach((s) => s.close()); dirs.forEach((d) => rmSync(d, { recursive: true, force: true })); });

  async function env({ live = false, renderers = null, scan = null } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-looks-r-')); dirs.push(dataDir);
    const state = { live, calls: 0, engine: false };
    const tasks = createTasks({ dataDir: null });
    const isOnAir = async () => state.live;
    const previews = createPreviewQueue({ dataDir, isOnAir, engineBusy: async () => state.engine, tasks, livePollMs: 20, stuckMs: 500, graceMs: 300,
      renderers: renderers ?? { file: async (job, tmp) => { state.calls += 1; writeFileSync(path.join(tmp, 'frame-01.png'), PNG1); }, 'host-fx': async (job, tmp) => { state.calls += 1; writeFileSync(path.join(tmp, 'frame-01.png'), PNG1); } } });
    const key = 's'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core: { describe: () => ({ available: false }), call: async () => null, confirm: async () => null },
      host: createFakeHost({ outputsReady: true }), launchKey: key, dataDir, flags: createFlags({ dataDir }), tasks, limits: { statusPollMs: 5000 },
      looksOnAir: isOnAir, looks: { previews, scanLivePollMs: 20, ...(scan ? { scan, python: () => 'python' } : {}) } });
    const { port } = await srv.listen(); servers.push(srv);
    return { api: await login(port, key), dataDir, state, tasks };
  }

  test('item: schema controls and values; save checked against the schema; reset; settings.json keeps it under looks', async () => {
    const { api, dataDir } = await env();
    const g = await api.get('/ui/api/look-settings/item?category=game-effects&id=lfx-kill-slam');
    assert.equal(g.status, 200);
    assert.deepEqual(g.json.controls.map((c) => [c.key, c.kind]), [['showMs', 'number'], ['caption', 'string']]);
    assert.equal(g.json.values.showMs, 1300);
    assert.ok(g.json.items.some((x) => x.id === 'lfx-kill-slam'));
    const ok = await api.post('/ui/api/look-settings/item', { op: 'save', category: 'game-effects', id: 'lfx-kill-slam', params: { showMs: 2000 } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.values.showMs, 2000);
    assert.deepEqual(ok.json.overridden, ['showMs']);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).looks, { 'game-effects': { 'lfx-kill-slam': { params: { showMs: 2000 } } } });
    for (const params of [{ showMs: 99999 }, { showMs: '2000' }, { nope: 1 }, { caption: 'x'.repeat(40) }]) {
      const bad = await api.post('/ui/api/look-settings/item', { op: 'save', category: 'game-effects', id: 'lfx-kill-slam', params });
      assert.equal(bad.status, 400, JSON.stringify(params));
      assert.equal(bad.json.error, 'invalid');
    }
    assert.equal((await api.post('/ui/api/look-settings/item', { op: 'save', category: 'game-effects', id: 'lfx-kill-slam', params: {}, extra: 1 })).status, 400);
    assert.equal((await api.post('/ui/api/look-settings/item', { op: 'save', category: 'game-effects', id: 'no-such', params: {} })).status, 404);
    assert.equal((await api.get('/ui/api/look-settings/item?category=nope&id=lfx-kill-slam')).status, 404);
    const r = await api.post('/ui/api/look-settings/item', { op: 'reset', category: 'game-effects', id: 'lfx-kill-slam' });
    assert.equal(r.json.values.showMs, 1300);
    assert.equal('looks' in JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')), false);
  });

  test('choice: fixed / random from ticked items of the category only', async () => {
    const { api } = await env();
    const ok = await api.post('/ui/api/look-settings/choice', { category: 'game-effects', mode: 'random', ticked: ['lfx-kill-slam', 'lfx-spark-hit'] });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(ok.json.choice, { mode: 'random', ticked: ['lfx-kill-slam', 'lfx-spark-hit'] });
    assert.equal((await api.post('/ui/api/look-settings/choice', { category: 'game-effects', mode: 'random', ticked: ['stinger-cyan-grid'] })).status, 400);
    assert.equal((await api.post('/ui/api/look-settings/choice', { category: 'game-effects', mode: 'fixed', ticked: [] })).status, 400);
  });

  test('preview: made off air, cached by item and params, a changed value makes a new one', async () => {
    const { api, state } = await env();
    const p = await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-cyan-grid' });
    assert.equal(p.status, 200);
    const ready = await until(async () => { const s = await api.get('/ui/api/look-settings/preview?category=transitions&id=stinger-cyan-grid'); return s.json.state === 'ready' && s.json; });
    assert.ok(ready && ready.frames.length === 1 && ready.frames[0].startsWith('data:image/png;base64,'));
    await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-cyan-grid' });
    assert.equal(state.calls, 1, 'cached: not made again');
    const none = await api.post('/ui/api/look-settings/preview', { category: 'overlays', id: 'alert-box' });
    assert.equal(none.json.state, 'none');
  });

  test('preview: never on air (the card says after the stream), made once the stream ends', async () => {
    const { api, state } = await env({ live: true });
    const p = await api.post('/ui/api/look-settings/preview', { category: 'game-effects', id: 'lfx-kill-slam' });
    assert.ok(['queued', 'after-stream'].includes(p.json.state));
    const s = await until(async () => { const x = await api.get('/ui/api/look-settings/preview?category=game-effects&id=lfx-kill-slam'); return x.json.state === 'after-stream' && x.json; });
    assert.equal(s.text, 'The preview is made after the stream.');
    assert.equal(state.calls, 0);
    state.live = false;
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings/preview?category=game-effects&id=lfx-kill-slam')).json.state === 'ready'));
  });

  test('preview: a failing render is tried once more, then a plain message; the task manager shows the jobs', async () => {
    let n = 0;
    const { api, tasks } = await env({ renderers: { file: async () => { n += 1; throw new Error('boom'); } } });
    await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-neon-glitch' });
    const s = await until(async () => { const x = await api.get('/ui/api/look-settings/preview?category=transitions&id=stinger-neon-glitch'); return x.json.state === 'failed' && x.json; });
    assert.equal(s.text, 'The preview could not be made. The look itself still works.');
    assert.equal(n, 2);
    assert.equal(tasks.list().filter((t) => t.kind === 'preview').length, 2);
  });

  test('preview: a render that ignores the stop counts as failed and is not tried again (it may still hold the GPU)', async () => {
    let n = 0;
    const { api } = await env({ renderers: { file: () => { n += 1; return new Promise(() => {}); } } });
    await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-synthwave-sweep' });
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings/preview?category=transitions&id=stinger-synthwave-sweep')).json.state === 'failed', 4000));
    assert.equal(n, 1);
  });

  test('elements: library listed, category confirmed, scan refused on air and run off air as one task', async () => {
    let ran = 0;
    const scan = async ({ dataDir, onProgress }) => {
      ran += 1; onProgress({ done: 1, total: 1 });
      mkdirSync(path.join(dataDir, 'looks', 'elements', 'items'), { recursive: true });
      writeFileSync(path.join(dataDir, 'looks', 'elements', 'items', 'imp-aaaaaaaaaaaa-1.png'), PNG1);
      writeFileSync(path.join(dataDir, 'looks', 'elements', 'library.json'), JSON.stringify({ version: 1, sources: {}, items: [
        { id: 'imp-aaaaaaaaaaaa-1', name: 'Badge', kind: 'image', file: 'items/imp-aaaaaaaaaaaa-1.png', suggested: 'overlays', category: null },
        { id: 'imp-bbbbbbbbbbbb-1', name: 'Song', kind: 'audio', file: null, suggested: 'music', category: null }] }));
      return { ok: true, code: 'done', added: 2, failed: 0, skipped: 0 };
    };
    const { api, state, tasks } = await env({ live: true, scan });
    const refused = await api.post('/ui/api/look-settings/elements', { op: 'scan' });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, 'on-air');
    state.live = false;
    const ok = await api.post('/ui/api/look-settings/elements', { op: 'scan' });
    assert.equal(ok.status, 200);
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings')).json.library.items.length === 2));
    assert.equal(ran, 1);
    assert.ok(tasks.list().some((t) => t.kind === 'import' && t.state === 'done'));
    const look = (await api.get('/ui/api/look-settings')).json;
    assert.equal(look.categories.length, 10);
    assert.equal(look.categories.find((c) => c.id === 'imported').built, true);
    assert.equal((await api.post('/ui/api/look-settings/elements', { op: 'category', id: 'imp-aaaaaaaaaaaa-1', category: 'alerts' })).json.library.items[0].category, 'alerts');
    assert.equal((await api.post('/ui/api/look-settings/elements', { op: 'category', id: 'imp-aaaaaaaaaaaa-1', category: 'nope' })).status, 400);
    assert.equal((await api.post('/ui/api/look-settings/elements', { op: 'category', id: 'imp-cccccccccccc-1', category: 'alerts' })).status, 404);
    const pv = await api.post('/ui/api/look-settings/preview', { category: 'imported', id: 'imp-aaaaaaaaaaaa-1' });
    assert.ok(['queued', 'rendering', 'ready'].includes(pv.json.state));
    assert.equal((await api.post('/ui/api/look-settings/preview', { category: 'imported', id: 'imp-bbbbbbbbbbbb-1' })).json.text, 'Music has no picture.');
  });

  test('preview: a stuck render is stopped and waited for before the retry: one render at a time, then failed', async () => {
    let active = 0, most = 0, aborts = 0;
    const file = async (job, tmp, { signal }) => {
      active += 1; most = Math.max(most, active);
      await new Promise((r) => signal.addEventListener('abort', () => { aborts += 1; setTimeout(r, 60); }, { once: true })); // the child takes a moment to end
      active -= 1;
    };
    const { api } = await env({ renderers: { file } });
    await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-synthwave-sweep' });
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings/preview?category=transitions&id=stinger-synthwave-sweep')).json.state === 'failed', 5000));
    assert.equal(aborts, 2, 'each stuck try is told to stop');
    assert.equal(most, 1, 'the retry starts only after the stuck render ended');
  });

  test('preview: a game-effect preview waits while the studio engine runs (other previews go on); it says it shows the look as it ships', async () => {
    const { api, state } = await env();
    state.engine = true;
    await api.post('/ui/api/look-settings/preview', { category: 'game-effects', id: 'lfx-kill-slam' });
    const w = await until(async () => { const x = await api.get('/ui/api/look-settings/preview?category=game-effects&id=lfx-kill-slam'); return x.json.state === 'engine-busy' && x.json; });
    assert.equal(w.text, "The preview is made when the studio's engine is free.");
    await api.post('/ui/api/look-settings/preview', { category: 'transitions', id: 'stinger-cyan-grid' });
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings/preview?category=transitions&id=stinger-cyan-grid')).json.state === 'ready'));
    assert.equal(state.calls, 1, 'only the file preview ran');
    state.engine = false;
    assert.ok(await until(async () => (await api.get('/ui/api/look-settings/preview?category=game-effects&id=lfx-kill-slam')).json.state === 'ready'));
    await api.post('/ui/api/look-settings/item', { op: 'save', category: 'game-effects', id: 'lfx-kill-slam', params: { showMs: 2000 } });
    const after = (await api.post('/ui/api/look-settings/preview', { category: 'game-effects', id: 'lfx-kill-slam' })).json;
    assert.equal(after.state, 'ready', 'the shipped look is drawn: a saved change does not make a new one');
    assert.equal(after.note, 'The preview shows the look as it ships. Your changes show when it plays.');
    assert.equal(state.calls, 2);
    assert.equal((await api.post('/ui/api/look-settings/preview', { category: 'nope', id: 'lfx-kill-slam' })).json.error, 'unknown-category');
  });

  test('elements: two quick imports start one importer; a stream that starts stops it; a pick survives the importer rewriting the library', async () => {
    let ran = 0, stopped = false;
    const scan = async ({ dataDir, signal }) => {
      ran += 1;
      mkdirSync(path.join(dataDir, 'looks', 'elements'), { recursive: true });
      writeFileSync(path.join(dataDir, 'looks', 'elements', 'library.json'), JSON.stringify({ version: 1, sources: {}, items: [
        { id: 'imp-aaaaaaaaaaaa-1', name: 'Badge', kind: 'image', file: null, suggested: 'overlays', category: null }] }));
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      stopped = true;
      return { ok: false, code: 'stopped' };
    };
    const { api, state, dataDir } = await env({ scan });
    const [a, b] = await Promise.all([api.post('/ui/api/look-settings/elements', { op: 'scan' }), api.post('/ui/api/look-settings/elements', { op: 'scan' })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal([a, b].find((x) => x.status === 409).json.error, 'busy');
    await until(async () => ran === 1);
    assert.equal(ran, 1);
    assert.equal((await api.post('/ui/api/look-settings/elements', { op: 'category', id: 'imp-aaaaaaaaaaaa-1', category: 'alerts' })).status, 200);
    writeFileSync(path.join(dataDir, 'looks', 'elements', 'library.json'), JSON.stringify({ version: 1, sources: {}, items: [
      { id: 'imp-aaaaaaaaaaaa-1', name: 'Badge', kind: 'image', file: null, suggested: 'overlays', category: null }] })); // the importer's next write
    assert.equal((await api.get('/ui/api/look-settings')).json.library.items[0].category, 'alerts');
    state.live = true;
    assert.ok(await until(async () => stopped));
    const v = await until(async () => { const x = (await api.get('/ui/api/look-settings')).json; return x.scan.state === 'idle' && x; });
    assert.equal(v.scan.note, 'The import paused for the stream. Click Import new files after it to go on.');
  });

  test('runScan: no progress for too long, or a stop, kills the importer', async () => {
    const { EventEmitter } = await import('node:events');
    const fake = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.pid = undefined; c.kill = () => { c.killed = true; setImmediate(() => c.emit('close', null)); }; return c; };
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-looks-s-')); dirs.push(dataDir);
    let child;
    const t = await runScan({ dataDir, folder: dataDir, python: 'py', idleMs: 50, spawnFn: () => (child = fake()) });
    assert.deepEqual(t, { ok: false, code: 'timeout' });
    assert.equal(child.killed, true);
    const stop = new AbortController();
    stop.abort();
    const p2 = runScan({ dataDir, folder: dataDir, python: 'py', signal: stop.signal, spawnFn: () => (child = fake()) });
    assert.deepEqual(await p2, { ok: false, code: 'stopped' });
    assert.equal(child.killed, true);
  });
  test('preview key: same look and params, same key; other params, other key', () => {
    const a = previewKey({ category: 'c', id: 'i', kind: 'file', params: { a: 1, b: 2 } });
    assert.equal(a, previewKey({ category: 'c', id: 'i', kind: 'file', params: { b: 2, a: 1 } }));
    assert.notEqual(a, previewKey({ category: 'c', id: 'i', kind: 'file', params: { a: 2, b: 2 } }));
  });
});

const HAVE_FFMPEG = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-version'], { windowsHide: true }).status === 0;
test('real file preview: a stinger .webm becomes a few small PNG frames (ffmpeg, hidden, low priority)', { skip: !HAVE_FFMPEG && 'ffmpeg not on PATH' }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ujw-looks-f-'));
  try {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'transitions', 'stingers', 'cyan-grid-h.webm');
    await defaultRenderers().file({ source: src }, tmp);
    const frames = readdirSync(tmp).filter((f) => /^frame-\d{2}\.png$/.test(f));
    assert.ok(frames.length >= 2 && frames.length <= 15, String(frames.length));
    const png = readFileSync(path.join(tmp, frames[0]));
    assert.equal(png.readUInt32BE(16), 240, 'frames are 240 px wide');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});