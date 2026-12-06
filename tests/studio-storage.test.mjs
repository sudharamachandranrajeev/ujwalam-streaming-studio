// SPDX-License-Identifier: GPL-3.0-or-later
// Storage manager (ST1-ST4, D469): services/studio-ui/storage.mjs on a synthetic install + data folder in the temp
// folder (never the real %LOCALAPPDATA%\Ujwalam). Sizes match an independent disk walk; each category clears only what
// is safe; queued, scheduled, labelled and waiting items stay; never while live, recording or (run folders) a clip job;
// a changed item is kept; a junction that leads out is never followed; the footage ledger keeps every row (ST4); the
// automatic tidy (flag storage-auto-tidy) clears only its kinds.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { CATEGORIES, createStorage, freedText, loadLimits } from '../services/studio-ui/storage.mjs';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = (NOW - 30 * DAY) / 1000;
const OFF = { sinks: [{ kind: 'stream', state: 'stopped' }, { kind: 'record', state: 'stopped' }] };
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function put(file, bytes, old = true) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes, 7));
  if (old) utimesSync(file, OLD, OLD);
}
function ageTree(p) { // every file and folder old (folders after their contents)
  const st = statSync(p);
  if (st.isDirectory()) for (const n of readdirSync(p)) ageTree(path.join(p, n));
  utimesSync(p, OLD, OLD);
}
function diskBytes(p) { let n = 0; const w = (q) => { const s = statSync(q); if (s.isDirectory()) readdirSync(q).forEach((x) => w(path.join(q, x))); else n += s.size; }; if (existsSync(p)) w(p); return n; }
const sha = (s) => createHash('sha256').update(s).digest('hex');

