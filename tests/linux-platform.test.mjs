// SPDX-License-Identifier: GPL-3.0-or-later
// Linux port (D529): the platform choices in the Node code, checked on any OS by passing the platform in. Nothing
// here starts a real program: spawns are faked, the process list reads a temp folder laid out like /proc.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRuntime, hostExeName } from '../app/host/lib/config.mjs';
import { pythonCandidates } from '../services/common/worker-python.mjs';
import { SECRET_TOOL, LINUX_CHILD_ENV_KEYS, secretToolArgs } from '../services/event-core/streamerbot/credential.mjs';
import { linuxProcessNames } from '../services/studio-ui/readiness.mjs';
import { tarExe } from '../services/studio-ui/downloads.mjs';
import { clipboardCopy } from '../services/posting/youtube-posts.mjs';
import { pythonIn } from '../services/studio-ui/record-clips.mjs';
import { faceSpec } from '../services/studio-ui/launch.mjs';
import { installPlugin } from '../services/plugins/index.mjs';
import { installedSpec } from '../tools/package/run-installed.mjs';
import { isElf64, linuxReadme, pkgverOf } from '../tools/package/stage-linux.mjs';
import { windowsSource } from './helpers/win-source.mjs';

test('host exe name and default OBS runtime per platform', () => {
  assert.equal(hostExeName('win32'), 'ujwalam-host.exe');
  assert.equal(hostExeName('linux'), 'ujwalam-host');
  assert.equal(defaultRuntime('win32'), undefined); // Windows still needs a vendored runtime
  assert.equal(defaultRuntime('linux'), '/usr'); // the Arch obs-studio package
});

test('worker Python: Windows keeps its order, Linux only a CPU .venv', () => {
  assert.deepEqual(pythonCandidates('win32').map(([p, gpu]) => [p.join('/'), gpu]), [
    ['.venv-gpu/Scripts/python.exe', true], ['.venv/Scripts/python.exe', false], ['runtime/python/python.exe', true]]);
  assert.deepEqual(pythonCandidates('linux'), [[['.venv', 'bin', 'python'], false]]);
  const root = path.join(os.tmpdir(), 'ujw-root');
  const want = path.join(root, '.venv', 'bin', 'python');
  assert.deepEqual(pythonIn(root, (p) => p === want, 'linux'), { exe: want, gpu: false });
  assert.equal(pythonIn(root, (p) => p.endsWith('python.exe'), 'linux'), null); // a Windows venv is never used on Linux
});

test('keyring: secret-tool argv carries the attributes the host reads, never the secret', () => {
  assert.equal(SECRET_TOOL, '/usr/bin/secret-tool');
  assert.deepEqual(secretToolArgs('get', 'Ujwalam/stream/yt-h'), ['lookup', 'app', 'ujwalam', 'target', 'Ujwalam/stream/yt-h']);
  assert.deepEqual(secretToolArgs('set', 'Ujwalam/stream/yt-h'), ['store', '--label=Ujwalam credential (Ujwalam/stream/yt-h)', 'app', 'ujwalam', 'target', 'Ujwalam/stream/yt-h']);
  assert.deepEqual(secretToolArgs('del', 'Ujwalam/stream/yt-h'), ['clear', 'app', 'ujwalam', 'target', 'Ujwalam/stream/yt-h']);
  assert.throws(() => secretToolArgs('dump', 'Ujwalam/x'), /bad-op/);
  // only what secret-tool needs to reach the session keyring; no app tokens
  assert.deepEqual([...LINUX_CHILD_ENV_KEYS].sort(), ['DBUS_SESSION_BUS_ADDRESS', 'HOME', 'LANG', 'PATH', 'XDG_RUNTIME_DIR']);
});

test('process names from a /proc layout: argv[0] base name (Wine keeps name.exe), else comm', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-proc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proc = (pid, cmdline, comm) => {
    mkdirSync(path.join(dir, pid));
    if (cmdline !== null) writeFileSync(path.join(dir, pid, 'cmdline'), cmdline);
    writeFileSync(path.join(dir, pid, 'comm'), comm);
  };
  proc('1', '/usr/lib/systemd/systemd\0--user\0', 'systemd\n');
  proc('42', 'C:\\Program Files\\Streamer.bot\\Streamer.Bot.exe\0', 'Streamer.Bot.exe\n');
  proc('77', '', 'kworker/0:1\n'); // kernel threads have an empty cmdline
  mkdirSync(path.join(dir, 'self')); // not a pid
  assert.deepEqual(linuxProcessNames(dir).sort(), ['kworker/0:1', 'streamer.bot.exe', 'systemd']);
  assert.deepEqual(linuxProcessNames(path.join(dir, 'missing')), []);
});

