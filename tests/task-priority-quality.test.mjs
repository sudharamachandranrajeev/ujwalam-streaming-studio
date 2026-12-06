// SPDX-License-Identifier: GPL-3.0-or-later
// D496 per-task priority (Run now / Normal / Background) and quality (Fast / Balanced / Best): the control requests, the
// clip queue applying them to one task only, "Run now" only reorders (nothing running is stopped), a change on a running
// job reaches its process at once (options file, process class), a task that makes no video has no quality, Settings
// defaults, and the UI server's checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, rmdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PRIORITY, DEFAULT_QUALITY, PRIORITIES, QUALITIES, TASK_CONTROLS, cleanControl, cleanTask, takeTaskControls, writeTaskControl, writeTaskFile } from '../services/studio-ui/tasks.mjs';
import { APPLYING, QUALITY_NONE, classOf, qualityNote, createRecordClips, qualityInfo } from '../services/studio-ui/record-clips.mjs';
import { readSettings, settingsProblems, taskDefaults, writeSettings } from '../services/studio-ui/user-settings.mjs';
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

test('D496 control requests: priority and quality carry only their own value; the sets are the plain three', () => {
  assert.deepEqual(PRIORITIES, ['run-now', 'normal', 'background']);
  assert.deepEqual(QUALITIES, ['fast', 'balanced', 'best']);
  assert.ok(TASK_CONTROLS.includes('priority') && TASK_CONTROLS.includes('quality'));
  assert.deepEqual(cleanControl({ op: 'priority', priority: 'run-now', atMs: 5 }), { op: 'priority', priority: 'run-now', atMs: 5 });
  assert.deepEqual(cleanControl({ op: 'quality', quality: 'best', atMs: 5 }), { op: 'quality', quality: 'best', atMs: 5 });
  assert.equal(cleanControl({ op: 'priority', priority: 'turbo', atMs: 5 }), null);
  assert.equal(cleanControl({ op: 'quality', atMs: 5 }), null);
  assert.deepEqual(cleanControl({ op: 'stop', priority: 'run-now', quality: 'fast', atMs: 5 }), { op: 'stop', atMs: 5 }, 'a value that is not the op\'s own is dropped');
  const t = cleanTask({ id: 'a', title: 'x', state: 'running', controls: ['stop', 'priority', 'quality'], priority: 'background', quality: 'best', qualityNote: 'n'.repeat(300) });
  assert.deepEqual([t.controls, t.priority, t.quality, t.qualityNote.length], [['stop', 'priority', 'quality'], 'background', 'best', 120]);
  const none = cleanTask({ id: 'a', title: 'x', state: 'running', priority: 'turbo', quality: 'ultra' });
  assert.deepEqual([none.priority, none.quality], [null, null]);
});

test('D496 Settings defaults: new tasks start with them; Run now is never a default; a bad value is not taken', () => {
  const d = tmp('ujw-pq-set-');
  try {
    assert.deepEqual(taskDefaults(readSettings(d)), { quality: DEFAULT_QUALITY, priority: DEFAULT_PRIORITY });
    writeSettings(d, { clips: { taskQuality: 'best', taskPriority: 'background' } });
    assert.deepEqual(taskDefaults(readSettings(d)), { quality: 'best', priority: 'background' });
    assert.match(settingsProblems({ clips: { taskPriority: 'run-now' } }).join(), /taskPriority/);
    assert.match(settingsProblems({ clips: { taskQuality: 'ultra' } }).join(), /taskQuality/);
    assert.deepEqual(settingsProblems({ clips: { taskPriority: 'background', taskQuality: 'fast' } }), []);
    assert.deepEqual(taskDefaults({ clips: { taskPriority: 'run-now', taskQuality: 'x' } }), { quality: 'balanced', priority: 'normal' });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('D496 a new task starts with the Settings defaults; a change on one task leaves the others alone', () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { taskQuality: 'fast', taskPriority: 'background' } });
    const rc = s.make();
    s.record(rc, s.files(1)); s.record(rc, s.files(2)); s.record(rc, s.files(3));
    for (const n of [1, 2, 3]) assert.deepEqual([s.task(`clip-game-h-${n}`).priority, s.task(`clip-game-h-${n}`).quality], ['background', 'fast']);
    s.ctl('clip-game-h-2', 'quality', { quality: 'best' }); s.ctl('clip-game-h-3', 'priority', { priority: 'normal' }); rc.feed(s.S('stopped'));
    assert.deepEqual([s.task('clip-game-h-2').priority, s.task('clip-game-h-2').quality], ['background', 'best']);
    assert.deepEqual([s.task('clip-game-h-3').priority, s.task('clip-game-h-3').quality], ['normal', 'fast']);
    assert.deepEqual([s.task('clip-game-h-1').priority, s.task('clip-game-h-1').quality], ['background', 'fast'], 'the running one is untouched');
    const q = s.status();
    assert.deepEqual([q.running.priority, q.running.quality], ['background', 'fast'], 'kept in status.json (survives a restart)');
    assert.deepEqual(q.queued.map((j) => [j.priority, j.quality]), [['background', 'best'], ['normal', 'fast']]);
    assert.ok(s.task('clip-game-h-2').controls.includes('priority') && s.task('clip-game-h-2').controls.includes('quality'));
    assert.match(s.task('clip-game-h-2').qualityNote, /Applies when it starts/);
    // a restart keeps each task's own choice
    rc.stop();
    const rc2 = s.make(); rc2.feed(s.S('stopped'));
    assert.deepEqual(rc2.state().queued.map((j) => [j.priority, j.quality]).sort(), [['background', 'best'], ['background', 'fast'], ['normal', 'fast']]);
  } finally { s.cleanup(); }
});