function world() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ujw-storage-')); dirs.push(base);
  const inst = path.join(base, 'Ujwalam');
  const root = path.join(inst, 'data');
  const core = path.join(root, 'core');
  const clipsFolder = path.join(base, 'Clips');
  const outside = path.join(base, 'outside');
  put(path.join(outside, 'precious.mp4'), 5000);
  // install root: current .55 (running), previous .54, older .52/.53, a setup leftover
  mkdirSync(inst, { recursive: true });
  writeFileSync(path.join(inst, 'current.txt'), '0.1.0-alpha.55\n'); writeFileSync(path.join(inst, 'previous.txt'), '0.1.0-alpha.54\n');
  for (const v of ['52', '53', '54', '55']) put(path.join(inst, `0.1.0-alpha.${v}`, 'app', 'x.bin'), 1000 + Number(v));
  put(path.join(inst, '.setup-1234-abcdef', 'payload.bin'), 3000); ageTree(path.join(inst, '.setup-1234-abcdef'));
  put(path.join(inst, 'notes', 'mine.txt'), 10); // not a version, not ours
  // run folders
  const runs = path.join(core, 'clips', 'runs');
  const reel = (run, n) => path.join(clipsFolder, `${run}-${n}.mp4`);
  put(path.join(runs, 'run-posted', 'clips', 'L01', 'stream-v.mp4'), 4000);
  put(path.join(runs, 'run-posted', 'render.json'), 100);
  put(path.join(runs, 'run-posted', 'long', 'attempt-abc123', 'part.mov'), 700);
  put(path.join(runs, 'run-open', 'clips', 'L01', 'stream-v.mp4'), 4100);
  put(path.join(runs, 'run-open', 'clips', 'L02', 'x.mp4.part'), 300);
  put(path.join(runs, 'run-open', 'clips', 'L02', 'tmpzv_mir79', 'a.bin'), 200);
  put(path.join(runs, 'run-label', 'clips', 'L01', 'stream-v.mp4'), 4200);
  put(path.join(runs, 'run-queued', 'clips', 'L01', 'stream-v.mp4'), 4300);
  put(path.join(runs, 'run-fresh', 'clips', 'L01', 'stream-v.mp4'), 4400, false);
  put(path.join(runs, 'run-noreels', 'report.json'), 50);
  put(reel('run-open', 1), 10); // a reel still in the clips folder, not posted
  writeFileSync(path.join(core, 'clips', 'uploads.json'), JSON.stringify({ version: 1, files: [
    { file: reel('run-posted', 1), run: 'run-posted', kind: 'short', posted: [{ platform: 'youtube' }] },
    { file: reel('run-posted', 2), run: 'run-posted', kind: 'short', posted: [] }, // deleted from the clips folder
    { file: reel('run-open', 1), run: 'run-open', kind: 'short', posted: [] },
    { file: reel('run-label', 1), run: 'run-label', kind: 'short', posted: [{ platform: 'youtube' }] },
    { file: reel('run-queued', 1), run: 'run-queued', kind: 'short', posted: [{ platform: 'youtube' }] },
    { file: reel('run-fresh', 1), run: 'run-fresh', kind: 'short', posted: [{ platform: 'youtube' }] },
  ] }));
  writeFileSync(path.join(core, 'clips', 'keep-for-labelling.json'), JSON.stringify({ sessions: ['run-label'] }));
  // a junction in the runs folder that leads out (its reels "posted")
  symlinkSync(outside, path.join(runs, 'run-link'), 'junction');
  // posting: packages, ledger, queues
  const pk = path.join(core, 'posting', 'packages');
  const e = (run, s, status, extra = {}) => { const dir = path.join(pk, run, `short-${sha(s).slice(0, 16)}`, 'youtube-shorts'); put(path.join(dir, 'short.mp4'), 2000); put(path.join(dir, 'post.json'), 20);
    return { sha256: sha(s), target: 'youtube-shorts', status, dir, createdAt: new Date(NOW - 20 * DAY).toISOString(), updatedAt: new Date(NOW - 20 * DAY).toISOString(), ...extra }; };
  const L = {
    done: e('run-posted', 'a', 'uploaded', { videoId: 'vidA', publishAt: new Date(NOW - 10 * DAY).toISOString() }),
    future: e('run-posted', 'b', 'uploaded', { videoId: 'vidB', publishAt: new Date(NOW + 2 * DAY).toISOString() }),
    igWait: e('run-posted', 'c', 'uploaded', { videoId: 'vidC' }),
    recent: e('run-posted', 'd', 'uploaded', { videoId: 'vidD', updatedAt: new Date(NOW - 1 * DAY).toISOString() }),
    draft: e('run-queued', 'q', 'approved'),
  };
  writeFileSync(path.join(core, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(Object.values(L).map((x) => [`${x.sha256}:${x.target}`, x])) }));
  const id = (x) => `${x.sha256.slice(0, 16)}.youtube-shorts`;
  writeFileSync(path.join(core, 'posting', 'upload-queue.json'), JSON.stringify({ version: 1, items: Object.fromEntries([{ id: id(L.done), state: 'done' }, { id: id(L.draft), state: 'waiting' }].map((i) => [i.id, i])) }));
  writeFileSync(path.join(core, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, items: Object.fromEntries([{ id: id(L.done), state: 'done' }, { id: id(L.future), state: 'done' }, { id: id(L.recent), state: 'done' }].map((i) => [i.id, i])) }));
  // logs
  put(path.join(core, 'logs', 'studio-2026-10-01.log'), 600);
  put(path.join(core, 'logs', 'studio-crash-2026-10-01.txt'), 60);
  put(path.join(core, 'logs', 'stalls.jsonl'), 70); // a live log: never
  put(path.join(core, 'logs', 'studio-now.log'), 80, false);
  put(path.join(root, 'host', 'logs', 'host-old.log'), 90);
  put(path.join(core, 'clips', 'run-run-posted.log'), 40);
  put(path.join(core, 'clips', 'run-run-posted-long.log.1'), 7); // D503: a rotated step log
  // caches, models, the footage ledger
  put(path.join(root, 'host', 'obs-config', 'obs-browser', 'Cache', 'data_0'), 500);
  put(path.join(root, 'host', 'obs-config', 'obs-browser', 'GPUCache', 'index'), 100);
  put(path.join(root, 'models', 'speech.onnx'), 9000);
  const db = new DatabaseSync(path.join(core, 'clips', 'footage-ledger.sqlite'));
  db.exec('CREATE TABLE output (id INTEGER PRIMARY KEY, run TEXT, scope TEXT); CREATE TABLE file (output_id INTEGER, path TEXT, sha256 TEXT);');
  db.prepare('INSERT INTO output (run, scope) VALUES (?, ?)').run('run-posted', path.join(runs, 'run-posted'));
  db.prepare('INSERT INTO file (output_id, path, sha256) VALUES (?, ?, ?)').run(1, path.join(runs, 'run-posted', 'clips', 'L01', 'stream-v.mp4'), sha('reel'));
  db.close();
  for (const n of ['run-posted', 'run-open', 'run-label', 'run-queued', 'run-noreels']) ageTree(path.join(runs, n));
  return { base, inst, root, core, runs, pk, outside, L };
}

