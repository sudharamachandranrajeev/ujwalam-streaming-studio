// SPDX-License-Identifier: GPL-3.0-or-later
// What Setup brings over from an earlier install (D483, 2026-12-05): the group file data/install/import-groups.json,
// the split of a data folder into items (tools/package/import-groups.mjs), the crash-safe move and copy with its
// journal, the uninstaller's group removal, and the after-install step that runs it (tools/package/inno-post.mjs).
// Only folders made here are touched; a drive change and a power loss are simulated by injected steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JOURNAL, loadGroups, ownGroup, parseGroups, pendingImport, removeGroups, runImport, scanData, scanLines, splitsFolder } from '../tools/package/import-groups.mjs';
import { GROUPS_FILE, broughtCovers, parseArgs, postInstall, repointConfig } from '../tools/package/inno-post.mjs';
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
  assert.deepEqual(defs.map((g) => g.id), ['settings', 'scenes', 'recordings', 'projects', 'posting', 'clipwork', 'models', 'logs', 'other']);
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
  assert.equal(g('core/clips', true), 'clipwork');
  assert.equal(g('core/clips/uploads.json'), 'projects');
  assert.equal(g('core/clips/run-7.log'), 'logs');
  assert.equal(g('core/clips/runs', true), null, 'inherits clip work from its folder');
  assert.equal(g('host', true), 'scenes');
  assert.equal(g('host/recordings', true), 'recordings');
  assert.equal(g('core/odd', true), null, 'core/* names files only');
  assert.ok(splitsFolder(['core'], defs) && splitsFolder(['host'], defs) && splitsFolder(['core', 'clips'], defs));
  assert.ok(!splitsFolder(['core', 'posting'], defs) && !splitsFolder(['models'], defs));
});

test('import groups: scan splits a data folder into items with sizes; unknown items fall into "other"', () => {
  const t = tmp('scan');
  try {
    const data = path.join(t, 'data');
    fakeData(data);
    const s = scanData(data, defs);
    const by = Object.fromEntries(s.items.map((i) => [i.rel, i.group]));
    assert.equal(by['core/clips/runs'], 'clipwork');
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
    for (const rel of ['core/settings.json', 'core/posting/ledger.json', 'host/recordings/r1.mkv', 'models/whisper/m.bin', 'mystery.bin', 'core/clips/uploads.json']) {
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
    try { symlinkSync(outside, path.join(data, 'core', 'clips', 'runs', 'link'), 'junction'); } catch { linked = false; }
    const r = removeGroups(data, ['clipwork', 'logs'], defs);
    assert.ok(!has(data, 'core/clips/runs') && !has(data, 'core/logs') && !has(data, 'host/logs') && !has(data, 'core/stalls.jsonl'));
    assert.ok(has(data, 'core/settings.json') && has(data, 'host/recordings/r1.mkv') && has(data, 'core/clips/uploads.json'));
    assert.equal(read(outside, 'precious.txt'), 'keep');
    assert.ok(r.removed >= 5);
    if (linked) assert.ok(!existsSync(path.join(data, 'core', 'clips', 'runs', 'link')));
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

test('inno-post: broughtCovers and repointConfig with only', () => {
  const c = broughtCovers(['core/posting', 'ujwalam.json']);
  assert.ok(c('') && c('core') && c(path.join('core', 'posting', 'x')) && c('ujwalam.json'));
  assert.ok(!c(path.join('host', 'recordings', 'r.mkv')) && !c('core/postingX'));
  const o = 'C:\\O\\data', n = 'C:\\N\\data';
  assert.deepEqual(repointConfig({ a: `${o}\\core\\posting\\p`, b: `${o}\\host\\r.mkv` }, o, n, c), { a: `${n}\\core\\posting\\p`, b: `${o}\\host\\r.mkv` });
});
