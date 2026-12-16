// SPDX-License-Identifier: GPL-3.0-or-later
// Downloadable OBS plugins (D512 amended, user 2026-12-10): a plugin that cannot ship inside the GPL-3.0 setup (Move is
// GPL-2.0 with no "or later" notice) is offered as a download in the app. One user click fetches the official release
// zip, checks its pinned SHA-256, extracts only the pinned files with Windows tar.exe, checks every file's pinned
// SHA-256 and puts them into the user's plugin folder <root>/<id>/{bin/64bit,data}. The host loads that folder through
// --plugin-root at its next start (no hot load). Node stdlib only.
//
// Specs: data/plugins/*.json (id, name, version, licence, author, source, sourceCode, download { file, url, sha256,
// bytes }, layout { module, fromZip }, files { <packageFile>: sha256 }, packageFiles [...]).
//
// Folders:
//   root      the plugin root the host gets as --plugin-root: <user data>/obs-plugins (pluginRootFor), or the configured
//             one (UJWALAM_PLUGIN_ROOT, host.local.json pluginRoot, the dev <repo>/.vendor/obs-plugins).
//   workDir   <user data>/obs-plugins-work: one fresh folder per download (the zip and its extracted files), removed
//             afterwards. Never the system Temp folder.
//   inside root, never loaded by libobs (no <name>/bin/64bit/<name>.dll matches a dot name):
//     .staging-<id>-*   the checked files before the one rename into <root>/<id>
//     .pending-<id>     a checked copy waiting for the next host start (the running host holds the old <id> folder)
//     .remove-<id>      a file: remove <id> at the next host start (the running host holds it)
//     .old-<id>-*       the previous copy, removed right after the swap or at the next start
// applyPending runs right before every host start (launch.mjs spawnHost), when no host holds the files.
//
// Safety: HTTPS only (every redirect too), the size cap is the pinned size, the zip hash is checked before anything is
// extracted, tar.exe runs by its System32 path with an argument array (no shell, windowsHide) and extracts only the
// mapped entries, each extracted file must be a plain file inside the extraction folder, and the bytes that were hashed
// are the bytes written. Remove deletes <root>/<id> only.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemTool } from '../event-core/config.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PLUGINS_DIR = path.join(REPO, 'data', 'plugins');
export const PLUGIN_ROOT_NAME = 'obs-plugins';
export const WORK_DIR_NAME = 'obs-plugins-work';
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const REL_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/; // no segment starts with '-' or '.'
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export class PluginError extends Error {
  constructor(code, message) { super(message ?? code); this.code = code; }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** A relative path with forward slashes, no '.', '..', drive, backslash or leading slash (dir: a trailing slash). */
export function safeRel(p, { dir = false } = {}) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 200) return false;
  const body = dir ? (p.endsWith('/') ? p.slice(0, -1) : null) : p;
  if (body === null || !REL_RE.test(body)) return false;
  return body.split('/').every((s) => s !== '.' && s !== '..');
}

/** The zip entry a package file comes from (layout.fromZip: file -> file, or dir/ -> dir/). null when none maps it. */
export function zipEntryFor(spec, packageFile) {
  const map = isPlain(spec?.layout?.fromZip) ? spec.layout.fromZip : {};
  for (const [from, to] of Object.entries(map)) {
    if (from.endsWith('/') && to.endsWith('/')) {
      if (packageFile.startsWith(to)) { const e = from + packageFile.slice(to.length); return safeRel(e) ? e : null; }
    } else if (packageFile === to) return safeRel(from) ? from : null;
  }
  return null;
}