function storage(w, over = {}) {
  const tasks = [];
  const s = createStorage({ dataDir: w.core, installRoot: w.inst, runningDir: path.join(w.inst, '0.1.0-alpha.55'), limits: loadLimits(), now: () => NOW,
    liveNow: () => false, status: async () => OFF, clipBusy: () => false, flagOn: () => true, writeTask: (d, t) => tasks.push(t), ...over });
  s.tasks = tasks;
  return s;
}
const cat = (v, id) => v.categories.find((c) => c.id === id);

describe('storage manager (D469)', () => {
  test('ST1: every category with plain words; sizes match a disk walk; models never clearable', async () => {
    const w = world(); const s = storage(w);
    const v = await s.scan();
    assert.deepEqual(v.categories.map((c) => c.id), CATEGORIES.map((c) => c.id));
    for (const c of v.categories) { assert.ok(c.name && c.what && c.safe, c.id); assert.doesNotMatch(`${c.name} ${c.what} ${c.safe}`, /\bD\d{2,}\b|\.json|\.mjs/); }
    const real = ['run-posted', 'run-open', 'run-label', 'run-queued', 'run-fresh', 'run-noreels'].reduce((n, r) => n + diskBytes(path.join(w.runs, r)), 0);
    assert.equal(cat(v, 'runs').bytes, real, 'the junction is counted as nothing');
    assert.equal(cat(v, 'packages').bytes, diskBytes(w.pk));
    assert.equal(cat(v, 'versions').bytes, ['52', '53', '54', '55'].reduce((n, x) => n + diskBytes(path.join(w.inst, `0.1.0-alpha.${x}`)), 0));
    assert.equal(cat(v, 'versions').removable.bytes, diskBytes(path.join(w.inst, '0.1.0-alpha.52')) + diskBytes(path.join(w.inst, '0.1.0-alpha.53')));
    assert.equal(cat(v, 'setup').removable.bytes, 3000);
    assert.equal(cat(v, 'intermediates').removable.bytes, 700 + 300 + 200);
    assert.equal(cat(v, 'logs').removable.bytes, 600 + 60 + 90 + 40 + 7, 'the live .jsonl and the new log are not in it');
    assert.equal(cat(v, 'caches').removable.bytes, 600);
    assert.equal(cat(v, 'models').bytes, 9000);
    assert.equal(cat(v, 'models').clearable, false);
    assert.equal(cat(v, 'models').removable.bytes, 0);
    // user 2026-12-04: gone as soon as every post is out (no week's wait; a scheduled upload is on YouTube already)
    assert.equal(cat(v, 'runs').removable.count, 2, 'the posted, unlabelled runs, the fresh one too');
    assert.deepEqual(cat(v, 'runs').kept, { 'reels-not-posted': 1, 'kept-for-labelling': 1, 'post-waiting': 1, 'reels-unknown': 1 });
    assert.deepEqual(cat(v, 'packages').kept, { 'instagram-not-posted': 1, 'not-uploaded': 1 });
  });

  test('ST2: one click per category removes only what is safe, logs it and says "Freed"', async () => {
    const w = world(); const s = storage(w);
    await s.scan();
    const [c1, r1] = await s.clear('runs');
    assert.equal(c1, 200); assert.equal(r1.removed, 2);
    assert.equal(existsSync(path.join(w.runs, 'run-posted')), false);
    assert.equal(existsSync(path.join(w.runs, 'run-fresh')), false);
    for (const k of ['run-open', 'run-label', 'run-queued', 'run-noreels']) assert.ok(existsSync(path.join(w.runs, k)), k);
    assert.ok(existsSync(path.join(w.outside, 'precious.mp4')), 'never through a junction');
    assert.match(r1.message, /^Freed /);
    const [, r2] = await s.clear('packages');
    assert.equal(r2.removed, 3);
    for (const k of ['done', 'future', 'recent']) assert.equal(existsSync(w.L[k].dir), false, k);
    for (const k of ['igWait', 'draft']) assert.ok(existsSync(w.L[k].dir), k);
    const [, r3] = await s.clear('versions');
    assert.equal(r3.removed, 2);
    assert.deepEqual(readdirSync(w.inst).filter((n) => n.startsWith('0.')).sort(), ['0.1.0-alpha.54', '0.1.0-alpha.55']);
    assert.ok(existsSync(path.join(w.inst, 'notes', 'mine.txt')));
    assert.equal((await s.clear('setup'))[1].removed, 1);
    assert.equal((await s.clear('intermediates'))[1].removed, 2, 'the attempt went with its run; .part and tmp folder');
    assert.equal(existsSync(path.join(w.runs, 'run-open', 'clips', 'L01', 'stream-v.mp4')), true);
    assert.equal((await s.clear('logs'))[1].removed, 5);
    assert.ok(existsSync(path.join(w.core, 'logs', 'stalls.jsonl')) && existsSync(path.join(w.core, 'logs', 'studio-now.log')));
    assert.equal((await s.clear('caches'))[1].removed, 2);
    assert.equal((await s.clear('models'))[0], 400, 'models are never cleared');
    assert.ok(existsSync(path.join(w.root, 'models', 'speech.onnx')));
    assert.ok(!readdirSync(w.inst).includes('.ujwalam-deleting'), 'no holding folder left');
    const log = readFileSync(path.join(w.core, 'storage', 'cleared.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.category), ['runs', 'packages', 'versions', 'setup', 'intermediates', 'logs', 'caches']);
    assert.ok(s.tasks.every((t) => /^Freed /.test(t.title) && t.state === 'done'));
    assert.equal(freedText(3 * 1024 ** 3), 'Freed 3.0 GB');
  });

  test('never while live or recording, or when that cannot be read; run folders never while a clip job runs', async () => {
    const w = world();
    for (const over of [{ liveNow: () => true }, { status: async () => ({ sinks: [{ kind: 'record', state: 'live' }] }) }, { status: async () => null }, { status: async () => { throw new Error('x'); } }]) {
      const [code, r] = await storage(w, over).clear('runs');
      assert.equal(code, 409); assert.ok(r.message);
    }
    const [code, r] = await storage(w, { clipBusy: () => true }).clear('intermediates');
    assert.equal(code, 409); assert.equal(r.error, 'clip-job');
    // going live between items stops the batch (the gate right before each move)
    let n = 0;
    const s = storage(w, { liveNow: () => n++ > 0 });
    const [c2, r2] = await s.clear('logs');
    assert.equal(c2, 200); assert.equal(r2.removed, 0); assert.ok(r2.kept.live >= 1);
    assert.ok(existsSync(path.join(w.core, 'logs', 'studio-2026-10-01.log')));
    assert.ok(existsSync(path.join(w.runs, 'run-posted')));
  });

  test('an item changed after the page measured it is kept', async () => {
    const w = world(); const s = storage(w);
    await s.scan();
    put(path.join(w.runs, 'run-posted', 'render.json'), 150);
    const [, r] = await s.clear('runs');
    assert.equal(r.removed, 1, 'only run-fresh'); assert.equal(r.kept['changed-since-scan'], 1);
    assert.ok(existsSync(path.join(w.runs, 'run-posted', 'render.json')));
  });

  test('ST4: removing videos never removes footage ledger rows', async () => {
    const w = world(); const s = storage(w);
    const f = path.join(w.core, 'clips', 'footage-ledger.sqlite');
    const before = createHash('sha256').update(readFileSync(f)).digest('hex');
    for (const c of ['runs', 'intermediates', 'packages', 'logs', 'caches']) await s.clear(c);
    assert.equal(existsSync(path.join(w.runs, 'run-posted')), false, 'the video is gone');
    assert.equal(createHash('sha256').update(readFileSync(f)).digest('hex'), before, 'the ledger file is untouched');
    const db = new DatabaseSync(f, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM output').get().n, 1);
    db.close();
  });

  test('ST3: automatic tidy (on by default) clears its kinds only; old versions only after an update; off = nothing', async () => {
    const w = world();
    assert.deepEqual((await storage(w, { flagOn: () => false }).autoTidy('start-up')), { ran: false, why: 'flag-off' });
    assert.equal((await storage(w, { liveNow: () => true }).autoTidy('start-up')).ran, false);
    const wb = world();
    const busy = await storage(wb, { clipBusy: () => true }).autoTidy('timer');
    assert.equal(busy.results.runs, undefined, 'a clip job running or waiting: run folders stay');
    assert.ok(existsSync(path.join(wb.runs, 'run-posted', 'render.json')));
    const s = storage(w);
    const r = await s.autoTidy('start-up');
    assert.equal(r.ran, true);
    assert.equal(r.results.intermediates.removed, 3);
    assert.equal(r.results.runs.removed, 2, 'run folders whose posts are all out go at once (user 2026-12-04)');
    assert.equal(r.results.packages.removed, 3);
    assert.equal(r.results.versions, undefined, 'first start: only the version is noted');
    for (const k of ['run-open', 'run-label', 'run-queued', 'run-noreels']) assert.ok(existsSync(path.join(w.runs, k)), k);
    assert.ok(existsSync(path.join(w.inst, '0.1.0-alpha.52')) && existsSync(path.join(w.inst, '.setup-1234-abcdef')));
    assert.ok(existsSync(path.join(w.core, 'logs', 'studio-2026-10-01.log')));
    // an update ran: the state names an older version, the running one is current
    writeFileSync(path.join(w.core, 'storage', 'tidy-state.json'), JSON.stringify({ version: '0.1.0-alpha.54' }));
    const r2 = await storage(w).autoTidy('a clip job finished');
    assert.equal(r2.results.versions.removed, 2);
    assert.ok(existsSync(path.join(w.inst, '0.1.0-alpha.54')) && existsSync(path.join(w.inst, '0.1.0-alpha.55')));
    assert.ok(existsSync(path.join(w.outside, 'precious.mp4')), 'nothing outside touched');
    const flags = JSON.parse(readFileSync(new URL('../data/flags.json', import.meta.url), 'utf8')).flags;
    assert.equal(flags.find((f) => f.id === 'storage-auto-tidy').default, true, 'requested feature: on by default');
  });

  test('one-folder install (D481, D482): "Old app versions" offers only the leftover version folders; the tidy removes them; program\ and data\ never', async () => {
    const w = world();
    // The 1.0.4 setup changed this root: marker, program\ replaced in place, current.txt/previous.txt gone. Left: a
    // version folder it could not rename (release.json kept), one it emptied (an empty folder), one moved aside and
    // not finished (.setup-old-1.0.2), and the old program copy of a stopped setup.
    rmSync(path.join(w.inst, 'current.txt')); rmSync(path.join(w.inst, 'previous.txt'));
    for (const v of ['52', '53', '54', '55']) rmSync(path.join(w.inst, `0.1.0-alpha.${v}`), { recursive: true });
    writeFileSync(path.join(w.inst, 'ujwalam-install.json'), '{"layout": "single-folder", "program": "program", "version": "1.0.4"}\n');
    put(path.join(w.inst, 'program', 'release.json'), 10);
    put(path.join(w.inst, '1.0.3', 'release.json'), 1500);
    put(path.join(w.inst, '1.0.3', 'bin', 'old.dll'), 4000);
    mkdirSync(path.join(w.inst, '1.0.1'));
    put(path.join(w.inst, '.setup-old-1.0.2', 'bin', 'x.dll'), 800);
    put(path.join(w.inst, '.setup-old-program', 'bin', 'old.dll'), 2500); ageTree(path.join(w.inst, '.setup-old-program'));
    // Never offered: a version name with other things and no release.json, release.json under another name, data\.
    put(path.join(w.inst, '9.9.9', 'mine.txt'), 10);
    put(path.join(w.inst, 'my-build', 'release.json'), 10);
    put(path.join(w.root, 'release.json'), 10);
    // A version-named junction that leads out: never followed.
    symlinkSync(w.outside, path.join(w.inst, '1.0.0'), 'junction');
    // Found by itself from the running program folder, as installed.
    const s = storage(w, { installRoot: undefined, runningDir: path.join(w.inst, 'program') });
    const v = await s.scan();
    const ver = cat(v, 'versions');
    assert.equal(ver.unavailable, false);
    assert.equal(ver.error, undefined);
    assert.equal(ver.removable.count, 3, '1.0.3, the empty 1.0.1 and .setup-old-1.0.2');
    assert.equal(ver.removable.bytes, 1500 + 4000 + 800);
    const setup = cat(v, 'setup');
    assert.equal(setup.removable.count, 2, '.setup-1234-abcdef and .setup-old-program (.setup-old-1.0.2 is under versions, never twice)');
    assert.equal(setup.removable.bytes, 3000 + 2500);
    // The automatic tidy removes them (off air) and never writes its version note in a one-folder install.
    mkdirSync(path.join(w.core, 'storage'), { recursive: true });
    writeFileSync(path.join(w.core, 'storage', 'tidy-state.json'), JSON.stringify({ version: '1.0.3' }));
    assert.equal((await storage(w, { installRoot: undefined, runningDir: path.join(w.inst, 'program'), liveNow: () => true }).autoTidy('start-up')).ran, false, 'never on air');
    assert.ok(existsSync(path.join(w.inst, '1.0.3', 'release.json')));
    const r = await storage(w, { installRoot: undefined, runningDir: path.join(w.inst, 'program') }).autoTidy('start-up');
    assert.equal(r.results.versions.removed, 3, JSON.stringify(r.results.versions));
    for (const n of ['1.0.3', '1.0.1', '.setup-old-1.0.2']) assert.ok(!existsSync(path.join(w.inst, n)), n);
    assert.equal(JSON.parse(readFileSync(path.join(w.core, 'storage', 'tidy-state.json'), 'utf8')).version, '1.0.3');
    for (const f of [['program', 'release.json'], ['9.9.9', 'mine.txt'], ['my-build', 'release.json'], ['data', 'release.json'], ['notes', 'mine.txt'], ['.setup-old-program', 'bin', 'old.dll']]) assert.ok(existsSync(path.join(w.inst, ...f)), f.join('/'));
    assert.ok(existsSync(path.join(w.outside, 'precious.mp4')) && existsSync(path.join(w.root, 'models', 'speech.onnx')), 'nothing outside touched');
    assert.equal((await s.clear('versions'))[1].removed, 0, 'nothing left to offer');
    assert.equal((await s.clear('setup'))[1].removed, 2);
    assert.ok(!existsSync(path.join(w.inst, '.setup-old-program')));
    assert.ok(existsSync(path.join(w.inst, 'program', 'release.json')));
  });

  test('one-folder install (D481 review): a folder moved aside just now is recent (its stamp); the last good program copy is never offered', async () => {
    const w = world();
    rmSync(path.join(w.inst, 'current.txt')); rmSync(path.join(w.inst, 'previous.txt'));
    writeFileSync(path.join(w.inst, 'ujwalam-install.json'), '{"layout": "single-folder", "program": "program"}\n');
    put(path.join(w.inst, 'program', 'release.json'), 10);
    // Old files (a rename keeps their times) plus the stamp Setup writes when it moves the folder aside.
    put(path.join(w.inst, '.setup-old-program', 'bin', 'old.dll'), 2500); ageTree(path.join(w.inst, '.setup-old-program'));
    writeFileSync(path.join(w.inst, '.setup-old-program', '.setup-moved-aside.txt'), 'now\n');
    // A stopped unpack with dots in its name: a setup leftover, aged as usual.
    put(path.join(w.inst, '.setup-old-x.1', 'bin', 'x.dll'), 700); ageTree(path.join(w.inst, '.setup-old-x.1'));
    const s = storage(w, { installRoot: undefined, runningDir: path.join(w.inst, 'program') });
    let v = await s.scan();
    assert.deepEqual(cat(v, 'setup').kept, { recent: 1 }, 'moved aside now: not offered yet');
    assert.equal(cat(v, 'setup').removable.count, 2, '.setup-1234-abcdef and .setup-old-x.1 (dots in the name)');
    // program\ incomplete (a restore after a failed install did not finish): the copy aside is the last good one.
    ageTree(path.join(w.inst, '.setup-old-program'));
    rmSync(path.join(w.inst, 'program', 'release.json'));
    v = await s.scan();
    assert.deepEqual(cat(v, 'setup').kept, { 'last-good-program': 1 });
    await s.clear('setup');
    assert.ok(existsSync(path.join(w.inst, '.setup-old-program', 'bin', 'old.dll')), 'kept');
    assert.ok(!existsSync(path.join(w.inst, '.setup-old-x.1')));
  });

  test('routes: GET starts a background scan and answers at once; POST clear checks its body', async () => {
    const w = world(); const s = storage(w);
    const out = [];
    const json = (res, code, body) => out.push([code, body]);
    const s2 = createStorage({ ...{ dataDir: w.core, installRoot: w.inst, runningDir: path.join(w.inst, '0.1.0-alpha.55'), now: () => NOW, liveNow: () => false, status: async () => OFF, clipBusy: () => false }, json });
    assert.equal(await s2.handle('GET', '/ui/api/storage', {}, null), true);
    assert.equal(out[0][0], 200); assert.equal(out[0][1].scanning, true);
    await s2.scan();
    await s2.handle('GET', '/ui/api/storage', {}, null);
    assert.equal(out[1][1].categories.length, CATEGORIES.length); assert.equal(out[1][1].scanning, false);
    assert.ok(!JSON.stringify(out[1][1]).includes(w.base), 'no paths reach the page');
    await s2.handle('POST', '/ui/api/storage/clear', {}, { category: 'logs', extra: 1 });
    assert.equal(out[2][0], 400);
    await s2.handle('POST', '/ui/api/storage/clear', {}, { category: 'logs' });
    assert.equal(out[3][0], 200); assert.equal(out[3][1].removed, 5);
    assert.equal(await s.handle('GET', '/ui/api/other', {}, null), false);
  });

  test('a reel the posting ledger has uploaded counts as posted although uploads.json says posted: []; Instagram and unreadable files fail closed', async () => {
    const setup = (igDone, breakQueue = false) => {
      const w = world();
      const run = path.join(w.runs, 'run-ledger');
      put(path.join(run, 'clips', 'L01', 'stream-v.mp4'), 3000);
      ageTree(run);
      const reelFile = path.join(w.base, 'Clips', 'run-ledger-1.mp4');
      put(reelFile, 0); writeFileSync(reelFile, 'reel-bytes'); utimesSync(reelFile, OLD, OLD);
      const up = JSON.parse(readFileSync(path.join(w.core, 'clips', 'uploads.json'), 'utf8'));
      up.files.push({ file: reelFile, run: 'run-ledger', kind: 'short', posted: [] });
      writeFileSync(path.join(w.core, 'clips', 'uploads.json'), JSON.stringify(up));
      const lf = path.join(w.core, 'posting', 'ledger.json');
      const led = JSON.parse(readFileSync(lf, 'utf8'));
      const h = sha('reel-bytes');
      led.entries[`${h}:youtube-shorts`] = { sha256: h, target: 'youtube-shorts', status: 'uploaded', videoId: 'vidL', dir: path.join(w.base, 'elsewhere'), updatedAt: new Date(NOW - 20 * DAY).toISOString() };
      writeFileSync(lf, JSON.stringify(led));
      const qf = path.join(w.core, 'posting', 'instagram-queue.json');
      const q = JSON.parse(readFileSync(qf, 'utf8'));
      if (igDone) q.items[`${h.slice(0, 16)}.youtube-shorts`] = { id: `${h.slice(0, 16)}.youtube-shorts`, state: 'done' };
      writeFileSync(qf, breakQueue ? '{ not json' : JSON.stringify(q));
      return { w, run };
    };
    const a = setup(true);
    const [, r] = await storage(a.w).clear('runs');
    assert.equal(existsSync(a.run), false, 'uploaded on YouTube and on Instagram: removed');
    assert.equal(r.removed, 3, 'run-posted, run-fresh and run-ledger');
    const b = setup(false);
    await storage(b.w).clear('runs');
    assert.equal(existsSync(b.run), true, 'not on Instagram yet: kept');
    const c = setup(true, true);
    const [, rc] = await storage(c.w).clear('runs');
    assert.equal(existsSync(c.run), true, 'an unreadable queue keeps everything');
    assert.equal(rc.removed, 0);
  });
});
