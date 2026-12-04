// SPDX-License-Identifier: GPL-3.0-or-later
// The install folder the user picks in the Inno Setup installer (2026-12-04): the JS resolver
// (services/common/install-root.mjs), the tools that find the user's running studio by path (live-check, CI guard,
// soak guard), the installer's after-install step (tools/package/inno-post.mjs) and the compiler arguments
// (tools/package/inno-setup.mjs). No registry, process list or real install is touched: every outside read is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { APP_ID, INSTALL_MARKER, PROGRAM_DIR, UNINSTALL_KEY, dataRootFor, installRootOf, installRoots, layoutOf, legacyRoot, parseRegInstallLocation, regScript, registeredRoot, rootOf, runPowerShell } from '../services/common/install-root.mjs';
import { installedSpec } from '../tools/package/run-installed.mjs';
import { hostsFromLines } from '../tools/live-check.mjs';
import { processesUnder } from '../tools/ci.mjs';
import { busyPs } from '../tools/soak/live-soak.mjs';
import { BUILD_MARKER, copyTree, notBuildFolder, parseArgs, postInstall, repointConfig, repointDataFiles, versionFolders } from '../tools/package/inno-post.mjs';
import { ISS, isccArgs, numVersion, writeBuildMarker } from '../tools/package/inno-setup.mjs';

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
  assert.deepEqual(parseArgs(['--root', 'C:\\R', '--version', '1.0.2']), { root: 'C:\\R', version: '1.0.2' });
  assert.throws(() => parseArgs(['--root', 'C:\\R']), /needed/);
  assert.throws(() => parseArgs(['--root', 'C:\\R', '--version', '1.0.2+1']), /not a version/);
  assert.throws(() => parseArgs(['--root', 'C:\\R', '--version', '1.0.2', '--evil', 'x']), /bad argument/);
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