test('zip unpack tool and clipboard per platform', async () => {
  assert.equal(tarExe({ SystemRoot: 'C:\\Windows' }, 'win32'), path.join('C:\\Windows', 'System32', 'tar.exe'));
  assert.equal(tarExe({}, 'linux'), '/usr/bin/bsdtar');
  const calls = [];
  const fakeSpawn = (cmd, argv) => {
    const p = new EventEmitter();
    const chunks = [];
    p.stdin = { end: (b) => { chunks.push(b); queueMicrotask(() => p.emit('close', 0)); } };
    calls.push({ cmd, argv, chunks });
    return p;
  };
  await clipboardCopy('héllo', fakeSpawn, 'linux');
  assert.equal(calls[0].cmd, '/usr/bin/wl-copy');
  assert.deepEqual(calls[0].argv, []); // text on stdin, never on the command line
  assert.equal(calls[0].chunks[0].toString('utf8'), 'héllo');
  await clipboardCopy('x', fakeSpawn, 'win32');
  assert.equal(calls[1].cmd, 'clip.exe');
});

test('face worker and plugin installs say plainly they are not on Linux', async () => {
  const r = faceSpec({ dataDir: os.tmpdir(), exists: () => true, platform: 'linux' });
  assert.equal(r.spec, null);
  assert.match(r.reason, /not available on Linux/);
  await assert.rejects(installPlugin({ id: 'x' }, { root: os.tmpdir(), workDir: os.tmpdir(), platform: 'linux' }), (e) => e.code === 'not-on-this-system' && /package manager/.test(e.message));
});

test('installed run on Linux: system libobs and bin/ujwalam-host', () => {
  const install = path.join(os.tmpdir(), 'opt-ujwalam');
  const dataRoot = path.join(os.tmpdir(), 'home-share-ujwalam');
  const lin = installedSpec({ install, dataRoot, platform: 'linux' });
  assert.equal(lin.env.UJWALAM_OBS_RUNTIME, '/usr');
  assert.equal(lin.env.UJWALAM_HOST_EXE, path.join(install, 'bin', 'ujwalam-host'));
  const win = installedSpec({ install, dataRoot, platform: 'win32' });
  assert.equal(win.env.UJWALAM_OBS_RUNTIME, path.join(install, 'obs'));
  assert.equal(win.env.UJWALAM_HOST_EXE, path.join(install, 'bin', 'ujwalam-host.exe'));
});

test('package staging helpers: ELF check, pacman version, README', () => {
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(0x3e, 18);
  assert.equal(isElf64(elf), true);
  assert.equal(isElf64(Buffer.from('MZ\x90\x00')), false); // a Windows exe
  const arm = Buffer.from(elf);
  arm.writeUInt16LE(0xb7, 18);
  assert.equal(isElf64(arm), false);
  assert.equal(pkgverOf('1.0.23'), '1.0.23');
  assert.equal(pkgverOf('1.0.0-alpha.5'), '1.0.0_alpha.5');
  const txt = linuxReadme({ version: '1.0.23' });
  assert.match(txt, /sudo pacman -U/);
  assert.match(txt, /~\/\.local\/share\/ujwalam/);
});

test('source checks: windowsSource drops only the Linux branches', () => {
  const c = ['a', '#ifdef _WIN32', 'win1', '#else', 'lin1', '#endif', '#ifndef _WIN32', 'lin2', '#if X', 'lin3', '#endif', '#else', 'win2',
    '#if defined(Y)', 'win3', '#else', 'win4', '#endif', '#endif', 'b'].join('\n');
  assert.equal(windowsSource(c), ['a', 'win1', 'win2', '#if defined(Y)', 'win3', '#else', 'win4', '#endif', 'b'].join('\n'));
});
