// SPDX-License-Identifier: GPL-3.0-or-later
// D499: "Get 3D snaps" - Blender as an optional download (data/downloads/blender-3d-snaps.json), unpacked by the download
// manager. A local HTTP server on 127.0.0.1 serves a small generated zip with its own SHA-256 (the real 406 MB zip is
// never fetched here). Windows' own tar.exe unpacks it, as in the app. Also the one Blender lookup order
// (services/common/blender.mjs) and the clip worker's UJWALAM_BLENDER.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDownloads, destOverlaps, isReady, itemProblems, loadItems, MARKER, runTar, safeEntryName, sweepLeftovers, tarExe, treeSize, treeVerdict, unpackZip, verifyOnUse } from '../services/studio-ui/downloads.mjs';
import { blenderLookup } from '../services/posting/kill-snaps.mjs';
import { blenderItem, downloadedBlender, findBlender, modelsDirFor } from '../services/common/blender.mjs';
import { blenderEnv } from '../services/studio-ui/record-clips.mjs';
import { writeZip } from '../tools/package/zip.mjs';
import { safeRoot } from './helpers/data-root-guard.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tmp = (p) => safeRoot(mkdtempSync(path.join(os.tmpdir(), `ujw-unpack-${p}-`)));
const ROOT = 'blender-9.9.0-windows-x64';
const EXE_BYTES = Buffer.from('not a real program: never run by the download manager\n');
const winOnly = process.platform !== 'win32' || !existsSync(tarExe()) ? 'needs Windows tar.exe' : false;

/** A small zip like Blender's: everything inside one ROOT folder (plus `extra` entries), returned as bytes. */
function makeZip(dir, extra = []) {
  const f = path.join(dir, `z-${Math.random().toString(36).slice(2)}.zip`);
  writeZip(f, [
    { name: `${ROOT}/blender.exe`, data: EXE_BYTES },
    { name: `${ROOT}/9.9/scripts/startup/x.py`, data: 'print(1)\n' },
    { name: `${ROOT}/license/readme.txt`, data: 'licence text\n'.repeat(200) },
    ...extra,
  ]);
  const b = readFileSync(f); rmSync(f); return b;
}

function server(files) {
  const seen = [];
  const s = http.createServer((req, res) => {
    seen.push(req.url);
    const body = files[req.url];
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Length': body.length }); res.end(body);
  });
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve({ s, seen, base: `http://127.0.0.1:${s.address().port}` })));
}

const item = (base, zip, over = {}) => ({
  id: 'blender-test', name: '3D snaps (test)', purpose: 'For the test.', licence: 'GPL-2.0-or-later', checked: '2026-12-06', dest: 'models/blender',
  version: '9.9.0', removable: true, getLabel: 'Get 3D snaps', removeLabel: 'Remove 3D snaps', readyText: 'Ready.', missingText: 'Plain snap.',
  unpack: { root: ROOT, exe: 'blender.exe', bytes: 2000 },
  files: [{ name: `${ROOT}.zip`, url: `${base}/b.zip`, bytes: zip.length, sha256: sha(zip) }],
  ...over,
});

function mgr(dataRoot, items, { live = () => false, tarRun, freeBytes, hostStatus, ...extra } = {}) {
  const out = []; const tars = [];
  const json = (res, code, body) => { res.code = code; res.body = body; };
  const run = tarRun ?? ((args, o) => { tars.push(args[0]); return runTar(args, o); });
  const d = createDownloads({ json, dataRoot: safeRoot(dataRoot), items, hostStatus: hostStatus ?? (async () => ({ live: live(), recording: false })), retryDelays: [10, 10, 10], watchMs: 20,
    log: (s) => out.push(s), tarRun: run, ...(freeBytes ? { freeBytes } : {}), ...extra });
  const call = async (method, body) => { const res = {}; await d.handle(method, '/ui/api/downloads', res, body); return res; };
  return { d, call, out, tars };
}