test('D496 Run now only moves the task to the front of the line: the running job is not stopped, and the moved one starts next', async () => {
  const s = setup();
  try {
    const rc = s.make();
    s.record(rc, s.files(1)); s.record(rc, s.files(2)); s.record(rc, s.files(3));
    assert.equal(s.spawned.length, 1);
    s.ctl('clip-game-h-3', 'priority', { priority: 'run-now' }); rc.feed(s.S('stopped'));
    assert.deepEqual([s.killed.length, s.spawned.length], [0, 1], 'nothing running was stopped, nothing else started');
    assert.equal(s.task('clip-game-h-1').state, 'running');
    assert.deepEqual(s.status().queued.map((j) => j.name), ['game-h-3', 'game-h-2'], 'third is first in line behind the running one');
    assert.equal(s.task('clip-game-h-3').priority, 'run-now');
    s.spawned[0].c.emit('exit', 0);
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2);
    assert.match(s.spawned[1].argv.join(' '), /game-h-3/, 'the Run now job runs before the one that was ahead of it');
    assert.equal(s.killed.length, 0);
  } finally { s.cleanup(); }
});

test('D496 Run now on the running job changes no order; on a waiting job with nothing running it goes first', () => {
  const s = setup();
  try {
    const rc = s.make();
    s.record(rc, s.files(1));
    s.ctl('clip-game-h-1', 'priority', { priority: 'run-now' }); rc.feed(s.S('stopped'));
    assert.equal(s.killed.length, 0);
    assert.equal(s.spawned.length, 1, 'still the one process');
    assert.equal(optionsOf(s.spawned[0]).priority, 'run-now', 'the running job reads its new priority from its options file');
  } finally { s.cleanup(); }
});

test('D496 a priority or quality change on a running job reaches its process at once: options file and process class', async () => {
  const s = setup({ pids: true });
  try {
    const rc = s.make();
    s.record(rc, s.files(1));
    const call = s.spawned[0];
    assert.ok(call.o.env.UJWALAM_JOB_OPTIONS, 'the clipper is told where its options are');
    assert.deepEqual(optionsOf(call), { priority: 'normal', quality: 'balanced' });
    assert.equal(os.getPriority(call.c.pid), os.constants.priority.PRIORITY_BELOW_NORMAL, 'Below normal at the start');
    s.ctl('clip-game-h-1', 'priority', { priority: 'background' }); s.ctl('clip-game-h-1', 'quality', { quality: 'best' }); rc.feed(s.S('stopped'));
    assert.deepEqual(optionsOf(call), { priority: 'background', quality: 'best' });
    assert.equal(os.getPriority(call.c.pid), classOf('background'), 'Idle class for Background');
    assert.equal(classOf('background'), os.constants.priority.PRIORITY_LOW);
    assert.match(s.task('clip-game-h-1').qualityNote, /next clip it makes/, 'the words say when a quality change applies');
    s.ctl('clip-game-h-1', 'priority', { priority: 'run-now' }); rc.feed(s.S('stopped'));
    assert.equal(os.getPriority(call.c.pid), os.constants.priority.PRIORITY_BELOW_NORMAL, 'never above Below normal, also for Run now');
    assert.deepEqual(optionsOf(call), { priority: 'run-now', quality: 'best' });
    assert.equal(s.killed.length, 0, 'the job was not restarted');
    call.c.emit('exit', 0); await tick();
    assert.ok(!existsSync(call.o.env.UJWALAM_JOB_OPTIONS), 'the options file goes with the job');
  } finally { s.cleanup(); }
});

test('D496 the first options write fails: the clipper still gets the file name, the task says Applying, and the next tick writes it', () => {
  const s = setup();
  try {
    const rc = s.make();
    s.record(rc, s.files(1)); s.record(rc, s.files(2)); // the second waits behind the first; its job id is known now
    const second = s.status().queued[0];
    const file = path.join(s.dataDir, 'clips', `job-options-${second.jobId}.json`);
    mkdirSync(`${file}.tmp`, { recursive: true }); // the temp file cannot be written: a folder is in its place
    s.spawned[0].c.emit('exit', 0); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, 'the second job started');
    assert.equal(s.spawned[1].o.env.UJWALAM_JOB_OPTIONS, file, 'the clipper is told the file even though the first write failed');
    assert.equal(s.task('clip-game-h-2').applying, true);
    assert.equal(s.task('clip-game-h-2').priorityNote, APPLYING);
    rmdirSync(`${file}.tmp`);
    rc.feed(s.S('stopped'));
    assert.deepEqual(optionsOf(s.spawned[1]), { priority: 'normal', quality: 'balanced' });
    assert.notEqual(s.task('clip-game-h-2').applying, true);
  } finally { s.cleanup(); }
});

