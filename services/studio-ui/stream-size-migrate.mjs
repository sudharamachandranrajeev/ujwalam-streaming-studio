// SPDX-License-Identifier: GPL-3.0-or-later
// D454 (release 1.0 phase 1, "Smooth stream"): YouTube at its real size. The stream of 2026-11-28 sent the 1920x1080
// canvas GPU-scaled up to 2560x1440 at 34 Mbps and the portrait canvas up to 1440x2560; with two-pass encoding on three
// NVENC rungs that skipped 25-33 % of frames for encoding lag. The user approved (2026-11-29) going back to the real
// canvas size: main 1080p at YouTube's recommended 1080p60 bitrate (data/platforms/youtube.json), portrait 1080x1920.
//
// One-time move of a saved stream-setup.json: a main output larger than 1080p becomes 1080p with the recommended
// bitrate for its frame rate (when the platform lists one; else the bitrate stays), a portrait output larger than
// 1080x1920 becomes 1080x1920 (portraitOutput removed = the stream-options default), its bitrate capped at the main one.
// Outputs with their own size (Twitch, Kick) are left as they are. A marker file (<dataDir>/outputs/
// stream-size-migrated.json: date, before and after) makes it run once, so a later 2K choice in Settings > Stream stays.
// A setup the checks refuse is left as it is (no marker; tried again at the next start). No setup file: nothing to move
// (a new setup is seeded from the 1080p live plan), the marker is written.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readOptions, readSetup, recommendedKbps, writeSetup } from './stream-setup.mjs';

export const SIZE_MIGRATED_FILE = path.join('outputs', 'stream-size-migrated.json');
export const TARGET_OUTPUT = '1080p';

/** The setup after the move (pure): { setup, changed: [plain sentences] }. */
export function sizeMigration(setup, { options = readOptions(), kbps = recommendedKbps() } = {}) {
  const v = { ...setup.video };
  const changed = [];
  const res = (id) => options.resolutions.find((r) => r.id === id);
  const target = res(TARGET_OUTPUT);
  const main = res(v.output);
  if (main && target && Math.min(main.w, main.h) > Math.min(target.w, target.h)) {
    const rec = kbps[`${TARGET_OUTPUT}${v.fps}`];
    changed.push(`main stream ${main.w}x${main.h} -> ${target.w}x${target.h}${Number.isInteger(rec) ? `, ${v.bitrateKbps} -> ${rec} kbps` : ''}`);
    v.output = TARGET_OUTPUT;
    if (Number.isInteger(rec)) v.bitrateKbps = rec;
  }
  if (v.portraitOutput !== undefined) {
    const p = (options.portraitResolutions ?? []).find((r) => r.id === v.portraitOutput);
    const def = options.portrait;
    if (!p || Math.min(p.w, p.h) > Math.min(def.w, def.h)) {
      changed.push(`portrait stream ${p ? `${p.w}x${p.h}` : v.portraitOutput} -> ${def.w}x${def.h}`);
      delete v.portraitOutput;
      if (v.portraitBitrateKbps > v.bitrateKbps) { changed.push(`portrait ${v.portraitBitrateKbps} -> ${v.bitrateKbps} kbps`); v.portraitBitrateKbps = v.bitrateKbps; }
    }
  }
  return { setup: { ...setup, video: v }, changed };
}

/** opts: { log?, options?, now? } -> { changed: string[], skipped?: 'already' | 'no-setup' | 'refused', problems? } */
export function migrateStreamSize(dataDir, opts = {}) {
  const log = opts.log ?? (() => {});
  const marker = path.join(dataDir, SIZE_MIGRATED_FILE);
  if (existsSync(marker)) return { changed: [], skipped: 'already' };
  const options = opts.options ?? readOptions();
  const writeMarker = (body) => {
    mkdirSync(path.dirname(marker), { recursive: true });
    writeFileSync(`${marker}.tmp`, `${JSON.stringify({ migratedAt: new Date((opts.now ?? Date.now)()).toISOString(), ...body }, null, 2)}\n`);
    renameSync(`${marker}.tmp`, marker);
  };
  const { exists, setup } = readSetup(dataDir, { options });
  if (!exists) { writeMarker({ changed: [] }); return { changed: [], skipped: 'no-setup' }; }
  const m = sizeMigration(setup, { options });
  if (m.changed.length) {
    const w = writeSetup(dataDir, m.setup, { options, upscale: true });
    if (!w.ok) {
      log(`WARNING: stream size not moved to 1080p: ${w.problems.map((x) => x.message).join('; ').slice(0, 200)}`);
      return { changed: [], skipped: 'refused', problems: w.problems };
    }
    log(`Settings > Stream: ${m.changed.join('; ')} (one time, for a smooth stream; 2K can be picked again in Settings > Stream)`);
  }
  writeMarker({ changed: m.changed, before: { output: setup.video.output, bitrateKbps: setup.video.bitrateKbps, portraitOutput: setup.video.portraitOutput ?? null, portraitBitrateKbps: setup.video.portraitBitrateKbps } });
  return { changed: m.changed };
}
