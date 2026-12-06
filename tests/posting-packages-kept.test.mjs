// SPDX-License-Identifier: GPL-3.0-or-later
// D498 (docs/evidence/2026-12-06-instagram-packages-missing.md): a post copy (package) needed by a queue job that is not
// done is never removed, and Instagram never gets a job for a clip whose post copy is gone. The queues here are in the
// format the app writes (items: an object keyed by post id); the storage tests before D498 used a list, which hid that
// storage.mjs read every real queue as empty. Also the recovery op (services/posting/repackage-missing.mjs) on a temp data
// folder: it finds the lost package, re-makes it from the run folder copy and changes nothing else.
// Temp data root: UJWALAM_TEST_TMP when set (e.g. a scratch folder), else the system temp folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { createStorage, loadLimits } from '../services/studio-ui/storage.mjs';
import { queueEntries } from '../services/posting/queue-entries.mjs';
import { createInstagramPoster, createInstagramQueue } from '../services/posting/instagram-queue.mjs';
import { createPostStore } from '../services/posting/index.mjs';
import { MUSIC_SKIP_TEXT, findMissingPackages, musicSkip, repackageMissing } from '../services/posting/repackage-missing.mjs';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = (NOW - 30 * DAY) / 1000;
const OFF = { sinks: [{ kind: 'stream', state: 'stopped' }] };
const TMP = process.env.UJWALAM_TEST_TMP || os.tmpdir();
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const put = (f, body) => { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, body); };
const qid = (h) => `${h.slice(0, 16)}.youtube-shorts`;
/** The queue file as the app writes it: items keyed by id (instagram-queue.mjs, auto-chain.mjs). */
const queueFile = (f, list) => put(f, JSON.stringify({ version: 1, items: Object.fromEntries(list.map((i) => [i.id, i])) }));

function world() {
  mkdirSync(TMP, { recursive: true });
  const base = mkdtempSync(path.join(TMP, 'ujw-d497-')); dirs.push(base);
  const core = path.join(base, 'data', 'core');
  const pk = path.join(core, 'posting', 'packages');
  const entries = {};
  const pkg = (name, extra) => {
    const h = sha(name);
    const dir = path.join(pk, 'run-a', `short-${h.slice(0, 16)}`, 'youtube-shorts');
    put(path.join(dir, 'short.mp4'), name); put(path.join(dir, 'post.json'), '{}');
    entries[`${h}:youtube-shorts`] = { sha256: h, target: 'youtube-shorts', status: 'uploaded', videoId: `v${name}`, dir, updatedAt: new Date(NOW - 20 * DAY).toISOString(), ...extra };
    return { h, dir };
  };
  const P = { igWaiting: pkg('ig-waiting'), igFailed: pkg('ig-failed'), igDone: pkg('ig-done'), ytQueued: pkg('yt-queued') };
  put(path.join(core, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries }));
  queueFile(path.join(core, 'posting', 'instagram-queue.json'), [
    { id: qid(P.igWaiting.h), state: 'waiting' }, { id: qid(P.igFailed.h), state: 'failed', reason: 'container-stuck' }, { id: qid(P.igDone.h), state: 'done' },
    { id: qid(P.ytQueued.h), state: 'done' }]);
  queueFile(path.join(core, 'posting', 'upload-queue.json'), [{ id: qid(P.ytQueued.h), state: 'queued' }, { id: qid(P.igDone.h), state: 'done' }]);
  return { base, core, pk, P };
}
const storage = (w) => createStorage({ dataDir: w.core, installRoot: null, runningDir: w.base, limits: loadLimits(), now: () => NOW,
  liveNow: () => false, status: async () => OFF, clipBusy: () => false, flagOn: () => true });

// storage.mjs adopts queueEntries on the storage optimiser branch (scope split 2026-12-06); until that merges these two
// run as todo: they fail on this branch (the evidence file shows the failure) and pass once storage.mjs reads both shapes.
const STORAGE_TODO = 'storage.mjs reads the queues with queueEntries (storage optimiser branch)';

