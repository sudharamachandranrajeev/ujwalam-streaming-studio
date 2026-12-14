// SPDX-License-Identifier: GPL-3.0-or-later
// Storage optimiser (D497): services/studio-ui/storage.mjs new kinds (raw recordings, replay files, posted clips, kill-snap
// render leftovers, temp, backups), the user's limits and the cap. Everything in a temp data root under the project's
// scratch folder (never the real install data or %LOCALAPPDATA%). One test per protected kind.
import assert from 'node:assert/strict';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LONG_NOT_YET, appendJobRecord } from '../services/studio-ui/recording-cleanup.mjs';
import { CATEGORIES, createStorage, KEEP_WORDS, loadLimits } from '../services/studio-ui/storage.mjs';

process.env.UJWALAM_HEADLESS = '1';
const DAY = 86_400_000;
const NOW = Date.now();
const OLD = (NOW - 30 * DAY) / 1000;
const OFF = { sinks: [{ kind: 'stream', state: 'stopped' }, { kind: 'record', state: 'stopped' }] };
const SCRATCH = path.join('C:/AI/Claude/_data/Ujwalam/scratch/tmp');
mkdirSync(SCRATCH, { recursive: true });
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const sha = (b) => createHash('sha256').update(b).digest('hex');

function put(file, content, old = true) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (old) utimesSync(file, OLD, OLD);
  return file;
}
function big(file, bytes, old = true) { // a large file by length only (no data written)
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, 'w'); ftruncateSync(fd, Math.floor(bytes)); closeSync(fd);
  if (old) utimesSync(file, OLD, OLD);
  return file;
}

function world() {
  const base = mkdtempSync(path.join(SCRATCH, 'optimiser-')); dirs.push(base);
  const root = path.join(base, 'data'); const core = path.join(root, 'core');
  const rec = path.join(base, 'Recordings'); const clips = path.join(base, 'Clips');
  const w = { base, root, core, rec, clips };
  // sentinels: never in any kind
  w.sentinels = [
    put(path.join(root, 'core', 'settings.json'), '{"a":1}'), put(path.join(core, 'learning', 'store.sqlite'), 'learn'),
    put(path.join(root, 'profile.local.json'), '{}'), put(path.join(root, 'models', 'm.onnx'), 'model'),
    put(path.join(root, 'backup', 'b.7z'), 'backup'), put(path.join(core, 'clips', 'footage-ledger.sqlite'), 'ledger'),
    put(path.join(base, 'outside', 'precious.mp4'), 'precious'),
  ];
  // recordings: processed, pending-marker, no job, kept for labelling
  const recFile = (n) => put(path.join(rec, `${n}.mkv`), Buffer.alloc(4000, 1));
  const job = (n) => appendJobRecord(core, { h: recFile(n), v: null, type: 'full', kind: null, name: n, result: 'done', code: 0, reelsNotMade: null, longNotMade: null, at: new Date(NOW - DAY).toISOString() });
  for (const n of ['rec-done', 'rec-pending', 'rec-label']) job(n);
  recFile('rec-nojob');
  mkdirSync(path.join(core, 'clips'), { recursive: true });
  writeFileSync(path.join(core, 'clips', 'pending-recording.json'), JSON.stringify({ h: path.join(rec, 'rec-pending.mkv'), v: null, since: new Date(NOW).toISOString() }));
  writeFileSync(path.join(core, 'clips', 'keep-for-labelling.json'), JSON.stringify({ sessions: ['rec-label'] }));
  // replays
  put(path.join(rec, 'replay', 'replay-H-20250101-000000.mkv'), Buffer.alloc(300, 2)); put(path.join(rec, 'replay', 'replay-H-20250102-000000.mkv'), Buffer.alloc(310, 2), false);
  // clips + ledger
  const reel = (n, body, old = true) => { const f = put(path.join(clips, `${n}.mp4`), body, old); return { f, sha: sha(body) }; };
  const R = {
    posted: reel('posted', 'reel-posted'), ledgerUp: reel('ledger-up', 'reel-ledger'), unposted: reel('unposted', 'reel-unposted'),
    held: reel('held', 'reel-held'), queued: reel('queued', 'reel-queued'), recent: reel('recent', 'reel-recent', false),
  };
  writeFileSync(path.join(core, 'clips', 'uploads.json'), JSON.stringify({ version: 1, files: [
    { file: R.posted.f, run: 'r1', posted: [{ platform: 'youtube' }] }, { file: R.unposted.f, run: 'r1', posted: [] },
    { file: R.held.f, run: 'r1', posted: [{ platform: 'instagram' }] }, { file: R.queued.f, run: 'r1', posted: [{ platform: 'youtube' }] },
    { file: R.recent.f, run: 'r1', posted: [{ platform: 'youtube' }] } ] }));
  const entry = (x, status, extra = {}) => ({ sha256: x.sha, target: 'youtube-shorts', status, dir: path.join(core, 'posting', 'packages', 'r', x.sha.slice(0, 8)), ...extra });
  const E = [entry(R.ledgerUp, 'uploaded', { videoId: 'vid1' }), entry(R.held, 'approved'), entry(R.queued, 'uploaded', { videoId: 'vid2' })];
  mkdirSync(path.join(core, 'posting'), { recursive: true });
  writeFileSync(path.join(core, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(E.map((e) => [`${e.sha256}:${e.target}`, e])) }));
  writeFileSync(path.join(core, 'posting', 'upload-queue.json'), JSON.stringify({ version: 1, items: { [`${R.queued.sha.slice(0, 16)}.youtube-shorts`]: { id: `${R.queued.sha.slice(0, 16)}.youtube-shorts`, state: 'waiting' } } }));
  writeFileSync(path.join(core, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, items: {} }));
  // kill-snap work, temp
  put(path.join(core, 'posting', 'snap3d-work', 'j-old', 'a.bin'), 'x'); utimesSync(path.join(core, 'posting', 'snap3d-work', 'j-old'), OLD, OLD);
  put(path.join(core, 'posting', 'snap3d-work', 'j-new', 'a.bin'), 'x', false);
  put(path.join(core, 'posting', 'snap3d-work', 'not-ours', 'a.bin'), 'x');
  put(path.join(root, 'tmp', 'leftover.bin'), 'tmp'); // nothing of Ujwalam's: never offered
  // old cache folder entries
  put(path.join(core, 'cache', 'old.json'), 'c'); put(path.join(core, 'cache', 'new.json'), 'c', false);
  w.R = R;
  return w;
}
function storage(w, over = {}) {
  const tasks = [];
  const s = createStorage({ dataDir: w.core, installRoot: null, limits: loadLimits(), now: () => NOW, liveNow: () => false, status: async () => OFF, clipBusy: () => false,
    flagOn: () => true, recordingsFolder: () => w.rec, clipsFolder: () => w.clips, writeTask: (d, t) => tasks.push(t), json: (res, c, b) => { res.code = c; res.body = b; }, ...over });
  s.tasks = tasks;
  return s;
}
const cat = (v, id) => v.categories.find((c) => c.id === id);
const alive = (...fs) => fs.every((f) => existsSync(f));

