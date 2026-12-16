// SPDX-License-Identifier: GPL-3.0-or-later
// `npm test`: the node test files in two lanes, light first then heavy (D383, D530).
//  - heavy: a file that starts a process (child_process, node as a stand-in program, the repo's Python) or the studio
//    exe (Qt windows), itself or through a tests/helpers file it imports. HEAVY_AT_ONCE at a time.
//  - light: every other file (pure logic, in-process servers, temp files). LIGHT_AT_ONCE at a time.
// The budgets are fixed numbers from the machine profile in docs/procedures/test-rules.md ("The machine", "File
// classes"), not tuned to the load measured at the start. History: 2026-11-14..12-12 the counts were retuned from
// the cores left over (cores - 1 - 6 studio files - 2 spare - busy cores), up to 13 files at once, and every full
// CI run failed a different set of timing tests that pass alone (D530). Rule 7 there: no retry turns red into green.
// Each lane's output is printed whole when it ends, then a short summary with the failing tests' names, files and
// first error lines, so the CI's tail of the output always names them. Extra arguments go to both `node --test` runs.
// `--host` runs the libobs host suite (app/host/tests) HOST_AT_ONCE at a time (D276).
// Every run (pass or fail) writes each file's wall time, lane and result to out/test-times/ (TIMES_DIR) and prints the
// slowest files at the end (D530: the CI test step went from ~1450-1820 s to ~4600 s after the lane rework).
// Usage: node tools/run-tests.mjs [--host] [test files] [node --test options]
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installedUjwalamProcesses } from './ci.mjs';
import { killChildTree } from '../services/common/kill-tree.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where each run's per-file times land: last.json (`npm test`), last-host.json (`--host`). out/ is gitignored and
 *  holds the other tools' run output (perf-idle, shader-cost, fx-test). Each run overwrites its file. */
export const TIMES_DIR = path.join(ROOT, 'out', 'test-times');
const TIMES_REPORTER = pathToFileURL(path.join(ROOT, 'tools', 'test-times-reporter.mjs')).href;
export const SLOWEST_SHOWN = 15;

// Test budget (D530, hardened 2026-12-16): light runs first (4 at once), then heavy runs 1 at a time with a per-file
// stall watchdog so no test run can overload or hang the laptop. See docs/procedures/test-rules.md; keep in sync.
export const LIGHT_AT_ONCE = 4;
export const HEAVY_AT_ONCE = 1;
export const HOST_AT_ONCE = 2;
export const TEST_TIMEOUT_MS = 180_000;
export const HEAVY_FILE_TIMEOUT_MS = 600_000;

/** Text that marks a file as one that starts a process (heavy). The studio build tool is how a test finds the studio
 *  exe; process.execPath is node passed as the program a product module starts (a fake ffmpeg, a CLI); pythonIn( is
 *  the repo's real Python. The last four are product calls that start a process with no fake in between: the soak
 *  harness's children are tracked in tools/proc-registry.mjs, runPowerShell runs PowerShell, runCollectorChild starts
 *  the feedback collector, and runTar/createDownloads/installPlugin spawn Windows tar.exe. A product module merely
 *  imported (the studio-ui server, posting) does not count: its process calls are faked in the tests, and it would
 *  make most files heavy. */
