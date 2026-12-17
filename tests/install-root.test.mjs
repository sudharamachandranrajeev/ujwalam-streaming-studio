// SPDX-License-Identifier: GPL-3.0-or-later
// The install folder the user picks in the Inno Setup installer (2026-12-04): the JS resolver
// (services/common/install-root.mjs), the tools that find the user's running studio by path (live-check, CI guard,
// soak guard), the installer's after-install step (tools/package/inno-post.mjs) and the compiler arguments
// (tools/package/inno-setup.mjs). No registry, process list or real install is touched: every outside read is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { APP_ID, INSTALL_MARKER, PROGRAM_DIR, UNINSTALL_KEY, dataRootFor, installRootOf, installRoots, layoutOf, legacyRoot, parseRegInstallLocation, regScript, registeredRoot, rootOf, runPowerShell, systemPowerShell } from '../services/common/install-root.mjs';
import { installedSpec } from '../tools/package/run-installed.mjs';
import { hostsFromLines } from '../tools/live-check.mjs';
import { processesUnder } from '../tools/ci.mjs';
import { busyPs } from '../tools/soak/live-soak.mjs';
import { ASIDE_PREFIX, BUILD_MARKER, OLD_LAYOUT_FILES, asideLeftovers, copyTree, emptyInPlace, emptyVersionFolders, notBuildFolder, parseArgs, postInstall, repointConfig, renameRetry, repointDataFiles, versionFolders } from '../tools/package/inno-post.mjs';
import { ISS, isccArgs, numVersion, pascalString, stageChangelog, whatsNew, wizardInclude, writeBuildMarker } from '../tools/package/inno-setup.mjs';
import { loadGroups } from '../tools/package/import-groups.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), `ujw-iroot-${p}-`));
const regOut = (p) => `\r\nHKEY_CURRENT_USER\\${UNINSTALL_KEY.slice(5)}\r\n    InstallLocation    REG_SZ    ${p}\r\n\r\n`;

test('AppId: the resolver and the installer script name the same id', () => {
  assert.match(APP_ID, /^\{[0-9A-F-]{36}\}$/);
  assert.ok(readFileSync(ISS, 'utf8').includes(`AppId={${APP_ID}`), 'ujwalam.iss AppId={{...} (Inno escapes the brace)');
  assert.ok(UNINSTALL_KEY.endsWith(`${APP_ID}_is1`));
  const py = readFileSync(path.join(path.dirname(ISS), '..', '..', 'services', 'clip', 'install_root.py'), 'utf8');
  assert.ok(py.includes(`"${APP_ID}"`), 'install_root.py has the same id');
});

test('resolver: data root = UJWALAM_DATA_ROOT, else <install root>\\data, else the old %LOCALAPPDATA%\\Ujwalam\\data', () => {
  const env = { LOCALAPPDATA: 'C:\\Local' };
  const has = (set) => ({ isFile: (p) => set.has(p.toLowerCase()) });
  const picked = 'C:\\Test Folder\\Ujwalam';
  const ver = path.join(picked, '1.0.2');
  const withCurrent = has(new Set([path.join(picked, 'current.txt').toLowerCase()]));
  assert.equal(installRootOf(ver, withCurrent), picked);
  assert.equal(dataRootFor(ver, env, withCurrent), path.join(picked, 'data'));
  // No current.txt next to it (an unzipped build): the old default.
  assert.equal(installRootOf(ver, has(new Set())), null);
  assert.equal(dataRootFor(ver, env, has(new Set())), path.join('C:\\Local', 'Ujwalam', 'data'));
  assert.equal(dataRootFor(ver, { ...env, UJWALAM_DATA_ROOT: 'D:\\d' }, withCurrent), path.resolve('D:\\d'));
  assert.throws(() => dataRootFor(ver, {}, has(new Set())), /LOCALAPPDATA/);
  assert.equal(legacyRoot({}), null);
  assert.equal(legacyRoot(env), 'C:\\Local\\Ujwalam');
});

test('resolver (D481): one-folder install = the setup\'s marker next to <root>\\program; data in <root>\\data; the marker wins over current.txt', () => {
  const env = { LOCALAPPDATA: 'C:\\Local' };
  const has = (...files) => ({ isFile: (p) => files.map((f) => f.toLowerCase()).includes(p.toLowerCase()) });
  const picked = 'C:\\Test Folder\\Ujwalam';
  const prog = path.join(picked, PROGRAM_DIR);
  assert.equal(PROGRAM_DIR, 'program');
  assert.equal(INSTALL_MARKER, 'ujwalam-install.json');
  const single = has(path.join(picked, INSTALL_MARKER));
  assert.equal(layoutOf(picked, single), 'single');
  assert.equal(installRootOf(prog, single), picked);
  assert.equal(dataRootFor(prog, env, single), path.join(picked, 'data'));
  // Half changed (marker and current.txt): still one install, same data folder.
  const both = has(path.join(picked, INSTALL_MARKER), path.join(picked, 'current.txt'));
  assert.equal(layoutOf(picked, both), 'single');
  assert.equal(dataRootFor(path.join(picked, '1.0.3'), env, both), path.join(picked, 'data'));
  // Not yet changed (1.0.3): the old rule still finds it.
  const versions = has(path.join(picked, 'current.txt'));
  assert.equal(layoutOf(picked, versions), 'versions');
  assert.equal(dataRootFor(path.join(picked, '1.0.3'), env, versions), path.join(picked, 'data'));
  // The marker counts only in the parent, never by the folder's name: a "program" folder alone is an unzipped build.
  assert.equal(layoutOf(picked, has()), null);
  assert.equal(dataRootFor(prog, env, has()), path.join('C:\\Local', 'Ujwalam', 'data'));
  assert.equal(dataRootFor(prog, env, has(path.join(prog, INSTALL_MARKER))), path.join('C:\\Local', 'Ujwalam', 'data'), 'a marker inside the program folder does not count');
});

