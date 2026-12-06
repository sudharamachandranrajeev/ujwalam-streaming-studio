// SPDX-License-Identifier: GPL-3.0-or-later
// What Setup brings over from an earlier install (D483, 2026-12-05): the group file data/install/import-groups.json,
// the split of a data folder into items (tools/package/import-groups.mjs), the crash-safe move and copy with its
// journal, the uninstaller's group removal, and the after-install step that runs it (tools/package/inno-post.mjs).
// Only folders made here are touched; a drive change and a power loss are simulated by injected steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JOURNAL, loadGroups, ownGroup, parseGroups, pendingImport, removeGroups, repointFilter, runImport, scanData, scanLines, splitsFolder } from '../tools/package/import-groups.mjs';
import { GROUPS_FILE, parseArgs, postInstall, repointConfig } from '../tools/package/inno-post.mjs';
import { INSTALL_MARKER, PROGRAM_DIR } from '../services/common/install-root.mjs';

const defs = loadGroups(GROUPS_FILE);
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), `ujw-import-${p}-`));
const put = (base, rel, body = 'x') => { const f = path.join(base, ...rel.split('/')); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, body); return f; };
const has = (base, rel) => existsSync(path.join(base, ...rel.split('/')));
const read = (base, rel) => readFileSync(path.join(base, ...rel.split('/')), 'utf8');

/** A data folder like a real one (names from the code; see the comment in import-groups.json). */
function fakeData(data) {
  put(data, 'core/settings.json', '{"theme":"dark"}');
  put(data, 'core/flags.local.json', '{}');
  put(data, 'core/pseudo.key', 'k');
  put(data, 'core/event-core.db', 'db');
  put(data, 'core/stalls.jsonl', 's');
  put(data, 'core/bots/state.json', '{}');
  put(data, 'core/posting/ledger.json', JSON.stringify({ entries: { a: { dir: path.join(data, 'core', 'posting', 'packages', 'p1') }, b: { video: path.join(data, 'host', 'recordings', 'r1.mkv') } } }));
  put(data, 'core/posting/packages/p1/v.mp4', 'v'.repeat(100));
  put(data, 'core/clips/uploads.json', '{}');
  put(data, 'core/clips/run-1.log', 'log');
  put(data, 'core/clips/runs/r1/reel.mp4', 'r'.repeat(500));
  put(data, 'core/clips/2026-12-01/game_short_20261201-200000_x_01_v.mp4', 'f'.repeat(30));
  put(data, 'core/projects/p.json', '{}');
  put(data, 'core/logs/a.log', 'l');
  put(data, 'core/live-clips/c1.mp4', 'c');
  put(data, 'host/host.json', '{}');
  put(data, 'host/obs-config/basic/scenes/s.json', '{}');
  put(data, 'host/recordings/r1.mkv', 'm'.repeat(1000));
  put(data, 'host/logs/h.log', 'h');
  put(data, 'models/whisper/m.bin', 'w'.repeat(50));
  put(data, 'ujwalam.json', JSON.stringify({ profile: path.join(data, 'profile.local.json'), clipRoot: 'D:\\clips' }));
  put(data, 'profile.local.json', '{}');
  put(data, 'feedback/f.md', 'f');
  put(data, 'mystery.bin', 'z');
}

test('import groups: the file loads, ends with "other", and every group explains itself', () => {
  assert.deepEqual(defs.map((g) => g.id), ['settings', 'scenes', 'recordings', 'projects', 'clips', 'posting', 'clipwork', 'models', 'logs', 'other']);
  assert.deepEqual(defs.filter((g) => !g.default).map((g) => g.id), ['clipwork', 'logs'], 'clip work folders and logs are not ticked');
  for (const g of defs) assert.ok(g.explain.length > 20 && g.unticked.length > 20, g.id);
  assert.throws(() => parseGroups({ groups: [{ id: 'a', title: 't', explain: 'e', unticked: 'u', default: true, paths: ['../x'] }] }), /bad path/);
  assert.throws(() => parseGroups({ groups: [{ id: 'a', title: 't', explain: 'e', unticked: 'u', default: true, paths: [] }] }), /last group must be "other"/);
  assert.throws(() => parseGroups({ groups: [{ id: 'other', title: 't', explain: 'e', unticked: 'u', default: true, paths: [] }, { id: 'other', title: 't', explain: 'e', unticked: 'u', default: true, paths: [] }] }), /repeated/);
});

