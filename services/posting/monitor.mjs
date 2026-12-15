// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 posting monitor (user 2026-12-15: posting keeps running when the studio is closed). A small Node process,
// started at Windows sign-in by ujwalam-posting.exe (app/studio/src/posting_tray.cpp: the tray icon, which starts this
// with no console window, talks to it over stdin/stdout and restarts it after a crash). It runs the same posting chain
// as the studio (auto-chain.mjs createPostChain, unchanged) on its own timer and is then the only poster: the studio
// defers to it while its owner record is alive (monitor-owner.mjs, posting-switch.mjs).
//   node services/posting/monitor.mjs                       an installed copy: data root and profile as run-installed.mjs
//   node services/posting/monitor.mjs --data-dir D [--profile F] [--no-tray]   a checkout (tests, measurements)
// Tray protocol (one line each): stdin  pause | resume | quit | open
//                                stdout @tray state paused=<0|1> <tooltip> | @tray notice <text> | @tray exit <reason>
// Everything else it prints goes to stderr (the tray writes it to <data>\core\logs\posting-monitor-*.log).
// Exit 0: a normal end (quit, another monitor owns posting, the setting is off, setup is busy): the tray ends too.
// Any other exit is a crash: the tray starts it again (and with no monitor the studio posts, after the stale record).
// M2 (the dashboard) adds its 127.0.0.1 server to this process; M1 has no network listener at all.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { liveBlock } from './auto-post.mjs';
import { MONITOR_FLAG } from './monitor-autostart.mjs';
import { BEAT_MS, FORWARD_FRESH_MS, MY_START, beatOwner, claimOwner, defaultStartCheck, doneAfterRun, hostState, listAfterRuns, liveView, pidAliveOs, readPause, readStudioStatus, releaseOwner, setPause, takeQuit } from './monitor-owner.mjs';

export { MONITOR_FLAG };
/** How often the monitor ticks the chain (the chain itself throttles its passes to TICK_EVERY_MS, 30 s). */
export const TICK_MS = 5000;
export const LOG_KEEP = 5;
const SKIPPED_AGAIN = new Set(['busy', 'other-sender', 'error']);

/**
 * The monitor. makeChain() -> a post chain ({ tick, afterRun, stopTasks }); it is made on the first unpaused tick and
 * again after each resume (a pause stops the old one: its upload ends at the next chunk, nothing new starts).
 * timers: { setInterval, clearInterval } (tests: node:test mock.timers); nowMs: the clock. isOn(): the setting.
 * -> { start(), tick(), control(cmd), stop(reason), done (Promise of the stop reason), state() }
 */
