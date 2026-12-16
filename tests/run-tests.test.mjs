// SPDX-License-Identifier: GPL-3.0-or-later
// tools/run-tests.mjs (D383, D530): `npm test` runs every file once, in a light and a heavy lane with fixed budgets,
// and the end of its output names the failing tests.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { HEAVY_AT_ONCE, HEAVY_FILE_TIMEOUT_MS, HOST_AT_ONCE, LIGHT_AT_ONCE, SLOWEST_SHOWN, TEST_TIMEOUT_MS, appGuard, classOf, heavyHelpers, hostFiles, laneTimes, runLane, slowestLines, splitFiles, summaryOf, testFiles, watchdogProgressFile } from '../tools/run-tests.mjs';
import { fileLine } from '../tools/test-times-reporter.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('npm test refuses while the installed app runs (2026-11-24: it made the open studio unresponsive)', () => {
  assert.equal(appGuard(() => [], {}), null);
  assert.match(appGuard(() => [{ pid: 7, name: 'ujwalam-studio.exe' }], {}), /refused: your installed Ujwalam is running \(ujwalam-studio\.exe pid 7\)/);
  assert.match(appGuard(() => null, {}), /could not check/);
  assert.equal(appGuard(() => [{ pid: 7, name: 'ujwalam-host.exe' }], { UJWALAM_TESTS_BESIDE_APP: '1' }), null);
});

test('--host refuses with its own reason: the host suite is libobs on the GPU, not test studio windows', () => {
  const busy = () => [{ pid: 7, name: 'ujwalam-studio.exe' }];
  const msg = appGuard(busy, {}, { host: true });
  assert.match(msg, /^run-tests --host: refused: your installed Ujwalam is running \(ujwalam-studio\.exe pid 7\)/);
  assert.match(msg, /NVENC on the GPU/);
  assert.doesNotMatch(msg, /studio windows|many files/);
  assert.match(appGuard(() => null, {}, { host: true }), /^run-tests --host: refused: could not check/);
  assert.equal(appGuard(() => [], {}, { host: true }), null);
});

test('every test file is in exactly one class; known heavy and light files classify right (D530)', () => {
  const files = testFiles();
  const { heavy, light } = splitFiles(files);
  assert.equal(heavy.length + light.length, files.length);
  assert.equal(new Set([...heavy, ...light]).size, files.length);
  assert.ok(files.some((f) => f.startsWith('tests/outputs/')), 'tests/outputs is included');
  // heavy: starts the studio exe (directly or through the QML probe helper), spawns node or ffmpeg, runs a helper that does
  for (const f of ['tests/studio-early-start.test.mjs', 'tests/posting-kill-snaps.test.mjs', 'tests/studio-qml-themes.test.mjs',
    'tests/studio-qml-layout.test.mjs', 'tests/scene-builder-build.test.mjs', 'tests/montage-music.test.mjs',
    // product calls that start a process with no fake: the soak harness, PowerShell, the feedback collector, tar.exe, audit-crash
    'tests/soak-system.test.mjs', 'tests/install-root.test.mjs', 'tests/live-test-kit.test.mjs',
    'tests/downloads-unpack.test.mjs', 'tests/downloads.test.mjs', 'tests/plugins-download.test.mjs',
    'tests/event-core-audit-crash.test.mjs']) assert.ok(heavy.includes(f), `heavy: ${f}`);
  // light: pure logic, fakes injected, in-process servers
  for (const f of ['tests/run-tests.test.mjs', 'tests/posting-ai-cover.test.mjs', 'tests/perf-idle.test.mjs', 'tests/studio-ui-server.test.mjs',
    'tests/live-soak.test.mjs']) assert.ok(light.includes(f), `light: ${f}`);
  assert.deepEqual(heavyHelpers().map((h) => path.basename(h)), ['qml-probe.mjs', 'sb-fixtures.mjs']); // basenames: the full path would make this file heavy
});