test('import groups: the most exact path wins; a folder with a more exact path inside is split', () => {
  const g = (rel, dir = false) => ownGroup(rel.split('/'), dir, defs);
  assert.equal(g('core/settings.json'), 'settings');
  assert.equal(g('core/pseudo.key'), 'settings');
  assert.equal(g('core/stalls.jsonl'), 'logs', 'core/stalls* beats core/*');
  assert.equal(g('core/posting', true), 'posting');
  // Review HIGH 2: the finished clips (a folder per day, the list the app reads) are ticked; only runs/ is clip work.
  assert.equal(g('core/clips', true), null);
  assert.equal(g('core/clips/uploads.json'), 'clips');
  assert.equal(g('core/clips/2026-12-01', true), 'clips');
  assert.equal(g('core/clips/control', true), 'clips');
  assert.equal(g('core/clips/run-7.log'), 'logs');
  assert.equal(g('core/clips/run-7-long.log.1'), 'logs', 'D503: the rotated step log too');
  assert.equal(g('core/clips/runs', true), 'clipwork');
  assert.equal(g('core/clips/runs/r1', true), 'clipwork');
  assert.ok(defs.find((x) => x.id === 'clips').default && !defs.find((x) => x.id === 'clipwork').default);
  assert.equal(g('host', true), 'scenes');
  assert.equal(g('host/recordings', true), 'recordings');
  assert.equal(g('core/odd', true), null, 'core/* names files only');
  assert.ok(splitsFolder(['core'], defs) && splitsFolder(['host'], defs) && splitsFolder(['core', 'clips'], defs) && splitsFolder(['core', 'clips', 'runs'], defs));
  assert.ok(!splitsFolder(['core', 'posting'], defs) && !splitsFolder(['models'], defs));
});

