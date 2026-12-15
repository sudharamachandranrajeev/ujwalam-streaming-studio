// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1: the studio's side of the posting monitor. One poster at a time (user 2026-12-15: never two posting loops,
// no double posts):
//   - while a posting monitor owns posting (monitor-owner.mjs monitorOwns: an alive owner record), the studio's chain
//     does not run: each host status is forwarded to the monitor (studio-outputs.json, at most every FORWARD_EVERY_MS),
//     a finished clip job is handed over (monitor-inbox), and Stop all pauses the monitor;
//   - with no monitor (an older install, the user quit it, or it crashed and its record went stale) the studio posts
//     as before, through the same chain;
//   - both processes run every chain pass inside the pass lock (passGuard), so a hand-over never overlaps two passes;
//   - every host status reaches the studio's chain in both modes (chain.observe), and a studio pass still running when
//     the monitor takes over stops at its next step (chain.pausePasses(true); false again when the studio posts again),
//     so it never uploads on an old idea of the stream state.
// The buttons of the posting status card (Schedule now, Retry failed, Check the channel again) write request files and
// queue rows that whichever process runs the chain takes on its next tick, so they reach the monitor unchanged.
// Who owns is decided from a live pid and a fresh heartbeat only (monitorOwns; no blocking start-time call on the tick).
import { PASS_LOCK_NAME, withScheduleLock } from './auto-chain.mjs';
import { addAfterRun, monitorOwns, setPause, writeStudioStatus } from './monitor-owner.mjs';

export const FORWARD_EVERY_MS = 2000;
/** A pass never holds the pass lock longer than this (a pass is bounded by the schedule lock's hour, plus Instagram). */
export const PASS_HOLD_MS = 3 * 60 * 60 * 1000;

/** The chain's opts.passGuard: the pass runs inside <dataDir>/posting/pass.lock, or is skipped ('other-sender') at once
 *  when the other posting process (or this one's earlier chain) is in a pass. pidAlive / procStart: test seams of the
 *  lock's dead-holder check (auto-chain.mjs withScheduleLock). */
export function passGuard(dataDir, { maxHoldMs = PASS_HOLD_MS, pidAlive, procStart } = {}) {
  const seams = { ...(pidAlive ? { pidAlive } : {}), ...(procStart ? { procStart } : {}) };
  return async (fn) => {
    try { return await withScheduleLock(dataDir, () => fn(), { waitMs: 0, maxHoldMs, lockName: PASS_LOCK_NAME, ...seams }); } catch (e) {
      if (e?.code === 'sender-elsewhere' || e?.code === 'schedule-busy') return { skipped: 'other-sender' };
      throw e;
    }
  };
}

/**
 * Wraps the studio's post chain (createPostChain) with the same face record-clips.mjs uses (tick, afterRun, stopTasks,
 * summary, queue). owns(nowMs) is the test seam for monitorOwns.
 */
export function createPostingSwitch({ chain, dataDir, nowMs = Date.now, log = () => {}, owns = (t) => monitorOwns(dataDir, { nowMs: t }), forwardEveryMs = FORWARD_EVERY_MS }) {
  if (typeof chain.observe !== 'function' || typeof chain.pausePasses !== 'function') throw new Error('the post chain needs observe and pausePasses');
  let mode = null; let lastFwd = -Infinity;
  const decide = () => {
    let m = 'studio';
    try { m = owns(nowMs()) ? 'monitor' : 'studio'; } catch { m = 'studio'; }
    if (m !== mode) {
      log(m === 'monitor' ? 'posting: the posting monitor posts; this studio sends it the stream state' : `posting: this studio posts${mode ? ' (the posting monitor stopped)' : ''}`);
      // A studio pass in progress stops at its next step (an upload at its next chunk, kept for the monitor to resume).
      try { chain.pausePasses(m === 'monitor'); } catch { /* the pass lock still keeps the two apart */ }
    }
    mode = m;
    return m;
  };
  const forward = (status, force = false) => {
    if (!status || (!force && nowMs() - lastFwd < forwardEveryMs)) return;
    try { writeStudioStatus(dataDir, status, { nowMs: nowMs() }); lastFwd = nowMs(); } catch { /* the monitor holds on a stale forward */ }
  };
  return {
    get queue() { return chain.queue; },
    summary: () => chain.summary(),
    /** 'monitor' | 'studio' | null (not decided yet). */
    mode: () => mode,
    tick(status) {
      if (decide() === 'studio') return chain.tick(status);
      if (status) chain.observe(status); // a pass still ending sees the stream state of now
      forward(status);
      return Promise.resolve({ skipped: 'monitor' });
    },
    afterRun(runDir, status) {
      if (decide() === 'studio') return chain.afterRun(runDir, status);
      if (status) chain.observe(status);
      forward(status, true);
      try { addAfterRun(dataDir, runDir, nowMs()); } catch (e) { log(`posting: could not hand ${String(runDir).slice(-60)} to the posting monitor (${String(e?.message ?? 'error').slice(0, 60)}); its folder scan finds the videos`); }
      return Promise.resolve({ handedTo: 'monitor' });
    },
    stopTasks() {
      chain.stopTasks();
      if (decide() === 'monitor') { try { setPause(dataDir, true, 'studio-stop-all', nowMs()); log('posting: Stop all paused the posting monitor (tray: Resume posting)'); } catch { /* the monitor keeps posting */ } }
    },
  };
}
