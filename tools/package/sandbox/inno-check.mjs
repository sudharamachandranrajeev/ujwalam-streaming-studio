#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Clean-PC check of the Inno Setup installer (2026-12-04) in Windows Sandbox, networking off. in-sandbox-inno.ps1 runs
// these scenarios in order on a fresh Windows (one folder, updated in place, from 1.0.4 on: D481):
//   a  fresh install into "C:\Test Folder\Ujwalam" (a path with a space): ujwalam-install.json, program\, no version
//      folder, no current.txt; then the first start from the desktop shortcut: the app must use
//      C:\Test Folder\Ujwalam\data and never %LOCALAPPDATA%\Ujwalam
//   e  file system (C:\ outside C:\Windows) and registry (HKCU, HKLM\SOFTWARE) before and after install a: nothing
//      outside the chosen folder except the shortcuts and the HKCU uninstall key
//   d1 uninstall a, keeping the settings (the default): only data\ is left; r: a new install into that folder is
//      accepted and uses the kept settings, then is uninstalled again (keeping them)
//   m  migration: the 1.0.3 setup (--prev, version folders) installs into "C:\Ujwalam M", an older version folder and
//      previous.txt are added; the new setup over it: one folder, version folders, current.txt and previous.txt gone,
//      data\ and a folder of the user's own kept; it starts; uninstall keeps data\
//   b  the old setup 1.0.1 installs into %LOCALAPPDATA%\Ujwalam; then the new installer's wizard is clicked through
//      (keyboard, screenshots of every page, D483): the earlier install is found, a fresh copy into another folder,
//      its data moved (Move and the default groups); the old install's files outside data\ are the same after, and
//      the moved settings point at the new folder. Before the wizard, f: the setup is started the way the 1.0.1 studio's
//      "Update available" starts it (hidden, --update --quiet --next-start --install-root): exit 15 at once, nothing changed
//   g  the "+1" test update started by the installed build's own setup-update.mjs, from a node.exe inside the
//      program folder (studio-update-sim.mjs, the studio's POST): the setup is that node's child and must not close or
//      kill itself, and replaces the program folder once that node has ended
//   c  with Ujwalam running, the "+1" test installer updates the same folder the way the studio's "Update
//      available" button does (/SILENT /CLOSEAPPLICATIONS /STARTAFTER ...): a file planted in program\ is gone (no
//      stale file), settings kept, Ujwalam open again
//   d2 uninstall with /DELETEDATA: the folder is gone; the old install is as b left it
//   i  D483: a fresh copy into "C:\Ujwalam I" with the data moved from another Ujwalam folder (/IMPORTFROM /IMPORT=move):
//      the default groups moved, clip work folders and logs left, the post ledger repointed, no journal left
//   j  the same with /IMPORT=copy /GROUPS=settings,posting: the source unchanged, only those groups copied
//   k  repair (/REPAIR) of i: a deleted program file back, a planted one gone, data\ untouched
//   l  "Start Ujwalam when Windows starts" (/MERGETASKS=startup): the HKCU Run entry; then an uninstall with
//      /DELETEGROUPS=logs,clipwork: only those removed, the other data kept, the Run entry gone
//   node tools/package/sandbox/inno-check.mjs --new FILE --plus1 FILE [--prev FILE] [--old FILE] [--version 1.0.5]
//     [--plus1-version 1.0.5+1] [--out DIR] [--timeout-min 90] [--keep-open]
//   (--new: this version's setup; --plus1: a test build of it with --version X.Y.Z+1; --prev: the 1.0.3 setup with
//   version folders; --old: the 1.0.1 single-file setup). The build keeps only the newest setups in outdist (single-setup.mjs
//   KEEP), so a copy of each --prev and --old setup given is kept in C:AIClaude_dataUjwalamscratchsandbox-setups,
//   which no build prunes; without --prev or --old the kept copy is used (review 2026-12-05).
// The four setups are hard-linked (same drive) or copied into one folder the Sandbox reads; the out folder (under
// C:\AI\Claude\_data\Ujwalam\scratch) is the only one it can write. Exit 0 only when every scenario passed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MARKER } from '../inno-post.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SANDBOX_EXE = path.join(process.env.windir ?? 'C:\\Windows', 'System32', 'WindowsSandbox.exe');
const SCRATCH = 'C:\\AI\\Claude\\_data\\Ujwalam\\scratch';
const IN = 'C:\\ujw';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The .wsb configuration (pure; tested). Networking off: the installer needs none. */
export function innoWsb({ distDir, harnessDir, outDir, names, version = '1.0.5', plus1Version = `${version}+1`, keepOpen }) {
  const script = `${IN}\\harness\\in-sandbox-inno.ps1`;
  const q = (n) => `'${IN}\\dist\\${n}'`;
  const cmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "`
    + `for ($i = 0; $i -lt 300 -and -not ((Test-Path '${script}') -and (Test-Path '${IN}\\out')); $i++) { Start-Sleep 1 }; `
    + `& '${script}' -New ${q(names.new)} -Plus1 ${q(names.plus1)} -Prev ${q(names.prev)} -Old ${q(names.old)}`
    + ` -Version '${version}' -Plus1Version '${plus1Version}' -Out '${IN}\\out'${keepOpen ? ' -KeepOpen' : ''}"`;
  const map = (host, box, ro) => `    <MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>${xml(box)}</SandboxFolder><ReadOnly>${ro}</ReadOnly></MappedFolder>`;
  return ['<Configuration>', '  <vGPU>Disable</vGPU>', '  <Networking>Disable</Networking>', '  <AudioInput>Disable</AudioInput>',
    '  <VideoInput>Disable</VideoInput>', '  <ClipboardRedirection>Disable</ClipboardRedirection>', '  <PrinterRedirection>Disable</PrinterRedirection>',
    '  <MappedFolders>', map(distDir, `${IN}\\dist`, 'true'), map(harnessDir, `${IN}\\harness`, 'true'), map(outDir, `${IN}\\out`, 'false'),
    '  </MappedFolders>', `  <LogonCommand><Command>${xml(cmd)}</Command></LogonCommand>`, '</Configuration>', ''].join('\n');
}