test('inno-post: first install with settings copied; old folder only read; then an upgrade keeps data and the previous version', () => {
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
    fakeVersion(root, '1.0.2');
    const lines = [];
    // Setup ran from a build folder (ujwalam-build.json names this exe with its checksum): that folder is the update folder.
    const dist = path.join(t, 'dist');
    mkdirSync(dist);
    writeFileSync(path.join(dist, 'Ujwalam-Setup-1.0.2.exe'), 'setup');
    writeFileSync(path.join(dist, 'Ujwalam-Setup-1.0.2.exe.sha256'), `${sha('setup')}  Ujwalam-Setup-1.0.2.exe\n`);
    writeBuildMarker(dist);
    assert.equal(postInstall({ root, version: '1.0.2', source: dist, setup: path.join(dist, 'Ujwalam-Setup-1.0.2.exe'), 'copy-from': old }, (s) => lines.push(s)), 0, lines.join('\n'));
    assert.equal(readFileSync(path.join(root, 'current.txt'), 'utf8'), '1.0.2\n');
    assert.ok(!existsSync(path.join(root, 'previous.txt')));
    assert.equal(readFileSync(path.join(root, 'data', 'core', 'flags.local.json'), 'utf8'), '{"a":1}');
    const cfg = JSON.parse(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8'));
    assert.deepEqual(cfg, { profile: path.join(root, 'data', 'profile.local.json'), clipRoot: 'D:\\clips', updateFolder: path.join(t, 'dist') });
    assert.equal(snapshot(), before, 'the old data folder is unchanged');
    assert.ok(existsSync(path.join(old, '1.0.1', 'release.json')) && readFileSync(path.join(old, 'current.txt'), 'utf8') === '1.0.1\r\n');
    assert.ok(!existsSync(path.join(root, 'data.copying')));

    // Upgrade into the same folder: data kept (never copied over again), previous kept, older pruned.
    writeFileSync(path.join(root, 'data', 'core', 'flags.local.json'), '{"a":2}');
    fakeVersion(root, '1.0.3');
    assert.equal(postInstall({ root, version: '1.0.3', 'copy-from': old }, (s) => lines.push(s)), 0);
    assert.equal(readFileSync(path.join(root, 'data', 'core', 'flags.local.json'), 'utf8'), '{"a":2}', 'existing data is never replaced');
    assert.ok(lines.some((l) => /exists already/.test(l)));
    assert.equal(readFileSync(path.join(root, 'previous.txt'), 'utf8'), '1.0.2\n');
    fakeVersion(root, '1.0.4');
    assert.equal(postInstall({ root, version: '1.0.4' }, (s) => lines.push(s)), 0);
    assert.deepEqual(versionFolders(root).sort(), ['1.0.3', '1.0.4']);
    assert.equal(readFileSync(path.join(root, 'data', 'ujwalam.json'), 'utf8').includes('updateFolder'), true, 'kept from the first install');

    // A reinstall of the same version (repair): previous stays as it was.
    assert.equal(postInstall({ root, version: '1.0.4' }, () => {}), 0);
    assert.equal(readFileSync(path.join(root, 'previous.txt'), 'utf8'), '1.0.3\n');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('inno-post: refusals and edge cases', () => {
  const t = tmp('post2');
  try {
    const root = path.join(t, 'R');
    mkdirSync(root);
    assert.equal(postInstall({ root, version: '1.0.2' }, () => {}), 3, 'no release.json: stop');
    assert.ok(!existsSync(path.join(root, 'current.txt')));
    fakeVersion(root, '1.0.2');
    // Overlapping folders are never copied (the old root inside the new one or the other way).
    const lines = [];
    assert.equal(postInstall({ root, version: '1.0.2', 'copy-from': t }, (s) => lines.push(s)), 0);
    assert.ok(lines.some((l) => /overlap/.test(l)));
    assert.ok(!existsSync(path.join(root, 'data')) || !existsSync(path.join(root, 'data', 'R')));
    // Setup run from inside the install folder: no updateFolder.
    const l2 = [];
    postInstall({ root, version: '1.0.2', source: path.join(root, '1.0.2') }, (s) => l2.push(s));
    assert.ok(l2.some((l) => /inside the install folder/.test(l)));
    // A data\ujwalam.json that is not an object is left alone.
    mkdirSync(path.join(root, 'data'), { recursive: true });
    writeFileSync(path.join(root, 'data', 'ujwalam.json'), '[1]');
    const l3 = [];
    assert.equal(postInstall({ root, version: '1.0.2', source: path.join(t, 'dist') }, (s) => l3.push(s)), 0);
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
  const a = isccArgs({ stage: 'C:\\s\\ujw', version: '1.0.2', outDir: 'C:\\out' });
  assert.deepEqual(a.slice(0, 4), ['/Q', '/DAppVersion=1.0.2', '/DVersionDir=1.0.2', '/DNumVersion=1.0.2.0']);
  assert.ok(a.includes('/DOutName=Ujwalam-Setup-1.0.2'));
  assert.equal(a.at(-1), ISS);
  const b = isccArgs({ stage: 'C:\\s', version: '1.0.2', outDir: 'C:\\o', name: 'Ujwalam-Setup-1.0.2+1-test', num: '1.0.2.1' });
  assert.ok(b.includes('/DOutName=Ujwalam-Setup-1.0.2+1-test') && b.includes('/DNumVersion=1.0.2.1') && b.includes('/DVersionDir=1.0.2'));
});

test('installer script: per-user, keeps data, never touches the old install, closes a running Ujwalam', () => {
  const iss = readFileSync(ISS, 'utf8');
  for (const want of [/^PrivilegesRequired=lowest$/m, /^DefaultDirName=\{localappdata\}\\Programs\\Ujwalam$/m, /^UsePreviousAppDir=yes$/m,
    /^CloseApplications=yes$/m, /'Copy my settings from the old install'/, /^Name: "desktopicon"/m, /Description: "Start Ujwalam"; Flags: postinstall nowait skipifsilent/,
    /HasParam\('\/DELETEDATA'\)/, /MB_DEFBUTTON1\) = IDNO/]) assert.match(iss, want, String(want));
  // 1.0.1's "Update available" runs a newer setup hidden with --update ...: this installer stops at once with 15.
  assert.match(iss, /function InitializeSetup: Boolean;[\s\S]*?HasParam\('--update'\)[\s\S]*?ExitProcess\(15\)/);
  // data\ is made by the app, so Inno never lists it for removal; only the uninstall code deletes it, when asked.
  assert.ok(!/\[Files\][^[]*\\data/.test(iss), 'no file goes into data\\');
  assert.ok(!/^Type: filesandordirs; Name: "\{app\}\\data"/m.test(iss));
  // The old root is read only: the script never deletes or writes there.
  for (const l of iss.split(/\r?\n/).filter((x) => /OldRoot/.test(x))) assert.ok(!/DelTree|DeleteFile|SaveString|RenameFile/.test(l), l);
});

test('inno-post (review M2): the update folder is set only to a build folder that names the running setup and its checksum', () => {
  const t = tmp('m2');
  try {
    const root = path.join(t, 'R');
    fakeVersion(root, '1.0.2');
    // Downloads: a setup with a .sha256 but no build marker. updateFolder stays as it was.
    const dl = path.join(t, 'Downloads');
    mkdirSync(dl);
    writeFileSync(path.join(dl, 'Ujwalam-Setup-1.0.2.exe'), 'setup');
    writeFileSync(path.join(dl, 'Ujwalam-Setup-1.0.2.exe.sha256'), `${sha('setup')}  Ujwalam-Setup-1.0.2.exe\n`);
    mkdirSync(path.join(root, 'data'));
    writeFileSync(path.join(root, 'data', 'ujwalam.json'), JSON.stringify({ updateFolder: 'C:\\AI\\build\\out\\dist' }));
    const lines = [];
    assert.equal(postInstall({ root, version: '1.0.2', source: dl, setup: path.join(dl, 'Ujwalam-Setup-1.0.2.exe') }, (s) => lines.push(s)), 0);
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
    assert.equal(postInstall({ root, version: '1.0.2', source: dl, setup: path.join(dl, 'Ujwalam-Setup-1.0.2.exe') }, () => {}), 0);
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

test('installer script (review M1, LOW 1, LOW 2, LOW 7): no tree kill, never itself or its parents, old root always refused, links never followed', () => {
  const iss = readFileSync(ISS, 'utf8');
  assert.ok(!/taskkill[^\r\n]*\/T/.test(iss), 'no taskkill /T');
  assert.match(iss, /'\/F \/PID '/);
  assert.match(iss, /GetCurrentProcessId/);
  assert.match(iss, /SELECT ProcessId, ParentProcessId, ExecutablePath, CreationDate FROM Win32_Process/);
  // The old root is refused whatever it holds (no OldInstallFound condition in front).
  assert.match(iss, /^\s*if SamePath\(Dir, OldRoot\) or IsInside\(Dir, OldRoot\) then$/m);
  assert.match(iss, /FileExists\(AddBackslash\(Dir\) \+ 'current\.txt'\) and \(not OurInstallAt\(Dir\)\)/);
  assert.match(iss, /if Pids = '\?' then[\s\S]{0,80}Setup cannot tell whether/);
  assert.ok(!/DelTree\(/.test(iss), 'DeleteTreeNoLinks instead of DelTree');
  assert.match(iss, /DeleteTreeNoLinks\(App \+ '\\data'\)/);
  assert.match(iss, /' --setup ' \+ AddQuotes\(ExpandConstant\('\{srcexe\}'\)\)/);
});