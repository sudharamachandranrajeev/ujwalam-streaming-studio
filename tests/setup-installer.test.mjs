// SPDX-License-Identifier: GPL-3.0-or-later
// Setup installer (2026-11-18): settings safety across install, update, repair, rollback and uninstall; Ujwalam-Setup.exe
// end to end; the studio's "Update available" route. Everything runs in temp folders with an install-root override,
// never against the user's install; no window (windowsHide, Setup --quiet), no device, no stream.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { safeRoot } from './helpers/data-root-guard.mjs';
import { SETUP_EXE } from '../app/setup/tools/build.mjs';
import { backup, findSnapshot, listBackups, MAX_FILE, prune, recover, restore, scanSettings, settingsFiles, verify, wanted } from '../tools/package/settings-backup.mjs';
import { installBusy } from '../tools/package/run-installed.mjs';
import { writeZip } from '../tools/package/zip.mjs';
import { cmpVersion, createSetupUpdate, innoArgs, newestPackage } from '../services/studio-ui/setup-update.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICO = path.join(REPO, 'app', 'studio', 'res', 'ujwalam.ico');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), `ujw-setup-${p}-`));
const noCreds = () => null;
// Child installers never see a data-root override from the developer's shell: their data is the temp install's.
// LOCALAPPDATA points at a temp folder too, so a call that forgets --install-root can never reach the real
// %LOCALAPPDATA%\Ujwalam (guard: tests/helpers/data-root-guard.mjs).
const FAKE_LOCALAPPDATA = mkdtempSync(path.join(os.tmpdir(), 'ujw-setup-lad-'));
process.on('exit', () => rmSync(FAKE_LOCALAPPDATA, { recursive: true, force: true }));
const childEnv = () => { const e = { ...process.env, LOCALAPPDATA: FAKE_LOCALAPPDATA }; delete e.UJWALAM_DATA_ROOT; return e; };
/** Refuses any --install-root or --package outside the temp folder or inside the real %LOCALAPPDATA%\Ujwalam. */
const guardArgs = (args) => { args.forEach((a, i) => { if (a === '--install-root') safeRoot(args[i + 1]); }); return args; };
const A = '0.1.0-alpha.1';
const B = '0.1.0-alpha.2';

// ---- a user's data folder: one file of every kind of setting, plus things a settings backup must leave out ----------

const SETTINGS = {
  'core/settings.json': { clips: { recording: 'on', live: 'while' }, folders: { recordings: 'E:\\Rec' } },
  'core/flags.local.json': { 'service-swap': true },
  'core/host-config.json': { video: { fps: 60 } },
  'core/stream-setup.json': { outputs: ['yt-h', 'yt-v'] },
  'core/connections.json': { twitch: { present: true } },
  'core/integrations.json': { streamerbot: { port: 8080 } },
  'core/system.json': { gpu: 'nvidia' },
  'core/projects/alpha.json': { version: 3, scenes: [{ id: 's1', name: 'Main' }] },
  'core/projects/_old/alpha.d391.json': { version: 2 },
  'core/outputs/rungs.json': { rungs: 2 },
  'core/posting/queue.json': { items: [] },
  'core/clips/s1/clip-1.json': { start: 10 },
  'host/outputs-params.json': { bitrate: 17000 },
  'host/obs-config/global.json': { a: 1 },
  'bots/streamerbot.json': { path: 'C:\\bots\\sb.exe' },
  'ujwalam.json': { overlayRoot: 'C:\\overlays', updateFolder: 'C:\\build\\out\\dist' },
  'profile.local.json': { brand: '<placeholder>' },
};
const OTHER = { // never in a settings backup, never touched by an install
  'core/projects/alpha.json.bak': 'project backup', // in: the projects' .bak files
  'core/pseudo.key': 'k1', // in: *.key
  'core/api.json': '{"port":1}', // out: the API file is made fresh at each start
  'core/logs/core.log': 'log', 'host/logs/host.log': 'log', 'core/live/state.json': '{}', 'feedback/2026-11-18.md': 'x', 'diag/d.zip': 'x',
  'core/clips/s1/clip-1.mp4': 'video', 'host/recordings/r.mkv': 'video',
};

function writeData(dataRoot, overrides = {}) {
  for (const [r, v] of Object.entries({ ...SETTINGS, ...overrides })) {
    const f = path.join(dataRoot, ...r.split('/'));
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(v, null, 2));
  }
  for (const [r, v] of Object.entries(OTHER)) {
    const f = path.join(dataRoot, ...r.split('/'));
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, v);
  }
  const db = new DatabaseSync(path.join(dataRoot, 'core', 'event-core.db'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, what TEXT); PRAGMA user_version=5; INSERT INTO audit (what) VALUES ('a-1'), ('a-2');");
  return db; // left open: the studio holds it while running (WAL with -wal/-shm present)
}

/** Every file under dataRoot as { rel: sha256 } (the backups folder left out). */
function snapshot(dataRoot) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      const r = path.relative(dataRoot, f).split(path.sep).join('/');
      if (r === 'backups') continue;
      if (e.isDirectory()) walk(f);
      else if (!/event-core\.db(-wal|-shm)?$/.test(r)) out[r] = sha(readFileSync(f));
    }
  };
  walk(dataRoot);
  return out;
}

function dbRows(dataRoot) {
  const db = new DatabaseSync(path.join(dataRoot, 'core', 'event-core.db'), { readOnly: true });
  try { return { rows: db.prepare('SELECT what FROM audit ORDER BY id').all().map((r) => r.what), version: db.prepare('PRAGMA user_version').get().user_version }; } finally { db.close(); }
}

// ---- settings-backup.mjs ---------------------------------------------------------------------------------------------

