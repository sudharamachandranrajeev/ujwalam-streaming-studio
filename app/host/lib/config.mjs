// SPDX-License-Identifier: GPL-3.0-or-later
// Resolves where the host exe, the OBS runtime and the host data live. No user paths are hardcoded:
//   explicit option > environment > app/host/host.local.json (gitignored; template host.example.json) > default.
//   buildDir   UJWALAM_HOST_BUILD     "buildDir"   default <repo>/out/host/build (a second dir lets you build while
//                                                 another host from the first dir is running)
//   exe        UJWALAM_HOST_EXE       "exe"        default <buildDir>/ujwalam-host.exe (Linux: <buildDir>/ujwalam-host)
//   runtime    UJWALAM_OBS_RUNTIME    "obsRuntime" required on Windows (vendored OBS runtime dir); Linux default /usr,
//                                                 the system libobs prefix (Arch obs-studio package; D529)
//   obsSource  UJWALAM_OBS_SOURCE     "obsSource"  needed only to build
//   dataDir    UJWALAM_HOST_DATA      "dataDir"    default <repo>/out/host/data (dev; gitignored)
//   discovery  UJWALAM_HOST_DISCOVERY "discovery"  default <dataDir>/host.json
//   recordings UJWALAM_HOST_RECORDINGS "recordings" default <dataDir>/recordings
//   replays    UJWALAM_HOST_REPLAYS    "replays"    default <recordings>/replay
//   overlayRoot UJWALAM_OVERLAY_ROOT  "overlayRoot" default <repo>/legacy (the overlay folder: overlays/, brand/, kit/;
//                                                 read-only, gitignored). overlayScript is app/host/overlay/child.mjs
//   pluginRoot UJWALAM_PLUGIN_ROOT   "pluginRoot" default <repo>/.vendor/obs-plugins in a git checkout (D512 bundled plugins)
// Relative paths in host.local.json resolve against the repo root.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** null when dir is a usable overlay root (it holds overlays/), else a short reason. A root one level too deep
 *  (…/legacy/overlays) serves every legacy page and its brand/kit styles as 404, so overlays render blank. */
export function overlayRootProblem(dir) {
  if (!dir || !existsSync(dir)) return 'overlay root not found (UJWALAM_OVERLAY_ROOT or "overlayRoot" in app/host/host.local.json)';
  if (!existsSync(path.join(dir, 'overlays'))) return `overlay root ${dir} has no overlays/ folder: point it at the folder that holds overlays/, brand/ and kit/ (default <repo>/legacy)`;
  return null;
}

export const HOST_DIR =path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(HOST_DIR, '..', '..');

function local() {
  const f = path.join(HOST_DIR, 'host.local.json');
  if (!existsSync(f)) return {};
  return JSON.parse(readFileSync(f, 'utf8'));
}

/** The host exe's file name on this platform (D529: no .exe on Linux). */
export const hostExeName = (platform = process.platform) => (platform === 'win32' ? 'ujwalam-host.exe' : 'ujwalam-host');
/** The OBS runtime used when none is configured: none on Windows (a vendored runtime is required), /usr on Linux. */
export const defaultRuntime = (platform = process.platform) => (platform === 'linux' ? '/usr' : undefined);

export function resolveConfig(opts = {}) {
  const l = local();
  const pick = (opt, envName, key, def) => {
    const v = opt ?? (process.env[envName] || undefined) ?? l[key] ?? def;
    return v == null ? undefined : path.resolve(REPO_ROOT, v);
  };
  const buildDir = pick(opts.buildDir, 'UJWALAM_HOST_BUILD', 'buildDir', path.join('out', 'host', 'build'));
  const exe = pick(opts.exe, 'UJWALAM_HOST_EXE', 'exe', path.join(buildDir, hostExeName()));
  const runtime = pick(opts.runtime, 'UJWALAM_OBS_RUNTIME', 'obsRuntime', defaultRuntime());
  const obsSource = pick(opts.obsSource, 'UJWALAM_OBS_SOURCE', 'obsSource', undefined);
  const dataDir = pick(opts.dataDir, 'UJWALAM_HOST_DATA', 'dataDir', path.join('out', 'host', 'data'));
  const discovery = pick(opts.discovery, 'UJWALAM_HOST_DISCOVERY', 'discovery', path.join(dataDir, 'host.json'));
  const recordings = pick(opts.recordings, 'UJWALAM_HOST_RECORDINGS', 'recordings', path.join(dataDir, 'recordings'));
  const replays = pick(opts.replays, 'UJWALAM_HOST_REPLAYS', 'replays', path.join(recordings, 'replay'));
  const overlayRoot = pick(opts.overlayRoot, 'UJWALAM_OVERLAY_ROOT', 'overlayRoot', 'legacy');
  const overlayScript = path.join(HOST_DIR, 'overlay', 'child.mjs');
  // D512: extra OBS module root (<root>/<module>/{bin/64bit,data}); dev default <repo>/.vendor/obs-plugins when present.
  const pluginRoot = pick(opts.pluginRoot, 'UJWALAM_PLUGIN_ROOT', 'pluginRoot', undefined)
    ?? (existsSync(path.join(REPO_ROOT, '.vendor', 'obs-plugins')) && existsSync(path.join(REPO_ROOT, '.git')) ? path.join(REPO_ROOT, '.vendor', 'obs-plugins') : undefined);
  return { exe, runtime, obsSource, dataDir, discovery, recordings, replays, buildDir, overlayRoot, overlayScript, pluginRoot };
}
