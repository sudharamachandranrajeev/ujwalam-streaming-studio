// SPDX-License-Identifier: GPL-3.0-or-later
// Clean gameplay recording (D413 item 1; Settings > Clips, settings.json clips.cleanGameplay, default on). The host
// records the capture card alone next to the H recording (app/host/src/outputs.h). This module reads its data file
// (data/live/clean-gameplay.json), builds the host config's cleanGameplay and the plain words Settings shows.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLEAN_GAMEPLAY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'live', 'clean-gameplay.json');
const KBPS_MIN = 1000; const KBPS_MAX = 100000; // the host's range (host_config.cpp)

/** The data file: { kbps, gbPerHour, measured: { gbPerHour, source, checked } | null }. Throws on a bad file. */
export function loadCleanGameplay(file = CLEAN_GAMEPLAY_FILE) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  if (!Number.isInteger(d?.kbps) || d.kbps < KBPS_MIN || d.kbps > KBPS_MAX) throw new Error(`clean gameplay: kbps must be a whole number ${KBPS_MIN}..${KBPS_MAX}`);
  if (typeof d.gbPerHour !== 'number' || !(d.gbPerHour > 0)) throw new Error('clean gameplay: gbPerHour must be a positive number');
  const m = d.measured;
  const measured = m && typeof m === 'object' && typeof m.gbPerHour === 'number' && m.gbPerHour > 0 ? { gbPerHour: m.gbPerHour, source: String(m.source ?? ''), checked: String(m.checked ?? '') } : null;
  return { kbps: d.kbps, gbPerHour: d.gbPerHour, measured };
}

/** The host config's cleanGameplay ({ on, kbps }), or null when the data file is not usable (the host then keeps it
 *  off and the launcher says so). on: the user's setting (settings.json clips.cleanGameplay, default true). */
export function hostCleanGameplay(on, load = loadCleanGameplay) {
  try { return { on: on !== false, kbps: load().kbps }; } catch (e) { console.log(`[studio] WARNING: data/live/clean-gameplay.json not usable (${e.message}); no clean gameplay recording`); return null; }
}

/** What Settings shows under the switch: what it does and its disk use an hour (the measured figure when there is one). */
export function cleanGameplayHint(info) {
  const gb = info?.measured?.gbPerHour ?? info?.gbPerHour;
  const disk = typeof gb === 'number' && gb > 0 ? ` Uses about ${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB more per hour.` : '';
  return 'While you record, also records the game alone from the capture card (no overlays, no face cam, the full frame), so montages show only the game.' + disk + ' Needs a free NVIDIA encoder; when none is free it is skipped and the stream is not affected.';
}

/** Settings info for the studio window: { gbPerHour, measured, hint } (null fields when the file is not usable). */
export function cleanGameplayInfo(load = loadCleanGameplay) {
  try { const i = load(); return { gbPerHour: i.gbPerHour, measured: i.measured, hint: cleanGameplayHint(i) }; } catch { return { gbPerHour: null, measured: null, hint: cleanGameplayHint(null) }; }
}
