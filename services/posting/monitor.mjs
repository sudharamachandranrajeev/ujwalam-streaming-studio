// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 posting monitor (user 2026-12-15: posting keeps running when the studio is closed). A small Node process,
// started at Windows sign-in by ujwalam-posting.exe (app/studio/src/posting_tray.cpp: the tray icon, which starts this
// with no console window, talks to it over stdin/stdout and restarts it after a crash). It runs the same posting chain
// as the studio (auto-chain.mjs createPostChain, unchanged) on its own timer and is then the only poster: the studio
// defers to it while its owner record is alive (monitor-owner.mjs, posting-switch.mjs).
//   node services/posting/monitor.mjs                       an installed copy: data root and profile as run-installed.mjs
//   node services/posting/monitor.mjs --data-dir D [--profile F] [--no-tray]   a checkout (tests, measurements)
// Tray protocol (one line each): stdin  pause | resume | quit | open | hosts @<ms> <scan> (every running ujwalam-host.exe,
//                                       every 10 s: monitor-owner.mjs parseHostsLine; with no fresh scan, posting holds)
//                                stdout @tray state paused=<0|1> <tooltip> | @tray notice <text> | @tray exit <reason>
// Review 2026-12-15: the heartbeat is timed by a clock that never goes back (a wall clock moved back does not stop it);
// after a gap longer than STALE_MS (sleep, a hang) the owner record is claimed again before the chain runs; a stop
// waits (at most STOP_WAIT_MS) for the pass in progress; a quit request counts only while the setting is off.
// Everything else it prints goes to stderr (the tray writes it to <data>\core\logs\posting-monitor-*.log).
// Exit 0: a normal end (quit, another monitor owns posting, the setting is off, setup is busy): the tray ends too.
// Any other exit is a crash: the tray starts it again (and with no monitor the studio posts, after the stale record).
// M2 (D540): the dashboard (dashboard.mjs) runs in this process on 127.0.0.1 with a token; the tray's "Open dashboard"
// opens its one-time link in the default browser (the studio when the dashboard is not up).
// M3 (D540): the analytics collector (analytics-collector.mjs) runs in this process too: audience totals every 6 h.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { liveBlock } from './auto-post.mjs';
import { MONITOR_FLAG } from './monitor-autostart.mjs';
import { BEAT_MS, FORWARD_FRESH_MS, MY_START, OTHER_HOST, STALE_MS, UNREADABLE, beatOwner, claimOwner, defaultStartCheck, doneAfterRun, hostState, listAfterRuns, liveView, parseHostsLine, pidAliveOs, readPause, readStudioStatus, releaseOwner, setPause, takeQuit } from './monitor-owner.mjs';

export { MONITOR_FLAG };
/** How often the monitor ticks the chain (the chain itself throttles its passes to TICK_EVERY_MS, 30 s). */
export const TICK_MS = 5000;
export const LOG_KEEP = 5;
/** On a stop, the pass in progress is told to stop and waited for this long (below the tray's 10 s Quit wait). */
export const STOP_WAIT_MS = 8000;
/** The tray's process scan ("hosts @<ms> ..." every 10 s) counts for this long, by this process's clock that never
 *  goes back AND by the tray's own stamp against the wall clock; with none fresh the monitor holds. */
export const HOSTS_FRESH_MS = 30 * 1000;
/** The pass lock refused this long without a break: a notice (another copy posts, or left its lock behind). */
export const REFUSED_NOTICE_MS = 15 * 60 * 1000;
const SKIPPED_AGAIN = new Set(['busy', 'other-sender', 'error']);
const NOT_A_PASS = new Set(['throttled', 'busy']);

/**
 * The monitor. makeChain() -> a post chain ({ tick, afterRun, stopTasks }); it is made on the first unpaused tick and
 * again after each resume (a pause stops the old one: its upload ends at the next chunk, nothing new starts).
 * timers: { setInterval, clearInterval, setTimeout, clearTimeout } (tests: fakes); nowMs: the wall clock (the record's
 * beatAt, which the studio compares with its own wall clock); mono: a clock that never goes back (performance.now), which
 * times the heartbeat and finds a gap (the PC slept, or the process hung). isOn(): the setting. isCheckout: the test
 * for a host run from a repo checkout (monitor-owner.mjs otherHosts; default: a .git folder above it).
 * -> { start(), tick(), control(cmd), stop(reason), done (Promise of the stop reason), state() }
 */