const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const place = (src, dir) => {
  const dst = path.join(dir, path.basename(src));
  if (existsSync(dst)) return dst;
  try { linkSync(src, dst); } catch { copyFileSync(src, dst); }
  return dst;
};

export const KEPT_SETUPS = path.join(SCRATCH, 'sandbox-setups');
const KEPT_NAME = { prev: 'Ujwalam-Setup-1.0.3.exe', old: 'Ujwalam-Setup-1.0.1.exe' };

/** --prev and --old: a setup given is also kept in keptDir (once); one not given is the kept copy, when there is one. */
export function oldSetups(a, keptDir = KEPT_SETUPS) {
  for (const k of ['prev', 'old']) {
    const kept = path.join(keptDir, KEPT_NAME[k]);
    if (a[k] && existsSync(a[k])) {
      if (!existsSync(kept)) { mkdirSync(keptDir, { recursive: true }); copyFileSync(a[k], kept); }
    } else if (!a[k] && existsSync(kept)) a[k] = kept;
  }
  return a;
}

async function main() {
  const a = {};
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, '');
    if (k === 'keep-open') a[k] = true; else a[k] = process.argv[++i];
  }
  oldSetups(a);
  for (const k of ['new', 'plus1', 'prev', 'old']) if (!a[k] || !existsSync(a[k])) throw new Error(`--${k} FILE is needed (an existing setup exe)`);
  const version = a.version ?? '1.0.5';
  const plus1Version = a['plus1-version'] ?? `${version}+1`;
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9A-Za-z.+-]{1,40}$/.test(plus1Version)) throw new Error('--version X.Y.Z, --plus1-version X.Y.Z+N');
  if (!existsSync(SANDBOX_EXE)) throw new Error('Windows Sandbox is not installed');
  const live = spawnSync(process.execPath, [path.join(REPO, 'tools', 'live-check.mjs')], { encoding: 'utf8', windowsHide: true });
  if (!/off air/.test(live.stdout ?? '')) throw new Error(`not off air: ${(live.stdout ?? '').trim()}`);
  // Only one Sandbox at a time, and a stopped one keeps its VM (vmmemWindowsSandbox) for a while: a Sandbox started
  // then never boots and writes nothing (2026-12-04, Hyper-V "Terminate compute system 0xC0370103").
  const busy = spawnSync('tasklist.exe', ['/NH'], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
  if (/WindowsSandboxRemoteSession|WindowsSandboxServer|vmmemWindowsSandbox/i.test(busy)) throw new Error('a Windows Sandbox (or its VM) is still running; wait until it has closed');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(a.out ?? path.join(SCRATCH, `sandbox-inno-${stamp}`));
  const distDir = path.join(SCRATCH, `sandbox-inno-dist-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  if (readdirSync(outDir).length) throw new Error(`out folder not empty: ${outDir}`);
  const names = {};
  for (const k of ['new', 'plus1', 'prev', 'old']) names[k] = path.basename(place(path.resolve(a[k]), distDir));
  // The dist folder is a build folder of the new setup (the marker the build writes next to it), so install a sets it
  // as the update folder; a setup run from any other folder must not (review M2).
  writeFileSync(path.join(distDir, BUILD_MARKER), JSON.stringify({ setups: { [names.new]: sha256(path.join(distDir, names.new)) } }, null, 2));
  const wsb = path.join(SCRATCH, `sandbox-inno-${stamp}.wsb`);
  writeFileSync(wsb, innoWsb({ distDir, harnessDir: HERE, outDir, names, version, plus1Version, keepOpen: a['keep-open'] === true }));
  console.log(`[inno-sandbox] ${JSON.stringify(names)} -> ${outDir}`);
  const t0 = Date.now();
  spawn(SANDBOX_EXE, [wsb], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  const limit = Number(a['timeout-min'] ?? 90) * 60_000;
  const done = path.join(outDir, 'done.json');
  while (!existsSync(done)) {
    if (Date.now() - t0 > limit) throw new Error(`no result after ${a['timeout-min'] ?? 90} min (${outDir})`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  await new Promise((r) => setTimeout(r, 1000));
  const res = JSON.parse(readFileSync(path.join(outDir, 'results.json'), 'utf8').replace(/^\uFEFF/, ''));
  for (const s of res.steps) console.log(`[inno-sandbox] ${s.ok ? 'PASS' : 'FAIL'} ${s.name} (${s.seconds} s)`);
  console.log(`[inno-sandbox] ${res.ok ? 'all scenarios passed' : 'FAILED'} in ${((Date.now() - t0) / 60000).toFixed(1)} min; ${path.join(outDir, 'results.json')}`);
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error(`[inno-sandbox] ${e.message}`); process.exit(2); });
}
