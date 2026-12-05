// SPDX-License-Identifier: GPL-3.0-or-later
// Studio priority while on air (D488 d, user-approved 2026-12-05; setting host-priority-live, Settings > Stream, ON by
// default). While a stream or a recording runs, the libobs host (ujwalam-host: render, encode and audio threads) runs
// at the Windows priority Above Normal, and back at Normal once nothing streams or records, so a burst of other work
// on the PC (a game update, a scan, a browser, an agent session) cannot take processor time from it while on air.
// Never High or Realtime: those can starve the capture card's and the audio drivers' own threads.
// The clip and AI workers stay Below Normal: they lower themselves (services/clip/clip_common.py lower_own_priority,
// services/face/face_worker.py) and the clip jobs are started Below Normal (record-clips.mjs). Windows passes only
// Idle and Below Normal on to child processes, so the host's browser pages and overlay child keep Normal.
// The launcher calls tick() on its 5 s clip tick (services/studio-ui/launch.mjs); a priority is set only when the
// wanted level or the host process changes (a restarted host gets it again). Failure is logged once, never fatal.
import os from 'node:os';
import { priorityName, setPriorityOf } from '../event-core/priority.mjs';

export const HOST_PRIORITY_FLAG = 'host-priority-live';
export const ON_AIR_PRIORITY = os.constants.priority.PRIORITY_ABOVE_NORMAL;
export const OFF_AIR_PRIORITY = os.constants.priority.PRIORITY_NORMAL;

/** The priority the host should have now (pure). */
export const wantedPriority = ({ flagOn, onAir }) => (flagOn === true && onAir === true ? ON_AIR_PRIORITY : OFF_AIR_PRIORITY);

/**
 * createHostPriority({ sys?, log? }) -> { tick({ pid, flagOn, onAir }) -> result | null, view() }
 * sys: { getPriority, setPriority } (default node:os; a fake in tests). result: priority.mjs setPriorityOf's answer.
 */
export function createHostPriority({ sys = os, log = () => {} } = {}) {
  let done = null; // { pid, level }: what was set and read back
  let failed = null; // `${pid}:${level}` of the last failure (logged once)
  return {
    tick({ pid, flagOn, onAir }) {
      if (!Number.isInteger(pid) || pid <= 0) return null;
      const level = wantedPriority({ flagOn, onAir });
      if (done && done.pid === pid && done.level === level) return null;
      const r = setPriorityOf(pid, level, sys);
      const key = `${pid}:${level}`;
      if (r.ok) {
        done = { pid, level }; failed = null;
        log(`studio priority: video engine ${r.after ?? r.target} (${onAir ? 'on air' : 'off air'}${flagOn ? '' : ', setting off'}; was ${r.before ?? 'unknown'})`);
      } else if (failed !== key) {
        failed = key;
        log(`studio priority: could not set the video engine to ${r.target} (${r.error ?? 'read back ' + (r.after ?? 'unknown')}); it keeps ${r.after ?? 'its priority'}`);
      }
      return r;
    },
    view: () => ({ pid: done?.pid ?? null, priority: done ? priorityName(done.level) : null }),
  };
}