/** Why a spec cannot be installed, or null. */
export function specProblem(spec) {
  if (!isPlain(spec)) return 'not an object';
  if (typeof spec.id !== 'string' || !ID_RE.test(spec.id)) return 'bad id';
  if (spec.layout?.module !== spec.id) return 'layout.module must be the id (the host loads <root>/<module>/bin/64bit/<module>.dll)';
  const d = spec.download;
  if (!isPlain(d)) return 'no download';
  let u;
  try { u = new URL(d.url); } catch { return 'bad download url'; }
  if (u.protocol !== 'https:') return 'download url is not https';
  if (typeof d.sha256 !== 'string' || !SHA_RE.test(d.sha256)) return 'bad download sha256';
  if (!Number.isInteger(d.bytes) || d.bytes <= 0 || d.bytes > MAX_DOWNLOAD_BYTES) return 'bad download size';
  if (!isPlain(spec.layout.fromZip)) return 'no layout.fromZip';
  for (const [from, to] of Object.entries(spec.layout.fromZip)) {
    const dir = from.endsWith('/');
    if (!safeRel(from, { dir }) || !safeRel(to, { dir }) || dir !== to.endsWith('/')) return `bad layout.fromZip entry ${from}`;
  }
  if (!Array.isArray(spec.packageFiles) || spec.packageFiles.length === 0 || spec.packageFiles.length > 64) return 'no packageFiles';
  if (new Set(spec.packageFiles).size !== spec.packageFiles.length) return 'packageFiles repeat';
  for (const pf of spec.packageFiles) {
    if (!safeRel(pf)) return `bad package file ${String(pf).slice(0, 80)}`;
    if (typeof spec.files?.[pf] !== 'string' || !SHA_RE.test(spec.files[pf])) return `no pinned sha256 for ${pf}`;
    if (!zipEntryFor(spec, pf)) return `no zip entry for ${pf}`;
  }
  if (!spec.packageFiles.includes(`bin/64bit/${spec.id}.dll`)) return `packageFiles must hold bin/64bit/${spec.id}.dll`;
  return null;
}

/** The valid specs in data/plugins (sorted by id). problems: [{ file, problem }] for the ones left out. */
export function listSpecs(dir = PLUGINS_DIR, problems = []) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    let spec;
    try { spec = JSON.parse(readFileSync(path.join(dir, n), 'utf8')); } catch { problems.push({ file: n, problem: 'unreadable' }); continue; }
    const p = specProblem(spec);
    if (p) { problems.push({ file: n, problem: p }); continue; }
    out.push(spec);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The plugin root the host gets: the configured one, else <dataDir>/obs-plugins. null without either. */
export function pluginRootFor({ configured, dataDir } = {}) {
  if (typeof configured === 'string' && configured) return path.resolve(configured);
  return typeof dataDir === 'string' && dataDir ? path.join(path.resolve(dataDir), PLUGIN_ROOT_NAME) : null;
}
/** The download work folder: <dataDir>/obs-plugins-work. */
export const workDirFor = (dataDir) => path.join(path.resolve(dataDir), WORK_DIR_NAME);

const pluginDir = (spec, root) => path.join(root, spec.id);
const pendingDir = (spec, root) => path.join(root, `.pending-${spec.id}`);
const removeMarker = (spec, root) => path.join(root, `.remove-${spec.id}`);

/** p resolved inside dir (no '..' out of it); throws otherwise. */
function inside(dir, rel) {
  const p = path.resolve(dir, ...rel.split('/'));
  const r = path.relative(path.resolve(dir), p);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new PluginError('bad-path', `path outside its folder: ${rel}`);
  return p;
}

/** Bytes of a plain file (not a link, not a folder) or null. */
function plainFile(p) {
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return readFileSync(p);
  } catch { return null; }
}

/** True when every package file in dir is there and has its pinned hash. */
function filesOk(spec, dir) {
  for (const pf of spec.packageFiles) {
    const b = plainFile(inside(dir, pf));
    if (!b || sha256(b) !== spec.files[pf]) return false;
  }
  return true;
}

/** 'installed' (every package file with its pinned hash) | 'missing' (no <root>/<id>) | 'changed' (anything else). */
export function pluginState(spec, root) {
  if (!root) return 'missing';
  const dir = pluginDir(spec, root);
  if (!existsSync(dir)) return 'missing';
  return filesOk(spec, dir) ? 'installed' : 'changed';
}

/** What waits for the next host start: 'install' | 'remove' | null. */
export function pendingOf(spec, root) {
  if (!root) return null;
  if (existsSync(removeMarker(spec, root))) return 'remove';
  if (existsSync(pendingDir(spec, root))) return 'install';
  return null;
}