describe('D498: post copies needed by a queue are kept', () => {
  test('queueEntries reads the queue files as the app writes them (items keyed by id), ids from the key too', () => {
    const w = world();
    const ig = queueEntries(JSON.parse(readFileSync(path.join(w.core, 'posting', 'instagram-queue.json'), 'utf8')));
    assert.equal(ig.length, 4);
    assert.deepEqual(ig.map((i) => i.state).sort(), ['done', 'done', 'failed', 'waiting']);
    assert.deepEqual(queueEntries({ items: { abc: { state: 'waiting' } } }), [{ state: 'waiting', id: 'abc' }]);
    assert.deepEqual(queueEntries({ items: [{ id: 'a', state: 'done' }, 7] }), [{ id: 'a', state: 'done' }], 'a list is read too');
    for (const bad of [{ items: 'x' }, {}, null, [], 'x']) assert.equal(queueEntries(bad), null, 'a shape it does not know reads as unreadable (fail closed)');
  });

  test('uploaded on YouTube but an Instagram job waiting or failed, or a YouTube job queued: kept; posted everywhere: removed', { todo: STORAGE_TODO }, async () => {
    const w = world();
    const [code, r] = await storage(w).clear('packages', { auto: true });
    assert.equal(code, 200);
    assert.equal(existsSync(w.P.igWaiting.dir), true, 'an Instagram job is waiting for it');
    assert.equal(existsSync(w.P.igFailed.dir), true, 'a failed Instagram job is not done: kept');
    assert.equal(existsSync(w.P.ytQueued.dir), true, 'a YouTube job is queued for it');
    assert.equal(existsSync(w.P.igDone.dir), false, 'on YouTube and on Instagram: removed');
    assert.equal(r.removed, 1);
    assert.deepEqual(r.kept, { queued: 3 });
  });

  test('a queue file that cannot be read keeps every post copy', { todo: STORAGE_TODO }, async () => {
    const w = world();
    writeFileSync(path.join(w.core, 'posting', 'instagram-queue.json'), '{ not json');
    const [, r] = await storage(w).clear('packages', { auto: true });
    assert.equal(r.removed, 0);
    for (const p of Object.values(w.P)) assert.equal(existsSync(p.dir), true);
  });
});

describe('D498: Instagram never queues a clip whose post copy is gone', () => {
  const poster = (dataDir, logs) => createInstagramPoster({ dataDir, flags: { isOn: () => true }, auth: { status: async () => ({ connected: true }) },
    liveBlock: async () => null, gapMs: () => 3600e3, cfg: { pollEveryMs: 1000, maxAttempts: 3, retryMinutes: 1 }, log: (s) => logs.push(s), audience: null });

  test('sync adds a job only when the package still has its video', async () => {
    const w = world(); const logs = [];
    const ig = poster(w.core, logs);
    const store = { get: (id) => ({ id, target: 'youtube-shorts', status: 'uploaded' }), media: (id) => (id === 'has-copy.youtube-shorts' ? { file: 'x' } : null) };
    const added = await ig.sync([{ id: 'has-copy.youtube-shorts', state: 'queued' }, { id: 'no-copy.youtube-shorts', state: 'queued' }], store);
    assert.equal(added, 1);
    const q = createInstagramQueue(path.join(w.core, 'posting', 'instagram-queue.json'));
    assert.ok(q.get('has-copy.youtube-shorts'));
    assert.equal(q.get('no-copy.youtube-shorts'), null, 'no job for a clip with no post copy');
    assert.ok(logs.some((l) => /1 clip\(s\) not added to the Instagram queue: their post copy is missing/.test(l)));
  });

  test('a job whose package is gone fails as package-missing (the ledger knows it), not unknown-post', async () => {
    const w = world(); const logs = [];
    rmSync(w.P.igWaiting.dir, { recursive: true, force: true });
    const qf = path.join(w.core, 'posting', 'instagram-queue.json');
    const j = JSON.parse(readFileSync(qf, 'utf8'));
    j.items[qid(w.P.igWaiting.h)].dueAt = new Date(Date.now() - 60e3).toISOString();
    writeFileSync(qf, JSON.stringify(j));
    const store = createPostStore({ ledgerFile: path.join(w.core, 'posting', 'ledger.json'), dataDir: w.core });
    assert.equal(store.missing(qid(w.P.igWaiting.h)), true);
    assert.equal(store.missing('0000000000000000.youtube-shorts'), false, 'not in the ledger: not "missing"');
    const r = await poster(w.core, logs).pass(store);
    assert.deepEqual(r, { skipped: 'package-missing' });
    assert.equal(createInstagramQueue(qf).get(qid(w.P.igWaiting.h)).reason, 'package-missing');
  });
});

