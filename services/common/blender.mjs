// SPDX-License-Identifier: GPL-3.0-or-later
// D499: where Blender is (the 3D kill snaps, BeatDrop's 3D titles and kill effects, the snap element library). The one
// lookup order in Ujwalam; the Python clip worker gets its answer through UJWALAM_BLENDER (services/studio-ui/
// record-clips.mjs sets it for each clip job; services/clip/beatdrop_title3d.py settings reads it first).
//   1. UJWALAM_BLENDER (a path set by hand, or by the studio for its clip worker)
//   2. the copy Settings downloaded ("Get 3D snaps"): <data root>\models\blender\<root>\blender.exe, only when its
//      ready marker matches (written after the zip's SHA-256 was checked and the folder was unpacked; downloads.mjs)
//   3. the repo's .vendor\blender-<5+>.* (a development checkout)
//   4. %ProgramFiles%\Blender Foundation\Blender <5+>.*
// Version 5 or newer only (the scripts are tested on 5.3). Node stdlib.
//   findBlender({ env, repo, modelsDir })  -> blender.exe path | null
//   modelsDirFor({ env, dataDir })         -> <data root>\models (UJWALAM_MODELS_DIR, else next to the data folder) | null
//   blenderItem(repo)                       -> the data/downloads/blender-3d-snaps.json item | null
//   downloadedBlender(modelsDir, item)      -> the downloaded blender.exe when ready | null
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReady } from '../studio-ui/downloads.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BLENDER_ITEM_ID = 'blender-3d-snaps';

/** The download item for Blender (data/downloads/blender-3d-snaps.json), or null when it cannot be read. */
export function blenderItem(repo = REPO) {
  try {
    const j = JSON.parse(readFileSync(path.join(repo, 'data', 'downloads', `${BLENDER_ITEM_ID}.json`), 'utf8'));
    return (j.items ?? []).find((x) => x?.id === BLENDER_ITEM_ID && x.unpack) ?? null;
  } catch { return null; }
}

/** <data root>\models: UJWALAM_MODELS_DIR (the installed launcher sets it), else the models folder next to dataDir (the
 *  same root the studio's download manager uses, services/studio-ui/server.mjs downloadsRoot), else null. */
export function modelsDirFor({ env = process.env, dataDir = null } = {}) {
  if (env.UJWALAM_MODELS_DIR) return path.resolve(env.UJWALAM_MODELS_DIR);
  return typeof dataDir === 'string' && dataDir ? path.join(path.dirname(path.resolve(dataDir)), 'models') : null;
}

/** The blender.exe Settings downloaded, when its ready marker matches; else null. */
export function downloadedBlender(modelsDir, item = blenderItem()) {
  if (!modelsDir || !item) return null;
  const dataRoot = path.dirname(path.resolve(modelsDir));
  try {
    if (!isReady(dataRoot, item)) return null;
  } catch { return null; }
  return path.join(dataRoot, ...item.dest.split('/'), item.unpack.root, item.unpack.exe);
}

const verOf = (name, re) => { const m = re.exec(name); return m ? [Number(m[1]), Number(m[2] ?? 0)] : null; };
const byVersionDesc = (re) => (a, b) => { const x = verOf(a, re); const y = verOf(b, re); return y[0] - x[0] || y[1] - x[1]; };

/** blender.exe of version 5 or newer, in the order above. downloaded: test seam (modelsDir -> path | null). -> path | null */
export function findBlender({ env = process.env, repo = REPO, modelsDir = env.UJWALAM_MODELS_DIR ?? null, exists = existsSync, list = readdirSync, downloaded = downloadedBlender } = {}) {
  const c = [];
  // the same rule as the clip worker (beatdrop_title3d.py): an absolute path to a file named blender.exe, else skipped
  const set = env.UJWALAM_BLENDER;
  if (set && path.isAbsolute(set) && path.basename(set).toLowerCase() === 'blender.exe') c.push(set);
  if (modelsDir) { const d = downloaded(modelsDir); if (d) c.push(d); }
  const scan = (dir, re) => { try { for (const n of list(dir).filter((x) => (verOf(x, re)?.[0] ?? 0) >= 5).sort(byVersionDesc(re))) c.push(path.join(dir, n, 'blender.exe')); } catch { /* not there */ } };
  scan(path.join(repo, '.vendor'), /^blender-(\d+)\.(\d+)/i);
  if (env.ProgramFiles) scan(path.join(env.ProgramFiles, 'Blender Foundation'), /^Blender (\d+)\.(\d+)/i);
  return c.find((p) => { try { return exists(p); } catch { return false; } }) ?? null;
}