test('the split reads each file: a stub tree splits by what each file (or a helper it imports) starts', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ujw-runtests-'));
  // the marks are kept out of this file's own text: they would make it heavy
  const tool = ['app', 'studio', 'tools', 'build.mjs'].join('/');
  const cp = `node:${'child'}_process`;
  try {
    mkdirSync(path.join(root, 'tests', 'outputs'), { recursive: true });
    mkdirSync(path.join(root, 'tests', 'helpers'));
    const w = (f, t) => writeFileSync(path.join(root, 'tests', f), t);
    w('a.test.mjs', `import { EXE } from '../${tool}';\n`);
    w('b.test.mjs', "import assert from 'node:assert';\n");
    w('outputs/c.test.mjs', `import { spawnSync } from '${cp}';\n`);
    w('notes.md', `import '${cp}';\n`);
    w('helpers/probe.mjs', `import { EXE } from '../../${tool}';\n`);
    w('helpers/wraps-probe.mjs', "import { p } from './probe.mjs';\n");
    w('helpers/plain.mjs', '\n');
    w('d.test.mjs', "import { p } from './helpers/wraps-probe.mjs';\n");
    w('e.test.mjs', "import { q } from './helpers/plain.mjs';\n");
    w('f.test.mjs', `const exe = process.${'execPath'};\n`);
    const files = testFiles(root);
    assert.deepEqual(files, ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/d.test.mjs', 'tests/e.test.mjs', 'tests/f.test.mjs', 'tests/outputs/c.test.mjs']);
    assert.deepEqual(heavyHelpers(root), ['helpers/probe.mjs', 'helpers/wraps-probe.mjs'], 'a helper that imports a heavy helper is heavy');
    assert.deepEqual(splitFiles(files, root), { heavy: ['tests/a.test.mjs', 'tests/d.test.mjs', 'tests/f.test.mjs', 'tests/outputs/c.test.mjs'], light: ['tests/b.test.mjs', 'tests/e.test.mjs'] });
  } finally { rmSync(root, { recursive: true, force: true }); }
  // each product process starter on its own; a fake passed in is no mark
  for (const t of [`await ${'runPower'}Shell('x')`, `${'runCollector'}Child({}, {})`, `import { openChildren } from '../tools/${'proc'}-registry.mjs'`,
    `const py = ${'python'}In(ROOT)`, `${'run'}Tar(['-xf'])`, `${'create'}Downloads({})`, `${'install'}Plugin({})`, `${'runCrash'}Rounds({})`]) assert.equal(classOf(t, []), 'heavy', t);
  for (const t of ["probeMedia('x.mp4', { spawn: fake })", "createUserLooks({ python: 'python' })", "// ffmpeg is faked here"]) assert.equal(classOf(t, []), 'light', t);
});

test('the lane budgets are the fixed numbers of docs/procedures/test-rules.md (D530): 4 light, 1 heavy, 2 host', () => {
  assert.deepEqual([LIGHT_AT_ONCE, HEAVY_AT_ONCE, HOST_AT_ONCE], [4, 1, 2]);
  assert.equal(TEST_TIMEOUT_MS, 180_000);
  assert.equal(HEAVY_FILE_TIMEOUT_MS, 600_000);
  const rules = readFileSync(path.join(ROOT, 'docs', 'procedures', 'test-rules.md'), 'utf8');
  assert.match(rules, /At most 4 light test files at once, then at most 1 heavy one at a time/);
});

test('the summary repeats the counts, the failing tests\' names, their files and first error lines', () => {
  const out = ['✔ fine (1ms)', '✖ bad one (2ms)', 'ℹ tests 3', 'ℹ pass 1', 'ℹ fail 2', 'ℹ cancelled 0', '', '✖ failing tests:', '',
    'test at tests\\x.test.mjs:3:1', '✖ bad one (2ms)', '  AssertionError [ERR_ASSERTION]: no', '      at TestContext (x)', '',
    '✖ no file (1ms)', '      at only a stack line'].join('\n');
  assert.deepEqual(summaryOf('studio', out), ['studio: tests 3, pass 1, fail 2, cancelled 0', '  ✖ bad one (2ms)',
    '      at tests\\x.test.mjs:3:1', '      AssertionError [ERR_ASSERTION]: no', '  ✖ no file (1ms)']);
  assert.deepEqual(summaryOf('other', ''), ['other: no counts (did it start?)']);
});

test('the timing reporter keeps only each file\'s own end event: its path, node\'s duration and pass/fail (D530)', () => {
  const root = path.join(os.tmpdir(), 'ujw-times-root');
  const abs = path.join(root, 'tests', 'a.test.mjs');
  const ev = (type, data) => ({ type, data });
  const line = (e) => fileLine(e, root);
  assert.deepEqual(JSON.parse(line(ev('test:complete', { nesting: 0, name: path.join('tests', 'a.test.mjs'), file: abs, details: { passed: true, duration_ms: 1234.5 } }))),
    { file: abs, ms: 1234.5, ok: true });
  assert.deepEqual(JSON.parse(line(ev('test:complete', { nesting: 0, name: path.join('tests', 'a.test.mjs'), file: abs, details: { passed: false } }))),
    { file: abs, ms: null, ok: false });
  // a top-level test of the file, a nested test, another event type: not the file's own end
  assert.equal(line(ev('test:complete', { nesting: 0, name: 'saves the flag', file: abs, details: { passed: true, duration_ms: 3 } })), null);
  assert.equal(line(ev('test:complete', { nesting: 1, name: path.join('tests', 'a.test.mjs'), file: abs, details: { passed: true, duration_ms: 3 } })), null);
  assert.equal(line(ev('test:pass', { nesting: 0, name: path.join('tests', 'a.test.mjs'), file: abs, details: { passed: true, duration_ms: 3 } })), null);
  assert.equal(line(ev('test:summary', { counts: {} })), null);
});