test('settings backup: what is in (every setting, project, .bak and .key) and what is out (logs, live state, media, API token, big files)', () => {
  for (const r of Object.keys(SETTINGS)) assert.ok(wanted(r), r);
  for (const r of ['core/projects/alpha.json.bak', 'core/pseudo.key']) assert.ok(wanted(r), r);
  for (const r of ['core/api.json', 'core/logs/core.log', 'core/logs/x.json', 'host/logs/a.json', 'core/live/state.json', 'host/live/x.json', 'core/live-clips/x.json',
    'feedback/a.json', 'diag/a.json', 'backups/settings/x/backup.json', 'core/clips/s1/clip-1.mp4', 'host/recordings/r.mkv', 'core/event-core.db']) assert.ok(!wanted(r), r);
  assert.ok(!wanted('core/settings.json', 5 * 1024 * 1024), 'over 4 MiB');
  const d = tmp('files');
  try {
    writeData(d).close();
    assert.deepEqual(settingsFiles(d), [...Object.keys(SETTINGS), 'core/projects/alpha.json.bak', 'core/pseudo.key'].sort());
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('settings backup: update A -> B keeps every file; rollback B -> A puts A\'s settings and database back and keeps B\'s copies; rolling forward brings B\'s back; nothing deleted', async () => {
  const d = tmp('roundtrip');
  let db;
  try {
    db = writeData(d);
    const before = snapshot(d);
    let t = Date.parse('2026-11-18T10:00:00Z');
    const now = () => new Date(t += 1000);
    const b1 = await backup({ dataRoot: d, from: A, to: B, reason: 'update', now, creds: () => ['h1', 'h2'] });
    assert.equal(b1.files, Object.keys(SETTINGS).length + 2);
    assert.equal(b1.db, true, 'database snapshot taken while it is open in WAL mode');
    assert.equal(b1.credentials, 2);
    assert.deepEqual(snapshot(d), before, 'a backup changes nothing in the data folder');
    const info = JSON.parse(readFileSync(path.join(b1.dir, 'backup.json'), 'utf8'));
    assert.deepEqual(info.credentials, ['h1', 'h2'], 'only hashes of the target names');
    assert.ok(!existsSync(path.join(b1.dir, 'files', 'core', 'api.json')) && !existsSync(path.join(b1.dir, 'files', 'host', 'recordings')));
    assert.deepEqual(verify({ dataRoot: d, backupDir: b1.dir, creds: () => ['h1', 'h2'] }), { files: b1.files + 1, missing: [], credentials: 2, credentialsGone: 0 });
    assert.equal(verify({ dataRoot: d, backupDir: b1.dir, creds: () => ['h1'] }).credentialsGone, 1, 'a stream key name that went away is reported');

    // B runs: it migrates the project, changes a setting, adds a file and writes the database (schema 6).
    writeFileSync(path.join(d, 'core', 'projects', 'alpha.json'), JSON.stringify({ version: 4, scenes: [] }));
    writeFileSync(path.join(d, 'core', 'settings.json'), JSON.stringify({ clips: { recording: 'off' }, newInB: 1 }));
    writeFileSync(path.join(d, 'core', 'b-only.json'), '{"b":1}');
    db.exec("INSERT INTO audit (what) VALUES ('b-1'); PRAGMA user_version=6;");
    const bState = snapshot(d);
    db.close(); db = null; // a rollback never runs while Ujwalam runs

    const r = await restore({ dataRoot: d, from: B, to: A, now, creds: noCreds });
    assert.equal(r.source, b1.dir);
    assert.equal(r.restored, b1.files + 1);
    const back = snapshot(d);
    for (const k of Object.keys(before)) assert.equal(back[k], before[k], `${k} is A's again`);
    assert.equal(back['core/b-only.json'], bState['core/b-only.json'], 'a file only B wrote stays');
    assert.deepEqual(dbRows(d), { rows: ['a-1', 'a-2'], version: 5 }, 'A\'s database (A refuses a newer schema)');
    const kept = path.join(r.kept, 'files');
    assert.equal(sha(readFileSync(path.join(kept, 'core', 'settings.json'))), bState['core/settings.json'], 'B\'s settings kept in the before-rollback backup');

    // Roll forward again (B -> A -> B): the before-rollback backup brings B's settings and database back.
    const f = await restore({ dataRoot: d, from: A, to: B, now, creds: noCreds });
    assert.equal(f.source, r.kept);
    const fwd = snapshot(d);
    for (const k of ['core/settings.json', 'core/projects/alpha.json']) assert.equal(fwd[k], bState[k], k);
    assert.deepEqual(dbRows(d), { rows: ['a-1', 'a-2', 'b-1'], version: 6 });

    const none = await restore({ dataRoot: d, from: '0.1.0-alpha.9', to: '0.1.0-alpha.8', now, creds: noCreds });
    assert.deepEqual([none.missing, none.restored], [true, 0], 'no matching backup: nothing restored, and the caller is told');
    // Tampered backup: refused. The one a B -> A rollback uses now is the newest A -> B one (the roll-forward's
    // before-rollback backup), not b1.
    const next = listBackups(d).find((b) => b.from === A && b.to === B);
    assert.notEqual(next.dir, b1.dir);
    writeFileSync(path.join(next.dir, 'files', 'core', 'settings.json'), 'tampered');
    const pre = snapshot(d);
    const preCount = listBackups(d).length;
    await assert.rejects(restore({ dataRoot: d, from: B, to: A, now, creds: noCreds }), /backup file changed or missing/);
    assert.deepEqual(snapshot(d), pre, 'a damaged snapshot changes nothing (checked whole before any file is touched)');
    assert.equal(listBackups(d).length, preCount, 'and takes no before-rollback backup');
  } finally { db?.close(); rmSync(d, { recursive: true, force: true, maxRetries: 3 }); }
});

test('settings backup: keeps the newest N (only folders it made), refuses bad versions and reasons', async () => {
  const d = tmp('prune');
  try {
    writeData(d).close();
    mkdirSync(path.join(d, 'backups', 'settings', 'my-own-folder'), { recursive: true });
    let t = Date.parse('2026-11-18T10:00:00Z');
    const now = () => new Date(t += 1000);
    for (let i = 0; i < 5; i++) await backup({ dataRoot: d, from: A, to: B, reason: 'update', keep: 3, now, creds: noCreds });
    assert.equal(listBackups(d).length, 3);
    assert.ok(existsSync(path.join(d, 'backups', 'settings', 'my-own-folder')), 'a folder it did not make is never removed');
    assert.deepEqual(prune(d, 1).length, 2);
    await assert.rejects(backup({ dataRoot: d, from: A, to: '1.0', reason: 'update', creds: noCreds }), /versions/);
    await assert.rejects(backup({ dataRoot: d, from: A, to: B, reason: 'whatever', creds: noCreds }), /reason/);
    assert.ok(!readdirSync(path.join(d, 'backups', 'settings')).some((n) => n.endsWith('.partial')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('settings backup, 1.0 plan Phase 7: release versions ("1.0.0") in backup names are listed, found for a rollback and a roll-forward, and pruned', async () => {
  const R = '1.0.0';
  const d = tmp('release');
  try {
    writeData(d).close();
    let t = Date.parse('2026-12-02T10:00:00Z');
    const now = () => new Date(t += 1000);
    const up = await backup({ dataRoot: d, from: A, to: R, reason: 'update', now, creds: noCreds });
    assert.match(path.basename(up.dir), /-update-0\.1\.0-alpha\.1-to-1\.0\.0$/);
    assert.deepEqual(listBackups(d).map((b) => [b.reason, b.from, b.to]), [['update', A, R]]);
    assert.equal(findSnapshot(d, R, A)?.name, up.name, 'the rollback 1.0.0 -> alpha finds the update backup');
    const back = await restore({ dataRoot: d, from: R, to: A, now, creds: noCreds });
    assert.equal(back.missing, undefined);
    assert.match(path.basename(back.kept), /-before-rollback-1\.0\.0-to-0\.1\.0-alpha\.1$/);
    assert.equal(findSnapshot(d, A, R)?.dir, back.kept, 'the roll-forward alpha -> 1.0.0 finds the before-rollback backup');
    for (let i = 0; i < 4; i++) await backup({ dataRoot: d, from: R, to: '1.0.1', reason: 'update', now, creds: noCreds });
    await backup({ dataRoot: d, from: 'none', to: R, reason: 'install', now, creds: noCreds });
    assert.equal(listBackups(d).length, 7, 'update, before-rollback, 4 updates and an install: every release name listed');
    assert.equal(prune(d, 2).length, 5, 'release-named backups are pruned too');
    assert.equal(listBackups(d).length, 2);
    for (const bad of ['1.0', '1.0.0-beta.1', '01.0.0.0', '1.0.0-alpha.']) await assert.rejects(backup({ dataRoot: d, from: A, to: bad, reason: 'update', creds: noCreds }), /versions/, bad);
    await assert.rejects(backup({ dataRoot: d, from: '1.0', to: R, reason: 'update', creds: noCreds }), /versions/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('settings restore is all or nothing: a failure in the middle of the swap undoes it, an interrupted one is undone on the next run', async () => {
  const d = tmp('atomic');
  try {
    writeData(d).close();
    let t = Date.parse('2026-11-18T10:00:00Z');
    const now = () => new Date(t += 1000);
    await backup({ dataRoot: d, from: A, to: B, reason: 'update', now, creds: noCreds });
    writeFileSync(path.join(d, 'core', 'settings.json'), '{"fromB":true}');
    writeFileSync(path.join(d, 'core', 'projects', 'alpha.json'), '{"version":4}');
    const bState = snapshot(d);
    // A failure after some files are swapped (the 5th rename): every swapped file goes back, the staging folder goes.
    await assert.rejects(restore({ dataRoot: d, from: B, to: A, now, creds: noCreds, failAt: 5 }), /settings were not put back, everything stays as it was/);
    assert.deepEqual(snapshot(d), bState, 'no mixed state: every file is B\'s again');
    assert.equal(dbRows(d).rows.length, 2);
    assert.ok(!readdirSync(path.join(d, 'backups', 'settings')).some((n) => n.startsWith('.restore-')), 'staging removed');

    // Power loss in the middle of a swap (the journal still says "swapping"): the next run puts the moved files back.
    const stage = path.join(d, 'backups', 'settings', '.restore-1-1');
    mkdirSync(path.join(stage, 'old', 'core'), { recursive: true });
    writeFileSync(path.join(stage, 'old', 'core', 'settings.json'), '{"fromB":true}');
    writeFileSync(path.join(d, 'core', 'settings.json'), '{"halfway":true}');
    writeFileSync(path.join(stage, 'journal.json'), JSON.stringify({ v: 1, state: 'swapping', items: [{ path: 'core/settings.json', hadOld: true, swapped: true }] }));
    assert.equal(recover(d), 1);
    assert.deepEqual(snapshot(d), bState, 'the interrupted restore is undone');
    assert.ok(!existsSync(stage));
  } finally { rmSync(d, { recursive: true, force: true, maxRetries: 3 }); }
});

test('settings restore keeps rows that live only in the database\'s write-ahead log (no committed row is lost)', async () => {
  const d = tmp('wal');
  const crash = tmp('wal-crash');
  let db;
  try {
    db = writeData(d);
    let t = Date.parse('2026-11-18T10:00:00Z');
    const now = () => new Date(t += 1000);
    await backup({ dataRoot: d, from: A, to: B, reason: 'update', now, creds: noCreds });
    // B writes a row that stays in event-core.db-wal; the PC stops before SQLite folds it in (copied while open).
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO audit (what) VALUES ('b-wal');");
    cpSync(d, crash, { recursive: true });
    db.close(); db = null;
    assert.ok(statSync(path.join(crash, 'core', 'event-core.db-wal')).size > 0, 'the row is in the WAL only');
    const r = await restore({ dataRoot: crash, from: B, to: A, now, creds: noCreds });
    assert.deepEqual(dbRows(crash).rows, ['a-1', 'a-2'], 'A\'s database is back');
    const kept = new DatabaseSync(path.join(r.kept, 'files', 'core', 'event-core.db'), { readOnly: true });
    try { assert.deepEqual(kept.prepare('SELECT what FROM audit ORDER BY id').all().map((x) => x.what), ['a-1', 'a-2', 'b-wal'], 'B\'s WAL row is in the before-rollback backup'); } finally { kept.close(); }
    await restore({ dataRoot: crash, from: A, to: B, now, creds: noCreds });
    assert.deepEqual(dbRows(crash).rows, ['a-1', 'a-2', 'b-wal'], 'rolling forward brings it back');
  } finally { db?.close(); rmSync(d, { recursive: true, force: true, maxRetries: 3 }); rmSync(crash, { recursive: true, force: true, maxRetries: 3 }); }
});

test('settings backup: the snapshot a rollback needs survives any number of repairs (pinned); without it a rollback is refused; skipped files are named', async () => {
  const d = tmp('pin');
  try {
    writeData(d).close();
    let t = Date.parse('2026-11-18T10:00:00Z');
    const now = () => new Date(t += 1000);
    const upd = await backup({ dataRoot: d, from: A, to: B, reason: 'update', now, creds: noCreds });
    for (let i = 0; i < 12; i++) await backup({ dataRoot: d, from: B, to: B, reason: 'repair', now, creds: noCreds, pins: [{ from: A, to: B }] });
    assert.equal(listBackups(d).length, 11, 'the newest 10 plus the pinned update');
    assert.equal(findSnapshot(d, B, A)?.dir, upd.dir);
    // Unpinned (an older installer's prune): the snapshot is gone, and restore says so instead of reporting success.
    await backup({ dataRoot: d, from: B, to: B, reason: 'repair', now, creds: noCreds });
    assert.equal(findSnapshot(d, B, A), null);
    const before = snapshot(d);
    const r = await restore({ dataRoot: d, from: B, to: A, now, creds: noCreds });
    assert.deepEqual([r.missing, r.restored], [true, 0]);
    assert.deepEqual(snapshot(d), before);

    // A settings file over the limit is named, never silently left out.
    writeFileSync(path.join(d, 'core', 'projects', 'huge.json'), Buffer.alloc(MAX_FILE + 1, 32));
    const scan = scanSettings(d);
    assert.deepEqual(scan.skipped.map((s) => s.path), ['core/projects/huge.json']);
    assert.match(scan.skipped[0].why, /over the 4 MiB limit/);
    const b = await backup({ dataRoot: d, from: B, to: B, reason: 'repair', now, creds: noCreds });
    assert.deepEqual(b.skipped.map((s) => s.path), ['core/projects/huge.json']);
    assert.deepEqual(JSON.parse(readFileSync(path.join(b.dir, 'backup.json'), 'utf8')).skipped.map((s) => s.path), ['core/projects/huge.json']);
  } finally { rmSync(d, { recursive: true, force: true, maxRetries: 3 }); }
});

// ---- Install-Ujwalam.ps1 on fake packages ------------------------------------------------------------------------------

function fakePackage(dir, version, pad = 0) {
  mkdirSync(path.join(dir, 'tools', 'package'), { recursive: true });
  copyFileSync(path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1'), path.join(dir, 'Install-Ujwalam.ps1'));
  copyFileSync(path.join(REPO, 'tools', 'package', 'Ujwalam.cmd'), path.join(dir, 'Ujwalam.cmd'));
  copyFileSync(path.join(REPO, 'tools', 'package', 'settings-backup.mjs'), path.join(dir, 'tools', 'package', 'settings-backup.mjs'));
  // The version grammar settings-backup.mjs imports (1.0 plan Phase 7).
  mkdirSync(path.join(dir, 'services', 'common'), { recursive: true });
  copyFileSync(path.join(REPO, 'services', 'common', 'version.mjs'), path.join(dir, 'services', 'common', 'version.mjs'));
  writeFileSync(path.join(dir, 'ujwalam-start.exe'), 'stand-in\n');
  copyFileSync(ICO, path.join(dir, 'ujwalam.ico'));
  writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ version, nodeMin: '22.13.0' }));
  writeFileSync(path.join(dir, 'tools', 'package', 'run-installed.mjs'), `console.log('fake ${version}');\n`);
  const rels = ['Install-Ujwalam.ps1', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam.ico', 'release.json', 'tools/package/run-installed.mjs', 'tools/package/settings-backup.mjs', 'services/common/version.mjs'];
  if (pad) { writeFileSync(path.join(dir, 'pad.bin'), randomBytes(pad)); rels.push('pad.bin'); } // a package of a real-ish size
  writeFileSync(path.join(dir, 'SHA256SUMS.txt'), rels.map((r) => `${sha(readFileSync(path.join(dir, r)))}  ${r}\n`).join(''));
  return { dir, rels };
}

function ps(script, root, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-InstallRoot', safeRoot(root), ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 120_000, env: childEnv() });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const shortcutDirs = (root) => ['-StartMenuDir', path.join(root, 'start'), '-DesktopDir', path.join(root, 'desk'), '-TaskbarPinDir', path.join(root, 'pins')];

test('Install-Ujwalam.ps1: install A, write settings, update to B (backup first, nothing lost), roll back (A\'s settings back, B\'s kept), repair, uninstall keeping data', {
  skip: process.platform !== 'win32' && 'Windows only', timeout: 300_000,
}, (tc) => {
  const t = tmp('ps1');
  const ir = path.join(t, 'Ujwalam');
  const data = path.join(ir, 'data');
  try {
    const pa = fakePackage(path.join(t, 'pkg-a'), A);
    let r = ps(path.join(pa.dir, 'Install-Ujwalam.ps1'), ir, ...shortcutDirs(t));
    if (r.code === 6) { tc.skip(`prerequisites missing: ${r.out}`); return; }
    assert.equal(r.code, 0, r.out);
    assert.equal(listBackups(data).length, 0, 'a first install over an empty data folder takes no backup');

    writeData(data).close();
    const before = snapshot(data);
    const pb = fakePackage(path.join(t, 'pkg-b'), B);
    r = ps(path.join(pb.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /settings backup: 19 files and the event database/);
    assert.match(r.out, /settings kept: all 20 files are in place/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    assert.deepEqual(snapshot(data), before, 'the update changed nothing in the data folder');
    const [ub] = listBackups(data);
    assert.deepEqual([ub.reason, ub.from, ub.to], ['update', A, B]);

    // B changes settings; then the user rolls back.
    writeFileSync(path.join(data, 'core', 'settings.json'), '{"fromB":true}');
    r = ps(path.join(ir, B, 'Install-Ujwalam.ps1'), ir, '-Rollback');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /settings: 20 files put back/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.deepEqual(snapshot(data), before, 'A\'s settings are back');
    const br = listBackups(data).find((b) => b.reason === 'before-rollback');
    assert.equal(readFileSync(path.join(br.dir, 'files', 'core', 'settings.json'), 'utf8'), '{"fromB":true}', 'B\'s settings kept');

    // Rollback refused while Ujwalam runs (a program under the install root), settings and pointers untouched.
    const running = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', path.join(ir, A, 'marker')], { windowsHide: true, stdio: 'ignore' });
    try {
      r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Rollback');
      assert.equal(r.code, 12, r.out);
      assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
      r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Uninstall', '-NoShortcuts');
      assert.equal(r.code, 11, r.out);
      assert.ok(existsSync(path.join(ir, A, 'release.json')), 'nothing removed');
    } finally { running.kill(); }

    // Repair: intact = no copy; a damaged file = the version folder is replaced from the package, settings untouched.
    r = ps(path.join(pa.dir, 'Install-Ujwalam.ps1'), ir, '-Repair', '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    writeFileSync(path.join(ir, A, 'tools', 'package', 'run-installed.mjs'), 'damaged\n');
    r = ps(path.join(pa.dir, 'Install-Ujwalam.ps1'), ir, '-Repair', '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, A, 'tools', 'package', 'run-installed.mjs'), 'utf8'), `console.log('fake ${A}');\n`);
    assert.ok(listBackups(data).some((b) => b.reason === 'repair'), 'a repair takes a backup too');
    assert.deepEqual(snapshot(data), before);

    // Uninstall keeps the data folder by default; shortcuts and program files go.
    r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Uninstall', ...shortcutDirs(t));
    assert.equal(r.code, 0, r.out);
    for (const f of [A, B, 'current.txt', 'previous.txt', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam.ico']) assert.ok(!existsSync(path.join(ir, f)), f);
    for (const d of ['start', 'desk']) assert.deepEqual(readdirSync(path.join(t, d)).filter((n) => /^Ujwalam/.test(n)), [], d);
    assert.deepEqual(snapshot(data), before, 'data kept');
    assert.equal(dbRows(data).rows.length, 2);

    // Reinstall over the kept data: everything is still there (a backup, reason install, first).
    r = ps(path.join(pb.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(snapshot(data), before);
    assert.equal(listBackups(data)[0].reason, 'install');

    // Uninstall -DeleteData removes the data folder too, and the root when nothing else is in it.
    r = ps(path.join(t, 'pkg-b', 'Install-Ujwalam.ps1'), ir, '-Uninstall', '-DeleteData', '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.ok(!existsSync(ir), r.out);
    r = ps(path.join(t, 'pkg-b', 'Install-Ujwalam.ps1'), ir, '-DeleteData');
    assert.equal(r.code, 2, '-DeleteData only with -Uninstall');
  } finally { rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

test('Install-Ujwalam.ps1: one at a time (install.lock; Ujwalam does not start meanwhile), a failed backup changes no setting and a retry goes on, a rollback without its backup is refused, uninstall never follows a link', {
  skip: process.platform !== 'win32' && 'Windows only', timeout: 300_000,
}, async (tc) => {
  const t = tmp('ps1b');
  const ir = path.join(t, 'Ujwalam');
  const data = path.join(ir, 'data');
  let holder = null;
  try {
    const pa = fakePackage(path.join(t, 'pkg-a'), A);
    let r = ps(path.join(pa.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts');
    if (r.code === 6) { tc.skip(`prerequisites missing: ${r.out}`); return; }
    assert.equal(r.code, 0, r.out);
    assert.ok(!existsSync(path.join(ir, 'install.lock')), 'the lock goes with the installer');
    assert.equal(installBusy(ir), false);
    writeData(data).close();
    const before = snapshot(data);

    // Another setup holds the lock: a second one stops (14) and the launcher would not start.
    const lockFile = path.join(ir, 'install.lock');
    holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f = New-Object System.IO.FileStream('${lockFile}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 60`],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((res, rej) => { holder.stdout.on('data', (b) => { if (String(b).includes('held')) res(); }); holder.on('exit', () => rej(new Error('lock holder ended'))); });
    assert.equal(installBusy(ir), true, 'run-installed.mjs refuses to start while setup works');
    const pb = fakePackage(path.join(t, 'pkg-b'), B);
    r = ps(path.join(pb.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts');
    assert.equal(r.code, 14, r.out);
    r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Uninstall', '-NoShortcuts');
    assert.equal(r.code, 14, r.out);
    assert.ok(existsSync(path.join(ir, A, 'release.json')), 'nothing removed');
    holder.kill(); await new Promise((res) => holder.on('exit', res)); holder = null;
    assert.equal(installBusy(ir), false, 'released when its holder ends, even killed');

    // A failed settings backup: current.txt, previous.txt and ujwalam.json unchanged; the retry with a good package goes on.
    const broken = fakePackage(path.join(t, 'pkg-b-broken'), B);
    writeFileSync(path.join(broken.dir, 'tools', 'package', 'settings-backup.mjs'), 'process.exit(1);\n');
    writeFileSync(path.join(broken.dir, 'SHA256SUMS.txt'), broken.rels.map((x) => `${sha(readFileSync(path.join(broken.dir, x)))}  ${x}\n`).join(''));
    const dist = path.join(t, 'dist');
    mkdirSync(dist);
    r = ps(path.join(broken.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts', '-UpdateFolder', dist);
    assert.equal(r.code, 13, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.deepEqual(snapshot(data), before, 'no setting changed, the update folder included');
    r = ps(path.join(pb.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts', '-UpdateFolder', dist);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /not this build or has problems/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    assert.equal(JSON.parse(readFileSync(path.join(data, 'ujwalam.json'), 'utf8')).updateFolder, dist, 'written once the install succeeded');
    assert.ok(readdirSync(ir).some((n) => n.startsWith(`${B}.replaced-`)), 'the broken attempt is kept aside, not deleted');

    // Rollback without the backup of that update: refused (13), nothing changed; -Force switches and keeps the settings.
    writeFileSync(path.join(data, 'core', 'settings.json'), '{"fromB":true}');
    const bState = snapshot(data);
    rmSync(path.join(data, 'backups'), { recursive: true, force: true });
    r = ps(path.join(ir, B, 'Install-Ujwalam.ps1'), ir, '-Rollback');
    assert.equal(r.code, 13, r.out);
    assert.match(r.out, /no settings backup from the update/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    r = ps(path.join(ir, B, 'Install-Ujwalam.ps1'), ir, '-Rollback', '-Force');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.deepEqual(snapshot(data), bState, '-Force keeps the current settings');

    // A link named like Setup's work folder: uninstall removes the link, never what it points at.
    const victim = path.join(t, 'victim');
    mkdirSync(victim);
    writeFileSync(path.join(victim, 'keep.txt'), 'mine');
    symlinkSync(victim, path.join(ir, '.setup-1-0123456789abcdef'), 'junction');
    r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Uninstall', '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'mine');
    assert.ok(!existsSync(path.join(ir, '.setup-1-0123456789abcdef')));
  } finally { holder?.kill(); rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

test('1.0 plan Phase 7, Install-Ujwalam.ps1: alpha -> 1.0.0 with a data folder (settings backup first), roll back to the alpha, roll forward to 1.0.0; the newer version\'s helper does both', {
  skip: process.platform !== 'win32' && 'Windows only', timeout: 300_000,
}, (tc) => {
  const R = '1.0.0';
  const t = tmp('ps1rel');
  const ir = path.join(t, 'Ujwalam');
  const data = path.join(ir, 'data');
  try {
    const pa = fakePackage(path.join(t, 'pkg-a'), A);
    // An alpha's settings helper does not know release names: it stands in as one that always fails, so every step
    // below passes only when 1.0.0's helper is the one used.
    writeFileSync(path.join(pa.dir, 'tools', 'package', 'settings-backup.mjs'), "console.log('settings: FAILED: the alpha helper was used'); process.exit(1);\n");
    writeFileSync(path.join(pa.dir, 'SHA256SUMS.txt'), pa.rels.map((x) => `${sha(readFileSync(path.join(pa.dir, x)))}  ${x}\n`).join(''));
    let r = ps(path.join(pa.dir, 'Install-Ujwalam.ps1'), ir, '-NoShortcuts');
    if (r.code === 6) { tc.skip(`prerequisites missing: ${r.out}`); return; }
    assert.equal(r.code, 0, r.out);
    // The same for Node.js: the installed alpha "bundles" a node.exe that cannot run the helper (where.exe stands in),
    // 1.0.0 bundles a working one, so a rollback either way passes only when the newer version's Node comes first.
    mkdirSync(path.join(ir, A, 'runtime', 'node'), { recursive: true });
    copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe'), path.join(ir, A, 'runtime', 'node', 'node.exe'));
    writeData(data).close();
    const before = snapshot(data);

    const pr = fakePackage(path.join(t, 'pkg-r'), R);
    mkdirSync(path.join(pr.dir, 'runtime', 'node'), { recursive: true });
    const rNode = path.join(pr.dir, 'runtime', 'node', 'node.exe');
    try { linkSync(process.execPath, rNode); } catch { copyFileSync(process.execPath, rNode); }
    pr.rels.push('runtime/node/node.exe');
    writeFileSync(path.join(pr.dir, 'SHA256SUMS.txt'), pr.rels.map((x) => `${sha(readFileSync(path.join(pr.dir, x)))}  ${x}\n`).join(''));
    r = ps(path.join(pr.dir, 'Install-Ujwalam.ps1'), ir, ...shortcutDirs(t));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /settings backup: 19 files and the event database/);
    assert.match(r.out, /settings kept: all 20 files are in place/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), R);
    assert.equal(readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim(), A);
    assert.deepEqual(snapshot(data), before, 'the update changed nothing in the data folder');
    assert.deepEqual(listBackups(data).map((b) => [b.reason, b.from, b.to]), [['update', A, R]]);
    // A release's shortcut description does not say "alpha" (the shortcut file keeps its name).
    const desc = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject WScript.Shell).CreateShortcut('${path.join(t, 'desk', 'Ujwalam (alpha).lnk')}').Description`], { encoding: 'utf8', windowsHide: true });
    assert.match(desc.stdout, /^Ujwalam, stream targets set up/);

    writeFileSync(path.join(data, 'core', 'settings.json'), '{"fromRelease":true}');
    const rState = snapshot(data);
    r = ps(path.join(ir, R, 'Install-Ujwalam.ps1'), ir, '-Rollback');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /settings: 20 files put back/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.equal(readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim(), R);
    assert.deepEqual(snapshot(data), before, 'the alpha\'s settings are back');

    // Roll forward with the script in the alpha's folder (this fake carries the current script; an alpha's own older
    // script is run by the Ujwalam-Setup.exe test below): 1.0.0's helper and Node are found first.
    r = ps(path.join(ir, A, 'Install-Ujwalam.ps1'), ir, '-Rollback');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /the alpha helper was used|ERROR: Invalid argument/);
    assert.match(r.out, /settings: 20 files put back/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), R);
    assert.equal(readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim(), A);
    assert.deepEqual(snapshot(data), rState, '1.0.0\'s settings are back');
    assert.deepEqual(dbRows(data).rows, ['a-1', 'a-2']);
  } finally { rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

// ---- Ujwalam-Setup.exe end to end ---------------------------------------------------------------------------------------

// The alpha's own Install-Ujwalam.ps1 and settings-backup.mjs from before the release form (1.0 plan Phase 7): they read
// only "X.Y.Z-alpha.N". As checked out (CRLF for .ps1); null when the history is not there (a shallow clone).
const LEGACY_REV = '3888eba5~1';
function legacyFile(rel) {
  const r = spawnSync('git', ['cat-file', '--filters', `${LEGACY_REV}:${rel}`], { cwd: REPO, windowsHide: true, maxBuffer: 16 << 20 });
  return r.status === 0 ? r.stdout : null;
}

function packageZip(dist, version, { tamper = false, badScript = false, pad = 0, legacy = null, setupExe = null, start = null } = {}) {
  const stage = path.join(dist, `stage-${version}`);
  const { dir, rels } = fakePackage(stage, version, pad);
  if (badScript) writeFileSync(path.join(dir, 'Install-Ujwalam.ps1'), `${readFileSync(path.join(dir, 'Install-Ujwalam.ps1'), 'utf8')}\r\n# changed\r\n`);
  if (legacy) {
    writeFileSync(path.join(dir, 'Install-Ujwalam.ps1'), legacy.script);
    writeFileSync(path.join(dir, 'tools', 'package', 'settings-backup.mjs'), legacy.helper);
  }
  // The package's own Ujwalam-Setup.exe (a real build ships one; the install root gets a copy for the Start menu).
  if (setupExe) { writeFileSync(path.join(dir, 'Ujwalam-Setup.exe'), setupExe); rels.push('Ujwalam-Setup.exe'); }
  if (start) writeFileSync(path.join(dir, 'ujwalam-start.exe'), start);
  if (legacy || setupExe || start) writeFileSync(path.join(dir, 'SHA256SUMS.txt'), rels.map((x) => `${sha(readFileSync(path.join(dir, x)))}  ${x}\n`).join(''));
  const top = `ujwalam-${version}-win64`;
  const zip = path.join(dist, `${top}.zip`);
  writeZip(zip, [...rels, 'SHA256SUMS.txt'].map((r) => ({ name: `${top}/${r}`, file: path.join(dir, ...r.split('/')) })));
  rmSync(stage, { recursive: true, force: true });
  writeFileSync(`${zip}.sha256`, `${tamper ? '0'.repeat(64) : sha(readFileSync(zip))}  ${path.basename(zip)}\n`);
  return zip;
}

function setup(...args) {
  const r = spawnSync(SETUP_EXE, ['--quiet', ...guardArgs(args)], { encoding: 'utf8', windowsHide: true, timeout: 180_000, env: childEnv() });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('Ujwalam-Setup.exe --quiet: install from the zip next to it, update, refuses a bad checksum and an older package, rollback, uninstall keeping data', {
  skip: (process.platform !== 'win32' || !existsSync(SETUP_EXE)) && 'Ujwalam-Setup.exe not built (npm run build:setup)', timeout: 600_000,
}, () => {
  const t = tmp('exe');
  const ir = path.join(t, 'Ujwalam');
  const dist = path.join(t, 'dist');
  const data = path.join(ir, 'data');
  try {
    mkdirSync(dist);
    const za = packageZip(dist, A);
    let r = setup('--install', '--package', za, '--install-root', ir, '--start-menu', path.join(t, 'start'), '--desktop', path.join(t, 'desk'), '--taskbar-pin-dir', path.join(t, 'pins'));
    if (r.code === 6) return; // prerequisites (Node, VC++ runtime) missing on this machine
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /package checksum ok/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.equal(JSON.parse(readFileSync(path.join(data, 'ujwalam.json'), 'utf8')).updateFolder, dist, 'the update folder is remembered');
    assert.ok(!readdirSync(ir).some((n) => n.startsWith('.setup-')), 'unpack folder removed');
    assert.ok(existsSync(path.join(t, 'start', 'Ujwalam (alpha).lnk')));

    // Setup rewrites ujwalam.json's updateFolder (same value) on every install: compared by content, the rest by bytes.
    writeData(data, { 'ujwalam.json': { overlayRoot: 'C:\\overlays', updateFolder: dist } }).close();
    const snap = () => { const s = snapshot(data); delete s['ujwalam.json']; return s; };
    const cfgOk = () => assert.deepEqual(JSON.parse(readFileSync(path.join(data, 'ujwalam.json'), 'utf8')), { overlayRoot: 'C:\\overlays', updateFolder: dist });
    const before = snap();
    // B in the build folder: --update with no --package finds it through data\ujwalam.json's updateFolder.
    const zb = packageZip(dist, B);
    r = setup('--update', '--install-root', ir, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    assert.deepEqual(snap(), before, 'nothing lost in the update'); cfgOk();
    assert.equal(listBackups(data)[0].reason, 'update');

    r = setup('--update', '--install-root', ir, '--package', za);
    assert.equal(r.code, 26, r.out);
    rmSync(zb); rmSync(`${zb}.sha256`);
    const bad = packageZip(dist, '0.1.0-alpha.3', { tamper: true });
    r = setup('--update', '--install-root', ir, '--package', bad);
    assert.equal(r.code, 21, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B, 'nothing changed');
    r = setup('--update', '--install-root', ir, '--package', path.join(dist, 'ujwalam-0.1.0-alpha.7-win64.zip'));
    assert.equal(r.code, 21, 'no zip / no checksum file');
    // The zip matches its .sha256 but the installer script inside does not match the package's SHA256SUMS.txt: never run.
    const odd = packageZip(dist, '0.1.0-alpha.4', { badScript: true });
    r = setup('--update', '--install-root', ir, '--package', odd);
    assert.equal(r.code, 21, r.out);
    assert.match(r.out, /unpacked installer does not match/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    assert.ok(!readdirSync(ir).some((n) => n.startsWith('.setup-')), 'work folder removed');
    rmSync(odd); rmSync(`${odd}.sha256`);

    writeFileSync(path.join(data, 'core', 'settings.json'), '{"fromB":true}');
    r = setup('--rollback', '--install-root', ir);
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    assert.deepEqual(snap(), before, 'A\'s settings back after the rollback'); cfgOk();

    r = setup('--uninstall', '--install-root', ir, '--start-menu', path.join(t, 'start'), '--desktop', path.join(t, 'desk'), '--taskbar-pin-dir', path.join(t, 'pins'));
    assert.equal(r.code, 0, r.out);
    assert.ok(!existsSync(path.join(ir, 'current.txt')) && !existsSync(path.join(ir, A)));
    assert.ok(!existsSync(path.join(t, 'start', 'Ujwalam (alpha).lnk')));
    assert.deepEqual(snap(), before, 'data kept'); cfgOk();
    r = setup('--uninstall', '--install-root', ir);
    assert.equal(r.code, 24, 'nothing installed');
    r = setup('--delete-data', '--install', '--install-root', ir);
    assert.equal(r.code, 23, '--delete-data only with --uninstall');
  } finally { rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

test('1.0 plan Phase 7, Ujwalam-Setup.exe --quiet: an alpha installed with its own (alpha-only) installer -> 1.0.0, rollback, roll forward, a rollback refused while 1.0.0\'s installer is missing, uninstall; stop 15 while the alpha is open, then the root Setup (1.0.0\'s already) finishes; with 1.0.0\'s installer missing, uninstall says what it leaves or asks for a repair; an alpha built with the release form rolls back and uninstalls in its place', {
  skip: (process.platform !== 'win32' || !existsSync(SETUP_EXE)) && 'Ujwalam-Setup.exe not built (npm run build:setup)', timeout: 600_000,
}, async (tc) => {
  const legacy = { script: legacyFile('tools/package/Install-Ujwalam.ps1'), helper: legacyFile('tools/package/settings-backup.mjs') };
  if (!legacy.script || !legacy.helper) { tc.skip(`git history ${LEGACY_REV} not available`); return; }
  assert.match(String(legacy.script), /-alpha\\\.\[0-9\]\+\(\\\.replaced/, 'the stand-in is the alpha-only installer');
  const R = '1.0.0';
  const t = tmp('exerel');
  const ir = path.join(t, 'Ujwalam');
  const dist = path.join(t, 'dist');
  const data = path.join(ir, 'data');
  const sc = ['--start-menu', path.join(t, 'start'), '--desktop', path.join(t, 'desk'), '--taskbar-pin-dir', path.join(t, 'pins')];
  const cur = () => readFileSync(path.join(ir, 'current.txt'), 'utf8').trim();
  const prev = () => readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim();
  try {
    mkdirSync(dist);
    // The alpha ships a stand-in for its alpha-only Setup; 1.0.0 ships the real one (this build).
    const za = packageZip(dist, A, { legacy, setupExe: 'the alpha\'s own Setup\n' });
    const zr = packageZip(dist, R, { setupExe: readFileSync(SETUP_EXE), start: 'the start program of 1.0.0\n' });
    let r = setup('--install', '--package', za, '--install-root', ir, ...sc);
    if (r.code === 6) { tc.skip(`prerequisites missing: ${r.out}`); return; }
    assert.equal(r.code, 0, r.out);
    assert.equal(cur(), A);
    writeData(data, { 'ujwalam.json': { overlayRoot: 'C:\\overlays', updateFolder: dist } }).close();
    const snap = () => { const s = snapshot(data); delete s['ujwalam.json']; return s; };
    const before = snap();

    // alpha -> 1.0.0: 1.0.0's own installer runs, the settings are backed up first and nothing is lost.
    r = setup('--update', '--install-root', ir, '--package', zr, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([cur(), prev()], [R, A]);
    assert.deepEqual(snap(), before, 'nothing lost in the update');
    assert.deepEqual(listBackups(data).filter((b) => b.reason === 'update').map((b) => [b.from, b.to]), [[A, R]]);

    // Rollback: 1.0.0's installer (the newer one) switches back and puts the alpha's settings back.
    writeFileSync(path.join(data, 'core', 'settings.json'), '{"fromRelease":true}');
    const rState = snap();
    r = setup('--rollback', '--install-root', ir);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([cur(), prev()], [A, R]);
    assert.deepEqual(snap(), before, 'the alpha\'s settings are back');

    // Roll forward from the alpha: the alpha's own installer cannot read "1.0.0", so Setup runs 1.0.0's.
    r = setup('--rollback', '--install-root', ir);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([cur(), prev()], [R, A]);
    assert.deepEqual(snap(), rState, '1.0.0\'s settings are back');
    assert.deepEqual(dbRows(data).rows, ['a-1', 'a-2']);

    // 1.0.0's installer missing: the rollback is refused in plain words (exit 27), nothing changes.
    const rScript = path.join(ir, R, 'Install-Ujwalam.ps1');
    renameSync(rScript, `${rScript}.away`);
    r = setup('--rollback', '--install-root', ir);
    assert.equal(r.code, 27, r.out);
    assert.match(r.out, /Repair 1\.0\.0 first/);
    assert.match(r.out, /Nothing was changed/);
    assert.deepEqual([cur(), prev()], [R, A]);
    assert.deepEqual(snap(), rState);
    renameSync(`${rScript}.away`, rScript);

    // Uninstall with 1.0.0's installer: both version folders go; a "9.9.9" folder that is not a build stays, named.
    mkdirSync(path.join(ir, '9.9.9'));
    writeFileSync(path.join(ir, '9.9.9', 'mine.txt'), 'not Ujwalam');
    r = setup('--uninstall', '--install-root', ir, ...sc);
    assert.equal(r.code, 0, r.out);
    for (const f of [A, R, 'current.txt', 'previous.txt', 'Ujwalam.cmd', 'ujwalam-start.exe']) assert.ok(!existsSync(path.join(ir, f)), f);
    assert.equal(readFileSync(path.join(ir, '9.9.9', 'mine.txt'), 'utf8'), 'not Ujwalam');
    assert.match(r.out, /left 9\.9\.9 in .*may not be Ujwalam's/);
    assert.ok(!existsSync(path.join(t, 'start', 'Ujwalam (alpha).lnk')));
    assert.deepEqual(snap(), rState, 'data kept');
    rmSync(path.join(ir, '9.9.9'), { recursive: true });

    // Again alpha -> 1.0.0, then uninstall while 1.0.0's installer is missing: the alpha's runs and Setup says that it
    // may leave the 1.0.0 folder behind (the alpha's installer does not count it as Ujwalam's).
    r = setup('--install', '--package', za, '--install-root', ir, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    const rootSetup = path.join(ir, 'Ujwalam-Setup.exe');
    assert.equal(readFileSync(rootSetup, 'utf8'), 'the alpha\'s own Setup\n');
    // The alpha is open (its start program in use) when the studio's Update button runs Setup: stop 15, current.txt
    // stays, but the root Setup (Start menu "Ujwalam setup") is 1.0.0's already and the message names it.
    const open = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', path.join(ir, 'ujwalam-start.exe'), path.join(ir, A, 'tools', 'package', 'run-installed.mjs')], { windowsHide: true, stdio: 'ignore' });
    try {
      r = setup('--update', '--install-root', ir, '--package', zr, '--no-shortcuts', '--next-start');
      assert.equal(r.code, 15, r.out);
      assert.ok(r.out.includes(`then run ${rootSetup} (Start menu: Ujwalam setup`), r.out);
      assert.deepEqual(readFileSync(rootSetup), readFileSync(SETUP_EXE), 'the root Setup was replaced before the stop');
      assert.equal(cur(), A);
    } finally { open.kill(); }
    await new Promise((res) => (open.exitCode !== null ? res() : open.on('exit', res)));
    // Ujwalam closed: that Setup, as the Start menu runs it (no package given: it finds the build folder the alpha was
    // installed from), finishes the update.
    r = spawnSync(rootSetup, ['--quiet', ...guardArgs(['--update', '--install-root', ir, '--no-shortcuts'])], { encoding: 'utf8', windowsHide: true, timeout: 180_000, env: childEnv() });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.deepEqual([cur(), prev()], [R, A]);
    assert.deepEqual(snap(), rState, 'nothing lost');
    rmSync(rScript);
    r = setup('--uninstall', '--install-root', ir, ...sc);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /installer of 1\.0\.0 is missing.*may leave the folder .*1\.0\.0 behind/s);
    assert.ok(!existsSync(path.join(ir, A)) && !existsSync(path.join(ir, 'current.txt')), r.out);
    assert.ok(existsSync(path.join(ir, R)), 'left behind, as Setup said');
    assert.deepEqual(snap(), rState, 'data kept');

    // current.txt names 1.0.0, whose installer is missing, and no other installer is left: not "nothing installed" (24)
    // but "repair 1.0.0 first" (27), nothing removed.
    writeFileSync(path.join(ir, 'current.txt'), `${R}\r\n`);
    r = setup('--uninstall', '--install-root', ir, ...sc);
    assert.equal(r.code, 27, r.out);
    assert.match(r.out, /installer of 1\.0\.0 is missing.*Repair 1\.0\.0 first.*Nothing was removed/s);
    assert.ok(existsSync(path.join(ir, R, 'release.json')) && cur() === R);
    rmSync(path.join(ir, R), { recursive: true }); rmSync(path.join(ir, 'current.txt'));

    // An alpha built with the release form (its installer reads "1.0.0"): with 1.0.0's installer missing, Setup rolls
    // back and uninstalls with the alpha's, without a warning, and nothing is left behind.
    const A9 = '0.1.0-alpha.9';
    const z9 = packageZip(dist, A9);
    r = setup('--install', '--package', z9, '--install-root', ir, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    r = setup('--update', '--install-root', ir, '--package', zr, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    rmSync(rScript);
    r = setup('--rollback', '--install-root', ir);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([cur(), prev()], [A9, R]);
    assert.deepEqual(snap(), rState);
    r = setup('--uninstall', '--install-root', ir, ...sc);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /may leave the folder/);
    for (const f of [A9, R, 'current.txt', 'previous.txt']) assert.ok(!existsSync(path.join(ir, f)), f);
    assert.deepEqual(snap(), rState, 'data kept');
  } finally { rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

test('single-file setup: trailer round trip; only the newest 2 setups stay (each deletion logged)', async () => {
  const { buildSingleSetup, readTrailer, pruneSetups, setupsIn } = await import('../tools/package/single-setup.mjs');
  const t = tmp('single-unit');
  try {
    const stub = path.join(t, 'stub.exe');
    writeFileSync(stub, 'MZ stand-in UJWSINGLE:0\0');
    const zip = path.join(t, 'p.zip');
    writeFileSync(zip, 'PK stand-in package');
    const out = path.join(t, 'dist');
    mkdirSync(out);
    const logs = [];
    for (const v of ['0.1.0-alpha.9', '0.1.0-alpha.10', '0.1.0-alpha.2']) await buildSingleSetup({ stub, zip, version: v, outDir: out, log: (s) => logs.push(s) });
    const tr = readTrailer(path.join(out, 'Ujwalam-Setup-0.1.0-alpha.10.exe'));
    const marked = Buffer.from('MZ stand-in UJWSINGLE:1\0', 'latin1');
    assert.deepEqual(tr, { version: '0.1.0-alpha.10', stubSize: marked.length, zipSize: 19, zipSha: sha(readFileSync(zip)), stubSha: sha(marked) });
    assert.deepEqual(readFileSync(path.join(out, 'Ujwalam-Setup-0.1.0-alpha.10.exe')).subarray(0, marked.length), marked, 'the program copy carries the single-file mark');
    assert.equal(readFileSync(stub, 'latin1'), 'MZ stand-in UJWSINGLE:0\0', 'the program itself is not changed');
    writeFileSync(path.join(t, 'nomark.exe'), 'MZ no mark');
    await assert.rejects(buildSingleSetup({ stub: path.join(t, 'nomark.exe'), zip, version: '0.1.0-alpha.12', outDir: t }), /single-file mark/);
    const f = path.join(out, 'Ujwalam-Setup-0.1.0-alpha.10.exe');
    assert.equal(readFileSync(`${f}.sha256`, 'utf8'), `${sha(readFileSync(f))}  Ujwalam-Setup-0.1.0-alpha.10.exe\n`);
    // alpha.2 was built last but is the oldest by version: it goes, and so would alpha.9 at keep 1
    assert.deepEqual(setupsIn(out).map((s) => s.version), ['0.1.0-alpha.10', '0.1.0-alpha.9']);
    assert.ok(!existsSync(path.join(out, 'Ujwalam-Setup-0.1.0-alpha.2.exe.sha256')));
    assert.ok(logs.some((l) => /deleted old setup Ujwalam-Setup-0\.1\.0-alpha\.2\.exe \(keeping the newest 2\)/.test(l)), logs.join('\n'));
    assert.deepEqual(pruneSetups(out, { keep: 1 }).map((p) => path.basename(p)), ['Ujwalam-Setup-0.1.0-alpha.9.exe', 'Ujwalam-Setup-0.1.0-alpha.9.exe.sha256']);
    // the studio's update check: a single file wins over a zip of the same version; a newer zip still wins
    writeFileSync(path.join(out, 'ujwalam-0.1.0-alpha.10-win64.zip'), 'z');
    assert.deepEqual(newestPackage(out), { version: '0.1.0-alpha.10', zip: f, single: true });
    writeFileSync(path.join(out, 'ujwalam-0.1.0-alpha.11-win64.zip'), 'z');
    assert.equal(newestPackage(out).single, false);
    writeFileSync(path.join(out, 'cut.exe'), readFileSync(f).subarray(0, 30));
    assert.equal(readTrailer(path.join(out, 'cut.exe')), null, 'a cut-short file has no trailer');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('single-file setup exe: installs what it carries, an update keeps settings, a damaged or cut-short file is refused in plain words', {
  skip: (process.platform !== 'win32' || !existsSync(SETUP_EXE)) && 'Ujwalam-Setup.exe not built (npm run build:setup)', timeout: 600_000,
}, async () => {
  const { buildSingleSetup } = await import('../tools/package/single-setup.mjs');
  const t = tmp('single');
  const ir = path.join(t, 'Ujwalam');
  const dist = path.join(t, 'dist');
  const data = path.join(ir, 'data');
  const run = (exe, ...args) => { const r = spawnSync(exe, ['--quiet', ...guardArgs(args)], { encoding: 'utf8', windowsHide: true, timeout: 180_000, env: childEnv() }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
  const single = async (v, dir = dist) => {
    const zip = packageZip(t, v, { pad: 3 << 20 });
    const s = await buildSingleSetup({ stub: SETUP_EXE, zip, version: v, outDir: dir });
    rmSync(zip); rmSync(`${zip}.sha256`);
    return s.file;
  };
  try {
    mkdirSync(dist);
    const ea = await single(A);
    let r = run(ea, '--install', '--install-root', ir, '--no-shortcuts');
    if (r.code === 6) return; // prerequisites (Node, VC++ runtime) missing on this machine (the stand-in package bundles none)
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /package checksum ok/);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A);
    writeData(data, { 'ujwalam.json': { overlayRoot: 'C:\\overlays', updateFolder: dist } }).close();
    const snap = () => { const s = snapshot(data); delete s['ujwalam.json']; return s; };
    const before = snap();

    // damaged copies of B: one flipped byte in the package, one in the program part, one cut short
    const other = path.join(t, 'other');
    mkdirSync(other);
    const eb = await single(B, other);
    const bytes = readFileSync(eb);
    const variants = {
      payload: (() => { const b = Buffer.from(bytes); b[b.length - 400] ^= 1; return b; })(),
      program: (() => { const b = Buffer.from(bytes); b[1000] ^= 1; return b; })(),
      cut: bytes.subarray(0, bytes.length - 1000),
    };
    // cut to 1 MiB (well under any size threshold) with a good package zip of B next to it: refused, never installed
    // from the zip (Codex review 2026-11-20)
    assert.ok(bytes.length > 3 << 20, 'B is bigger than the cut');
    variants.cut1mib = bytes.subarray(0, 1 << 20);
    for (const [k, b] of Object.entries(variants)) {
      const f = path.join(t, k, path.basename(eb));
      mkdirSync(path.dirname(f));
      writeFileSync(f, b);
      if (k === 'cut1mib') packageZip(path.dirname(f), B);
      r = run(f, '--update', '--install-root', ir, '--no-shortcuts');
      assert.equal(r.code, 21, `${k}: ${r.out}`);
      assert.match(r.out, /This setup file is damaged or incomplete .* Nothing was changed\./, k);
      // the plain program given the damaged file as --package: the same refusal
      r = setup('--update', '--install-root', ir, '--package', f);
      assert.equal(r.code, 21, `${k} as --package: ${r.out}`);
      assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), A, `${k}: nothing changed`);
      assert.ok(!readdirSync(ir).some((n) => n.startsWith('.setup-')), `${k}: work folder removed`);
    }

    // the good B, found by the installed plain program in the update folder (as the studio's Update button does it)
    copyFileSync(eb, path.join(dist, path.basename(eb)));
    r = setup('--update', '--install-root', ir, '--no-shortcuts');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), B);
    assert.deepEqual(snap(), before, 'the update kept every setting');
    assert.equal(listBackups(data)[0].reason, 'update');
    r = run(ea, '--update', '--install-root', ir);
    assert.equal(r.code, 26, 'an older single file is not an update');
  } finally { rmSync(t, { recursive: true, force: true, maxRetries: 5 }); }
});

test('Ujwalam-Setup.exe: version info and icon (Defender: no unnamed exe), asInvoker, only Windows DLLs', { skip: !existsSync(SETUP_EXE) && 'not built' }, async () => {
  const { peInfo } = await import('../tools/package/pe.mjs');
  const pe = peInfo(readFileSync(SETUP_EXE));
  assert.deepEqual(pe.imports.map((n) => n.toLowerCase()).sort(), ['bcrypt.dll', 'comctl32.dll', 'gdi32.dll', 'kernel32.dll', 'shell32.dll', 'user32.dll']);
  const b = readFileSync(SETUP_EXE);
  const u16 = (s) => Buffer.from(s, 'utf16le');
  for (const s of ['Ujwalam-Setup.exe', 'GPL-3.0-or-later', 'Ujwalam project']) assert.ok(b.includes(u16(s)), s);
  assert.ok(b.includes(Buffer.from('level="asInvoker"')), 'manifest: never asks for admin rights');
  assert.ok(statSync(SETUP_EXE).size < 2 * 1024 * 1024);
});

// ---- the studio's Update available route -----------------------------------------------------------------------------

function fakeRes() {
  return { code: 0, body: null };
}

test('Update available route: newest verified package only, refused while live or recording or unknown, one install at a time, plain result', async () => {
  const t = tmp('route');
  try {
    const ir = path.join(t, 'Ujwalam');
    const installDir = path.join(ir, A);
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'release.json'), JSON.stringify({ version: A }));
    writeFileSync(path.join(ir, 'current.txt'), `${A}\r\n`);
    const dist = path.join(t, 'dist');
    mkdirSync(dist);
    assert.equal(cmpVersion('0.1.0-alpha.10', '0.1.0-alpha.9'), 1);
    assert.equal(newestPackage(dist), null);

    const json = (res, code, body) => { res.code = code; res.body = body; };
    let status = { live: false, recording: false };
    const spawned = [];
    let exitWith = null;
    const spawnImpl = (exe, args, o) => {
      spawned.push({ exe, args, o });
      const handlers = {};
      const c = { pid: undefined, stdout: { on() {} }, stderr: { on() {} }, on: (ev, fn) => { handlers[ev] = fn; } };
      exitWith = (code) => handlers.exit(code);
      return c;
    };
    const su = createSetupUpdate({ json, installDir, updateDir: dist, hostStatus: async () => { if (status === 'fail') throw new Error('x'); return status; }, spawnImpl });
    const get = async (fresh) => { const res = fakeRes(); assert.equal(await su.handle('GET', '/ui/api/setup/update', res, new URL(`http://x/ui/api/setup/update${fresh ? '?fresh=1' : ''}`)), true); return res.body; };
    const post = async () => { const res = fakeRes(); await su.handle('POST', '/ui/api/setup/update', res, null); return res; };
    assert.equal(await su.handle('GET', '/ui/api/other', fakeRes(), null), false);

    assert.equal((await get()).reason, 'no-package');
    const zipFile = (v) => { const z = path.join(dist, `ujwalam-${v}-win64.zip`); writeFileSync(z, `zip ${v}`); writeFileSync(`${z}.sha256`, `${sha(Buffer.from(`zip ${v}`))}  x\n`); return z; };
    zipFile(A);
    assert.equal((await get()).reason, 'up-to-date');
    zipFile(B);
    assert.equal((await get()).reason, 'no-setup', 'Inno installer (2026-12-04): a newer zip alone is never installed from the studio');
    const exeB = path.join(dist, `Ujwalam-Setup-${B}.exe`);
    writeFileSync(exeB, 'inno stand-in');
    assert.equal((await get(true)).reason, 'not-verified', 'an installer without a matching .sha256 is never offered');
    writeFileSync(`${exeB}.sha256`, `${sha(Buffer.from('inno stand-in'))}  ${path.basename(exeB)}\n`);
    let s = await get(true);
    assert.deepEqual([s.available, s.latest, s.current, s.zip], [true, { version: B, verified: true }, A, undefined]);
    writeFileSync(`${exeB}.sha256`, `${'0'.repeat(64)}  x\n`);
    assert.equal((await get(true)).reason, 'not-verified', 'a checksum mismatch is never offered');
    writeFileSync(`${exeB}.sha256`, `${sha(Buffer.from('inno stand-in'))}\n`);

    status = { live: true, recording: false };
    let r = await post();
    assert.deepEqual([r.code, r.body.error], [409, 'live']);
    status = { live: false, recording: true };
    assert.equal((await post()).body.error, 'live');
    status = 'fail';
    assert.equal((await post()).body.error, 'live', 'unknown on-air state: refused');
    // The stream starts while the package is being checked: asked again right before Setup starts.
    let asks = 0;
    const flip = createSetupUpdate({ json, installDir, updateDir: dist, hostStatus: async () => ({ live: ++asks > 1, recording: false }), spawnImpl });
    r = fakeRes(); await flip.handle('POST', '/ui/api/setup/update', r, null);
    assert.deepEqual([r.code, r.body.error, asks], [409, 'live', 2]);
    assert.equal(spawned.length, 0);
    // Setup cannot be started (quarantined, blocked): not stuck "installing", the reason is shown, a retry is possible.
    const throwing = createSetupUpdate({ json, installDir, updateDir: dist, hostStatus: async () => ({ live: false, recording: false }), spawnImpl: () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }); } });
    r = fakeRes(); await throwing.handle('POST', '/ui/api/setup/update', r, null);
    assert.deepEqual([r.code, r.body.error], [500, 'not-started']);
    const ts = await throwing.state(false);
    assert.deepEqual([ts.installing, ts.last.ok], [null, false]);
    assert.match(ts.last.message, /could not be started \(EPERM\); nothing was changed/);
    r = fakeRes(); await throwing.handle('POST', '/ui/api/setup/update', r, null);
    assert.equal(r.body.error, 'not-started', 'not "busy"');

    status = { live: false, recording: false };
    r = await post();
    assert.deepEqual([r.code, r.body.started, r.body.version], [202, true, B]);
    assert.match(r.body.message, /Ujwalam closes now and opens again by itself/);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].exe, exeB);
    // The Inno installer, silent, into this same install root, closing and restarting Ujwalam; never copying settings.
    assert.deepEqual(spawned[0].args, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/STARTAFTER', '/NOCOPY', `/DIR=${ir}`]);
    assert.deepEqual(spawned[0].args, innoArgs(ir));
    assert.deepEqual([spawned[0].o.windowsHide, spawned[0].o.detached], [true, true], 'detached: it outlives the studio it closes');
    assert.equal((await post()).body.error, 'busy', 'one install at a time');
    assert.equal((await get()).installing, B);
    exitWith(7);
    s = await get();
    assert.deepEqual([s.installing, s.last.ok, s.last.code], [null, false, 7]);
    assert.match(s.last.message, /could not be closed|cannot be used/);
    await post();
    exitWith(0);
    assert.match((await get()).last.message, /0\.1\.0-alpha\.2 is installed\./);

    const checkout = createSetupUpdate({ json, installDir: path.join(t, 'checkout'), updateDir: dist, hostStatus: async () => status, spawnImpl });
    const res = fakeRes();
    await checkout.handle('GET', '/ui/api/setup/update', res, null);
    assert.equal(res.body.reason, 'not-installed');

    // D481, one folder (1.0.4 on): the program runs from <root>\program next to ujwalam-install.json (no current.txt).
    // Same button: the same installer arguments, /DIR = the install root (never the program folder).
    const ir2 = path.join(t, 'One');
    const prog = path.join(ir2, 'program');
    mkdirSync(prog, { recursive: true });
    writeFileSync(path.join(prog, 'release.json'), JSON.stringify({ version: A }));
    writeFileSync(path.join(ir2, 'ujwalam-install.json'), '{"layout": "single-folder", "program": "program", "version": "x"}\n');
    const one = createSetupUpdate({ json, installDir: prog, updateDir: dist, hostStatus: async () => status, spawnImpl });
    const r1 = fakeRes();
    await one.handle('GET', '/ui/api/setup/update', r1, new URL('http://x/ui/api/setup/update?fresh=1'));
    assert.deepEqual([r1.body.installed, r1.body.available, r1.body.current], [true, true, A], JSON.stringify(r1.body));
    const before = spawned.length;
    const r2 = fakeRes(); await one.handle('POST', '/ui/api/setup/update', r2, null);
    assert.equal(r2.code, 202);
    assert.deepEqual(spawned[before].args, innoArgs(ir2));
    assert.ok(spawned[before].args.includes(`/DIR=${ir2}`));
    // Review HIGH (D481): Setup must not inherit this server's working folder (<root>\program), which Setup renames.
    assert.equal(spawned[before].o.cwd, path.dirname(spawned[before].exe), 'Setup runs in its own folder');
    assert.ok(!path.resolve(spawned[before].o.cwd).toLowerCase().startsWith(path.resolve(prog).toLowerCase()), 'never inside program\\');
    // A "program" folder whose parent has no marker is not an install (never guessed from the folder's name).
    rmSync(path.join(ir2, 'ujwalam-install.json'));
    const none = createSetupUpdate({ json, installDir: prog, updateDir: dist, hostStatus: async () => status, spawnImpl });
    const r3 = fakeRes(); await none.handle('GET', '/ui/api/setup/update', r3, null);
    assert.equal(r3.body.reason, 'not-installed');
  } finally { rmSync(t, { recursive: true, force: true }); }
});
