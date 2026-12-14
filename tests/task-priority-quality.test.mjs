// SPDX-License-Identifier: GPL-3.0-or-later
// D502 Part 2: "Do this next" (op: front) on waiting clip tasks (reorders without stopping a running job or lifting
// above the stream), universal clips.speed allowed quietly even while live, and Settings > Clips Video quality
// (standard | high | best) passed to the clipper via UJWALAM_JOB_OPTIONS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASK_CONTROLS, cleanControl, cleanTask, takeTaskControls, writeTaskControl, writeTaskFile } from '../services/studio-ui/tasks.mjs';
import { classOf, createRecordClips } from '../services/studio-ui/record-clips.mjs';
import { DEFAULT_VIDEO_QUALITY, VIDEO_QUALITIES, readSettings, settingsProblems, videoQuality, writeSettings } from '../services/studio-ui/user-settings.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';

const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p));
const tick = () => new Promise((r) => setImmediate(r));
const RUNGS = [{ id: 'rec-h', canvas: 'H' }, { id: 'rec-v', canvas: 'V' }];

function setup({ pids = false } = {}) {
  const d = tmp('ujw-pq-');
  const root = path.join(d, 'repo');
  mkdirSync(path.join(root, 'services', 'clip'), { recursive: true });
  mkdirSync(path.join(root, '.venv', 'Scripts'), { recursive: true });
  writeFileSync(path.join(root, 'services', 'clip', 'clipper.py'), '');
  writeFileSync(path.join(root, '.venv', 'Scripts', 'python.exe'), '');
  const rec = path.join(d, 'rec'); mkdirSync(rec);
  const files = (n) => { const h = path.join(rec, `game-h-${n}.mkv`); writeFileSync(h, ''); return h; };
  const dataDir = path.join(d, 'core'); mkdirSync(dataDir);
  const spawned = []; const real = [];
  const spawnFn = (exe, argv, o) => {
    const c = new EventEmitter(); c.stderr = new PassThrough();
    if (pids) { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' }); real.push(p); c.pid = p.pid; }
    spawned.push({ argv, o, c }); return c;
  };
  const killed = [];
  const killTreeFn = (c) => { killed.push(c); c.killed = true; setImmediate(() => c.emit('exit', 1)); };
  let t = Date.parse('2026-12-06T10:00:00Z');
  const S = (rec0, { stream = 'stopped', h } = {}) => ({ rungs: RUNGS, sinks: [{ id: 'r-h', kind: 'record', rung: 'rec-h', state: rec0, path: h }, { id: 'yt', kind: 'stream', rung: 'rec-h', state: stream }] });
  const s = { d, dataDir, spawned, killed, files, S, advance: (ms) => { t += ms; },
    make: (o = {}) => createRecordClips({ clipRoot: root, dataDir, log: () => {}, spawnFn, killTreeFn, now: () => t, ...o }),
    status: () => JSON.parse(readFileSync(path.join(dataDir, 'clips', 'status.json'), 'utf8')),
    id: (prefix) => { const x = readdirSync(path.join(dataDir, 'tasks')).filter((n) => n.startsWith(`${prefix}-`) && /-[0-9a-f]{8}\.json$/.test(n) && n.length === prefix.length + 14).map((n) => n.slice(0, -5)); assert.equal(x.length, 1, `one task ${prefix}`); return x[0]; },
    task: (prefix) => JSON.parse(readFileSync(path.join(dataDir, 'tasks', `${s.id(prefix)}.json`), 'utf8')),
    ctl: (prefix, op, extra = {}) => writeTaskControl(dataDir, s.id(prefix), { op, atMs: t, ...extra }),
    record: (rc, h) => { rc.feed(S('live', { h })); s.advance(1000); rc.feed(S('stopped', { h })); },
    cleanup: () => { for (const p of real) { try { p.kill(); } catch { /* gone */ } } rmSync(d, { recursive: true, force: true }); } };
  writeSettings(dataDir, { clips: { recording: 'after', live: 'after' } });
  return s;
}
const optionsOf = (call) => JSON.parse(readFileSync(call.o.env.UJWALAM_JOB_OPTIONS, 'utf8'));

test('D502 Part 2 control requests: front replaces per-task priority/quality', () => {
  assert.deepEqual(TASK_CONTROLS, ['stop', 'pause', 'resume', 'next', 'front']);
  assert.deepEqual(cleanControl({ op: 'front', atMs: 5 }), { op: 'front', atMs: 5 });
  assert.equal(cleanControl({ op: 'priority', priority: 'run-now', atMs: 5 }), null);
  assert.equal(cleanControl({ op: 'quality', quality: 'best', atMs: 5 }), null);
  const t = cleanTask({ id: 'a', title: 'x', state: 'waiting', controls: ['stop', 'front', 'priority', 'quality'] });
  assert.deepEqual(t.controls, ['stop', 'front']);
});

test('D502 Part 2 Settings > Clips video quality: standard | high (default) | best, migrates old taskQuality', () => {
  const d = tmp('ujw-pq-set-');
  try {
    assert.deepEqual(VIDEO_QUALITIES, ['standard', 'high', 'best']);
    assert.equal(videoQuality(readSettings(d)), DEFAULT_VIDEO_QUALITY);
    writeSettings(d, { clips: { quality: 'best' } });
    assert.equal(videoQuality(readSettings(d)), 'best');
    assert.match(settingsProblems({ clips: { quality: 'ultra' } }).join(), /clips\.quality/);
    assert.deepEqual(settingsProblems({ clips: { quality: 'standard' } }), []);
    assert.equal(videoQuality({ clips: { taskQuality: 'fast' } }), 'standard');
    assert.equal(videoQuality({ clips: { taskQuality: 'balanced' } }), 'high');
    assert.equal(videoQuality({ clips: { taskQuality: 'best' } }), 'best');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('D502 Part 2 "Do this next" moves a waiting task to the front without stopping the running job', async () => {
  const s = setup();
  try {
    const rc = s.make();
    s.record(rc, s.files(1)); s.record(rc, s.files(2)); s.record(rc, s.files(3));
    assert.equal(s.spawned.length, 1);
    assert.ok(!s.task('clip-game-h-1').controls.includes('front'), 'running task does not offer Do this next');
    assert.ok(s.task('clip-game-h-2').controls.includes('front'));
    assert.ok(s.task('clip-game-h-3').controls.includes('front'));
    s.ctl('clip-game-h-3', 'front'); rc.feed(s.S('stopped'));
    assert.deepEqual([s.killed.length, s.spawned.length], [0, 1], 'nothing running was stopped');
    assert.equal(s.task('clip-game-h-1').state, 'running');
    assert.deepEqual(s.status().queued.map((j) => j.name), ['game-h-3', 'game-h-2'], 'third is now first in line');
    assert.ok(s.task('clip-game-h-3').queuePos < s.task('clip-game-h-2').queuePos, 'queuePos reflects the new queue order');
    s.spawned[0].c.emit('exit', 0);
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2);
    assert.match(s.spawned[1].argv.join(' '), /game-h-3/, 'the moved job runs next');
    assert.equal(s.killed.length, 0);
  } finally { s.cleanup(); }
});

test('D502 Part 2 job receives Settings > Clips video quality via UJWALAM_JOB_OPTIONS and runs at Below normal', async () => {
  const s = setup({ pids: true });
  try {
    writeSettings(s.dataDir, { clips: { quality: 'standard' } });
    const rc = s.make();
    s.record(rc, s.files(1));
    const call = s.spawned[0];
    assert.ok(call.o.env.UJWALAM_JOB_OPTIONS, 'the clipper is told where its options are');
    // D531: and how long its detector pass may wait for another heavy clip job (30 min)
    assert.deepEqual(optionsOf(call), { quality: 'standard', heavyWaitSec: 1800 });
    assert.equal(os.getPriority(call.c.pid), os.constants.priority.PRIORITY_BELOW_NORMAL, 'Below normal');
    assert.equal(classOf(), os.constants.priority.PRIORITY_BELOW_NORMAL);
    call.c.emit('exit', 0); await tick();
    assert.ok(!existsSync(call.o.env.UJWALAM_JOB_OPTIONS), 'the options file goes with the job');
  } finally { s.cleanup(); }
});

test('D502 Part 2 POST /ui/api/tasks/control accepts front on waiting task, refuses on running; speedOnly works while live', async () => {
  const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
  const KEY = 't'.repeat(48);
  const raw = (port, { method = 'GET', url = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let b = null; try { b = JSON.parse(t); } catch { b = t; } resolve({ status: res.statusCode, headers: res.headers, body: b }); });
    });
    req.on('error', reject); req.end(body);
  });
  const d = tmp('ujw-pq-srv-');
  const fake = createFakeHost({});
  const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
  const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, dataDir: d, limits: { statusPollMs: 50 } });
  const { port } = await srv.listen();
  try {
    const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
    const post = (url, b) => raw(port, { method: 'POST', url, body: JSON.stringify(b), headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const now = Date.now();
    mkdirSync(path.join(d, 'clips'), { recursive: true });
    writeFileSync(path.join(d, 'clips', 'status.json'), JSON.stringify({ running: { type: 'full', name: 'a', jobId: '0000000a' }, queued: [{ type: 'full', name: 'b', jobId: '0000000b' }] }));
    const A = 'clip-a-0000000a'; const B = 'clip-b-0000000b';
    writeTaskFile(d, { id: A, title: 'Clips from a', kind: 'clips', state: 'running', startedAt: now, updatedAt: now, controls: ['stop'] });
    writeTaskFile(d, { id: B, title: 'Clips from b', kind: 'clips', state: 'waiting', startedAt: now, updatedAt: now, controls: ['stop', 'front'] });
    assert.equal((await post('/ui/api/tasks/control', { id: A, op: 'priority', priority: 'background' })).status, 400);
    assert.equal((await post('/ui/api/tasks/control', { id: A, op: 'quality', quality: 'best' })).status, 400);
    assert.equal((await post('/ui/api/tasks/control', { id: A, op: 'front' })).status, 409, 'running task does not offer front');
    assert.equal((await post('/ui/api/tasks/control', { id: B, op: 'front' })).status, 202);
    const got = takeTaskControls(d);
    assert.deepEqual(got.map((r) => [r.id, r.op]), [[B, 'front']]);
    // Universal speed update via /ui/api/settings updates status.clipSpeed
    assert.equal((await post('/ui/api/settings', { clips: { speed: 'gentle' } })).status, 200);
    const st = (await raw(port, { url: '/ui/api/status', headers: { cookie } })).body;
    assert.equal(st.clipSpeed, 'gentle');
  } finally { srv.close(); rmSync(d, { recursive: true, force: true }); }
});