test('per-file times: each lane file gets its time and result, a file with no time is "not run", slowest first (D530)', () => {
  const root = path.join(os.tmpdir(), 'ujw-times-root');
  const rec = (f, ms, ok) => JSON.stringify({ file: path.join(root, ...f.split('/')), ms, ok });
  const text = [rec('tests/a.test.mjs', 2500.4, true), '', 'not json', rec('tests/b.test.mjs', 61000, false),
    rec('tests/c.test.mjs', 2500.4, true), JSON.stringify({ ms: 5 })].join('\r\n');
  const light = laneTimes('light', ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs'], text, root);
  assert.deepEqual(light, [
    { file: 'tests/a.test.mjs', lane: 'light', seconds: 2.5, result: 'pass' },
    { file: 'tests/b.test.mjs', lane: 'light', seconds: 61, result: 'fail' },
    { file: 'tests/c.test.mjs', lane: 'light', seconds: 2.5, result: 'pass' },
    { file: 'tests/d.test.mjs', lane: 'light', seconds: null, result: 'not run' },
  ]);
  const heavy = laneTimes('heavy', ['tests/outputs/e.test.mjs'], rec('tests/outputs/e.test.mjs', 300000, true), root);
  assert.deepEqual(slowestLines([...light, ...heavy]), [
    'slowest 4 files (wall time of each file):',
    '    300.0 s  heavy  pass  tests/outputs/e.test.mjs',
    '     61.0 s  light  fail  tests/b.test.mjs',
    '      2.5 s  light  pass  tests/a.test.mjs', // equal times: by file name
    '      2.5 s  light  pass  tests/c.test.mjs',
  ]);
  assert.deepEqual(slowestLines([...light, ...heavy], 2).slice(1).map((l) => l.trim().split(/\s+/).pop()), ['tests/outputs/e.test.mjs', 'tests/b.test.mjs']);
  assert.equal(SLOWEST_SHOWN, 15);
  assert.equal(slowestLines(Array.from({ length: 20 }, (_, i) => ({ file: `tests/f${i}.test.mjs`, lane: 'light', seconds: i, result: 'pass' }))).length, 1 + 15);
  assert.deepEqual(laneTimes('host', [], '', root), []);
});

test('--host runs every app/host/tests file (the old npm glob)', () => {
  const files = hostFiles();
  assert.ok(files.length > 10, String(files.length));
  assert.ok(files.every((f) => /^app\/host\/tests\/[^/]+\.test\.mjs$/.test(f)));
});

test('watchdogProgressFile disables the stall watchdog when the caller overrides the reporter or isolation', () => {
  assert.equal(watchdogProgressFile([], '/tmp/heavy.jsonl'), '/tmp/heavy.jsonl');
  assert.equal(watchdogProgressFile(['--test-reporter=dot'], '/tmp/heavy.jsonl'), null);
  assert.equal(watchdogProgressFile(['--test-isolation=none'], '/tmp/heavy.jsonl'), null);
  assert.equal(watchdogProgressFile([], null), null);
});

test('runLane stall watchdog kills a hung lane once quiet past fileTimeoutMs and resets on stdout progress', async () => {
  const fakeChild = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.pid = 4242;
    return c;
  };
  let t = 0;
  let killed = 0;
  const c1 = fakeChild();
  const p1 = runLane(['--test'], {
    fileTimeoutMs: 100,
    progressFile: '/tmp/heavy.jsonl',
    pollMs: 10,
    now: () => { t += 60; return t; },
    statSize: () => 0,
    spawnFn: () => c1,
    killFn: (ch) => { killed++; ch.emit('close', null); },
  });
  const r1 = await p1;
  assert.equal(killed, 1);
  assert.equal(r1.code, 1);
  assert.match(r1.out, /aborted lane after 0 s with no test output or file completing/);

  // active stdout output keeps resetting the watchdog so steady long files finish cleanly
  let t2 = 0;
  let killed2 = 0;
  const c2 = fakeChild();
  const p2 = runLane(['--test'], {
    fileTimeoutMs: 100,
    progressFile: '/tmp/heavy.jsonl',
    pollMs: 10,
    now: () => t2,
    statSize: () => 0,
    spawnFn: () => c2,
    killFn: () => { killed2++; },
  });
  c2.stdout.emit('data', '✔ step 1\n');
  t2 = 80;
  c2.stdout.emit('data', '✔ step 2\n');
  t2 = 140;
  c2.emit('close', 0);
  const r2 = await p2;
  assert.equal(killed2, 0);
  assert.equal(r2.code, 0);
});
