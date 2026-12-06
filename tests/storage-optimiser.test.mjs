// SPDX-License-Identifier: GPL-3.0-or-later
// Storage optimiser (D497): services/studio-ui/storage.mjs new kinds (raw recordings, replay files, posted clips, kill-snap
// render leftovers, temp, backups), the user's limits and the cap. Everything in a temp data root under the project's
// scratch folder (never the real install data or %LOCALAPPDATA%). One test per protected kind.
import assert from 'node:assert/strict';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { appendJobRecord } from '../services/studio-ui/recording-cleanup.mjs';
import { CATEGORIES, createStorage, loadLimits } from '../services/studio-ui/storage.mjs';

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
  put(path.join(rec, 'replay', 'old.mkv'), Buffer.alloc(300, 2)); put(path.join(rec, 'replay', 'new.mkv'), Buffer.alloc(310, 2), false);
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
  writeFileSync(path.join(core, 'posting', 'upload-queue.json'), JSON.stringify({ version: 1, items: [{ id: `${R.queued.sha.slice(0, 16)}.youtube-shorts`, state: 'waiting' }] }));
  writeFileSync(path.join(core, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, items: [] }));
  // kill-snap work, temp
  put(path.join(core, 'posting', 'snap3d-work', 'j-old', 'a.bin'), 'x'); utimesSync(path.join(core, 'posting', 'snap3d-work', 'j-old'), OLD, OLD);
  put(path.join(core, 'posting', 'snap3d-work', 'j-new', 'a.bin'), 'x', false);
  put(path.join(core, 'posting', 'snap3d-work', 'not-ours', 'a.bin'), 'x');
  put(path.join(root, 'tmp', 'leftover.bin'), 'tmp'); put(path.join(core, 'tmp', 'fresh.bin'), 'tmp', false);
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
    for (const id of ['recordings', 'replays', 'clips', 'snapwork', 'temp', 'caches', 'backups', 'models']) assert.ok(cat(v, id), id);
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
    assert.ok(alive(path.join(w.rec, 'replay', 'new.mkv'))); assert.equal(existsSync(path.join(w.rec, 'replay', 'old.mkv')), false);
    assert.equal((await s.clear('snapwork'))[1].removed, 1);
    assert.ok(alive(path.join(w.core, 'posting', 'snap3d-work', 'j-new'), path.join(w.core, 'posting', 'snap3d-work', 'not-ours')));
    assert.equal((await s.clear('temp'))[1].removed, 1);
    assert.ok(alive(path.join(w.core, 'tmp', 'fresh.bin')));
    assert.equal((await s.clear('caches'))[1].removed, 1);
    assert.ok(alive(path.join(w.core, 'cache', 'new.json')));
    const log = readFileSync(path.join(w.core, 'storage', 'cleared.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.category), ['replays', 'snapwork', 'temp', 'caches']);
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
      for (const id of ['recordings', 'replays', 'clips', 'snapwork', 'temp']) assert.equal((await s.clear(id))[0], 409, id);
    }
    assert.ok(alive(path.join(w.rec, 'rec-done.mkv'), w.R.posted.f, path.join(w.rec, 'replay', 'old.mkv')));
    assert.deepEqual(await storage(w, { liveNow: () => true }).autoTidy(), { ran: false, why: 'live' });
  });

  test('automatic cleanup: ON by default, off with the switch; recordings left to their own switch', async () => {
    const w = world();
    assert.deepEqual(await storage(w, { flagOn: () => false }).autoTidy(), { ran: false, why: 'flag-off' });
    assert.ok(alive(w.R.posted.f));
    const out = await storage(w).autoTidy('test');
    assert.equal(out.ran, true);
    assert.equal(existsSync(w.R.posted.f), false); assert.equal(existsSync(path.join(w.rec, 'replay', 'old.mkv')), false);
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
    big(path.join(w.rec, 'replay', 'huge.mkv'), 1.1 * 1024 ** 3);
    big(path.join(w.rec, 'replay', 'huge-fresh.mkv'), 1.1 * 1024 ** 3, false);
    await post({ maxGB: 1 });
    await s.autoTidy('test');
    assert.equal(existsSync(path.join(w.rec, 'replay', 'huge.mkv')), false);
    assert.ok(alive(path.join(w.rec, 'replay', 'huge-fresh.mkv'), w.R.unposted.f, w.R.held.f, w.R.queued.f, ...w.sentinels));
  });
});