test('import groups: scan splits a data folder into items with sizes; unknown items fall into "other"', () => {
  const t = tmp('scan');
  try {
    const data = path.join(t, 'data');
    fakeData(data);
    const s = scanData(data, defs);
    const by = Object.fromEntries(s.items.map((i) => [i.rel, i.group]));
    assert.equal(by['core/clips/runs/r1'], 'clipwork');
    assert.equal(by['core/clips/2026-12-01'], 'clips');
    assert.equal(by['host/obs-config'], 'scenes');
    assert.equal(by['host/recordings'], 'recordings');
    assert.equal(by['core/live-clips'], 'recordings');
    assert.equal(by['mystery.bin'], 'other');
    assert.equal(by.feedback, 'logs');
    assert.equal(s.totals.recordings.bytes, 1001);
    assert.equal(s.total, s.items.reduce((a, i) => a + i.bytes, 0));
    const lines = scanLines(s, defs);
    assert.equal(lines.filter((l) => l.startsWith('group\t')).length, defs.length);
    assert.ok(lines.includes('other\tmystery.bin\t1'));
    assert.equal(lines.at(-1), `total\t${s.total}`);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

const TICKED = defs.filter((g) => g.default).map((g) => g.id);

test('import: move on one drive renames each item; unticked items stay; journal gone; empty old folders removed', () => {
  const t = tmp('move');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    fakeData(path.join(from, 'data'));
    mkdirSync(to);
    const lines = [];
    const r = runImport({ from, to, mode: 'move', groups: TICKED, defs }, (s) => lines.push(s));
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    for (const rel of ['core/settings.json', 'core/posting/ledger.json', 'host/recordings/r1.mkv', 'models/whisper/m.bin', 'mystery.bin', 'core/clips/uploads.json', 'core/clips/2026-12-01/game_short_20261201-200000_x_01_v.mp4']) {
      assert.ok(has(nd, rel) && !has(od, rel), rel);
    }
    for (const rel of ['core/clips/runs/r1/reel.mp4', 'core/logs/a.log', 'core/clips/run-1.log', 'core/stalls.jsonl', 'feedback/f.md']) assert.ok(has(od, rel) && !has(nd, rel), `${rel} stays`);
    assert.deepEqual(readdirSync(path.join(od, 'host')), ['logs'], 'only the unticked logs stay in host');
    assert.ok(!has(od, 'models') && !has(od, 'core/posting'), 'emptied folders are removed');
    assert.ok(existsSync(od), 'the old data folder itself stays');
    assert.ok(!existsSync(path.join(to, JOURNAL)));
    assert.equal(r.left, 0);
    assert.ok(lines.some((l) => /left in the old folder \(not ticked\): Clip work folders/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /^done: core\/posting$/.test(l)));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

const exdev = () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };

test('import: move to another drive = copy, check, then delete; copy mode leaves the old folder as it was', () => {
  const t = tmp('xdev');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    fakeData(path.join(from, 'data'));
    mkdirSync(to);
    runImport({ from, to, mode: 'move', groups: ['recordings', 'posting'], defs }, () => {}, { rename: exdev });
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    assert.equal(read(nd, 'host/recordings/r1.mkv'), 'm'.repeat(1000));
    assert.ok(!has(od, 'host/recordings') && !has(od, 'core/posting'));
    assert.ok(has(od, 'host/host.json'), 'scenes not ticked: stays');
    assert.ok(!readdirSync(nd, { recursive: true }).some((n) => String(n).endsWith('.copying')));

    const to2 = path.join(t, 'Copy');
    mkdirSync(to2);
    const before = readdirSync(od, { recursive: true }).sort();
    runImport({ from, to: to2, mode: 'copy', groups: TICKED, defs }, () => {});
    assert.deepEqual(readdirSync(od, { recursive: true }).sort(), before, 'copy: nothing changed in the old folder');
    assert.equal(read(path.join(to2, 'data'), 'core/settings.json'), '{"theme":"dark"}');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

/** Every file of the original tree is in the old folder, the new one, or both. */
function noneLost(files, od, nd) {
  for (const rel of files) assert.ok(has(od, rel) || has(nd, rel), `lost: ${rel}`);
}

test('import: a run stopped at any step (power loss) loses nothing, and the next run finishes it', () => {
  for (const [step, n] of [['moving', 1], ['copied', 2], ['deleting', 3]]) {
    const t = tmp(`crash-${step}`);
    try {
      const from = path.join(t, 'Old'); const to = path.join(t, 'New');
      const od = path.join(from, 'data'); const nd = path.join(to, 'data');
      fakeData(od);
      mkdirSync(to);
      const files = readdirSync(od, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(od, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
      let seen = 0;
      const crash = { rename: exdev, hook: (s) => { if (s === step && ++seen === n) throw new Error('power loss'); } };
      assert.throws(() => runImport({ from, to, mode: 'move', groups: TICKED, defs }, () => {}, crash), /power loss/);
      noneLost(files, od, nd);
      const j = pendingImport(to);
      assert.ok(j && j.items.some((i) => ['moving', 'copying', 'copied'].includes(i.state)), `${step}: journal kept with the stopped item`);
      // Without --resume the half-done import is left as it is.
      assert.equal(runImport({ to, defs }, () => {}), null);
      const r = runImport({ to, defs, resume: true }, () => {});
      noneLost(files, od, nd);
      assert.equal(r.journalKept, false);
      assert.ok(!existsSync(path.join(to, JOURNAL)));
      for (const rel of ['core/settings.json', 'host/recordings/r1.mkv', 'core/posting/packages/p1/v.mp4']) assert.ok(has(nd, rel) && !has(od, rel), `${step}: ${rel}`);
      assert.ok(!readdirSync(nd, { recursive: true }).some((x) => String(x).endsWith('.copying')), 'no half copy left');
    } finally { rmSync(t, { recursive: true, force: true }); }
  }
});

test('import: never overwrites what the new folder has; a file that cannot be deleted leaves a copy in both', () => {
  const t = tmp('conflict');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    fakeData(od);
    mkdirSync(to);
    let seen = 0;
    assert.throws(() => runImport({ from, to, mode: 'move', groups: TICKED, defs }, () => {}, { hook: (s) => { if (s === 'moving' && ++seen === 1) throw new Error('stop'); } }));
    // Before the next run, something else puts its own models folder in the new data folder.
    put(nd, 'models/mine.bin', 'mine');
    const lines = [];
    const busyOnce = (p) => { if (path.basename(p) === 'r1.mkv') throw Object.assign(new Error('in use'), { code: 'EBUSY' }); unlinkSync(p); };
    const r = runImport({ to, defs, resume: true }, (s) => lines.push(s), { rename: exdev, unlink: busyOnce });
    assert.equal(read(nd, 'models/mine.bin'), 'mine');
    assert.ok(has(od, 'models/whisper/m.bin') && !has(nd, 'models/whisper/m.bin'), 'conflict: the old one stays');
    assert.ok(has(od, 'host/recordings/r1.mkv') && has(nd, 'host/recordings/r1.mkv'), 'in use: a copy in both');
    assert.ok(lines.some((l) => /^conflict: models/.test(l)) && lines.some((l) => /^partly: host\/recordings/.test(l)), lines.join('\n'));
    assert.ok(r.brought.includes('host/recordings') && !r.brought.includes('models'));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('uninstall: removes only the ticked groups, never outside the data folder, links not followed', () => {
  const t = tmp('remove');
  try {
    const data = path.join(t, 'Ujwalam', 'data');
    fakeData(data);
    const outside = path.join(t, 'outside');
    put(outside, 'precious.txt', 'keep');
    let linked = true;
    try { symlinkSync(outside, path.join(data, 'core', 'clips', 'runs', 'r1', 'link'), 'junction'); } catch { linked = false; }
    const r = removeGroups(data, ['clipwork', 'logs'], defs);
    assert.ok(!has(data, 'core/clips/runs/r1') && !has(data, 'core/logs') && !has(data, 'host/logs') && !has(data, 'core/stalls.jsonl'));
    assert.ok(has(data, 'core/settings.json') && has(data, 'host/recordings/r1.mkv') && has(data, 'core/clips/uploads.json'));
    assert.equal(read(outside, 'precious.txt'), 'keep');
    assert.ok(r.removed >= 5);
    if (linked) assert.ok(!existsSync(path.join(data, 'core', 'clips', 'runs', 'r1', 'link')));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post: --import-from moves the ticked groups and points only the brought paths at the new folder', () => {
  const t = tmp('post');
  try {
    const old = path.join(t, 'Local', 'Ujwalam');
    const od = path.join(old, 'data');
    fakeData(od);
    const root = path.join(t, 'New Root');
    mkdirSync(path.join(root, PROGRAM_DIR), { recursive: true });
    writeFileSync(path.join(root, PROGRAM_DIR, 'release.json'), '{"version":"1.0.5"}');
    writeFileSync(path.join(root, INSTALL_MARKER), '{}');
    const o = parseArgs(['--root', root, '--import-from', old, '--mode', 'move', '--groups', 'settings,posting,projects']);
    const lines = [];
    assert.equal(postInstall(o, (s) => lines.push(s)), 0, lines.join('\n'));
    const nd = path.join(root, 'data');
    const ledger = JSON.parse(read(nd, 'core/posting/ledger.json'));
    assert.equal(ledger.entries.a.dir, path.join(nd, 'core', 'posting', 'packages', 'p1'), 'brought: repointed');
    assert.equal(ledger.entries.b.video, path.join(od, 'host', 'recordings', 'r1.mkv'), 'left in the old folder: still points there');
    assert.equal(JSON.parse(read(nd, 'ujwalam.json')).profile, path.join(nd, 'profile.local.json'));
    assert.ok(has(od, 'host/recordings/r1.mkv'));
    assert.ok(/import|bringing data over/.test(lines.join('\n')));
    // Arguments: the mode and groups are needed with --import-from.
    assert.throws(() => parseArgs(['--root', root, '--import-from', old]), /needs --mode/);
    assert.throws(() => parseArgs(['--root', root, '--import-from', old, '--mode', 'zap', '--groups', 'a']), /move or copy/);
    assert.deepEqual(parseArgs(['--root', root, '--resume', '--repair']), { root, resume: true, repair: true });
    // A second run (an update in place) brings nothing over again.
    const l2 = [];
    assert.equal(postInstall(parseArgs(['--root', root, '--import-from', old, '--mode', 'move', '--groups', 'recordings']), (s) => l2.push(s)), 0);
    assert.ok(l2.some((l) => /exists already/.test(l)) && has(od, 'host/recordings/r1.mkv'));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post (review M5): repointFilter repoints a brought item, and a folder only when all in it was brought', () => {
  const items = [{ rel: 'core/posting', state: 'done' }, { rel: 'ujwalam.json', state: 'done' }, { rel: 'core/clips/2026-12-01', state: 'partly' }, { rel: 'models', state: 'conflict' }];
  const c = repointFilter(items, ['core/clips/runs/r1', 'core/logs']);
  assert.ok(c('ujwalam.json') && c(path.join('core', 'posting', 'x')) && c('core/posting') && c('core/clips/2026-12-01/a.mp4'));
  assert.ok(!c(''), 'the data folder itself: not all of it was brought');
  assert.ok(!c('core') && !c('core/clips'), 'a folder that also holds what stayed behind keeps pointing at the old folder');
  assert.ok(!c('core/clips/runs/r1/x') && !c('models/m.bin') && !c('core/postingX') && !c('host/recordings/r.mkv'));
  const all = repointFilter([{ rel: 'core/clips/2026-12-01', state: 'done' }, { rel: 'core/clips/uploads.json', state: 'done' }]);
  assert.ok(all('core/clips') && all(''), 'every item under it was brought');
  const o = 'C:\\O\\data', n = 'C:\\N\\data';
  assert.deepEqual(repointConfig({ a: `${o}\\core\\posting\\p`, b: `${o}\\host\\r.mkv`, c: `${o}\\core` }, o, n, c), { a: `${n}\\core\\posting\\p`, b: `${o}\\host\\r.mkv`, c: `${o}\\core` });
});

test('inno-post (review LOW c): forward-slash paths and file:// URLs are repointed in the same form', () => {
  const o = 'C:\\O d\\data', n = 'C:\\N\\data';
  const v = { s: 'C:/O d/data/core/posting/p', u: pathToFileURL('C:\\O d\\data\\core\\posting\\p.mp4').href, b: 'C:/O d/data/host/r.mkv', x: 'core/posting/rel' };
  const r = repointConfig(v, o, n, repointFilter([{ rel: 'core/posting', state: 'done' }]));
  assert.equal(r.s, 'C:/N/data/core/posting/p');
  assert.equal(r.u, pathToFileURL('C:\\N\\data\\core\\posting\\p.mp4').href);
  assert.equal(r.b, 'C:/O d/data/host/r.mkv', 'not brought: kept');
  assert.equal(r.x, 'core/posting/rel', 'a relative path is not a path into the old folder');
});

/** fakeData plus two clip runs; the post ledger names a package folder in run r2 (services/posting/index.mjs packageRun). */
function fakeWithRunPosts(data) {
  fakeData(data);
  put(data, 'core/clips/runs/r2/posts/c1/youtube/v.mp4', 'p'.repeat(40));
  put(data, 'core/clips/runs/r2/render.json', '{}');
  put(data, 'core/posting/ledger.json', JSON.stringify({ version: 1, entries: {
    'a:youtube': { dir: path.join(data, 'core', 'posting', 'packages', 'p1') },
    'b:youtube': { dir: path.join(data, 'core', 'clips', 'runs', 'r2', 'posts', 'c1', 'youtube') },
  } }));
}

test('import (review HIGH 2): the run folders the post ledger names come with the posting queue; the others stay', () => {
  const t = tmp('pull');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    fakeWithRunPosts(od);
    const s = scanData(od, defs);
    assert.deepEqual(s.pulls.map((p) => [p.by, p.rel, p.group]), [['posting', 'core/clips/runs/r2', 'clipwork']]);
    assert.ok(scanLines(s, defs).includes(`pull\tposting\tclipwork\t${s.items.find((i) => i.rel === 'core/clips/runs/r2').bytes}\t1`));
    mkdirSync(to);
    const lines = [];
    const r = runImport({ from, to, mode: 'move', groups: TICKED, defs }, (l) => lines.push(l));
    assert.ok(has(nd, 'core/clips/runs/r2/posts/c1/youtube/v.mp4') && !has(od, 'core/clips/runs/r2'), 'the run a queued post uses came along');
    assert.ok(has(od, 'core/clips/runs/r1/reel.mp4') && !has(nd, 'core/clips/runs/r1'), 'clip work not ticked: stays');
    assert.ok(lines.some((l) => /^brought with Posting queue and scheduled posts \(its list uses files in it\): core\/clips\/runs\/r2 \(Clip work folders\)$/.test(l)), lines.join('\n'));
    assert.equal(r.items.find((i) => i.rel === 'core/clips/runs/r2').by, 'posting');
    assert.ok(r.notBrought.includes('core/clips/runs/r1'));
    // Posting not ticked: nothing is pulled.
    const t2 = path.join(t, 'Old2'); const to2 = path.join(t, 'New2');
    fakeWithRunPosts(path.join(t2, 'data'));
    mkdirSync(to2);
    runImport({ from: t2, to: to2, mode: 'copy', groups: ['settings'], defs }, () => {});
    assert.ok(!has(path.join(to2, 'data'), 'core/clips/runs/r2'));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('uninstall (review HIGH 2): removing clip work keeps a run folder the kept posting queue uses', () => {
  const t = tmp('keep-used');
  try {
    const data = path.join(t, 'data');
    fakeWithRunPosts(data);
    const lines = [];
    const r = removeGroups(data, ['clipwork'], defs, (l) => lines.push(l));
    assert.ok(!has(data, 'core/clips/runs/r1') && has(data, 'core/clips/runs/r2/posts/c1/youtube/v.mp4'));
    assert.deepEqual(r.left, ['core/clips/runs/r2']);
    assert.ok(lines.some((l) => /^kept: core\/clips\/runs\/r2 \(Posting queue/.test(l)), lines.join('\n'));
    removeGroups(data, ['clipwork', 'posting'], defs);
    assert.ok(!has(data, 'core/clips/runs/r2') && !has(data, 'core/posting'), 'both removed together');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('import (review M3): a file the studio made at the target while the move was half done is a conflict, never ours', () => {
  const t = tmp('m3');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    fakeData(od);
    mkdirSync(to);
    // Stopped right after the journal noted "moving" for the first item (core/bots, then core/event-core.db ...).
    let seen = 0;
    assert.throws(() => runImport({ from, to, mode: 'move', groups: ['settings'], defs }, () => {}, { hook: (s) => { if (s === 'moving' && ++seen === 2) throw new Error('power loss'); } }));
    const j = pendingImport(to);
    const stopped = j.items.find((i) => i.state === 'moving');
    assert.ok(stopped && !stopped.dir, stopped?.rel);
    // The studio starts and writes its own file there, the same size as the old one.
    const old = read(od, stopped.rel);
    put(nd, stopped.rel, 'n'.repeat(old.length));
    const lines = [];
    const r = runImport({ to, defs, resume: true }, (l) => lines.push(l), { rename: exdev });
    assert.equal(read(od, stopped.rel), old, 'the old file is kept');
    assert.equal(read(nd, stopped.rel), 'n'.repeat(old.length), 'the studio\'s file is not touched');
    assert.equal(r.items.find((i) => i.rel === stopped.rel).state, 'conflict');
    assert.ok(lines.some((l) => l === `conflict: ${stopped.rel} (the new data folder has it already; the old one is kept in the old folder)`), lines.join('\n'));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('import (review M4): a file changed after its copy, on either side, is kept in both and logged', () => {
  const t = tmp('m4');
  try {
    const from = path.join(t, 'Old'); const to = path.join(t, 'New');
    const od = path.join(from, 'data'); const nd = path.join(to, 'data');
    fakeData(od);
    mkdirSync(to);
    // Another drive: copy, check, then the delete step. Stop right before it and change files on both sides.
    assert.throws(() => runImport({ from, to, mode: 'move', groups: ['recordings'], defs }, () => {}, { rename: exdev, hook: (s, it) => { if (s === 'deleting' && it.rel === 'host/recordings') throw new Error('stop'); } }));
    assert.equal(read(nd, 'host/recordings/r1.mkv'), 'm'.repeat(1000));
    put(od, 'host/recordings/r2.mkv', 'q');
    // The same size, a later change time: only the change time tells the copy is no longer the same.
    const later = new Date(Date.now() + 60000);
    put(od, 'host/recordings/r1.mkv', 'M'.repeat(1000));
    utimesSync(path.join(od, 'host', 'recordings', 'r1.mkv'), later, later);
    const lines = [];
    const r = runImport({ to, defs, resume: true }, (l) => lines.push(l), { rename: exdev });
    assert.equal(read(od, 'host/recordings/r1.mkv'), 'M'.repeat(1000), 'changed after the copy: kept in the old folder');
    assert.equal(read(nd, 'host/recordings/r1.mkv'), 'm'.repeat(1000));
    assert.ok(has(od, 'host/recordings/r2.mkv'), 'not in the copy: kept');
    assert.equal(r.items.find((i) => i.rel === 'host/recordings').state, 'partly');
    assert.ok(lines.includes('kept in both (changed after the copy): host/recordings/r1.mkv'), lines.join('\n'));
    // An unchanged item finishes as before.
    assert.ok(has(nd, 'core/live-clips/c1.mp4') && !has(od, 'core/live-clips'));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('import (review LOW d): an old data folder that is a junction is refused, never followed', (tt) => {
  const t = tmp('lowd');
  try {
    const real = path.join(t, 'Elsewhere', 'data');
    fakeData(real);
    const from = path.join(t, 'Old');
    mkdirSync(from);
    try { symlinkSync(real, path.join(from, 'data'), 'junction'); } catch { tt.skip('junctions cannot be made here'); return; }
    const s = scanData(path.join(from, 'data'), defs);
    assert.equal(s.items.length, 0);
    assert.ok(scanLines(s, defs).includes('link\t.'));
    const to = path.join(t, 'New');
    mkdirSync(to);
    const lines = [];
    assert.equal(runImport({ from, to, mode: 'move', groups: TICKED, defs }, (l) => lines.push(l)), null);
    assert.ok(lines.some((l) => /is a link or junction \(never followed\)/.test(l)), lines.join('\n'));
    assert.ok(has(real, 'core/settings.json') && !existsSync(path.join(to, 'data')) && !existsSync(path.join(to, JOURNAL)));
  } finally { rmSync(t, { recursive: true, force: true }); }
});
