// SPDX-License-Identifier: GPL-3.0-or-later
// D453 (release 1.0 phase 3): Facebook and Instagram became normal outputs of Settings > Stream. The old side path had
// two flags (facebook-live, instagram-live, on by default since D447) and Go live ticks (<dataDir>/outputs/
// golive-extras.json). This one-time move puts an output in the setup for each platform whose flag was on and that was
// used: ticked in the Go live window, a Facebook live video made before (outputs/facebook-live-state.json exists) or an
// Instagram key pasted (instagram-key.json savedAt). Files only: Credential Manager is not read. The output is switched on when it was ticked. Nothing
// stored is touched: the Page token and the Instagram key stay where they are, under the same names the outputs use.
// A marker file (<dataDir>/outputs/live-extras-migrated.json, a date only) makes it run once, so a removed output stays
// removed. A setup that refuses the change is left as it is and the move is tried again at the next start.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readKeyState } from '../outputs/instagram.mjs';
import { STATE_NAME as FB_STATE } from '../posting/facebook-live.mjs';
import { readOptions, readSetup, writeSetup } from './stream-setup.mjs';

export const MIGRATED_FILE = path.join('outputs', 'live-extras-migrated.json');
const OLD_TICKS = path.join('outputs', 'golive-extras.json');
const OLD_FLAGS = { facebook: 'facebook-live', instagram: 'instagram-live' };

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

/** The old flag's value: settings.json features, else flags.local.json, else its default (on since D447). Pure read. */
export function oldFlagOn(dataDir, id) {
  const feat = readJson(path.join(dataDir, 'settings.json'))?.features?.[id];
  if (typeof feat === 'boolean') return feat;
  const local = readJson(path.join(dataDir, 'flags.local.json'))?.flags?.[id];
  if (typeof local === 'boolean') return local;
  return true;
}

/** The old Go live ticks ({ facebook, instagram } booleans). */
export function oldTicks(dataDir) {
  const j = readJson(path.join(dataDir, OLD_TICKS));
  return { facebook: j?.facebook === true, instagram: j?.instagram === true };
}

/**
 * opts: { log?, options?, now? }.
 * -> { moved: string[], skipped?: 'already' | 'refused', problems? }
 */
export async function migrateLiveExtras(dataDir, opts = {}) {
  const log = opts.log ?? (() => {});
  const marker = path.join(dataDir, MIGRATED_FILE);
  if (existsSync(marker)) return { moved: [], skipped: 'already' };
  const ticks = oldTicks(dataDir);
  const want = {
    facebook: oldFlagOn(dataDir, OLD_FLAGS.facebook) && (ticks.facebook || existsSync(path.join(dataDir, 'outputs', FB_STATE))),
    instagram: oldFlagOn(dataDir, OLD_FLAGS.instagram) && (ticks.instagram || readKeyState(dataDir).savedAt !== null),
  };
  const options = opts.options ?? readOptions();
  const { setup } = readSetup(dataDir, { options });
  const add = [];
  for (const id of ['facebook', 'instagram']) {
    if (!want[id] || setup.outputs.some((o) => o.platform === id || o.id === id)) continue;
    const p = options.platforms.find((x) => x.id === id);
    add.push({ id, name: p?.label ?? id, platform: id, canvas: p?.canvases?.[0] ?? (id === 'instagram' ? 'V' : 'H'), enabled: ticks[id] });
  }
  if (add.length) {
    const w = writeSetup(dataDir, { ...setup, outputs: [...setup.outputs, ...add] }, { options, upscale: true });
    if (!w.ok) {
      log(`WARNING: Facebook / Instagram not added to Settings > Stream: ${w.problems.map((x) => x.message).join('; ').slice(0, 200)}`);
      return { moved: [], skipped: 'refused', problems: w.problems };
    }
    log(`Settings > Stream: ${add.map((o) => o.name).join(' and ')} added as output(s) (moved from the old switches)`);
  }
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(`${marker}.tmp`, `${JSON.stringify({ migratedAt: new Date((opts.now ?? Date.now)()).toISOString(), moved: add.map((o) => o.id) }, null, 2)}\n`);
  renameSync(`${marker}.tmp`, marker);
  return { moved: add.map((o) => o.id) };
}