export function createPostingMonitor({ dataDir, makeChain, nowMs = Date.now, timers = globalThis, log = () => {}, tray = () => {}, isOn = () => true,
  openStudio = null, pidAlive = pidAliveOs, startCheck = defaultStartCheck(), token = `${process.pid}-${randomUUID()}`, pid = process.pid, start = MY_START }) {
  let chain = null; let timer = null; let paused = false; let lastBeat = -Infinity; let startedAt = null; let stopped = false; let shown = '';
  let ticking = false;
  const inFlight = new Set();
  let endWith; const done = new Promise((r) => { endWith = r; });

  const show = (text) => { const line = `state paused=${paused ? 1 : 0} ${text}`; if (line !== shown) { shown = line; tray(line); } };
  const tipFor = async (status) => {
    if (paused) return 'Ujwalam posting: paused';
    const b = await liveBlock(async () => status);
    if (b === 'output-live') return 'Ujwalam posting: waiting, a stream is live';
    if (b) return 'Ujwalam posting: waiting, the stream state cannot be read';
    return 'Ujwalam posting: on';
  };

  function applyPause(p) {
    if (p === paused) return;
    paused = p;
    if (p) { try { chain?.stopTasks(); } catch { /* the old chain ends on its own */ } chain = null; log('posting monitor: paused (no new posts; an upload in progress stops at its next part)'); } else log('posting monitor: resumed');
  }

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    if (timer !== null) timers.clearInterval(timer);
    try { chain?.stopTasks(); } catch { /* ending anyway */ }
    chain = null;
    try { releaseOwner(dataDir, token); } catch { /* stale after STALE_MS */ }
    log(`posting monitor: stopped (${reason})`);
    endWith(reason);
  }

  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    try {
      const t = nowMs();
      if (takeQuit(dataDir, startedAt)) return stop('quit-requested');
      if (t - lastBeat >= BEAT_MS) {
        let mine = false;
        try { mine = beatOwner(dataDir, token, t); } catch { mine = true; } // a failed write: stale later, the studio takes over
        if (!mine) return stop('lost-owner');
        lastBeat = t;
        if (!isOn()) return stop('turned-off');
      }
      applyPause(readPause(dataDir).paused);
      const status = liveView(dataDir, { nowMs: t, pidAlive, startCheck });
      show(await tipFor(status));
      if (paused) return;
      chain ??= makeChain();
      const c = chain;
      // A finished clip job the studio handed over (oldest first, one at a time): removed once the chain took it.
      const next = listAfterRuns(dataDir).find((r) => !inFlight.has(r.file));
      if (next) {
        inFlight.add(next.file);
        void Promise.resolve(c.afterRun(next.runDir, status)).then((r) => { if (!SKIPPED_AGAIN.has(r?.skipped)) doneAfterRun(next.file); }, () => {}).finally(() => inFlight.delete(next.file));
      }
      void Promise.resolve(c.tick(status)).catch(() => {});
    } catch (e) {
      log(`posting monitor: tick error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`);
    } finally { ticking = false; }
  }

  return {
    done,
    start() {
      const t = nowMs();
      const c = claimOwner(dataDir, { token, pid, start, nowMs: t, pidAlive, startCheck });
      if (!c.ok) { log(`posting monitor: not started (${c.reason})`); stopped = true; endWith(c.reason); return { started: false, reason: c.reason }; }
      startedAt = t; lastBeat = t;
      paused = readPause(dataDir).paused;
      log(`posting monitor: started${paused ? ' (paused)' : ''}`);
      timer = timers.setInterval(() => { void tick(); }, TICK_MS);
      void tick();
      return { started: true };
    },
    tick,
    /** A tray command: pause | resume | quit | open. -> true when known. */
    control(cmd) {
      if (stopped) return false;
      if (cmd === 'pause' || cmd === 'resume') {
        try { setPause(dataDir, cmd === 'pause', 'tray', nowMs()); } catch (e) { log(`posting monitor: could not save the pause (${String(e?.code ?? 'error')})`); }
        applyPause(cmd === 'pause');
        show(paused ? 'Ujwalam posting: paused' : 'Ujwalam posting: on');
        return true;
      }
      if (cmd === 'quit') { stop('quit'); return true; }
      if (cmd === 'open') { const r = openStudio ? openStudio() : 'Open Ujwalam from the Start menu.'; if (r) tray(`notice ${r}`); return true; }
      return false;
    },
    stop,
    state: () => ({ paused, stopped, chain: chain !== null, startedAt }),
  };
}

// ---------------------------------------------------------------- the process

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALL = path.resolve(HERE, '..', '..');

/** Keeps the newest `keep` posting-monitor logs in dir (names sort by time). -> removed names. */
export function pruneMonitorLogs(dir, keep = LOG_KEEP) {
  let names;
  try { names = readdirSync(dir).filter((n) => /^posting-monitor-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-p\d+\.log$/.test(n)).sort(); } catch { return []; }
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const n of old) { try { rmSync(path.join(dir, n), { force: true }); } catch { /* in use */ } }
  return old;
}