describe('storage optimiser (D497)', () => {
  test('sizes by kind with a plain line each, scanned off air; no private or hard-coded paths in the words', async () => {
    const w = world(); const s = storage(w);
    const v = await s.scan();
    for (const id of ['recordings', 'replays', 'clips', 'snapwork', 'caches', 'backups', 'models']) assert.ok(cat(v, id), id);
    for (const c of CATEGORIES) { assert.ok(c.name && c.what && c.safe, c.id); assert.doesNotMatch(`${c.name} ${c.what} ${c.safe}`, /\bD\d{2,}\b|\.json|\.mjs|[A-Z]:\\/); }
    assert.equal(cat(v, 'recordings').bytes, 4 * 4000);
    assert.equal(cat(v, 'replays').bytes, 610);
    assert.equal(cat(v, 'backups').bytes, 6); assert.equal(cat(v, 'backups').clearable, false);
    assert.equal(cat(v, 'recordings').removable.bytes, 4000, 'only the processed one is offered');
    // off air only: live = no measuring
    const live = storage(w, { liveNow: () => true });
    assert.deepEqual(await live.scan(), { paused: 'live' });
  });

  test('recordings: only a processed one goes; never a pending-recording one, a job-pending one, a labelled one or an unclipped one', async () => {
    const w = world(); const s = storage(w);
    await s.scan();
    const [c, r] = await s.clear('recordings');
    assert.equal(c, 200); assert.equal(r.removed, 1);
    assert.equal(existsSync(path.join(w.rec, 'rec-done.mkv')), false);
    assert.ok(alive(path.join(w.rec, 'rec-pending.mkv'), path.join(w.rec, 'rec-label.mkv'), path.join(w.rec, 'rec-nojob.mkv')));
    // a clip job waiting: nothing at all
    const w2 = world(); const busy = storage(w2, { clipBusy: () => true });
    const [c2] = await busy.clear('recordings');
    assert.equal(c2, 409);
    assert.ok(alive(path.join(w2.rec, 'rec-done.mkv')));
    // an unreadable pending marker protects every recording
    const w3 = world(); writeFileSync(path.join(w3.core, 'clips', 'pending-recording.json'), '{not json');
    const [, r3] = await storage(w3).clear('recordings');
    assert.equal(r3.removed, 0); assert.ok(alive(path.join(w3.rec, 'rec-done.mkv')));
  });

  test('posted clips: only posted, old, not waiting, not queued; unposted, held and recent stay', async () => {
    const w = world(); const s = storage(w);
    const v = await s.scan();
    assert.equal(cat(v, 'clips').removable.count, 2, 'the row-posted one and the ledger-uploaded one');
    const [, r] = await s.clear('clips');
    assert.equal(r.removed, 2);
    assert.equal(existsSync(w.R.posted.f), false); assert.equal(existsSync(w.R.ledgerUp.f), false);
    assert.ok(alive(w.R.unposted.f, w.R.held.f, w.R.queued.f, w.R.recent.f), 'unposted favourites, held, queued and recent reels stay');
    assert.deepEqual(r.kept, { 'not-posted': 1, 'post-waiting': 1, queued: 1, recent: 1 });
    // ledger unreadable: nothing
    const w2 = world(); writeFileSync(path.join(w2.core, 'posting', 'ledger.json'), '{bad');
    assert.equal((await storage(w2).clear('clips'))[1].removed, 0);
  });

  test('replays, kill-snap leftovers, temp and old caches: old ones only', async () => {
    const w = world(); const s = storage(w);
    await s.scan();
    assert.equal((await s.clear('replays'))[1].removed, 1);
    assert.ok(alive(path.join(w.rec, 'replay', 'replay-H-20250102-000000.mkv'))); assert.equal(existsSync(path.join(w.rec, 'replay', 'replay-H-20250101-000000.mkv')), false);
    assert.equal((await s.clear('snapwork'))[1].removed, 1);
    assert.ok(alive(path.join(w.core, 'posting', 'snap3d-work', 'j-new'), path.join(w.core, 'posting', 'snap3d-work', 'not-ours')));
    assert.equal((await s.clear('temp'))[0], 400, 'no temp kind: a folder named tmp is not ours to empty');
    assert.ok(alive(path.join(w.root, 'tmp', 'leftover.bin')));
    assert.equal((await s.clear('caches'))[1].removed, 1);
    assert.ok(alive(path.join(w.core, 'cache', 'new.json')));
    const log = readFileSync(path.join(w.core, 'storage', 'cleared.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.category), ['replays', 'snapwork', 'caches']);
    assert.ok(log.every((l) => l.freedBytes > 0 && !JSON.stringify(l).includes(w.base)), 'a log line has what and how much, no paths');
  });

  test('never removed: models, backups, settings, learning store, profile, footage ledger, anything outside, through every clear and the tidy', async () => {
    const w = world(); const s = storage(w);
    await s.scan();
    for (const c of CATEGORIES) await s.clear(c.id);
    await s.autoTidy('test');
    assert.ok(alive(...w.sentinels));
    assert.equal((await s.clear('backups'))[0], 400); assert.equal((await s.clear('models'))[0], 400);
  });

  test('never while live or recording, or when that cannot be read', async () => {
    const w = world();
    for (const over of [{ liveNow: () => true }, { status: async () => ({ sinks: [{ kind: 'record', state: 'live' }] }) }, { status: async () => { throw new Error('x'); } }]) {
      const s = storage(w, over);
      for (const id of ['recordings', 'replays', 'clips', 'snapwork']) assert.equal((await s.clear(id))[0], 409, id);
    }
    assert.ok(alive(path.join(w.rec, 'rec-done.mkv'), w.R.posted.f, path.join(w.rec, 'replay', 'replay-H-20250101-000000.mkv')));
    assert.deepEqual(await storage(w, { liveNow: () => true }).autoTidy(), { ran: false, why: 'live' });
  });

  test('automatic cleanup: ON by default, off with the switch; recordings left to their own switch', async () => {
    const w = world();
    assert.deepEqual(await storage(w, { flagOn: () => false }).autoTidy(), { ran: false, why: 'flag-off' });
    assert.ok(alive(w.R.posted.f));
    const out = await storage(w).autoTidy('test');
    assert.equal(out.ran, true);
    assert.equal(existsSync(w.R.posted.f), false); assert.equal(existsSync(path.join(w.rec, 'replay', 'replay-H-20250101-000000.mkv')), false);
    assert.ok(alive(path.join(w.rec, 'rec-done.mkv')), 'raw recordings are not in the automatic tidy by default');
    assert.ok(alive(w.R.unposted.f, w.R.held.f, w.R.queued.f));
  });

  test('limits: keep days and the cap are saved by the route, checked, and obeyed', async () => {
    const w = world(); const s = storage(w);
    const post = async (body) => { const res = {}; await s.handle('POST', '/ui/api/storage/limits', res, body); return res; };
    assert.equal((await post({ keepDays: -1 })).code, 400); assert.equal((await post({ maxGB: 'x' })).code, 400);
    assert.equal((await post({ keepDays: 5, other: 1 })).code, 400); assert.equal((await post({})).code, 400);
    // keep 60 days: the 30 day old reels and replays stay
    const ok = await post({ keepDays: 60 });
    assert.equal(ok.code, 200); assert.deepEqual(ok.body.settings, { keepDays: 60, maxGB: 0 });
    await s.scan();
    assert.equal((await s.clear('clips'))[1].removed, 0); assert.equal((await s.clear('replays'))[1].removed, 0);
    const res = {}; await s.handle('GET', '/ui/api/storage', res, null, new URL('http://x/ui/api/storage'));
    assert.deepEqual(res.body.settings, { keepDays: 60, maxGB: 0 });
    // the cap: over 1 GB, so a big replay inside the keep days goes (down to the 6 hour floor); a fresh one never
    big(path.join(w.rec, 'replay', 'replay-V-20250103-000000.mkv'), 1.1 * 1024 ** 3);
    big(path.join(w.rec, 'replay', 'replay-V-20250104-000000.mkv'), 1.1 * 1024 ** 3, false);
    await post({ maxGB: 1 });
    await s.autoTidy('test');
    assert.equal(existsSync(path.join(w.rec, 'replay', 'replay-V-20250103-000000.mkv')), false);
    assert.ok(alive(path.join(w.rec, 'replay', 'replay-V-20250104-000000.mkv'), w.R.unposted.f, w.R.held.f, w.R.queued.f, ...w.sentinels));
  });
});

// ---- review fixes (2026-12-06) ----
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ago = (f, ms) => { const t = (NOW - ms) / 1000; utimesSync(f, t, t); return f; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('storage optimiser review fixes (D497)', () => {
  // The real queue files keep items as an object keyed by id (auto-chain.mjs, instagram-queue.mjs).
  const pkg = (w, n, extra = {}) => {
    const body = `pkg-${n}`; const h = sha(body); const dir = path.join(w.core, 'posting', 'packages', 'run1', h.slice(0, 8));
    put(path.join(dir, 'v.mp4'), body);
    const e = { sha256: h, target: 'youtube-shorts', status: 'uploaded', videoId: `v${n}`, dir, updatedAt: new Date(NOW - 20 * DAY).toISOString(), ...extra };
    return { dir, e, id: `${h.slice(0, 16)}.youtube-shorts` };
  };
  const setPosting = (w, pkgs, igItems, { raw = null } = {}) => {
    writeFileSync(path.join(w.core, 'posting', 'ledger.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(pkgs.map((p) => [`${p.e.sha256}:${p.e.target}`, p.e])) }));
    writeFileSync(path.join(w.core, 'posting', 'upload-queue.json'), JSON.stringify({ version: 1, items: {} }));
    writeFileSync(path.join(w.core, 'posting', 'instagram-queue.json'), raw ?? JSON.stringify({ version: 1, items: Object.fromEntries(igItems.map((i) => [i.id, i])) }));
  };

  test('packages: an Instagram job that still waits (real object-shaped queue) keeps the package; done and dropped release it; no job yet keeps a Shorts copy', async () => {
    const w = world();
    const waiting = pkg(w, 1); const story = pkg(w, 2); const done = pkg(w, 3); const dropped = pkg(w, 4); const nojob = pkg(w, 5);
    const other = pkg(w, 6); // a second Instagram job in the queue so Instagram counts as in use
    setPosting(w, [waiting, story, done, dropped, nojob, other], [
      { id: waiting.id, state: 'waiting' }, { id: story.id, state: 'story' }, { id: done.id, state: 'done' }, { id: dropped.id, state: 'dropped' }, { id: other.id, state: 'done' }]);
    const [, r] = await storage(w).clear('packages');
    assert.ok(alive(waiting.dir, story.dir, nojob.dir), 'waiting, story and not-yet-queued Shorts copies stay');
    assert.equal(existsSync(done.dir), false); assert.equal(existsSync(dropped.dir), false); assert.equal(existsSync(other.dir), false);
    assert.equal(r.removed, 3);
  });

  test('packages: an unreadable queue deletes nothing; an array-shaped queue is read too', async () => {
    const w = world(); const a = pkg(w, 1);
    setPosting(w, [a], [], { raw: '{ broken' });
    assert.equal((await storage(w).clear('packages'))[1].removed, 0); assert.ok(alive(a.dir));
    writeFileSync(path.join(w.core, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, items: [{ id: a.id, state: 'waiting' }] }));
    assert.equal((await storage(w).clear('packages'))[1].removed, 0); assert.ok(alive(a.dir));
  });

  test('the size limit never clears a kind whose automatic switch is off (raw recordings), and does not count models or backups', async () => {
    const w = world();
    mkdirSync(path.join(w.core, 'storage'), { recursive: true });
    writeFileSync(path.join(w.core, 'storage', 'limits.json'), JSON.stringify({ keepDays: 60, maxGB: 1 }));
    big(path.join(w.rec, 'rec-done.mkv'), 1.2 * 1024 ** 3); // the processed recording, now huge
    await storage(w).autoTidy('test');
    assert.ok(alive(path.join(w.rec, 'rec-done.mkv')), 'auto.recordings is off: the cap leaves it');
    // models and backups are over the limit but can never be removed: they are not in the total
    const w2 = world();
    mkdirSync(path.join(w2.core, 'storage'), { recursive: true });
    writeFileSync(path.join(w2.core, 'storage', 'limits.json'), JSON.stringify({ keepDays: 60, maxGB: 1 }));
    big(path.join(w2.root, 'models', 'big.onnx'), 2 * 1024 ** 3); big(path.join(w2.root, 'backup', 'big.7z'), 2 * 1024 ** 3);
    const mid = put(path.join(w2.rec, 'replay', 'replay-H-20250105-000000.mkv'), Buffer.alloc(400, 3), false); ago(mid, DAY); // a day old: inside the keep days, past the 6 hour floor
    await storage(w2).autoTidy('test');
    assert.ok(alive(mid, ...w2.sentinels), 'under the limit once models and backups are not counted: the replay inside the keep days stays');
  });

  test('a recording waiting on a "make clips?" ask, or an unreadable clip queue, survives; a changed queue stops the pass', async () => {
    const w = world();
    const ask = { asks: [{ id: 'a1', h: path.join(w.rec, 'rec-done.mkv') }], queued: [], running: null };
    const [c, r] = await storage(w, { clipState: () => ask }).clear('recordings');
    assert.equal(c, 200); assert.equal(r.removed, 0); assert.ok(alive(path.join(w.rec, 'rec-done.mkv')));
    const [c2] = await storage(w, { clipState: () => null }).clear('recordings');
    assert.equal(c2, 409); assert.ok(alive(path.join(w.rec, 'rec-done.mkv')));
    const [, rw] = await storage(w, { clipperWatching: () => true }).clear('replays');
    assert.equal(rw.removed, 0); assert.equal(rw.kept['live-clipper'], 2, 'the live clipper is on: its saves stay');
  });

  test('a stream that starts mid-tidy stops the work: nothing is hashed or deleted', async () => {
    const w = world(); let live = false;
    const s = storage(w, { liveNow: () => live, clipBusy: () => { live = true; return false; } }); // goes live right after the first check
    const [, r] = await s.clear('clips');
    assert.equal(r.removed, 0); assert.ok(r.kept.live >= 1, 'kept as live');
    assert.ok(alive(w.R.posted.f, w.R.ledgerUp.f));
    const launch = readFileSync(path.join(REPO, 'services', 'studio-ui', 'launch.mjs'), 'utf8');
    assert.match(launch, /liveNow: \(\) => tidyOnAir/, 'the automatic tidy is given the real live and recording check');
  });

  test('replays: only the host-named replay-*.mkv files; kept while a clip job runs, the live clipper is on, or saves.jsonl names them', async () => {
    const w = world(); const rp = (n) => path.join(w.rec, 'replay', n);
    put(rp('notes.mkv'), 'x'); put(rp('replay-V-20250106-000000.mkv'), 'x'); put(rp('replay-H-20250107-000000.mkv'), 'x');
    const sess = path.join(w.core, 'live-clips', 's1'); mkdirSync(sess, { recursive: true });
    writeFileSync(path.join(sess, 'saves.jsonl'), `${JSON.stringify({ files: [{ canvas: 'H', path: rp('replay-H-20250107-000000.mkv') }] })}\nnot json\n`);
    const s = storage(w); await s.scan();
    const [, r] = await s.clear('replays');
    assert.ok(alive(rp('notes.mkv'), rp('replay-H-20250107-000000.mkv')), 'a foreign name and a save a live clip still names stay');
    assert.equal(existsSync(rp('replay-V-20250106-000000.mkv')), false);
    assert.equal(r.kept['replay-not-proven'], 1, 'D503: a save with no finished clip job of its recording stays, and says so');
    assert.equal((await storage(w, { clipBusy: () => true }).clear('replays'))[0], 409);
    writeFileSync(path.join(sess, 'saves.jsonl'), '');
    rmSync(path.join(sess, 'saves.jsonl')); mkdirSync(path.join(sess, 'saves.jsonl')); // unreadable: all kept
    put(rp('replay-V-20250108-000000.mkv'), 'x');
    assert.equal((await storage(w).clear('replays'))[1].removed, 0);
  });

  test('D503 replays: a save inside a recording whose clip jobs all finished goes; a failed, unknown, labelled or still-to-clip recording keeps its saves, and says so', async () => {
    const w = world(); const rp = (n) => path.join(w.rec, 'replay', n);
    const local = (d, hh, mm = 0) => new Date(2025, 0, d, hh, mm, 0);
    // three recordings 10:00-11:00 on the 10th, 11th and 13th; the clip job of the 13th failed; the 11th is kept for labelling
    const recAt = (d, result = 'done', code = 0) => {
      const n = `alpha-202501${String(d).padStart(2, '0')}-100000`; const f = put(path.join(w.rec, `${n}.mkv`), Buffer.alloc(4000, 1));
      utimesSync(f, local(d, 11), local(d, 11));
      appendJobRecord(w.core, { h: f, v: null, type: 'review', kind: 'recording', name: n, result, code, reelsNotMade: null, longNotMade: null, at: local(d, 12).toISOString() });
      return n;
    };
    recAt(10); const lab = recAt(11); recAt(13, 'failed', 1); const pend = recAt(14);
    writeFileSync(path.join(w.core, 'clips', 'keep-for-labelling.json'), JSON.stringify({ sessions: ['rec-label', lab] }));
    writeFileSync(path.join(w.core, 'clips', 'pending-recording.json'), JSON.stringify({ h: path.join(w.rec, `${pend}.mkv`), v: null }));
    const row = (d, hh, mm) => { const name = `replay-H-202501${String(d).padStart(2, '0')}-${String(hh).padStart(2, '0')}${String(mm).padStart(2, '0')}00.mkv`; put(rp(name), 'x'); return { at: local(d, hh, mm).toISOString(), files: [{ canvas: 'H', path: rp(name) }], name }; };
    const R = { done: row(10, 10, 30), label: row(11, 10, 30), failed: row(13, 10, 30), outside: row(12, 10, 30), pending: row(14, 10, 30) };
    const sess = path.join(w.core, 'live-clips', 's1'); mkdirSync(sess, { recursive: true });
    writeFileSync(path.join(sess, 'saves.jsonl'), Object.values(R).map(({ name: _n, ...r }) => JSON.stringify(r)).join('\n') + '\n');
    const s = storage(w); const c = cat(await s.scan(), 'replays');
    assert.deepEqual(c.kept, { recent: 1, 'kept-for-labelling': 1, 'replay-not-proven': 2, 'job-pending': 1 }, 'recent: the new unnamed save of world()');
    assert.ok(c.keptDetails.includes(`${R.failed.name}: not proven used by a finished clip job yet`), c.keptDetails.join('; '));
    const [, r] = await s.clear('replays');
    assert.equal(r.removed, 2, 'the used save and the old unnamed one of world()');
    assert.equal(existsSync(rp(R.done.name)), false, 'the save its finished clip job used is gone');
    assert.ok(alive(rp(R.label.name), rp(R.failed.name), rp(R.outside.name), rp(R.pending.name)));
    assert.deepEqual(loadLimits().replaysProcessedMinAgeHours, 6, 'the limit lives in data/studio/storage.json');
  });

  test('D503 review 1: a save is proven only when exactly one recording covers its time and that one is clipped; neighbours keep it', async () => {
    const w = world(); const rp = (n) => path.join(w.rec, 'replay', n);
    const local = (hh, mm = 0, ss = 0) => new Date(2025, 0, 20, hh, mm, ss);
    const rec = (n, end, job = null) => {
      const f = put(path.join(w.rec, `${n}.mkv`), Buffer.alloc(4000, 1)); utimesSync(f, end, end);
      if (job) appendJobRecord(w.core, { h: f, v: null, type: 'review', kind: 'recording', name: n, result: 'done', code: 0, reelsNotMade: null, longNotMade: null, at: local(23).toISOString() });
      return n;
    };
    rec('alpha-20250120-090000', local(9, 59, 30)); // C: unclipped, just before A (no job)
    rec('alpha-20250120-100000', local(11), true); // A: clipped 10:00-11:00
    rec('alpha-20250120-110100', local(12)); // B: unclipped, starts 1 min after A ends (inside A's 120 s slack)
    const save = (hh, mm, ss) => { const name = `replay-H-20250120-${String(hh).padStart(2, '0')}${String(mm).padStart(2, '0')}${String(ss).padStart(2, '0')}.mkv`; put(rp(name), 'x'); return { at: local(hh, mm, ss).toISOString(), files: [{ canvas: 'H', path: rp(name) }], name }; };
    const S = { inA: save(10, 30, 0), inB: save(11, 1, 30), inC: save(9, 59, 50) };
    const sess = path.join(w.core, 'live-clips', 's1'); mkdirSync(sess, { recursive: true });
    writeFileSync(path.join(sess, 'saves.jsonl'), Object.values(S).map(({ name: _n, ...r }) => JSON.stringify(r)).join('\n') + '\n');
    const c = cat(await storage(w).scan(), 'replays');
    assert.ok(c.keptDetails.includes(`${S.inB.name}: not proven used by a finished clip job yet`), 'B overlaps A\'s slack: two recordings, kept');
    assert.ok(c.keptDetails.includes(`${S.inC.name}: not proven used by a finished clip job yet`), 'no slack before A\'s start: only C (unclipped) covers it');
    await storage(w).clear('replays');
    assert.equal(existsSync(rp(S.inA.name)), false, 'only A covers it, and A is clipped');
    assert.ok(alive(rp(S.inB.name), rp(S.inC.name)));
    // B clipped too but on the Keep list: the save in the overlap still names two recordings: kept
    const f = path.join(w.rec, 'alpha-20250120-110100.mkv');
    appendJobRecord(w.core, { h: f, v: null, type: 'review', kind: 'recording', name: 'alpha-20250120-110100', result: 'done', code: 0, reelsNotMade: null, longNotMade: null, at: local(23).toISOString() });
    writeFileSync(path.join(w.core, 'clips', 'keep-for-labelling.json'), JSON.stringify({ sessions: ['alpha-20250120-110100'] }));
    await storage(w).clear('replays');
    assert.ok(alive(rp(S.inB.name)));
  });

  test('D503 kept reasons: a V kept for its own reason says so (not "not clipped yet"); a long video not made says why, per recording; every reason has plain words', async () => {
    const w = world();
    const h = put(path.join(w.rec, 'rec-vchg.mkv'), Buffer.alloc(4000, 1)); const v = put(path.join(w.rec, 'rec-vchg-v.mkv'), Buffer.alloc(4000, 1));
    appendJobRecord(w.core, { h, v, type: 'full', kind: null, name: 'rec-vchg', result: 'done', code: 0, reelsNotMade: null, longNotMade: null, at: new Date(NOW - DAY).toISOString() });
    writeFileSync(v, Buffer.alloc(4100, 1)); utimesSync(v, OLD, OLD); // the V changed after it was clipped
    const lj = path.join(w.core, 'clips', 'runs', 'rec-done', 'long'); mkdirSync(lj, { recursive: true });
    writeFileSync(path.join(lj, 'long.json'), JSON.stringify({ status: 'failed', reason: 'the parts did not join', recordingPath: path.join(w.rec, 'rec-done.mkv'), recordingId: { size: '1', ino: '1', mtimeNs: '1' } }));
    const c0 = cat(await storage(w).scan(), 'recordings'); // the long video switched off
    assert.equal(c0.kept['not-clipped-yet'], 1, 'only rec-nojob is not clipped yet');
    assert.ok(c0.keptText.includes('1 its V file changed since it was clipped'), c0.keptText.join('; '));
    assert.ok(c0.keptDetails.includes('rec-vchg-v.mkv: its V file changed since it was clipped'), c0.keptDetails.join('; '));
    const c = cat(await storage(w, { longOn: () => true }).scan(), 'recordings');
    // D530, D531: a long video not made is tried again for 3 days, then kept and reported (never deleted unmade); the
    // words say which, and why
    const longLine = (d, file, why) => d.some((x) => /^.+: Long video not made (yet: Ujwalam tries again by itself until |in 3 days: kept, not deleted\. Press Try again or Delete now)/.test(x) && x.startsWith(`${file}: `) && x.endsWith(`Why: ${why}`));
    assert.ok(longLine(c.keptDetails, 'rec-done.mkv', 'the long video is for another recording'), c.keptDetails.join('; '));
    assert.ok(longLine(c.keptDetails, 'rec-vchg.mkv', LONG_NOT_YET), c.keptDetails.join('; '));
    // the clipper's own reason, for this recording
    const id = statSync(path.join(w.rec, 'rec-done.mkv'), { bigint: true });
    writeFileSync(path.join(lj, 'long.json'), JSON.stringify({ status: 'failed', reason: 'the parts did not join', recordingPath: path.join(w.rec, 'rec-done.mkv'), recordingId: { size: String(id.size), ino: String(id.ino), mtimeNs: String(id.mtimeNs) } }));
    const c2 = cat(await storage(w, { longOn: () => true }).scan(), 'recordings');
    assert.ok(longLine(c2.keptDetails, 'rec-done.mkv', 'the long video failed: the parts did not join'), c2.keptDetails.join('; '));
    for (const r of ['job-failed', 'long-video-not-made', 'reels-not-made', 'job-pending', 'kept-for-labelling', 'file-gone', 'file-changed-since-clipped', 'no-v', 'v-not-in-every-latest-job', 'v-changed-since-clipped', 'v-gone',
      'file-changed', 'file-unreadable', 'held-in-holding-folder', 'no-source-file', 'not-a-file', 'not-in-folder', 'unc-path', 'replay-not-proven'])
      assert.ok(KEEP_WORDS[r], `plain words for ${r}`);
  });

  test('"Free X" for recordings deletes only what the page showed: one that became processed after the scan stays', async () => {
    const w = world(); const s = storage(w);
    const v = await s.scan();
    assert.equal(cat(v, 'recordings').removable.count, 1);
    const f = path.join(w.rec, 'rec-nojob.mkv');
    appendJobRecord(w.core, { h: f, v: null, type: 'full', kind: null, name: 'rec-nojob', result: 'done', code: 0, reelsNotMade: null, longNotMade: null, at: new Date(NOW - DAY).toISOString() });
    const [, r] = await s.clear('recordings');
    assert.equal(r.removed, 1, 'only the shown one');
    assert.ok(alive(f), 'the one processed after the scan waits for the next Refresh');
    await s.scan();
    assert.equal((await s.clear('recordings'))[1].removed, 1);
  });

  test('no temp kind: a tmp folder beside the data is never offered', async () => {
    const w = world(); const s = storage(w);
    const v = await s.scan();
    assert.equal(cat(v, 'temp'), undefined); assert.ok(!CATEGORIES.some((c) => c.id === 'temp'));
    await s.autoTidy('test');
    assert.ok(alive(path.join(w.root, 'tmp', 'leftover.bin')));
  });

  test('one clear at a time across instances (a lock file in the data root)', async () => {
    const w = world();
    const a = storage(w, { status: async () => { await sleep(300); return OFF; } }); const b = storage(w);
    const first = a.clear('snapwork');
    await sleep(60);
    const [c] = await b.clear('snapwork');
    assert.equal(c, 409, 'the second instance is told another clear is running');
    assert.equal((await first)[0], 200);
    assert.equal(existsSync(path.join(w.core, 'storage', 'clearing.lock')), false, 'the lock is released');
    // a lock left by a dead process does not block
    writeFileSync(path.join(w.core, 'storage', 'clearing.lock'), JSON.stringify({ pid: 2147483000, at: NOW }));
    assert.equal((await b.clear('snapwork'))[0], 200);
  });

  test('Settings > Storage: the keep days and size boxes save after a pause, not on every step', () => {
    const q = readFileSync(path.join(REPO, 'app', 'studio', 'qml', 'SettingsStorage.qml'), 'utf8');
    assert.doesNotMatch(q, /onValueModified: sp\.saveLimits/);
    assert.match(q, /onValueModified: sp\.queueLimits\(\{ keepDays: value \}\)/);
    assert.match(q, /Timer \{ id: limitsTimer; interval: [0-9]+/);
  });
});
