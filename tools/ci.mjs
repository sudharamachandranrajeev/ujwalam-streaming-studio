// SPDX-License-Identifier: GPL-3.0-or-later
// Local CI (P3 E0). Runs every standing check in order, continues after a failure so the summary is
// complete, exits 1 if any step failed. Stdlib only.
// Usage: node tools/ci.mjs [--only step,step | --quick] [--list] [--tail N]
//   UJWALAM_CI_ROOT overrides the repo root (tests use it with stub projects).

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanStrays, strayReport } from './stray-procs.mjs';
import { installRoots, rootOf } from '../services/common/install-root.mjs';
import { recordPass, worktreeTree } from './ci-stamp.mjs';

const tryTree = (root) => { try { return worktreeTree(root); } catch { return null; } };

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const CONFIGURE_HINT = [
  'configure once from a VS 2022 Build Tools x64 developer prompt (docs/evidence/2026-10-27-p1a-build.md):',
  '  cmake -S app/spike -B app/spike/build -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo',
  '    -DOBS_SOURCE_DIR=<obs-src> -DOBS_RUNTIME_DIR=<obs-runtime>',
].join('\n');

// A step is { name, cmd, args } (run in the repo root) or { name, run(root) -> Promise<{ok, output}> }.
// `alongside: '<step>'` (D276): a light CPU step that runs in a side lane while that (GPU-bound) step runs, in order
// with the other side steps of the same anchor. The next main step starts only after the anchor and its whole side
// lane finished, so never more than one heavy job plus light checks. Without its anchor in the run it runs in order.
// Only short checks that start no test processes may run alongside (D539, docs/procedures/test-rules.md).
const npmRun = (name, script, extra = {}) => ({ name, cmd: 'npm', args: ['run', script, '--silent'], shell: true, ...extra });
const SIDE = { alongside: 'test-host' };

function hasOnPath(exe) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [exe], { encoding: 'utf8', windowsHide: true });
  return r.status === 0;
}

// cmake and cl are usually only on PATH inside a developer prompt. If they are missing, find
// vcvars64.bat through vswhere and run the build inside it.
function findVcvars() {
  const pf = process.env['ProgramFiles(x86)'];
  if (!pf) return null;
  const vswhere = path.join(pf, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!existsSync(vswhere)) return null;
  const r = spawnSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true });
  const dir = r.stdout.trim().split(/\r?\n/)[0];
  if (!dir) return null;
  const bat = path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  return existsSync(bat) ? bat : null;
}