/** "Open dashboard" in M1: starts the studio (the install root's ujwalam-start.exe), unless it is already open. */
export function studioOpener({ root, dataDir, nowMs = Date.now, spawnImpl = spawn, pidAlive = pidAliveOs, startCheck = defaultStartCheck() }) {
  return () => {
    const fwd = readStudioStatus(dataDir);
    if ((fwd && nowMs() - fwd.atMs <= FORWARD_FRESH_MS) || hostState(dataDir, { pidAlive, startCheck }) !== 'none') return 'Ujwalam is already open.';
    const exe = root ? path.join(root, 'ujwalam-start.exe') : null;
    if (!exe || !existsSync(exe)) return 'Open Ujwalam from the Start menu.';
    try { spawnImpl(exe, [], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { return 'Ujwalam could not be started; open it from the Start menu.'; }
    return null;
  };
}

function argsOf(argv) {
  const out = { tray: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir') out.dataDir = argv[++i];
    else if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--no-tray') out.tray = false;
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const a = argsOf(argv);
  const stamp = () => new Date().toISOString();
  const log = (s) => process.stderr.write(`${stamp()} ${s}\n`);
  console.log = (...x) => process.stderr.write(`${x.join(' ')}\n`); // stdout is the tray's line protocol
  const say = (line) => { if (a.tray) process.stdout.write(`@tray ${line}\n`); };
  let dataDir; let profile; let root = null;
  if (a.dataDir) {
    dataDir = path.resolve(a.dataDir);
    profile = a.profile ? path.resolve(a.profile) : undefined;
  } else {
    const { dataRootFrom, importOpen, installBusy, installedSpec } = await import('../../tools/package/run-installed.mjs');
    const { installRootOf, layoutOf } = await import('../common/install-root.mjs');
    if (installBusy(path.dirname(INSTALL))) { log('posting monitor: setup is installing or updating; not started'); say('exit setup-busy'); return 0; }
    let spec;
    try { spec = installedSpec({ dataRoot: dataRootFrom(), userArgs: [] }); } catch (e) { log(`posting monitor: ${e.message}`); say('exit no-data'); return 0; }
    if (importOpen(spec.dataRoot)) { log('posting monitor: setup has not finished bringing the data over; not started'); say('exit import-open'); return 0; }
    Object.assign(process.env, spec.env);
    dataDir = spec.dirs.core; profile = spec.profile;
    const r = installRootOf(INSTALL);
    root = r && layoutOf(r) === 'single' ? r : null;
    pruneMonitorLogs(path.join(dataDir, 'logs'));
  }
  const { createFlags } = await import('../flags/index.mjs');
  const flags = createFlags({ dataDir });
  const isOn = () => { try { return flags.isOn(MONITOR_FLAG); } catch { return true; } };
  if (!isOn()) { log('posting monitor: "Keep posting when Ujwalam is closed" is off; not started'); say('exit turned-off'); return 0; }
  const { createPostChain } = await import('./auto-chain.mjs');
  const { passGuard } = await import('./posting-switch.mjs');
  const monitor = createPostingMonitor({
    dataDir, log, isOn, tray: say,
    makeChain: () => createPostChain({ dataDir, flags, log, aiText: true, instagram: true, passGuard: passGuard(dataDir), ...(profile ? { profileFile: profile } : {}) }),
    openStudio: studioOpener({ root, dataDir }),
  });
  const r = monitor.start();
  if (!r.started) { say(`exit ${r.reason}`); return 0; }
  if (a.tray) {
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (l) => { monitor.control(String(l).trim()); });
    rl.on('close', () => monitor.stop('tray-closed')); // the tray is gone: never post without its icon
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.once(sig, () => monitor.stop(sig));
  const reason = await monitor.done;
  say(`exit ${reason}`);
  return 0;
}

const isMain = () => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } }; // Node resolves links for the main module
if (isMain()) {
  main().then((code) => process.exit(code), (e) => { process.stderr.write(`posting monitor: failed (${e?.stack ?? e})\n`); process.exit(1); });
}