describe('D498: repackage-missing (recovery op)', () => {
  function lost(clipRecord = { id: 'W04p1', music: null }) {
    const base = mkdtempSync(path.join(TMP, 'ujw-d497-op-')); dirs.push(base);
    const core = path.join(base, 'data', 'core');
    const clips = path.join(base, 'Clips');
    // the clip maker's run copy (still there) and its publish record; the clips-folder file (a hard link once) is gone
    const scope = path.join(core, 'clips', 'runs', 'alpha-20261114-174508', 'montage');
    const runFile = path.join(scope, 'clips', 'W04p1', 'montage-v.mp4');
    const bytes = Buffer.from('reel-bytes-W04p1');
    put(runFile, bytes);
    utimesSync(runFile, OLD, OLD);
    const h = sha(bytes);
    const pubName = path.join(clips, '2026-11-14', 'chan_won-reel_20261114-182935_victory-kills-9_04_v.mp4');
    put(path.join(scope, 'published.json'), JSON.stringify({ tool: 'clipper.publish', files: [{ id: 'W04p1', layout: 'montage-v', file: pubName, how: 'link', kind: 'won-reel', label: 'victory-kills-9', seconds: 56.017 }] }));
    put(path.join(scope, 'render.json'), JSON.stringify({ clips: [clipRecord] }));
    put(path.join(core, 'clips', 'uploads.json'), JSON.stringify({ version: 1, files: [{ file: pubName, kind: 'won-reel', label: 'victory-kills-9', seconds: 56.017, run: 'alpha-20261114-174508', posted: [{ platform: 'youtube' }] }] }));
    // the footage ledger names the run copy at the data folder of before the move (another root)
    const db = new DatabaseSync(path.join(core, 'clips', 'footage-ledger.sqlite'));
    db.exec('CREATE TABLE output (id INTEGER PRIMARY KEY, run TEXT); CREATE TABLE file (output_id INTEGER, layout TEXT, path TEXT, sha256 TEXT);');
    db.prepare('INSERT INTO file VALUES (1, ?, ?, ?)').run('montage-v', path.join(base, 'old-root', 'data', 'core', 'clips', 'runs', 'alpha-20261114-174508', 'montage', 'clips', 'W04p1', 'montage-v.mp4'), h);
    db.close();
    const dir = path.join(core, 'posting', 'packages', 'alpha-20261114-174508', `won-reel-${h.slice(0, 16)}`, 'youtube-shorts');
    const entry = { sha256: h, target: 'youtube-shorts', status: 'uploaded', dir, clipId: `won-reel-${h.slice(0, 12)}`, videoId: 'vidW04', publishAt: '2026-11-27T04:00:00.000Z', createdAt: '2026-11-23T19:40:00.000Z', updatedAt: '2026-11-23T19:47:26.984Z' };
    put(path.join(core, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries: { [`${h}:youtube-shorts`]: entry } }));
    queueFile(path.join(core, 'posting', 'instagram-queue.json'), [{ id: qid(h), state: 'failed', reason: 'unknown-post', dueAt: '2026-12-04T09:47:12.226Z' }]);
    queueFile(path.join(core, 'posting', 'upload-queue.json'), [{ id: qid(h), state: 'done' }]);
    return { core, runFile, h, dir, entry, pubName };
  }
  const snap = (core) => ['ledger.json', 'instagram-queue.json', 'upload-queue.json'].map((n) => readFileSync(path.join(core, 'posting', n), 'utf8'));

  test('check only: finds the lost package, its run folder copy (by SHA-256) and the publish row; writes nothing', async () => {
    const L = lost();
    const before = snap(L.core);
    const found = await findMissingPackages({ dataDir: L.core });
    assert.equal(found.length, 1);
    assert.equal(found[0].ok, true);
    assert.equal(found[0].from, 'run-folder');
    assert.equal(path.resolve(found[0].source), path.resolve(L.runFile));
    assert.equal(found[0].row.file, L.pubName);
    assert.equal(found[0].music, 'none', 'the render record says no song: passes the music rule');
    const r = await repackageMissing({ dataDir: L.core });
    assert.equal(r.made.length, 0);
    assert.deepEqual(snap(L.core), before);
    assert.equal(existsSync(L.dir), false);
  });

  test('apply: the package is made again in the ledger\'s folder; the ledger entry stays uploaded with its video id; nothing posted', async () => {
    const L = lost();
    const before = snap(L.core);
    const r = await repackageMissing({ dataDir: L.core, apply: true, ffmpeg: process.execPath });
    assert.deepEqual(r.skipped, []);
    assert.equal(r.made.length, 1);
    assert.equal(existsSync(path.join(L.dir, 'won-reel.mp4')), true);
    const post = JSON.parse(readFileSync(path.join(L.dir, 'post.json'), 'utf8'));
    assert.equal(post.source.sha256, L.h);
    assert.equal(post.source.file, path.resolve(L.pubName), 'the original clips-folder name, not the stage');
    assert.equal(post.repackaged.from, 'run-folder');
    assert.deepEqual(snap(L.core), before, 'ledger and queues unchanged (no --requeue)');
    const store = createPostStore({ ledgerFile: path.join(L.core, 'posting', 'ledger.json'), dataDir: L.core });
    const v = store.get(qid(L.h));
    assert.equal(v.status, 'uploaded'); assert.equal(v.videoId, 'vidW04');
    assert.ok(store.media(qid(L.h), 'video'));
    assert.equal(existsSync(L.runFile), true, 'the run copy stays');
    assert.equal(existsSync(path.join(L.core, 'posting', '.repackage')), false, 'no stage left');
    // --requeue on a second lost item would put the failed job back to waiting; here it is already made: nothing found
    assert.equal((await findMissingPackages({ dataDir: L.core })).length, 0);
  });

  test('apply with --requeue puts the failed Instagram job back to waiting (still nothing posted)', async () => {
    const L = lost();
    const r = await repackageMissing({ dataDir: L.core, apply: true, requeue: true, ffmpeg: process.execPath });
    assert.deepEqual(r.requeued, [qid(L.h)]);
    const it = createInstagramQueue(path.join(L.core, 'posting', 'instagram-queue.json')).get(qid(L.h));
    assert.equal(it.state, 'waiting'); assert.equal(it.reason, null); assert.ok(!it.mediaId, 'not posted');
  });

  test('music filter (user 2026-12-06): no music record or the made-here synth bed: skipped with a plain reason, nothing made', async () => {
    for (const [rec, why] of [[{ id: 'W04p1', music: { source: 'made-here', seed: 7 } }, 'made-here-synth-bed'], [{ id: 'W04p1' }, 'no-music-record']]) {
      const L = lost(rec);
      const before = snap(L.core);
      const check = await repackageMissing({ dataDir: L.core });
      assert.equal(check.found[0].ok, true, 'a copy is there');
      assert.equal(check.found[0].keep, false);
      assert.deepEqual(check.skipped, [{ id: qid(L.h), reason: why }]);
      assert.ok(MUSIC_SKIP_TEXT[why].includes('left out'));
      const r = await repackageMissing({ dataDir: L.core, apply: true, requeue: true, ffmpeg: process.execPath });
      assert.equal(r.made.length, 0); assert.deepEqual(r.requeued, []);
      assert.equal(existsSync(L.dir), false);
      assert.deepEqual(snap(L.core), before, 'queues and ledger unchanged');
    }
    assert.equal(musicSkip({ musicSource: 'none', musicRecord: true }), null, 'a record of no song: kept');
    assert.equal(musicSkip({ musicSource: 'ncs', musicRecord: true }), null);
    assert.equal(musicSkip({ musicSource: null, musicRecord: false }), 'no-music-record', 'the legacy rule alone is not a record');
  });

  test('no copy with the same bytes: reported, nothing made', async () => {
    const L = lost();
    writeFileSync(L.runFile, 'other bytes');
    const found = await findMissingPackages({ dataDir: L.core });
    assert.equal(found[0].ok, false); assert.equal(found[0].reason, 'copy-changed');
    const r = await repackageMissing({ dataDir: L.core, apply: true, ffmpeg: process.execPath });
    assert.equal(r.made.length, 0); assert.equal(existsSync(L.dir), false);
  });
});
