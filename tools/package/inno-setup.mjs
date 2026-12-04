// SPDX-License-Identifier: GPL-3.0-or-later
// Builds the Inno Setup installer Ujwalam-Setup-<version>.exe (2026-12-04; replaces the single-file setup of
// app/setup) from build-alpha.mjs's staged build, with the Inno Setup 6 compiler in .vendor/innosetup (ISCC.exe; or
// UJWALAM_ISCC). The script is tools/package/ujwalam.iss. Writes <exe>.sha256 next to it and keeps the newest KEEP
// setups (single-setup.mjs pruneSetups). The compiler runs hidden, below-normal priority, 4 compression threads.
//   node tools/package/inno-setup.mjs --stage DIR --version X.Y.Z [--out-dir DIR] [--name NAME] [--num-version X.Y.Z.B]
//                                     [--version-dir X.Y.Z]
//   (normally called by build-alpha.mjs; --name, --num-version and --version-dir make test builds such as a rebuilt
//   "1.0.2+1": --version 1.0.2+1 --version-dir 1.0.2 --num-version 1.0.2.1, the Sandbox upgrade check)
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersion } from '../../services/common/version.mjs';
import { BUILD_MARKER } from './inno-post.mjs';
import { pruneSetups, setupName } from './single-setup.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ISS = path.join(REPO, 'tools', 'package', 'ujwalam.iss');
export const ICON = path.join(REPO, 'app', 'studio', 'res', 'ujwalam.ico');

export function isccPath(env = process.env) {
  return env.UJWALAM_ISCC ? path.resolve(env.UJWALAM_ISCC) : path.join(REPO, '.vendor', 'innosetup', 'ISCC.exe');
}

/** "1.0.2" -> "1.0.2.0"; "0.1.0-alpha.7" -> "0.1.0.7" (the exe's four-number version info). */
export function numVersion(version) {
  const v = parseVersion(version);
  if (!v) throw new Error(`not a version: ${version}`);
  return `${v.major}.${v.minor}.${v.patch}.${v.alpha ?? 0}`;
}

/** ISCC arguments (pure; tested). */
export function isccArgs({ stage, version, versionDir = version, outDir, name, num }) {
  return ['/Q', `/DAppVersion=${version}`, `/DVersionDir=${versionDir}`, `/DNumVersion=${num ?? numVersion(version)}`,
    `/DStage=${stage}`, `/DIconFile=${ICON}`, `/DOutDir=${outDir}`, `/DOutName=${name ?? path.basename(setupName(version), '.exe')}`, ISS];
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

/** Compiles the installer. Returns { file, bytes, sha256, deleted, seconds }. */
export async function buildInnoSetup({ stage, version, versionDir, outDir, name, num, log = () => {}, prune = true }) {
  const iscc = isccPath();
  if (!existsSync(iscc)) throw new Error(`Inno Setup compiler not found: ${iscc} (vendor Inno Setup 6 into .vendor/innosetup, or set UJWALAM_ISCC)`);
  for (const f of ['ujwalam-start.exe', 'Ujwalam.cmd', 'ujwalam.ico', 'release.json', 'tools/package/inno-post.mjs', 'runtime/node/node.exe']) {
    if (!existsSync(path.join(stage, ...f.split('/')))) throw new Error(`staged build has no ${f}`);
  }
  const args = isccArgs({ stage, version, versionDir, outDir, name, num });
  const t0 = Date.now();
  const out = [];
  const code = await new Promise((resolve, reject) => {
    const c = spawn(iscc, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* still runs */ }
    c.stdout.on('data', (d) => out.push(String(d)));
    c.stderr.on('data', (d) => out.push(String(d)));
    c.on('error', reject);
    c.on('exit', (x) => resolve(x));
  });
  if (code !== 0) throw new Error(`ISCC failed (exit ${code}):\n${out.join('').trim().split(/\r?\n/).slice(-20).join('\n')}`);
  const file = path.join(outDir, `${name ?? path.basename(setupName(version), '.exe')}.exe`);
  const sha = await hashFile(file);
  writeFileSync(`${file}.sha256`, `${sha}  ${path.basename(file)}\n`);
  const bytes = statSync(file).size;
  const seconds = (Date.now() - t0) / 1000;
  log(`wrote ${file} (${(bytes / 1048576).toFixed(1)} MiB, sha256 ${sha}, ${seconds.toFixed(0)} s)`);
  const deleted = prune ? pruneSetups(outDir, { log }) : [];
  writeBuildMarker(outDir);
  return { file, bytes, sha256: sha, deleted, seconds };
}

/**
 * Writes outDir\ujwalam-build.json naming every Ujwalam-Setup-*.exe there with the SHA-256 of its .sha256 file (both
 * written by this build). The installer sets the studio's update folder only to a folder with this marker
 * (inno-post.mjs notBuildFolder). Returns the marker's content.
 */
export function writeBuildMarker(outDir) {
  const setups = {};
  for (const n of readdirSync(outDir).filter((x) => /^Ujwalam-Setup-.+\.exe$/i.test(x)).sort()) {
    try {
      const sha = readFileSync(path.join(outDir, `${n}.sha256`), 'utf8').trim().slice(0, 64).toLowerCase();
      if (/^[0-9a-f]{64}$/.test(sha)) setups[n] = sha;
    } catch { /* no checksum: not listed */ }
  }
  const m = { note: 'Ujwalam build folder (tools/package/inno-setup.mjs): setups built here and their SHA-256', setups };
  writeFileSync(path.join(outDir, BUILD_MARKER), `${JSON.stringify(m, null, 2)}\n`);
  return m;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = {};
  for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  try {
    if (!a.stage || !a.version) throw new Error('usage: --stage DIR --version X.Y.Z [--out-dir DIR] [--name NAME] [--num-version X.Y.Z.B]');
    const r = await buildInnoSetup({ stage: path.resolve(a.stage), version: a.version, versionDir: a['version-dir'], outDir: path.resolve(a['out-dir'] ?? path.join(REPO, 'out', 'dist')),
      name: a.name, num: a['num-version'], prune: !a.name, log: (s) => console.log(`[inno] ${s}`) });
    console.log(JSON.stringify(r, null, 2));
  } catch (e) { console.error(`[inno] FAILED: ${e.message}`); process.exit(1); }
}