export async function buildStep(root) {
  const buildDir = path.join(root, 'app', 'spike', 'build');
  if (!existsSync(path.join(buildDir, 'build.ninja')) && !existsSync(path.join(buildDir, 'CMakeCache.txt'))) {
    return { ok: false, output: `build dir missing: app/spike/build\n${CONFIGURE_HINT}\n` };
  }
  let r;
  if (hasOnPath('cmake') && hasOnPath('cl')) {
    r = spawnSync('cmake', ['--build', 'app/spike/build'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true });
  } else {
    const bat = findVcvars();
    if (!bat) return { ok: false, output: `cmake or the MSVC environment not found (no developer prompt, no vswhere).\n${CONFIGURE_HINT}\n` };
    // cmd /s /c "…" keeps the inner quotes intact.
    const line = `"call "${bat}" >nul && cmake --build app/spike/build"`;
    r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`;
  return { ok: r.status === 0, output: r.status === 0 ? output : `${output}\n${CONFIGURE_HINT}\n` };
}

async function testOcrStep(root) {
  if (!existsSync(path.join(root, '.venv', 'Scripts', 'python.exe')) && !existsSync(path.join(root, '.venv', 'bin', 'python'))) {
    return { ok: false, output: '.venv missing: create it from services/clip/requirements-ocr.lock.txt (see docs/evidence/2026-10-27-p2a-a1-python-wheels.md)\n' };
  }
  return runCommand({ cmd: 'npm', args: ['run', 'test:ocr', '--silent'], shell: true }, root);
}

export const STEPS = [
  { name: 'build', run: buildStep },
  { name: 'lint', cmd: 'npm', args: ['run', 'lint', '--silent'], shell: true },
  npmRun('build-host', 'build:host'),
  // The Qt studio shell (incremental): the Qt suites run the built exe, so a stale one failed them after a merge
  // that changed app/studio (2026-11-09).
  npmRun('build-studio', 'build:studio'),
  // The setup program, for the same reason: setup-installer runs the built Ujwalam-Setup.exe, and one built before the
  // single-file mark (D404) failed it after the merge (2026-11-20).
  npmRun('build-setup', 'build:setup'),
  // Benchmarks fail CI only on a QUIET machine. On a noisy one the bench prints "bench: advisory (noisy: ...)", exits 0,
  // and the step shows as advisory with the reasons (regressions are listed in its output). Until ENFORCE_FROM in
  // tools/bench/run.mjs (v1 window) a quiet-run regression is advisory too: "bench: advisory (v1 window: ...)".
  // Runs before the test suites (D229): after ~8 min of host/GPU/Python tests the machine is still loaded and the
  // sub-millisecond ingest p95 read 0.14-0.16 ms in CI against 0.02 ms run alone (2026-11-07), a false regression.
  { ...npmRun('bench', 'bench'), advisory: /^bench: (advisory \((?:noisy|v1 window): .*\))\r?$/m },
  npmRun('test', 'test'),
  // Host suite after the main tests, never in parallel with them: it starts libobs and NVENC (one heavy GPU job, D100;
  // its own files run two at a time since D276: 422 s -> 215 s, 108/108 pass).
  // Only the short data and scan checks run beside it (D276). The Python and OCR suites start many Python processes
  // and ran beside it until D539 (2026-12-14): a heavy CPU job next to the host suite, against the machine budget in
  // docs/procedures/test-rules.md. They now run after it in the main lane; test-capture encodes with NVENC, so it waits.
  npmRun('test-host', 'test:host'),
  npmRun('test-py', 'test:py'),
  { name: 'test-ocr', run: testOcrStep },
  npmRun('test-capture', 'test:capture'),
  npmRun('validate-registry', 'validate:registry', SIDE),
  npmRun('validate-outputs', 'validate:outputs', SIDE),
  npmRun('validate-games', 'validate:games', SIDE),
  { name: 'private-scan', cmd: process.execPath, args: ['tools/git-hooks/private-scan.mjs', 'scan-worktree'], ...SIDE },
  npmRun('legacy-verify', 'legacy:verify', SIDE),
  // Last: no test mock or soak helper may outlive the run. Fails and names the pid when one does.
  { name: 'stray-mocks', run: async () => { const s = scanStrays(); return { ok: s.length === 0, output: `${strayReport(s)}
` }; } },
];

// Cloud mode (GitHub Actions, D202): UJWALAM_CI_ENV=cloud or GITHUB_ACTIONS=true. A hosted runner has none of the
// laptop-only inputs below, so those steps are reported NOT RUN (never PASS), counted apart, and the exit status depends
// only on the steps that ran. Cloud mode never writes the push stamp (D190: only a full laptop pass may stamp a push).
export const isCloud = (env = process.env) => env.UJWALAM_CI_ENV === 'cloud' || env.GITHUB_ACTIONS === 'true';

export const LAPTOP_ONLY = {
  build: 'needs the MSVC + libobs spike build dir (app/spike/build) and the OBS source tree',
  'build-host': 'needs the OBS runtime and source paths from app/host/host.local.json (vendored OBS, not in the repo)',
  'build-studio': 'needs the Qt kit from app/studio/studio.local.json and VS Build Tools',
  'build-setup': 'needs VS Build Tools (MSVC) for the Windows setup program',
  'test-host': 'starts the libobs host with NVENC on the GPU; no GPU or OBS runtime on the runner',
  'test-py': 'needs the OCR venv packages (numpy, opencv, rapidocr, onnxruntime); no .venv on the runner',
  'test-ocr': 'needs .venv (RapidOCR and onnxruntime wheels)',
  'test-capture': 'needs a capture device and the .venv',
  'validate-registry': 'presets name legacySource files that must exist under legacy/ (gitignored, never pushed)',
  'private-scan': 'needs data/profile.local.json (gitignored private terms); fails closed without it',
  'legacy-verify': 'needs legacy/ (gitignored, never pushed)',
  bench: 'timings on a shared runner are meaningless; baselines are laptop-only (out/bench)',
};

/** Split steps for cloud mode. Returns { run, skipped: [{name, reason}] }. Laptop mode (cloud false): everything runs. */
export function planSteps(steps, cloud) {
  if (!cloud) return { run: steps, skipped: [] };
  return {
    run: steps.filter((s) => !(s.name in LAPTOP_ONLY)),
    skipped: steps.filter((s) => s.name in LAPTOP_ONLY).map((s) => ({ name: s.name, reason: LAPTOP_ONLY[s.name] })),
  };
}

// 2026-11-12: a full CI next to the user's running Ujwalam (host, NVENC test sessions, browser overlays) reset the GPU
// driver and crashed the host. The GPU steps refuse to start while an installed Ujwalam runs (found by its install path
// under any known install root, services/common/install-root.mjs: the folder the installer recorded and the old
// %LOCALAPPDATA%\Ujwalam; never by process name).
export const GPU_STEPS = ['bench', 'test-host', 'test-capture'];
/** Steps that slow the user's studio (GPU, or many test files and test studio windows); a run with any of them stops
 *  when the installed Ujwalam starts during it (studioOpenedStop). */
export const HEAVY_STEPS = [...GPU_STEPS, 'test'];
// Fails closed (D539 review 2026-12-15): with SilentlyContinue a cancelled CIM query (WMI busy under load) printed
// nothing and exited 0, which read as "not running". -ErrorAction Stop: any error exits 1, read as "could not check".
export const INSTALLED_PS = 'try { Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ProcessId -ne $PID -and $_.ExecutablePath } | ForEach-Object { "{0}|{1}|{2}|{3}" -f $_.ProcessId,$_.Name,$_.ExecutablePath,($_.CommandLine -replace "[\\r\\n]+"," ") } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }';
// The background posting tray (D540 M1) runs 24/7 while the studio is closed and never uses the GPU or libobs; do not
// mistake it or its monitor child for an open studio/host.
function isPostingTrayProcess(name, cmdline) {
  const n = String(name ?? '').toLowerCase();
  if (n === 'ujwalam-posting.exe') return true;
  if (n === 'node.exe' && /[\\/]services[\\/]posting[\\/]monitor\.mjs\b/i.test(String(cmdline ?? ''))) return true;
  return false;
}
/** "pid|name|exe[|cmdline]" lines -> [{ pid, name }] of the studio/host processes under one of roots (pure). */
export function processesUnder(text, roots) {
  return String(text ?? '').split(/\r?\n/).filter(Boolean).map((l) => {
    const a = l.indexOf('|'); const b = a >= 0 ? l.indexOf('|', a + 1) : -1;
    if (a < 0 || b < 0) return null;
    const c = l.indexOf('|', b + 1);
    const pid = l.slice(0, a); const name = l.slice(a + 1, b);
    const exe = c >= 0 ? l.slice(b + 1, c) : l.slice(b + 1);
    const cmd = c >= 0 ? l.slice(c + 1) : '';
    return { pid, name, exe, cmd };
  }).filter((p) => p && rootOf(p.exe, roots) !== null && !isPostingTrayProcess(p.name, p.cmd))
    .map(({ pid, name }) => ({ pid: Number(pid), name }));
}
export function installedUjwalamProcesses(roots = installRoots()) {
  if (process.platform !== 'win32') return [];
  if (!roots.length) return [];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', INSTALLED_PS], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  // The check failed: callers treat that as busy, never as free. An empty list is a failure too: a query that worked
  // always lists other processes (Explorer, services) with an executable path.
  if (r.error || r.status !== 0 || !String(r.stdout ?? '').trim()) return null;
  return processesUnder(r.stdout, roots);
}
/** Message when GPU steps are selected and an installed Ujwalam runs (cloud runs have no GPU steps); else null. */
export function gpuGuard(steps, cloud, find = installedUjwalamProcesses, env = process.env) {
  if (cloud || env.UJWALAM_CI_ALLOW_GPU === '1') return null; // the override: the user accepts GPU tests next to the app
  const gpu = steps.filter((s) => GPU_STEPS.includes(s.name)).map((s) => s.name);
  if (!gpu.length) return null;
  const busy = find();
  if (busy === null) return `ci: refused: could not check whether your installed Ujwalam is running; GPU steps (${gpu.join(', ')}) not started. Set UJWALAM_CI_ALLOW_GPU=1 to run them anyway.`;
  if (!busy.length) return null;
  return `ci: refused: your installed Ujwalam is running (${busy.map((b) => `${b.name} pid ${b.pid}`).join(', ')}). `
    + `GPU steps (${gpu.join(', ')}) next to it can reset the GPU driver. Close Ujwalam, or run the other steps with --only.`;
}

/** stopIf for runSteps: the reason to stop when the installed Ujwalam started during the run (null check = running).
 *  Checked only before a heavy step (HEAVY_STEPS): the light steps do not slow the studio, and each check is a CIM query. */
export function studioOpenedStop(find = installedUjwalamProcesses, env = process.env) {
  if (env.UJWALAM_CI_ALLOW_GPU === '1') return () => null;
  return (step) => {
    if (!HEAVY_STEPS.includes(step?.name)) return null;
    const busy = find();
    if (busy === null) return 'could not check whether your installed Ujwalam is running';
    return busy.length ? `your installed Ujwalam started during the run (${busy.map((b) => `${b.name} pid ${b.pid}`).join(', ')})` : null;
  };
}

/** NVIDIA driver resets (nvlddmkm 153 = TDR, 14 = reset, 4101 = display driver recovered) logged since sinceMs. */
export function gpuResetsSince(sinceMs) {
  if (process.platform !== 'win32') return 0;
  const ps = `$ErrorActionPreference="SilentlyContinue"; @(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='nvlddmkm','Display';StartTime=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(sinceMs)}).LocalDateTime} | Where-Object { $_.Id -in 14,153,4101 }).Count`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const out = String(r.stdout ?? '').trim();
  return r.error || r.status !== 0 || !/^\d+$/.test(out) ? null : Number(out); // null: the event log could not be read
}

export const notRunLine = (s) => `${s.name.padEnd(18)} NOT RUN (laptop only: ${s.reason})`;

/** Lines for a run stopped by stopIf: the summary of the steps that ran (so a failure before the stop is not lost),
 *  then the reason and the steps not run. */
export function stoppedLines({ results, seconds = 0 }) {
  const notRun = results.filter((r) => r.notRun);
  return [...summaryLines({ results: results.filter((r) => !r.notRun), seconds }),
    `ci: STOPPED: ${notRun[0].notRun}. Not run: ${notRun.map((r) => r.name).join(', ')}. Close Ujwalam and run the CI again; no pass stamp.`];
}

/** Summary lines. Cloud adds the not-run count and states that the run is not stampable. */
export function summaryLines({ results, skipped = [], cloud = false, seconds = 0 }) {
  const failed = results.filter((r) => !r.ok);
  const lines = [`ci: ${results.length - failed.length}/${results.length} passed in ${seconds.toFixed(1)}s`];
  if (cloud) lines.push(`ci: cloud mode: ${skipped.length} step(s) NOT RUN (laptop only): ${skipped.map((s) => s.name).join(', ') || 'none'}`);
  if (failed.length) lines.push(`ci: FAILED: ${failed.map((r) => r.name).join(', ')}`);
  if (cloud) lines.push('ci: cloud run is not stampable (only a full laptop pass may stamp a push, D190)');
  return lines;
}

// D190 batching: the pre-commit hook runs only these (about 30 s). The full list runs about once an hour and before a
// push; a full pass on an unchanged tree writes the stamp that the pre-push hook requires (tools/ci-stamp.mjs).
export const QUICK = ['build', 'lint', 'build-host', 'build-studio', 'validate-registry', 'validate-outputs', 'validate-games', 'private-scan', 'legacy-verify'];

function runCommand(step, root) {
  return new Promise((resolve) => {
    // With a shell, pass one command line (fixed, repo-owned strings) instead of an args array.
    const p = step.shell
      ? spawn([step.cmd, ...step.args].join(' '), { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      : spawn(step.cmd, step.args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    p.stdout.on('data', (d) => (output += d));
    p.stderr.on('data', (d) => (output += d));
    p.on('error', (e) => resolve({ ok: false, output: `${output}${e.message}\n` }));
    p.on('close', (code) => resolve({ ok: code === 0, output }));
  });
}

/** Run steps in order (side lanes beside their anchor, D276). Returns [{name, ok, seconds, output}] in the given
 *  order. Never throws on a step failure. */
export async function runSteps(steps, { root = HERE, log = () => {}, tail = 30, stopIf = () => null } = {}) {
  const byName = new Map();
  let stopped = null;
  const names = new Set(steps.map((s) => s.name));
  const side = (anchor) => steps.filter((s) => s.alongside === anchor.name);
  const runChain = async (chain) => { for (const step of chain) byName.set(step.name, await runOne(step, { root, log, tail })); };
  for (const step of steps) {
    if (step.alongside && names.has(step.alongside)) continue;
    // stopIf (2026-12-13): checked before each main step; a reason stops the run. Full CI run 4 of 2026-12-12 failed
    // only because the user opened the installed studio halfway; the steps after that point are not run, not failed.
    stopped = stopped ?? stopIf(step);
    if (stopped) {
      for (const s of [step, ...side(step)]) byName.set(s.name, { name: s.name, ok: false, seconds: 0, output: `NOT RUN: ${stopped}\n`, notRun: stopped });
      continue;
    }
    const lane = runChain(side(step));
    byName.set(step.name, await runOne(step, { root, log, tail }));
    await lane;
  }
  return steps.map((s) => byName.get(s.name));
}

async function runOne(step, { root, log, tail }) {
  const t0 = performance.now();
  let res;
  try {
    res = step.run ? await step.run(root) : await runCommand(step, root);
  } catch (e) {
    res = { ok: false, output: `step crashed: ${e.message}\n` };
  }
  const seconds = (performance.now() - t0) / 1000;
  const adv = res.ok && step.advisory ? step.advisory.exec(res.output) : null;
  const result = { name: step.name, ok: res.ok, seconds, output: res.output, advisory: adv ? adv[1] : null };
  log(`${step.name.padEnd(18)} ${res.ok ? (adv ? 'ADVISORY' : 'PASS') : 'FAIL'}  ${seconds.toFixed(1)}s${adv ? `  ${adv[1]}` : ''}`);
  if (adv) {
    const regs = res.output.split(/\r?\n/).filter((l) => /advisory regression:/.test(l));
    if (regs.length) log(regs.slice(0, tail).map((l) => `    | ${l}`).join('\n'));
  }
  if (!res.ok) {
    const lines = res.output.trimEnd().split(/\r?\n/);
    // TAP "not ok" lines name the failing tests; the tail alone often shows only the summary.
    // Each one is followed by its YAML block; its first `error:` line says why (one line, cut at 200 chars).
    const notOk = [];
    lines.forEach((l, i) => {
      if (!/^\s*not ok \d+ /.test(l)) return;
      let why = '';
      for (let j = i + 1; j < Math.min(lines.length, i + 40) && !/^\s*(not )?ok \d+ /.test(lines[j]); j++) {
        const m = /^\s+error: (.*)$/.exec(lines[j]);
        if (m) { why = m[1].trim().slice(0, 200); break; }
      }
      notOk.push(why ? `${l.trim()}  => ${why}` : l.trim());
    });
    // Python unittest names its failures as "FAIL: test (module.Class.test)" / "ERROR: ..."; the reason is the last
    // line of the traceback before the next "---" or "===" rule (the tail often holds only "FAILED (errors=1)").
    lines.forEach((l, i) => {
      if (!/^(FAIL|ERROR): \S/.test(l)) return;
      let why = '';
      // lines[i + 1] is the "-----" rule that opens the traceback; scan to the next rule.
      for (let j = i + 2; j < Math.min(lines.length, i + 80) && !/^(={20,}|-{20,})$/.test(lines[j]); j++) {
        if (/^\S.*(Error|Exception|Exit)\b.*:/.test(lines[j]) || /^\S+Error$/.test(lines[j])) why = lines[j].trim().slice(0, 200);
      }
      notOk.push(why ? `${l.trim()}  => ${why}` : l.trim());
    });
    if (notOk.length) log([`    | failing (${notOk.length}):`, ...notOk.slice(0, 200).map((l) => `    | ${l}`)].join('\n'));
    log(lines.slice(-tail).map((l) => `    | ${l}`).join('\n'));
  }
  return result;
}

/** Pick steps by name (comma list). Unknown names throw. Order stays the canonical order. */
export function selectSteps(all, only) {
  if (!only) return all;
  const names = only.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) throw new Error(`unknown step(s): ${unknown.join(', ')} (see --list)`);
  return all.filter((s) => names.includes(s.name));
}

async function main() {
  const argv = process.argv.slice(2);
  let only = null;
  let tail = 30;
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only') only = argv[++i];
    else if (argv[i] === '--quick') only = QUICK.join(',');
    else if (argv[i] === '--list') list = true;
    else if (argv[i] === '--tail') tail = Number(argv[++i]);
    else { console.error(`unknown argument: ${argv[i]}`); process.exit(2); }
  }
  if (list) { for (const s of STEPS) console.log(s.name); return; }
  let steps;
  try { steps = selectSteps(STEPS, only); } catch (e) { console.error(e.message); process.exit(2); }
  const root = process.env.UJWALAM_CI_ROOT ? path.resolve(process.env.UJWALAM_CI_ROOT) : HERE;
  // Every step and its children run headless: the host opens no preview window, the launcher no browser (D191).
  process.env.UJWALAM_HEADLESS = '1';
  const cloud = isCloud();
  const refused = gpuGuard(steps, cloud);
  if (refused) { console.error(refused); process.exit(3); }
  const plan = planSteps(steps, cloud);
  const full = !cloud && steps === STEPS;
  steps = plan.run;
  for (const s of plan.skipped) console.log(notRunLine(s));
  const treeAtStart = full ? tryTree(root) : null;
  const startedAt = Date.now() - 2000;
  const t0 = performance.now();
  const results = await runSteps(steps, { root, log: (l) => console.log(l), tail, stopIf: cloud || !steps.some((s) => HEAVY_STEPS.includes(s.name)) ? () => null : studioOpenedStop() });
  const notRun = results.filter((r) => r.notRun);
  if (notRun.length) {
    console.log(`\n${stoppedLines({ results, seconds: (performance.now() - t0) / 1000 }).join('\n')}`);
    process.exit(3);
  }
  const failed = results.filter((r) => !r.ok);
  const total = (performance.now() - t0) / 1000; // wall time: side lanes overlap (D276)
  console.log(`\n${summaryLines({ results, skipped: plan.skipped, cloud, seconds: total }).join('\n')}`);
  // A GPU driver reset during the run makes the GPU steps' results unreliable and can hurt a running app: report it, no stamp.
  const resets = cloud ? 0 : gpuResetsSince(startedAt);
  if (resets === null) console.log('ci: could not read the GPU driver event log; no pass stamp');
  else if (resets) console.log(`ci: FAILED: GPU driver reset logged ${resets} time(s) during this run (nvlddmkm); GPU step results are unreliable; no pass stamp`);
  if (full && !failed.length && resets === 0) {
    const treeAtEnd = tryTree(root);
    if (treeAtStart && treeAtStart === treeAtEnd) {
      recordPass(root, treeAtStart);
      console.log(`ci: full pass stamped for tree ${treeAtStart.slice(0, 12)} (a push of a commit with this content is allowed)`);
    } else {
      console.log('ci: no pass stamp: files changed during the run (or not a git work tree); run again on an unchanged tree before pushing');
    }
  }
  process.exit(failed.length || resets ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