test('run-installed (D481): the data root <root>\\data next to <root>\\program is allowed; any data root inside the program folder is refused', () => {
  const t = tmp('spec');
  try {
    const root = path.join(t, 'Ujwalam');
    const prog = path.join(root, PROGRAM_DIR);
    mkdirSync(path.join(prog, 'data'), { recursive: true });
    writeFileSync(path.join(root, INSTALL_MARKER), '{}');
    const data = dataRootFor(prog, { LOCALAPPDATA: path.join(t, 'L') });
    assert.equal(data, path.join(root, 'data'));
    const spec = installedSpec({ install: prog, dataRoot: data });
    assert.equal(spec.dirs.core, path.join(root, 'data', 'core'));
    assert.equal(spec.env.UJWALAM_OBS_RUNTIME, path.join(prog, 'obs'));
    assert.throws(() => installedSpec({ install: prog, dataRoot: path.join(prog, 'data') }), /must not be inside the install dir/, 'the program\'s own data folder is never the user\'s');
    assert.throws(() => installedSpec({ install: prog, dataRoot: prog }), /must not be inside the install dir/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('resolver: registered root from the uninstall key (read only), then the old default; unique, case-insensitive', () => {
  assert.equal(parseRegInstallLocation(regOut('C:\\AI\\x\\out\\install\\')), 'C:\\AI\\x\\out\\install');
  assert.equal(parseRegInstallLocation(regOut('C:\\Test Folder\\Ujwalam\\')), 'C:\\Test Folder\\Ujwalam', 'a path with a space');
  for (const bad of ['', null, 'ERROR: not found', regOut('relative\\path')]) assert.equal(parseRegInstallLocation(bad), null, String(bad));
  assert.equal(registeredRoot({ query: () => null }), null);
  assert.equal(registeredRoot({ query: () => { throw new Error('x'); } }), null);
  const env = { LOCALAPPDATA: 'C:\\L' };
  assert.deepEqual(installRoots({ env, query: () => regOut('C:\\Pick\\Ujwalam\\') }), ['C:\\Pick\\Ujwalam', 'C:\\L\\Ujwalam']);
  assert.deepEqual(installRoots({ env, query: () => null }), ['C:\\L\\Ujwalam']);
  assert.deepEqual(installRoots({ env, query: () => regOut('c:\\l\\UJWALAM\\') }), ['c:\\l\\UJWALAM'], 'same folder once');
  assert.deepEqual(installRoots({ env: {}, query: () => null }), []);
  assert.deepEqual(installRoots({ env, query: () => regOut('C:\\Pick\\Ujwalam'), onlyExisting: true, exists: (p) => p.startsWith('C:\\L') }), ['C:\\L\\Ujwalam']);
  const roots = ['C:\\Pick\\Ujwalam', 'C:\\L\\Ujwalam'];
  assert.equal(rootOf('c:\\pick\\ujwalam\\1.0.2\\bin\\ujwalam-host.exe', roots), 'C:\\Pick\\Ujwalam');
  assert.equal(rootOf('C:\\Pick\\Ujwalam2\\x.exe', roots), null, 'a prefix that is not a folder boundary');
  assert.equal(rootOf('C:\\Pick\\Ujwalam', roots), null, 'the root itself is not a file in it');
  assert.equal(rootOf('', roots), null);
});

test('running-studio checks find hosts and processes in any install root by path', () => {
  const roots = ['C:\\Pick\\Ujwalam', 'C:\\L\\Ujwalam'];
  assert.deepEqual(hostsFromLines('C:\\Pick\\Ujwalam\\1.0.2\\bin\\ujwalam-host.exe|1700000000\r\nC:\\AI\\repo\\out\\host\\build\\ujwalam-host.exe|1\r\n', roots),
    [{ start: 1700000000, root: 'C:\\Pick\\Ujwalam' }]);
  assert.equal(hostsFromLines('|1700000000', roots), null, 'a host whose path cannot be read: maybe the user\'s');
  assert.equal(hostsFromLines('C:\\L\\Ujwalam\\1.0.1\\bin\\ujwalam-host.exe|', roots), null);
  assert.deepEqual(hostsFromLines('', roots), []);
  assert.deepEqual(processesUnder('1|node.exe|C:\\L\\Ujwalam\\1.0.1\\runtime\\node\\node.exe\n2|node.exe|C:\\AI\\repo\\node.exe\n3|x.exe|\n4|ujwalam-start.exe|c:\\pick\\ujwalam\\ujwalam-start.exe', roots),
    [{ pid: 1, name: 'node.exe' }, { pid: 4, name: 'ujwalam-start.exe' }]);
  const ps = busyPs(["C:\\O'Brien\\Ujwalam", 'C:\\L\\Ujwalam']);
  assert.ok(ps.includes("'c:\\o''brien\\ujwalam\\'"), 'single quotes doubled inside the PowerShell literal');
  assert.ok(ps.includes("'c:\\l\\ujwalam\\'"));
});

test('inno-post: arguments', () => {
  assert.deepEqual(parseArgs(['--root', 'C:\\R', '--setup', 'C:\\d\\s.exe']), { root: 'C:\\R', setup: 'C:\\d\\s.exe' });
  assert.throws(() => parseArgs(['--setup', 'C:\\s.exe']), /needed/);
  assert.throws(() => parseArgs(['--root', 'C:\\R', '--version', '1.0.2']), /bad argument/, 'no version folder any more (D481)');
  assert.throws(() => parseArgs(['--root', 'C:\\R', '--evil', 'x']), /bad argument/);
  assert.throws(() => parseArgs(['--root']), /bad argument/);
});

test('inno-post: repointConfig moves only paths inside the old data folder', () => {
  const o = 'C:\\L\\Ujwalam\\data', n = 'C:\\P\\Ujwalam\\data';
  assert.deepEqual(repointConfig({ profile: `${o}\\profile.local.json`, clipRoot: 'D:\\clips', updateFolder: 'C:\\L\\Ujwalam\\dist', x: 1, rel: 'data\\a' }, o, n),
    { profile: `${n}\\profile.local.json`, clipRoot: 'D:\\clips', updateFolder: 'C:\\L\\Ujwalam\\dist', x: 1, rel: 'data\\a' });
  assert.deepEqual(repointConfig({ a: 'C:\\L\\Ujwalam\\database' }, o, n), { a: 'C:\\L\\Ujwalam\\database' }, 'a sibling with the same prefix stays');
  assert.deepEqual(repointConfig({ entries: { k: { dir: `${o}\\core\\p`, n: 2 } }, list: [`${o}\\a`, null] }, o, n),
    { entries: { k: { dir: `${n}\\core\\p`, n: 2 } }, list: [`${n}\\a`, null] }, 'nested objects and arrays too');
});

test('inno-post: repointDataFiles rewrites every .json naming the old data folder, never backups', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'repoint-'));
  try {
    const oldData = path.join(base, 'old', 'data'), data = path.join(base, 'new', 'data');
    const put = (rel, v) => { mkdirSync(path.dirname(path.join(data, rel)), { recursive: true }); writeFileSync(path.join(data, rel), JSON.stringify(v)); };
    put('core/posting/ledger.json', { entries: { a: { status: 'approved', dir: path.join(oldData, 'core', 'posting', 'packages', 'x') } } });
    put('core/other.json', { dir: 'D:\\elsewhere' });
    put('backups/settings/s1/files/core/posting/ledger.json', { dir: path.join(oldData, 'core') });
    put('core/bad.json', 'x');
    writeFileSync(path.join(data, 'core', 'broken.json'), `{ "dir": ${JSON.stringify(oldData)}`);
    const r = repointDataFiles(data, oldData);
    assert.deepEqual(r.changed, [path.join('core', 'posting', 'ledger.json')]);
    assert.deepEqual(r.failed.map((x) => x.file), [path.join('core', 'broken.json')], 'unparsable file reported, not thrown');
    assert.equal(JSON.parse(readFileSync(path.join(data, 'core', 'posting', 'ledger.json'), 'utf8')).entries.a.dir, path.join(data, 'core', 'posting', 'packages', 'x'));
    assert.equal(JSON.parse(readFileSync(path.join(data, 'backups', 'settings', 's1', 'files', 'core', 'posting', 'ledger.json'), 'utf8')).dir, path.join(oldData, 'core'), 'backups left as they were');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

function fakeVersion(root, v) {
  mkdirSync(path.join(root, v), { recursive: true });
  writeFileSync(path.join(root, v, 'release.json'), JSON.stringify({ version: v }));
}

/** What Setup leaves before the after-install step (D481): <root>\program with release.json, and the marker. */
function fakeProgram(root, v, { marker = true } = {}) {
  fakeVersion(root, PROGRAM_DIR);
  writeFileSync(path.join(root, PROGRAM_DIR, 'release.json'), JSON.stringify({ version: v }));
  if (marker) writeFileSync(path.join(root, INSTALL_MARKER), JSON.stringify({ layout: 'single-folder', program: PROGRAM_DIR, version: v }));
}

test('inno-post: first install with settings copied; old folder only read; then an update in place keeps data', () => {
  const t = tmp('post');
  try {
    const old = path.join(t, 'Local', 'Ujwalam');
    fakeVersion(old, '1.0.1');
    writeFileSync(path.join(old, 'current.txt'), '1.0.1\r\n');
    mkdirSync(path.join(old, 'data', 'core'), { recursive: true });
    writeFileSync(path.join(old, 'data', 'core', 'flags.local.json'), '{"a":1}');
    writeFileSync(path.join(old, 'data', 'profile.local.json'), '{"p":1}');
    writeFileSync(path.join(old, 'data', 'ujwalam.json'), JSON.stringify({ profile: path.join(old, 'data', 'profile.local.json'), clipRoot: 'D:\\clips' }));
    const snapshot = () => JSON.stringify(['core/flags.local.json', 'profile.local.json', 'ujwalam.json'].map((f) => readFileSync(path.join(old, 'data', ...f.split('/')), 'utf8')));
    const before = snapshot();

    const root = path.join(t, 'Test Folder', 'Ujwalam');
    fakeProgram(root, '1.0.4');
    const lines = [];
    // Setup ran from a build folder (ujwalam-build.json names this exe with its checksum): that folder is the update folder.
    const dist = path.join(t, 'dist');
    mkdirSync(dist);
    writeFileSync(path.join(dist, 'Ujwalam-Setup-1.0.4.exe'), 'setup');
    writeFileSync(path.join(dist, 'Ujwalam-Setup-1.0.4.exe.sha256'), `${sha('setup')}  Ujwalam-Setup-1.0.4.exe\n`);
    writeBuildMarker(dist);
    assert.equal(postInstall({ root, source: dist, setup: path.join(dist, 'Ujwalam-Setup-1.0.4.exe'), 'copy-from': old }, (s) => lines.push(s)), 0, lines.join('\n'));
    for (const f of OLD_LAYOUT_FILES) assert.ok(!existsSync(path.join(root, f)), `no ${f}`);
    assert.equal(readFileSync(path.join(root, 'data', 'core', 'flags.local.json'), 'utf8'), '{"a":1}');
    const cfg = JSON.parse(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8'));
    assert.deepEqual(cfg, { profile: path.join(root, 'data', 'profile.local.json'), clipRoot: 'D:\\clips', updateFolder: path.join(t, 'dist') });
    assert.equal(snapshot(), before, 'the old data folder is unchanged');
    assert.ok(existsSync(path.join(old, '1.0.1', 'release.json')) && readFileSync(path.join(old, 'current.txt'), 'utf8') === '1.0.1\r\n');
    assert.ok(!existsSync(path.join(root, 'data.copying')));
    assert.deepEqual(readdirSync(root).sort(), ['data', INSTALL_MARKER, PROGRAM_DIR].sort());

    // Update in place (Setup replaced program\): data kept (never copied over again), nothing else made.
    writeFileSync(path.join(root, 'data', 'core', 'flags.local.json'), '{"a":2}');
    fakeProgram(root, '1.0.5');
    assert.equal(postInstall({ root, 'copy-from': old }, (s) => lines.push(s)), 0);
    assert.equal(readFileSync(path.join(root, 'data', 'core', 'flags.local.json'), 'utf8'), '{"a":2}', 'existing data is never replaced');
    assert.ok(lines.some((l) => /exists already/.test(l)));
    assert.equal(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8').includes('updateFolder'), true, 'kept from the first install');
    assert.deepEqual(readdirSync(root).sort(), ['data', INSTALL_MARKER, PROGRAM_DIR].sort());
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post (D481): a 1.0.2/1.0.3 install root becomes one folder; data, other folders and files untouched', () => {
  const t = tmp('migrate');
  try {
    const root = path.join(t, 'Ujwalam');
    for (const v of ['1.0.2', '1.0.3']) fakeVersion(root, v);
    writeFileSync(path.join(root, 'current.txt'), '1.0.3\n');
    writeFileSync(path.join(root, 'previous.txt'), '1.0.2\n');
    writeFileSync(path.join(root, 'current.txt.new'), '1.0.3\n');
    mkdirSync(path.join(root, 'data', 'core'), { recursive: true });
    writeFileSync(path.join(root, 'data', 'core', 'flags.local.json'), '{"keep":1}');
    writeFileSync(path.join(root, 'data', 'release.json'), '{}'); // data\ is never a version folder, whatever it holds
    // Not the installer's: a version name without release.json, a folder with release.json but no version name, a file.
    mkdirSync(path.join(root, '9.9.9'));
    writeFileSync(path.join(root, '9.9.9', 'mine.txt'), 'x');
    fakeVersion(root, 'my-build');
    writeFileSync(path.join(root, 'notes.txt'), 'n');
    for (const f of ['unins000.exe', 'unins000.dat', 'ujwalam-start.exe', 'Ujwalam.cmd', 'ujwalam.ico']) writeFileSync(path.join(root, f), f);
    // Setup stopped before the marker: nothing of the old layout goes (the start program still needs current.txt).
    fakeProgram(root, '1.0.4', { marker: false });
    const l0 = [];
    assert.equal(postInstall({ root }, (s) => l0.push(s)), 5);
    assert.ok(existsSync(path.join(root, '1.0.3', 'release.json')) && existsSync(path.join(root, 'current.txt')));
    // Setup inside a version folder (LOW 8): that folder is kept.
    fakeProgram(root, '1.0.4');
    const lines = [];
    assert.equal(postInstall({ root, setup: path.join(root, '1.0.2', 'Ujwalam-Setup-1.0.4.exe') }, (s) => lines.push(s)), 0, lines.join('\n'));
    assert.ok(existsSync(path.join(root, '1.0.2')) && lines.some((l) => /1\.0\.2 kept: Setup runs from it/.test(l)));
    assert.ok(!existsSync(path.join(root, '1.0.3')), 'old version folder removed');
    for (const f of OLD_LAYOUT_FILES) assert.ok(!existsSync(path.join(root, f)), `no ${f}`);
    assert.equal(readFileSync(path.join(root, 'data', 'core', 'flags.local.json'), 'utf8'), '{"keep":1}');
    assert.ok(existsSync(path.join(root, 'data', 'release.json')));
    assert.ok(existsSync(path.join(root, '9.9.9', 'mine.txt')) && existsSync(path.join(root, 'my-build', 'release.json')) && existsSync(path.join(root, 'notes.txt')));
    for (const f of ['unins000.exe', 'unins000.dat', 'ujwalam-start.exe', 'Ujwalam.cmd', 'ujwalam.ico', INSTALL_MARKER]) assert.ok(existsSync(path.join(root, f)), f);
    // Again (a repair, Setup not in a version folder): the last one goes; nothing else changes.
    assert.equal(postInstall({ root }, () => {}), 0);
    assert.deepEqual(versionFolders(root), []);
    assert.ok(existsSync(path.join(root, '9.9.9', 'mine.txt')) && existsSync(path.join(root, PROGRAM_DIR, 'release.json')));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post (D481 review MEDIUM): a version folder is renamed aside before its delete; in use = kept whole; leftovers removed next run', () => {
  const t = tmp('aside');
  try {
    const root = path.join(t, 'Ujwalam');
    fakeVersion(root, '1.0.3');
    fakeProgram(root, '1.0.4');
    // A stopped delete of an earlier run left .setup-old-1.0.2 (no release.json); not this prefix + a version: kept.
    mkdirSync(path.join(root, `${ASIDE_PREFIX}1.0.2`, 'bin'), { recursive: true });
    writeFileSync(path.join(root, `${ASIDE_PREFIX}1.0.2`, 'bin', 'x.dll'), 'x');
    mkdirSync(path.join(root, `${ASIDE_PREFIX}mine`));
    mkdirSync(path.join(root, 'data'));
    assert.deepEqual(asideLeftovers(root), [`${ASIDE_PREFIX}1.0.2`]);
    // In use: every rename is refused (EBUSY) and every file too, so 1.0.3 stays whole with its release.json, still a
    // version folder (D482: the file-by-file delete keeps release.json while anything else is left).
    const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    let waits = 0;
    const l1 = [];
    assert.equal(postInstall({ root }, (s) => l1.push(s), { retry: { tries: 3, waitMs: 1, rename: busy, sleep: () => { waits++; } }, empty: { unlink: busy } }), 0, l1.join('\n'));
    assert.equal(waits, 2, 'retried, then given up');
    assert.ok(existsSync(path.join(root, '1.0.3', 'release.json')) && l1.some((l) => /1\.0\.3 could not be renamed; deleted file by file: freed 0\.0 MiB in 0 files, left/.test(l)), l1.join('\n'));
    assert.deepEqual(versionFolders(root), ['1.0.3']);
    assert.ok(!existsSync(path.join(root, `${ASIDE_PREFIX}1.0.2`)), 'the leftover of an earlier run is removed');
    assert.ok(existsSync(path.join(root, `${ASIDE_PREFIX}mine`)) && existsSync(path.join(root, 'data')));
    // Free again (the next Setup run): renamed aside, then deleted.
    const moves = [];
    const l2 = [];
    assert.equal(postInstall({ root }, (s) => l2.push(s), { retry: { rename: (a, b) => { moves.push([path.basename(a), path.basename(b)]); renameSync(a, b); } } }), 0, l2.join('\n'));
    assert.deepEqual(moves, [['1.0.3', `${ASIDE_PREFIX}1.0.3`]]);
    assert.ok(!existsSync(path.join(root, '1.0.3')) && !existsSync(path.join(root, `${ASIDE_PREFIX}1.0.3`)));
    assert.ok(existsSync(path.join(root, PROGRAM_DIR, 'release.json')) && existsSync(path.join(root, 'data')));
    // A failure other than "in use" is not retried.
    let calls = 0;
    assert.equal(renameRetry('a', 'b', { tries: 5, rename: () => { calls++; throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }, sleep: () => {} }), false);
    assert.equal(calls, 1);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post (D482): a version folder that cannot be renamed (only the folder is open) is deleted file by file, release.json last, links never followed', () => {
  const t = tmp('inplace');
  try {
    const root = path.join(t, 'Ujwalam');
    const outside = path.join(t, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
    fakeVersion(root, '1.0.3');
    mkdirSync(path.join(root, '1.0.3', 'runtime', 'node'), { recursive: true });
    writeFileSync(path.join(root, '1.0.3', 'runtime', 'node', 'node.exe'), Buffer.alloc(3000, 1));
    writeFileSync(path.join(root, '1.0.3', 'ro.txt'), 'read only');
    chmodSync(path.join(root, '1.0.3', 'ro.txt'), 0o444);
    let linked = true;
    try { symlinkSync(outside, path.join(root, '1.0.3', 'link'), 'junction'); } catch { linked = false; }
    fakeProgram(root, '1.0.4');
    mkdirSync(path.join(root, 'data'));
    writeFileSync(path.join(root, 'data', 'keep.json'), '{}');
    const busy = () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
    const order = [];
    const l1 = [];
    const rc = postInstall({ root }, (s) => l1.push(s), { retry: { tries: 2, rename: busy, sleep: () => {} },
      empty: { unlink: (p) => { order.push(path.basename(p)); chmodSync(p, 0o666); unlinkSync(p); } } });
    assert.equal(rc, 0, l1.join('\n'));
    assert.ok(!existsSync(path.join(root, '1.0.3')), 'the whole folder went');
    assert.equal(order.at(-1), 'release.json', 'release.json last');
    assert.ok(l1.some((l) => /removed old version folder 1\.0\.3 file by file .*freed 0\.0 MiB in 3 files/.test(l)), l1.join('\n'));
    assert.equal(readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep me', 'the junction was not followed');
    assert.ok(existsSync(path.join(root, 'data', 'keep.json')) && existsSync(path.join(root, PROGRAM_DIR, 'release.json')) && existsSync(path.join(root, INSTALL_MARKER)));
    if (linked) assert.ok(!order.includes('precious.txt'));

    // One file still in use: everything else goes, release.json stays, so it is still a version folder for next time.
    fakeVersion(root, '1.0.2');
    mkdirSync(path.join(root, '1.0.2', 'bin'), { recursive: true });
    writeFileSync(path.join(root, '1.0.2', 'bin', 'locked.dll'), Buffer.alloc(2048, 2));
    writeFileSync(path.join(root, '1.0.2', 'bin', 'free.dll'), Buffer.alloc(1024, 3));
    const l2 = [];
    postInstall({ root }, (s) => l2.push(s), { retry: { tries: 1, rename: busy }, empty: { unlink: (p) => { if (path.basename(p) === 'locked.dll') busy(); unlinkSync(p); } } });
    assert.ok(existsSync(path.join(root, '1.0.2', 'release.json')) && existsSync(path.join(root, '1.0.2', 'bin', 'locked.dll')));
    assert.ok(!existsSync(path.join(root, '1.0.2', 'bin', 'free.dll')));
    assert.deepEqual(versionFolders(root), ['1.0.2']);
    assert.ok(l2.some((l) => /1\.0\.2 could not be renamed; deleted file by file: freed 0\.0 MiB in 1 files, left 0\.0 MiB in 2 files/.test(l)), l2.join('\n'));

    // emptyInPlace on its own: sizes counted; an empty version folder left behind is removed by the next run.
    const r = emptyInPlace(path.join(root, '1.0.2'));
    assert.deepEqual({ ...r }, { freedBytes: 2048 + Buffer.byteLength(JSON.stringify({ version: '1.0.2' })), freedFiles: 2, leftBytes: 0, leftFiles: 0, dirGone: true });
    mkdirSync(path.join(root, '1.0.1'));
    mkdirSync(path.join(root, '9.9.9'));
    writeFileSync(path.join(root, '9.9.9', 'mine.txt'), 'x');
    assert.deepEqual(emptyVersionFolders(root), ['1.0.1']);
    const l3 = [];
    postInstall({ root }, (s) => l3.push(s));
    assert.ok(!existsSync(path.join(root, '1.0.1')) && l3.some((l) => /removed the empty old version folder 1\.0\.1/.test(l)), l3.join('\n'));
    assert.ok(existsSync(path.join(root, '9.9.9', 'mine.txt')), 'a version-named folder that is not empty and has no release.json stays');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post: refusals and edge cases', () => {
  const t = tmp('post2');
  try {
    const root = path.join(t, 'R');
    mkdirSync(root);
    fakeVersion(root, '1.0.3');
    writeFileSync(path.join(root, 'current.txt'), '1.0.3\n');
    assert.equal(postInstall({ root }, () => {}), 3, 'no program\\release.json: stop');
    assert.ok(existsSync(path.join(root, 'current.txt')) && existsSync(path.join(root, '1.0.3')), 'nothing removed');
    fakeProgram(root, '1.0.4');
    // Overlapping folders are never copied (the old root inside the new one or the other way).
    const lines = [];
    assert.equal(postInstall({ root, 'copy-from': t }, (s) => lines.push(s)), 0);
    assert.ok(lines.some((l) => /overlap/.test(l)));
    assert.ok(!existsSync(path.join(root, 'data')) || !existsSync(path.join(root, 'data', 'R')));
    // Setup run from inside the install folder: no updateFolder.
    const l2 = [];
    postInstall({ root, source: path.join(root, PROGRAM_DIR) }, (s) => l2.push(s));
    assert.ok(l2.some((l) => /inside the install folder/.test(l)));
    // A data\ujwalam.json that is not an object is left alone.
    mkdirSync(path.join(root, 'data'), { recursive: true });
    writeFileSync(path.join(root, 'data', 'ujwalam.json'), '[1]');
    const l3 = [];
    assert.equal(postInstall({ root, source: path.join(t, 'dist') }, (s) => l3.push(s)), 0);
    assert.equal(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8'), '[1]');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post: copyTree copies files only, never follows a link, never leaves a half copy', () => {
  const t = tmp('copy');
  try {
    const src = path.join(t, 'src');
    const outside = path.join(t, 'outside');
    mkdirSync(path.join(src, 'a', 'b'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 's');
    writeFileSync(path.join(src, 'a', 'b', 'f.txt'), 'hello');
    let linked = true;
    try { symlinkSync(outside, path.join(src, 'link'), 'junction'); } catch { linked = false; }
    const n = copyTree(src, path.join(t, 'dest'));
    assert.equal(n.files, 1);
    assert.equal(readFileSync(path.join(t, 'dest', 'a', 'b', 'f.txt'), 'utf8'), 'hello');
    if (linked) {
      assert.equal(n.skipped.length, 1);
      assert.ok(!existsSync(path.join(t, 'dest', 'link')), 'a junction is not followed');
    }
    assert.throws(() => copyTree(src, path.join(t, 'dest')), /exists already/);
    assert.throws(() => copyTree(path.join(t, 'missing'), path.join(t, 'dest2')));
    assert.ok(!existsSync(path.join(t, 'dest2')) && !existsSync(path.join(t, 'dest2.copying')));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('installer build: compiler arguments and the four-number version', () => {
  assert.equal(numVersion('1.0.2'), '1.0.2.0');
  assert.equal(numVersion('0.1.0-alpha.7'), '0.1.0.7');
  assert.throws(() => numVersion('1.0.2+1'));
  const a = isccArgs({ stage: 'C:\\s\\ujw', version: '1.0.4', outDir: 'C:\\out' });
  assert.deepEqual(a.slice(0, 3), ['/Q', '/DAppVersion=1.0.4', '/DNumVersion=1.0.4.0']);
  assert.ok(a.includes('/DOutName=Ujwalam-Setup-1.0.4'));
  assert.ok(!a.some((x) => /VersionDir/.test(x)), 'no version folder (D481)');
  assert.equal(a.at(-1), ISS);
  const b = isccArgs({ stage: 'C:\\s', version: '1.0.4+1', outDir: 'C:\\o', name: 'Ujwalam-Setup-1.0.4+1-test', num: '1.0.4.1' });
  assert.ok(b.includes('/DOutName=Ujwalam-Setup-1.0.4+1-test') && b.includes('/DNumVersion=1.0.4.1') && b.includes('/DAppVersion=1.0.4+1'));
});

test('wizard include (D483): groups from the one group file, plain ASCII Pascal strings, what is new from the changelog', () => {
  const groups = loadGroups(path.resolve('data/install/import-groups.json'));
  const bullet = '- **Choose** what to bring over \u2014 it\u2019s `move` by default.';
  const inc = wizardInclude({ groups, stageBytes: 1234567890, excerpt: `# Ujwalam 1.0.5\n\n### Setup\n${bullet}\n- Two\n- Three\n- Four\n- Five\n` });
  assert.match(inc, /procedure InitGroups;/);
  assert.ok(inc.includes(`SetArrayLength(GroupIds, ${groups.length});`));
  groups.forEach((g, i) => {
    assert.ok(inc.includes(`GroupIds[${i}] := '${g.id}';`), g.id);
    assert.ok(inc.includes(`GroupDefault[${i}] := ${g.default ? 'True' : 'False'};`), g.id);
  });
  assert.ok(inc.includes("StrToInt64('1234567890')"));
  assert.ok(/^[\t\n\r\x20-\x7e]*$/.test(inc), 'ASCII only');
  assert.ok(!inc.includes('- Four'), 'three lines at most');
  assert.deepEqual(whatsNew(`${bullet}\n- b\n- c\n- d\n- e`), ["- Choose what to bring over - it's move by default.", '- b', '- c']);
  assert.deepEqual(whatsNew('nothing'), ['- See "Show what changed" at the end of Setup.']);
  assert.equal(pascalString("it's"), "'it''s'");
  assert.equal(pascalString('x'.repeat(250)), `'${'x'.repeat(200)}' + '${'x'.repeat(50)}'`);
  const c = isccArgs({ stage: 'C:\\s', version: '1.0.5', outDir: 'C:\\o', generated: 'C:\\g\\w.iss', changelog: 'CHANGELOG-1.0.md' });
  assert.deepEqual(c.slice(-3), ['/DGenerated=C:\\g\\w.iss', '/DChangelogName=CHANGELOG-1.0.md', ISS]);
  const t = tmp('chg');
  try {
    writeFileSync(path.join(t, 'CHANGELOG-1.0.md'), 'x');
    writeFileSync(path.join(t, 'release.json'), '{}');
    assert.equal(stageChangelog(t), 'CHANGELOG-1.0.md');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('installer script: per-user, keeps data, never touches the old install, closes a running Ujwalam', () => {
  const iss = readFileSync(ISS, 'utf8');
  // The folder page always shows, prefilled with the previous folder on an update (D482: never auto-skipped).
  assert.ok(!/^DisableDirPage=(auto|yes)$/m.test(iss), 'the folder page is never skipped');
  for (const want of [/^PrivilegesRequired=lowest$/m, /^DefaultDirName=\{localappdata\}\\Programs\\Ujwalam$/m, /^UsePreviousAppDir=yes$/m, /^DisableDirPage=no$/m,
    /^CloseApplications=yes$/m, /^Name: "desktopicon"/m, /Description: "Start Ujwalam now"; Flags: postinstall nowait skipifsilent; Check: PostOk$/m,
    /HasParam\('\/DELETEDATA'\)/]) assert.match(iss, want, String(want));
  // 1.0.1's "Update available" runs a newer setup hidden with --update ...: this installer stops at once with 15.
  assert.match(iss, /function InitializeSetup: Boolean;[\s\S]*?HasParam\('--update'\)[\s\S]*?ExitProcess\(15\)/);
  // data\ is made by the app, so Inno never lists it for removal; only the uninstall code deletes it, when asked. (The
  // wizard's own copies of the program's data/install file are dontcopy entries with no DestDir: D483.)
  const fileLines = iss.slice(iss.indexOf('[Files]'), iss.indexOf('[Icons]')).split(/\r?\n/).filter((l) => l.startsWith('Source:'));
  for (const l of fileLines) assert.ok(/DestDir: "\{app\}(\\program)?"/.test(l) || (/Flags: dontcopy/.test(l) && !/DestDir/.test(l)), `no file goes into data\\: ${l}`);
  assert.ok(!/^Type: filesandordirs; Name: "\{app\}\\data"/m.test(iss));
  // The old root is read only: the script never deletes or writes there.
  for (const l of iss.split(/\r?\n/).filter((x) => /OldRoot/.test(x))) assert.ok(!/DelTree|DeleteFile|SaveString|RenameFile/.test(l), l);
});

test('installer script (D483): customised wizard, data brought over by group, options, uninstall by group', () => {
  const iss = readFileSync(ISS, 'utf8');
  const has = (text) => assert.ok(iss.includes(text), text);
  assert.match(iss, /^WizardStyle=modern dynamic$/m);
  assert.match(iss, /^#include Generated$/m);
  // Earlier installs page: the three choices, and an import an earlier Setup stopped is offered to be finished.
  for (const t of ["'Update this install'", "'Install a fresh copy in another folder'", "'Repair this install'", "'Add a folder...'", 'Finish bringing the data over']) has(t);
  // What to bring over: Move by default, Copy with the space it needs; groups from the one group file; keys untouched.
  has("MoveBtn.Caption := 'Move (fast, needs no extra space)';");
  assert.match(iss, /MoveBtn\.Checked := True;/);
  has("'Copy (needs ' + SizeText(TickedBytes) + ' free)'");
  has('Setup does not touch them');
  // The wizard measures with the program's own script and group file, unpacked first (dontcopy, before the program).
  const files = iss.slice(iss.indexOf('[Files]'), iss.indexOf('[Icons]')).split(/\r?\n/).filter((l) => l.startsWith('Source:'));
  assert.deepEqual(files.slice(0, 3).map((l) => /Flags: dontcopy/.test(l)), [true, true, true]);
  for (const f of ['node.exe', 'import-groups.mjs', 'import-groups.json']) has(`ExtractTemporaryFile('${f}')`);
  // The after-install step gets the choices; the space check blocks Next on the Ready page.
  has("' --import-from ' + AddQuotes(ImpFrom) + ' --mode ' + ImpMode + ' --groups ' + AddQuotes(ImpGroups)");
  has("Params := Params + ' --resume'");
  assert.match(iss, /CurPageID = wpReady then[\s\S]{0,120}NeededBytes > Free/);
  // Silent runs: command-line switches only, the studio's update (/NOCOPY) brings nothing over.
  for (const p of ["ParamValue('IMPORTFROM')", "ParamValue('IMPORT')", "ParamValue('GROUPS')", "HasParam('/NOCOPY')", "HasParam('/STARTUP')", "ParamValue('DELETEGROUPS')"]) has(p);
  // Options: Start menu and start-with-Windows (per-user Run key), off by default. Review M6: no uninsdeletevalue (it
  // would also remove the entry when it starts another copy); the uninstall removes it in code only when it starts
  // this copy, and puts back the Settings > Apps entry and shortcuts of another copy Windows lists.
  assert.match(iss, /^Name: "startup"; .*Flags: unchecked$/m);
  assert.match(iss, /^Root: HKCU; Subkey: "Software\\Microsoft\\Windows\\CurrentVersion\\Run"; .*ValueData: [^;]+; Check: WantStartup$/m);
  assert.ok(!iss.split(/\r?\n/).some((l) => l.startsWith('Root:') && /uninsdeletevalue/.test(l)), 'no uninsdeletevalue');
  has("(Pos(Lowercase('\"' + App + '\\'), Lowercase(Run)) = 1)");
  assert.match(iss, /CurUninstallStep = usUninstall then[\s\S]*KeepOtherCopy\(App\);[\s\S]*CurUninstallStep = usPostUninstall then\s+begin\s+RestoreOtherCopy;/);
  has('(not SamePath(Loc, App))');
  // Review HIGH 1: a silent run never uses the earlier installs page: /DIR= wins.
  has('Result := WizardSilent or ((FoundCount = 0) and (PendingRoot = \'\'))');
  has('if (CurPageID = InstallsPage.ID) and (not WizardSilent) then');
  // Review M3: Setup starts Ujwalam only after a good after-install step with no half-done move.
  const run = iss.slice(iss.indexOf('[Run]'), iss.indexOf('[UninstallDelete]')).split(/\r?\n/).filter((l) => l.startsWith('Filename: "{app}\\ujwalam-start.exe"'));
  assert.equal(run.length, 1);
  assert.ok(/Flags: postinstall nowait skipifsilent; Check: PostOk$/.test(run[0]), run.join('\n'));
  has("Result := (PostRc = 0) and (not FileExists(ExpandConstant('{app}\\') + Journal));");
  has("if WizardSilent and HasParam('/STARTAFTER') and PostOk then");
  // Review LOW b: a silent run finishes a half-done move only with /RESUME. LOW a: a silent import is space-checked.
  has("ResumeWanted := FileExists(App + '\\' + Journal) and HasParam('/RESUME')");
  assert.match(iss, /if WizardSilent and ImportWanted then\s+Result := SilentSpaceProblem\(App\);/);
  // Review HIGH 2: the What to bring over page says what a ticked group brings from an unticked one.
  has("Field(Lines[I], 1) = 'pull'");
  has('because your queued posts use files in them');
  // Finish page.
  for (const d of ['"Open the install log"', '"Show what changed"']) has(`Description: ${d}`);
  // Uninstall: keep everything by default; chosen groups removed by the program's script, only inside data\.
  has("UKeep.Caption := 'Keep all my data (recommended)';");
  assert.match(iss, /UKeep\.Checked := True;/);
  has("' remove --data ' + AddQuotes(App + '\\data')");
});

test('inno-post (review M2): the update folder is set only to a build folder that names the running setup and its checksum', () => {
  const t = tmp('m2');
  try {
    const root = path.join(t, 'R');
    fakeProgram(root, '1.0.2');
    // Downloads: a setup with a .sha256 but no build marker. updateFolder stays as it was.
    const dl = path.join(t, 'Downloads');
    mkdirSync(dl);
    writeFileSync(path.join(dl, 'Ujwalam-Setup-1.0.2.exe'), 'setup');
    writeFileSync(path.join(dl, 'Ujwalam-Setup-1.0.2.exe.sha256'), `${sha('setup')}  Ujwalam-Setup-1.0.2.exe\n`);
    mkdirSync(path.join(root, 'data'));
    writeFileSync(path.join(root, 'data', 'ujwalam.json'), JSON.stringify({ updateFolder: 'C:\\AI\\build\\out\\dist' }));
    const lines = [];
    assert.equal(postInstall({ root, source: dl, setup: path.join(dl, 'Ujwalam-Setup-1.0.2.exe') }, (s) => lines.push(s)), 0);
    assert.equal(JSON.parse(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8')).updateFolder, 'C:\\AI\\build\\out\\dist');
    assert.ok(lines.some((l) => /updateFolder not changed: no ujwalam-build\.json/.test(l)), lines.join('\n'));
    // The marker names another file, or the same name with another checksum, or the setup is elsewhere: refused.
    writeFileSync(path.join(dl, BUILD_MARKER), JSON.stringify({ setups: { 'Ujwalam-Setup-1.0.2.exe': sha('other') } }));
    assert.match(notBuildFolder(dl, path.join(dl, 'Ujwalam-Setup-1.0.2.exe')), /checksum differs/);
    writeFileSync(path.join(dl, BUILD_MARKER), JSON.stringify({ setups: { 'Ujwalam-Setup-9.9.9.exe': sha('setup') } }));
    assert.match(notBuildFolder(dl, path.join(dl, 'Ujwalam-Setup-1.0.2.exe')), /not a build folder/);
    assert.match(notBuildFolder(dl, path.join(t, 'Ujwalam-Setup-1.0.2.exe')), /not in that folder/);
    assert.match(notBuildFolder(dl, undefined), /did not name/);
    // A real build folder: the marker the build writes (only setups with a valid .sha256 are listed).
    writeFileSync(path.join(dl, 'Ujwalam-Setup-0.9.0.exe'), 'no checksum');
    const m = writeBuildMarker(dl);
    assert.deepEqual(m.setups, { 'Ujwalam-Setup-1.0.2.exe': sha('setup') });
    assert.equal(notBuildFolder(dl, path.join(dl, 'Ujwalam-Setup-1.0.2.exe')), null);
    assert.equal(postInstall({ root, source: dl, setup: path.join(dl, 'Ujwalam-Setup-1.0.2.exe') }, () => {}), 0);
    assert.equal(JSON.parse(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8')).updateFolder, dl);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('resolver (review LOW 3): the install folder is read as UTF-8, so a folder name outside the console code page survives', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const p = 'C:\\Müller Ščř 日本\\Ujwalam';
  // The same output line regScript prints, through the same PowerShell call and decoding (no registry is read).
  const out = runPowerShell(`[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $v = '${p}'; [Console]::Out.Write('    InstallLocation    REG_SZ    ' + $v + [char]10)`);
  assert.equal(parseRegInstallLocation(out), p);
  assert.match(regScript(), /OutputEncoding = \[Text\.UTF8Encoding\]/);
  assert.ok(regScript().includes(`Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}_is1`));
  // A key that does not exist: null, no throw.
  assert.equal(registeredRoot({ query: () => runPowerShell(regScript('HKCU\\Software\\UjwalamTestNoSuchKey-7f3a')) }), null);
});

test('D540 M1 review round 3: PowerShell runs by its System32 path, never from PATH; no valid path: null', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const calls = [];
  const spawnSyncFn = (exe, args, o) => { calls.push({ exe, o }); return { status: 0, stdout: 'x' }; };
  assert.equal(runPowerShell('1', { spawnSyncFn }), 'x');
  assert.equal(calls[0].exe.toLowerCase(), path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase());
  assert.equal(calls[0].o.windowsHide, true);
  assert.equal(runPowerShell('1', { spawnSyncFn, exe: () => { throw new Error('no SystemRoot'); } }), null);
  assert.equal(calls.length, 1, 'nothing runs without a valid path');
  assert.throws(() => systemPowerShell({ SystemRoot: 'Windows' }), /local absolute path/);
  assert.throws(() => systemPowerShell({ SystemRoot: 'C:\\Windows', windir: 'D:\\Other' }), /disagree/);
  assert.throws(() => systemPowerShell({ SystemRoot: '\\\\server\\share' }), /local absolute path/);
});

test('installer script (review M1, LOW 1, LOW 2, LOW 7): no tree kill, never itself or its parents, old root always refused, links never followed', () => {
  const iss = readFileSync(ISS, 'utf8');
  assert.ok(!/taskkill[^\r\n]*\/T/.test(iss), 'no taskkill /T');
  assert.match(iss, /'\/F \/PID '/);
  assert.match(iss, /GetCurrentProcessId/);
  assert.match(iss, /SELECT ProcessId, ParentProcessId, ExecutablePath, CreationDate FROM Win32_Process/);
  // The old root is refused whatever it holds (no OldInstallFound condition in front).
  assert.match(iss, /^\s*if SamePath\(Dir, OldRoot\) or IsInside\(Dir, OldRoot\) then$/m);
  assert.match(iss, /HoldsUjwalam\(Dir\) and \(not OurInstallAt\(Dir\)\)/);
  assert.match(iss, /function HoldsUjwalam[\s\S]{0,200}FileExists\(AddBackslash\(Dir\) \+ Marker\) or FileExists\(AddBackslash\(Dir\) \+ 'current\.txt'\)/);
  assert.match(iss, /if Pids = '\?' then[\s\S]{0,80}Setup cannot tell whether/);
  assert.ok(!/DelTree\(/.test(iss), 'DeleteTreeNoLinks instead of DelTree');
  assert.match(iss, /DeleteTreeNoLinks\(App \+ '\\data'\)/);
  assert.match(iss, /' --setup ' \+ AddQuotes\(ExpandConstant\('\{srcexe\}'\)\)/);
});

test('installer script (D481): one folder, updated in place; only its own names in the install folder; data never removed by the program steps', () => {
  const iss = readFileSync(ISS, 'utf8');
  const has = (text) => assert.ok(iss.includes(text), text);
  assert.ok(!/VersionDir/.test(iss), 'no version folders');
  has('Source: "{#Stage}\\*"; DestDir: "{app}\\program"; Flags: ignoreversion recursesubdirs createallsubdirs');
  // The names Setup owns in the install folder (constants; the checks below hold the code to them).
  has(`ProgramDir = '${PROGRAM_DIR}';`);
  has("AsideDir = '.setup-old-program';");
  has(`Marker = '${INSTALL_MARKER}';`);
  // In place: the old program folder is moved aside after Ujwalam is closed, deleted once the new one is in, put back
  // when the install does not finish.
  assert.match(iss, /function PrepareToInstall[\s\S]*?EnsureClosed\(App, 'Ujwalam'\)[\s\S]*?SetProgramAside\(App\)[\s\S]*?end;/);
  has('RenameFile(Prog, Aside)');
  assert.match(iss, /procedure CurStepChanged[\s\S]*?FilesDone := True;[\s\S]*?DeleteTreeNoLinks\(App \+ '\\' \+ AsideDir\)/);
  // Review LOW: the marker is a [Files] entry (a write failure fails the install), the last one, after the program.
  const files = iss.slice(iss.indexOf('[Files]'), iss.indexOf('[Icons]')).trim().split('\n').filter((l) => l.startsWith('Source:'));
  assert.equal(files.at(-1), `Source: "{#SourcePath}one-folder-marker.json"; DestDir: "{app}"; DestName: "${INSTALL_MARKER}"; Flags: ignoreversion`);
  assert.deepEqual(JSON.parse(readFileSync(path.join(path.dirname(ISS), 'one-folder-marker.json'), 'utf8')), { layout: 'single-folder', program: PROGRAM_DIR });
  assert.ok(!/SaveStringToFile\(App \+ '\\' \+ Marker/.test(iss), 'no marker written by code');
  // Review HIGH: Setup leaves any inherited working folder before it renames program\.
  assert.match(iss, /function PrepareToInstall[\s\S]*?SetCurrentDir\(ExpandConstant\('\{tmp\}'\)\)[\s\S]*?SetProgramAside\(App\)/);
  // Review LOW: the folder moved aside gets a stamp (its age in Settings > Storage); the stamp goes on a restore.
  has(`AsidePrefix = '${ASIDE_PREFIX}';`);
  has("AsideStamp = '.setup-moved-aside.txt';");
  assert.match(iss, /if RenameFile\(Prog, Aside\) then[\s\S]{0,200}SaveStringToFile\(Aside \+ '\\' \+ AsideStamp/);
  assert.match(iss, /if RenameFile\(Aside, Prog\) then[\s\S]{0,40}DeleteFile\(Prog \+ '\\' \+ AsideStamp\)/);
  // D540 M1 review 9: DeinitializeSetup puts the program folder back, then starts a closed posting monitor again.
  assert.match(iss, /procedure PutProgramBack;[\s\S]*?if \(not AsideMade\) or FilesDone then[\s\S]*?RenameFile\(Aside, Prog\)/);
  assert.match(iss, /procedure DeinitializeSetup;\s*begin\s*PutProgramBack;\s*RestartPostingMonitor;\s*end;/);
  assert.match(iss, /procedure RestartPostingMonitor;[\s\S]*?if \(not PostingClosed\) or \(not PostingOn\) or FilesDone/);
  // 2026-12-17: the monitor starts after the after-install step has set PostRc (a [Run] entry checked it while it was
  // still -1, so an update never started it), and only when the step ended well with no data move half done.
  const run = iss.slice(iss.indexOf('[Run]'), iss.indexOf('[UninstallDelete]'));
  assert.ok(!run.includes('{#PostingExe}'), 'no [Run] entry for the posting monitor');
  assert.match(iss, /procedure CurStepChanged[\s\S]*?PostRc := Rc;[\s\S]*?StartPostingMonitor\(App\);[\s\S]*?\nend;/);
  assert.match(iss, /procedure StartPostingMonitor\(App: String\);[\s\S]*?if \(not PostingOn\) or \(PostRc <> 0\) or FileExists\(App \+ '\\' \+ Journal\) then/);
  // ExecAsOriginalUser can raise: every start is wrapped, so a good install never ends in a runtime error. The restart
  // after a cancelled install uses it too (same user as Setup started with).
  assert.match(iss, /function StartOwnProgram\([\s\S]*?try\s+Result := ExecAsOriginalUser\([\s\S]*?except\s+Log\(/);
  assert.equal((iss.match(/ExecAsOriginalUser\(/g) || []).length, 1, 'only StartOwnProgram calls ExecAsOriginalUser');
  assert.match(iss, /procedure RestartPostingMonitor;[\s\S]*?StartOwnProgram\(PostingApp \+ '\\' \+ PostingExe/);
  // General rule: a [Run] entry without postinstall runs before ssPostInstall, so its Check must not read PostRc.
  const runLines = run.split(/\r?\n/).filter((l) => l.startsWith('Filename:'));
  const funcBody = (name) => (iss.match(new RegExp(`function ${name}\\b[^;]*;[\\s\\S]*?\\nend;`)) || [''])[0];
  for (const l of runLines) {
    if (/Flags:[^;]*\bpostinstall\b/.test(l)) continue;
    const check = (l.match(/Check: (\w+)/) || [])[1];
    if (!check) continue;
    const body = funcBody(check);
    assert.ok(body, `Check function ${check} found`);
    assert.ok(!/PostRc|PostOk/.test(body), `[Run] entry without postinstall reads PostRc: ${l}`);
  }
  // Silent /STARTAFTER starts the studio from CurStepChanged, after PostRc is set.
  assert.match(iss, /procedure CurStepChanged[\s\S]*?PostRc := Rc;[\s\S]*?if WizardSilent and HasParam\('\/STARTAFTER'\) and PostOk then\s+StartOwnProgram\(App \+ '\\ujwalam-start\.exe', '--live --allow-devices'/);
  assert.ok(iss.indexOf('function PostOk:') < iss.indexOf('procedure CurStepChanged'), 'PostOk is declared before use');
  // No wildcard delete in the install folder: [UninstallDelete] names single files; no filesandordirs at all.
  const ud = iss.slice(iss.indexOf('[UninstallDelete]'), iss.indexOf('[Code]'));
  assert.ok(!/filesandordirs|\*/.test(ud), ud);
  assert.ok(ud.includes(`Type: files; Name: "{app}\\${INSTALL_MARKER}"`), ud);
  // Every DeleteTreeNoLinks call names the program folder, the copy aside, a release.json folder that is not data
  // (uninstall), a path inside the tree it walks, or data (only when the user said so).
  const calls = iss.split('\n').filter((l) => l.includes('DeleteTreeNoLinks(') && !l.includes('procedure DeleteTreeNoLinks'));
  assert.ok(calls.length >= 6, calls.join('\n'));
  for (const c of calls) assert.match(c, /ProgramDir\)|AsideDir\)|\(Aside\)|\(Prog\)|\(P\)|F\.Name\)|'\\data'\)/, c);
  assert.match(iss, /if DeleteData then\s+DeleteTreeNoLinks\(App \+ '\\data'\)/);
  has("(CompareText(F.Name, 'data') <> 0) and (FileExists(App + '\\' + F.Name + '\\release.json') or (CompareText(Copy(F.Name, 1, Length(AsidePrefix)), AsidePrefix) = 0))");
  // A folder an uninstall left with only the kept settings can be installed into again.
  has('function FolderIsEmptyOrKeptData');
});