test('D496 a rename that fails (EPERM while the clipper reads) marks the job Applying, leaves no .tmp, and the next tick writes it', () => {
  const s = setup();
  try {
    const rc = s.make();
    s.record(rc, s.files(1));
    const call = s.spawned[0];
    const file = call.o.env.UJWALAM_JOB_OPTIONS;
    // a directory in place of the file: the rename onto it fails
    rmSync(file, { force: true }); mkdirSync(file);
    s.ctl('clip-game-h-1', 'priority', { priority: 'background' }); rc.feed(s.S('stopped'));
    assert.equal(s.task('clip-game-h-1').applying, true);
    assert.equal(s.task('clip-game-h-1').priorityNote, APPLYING);
    assert.equal(s.task('clip-game-h-1').qualityNote, APPLYING);
    assert.ok(!existsSync(`${file}.tmp`), 'the temp file is cleaned up');
    rmdirSync(file);
    rc.feed(s.S('stopped')); // the next tick
    assert.deepEqual(optionsOf(call), { priority: 'background', quality: 'balanced' });
    assert.notEqual(s.task('clip-game-h-1').applying, true);
    assert.match(s.task('clip-game-h-1').priorityNote, /slower/);
  } finally { s.cleanup(); }
});

test('D496 the quality note says when it applies, per job type', () => {
  assert.match(qualityNote({ type: 'full' }, true), /next clip it makes/);
  assert.match(qualityNote({ type: 'beatdrop' }, true), /keeps the quality it started with/);
  assert.match(qualityNote({ type: 'long' }, true), /next one/);
  assert.match(qualityNote({ type: 'long' }, false), /when it starts/);
});

test('D496 a job that makes no video has no quality to choose, in plain words; every video job has one', () => {
  assert.deepEqual(qualityInfo({ type: 'train' }), { ok: false, why: QUALITY_NONE });
  for (const type of ['full', 'review', 'long', 'beatdrop']) assert.equal(qualityInfo({ type }).ok, true, type);
  assert.match(QUALITY_NONE, /no video/);
});

test('D496 POST /ui/api/tasks/control: priority and quality are checked; quality of a task without video is refused with its reason', async () => {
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
    const post = (b) => raw(port, { method: 'POST', url: '/ui/api/tasks/control', body: JSON.stringify(b), headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const now = Date.now();
    mkdirSync(path.join(d, 'clips'), { recursive: true });
    writeFileSync(path.join(d, 'clips', 'status.json'), JSON.stringify({ running: { type: 'full', name: 'a', jobId: '0000000a' }, queued: [{ type: 'train', name: 'b', jobId: '0000000b' }] }));
    const A = 'clip-a-0000000a'; const B = 'clip-b-0000000b';
    writeTaskFile(d, { id: A, title: 'Clips from a', kind: 'clips', state: 'running', startedAt: now, updatedAt: now, controls: ['stop', 'priority', 'quality'], priority: 'normal', quality: 'balanced' });
    writeTaskFile(d, { id: B, title: 'Game pack check', kind: 'clips', category: 'learning', state: 'waiting', startedAt: now, updatedAt: now, controls: ['stop', 'priority'], priority: 'normal', quality: null, qualityWhy: QUALITY_NONE });
    assert.equal((await post({ id: A, op: 'priority', priority: 'turbo' })).status, 400);
    assert.equal((await post({ id: A, op: 'priority' })).status, 400);
    assert.equal((await post({ id: A, op: 'quality', quality: 'ultra' })).status, 400);
    assert.equal((await post({ id: A, op: 'stop', priority: 'run-now' })).status, 400, 'a value goes with its own op only');
    assert.equal((await post({ id: A, op: 'priority', quality: 'fast' })).status, 400);
    const noq = await post({ id: B, op: 'quality', quality: 'fast' });
    assert.deepEqual([noq.status, noq.body.error, noq.body.reason], [409, 'not-offered', QUALITY_NONE]);
    assert.equal((await post({ id: B, op: 'priority', priority: 'background' })).status, 202, 'a priority is offered to every queued job');
    assert.equal((await post({ id: A, op: 'priority', priority: 'run-now' })).status, 202);
    assert.equal((await post({ id: A, op: 'quality', quality: 'best' })).status, 202);
    const got = takeTaskControls(d);
    assert.deepEqual(got.map((r) => [r.id, r.op, r.priority, r.quality]), [[B, 'priority', 'background', undefined], [A, 'priority', 'run-now', undefined], [A, 'quality', undefined, 'best']]);
    const list = (await raw(port, { url: '/ui/api/tasks', headers: { cookie } })).body.tasks;
    const a = list.find((t) => t.id === A); const b = list.find((t) => t.id === B);
    assert.deepEqual([a.priority, a.quality, b.priority, b.quality, b.qualityWhy], ['normal', 'balanced', 'normal', null, QUALITY_NONE]);
  } finally { srv.close(); rmSync(d, { recursive: true, force: true }); }
});