export function createPostingMonitor({ dataDir, makeChain, nowMs = Date.now, mono = () => performance.now(), timers = globalThis, log = () => {}, tray = () => {}, isOn = () => true,
  openStudio = null, openFallback = null, pidAlive = pidAliveOs, startCheck = defaultStartCheck(), token = `${process.pid}-${randomUUID()}`, pid = process.pid, start = MY_START, isCheckout }) {
  let chain = null; let timer = null; let paused = false; let startedAt = null; let stopped = false; let shown = ''; let tip = '';
  let beatMono = -Infinity; let beatWall = -Infinity; // the last good heartbeat
  let scan = null; let scanSaid = ''; // the tray's latest process scan: { at (mono), wall (ms), list | null }; its last log line
  let refusedSince = null; let refusedSaid = false;
  let ticking = false;
  const inFlight = new Set();
  const pending = new Set(); // the chain's passes in progress (a stop waits for them)
  let endWith; const done = new Promise((r) => { endWith = r; });

  const show = (text) => { tip = text; const line = `state paused=${paused ? 1 : 0} ${text}`; if (line !== shown) { shown = line; tray(line); } };
  const tipFor = async (status) => {
    if (paused) return 'Ujwalam posting: paused';
    if (status === OTHER_HOST) return 'Ujwalam posting: waiting, another Ujwalam is open';
    const b = await liveBlock(async () => status);
    if (b === 'output-live') return 'Ujwalam posting: waiting, a stream is live';
    if (b) return 'Ujwalam posting: waiting, the stream state cannot be read';
    if (refusedSaid) return 'Ujwalam posting: waiting, another Ujwalam holds the posting lock';
    return 'Ujwalam posting: on';
  };
  const track = (p, then) => {
    const q = Promise.resolve(p).then(then, () => {}).finally(() => pending.delete(q));
    pending.add(q);
    return q;
  };
  // The pass lock refused (another posting process is in a pass) for REFUSED_NOTICE_MS without a break: said once.
  const seen = (r) => {
    if (r?.skipped === 'other-sender') {
      refusedSince ??= mono();
      if (!refusedSaid && mono() - refusedSince >= REFUSED_NOTICE_MS) {
        refusedSaid = true;
        log('posting monitor: the posting lock has been refused for 15 minutes (another Ujwalam posts, or left its lock behind)');
        tray('notice Posting is waiting: another Ujwalam is posting, or left its posting lock behind. Open Ujwalam to see why.');
      }
    } else if (r && !NOT_A_PASS.has(r.skipped)) { refusedSince = null; refusedSaid = false; }
  };

  function applyPause(p) {
    if (p === paused) return;
    paused = p;
    if (p) { try { chain?.stopTasks(); } catch { /* the old chain ends on its own */ } chain = null; log('posting monitor: paused (no new posts; an upload in progress stops at its next part)'); } else log('posting monitor: resumed');
  }

  /** Ends the monitor: the pass in progress is told to stop and waited for (at most STOP_WAIT_MS), then the owner
   *  record is removed (the studio then posts at once). A pass that outlives the wait holds the pass lock until this
   *  process ends; the lock is then a dead holder's and the next pass takes it over. */
  function stop(reason) {
    if (stopped) return done;
    stopped = true;
    if (timer !== null) timers.clearInterval(timer);
    try { chain?.stopTasks(); } catch { /* ending anyway */ }
    chain = null;
    let cap = null;
    const waited = pending.size ? new Promise((r) => { cap = timers.setTimeout(() => r('cap'), STOP_WAIT_MS); Promise.allSettled([...pending]).then(() => r('ended')); }) : Promise.resolve('none');
    void waited.then((how) => {
      if (cap !== null) timers.clearTimeout(cap);
      if (how === 'cap') log(`posting monitor: the posting pass did not stop within ${STOP_WAIT_MS / 1000} s; ending anyway`);
      try { releaseOwner(dataDir, token); } catch { /* stale after STALE_MS */ }
      log(`posting monitor: stopped (${reason})`);
      endWith(reason);
    });
    return done;
  }

  /** The heartbeat. -> null (go on) or the reason to stop. After a gap longer than STALE_MS (sleep, a hang) the
   *  studio may have taken over, or another monitor: the record is claimed again before the chain runs. */
  function heartbeat(t, m) {
    const gap = Math.max(m - beatMono, t - beatWall);
    if (gap < BEAT_MS) return null;
    let b;
    try { b = beatOwner(dataDir, token, t); } catch { b = 'retry'; }
    if (b !== 'ok' && gap > STALE_MS) {
      const c = claimOwner(dataDir, { token, pid, start, nowMs: t, pidAlive, startCheck });
      if (!c.ok) return 'lost-owner';
      log('posting monitor: owner record claimed again after a gap (the PC slept or this process was held up)');
      b = 'ok';
    }
    if (b === 'lost') return 'lost-owner';
    if (b === 'ok') { beatMono = m; beatWall = t; }
    return isOn() ? null : 'turned-off';
  }

  /** The outputs status the chain gets: this data folder's studio and host, and the tray's process scan while fresh. */
  function currentStatus(t, m) {
    const fresh = scan && m - scan.at <= HOSTS_FRESH_MS && Number.isFinite(scan.wall) && Math.abs(t - scan.wall) <= HOSTS_FRESH_MS;
    return liveView(dataDir, { nowMs: t, pidAlive, hosts: fresh ? scan.list : null, hostsAtMs: fresh ? scan.wall : null, ...(isCheckout ? { isCheckout } : {}) });
  }

  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    try {
      const t = nowMs(); const m = mono();
      // A quit request (the Settings toggle turned off) counts only while the setting is off (a quick off-on keeps it).
      if (takeQuit(dataDir, startedAt) && !isOn()) return void stop('quit-requested');
      const why = heartbeat(t, m);
      if (why) return void stop(why);
      applyPause(readPause(dataDir).paused);
      const status = currentStatus(t, m);
      show(await tipFor(status));
      if (paused || stopped) return;
      chain ??= makeChain();
      const c = chain;
      // A finished clip job the studio handed over (oldest first, one at a time): removed once the chain took it.
      const next = listAfterRuns(dataDir).find((r) => !inFlight.has(r.file));
      if (next) {
        inFlight.add(next.file);
        void track(c.afterRun(next.runDir, status), (r) => { seen(r); if (!SKIPPED_AGAIN.has(r?.skipped)) doneAfterRun(next.file); }).finally(() => inFlight.delete(next.file));
      }
      track(c.tick(status), seen);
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
      startedAt = t; beatWall = t; beatMono = mono();
      paused = readPause(dataDir).paused;
      log(`posting monitor: started${paused ? ' (paused)' : ''}`);
      timer = timers.setInterval(() => { void tick(); }, TICK_MS);
      void tick();
      return { started: true };
    },
    tick,
    /** A tray line: pause | resume | quit | open | hosts ... (the process scan). -> true when known. */
    control(cmd) {
      if (stopped) return false;
      if (/^hosts(?: |$)/.test(cmd)) {
        const h = parseHostsLine(cmd);
        scan = { at: mono(), wall: h ? h.atMs : null, list: h ? h.list : null };
        const said = scan.list === null ? 'unreadable (posting holds)' : `${scan.list.length} Ujwalam host(s) running`;
        if (said !== scanSaid) { scanSaid = said; log(`posting monitor: process scan: ${said}`); }
        return true;
      }
      if (cmd === 'pause' || cmd === 'resume') {
        try { setPause(dataDir, cmd === 'pause', 'tray', nowMs()); } catch (e) { log(`posting monitor: could not save the pause (${String(e?.code ?? 'error')})`); }
        applyPause(cmd === 'pause');
        show(paused ? 'Ujwalam posting: paused' : 'Ujwalam posting: on');
        return true;
      }
      if (cmd === 'quit') { stop('quit'); return true; }
      if (cmd === 'open') { const r = openStudio ? openStudio() : 'Open Ujwalam from the Start menu.'; if (r) tray(`notice ${r}`); return true; }
      if (cmd === 'open-studio') { const r = openFallback ? openFallback() : (openStudio ? openStudio() : 'Open Ujwalam from the Start menu.'); if (r) tray(`notice ${r}`); return true; }
      return false;
    },
    stop,
    state: () => ({ paused, stopped, chain: chain !== null, startedAt, refused: refusedSaid, passes: pending.size }),
    /** D540 M2 dashboard: the Now view (the tooltip text, pause, passes in progress) and the live check of its buttons
     *  (the same status the chain gets now; stopped: unreadable, so a write is refused). */
    view: () => ({ paused, tip, passes: pending.size, stopped }),
    liveStatus: () => (stopped ? UNREADABLE : currentStatus(nowMs(), mono())),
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

/** "Open dashboard" when the dashboard is not up (M1 behaviour): starts the studio (the install root's ujwalam-start.exe), unless it is already open. */
export function studioOpener({ root, dataDir, nowMs = Date.now, spawnImpl = spawn, pidAlive = pidAliveOs, startCheck = defaultStartCheck(), log = () => {} }) {
  return () => {
    const fwd = readStudioStatus(dataDir);
    if ((fwd && nowMs() - fwd.atMs <= FORWARD_FRESH_MS) || hostState(dataDir, { pidAlive, startCheck }) !== 'none') return 'Ujwalam is already open.';
    const exe = root ? path.join(root, 'ujwalam-start.exe') : null;
    if (!exe || !existsSync(exe)) return 'Open Ujwalam from the Start menu.';
    try {
      const ch = spawnImpl(exe, [], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
      // a start that fails later (the spawn's 'error') is logged; without a handler it would end the monitor
      ch.once?.('error', (e) => log(`posting monitor: Ujwalam did not start (${String(e?.code ?? 'error').slice(0, 40)})`));
      ch.unref();
    } catch { return 'Ujwalam could not be started; open it from the Start menu.'; }
    return null;
  };
}

/** The tray's "Open dashboard": a fresh dashboard link in the browser while the dashboard is up, otherwise the studio.
 *  -> the tray notice (null: none). */
export function openDashboardOr({ isUp, link, studio, open = openInBrowser, log = () => {}, notify = () => {} }) {
  // The browser start can also fail later (the spawn's 'error'): then the studio opens, and its notice goes to the tray.
  const failed = (e) => { log(`posting monitor: the browser did not start (${String(e?.code ?? 'error').slice(0, 40)}); opening Ujwalam`); const r = studio(); if (r) notify(r); };
  return () => { try { if (isUp() && open(link(), { onError: failed })) return null; } catch { /* the studio instead */ } return studio(); };
}

const DASHBOARD_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/open\?c=[a-f0-9]{32,64}$/;
function isDashboardUrl(url) {
  if (typeof url !== 'string') return false;
  const m = DASHBOARD_URL_RE.exec(url);
  if (!m) return false;
  const port = Number(m[1]);
  return port >= 1 && port <= 65535;
}

/** Under the tray (ujwalam-posting.exe), hand the validated loopback link to the tray so it opens via Win32
 *  ShellExecuteExW directly (explorer.exe with windowsHide/CREATE_NO_WINDOW silently fails on http:// URLs on Windows). */
export function trayUrlOpener(say) {
  return (url) => {
    if (!isDashboardUrl(url)) return false;
    say(`open-url ${url}`);
    return true;
  };
}

/** "Open dashboard": the dashboard's one-time link in the default browser (no console window). -> true when started. */
export function openInBrowser(url, { spawnImpl = spawn, onError = () => {}, systemRoot = process.env.SystemRoot } = {}) {
  if (!isDashboardUrl(url)) return false;
  // explorer.exe hands an http URL to the default browser (no rundll32: a LOLBin that security tools flag); by its
  // absolute path, so no explorer.exe in the working folder or PATH is run
  const root = typeof systemRoot === 'string' && /^[A-Za-z]:\\[^"<>|?*]+$/.test(systemRoot) ? systemRoot : 'C:\\Windows';
  try {
    const child = spawnImpl(path.win32.join(root, 'explorer.exe'), [url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once?.('error', (e) => onError(e));
    child.unref();
    return true;
  } catch { return false; }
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

/** D540 M3 review: a stray rejected promise (a side job such as the analytics collector) is logged and the monitor keeps
 *  running, so an upload in flight is never cut off without a word. An uncaught exception is logged, then the process
 *  ends as Node would (its state can no longer be trusted). Only the error's name or code is logged, never its text. */
export const STRAY_NOTICE_AFTER = 5;
export function keepRunningOnStrayErrors(log, { proc = process, notify = () => {}, noticeAfter = STRAY_NOTICE_AFTER } = {}) {
  const name = (e) => String(e?.code ?? e?.name ?? 'error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  // where it happened: the stack's frames only (line 0 carries the message, which may hold a response's text)
  // only real "at" frames (a message can span lines), each path cut to its file name (no user folder)
  const frames = (e) => (typeof e?.stack === 'string' ? e.stack.split('\n').filter((l) => /^\s*at /.test(l)).slice(0, 5)
    .map((l) => {
      // "at name (path)" keeps the name and the file:line:col after the path's last separator; a folder with "(" never leaks
      const t = l.trim(); const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
      if (i < 0) return t;
      const file = t.slice(i + 1).replace(/\)+$/, '');
      const fn = /^at ([^\s()\\/]+) \(/.exec(t)?.[1];
      return fn ? `${fn} ${file}` : file;
    }).join(' | ') : '');
  let strays = 0;
  proc.on('unhandledRejection', (e) => {
    strays += 1;
    log(`posting monitor: a side job failed (${name(e)}); posting keeps running`);
    // one tray notice, once it keeps happening
    if (strays === noticeAfter) notify('notice Something in the posting monitor keeps failing; posting still runs. The monitor log has the details.');
  });
  proc.on('uncaughtException', (e) => { log(`posting monitor: stopped by an error (${name(e)}) at ${frames(e)}`); proc.exitCode = 1; proc.exit?.(1); });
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
  keepRunningOnStrayErrors(log, { notify: say });
  const flags = createFlags({ dataDir });
  const isOn = () => { try { return flags.isOn(MONITOR_FLAG); } catch { return true; } };
  if (!isOn()) { log('posting monitor: "Keep posting when Ujwalam is closed" is off; not started'); say('exit turned-off'); return 0; }
  const { createPostChain } = await import('./auto-chain.mjs');
  const { passGuard } = await import('./posting-switch.mjs');
  const studio = studioOpener({ root, dataDir, log });
  let dash = null; let dashUp = false;
  if (!a.tray) log('posting monitor: no tray, so no process scan: posting holds (a stream may run elsewhere)');
  const monitor = createPostingMonitor({
    dataDir, log, isOn, tray: say,
    makeChain: () => createPostChain({ dataDir, flags, log, aiText: true, instagram: true, passGuard: passGuard(dataDir), ...(profile ? { profileFile: profile } : {}) }),
    openStudio: openDashboardOr({ isUp: () => dashUp, link: () => dash.link(), studio, open: a.tray ? trayUrlOpener(say) : openInBrowser, log, notify: (r) => say(`notice ${r}`) }),
    openFallback: studio,
  });
  const r = monitor.start();
  if (!r.started) { say(`exit ${r.reason}`); return 0; }
  // D540 M3: the analytics collector in this same process (its own database file; first read FIRST_DELAY_MS after start,
  // then every 6 h, never while a stream is live). It ends with the monitor.
  let collector = null;
  try {
    const { createAnalyticsCollector } = await import('./analytics-collector.mjs');
    const { buildFetchers } = await import('./analytics-fetchers.mjs');
    collector = createAnalyticsCollector({ dataDir, log, liveStatus: monitor.liveStatus, fetchers: await buildFetchers({ dataDir, log }) });
    collector.start();
  } catch (e) { collector = null; log(`posting monitor: analytics off (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`); }
  void monitor.done.then(() => collector?.stop());
  // D540 M2: the dashboard in this same process (127.0.0.1, a token per start). It ends with the monitor.
  const { createDashboard } = await import('./dashboard.mjs');
  const { createRulesSource } = await import('./auto-post.mjs');
  const rulesSrc = createRulesSource({ dataDir });
  dash = createDashboard({ dataDir, log, view: monitor.view, liveStatus: monitor.liveStatus, flagOn: (n) => { try { return flags.isOn(n); } catch { return false; } },
    rules: () => { try { return rulesSrc.get(); } catch { return null; } },
    analytics: collector ? () => collector.view() : null,
    growth: collector ? (opts) => collector.growth(opts) : null });
  try { await dash.start(); dashUp = true; } catch (e) { log(`posting monitor: the dashboard did not start (${String(e?.code ?? 'error')}); Open dashboard opens Ujwalam`); }
  void monitor.done.then(() => { dashUp = false; return dash.stop(); });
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