/** Downloads spec.download.url over HTTPS only (redirects too), at most the pinned size. -> Buffer. */
export async function downloadZip(spec, { fetchImpl = globalThis.fetch, timeoutMs = 120_000 } = {}) {
  const cap = spec.download.bytes;
  let url = spec.download.url;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u;
    try { u = new URL(url); } catch { throw new PluginError('bad-url', 'the download address is not valid'); }
    if (u.protocol !== 'https:') throw new PluginError('not-https', 'the download address is not https');
    let res;
    try { res = await fetchImpl(u.href, { redirect: 'manual', signal, headers: { accept: 'application/octet-stream', 'user-agent': 'Ujwalam' } }); } catch (e) {
      throw new PluginError('download-failed', `download failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      try { await res.body?.cancel(); } catch { /* nothing to drop */ }
      if (!loc) throw new PluginError('download-failed', 'a redirect without an address');
      url = new URL(loc, u.href).href;
      continue;
    }
    if (res.status !== 200) {
      try { await res.body?.cancel(); } catch { /* nothing to drop */ }
      throw new PluginError('download-failed', `the server answered ${res.status}`);
    }
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > cap) {
      try { await res.body?.cancel(); } catch { /* nothing to drop */ }
      throw new PluginError('too-big', 'the file is bigger than the pinned size');
    }
    const parts = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > cap) {
          try { await res.body.cancel(); } catch { /* already dropped */ }
          throw new PluginError('too-big', 'the file is bigger than the pinned size');
        }
        parts.push(Buffer.from(chunk));
      }
    }
    if (total !== cap) throw new PluginError('wrong-size', 'the file is not the pinned size');
    return Buffer.concat(parts, total);
  }
  throw new PluginError('download-failed', 'too many redirects');
}

/** Runs tar.exe with an argument array: no shell, no window. Rejects on a non-zero exit or after timeoutMs. */
function runTar(tarExe, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let err = '';
    let child;
    try { child = spawn(tarExe, args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); } catch {
      reject(new PluginError('extract-failed', 'tar could not start')); return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stderr.on('data', (d) => { if (err.length < 2000) err += String(d); });
    child.on('error', () => { clearTimeout(timer); reject(new PluginError('extract-failed', 'tar could not start')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new PluginError('extract-failed', `the zip could not be unpacked (${err.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? code})`));
    });
  });
}

const rand = () => randomBytes(4).toString('hex');
function rmQuiet(p) { try { rmSync(p, { recursive: true, force: true }); return true; } catch { return false; } }

/** Removes leftovers of earlier runs for this id (.staging-<id>-*, .old-<id>-*). */
function sweep(spec, root) {
  let names = [];
  try { names = readdirSync(root); } catch { return; }
  for (const n of names) if (n.startsWith(`.staging-${spec.id}-`) || n.startsWith(`.old-${spec.id}-`)) rmQuiet(path.join(root, n));
}

/** Puts a checked folder (same volume as root) at <root>/<id>: 'now', or 'next-start' when the old copy is in use. */
function place(spec, root, ready) {
  const dest = pluginDir(spec, root);
  rmQuiet(removeMarker(spec, root)); // an install undoes a remove that waits
  if (!existsSync(dest)) {
    renameSync(ready, dest);
    rmQuiet(pendingDir(spec, root));
    return 'now';
  }
  const old = path.join(root, `.old-${spec.id}-${rand()}`);
  try { renameSync(dest, old); } catch {
    const pend = pendingDir(spec, root);
    if (ready !== pend) { rmQuiet(pend); renameSync(ready, pend); }
    return 'next-start'; // the running host holds the old copy: swapped at the next start (applyPending)
  }
  try { renameSync(ready, dest); } catch (e) {
    try { renameSync(old, dest); } catch { /* the next start cleans up */ }
    throw new PluginError('install-failed', `the plugin folder could not be written (${String(e?.code ?? 'error').slice(0, 40)})`);
  }
  rmQuiet(old);
  if (ready !== pendingDir(spec, root)) rmQuiet(pendingDir(spec, root));
  return 'now';
}

/**
 * Downloads, checks and installs one plugin. opts: { root, workDir, fetchImpl?, tarExe?, timeoutMs? }.
 * -> { placed: 'now' | 'next-start', state, pending }. Throws PluginError (code) and leaves <root>/<id> as it was.
 */
export async function installPlugin(spec, { root, workDir, fetchImpl, tarExe, timeoutMs, platform = process.platform } = {}) {
  // The bundled plugin list (D512) names Windows builds (.dll). Linux (D529): plain message, nothing is downloaded.
  if (platform !== 'win32') throw new PluginError('not-on-this-system', 'Plugin installs here are Windows builds. On Linux, install the plugin from your package manager (for Arch: pacman or the AUR) and restart Ujwalam.');
  const problem = specProblem(spec);
  if (problem) throw new PluginError('bad-spec', problem);
  if (typeof root !== 'string' || !root || typeof workDir !== 'string' || !workDir) throw new PluginError('no-folder', 'no plugin folder');
  mkdirSync(root, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  sweep(spec, root);
  const job = mkdtempSync(path.join(workDir, `${spec.id}-`));
  let stage = null;
  try {
    const zip = await downloadZip(spec, { fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) });
    if (sha256(zip) !== spec.download.sha256) throw new PluginError('zip-hash', 'the downloaded file is not the pinned release (SHA-256 differs)');
    const zipFile = path.join(job, 'download.zip');
    writeFileSync(zipFile, zip);
    const out = path.join(job, 'x');
    mkdirSync(out);
    const entries = spec.packageFiles.map((pf) => zipEntryFor(spec, pf));
    let tar = tarExe;
    if (!tar) { try { tar = systemTool('tar.exe'); } catch { throw new PluginError('no-tar', 'Windows tar.exe was not found'); } }
    await runTar(tar, ['-xf', zipFile, '-C', out, '--', ...entries]);
    stage = mkdtempSync(path.join(root, `.staging-${spec.id}-`));
    for (const pf of spec.packageFiles) {
      const b = plainFile(inside(out, zipEntryFor(spec, pf)));
      if (!b) throw new PluginError('file-missing', `${pf} is not in the zip as a plain file`);
      if (sha256(b) !== spec.files[pf]) throw new PluginError('file-hash', `${pf} is not the pinned file (SHA-256 differs)`);
      const dst = inside(stage, pf);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, b); // the bytes that were checked, not a second read
    }
    const placed = place(spec, root, stage);
    stage = null;
    return { placed, state: pluginState(spec, root), pending: pendingOf(spec, root) };
  } finally {
    rmQuiet(job);
    if (stage) rmQuiet(stage);
  }
}

/** Removes <root>/<id> (only that). -> 'now' | 'next-start' (the running host holds it; removed at the next start). */
export function removePlugin(spec, { root } = {}) {
  if (typeof spec?.id !== 'string' || !ID_RE.test(spec.id)) throw new PluginError('bad-spec', 'bad id');
  if (typeof root !== 'string' || !root) throw new PluginError('no-folder', 'no plugin folder');
  rmQuiet(pendingDir(spec, root));
  const dest = pluginDir(spec, root);
  if (!existsSync(dest)) { rmQuiet(removeMarker(spec, root)); return 'now'; }
  const old = path.join(root, `.old-${spec.id}-${rand()}`);
  try { renameSync(dest, old); } catch {
    writeFileSync(removeMarker(spec, root), `${new Date().toISOString()}\n`);
    return 'next-start';
  }
  rmQuiet(removeMarker(spec, root));
  rmQuiet(old);
  return 'now';
}

/** Right before a host start (nothing holds the files): a waiting remove or install is done, leftovers go. Never
 *  throws. -> [{ id, did: 'removed' | 'installed' | 'dropped' | 'failed' }]. */
export function applyPending(specs, root) {
  const out = [];
  if (typeof root !== 'string' || !root || !existsSync(root)) return out;
  for (const spec of specs ?? []) {
    try {
      if (existsSync(removeMarker(spec, root))) {
        const r = removePlugin(spec, { root });
        out.push({ id: spec.id, did: r === 'now' ? 'removed' : 'failed' });
      } else if (existsSync(pendingDir(spec, root))) {
        if (!filesOk(spec, pendingDir(spec, root))) { rmQuiet(pendingDir(spec, root)); out.push({ id: spec.id, did: 'dropped' }); } else {
          const r = place(spec, root, pendingDir(spec, root));
          out.push({ id: spec.id, did: r === 'now' ? 'installed' : 'failed' });
        }
      }
      sweep(spec, root);
    } catch { out.push({ id: spec.id, did: 'failed' }); }
  }
  return out;
}

/** What the UI shows per plugin (no paths). */
export function pluginView(spec, root) {
  return {
    id: spec.id, name: spec.name ?? spec.id, version: spec.version ?? null, licence: spec.licence ?? null, author: spec.author ?? null,
    source: spec.source ?? null, sourceCode: spec.sourceCode?.url ?? null, bytes: spec.download.bytes,
    state: pluginState(spec, root), pending: pendingOf(spec, root),
  };
}
