#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Stages the Linux program folder (D529, Arch package; packaging/linux/PKGBUILD runs it in package()):
//   node tools/package/stage-linux.mjs --out DIR --host-exe FILE --studio-exe FILE --profile FILE [--n N]
// DIR becomes /opt/ujwalam in the package. It holds the same repo files as the Windows package (tools/package/manifest.mjs
// repoFiles: services, UI, registry, data at their repo paths), bin/ujwalam-host, studio/ujwalam-studio, release.json,
// package.json, README.txt, HOW-TO.md, the build's changelog section and notices/. No OBS runtime, Qt, Node or Python
// ships: the package depends on the Arch obs-studio, qt6 and nodejs packages.
// Checks, any failure stops and the caller's package step fails: the import closure and data references of the
// packaged .mjs files, the Windows package's allowlist and forbidden-path rules on the repo files, both binaries
// must be ELF x86-64, and the private-term scan (tools/git-hooks/private-scan.mjs scan-files) over every staged text
// file with the profile (fails closed without one).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowProblems, dataRefProblems, fontNamesFromLicenceDoc, forbiddenProblems, importProblems, repoFiles } from './manifest.mjs';
import { changelogExcerpt, releaseInfo } from './build-alpha.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** True when buf starts like an x86-64 ELF executable (pure; tested). */
export function isElf64(buf) {
  return buf.length >= 20 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46 && buf[4] === 2 && buf.readUInt16LE(18) === 0x3e;
}

/** The pacman pkgver for a release version: pacman forbids '-' in pkgver, so "1.0.0-alpha.5" becomes "1.0.0_alpha.5". */
export const pkgverOf = (version) => String(version).replace(/-/g, '_');

/** The README.txt of the Linux package (pure; tested). */
export function linuxReadme({ version }) {
  return [
    `Ujwalam ${version} for Linux (Arch / Omarchy)`,
    '',
    'Start: the "Ujwalam" entry in the app launcher, or run "ujwalam" in a terminal.',
    'Your settings, scenes and recordings: ~/.local/share/ujwalam (kept when you update or remove the package).',
    'Stream keys: your desktop keyring (Secret Service), never in a file.',
    'Update: install the newer ujwalam-<version>-x86_64.pkg.tar.zst with "sudo pacman -U <file>".',
    'Remove: "sudo pacman -R ujwalam" (your data folder stays; delete it yourself if you want it gone).',
    '',
    'Not on Linux yet: global hotkeys, per-app sound, face tracking, GPU clip models, in-app updates.',
    '',
  ].join('\n');
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    o[argv[i].slice(2)] = argv[i + 1];
    i++;
  }
  return o;
}

export function stageLinux(opts) {
  const log = opts.log ?? ((s) => console.log(`[stage-linux] ${s}`));
  const out = path.resolve(opts.out);
  const hostExe = path.resolve(opts.hostExe);
  const studioExe = path.resolve(opts.studioExe);
  const profile = opts.profile ? path.resolve(opts.profile) : null;
  if (!profile || !existsSync(profile)) throw new Error('private-term scan needs a profile (--profile); failing closed');
  for (const f of [hostExe, studioExe]) {
    if (!existsSync(f)) throw new Error(`not found: ${f}`);
    if (!isElf64(readFileSync(f).subarray(0, 64))) throw new Error(`not an x86-64 Linux program: ${f}`);
  }
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`);
  const { rel, version, changelog } = releaseInfo(REPO, opts.n);

  const repoRel = repoFiles(REPO);
  const imp = importProblems(REPO, repoRel);
  if (imp.length) throw new Error(`import closure:\n  ${imp.join('\n  ')}`);
  const dref = dataRefProblems(REPO, repoRel);
  if (dref.length) throw new Error(`data files read at run time but not packaged:\n  ${dref.join('\n  ')}`);
  const fontNames = fontNamesFromLicenceDoc(readFileSync(path.join(REPO, 'docs', 'licence-headers.md'), 'utf8'));
  const generated = ['release.json', 'package.json', 'README.txt', 'HOW-TO.md', changelog, 'notices/GPL-3.0.txt', 'notices/LGPL-3.0.txt'];
  const problems = [...allowProblems([...repoRel, ...generated]), ...forbiddenProblems(repoRel, { fontNames })];
  if (problems.length) throw new Error(`package checks failed:\n  ${problems.join('\n  ')}`);

  const staged = [];
  const put = (relPath, { src, text, mode } = {}) => {
    const abs = path.join(out, ...relPath.split('/'));
    mkdirSync(path.dirname(abs), { recursive: true });
    if (src) copyFileSync(src, abs); else writeFileSync(abs, text);
    if (mode) chmodSync(abs, mode);
    staged.push({ rel: relPath, abs, binary: mode === 0o755 });
  };
  for (const r of repoRel) put(r, { src: path.join(REPO, ...r.split('/')) });
  put('bin/ujwalam-host', { src: hostExe, mode: 0o755 });
  put('studio/ujwalam-studio', { src: studioExe, mode: 0o755 });
  const release = {
    product: rel.product, version, platform: 'linux-x86_64', nodeMin: rel.nodeMin, obsRuntime: 'system (Arch obs-studio)',
    hostExeSha256: sha256(readFileSync(hostExe)), studioExeSha256: sha256(readFileSync(studioExe)),
  };
  put('release.json', { text: `${JSON.stringify(release, null, 2)}\n` });
  put('package.json', { text: `${JSON.stringify({ name: 'ujwalam', version, private: true, license: 'GPL-3.0-or-later', type: 'module', engines: { node: `>=${rel.nodeMin}` } }, null, 2)}\n` });
  put('README.txt', { text: linuxReadme({ version }) });
  put('HOW-TO.md', { src: path.join(REPO, 'docs', 'how-to.md') });
  put(changelog, { text: changelogExcerpt(readFileSync(path.join(REPO, 'data', 'release', changelog), 'utf8'), version) });
  put('notices/GPL-3.0.txt', { src: path.join(REPO, 'docs', 'licenses', 'GPL-3.0.txt') });
  put('notices/LGPL-3.0.txt', { src: path.join(REPO, 'docs', 'licenses', 'LGPL-3.0.txt') });

  // Private-term scan over every staged text file (the two binaries are ours too, but compiled: their strings come from
  // the scanned sources).
  const scanner = path.join(REPO, 'tools', 'git-hooks', 'private-scan.mjs');
  const texts = staged.filter((f) => !f.binary).map((f) => f.abs);
  for (let i = 0; i < texts.length; i += 40) {
    const r = spawnSync(process.execPath, [scanner, '--profile', profile, 'scan-files', ...texts.slice(i, i + 40)], { cwd: REPO, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`private-term scan failed:\n${`${r.stdout}${r.stderr}`.trim()}`);
  }
  log(`${version}: ${staged.length} files in ${out} (private scan: ${texts.length} text files clean)`);
  return { version, pkgver: pkgverOf(version), files: staged.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const a = args(process.argv.slice(2));
    if (process.argv.includes('--print-pkgver')) {
      console.log(pkgverOf(releaseInfo(REPO).version));
    } else {
      stageLinux({ out: a.out, hostExe: a['host-exe'], studioExe: a['studio-exe'], profile: a.profile, n: a.n ? Number(a.n) : undefined });
    }
  } catch (e) { console.error(`[stage-linux] ${e.message}`); process.exit(1); }
}
