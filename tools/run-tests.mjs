// SPDX-License-Identifier: GPL-3.0-or-later
// `npm test`: the node test files in two lanes that run at the same time (D383, D530).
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
// Usage: node tools/run-tests.mjs [--host] [node --test options]
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedUjwalamProcesses } from './ci.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Test budget (D530): about half of the i7-12650H (10 cores, 16 threads), the user's daily PC. See
// docs/procedures/test-rules.md; change the numbers there and here together.
export const LIGHT_AT_ONCE = 4;
export const HEAVY_AT_ONCE = 2;
export const HOST_AT_ONCE = 2;

/** Text that marks a file as one that starts a process (heavy). The studio build tool is how a test finds the studio
 *  exe; process.execPath is node passed as the program a product module starts (a fake ffmpeg, a CLI); pythonIn( is
 *  the repo's real Python. The last three are product calls that start a process with no fake in between, found by
 *  hand on 2026-12-14 (D530): the soak harness's children are tracked in tools/proc-registry.mjs, runPowerShell runs
 *  PowerShell, runCollectorChild starts the feedback collector. A product module merely imported (the studio-ui
 *  server, posting) does not count: its process calls are faked in the tests, and it would make most files heavy. */
export const HEAVY_MARKS = [
  /\bnode:child_process\b|['"]child_process['"]/,
  /\bprocess\.execPath\b/,
  /app\/studio\/tools\/build\.mjs/,
  /\bpythonIn\(/,
  /\btools\/proc-registry\.mjs\b/,
  /\brunPowerShell\(/,
  /\brunCollectorChild\(/,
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

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', (e) => resolve({ code: 1, out: `${out}\n${e.message}\n` }));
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
  const extra = argv.filter((a) => a !== '--host');
  const refused = appGuard(undefined, undefined, { host });
  if (refused) { process.stdout.write(`${refused}\n`); process.exitCode = 3; return; }
  const base = ['--test', '--test-timeout=300000', ...extra];
  if (host) {
    const files = hostFiles();
    const h = await run([...base, `--test-concurrency=${HOST_AT_ONCE}`, ...files]);
    process.stdout.write(h.out);
    process.stdout.write(`\nrun-tests:\n${summaryOf(`host files (${files.length}, ${HOST_AT_ONCE} at once)`, h.out).join('\n')}\n`);
    process.exitCode = h.code === 0 ? 0 : 1;
    return;
  }
  const { heavy, light } = splitFiles(testFiles());
  process.stdout.write(`run-tests: ${light.length} light files (${LIGHT_AT_ONCE} at once), ${heavy.length} heavy files (${HEAVY_AT_ONCE} at once); `
    + 'heavy = starts a process or the studio exe (docs/procedures/test-rules.md)\n');
  const none = Promise.resolve({ code: 0, out: '' });
  const [l, h] = await Promise.all([
    light.length ? run([...base, `--test-concurrency=${LIGHT_AT_ONCE}`, ...light]) : none,
    heavy.length ? run([...base, `--test-concurrency=${HEAVY_AT_ONCE}`, ...heavy]) : none,
  ]);
  process.stdout.write(l.out);
  process.stdout.write(h.out);
  const sum = [...summaryOf(`light files (${light.length}, ${LIGHT_AT_ONCE} at once)`, l.out), ...summaryOf(`heavy files (${heavy.length}, ${HEAVY_AT_ONCE} at once)`, h.out)];
  process.stdout.write(`\nrun-tests:\n${sum.join('\n')}\n`);
  process.exitCode = l.code === 0 && h.code === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