test('data: the Blender item is pinned (https URL, SHA-256, sizes, version, source, checked date) and the button reads "Get 3D snaps (955 MB)"', () => {
  const it = loadItems(REPO).find((x) => x.id === 'blender-3d-snaps');
  assert.deepEqual(itemProblems(it), []);
  assert.deepEqual(blenderItem(REPO), it);
  assert.equal(it.files.length, 1);
  assert.equal(it.files[0].url, 'https://download.blender.org/release/Blender5.3/blender-5.3.0-windows-x64.zip');
  assert.equal(it.files[0].sha256, '3ac567a63d59d9934f7b9213bfb27ba05760e1fb366f8f55c381573ec3eabfa8');
  assert.equal(it.unpack.root, 'blender-5.3.0-windows-x64');
  assert.equal(it.version, '5.3.0');
  assert.match(it.source, /^https:\/\/download\.blender\.org\//);
  assert.equal(it.dest, 'models/blender', 'in <data root>\\models: kept across updates, counted on the Storage page');
  // the same words as DownloadsList.qml goText (mb: MiB, no decimals from 10 MiB)
  assert.equal(`${it.getLabel} (${(it.unpack.bytes / 1048576).toFixed(0)} MB)`, 'Get 3D snaps (955 MB)');
  assert.ok(itemProblems({ ...it, unpack: { ...it.unpack, root: '../x' } }).length, 'an escaping root is refused');
  assert.ok(itemProblems({ ...it, files: [...it.files, it.files[0]] }).length, 'unpack takes exactly one zip');
});

test('safeEntryName: only names inside the root folder', () => {
  for (const ok of [`${ROOT}/`, `${ROOT}/blender.exe`, `${ROOT}/9.9/scripts/a b.py`]) assert.equal(safeEntryName(ok, ROOT), true, ok);
  for (const bad of ['../x', `${ROOT}/../x`, `${ROOT}/./x`, '/abs', 'C:/x', `${ROOT}\\..\\x`, `${ROOT}//x`, 'other/x', ROOT.toUpperCase() + '/x', `${ROOT}/a:stream`, '']) {
    assert.equal(safeEntryName(bad, ROOT), false, bad);
  }
});

test('get: one click downloads, checks the SHA-256, unpacks with tar.exe into place; ready, found by findBlender; never runs blender.exe', { skip: winOnly }, async () => {
  const root = tmp('ok');
  const zip = makeZip(root);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    const { d, call, tars } = mgr(root, [it]);
    let r = await call('GET');
    assert.deepEqual([r.body.items[0].state, r.body.items[0].getLabel, r.body.items[0].diskBytes, r.body.items[0].removable], ['missing', 'Get 3D snaps', 2000, true]);
    r = await call('POST', { id: it.id, action: 'start' });
    assert.equal(r.code, 200);
    await d.promise(it.id);
    const v = (await call('GET')).body.items[0];
    assert.equal(v.state, 'ready', JSON.stringify(v));
    assert.equal(v.done, v.total);
    const exe = path.join(root, 'models', 'blender', ROOT, 'blender.exe');
    assert.deepEqual(readFileSync(exe), EXE_BYTES);
    assert.ok(existsSync(path.join(root, 'models', 'blender', ROOT, '9.9', 'scripts', 'startup', 'x.py')));
    const mk = JSON.parse(readFileSync(path.join(root, 'models', 'blender', MARKER), 'utf8'));
    assert.deepEqual([mk.unpacked.root, mk.unpacked.sha256, mk.unpacked.exe.path, mk.version], [ROOT, sha(zip), `${ROOT}/blender.exe`, '9.9.0']);
    assert.deepEqual(readdirSync(path.join(root, 'models', 'blender')).sort(), [MARKER, ROOT].sort(), 'no temp or old folder left');
    assert.ok(!existsSync(path.join(root, 'downloads', 'partial', it.id)), 'the zip is deleted once unpacked');
    assert.deepEqual(tars, ['-tf', '-xf'], 'only tar ran: the entry list, then the unpack; blender.exe never');
    assert.ok(isReady(root, it));
    assert.deepEqual([mk.unpacked.files, mk.unpacked.bytes], [3, EXE_BYTES.length + 'print(1)\n'.length + 'licence text\n'.length * 200], 'the tree is counted for the first-use check');
    assert.equal(treeVerdict(root, it), undefined, 'not walked before first use');
    assert.equal(await verifyOnUse(root, it), true);
    assert.equal(treeVerdict(root, it), true);
    // the one lookup order: UJWALAM_BLENDER, then this copy, then .vendor, then Program Files
    const models = path.join(root, 'models');
    assert.equal(downloadedBlender(models, it), exe);
    assert.equal(findBlender({ env: {}, repo: path.join(root, 'no-repo'), modelsDir: models, downloaded: (m) => downloadedBlender(m, it) }), exe);
    assert.equal(findBlender({ env: { UJWALAM_BLENDER: exe }, repo: 'none', modelsDir: models, downloaded: () => null }), exe);
    assert.equal(findBlender({ env: { UJWALAM_MODELS_DIR: models }, repo: path.join(root, 'no-repo'), downloaded: (m) => downloadedBlender(m, it) }), exe, 'UJWALAM_MODELS_DIR is the default');
    // a changed program file no longer counts as ready
    writeFileSync(exe, 'changed');
    assert.equal(isReady(root, it), false);
    assert.equal(downloadedBlender(models, it), null);
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('get: a zip that does not match its SHA-256 is deleted and reported; nothing is unpacked or run', { skip: winOnly }, async () => {
  const root = tmp('sha');
  const zip = makeZip(root);
  const other = makeZip(root, [{ name: `${ROOT}/extra.txt`, data: 'x' }]);
  const { s, seen, base } = await server({ '/b.zip': other });
  try {
    const it = item(base, zip, { files: [{ name: `${ROOT}.zip`, url: `${base}/b.zip`, bytes: other.length, sha256: sha(zip) }] });
    const { d, call, tars } = mgr(root, [it]);
    await call('POST', { id: it.id, action: 'start' });
    await d.promise(it.id);
    const v = (await call('GET')).body.items[0];
    assert.equal(v.state, 'failed');
    assert.match(v.message, /did not match its checksum after two downloads; nothing was kept/);
    assert.equal(seen.length, 2, 'fetched once more, then given up');
    assert.deepEqual(tars, [], 'tar never ran');
    assert.ok(!existsSync(path.join(root, 'models', 'blender', ROOT)));
    assert.deepEqual(readdirSync(path.join(root, 'downloads', 'partial', it.id)), [], 'the bad .part file is deleted');
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('get: a zip with a file outside its folder is refused before unpacking and deleted (zip-slip)', { skip: winOnly }, async () => {
  const root = tmp('slip');
  const zip = makeZip(root, [{ name: 'outside/evil.txt', data: 'x' }]);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    const { d, call, tars } = mgr(root, [it]);
    await call('POST', { id: it.id, action: 'start' });
    await d.promise(it.id);
    const v = (await call('GET')).body.items[0];
    assert.equal(v.state, 'failed');
    assert.match(v.message, /could not be unpacked: the zip has a file outside the blender-9\.9\.0-windows-x64 folder .*Nothing was kept; click Try again\./);
    assert.deepEqual(tars, ['-tf'], 'listed, never unpacked');
    assert.ok(!existsSync(path.join(root, 'outside')) && !existsSync(path.join(root, 'models', 'blender', 'outside')));
    assert.deepEqual(readdirSync(path.join(root, 'models', 'blender')), [], 'no temp folder left');
    assert.ok(!existsSync(path.join(root, 'downloads', 'partial', it.id)), 'the unsafe zip is deleted');
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('unpackZip: ".." and absolute names in the list are refused; a link coming out of the zip is refused; the old copy stays on failure', async () => {
  const dir = tmp('fake');
  const linkTarget = tmp('linktarget'); // the junction points here only (never at a folder that holds anything else)
  writeFileSync(path.join(linkTarget, 'keep.txt'), 'keep');
  try {
    for (const name of [`${ROOT}/../../evil.txt`, 'C:/Windows/evil.dll', '/etc/x']) {
      const run = async (args) => (args[0] === '-tf' ? { code: 0, out: `${ROOT}/blender.exe\n${name}\n`, err: '' } : assert.fail('must not unpack'));
      await assert.rejects(unpackZip({ zip: 'z.zip', dir, root: ROOT, exe: 'blender.exe', run }), (e) => e.code === 'unpack' && e.keep === false, name);
    }
    // an old copy in place: a failed unpack leaves it as it was
    mkdirSync(path.join(dir, ROOT), { recursive: true });
    writeFileSync(path.join(dir, ROOT, 'blender.exe'), 'old');
    const linkRun = async (args) => {
      if (args[0] === '-tf') return { code: 0, out: `${ROOT}/blender.exe\n${ROOT}/link\n`, err: '' };
      const into = path.join(args[3], ROOT);
      mkdirSync(into, { recursive: true });
      writeFileSync(path.join(into, 'blender.exe'), 'new');
      symlinkSync(linkTarget, path.join(into, 'link'), 'junction');
      return { code: 0, out: '', err: '' };
    };
    await assert.rejects(unpackZip({ zip: 'z.zip', dir, root: ROOT, exe: 'blender.exe', run: linkRun }), (e) => e.code === 'unpack' && /holds a link/.test(e.message));
    assert.equal(readFileSync(path.join(dir, ROOT, 'blender.exe'), 'utf8'), 'old');
    assert.deepEqual(readdirSync(dir), [ROOT], 'the temp folder is removed');
    // a good unpack replaces the old copy in one rename
    const goodRun = async (args) => {
      if (args[0] === '-tf') return { code: 0, out: `${ROOT}/\n${ROOT}/blender.exe\n`, err: '' };
      mkdirSync(path.join(args[3], ROOT), { recursive: true });
      writeFileSync(path.join(args[3], ROOT, 'blender.exe'), 'new');
      return { code: 0, out: '', err: '' };
    };
    await unpackZip({ zip: 'z.zip', dir, root: ROOT, exe: 'blender.exe', run: goodRun });
    assert.equal(readFileSync(path.join(dir, ROOT, 'blender.exe'), 'utf8'), 'new');
    assert.deepEqual(readdirSync(dir), [ROOT], 'old copy and temp folder removed');
    assert.ok(existsSync(path.join(linkTarget, 'keep.txt')), 'removing the temp folder removed the link, not what it pointed at');
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(linkTarget, { recursive: true, force: true }); }
});

test('get: refused with plain words when the drive is too full (download + unpacked size) or while live; nothing starts', async () => {
  const root = tmp('space');
  try {
    const zip = Buffer.alloc(1000, 1);
    const it = item('https://127.0.0.1', zip);
    let r = await mgr(root, [it], { freeBytes: () => 2500 }).call('POST', { id: it.id, action: 'start' });
    assert.equal(r.code, 409);
    assert.equal(r.body.error, 'space');
    assert.match(r.body.message, /^Not enough free space for 3D snaps \(test\): it needs 1 MB and the drive with Ujwalam's data has 1 MB free\. Free some space \(Settings > Storage\) and try again\.$/);
    const live = mgr(root, [it], { live: () => true, freeBytes: () => 1e12 });
    r = await live.call('POST', { id: it.id, action: 'start' });
    assert.equal(r.code, 409);
    assert.match(r.body.message, /^Get 3D snaps waits for the stream to end: .*Click it again after the stream\.$/);
    assert.equal((await live.call('GET')).body.items[0].state, 'missing');
    assert.ok(!existsSync(path.join(root, 'downloads')), 'nothing written');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('cancel while unpacking stops tar and deletes everything', { skip: winOnly }, async () => {
  const root = tmp('cancel');
  const zip = makeZip(root);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    let release;
    const started = new Promise((res) => { release = res; });
    const hangingTar = (args, o) => (args[0] === '-tf' ? runTar(args, o) : new Promise((resolve, reject) => {
      release();
      o.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
    }));
    const { d, call } = mgr(root, [it], { tarRun: hangingTar });
    await call('POST', { id: it.id, action: 'start' });
    await started;
    assert.equal((await call('GET')).body.items[0].state, 'unpacking');
    const r = await call('POST', { id: it.id, action: 'cancel' });
    assert.equal(r.body.item.state, 'missing');
    assert.match(r.body.item.message, /Cancelled/);
    assert.ok(!existsSync(path.join(root, 'downloads', 'partial', it.id)));
    assert.deepEqual(readdirSync(path.join(root, 'models', 'blender')), [], 'temp folder removed');
    await d.promise(it.id);
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('remove: one click deletes the unpacked copy and frees the space; refused while live; findBlender then finds none', { skip: winOnly }, async () => {
  const root = tmp('remove');
  const zip = makeZip(root);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    let live = false;
    const { d, call } = mgr(root, [it], { live: () => live });
    await call('POST', { id: it.id, action: 'start' });
    await d.promise(it.id);
    assert.equal((await call('GET')).body.items[0].state, 'ready');
    live = true;
    let r = await call('POST', { id: it.id, action: 'remove' });
    assert.deepEqual([r.code, r.body.error], [409, 'live']);
    live = false;
    r = await call('POST', { id: it.id, action: 'remove' });
    assert.equal(r.code, 200);
    assert.deepEqual([r.body.item.state, r.body.item.message], ['missing', 'Removed; the space is free again.']);
    assert.ok(!existsSync(path.join(root, 'models', 'blender')), 'moved aside before the answer');
    await d.settled(); // the delete runs on after the answer (async, never blocks the server)
    assert.deepEqual(readdirSync(path.join(root, 'models')), [], 'models/blender and its aside folder are gone');
    assert.equal(downloadedBlender(path.join(root, 'models'), it), null);
    r = await mgr(root, [{ ...it, removable: false }]).call('POST', { id: it.id, action: 'remove' });
    assert.equal(r.code, 400, 'only removable items');
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('one lookup order: modelsDirFor and the clip worker UJWALAM_BLENDER', () => {
  assert.equal(modelsDirFor({ env: { UJWALAM_MODELS_DIR: 'M' }, dataDir: 'X/data/d' }), path.resolve('M'));
  assert.equal(modelsDirFor({ env: {}, dataDir: path.join('R', 'data') }), path.join(path.resolve('R'), 'models'), 'next to the data folder, as the download manager');
  assert.equal(modelsDirFor({ env: {} }), null);
  assert.deepEqual(blenderEnv('D', { env: { UJWALAM_BLENDER: 'set' }, find: () => assert.fail('not looked up') }), {});
  let asked = null;
  assert.deepEqual(blenderEnv(path.join('R', 'data'), { env: {}, find: (o) => { asked = o.modelsDir; return 'B\\blender.exe'; } }), { UJWALAM_BLENDER: 'B\\blender.exe' });
  assert.equal(asked, path.join(path.resolve('R'), 'models'));
  assert.deepEqual(blenderEnv('D', { env: {}, find: () => null }), {});
  // UJWALAM_BLENDER: only an absolute path to a file named blender.exe (the clip worker's rule)
  const none = { repo: 'none', modelsDir: null, exists: () => true, list: () => [] };
  assert.equal(findBlender({ env: { UJWALAM_BLENDER: path.resolve('B', 'blender.exe') }, ...none }), path.resolve('B', 'blender.exe'));
  assert.equal(findBlender({ env: { UJWALAM_BLENDER: path.resolve('B', 'evil.exe') }, ...none }), null);
  assert.equal(findBlender({ env: { UJWALAM_BLENDER: 'blender.exe' }, ...none }), null, 'not relative');
});

test('data rules: a removable item needs its own folder, two levels deep (Remove deletes it whole)', () => {
  const base = item('https://x', Buffer.alloc(10));
  assert.ok(itemProblems({ ...base, dest: 'models' }).some((p) => /two levels/.test(p)), 'one level refused');
  assert.deepEqual(itemProblems({ ...base, dest: 'models', removable: false }).filter((p) => /two levels/.test(p)), [], 'only for removable items');
  const other = (dest) => ({ ...base, id: 'other', removable: false, unpack: undefined, dest });
  assert.deepEqual(destOverlaps([base, other('models/whisper')]), []);
  for (const d of ['models/blender', 'models/blender/x', 'models']) assert.equal(destOverlaps([base, other(d)]).length, 1, d);
  const root = tmp('overlap');
  try {
    const m = mgr(root, [base, other('models/blender/sub')]);
    assert.deepEqual(m.d.list(), [], 'fail closed: no item offered');
    assert.match(m.out.join('\n'), /folder is shared/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('first use: the unpacked tree must still have the counted files and bytes; leftovers of a stopped run are swept at start', { skip: winOnly }, async () => {
  const root = tmp('tree');
  const zip = makeZip(root);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    const first = mgr(root, [it]);
    await first.call('POST', { id: it.id, action: 'start' });
    await first.d.promise(it.id);
    const dest = path.join(root, 'models', 'blender');
    writeFileSync(path.join(dest, ROOT, 'license', 'added.txt'), 'x');
    assert.equal(isReady(root, it), true, 'the cheap check sees only blender.exe');
    assert.equal(await verifyOnUse(root, it), false, 'one more file: not the copy that was unpacked');
    assert.ok(!existsSync(path.join(dest, MARKER)), 'the marker goes, so Get 3D snaps is offered again');
    assert.deepEqual(await treeSize(path.join(dest, ROOT)), { files: 4, bytes: EXE_BYTES.length + 'print(1)\n'.length + 'licence text\n'.length * 200 + 1, links: 0 });
    // a stopped unpack, replace or remove leaves folders behind: the next start deletes them
    for (const p of [path.join(dest, '.unpacking-1-2', 'a'), path.join(dest, '.old-1-2', 'b'), path.join(root, 'models', 'blender.removing-1-2', 'c')]) { mkdirSync(p, { recursive: true }); }
    const second = mgr(root, [it]);
    await second.d.settled();
    assert.deepEqual(readdirSync(dest).sort(), [ROOT]);
    assert.deepEqual(readdirSync(path.join(root, 'models')), ['blender']);
    await sweepLeftovers(path.join(root, 'no-such')); // nothing there: no error
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('get: the zip is hashed again right before tar; a file changed in between is deleted and never unpacked', { skip: winOnly }, async () => {
  const root = tmp('rehash');
  const zip = makeZip(root);
  const { s, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    let n = 0;
    const flip = async () => { // after the first (download) check: the same size, other bytes
      if (++n !== 1) return;
      const dir = path.join(root, 'downloads', 'partial', it.id);
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.zip') || x.endsWith('.part'))) writeFileSync(path.join(dir, f), Buffer.alloc(zip.length, 7));
    };
    const { d, call, tars } = mgr(root, [it], { hashBetween: flip });
    await call('POST', { id: it.id, action: 'start' });
    await d.promise(it.id);
    const v = (await call('GET')).body.items[0];
    assert.equal(v.state, 'failed', JSON.stringify(v));
    assert.match(v.message, /changed after it was checked; it was deleted\. Click Try again/);
    assert.deepEqual(tars, [], 'tar never ran');
    assert.ok(!existsSync(path.join(root, 'models', 'blender', ROOT)));
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a failed unpack still says so after a restart (not "Paused at 100 %"); Try again unpacks the kept zip', { skip: winOnly }, async () => {
  const root = tmp('failnote');
  const zip = makeZip(root);
  const { s, seen, base } = await server({ '/b.zip': zip });
  try {
    const it = item(base, zip);
    const broken = (args, o) => (args[0] === '-tf' ? runTar(args, o) : Promise.resolve({ code: 1, out: '', err: 'disk error\n' }));
    const first = mgr(root, [it], { tarRun: broken });
    await first.call('POST', { id: it.id, action: 'start' });
    await first.d.promise(it.id);
    const after = mgr(root, [it]); // a new app run
    const v = (await after.call('GET')).body.items[0];
    assert.equal(v.state, 'failed');
    assert.match(v.message, /could not be unpacked: unpacking stopped \(disk error\)\. The download is kept; click Try again\./);
    await after.call('POST', { id: it.id, action: 'start' });
    await after.d.promise(it.id);
    assert.equal((await after.call('GET')).body.items[0].state, 'ready');
    assert.equal(seen.length, 1, 'the kept zip was used, not downloaded again');
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('free space counts an old unpacked copy as taken (it stays until the new one is in place)', async () => {
  const root = tmp('space2');
  try {
    const zip = Buffer.alloc(1000, 1);
    const it = item('https://127.0.0.1', zip);
    mkdirSync(path.join(root, 'models', 'blender', ROOT), { recursive: true });
    const r = await mgr(root, [it], { freeBytes: () => 3500 }).call('POST', { id: it.id, action: 'start' });
    assert.equal(r.body.error, 'space', '3150 for download + unpack, plus 2000 for the old copy');
    assert.match(r.body.message, /it needs 1 MB/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('remove: a Start clicked while Remove waits for the live check is refused', async () => {
  const root = tmp('race');
  try {
    const it = item('https://127.0.0.1', Buffer.alloc(10));
    let answer;
    const gate = new Promise((res) => { answer = res; });
    const m = mgr(root, [it], { hostStatus: () => gate, freeBytes: () => 1e12 });
    const removing = m.call('POST', { id: it.id, action: 'remove' });
    await new Promise((res) => setImmediate(res));
    const start = await m.d.act(it.id, 'start').then(([code, body]) => ({ code, body }));
    answer({ live: false, recording: false });
    assert.deepEqual([start.code, start.body.error], [409, 'busy']);
    assert.equal((await removing).code, 200);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('kill snaps: Blender is looked up again at most every 30 s while missing, and found again after Remove', () => {
  let t = 0; let finds = 0; let have = null; const files = new Set();
  const lk = blenderLookup({ find: () => { finds++; return have; }, exists: (p) => files.has(p), nowMs: () => t });
  assert.equal(lk.get(), '');
  t = 29999; assert.equal(lk.get(), ''); assert.equal(finds, 1, 'not again within 30 s');
  have = 'D\\blender.exe'; files.add(have);
  t = 30000; assert.equal(lk.get(), 'D\\blender.exe', 'a copy downloaded meanwhile is picked up'); assert.equal(finds, 2);
  t = 30001; lk.get(); assert.equal(finds, 2, 'kept while the file is there');
  files.delete(have); have = null; // Remove 3D snaps
  assert.equal(lk.get(), '', 'gone: looked up at once, none'); assert.equal(finds, 3);
  have = 'E\\blender.exe'; files.add(have);
  t = 30002; assert.equal(lk.get(), ''); assert.equal(finds, 3);
  t = 60001; assert.equal(lk.get(), 'E\\blender.exe');
});