export const HEAVY_MARKS = [
  /\bnode:child_process\b|['"]child_process['"]/,
  /\bprocess\.execPath\b/,
  /app\/studio\/tools\/build\.mjs/,
  /\bpythonIn\(/,
  /\btools\/proc-registry\.mjs\b/,
  /\brunPowerShell\(/,
  /\brunCollectorChild\(/,
  /\b(?:runTar|createDownloads|installPlugin)\(/,
  /\brunCrashRounds\(/,
];
const marked = (text) => HEAVY_MARKS.some((re) => re.test(text));

export function testFiles(root = ROOT) {
  const list = (dir) => readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `${dir}/${f}`);
  return [...list('tests'), ...list('tests/outputs')];
}

/** The tests/helpers files that start a process, directly or through another helper they import (qml-probe starts the
 *  studio exe, sb-fixtures runs ffmpeg). Returned as 'helpers/<name>'. */
export function heavyHelpers(root = ROOT) {
  let names = [];
  try { names = readdirSync(path.join(root, 'tests', 'helpers')).filter((f) => f.endsWith('.mjs')); } catch { return []; }
  const text = new Map(names.map((f) => [`helpers/${f}`, readFileSync(path.join(root, 'tests', 'helpers', f), 'utf8')]));
  const heavy = new Set([...text].filter(([, t]) => marked(t)).map(([h]) => h));
  for (let grew = true; grew;) {
    grew = false;
    for (const [h, t] of text) {
      if (heavy.has(h)) continue;
      // a helper imports a sibling as './<name>'
      if ([...heavy].some((x) => t.includes(`./${x.slice('helpers/'.length)}`))) { heavy.add(h); grew = true; }
    }
  }
  return [...heavy].sort();
}

/** 'heavy' when the file's text, or a heavy tests/helpers file it imports, starts a process; else 'light'. */
export function classOf(text, helpers) {
  return marked(text) || helpers.some((h) => text.includes(h)) ? 'heavy' : 'light';
}

/** Splits the files into { heavy, light } (docs/procedures/test-rules.md "File classes"). */
export function splitFiles(files, root = ROOT) {
  const helpers = heavyHelpers(root);
  const heavy = [], light = [];
  for (const f of files) (classOf(readFileSync(path.join(root, f), 'utf8'), helpers) === 'heavy' ? heavy : light).push(f);
  return { heavy, light };
}

/** The lines worth repeating at the end: the counts, the names of failing tests, and for each its file and its first
 *  error line (2026-12-13: four full CI runs named only the failing tests; the reasons were lost in the cut output). */
export function summaryOf(name, output) {
  const lines = output.split(/\r?\n/);
  const counts = lines.filter((l) => /^ℹ (tests|pass|fail|cancelled) /.test(l)).map((l) => l.slice(2));
  const at = lines.findIndex((l) => /^✖ failing tests:/.test(l));
  const failing = [];
  if (at >= 0) {
    for (let i = at + 1; i < lines.length; i++) {
      if (!/^✖ /.test(lines[i])) continue;
      failing.push(`  ${lines[i]}`);
      const where = /^test at (.+)$/.exec(lines[i - 1] ?? '');
      const why = lines.slice(i + 1, i + 6).find((l) => /^ {2}\S/.test(l));
      if (where) failing.push(`      at ${where[1]}`);
      if (why) failing.push(`      ${why.trim().slice(0, 300)}`);
    }
  }
  return [`${name}: ${counts.join(', ') || 'no counts (did it start?)'}`, ...failing];
}

/** One lane's per-file records from the timing reporter's lines (tools/test-times-reporter.mjs, one JSON object a
 *  line): { file (repo-relative, '/'), lane, seconds, result: 'pass' | 'fail' }, in the lane's file order. A file of
 *  the lane with no line (its run died first, or the reporter was replaced) is { seconds: null, result: 'not run' }. */
export function laneTimes(lane, files, text, root = ROOT) {
  const seen = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (typeof r?.file !== 'string') continue;
    const file = path.relative(root, r.file).split(path.sep).join('/');
    seen.set(file, { file, lane, seconds: typeof r.ms === 'number' ? Math.round(r.ms) / 1000 : null, result: r.ok ? 'pass' : 'fail' });
  }
  return files.map((f) => seen.get(f) ?? { file: f, lane, seconds: null, result: 'not run' });
}

/** The n slowest timed files, slowest first (equal times by file name), one line each: seconds, lane, result, file. */
export function slowestLines(records, n = SLOWEST_SHOWN) {
  const ranked = records.filter((r) => typeof r.seconds === 'number')
    .sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)).slice(0, n);
  return [`slowest ${ranked.length} files (wall time of each file):`,
    ...ranked.map((r) => `  ${r.seconds.toFixed(1).padStart(7)} s  ${r.lane.padEnd(5)}  ${r.result.padEnd(4)}  ${r.file}`)];
}

/** The `node --test` options for a timed lane: the spec output on stdout as before, plus the timing reporter writing to
 *  dest. None when the caller passed its own reporter (node pairs reporters with destinations by order). */
const timedArgs = (extra, dest) => (extra.some((a) => a.startsWith('--test-reporter'))
  ? [] : ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${TIMES_REPORTER}`, `--test-reporter-destination=${dest}`]);

const laneDest = (lane) => path.join(TIMES_DIR, `${lane}.jsonl`);

/** Reads and removes one lane's reporter file; '' when there is none. */
function takeLane(lane) {
  const f = laneDest(lane);
  let text = '';
  try { text = readFileSync(f, 'utf8'); } catch { /* the lane did not start or wrote nothing */ }
  rmSync(f, { force: true });
  return text;
}

/** Writes the run's times file and returns the end-of-run lines (slowest files, where the file is). A failed write
 *  never changes the run's result. */
function recordTimes(name, report) {
  const files = [...report.files].sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1));
  const target = path.join(TIMES_DIR, name);
  let where;
  try {
    writeFileSync(target, `${JSON.stringify({ ...report, files }, null, 2)}\n`);
    where = `per-file times: ${path.relative(ROOT, target).split(path.sep).join('/')}`;
  } catch (e) { where = `per-file times: could not write ${target}: ${e.message}`; }
  const notRun = files.filter((r) => r.result === 'not run').length;
  return [...slowestLines(files), ...(notRun ? [`  ${notRun} file(s) have no time (not run)`] : []), where];
}

/** Whether to arm the per-file stall watchdog for a lane: only when our timing reporter is active and isolation is on. */
export function watchdogProgressFile(extra, dest) {
  if (!dest || !timedArgs(extra, dest).length) return null;
  if (extra.some((a) => a === '--test-isolation=none')) return null;
  return dest;
}

export function runLane(args, {
  fileTimeoutMs = 0,
  progressFile = null,
  pollMs = 5000,
  spawnFn = spawn,
  killFn = killChildTree,
  now = () => performance.now(),
  statSize = (p) => { try { return statSync(p).size; } catch { return 0; } },
} = {}) {
  return new Promise((resolve) => {
    const t0 = now();
    const child = spawnFn(process.execPath, args, { cwd: ROOT, windowsHide: true, detached: process.platform !== 'win32' });
    let out = '';
    let settled = false;
    let aborted = false;
    let abortNote = '';
    let lastProgress = t0;
    let lastSize = 0;
    let lastOutLen = 0;
    let closeGrace = null;
    const done = (code, extraOut = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      if (closeGrace) clearTimeout(closeGrace);
      resolve({ code, out: out + abortNote + extraOut, seconds: Math.round(now() - t0) / 1000 });
    };
    const timer = fileTimeoutMs > 0 && progressFile ? setInterval(() => {
      const size = statSize(progressFile);
      if (size !== lastSize || out.length !== lastOutLen) {
        lastSize = size;
        lastOutLen = out.length;
        lastProgress = now();
        return;
      }
      if (now() - lastProgress >= fileTimeoutMs) {
        clearInterval(timer);
        aborted = true;
        abortNote = `\nrun-tests: aborted lane after ${Math.round(fileTimeoutMs / 1000)} s with no test output or file completing (stall timeout)\n`;
        killFn(child);
        closeGrace = setTimeout(() => done(1), 5000);
        closeGrace.unref();
      }
    }, pollMs) : null;
    if (timer) timer.unref();
    child.stdout.on('data', (d) => { out += d; lastProgress = now(); lastOutLen = out.length; });
    child.stderr.on('data', (d) => { out += d; lastProgress = now(); lastOutLen = out.length; });
    child.on('close', (code) => done(aborted ? 1 : code));
    child.on('error', (e) => done(1, `\n${e.message}\n`));
  });
}

/** Message when the user's installed Ujwalam runs (2026-11-24: a full `npm test` beside the open studio, 4 test studio
 *  windows plus the other files, made the user's app "extremely unresponsive"); else null. A failed check counts as
 *  running. UJWALAM_TESTS_BESIDE_APP=1 is the user's override.
 *  host (`--host`): the libobs host suite runs NVENC on the GPU, the risk of the CI's GPU steps (2026-11-12 GPU reset),
 *  so it says that instead of the test-studio-windows text. */
export function appGuard(find = installedUjwalamProcesses, env = process.env, { host = false } = {}) {
  if (env.UJWALAM_TESTS_BESIDE_APP === '1') return null;
  const who = host ? 'run-tests --host' : 'run-tests';
  const busy = find();
  if (busy === null) return `${who}: refused: could not check whether your installed Ujwalam is running. Set UJWALAM_TESTS_BESIDE_APP=1 to run anyway.`;
  if (!busy.length) return null;
  return `${who}: refused: your installed Ujwalam is running (${busy.map((b) => `${b.name} pid ${b.pid}`).join(', ')}). `
    + (host
      ? 'The host suite (libobs) encodes with NVENC on the GPU; next to the app that can reset the GPU driver. Close Ujwalam first.'
      : 'The full test run starts test studio windows and many files at once and slows the app. Close Ujwalam first, or run single files with node --test.');
}

/** `--host`: the libobs host suite (app/host/tests), the files npm's old glob named. */
export function hostFiles(root = ROOT) {
  return readdirSync(path.join(root, 'app', 'host', 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `app/host/tests/${f}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const host = argv.includes('--host');
  // test files named on the command line run instead of the whole suite (same lanes); their times go to last-picked.json
  const isFile = (a) => !a.startsWith('-') && a.endsWith('.test.mjs');
  const picked = argv.filter(isFile).map((a) => path.relative(ROOT, path.resolve(a)).split(path.sep).join('/'));
  const extra = argv.filter((a) => a !== '--host' && !isFile(a));
  const refused = appGuard(undefined, undefined, { host });
  if (refused) { process.stdout.write(`${refused}\n`); process.exitCode = 3; return; }
  const base = ['--test', `--test-timeout=${TEST_TIMEOUT_MS}`, ...extra];
  mkdirSync(TIMES_DIR, { recursive: true });
  for (const lane of ['light', 'heavy', 'host']) rmSync(laneDest(lane), { force: true }); // a stale lane file from a killed run
  if (host) {
    const files = picked.length ? picked : hostFiles();
    const h = await runLane([...base, ...timedArgs(extra, laneDest('host')), `--test-concurrency=${HOST_AT_ONCE}`, ...files],
      { fileTimeoutMs: HEAVY_FILE_TIMEOUT_MS, progressFile: watchdogProgressFile(extra, laneDest('host')) });
    process.stdout.write(h.out);
    process.exitCode = h.code === 0 ? 0 : 1;
    const times = recordTimes(picked.length ? 'last-picked.json' : 'last-host.json', { finished: new Date().toISOString(), exitCode: process.exitCode,
      lanes: { host: { files: files.length, atOnce: HOST_AT_ONCE, seconds: h.seconds } }, files: laneTimes('host', files, takeLane('host')) });
    process.stdout.write(`\nrun-tests:\n${[...summaryOf(`host files (${files.length}, ${HOST_AT_ONCE} at once)`, h.out), ...times].join('\n')}\n`);
    return;
  }
  const { heavy, light } = splitFiles(picked.length ? picked : testFiles());
  process.stdout.write(`run-tests: ${light.length} light files (${LIGHT_AT_ONCE} at once), then ${heavy.length} heavy files (${HEAVY_AT_ONCE} at once); `
    + 'heavy = starts a process or the studio exe (docs/procedures/test-rules.md)\n');
  const none = { code: 0, out: '', seconds: 0 };
  const l = light.length
    ? await runLane([...base, ...timedArgs(extra, laneDest('light')), `--test-concurrency=${LIGHT_AT_ONCE}`, ...light],
      { fileTimeoutMs: HEAVY_FILE_TIMEOUT_MS, progressFile: watchdogProgressFile(extra, laneDest('light')) })
    : none;
  process.stdout.write(l.out);
  const h = heavy.length
    ? await runLane([...base, ...timedArgs(extra, laneDest('heavy')), `--test-concurrency=${HEAVY_AT_ONCE}`, ...heavy],
      { fileTimeoutMs: HEAVY_FILE_TIMEOUT_MS, progressFile: watchdogProgressFile(extra, laneDest('heavy')) })
    : none;
  process.stdout.write(h.out);
  process.exitCode = l.code === 0 && h.code === 0 ? 0 : 1;
  const times = recordTimes(picked.length ? 'last-picked.json' : 'last.json', { finished: new Date().toISOString(), exitCode: process.exitCode,
    lanes: { light: { files: light.length, atOnce: LIGHT_AT_ONCE, seconds: l.seconds }, heavy: { files: heavy.length, atOnce: HEAVY_AT_ONCE, seconds: h.seconds } },
    files: [...laneTimes('light', light, takeLane('light')), ...laneTimes('heavy', heavy, takeLane('heavy'))] });
  const sum = [...summaryOf(`light files (${light.length}, ${LIGHT_AT_ONCE} at once)`, l.out), ...summaryOf(`heavy files (${heavy.length}, ${HEAVY_AT_ONCE} at once)`, h.out)];
  process.stdout.write(`\nrun-tests:\n${[...sum, ...times].join('\n')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
