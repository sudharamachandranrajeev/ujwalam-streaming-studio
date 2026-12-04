#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Project folder tidy (plan docs/plan/2026-11-30-storage-and-socials-plan.md "Project folder optimisation", item 5;
// D469). Lists (default, --dry-run) or removes (--apply) what builds up in the checkout:
//   1. agent worktrees under .claude/worktrees that are clean (git status --porcelain --untracked-files=no is empty) AND
//      fully merged by patch content (git cherry <current branch> <worktree HEAD> has no "+" line): every reparse point
//      (junction or symlink) inside is removed first WITHOUT following it, then `git worktree remove`;
//   2. leftover folders in .claude/worktrees that are not git work copies (no .git entry): reparse points first, then
//      the folder;
//   3. out/host/tests (host test outputs, rebuilt by CI);
//   4. out/dist except the newest release's files and Ujwalam-Setup.exe(.sha256).
// Never touches legacy/, node_modules, data/ or .git (a target there is refused), never follows a link, never
// leaves the repo (by real path). Refuses to run while a full CI runs (a node process running tools/ci.mjs) or while
// the installed studio runs (any process under a known install root, services/common/install-root.mjs: the folder
// the installer recorded and the old %LOCALAPPDATA%\Ujwalam; by path; an unreadable list = refused).
//   node tools/tidy-project.mjs [--dry-run | --apply]
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmpVersion, VERSION_SRC } from '../services/common/version.mjs';
import { installRoots, rootOf } from '../services/common/install-root.mjs';

const VER_IN_NAME = new RegExp(String.raw`^(?:Ujwalam-Setup|ujwalam)-(${VERSION_SRC})(?:\.exe|-win64(?:\.|$))`);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROTECTED = new Set(['legacy', 'node_modules', 'data', '.git']);
const lower = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (child, parent) => { const rel = path.relative(parent, child); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };

export function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { ok: r.status === 0 && !r.error, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
}

/** Size of a path without following links (a link counts as 0). */
export function sizeOf(p) {
  let n = 0;
  const walk = (q) => {
    let st; try { st = lstatSync(q); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) { n += st.size; return; }
    if (st.isDirectory()) { let es = []; try { es = readdirSync(q); } catch { /* unreadable */ } for (const e of es) walk(path.join(q, e)); }
  };
  walk(p);
  return n;
}

/** Removes every reparse point (junction, symlink) under p without following it. -> count. */
export function removeLinks(p) {
  let n = 0;
  const walk = (q) => {
    let st; try { st = lstatSync(q); } catch { return; }
    if (st.isSymbolicLink()) {
      try { unlinkSync(q); } catch { rmdirSync(q); } // a junction is a directory entry: rmdir removes the link, not its target
      n++; return;
    }
    if (st.isDirectory()) for (const e of readdirSync(q)) walk(path.join(q, e));
  };
  walk(p);
  return n;
}

/** A target must be inside the repo (lexically and by real path) and not in a protected folder. -> null or why not. */
export function refuseTarget(repo, p) {
  const r = path.resolve(repo); const t = path.resolve(p);
  if (!inside(lower(t), lower(r))) return 'outside-repo';
  const first = path.relative(r, t).split(path.sep)[0];
  if (PROTECTED.has(lower(first))) return 'protected';
  // out\install: a user install may have been put there by hand (installs belong in C:\AI\Claude\_data\Ujwalam\install,
  // review M3 2026-12-04); never tidied, whatever is in it.
  const rel = lower(path.relative(r, t));
  if (rel === lower(path.join('out', 'install')) || rel.startsWith(lower(path.join('out', 'install')) + path.sep)) return 'protected';
  try { if (!inside(lower(realpathSync.native(t)), lower(realpathSync.native(r)))) return 'outside-repo'; } catch { return 'unreadable'; }
  try { if (lstatSync(t).isSymbolicLink()) return 'link'; } catch { return 'unreadable'; }
  return null;
}

/** Is a full CI or the installed studio running? -> null (free) or the reason. Windows: one process query. */
export function busyReason({ roots = installRoots(), selfPid = process.pid } = {}) {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.ExecutablePath, ($_.CommandLine -replace '[\\r\\n|]', ' ') }"],
  { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || r.error) return 'the process list cannot be read';
  for (const line of r.stdout.split(/\r?\n/)) {
    const [pid, exe = '', cmd = ''] = line.split('|');
    if (Number(pid) === selfPid) continue;
    if (exe && rootOf(exe, roots)) return `the installed studio is running (${path.basename(exe)})`;
    if (/node(\.exe)?\b/i.test(exe) && /tools[\\/]ci\.mjs/i.test(cmd)) return 'a full CI is running';
  }
  return null;
}

/** What would be removed. -> { items: [{ kind, path, bytes, why? }], kept: [{ path, reason }] }. */
export function planTidy(repo = REPO) {
  const items = []; const kept = [];
  const wtRoot = path.join(repo, '.claude', 'worktrees');
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
  const list = git(repo, ['worktree', 'list', '--porcelain']);
  const registered = new Map();
  if (list.ok) {
    let cur = null;
    for (const l of list.out.split(/\r?\n/)) {
      if (l.startsWith('worktree ')) { cur = { path: path.resolve(l.slice(9)) }; registered.set(lower(cur.path), cur); }
      else if (l.startsWith('HEAD ') && cur) cur.head = l.slice(5).trim();
    }
  }
  let names = []; try { names = readdirSync(wtRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name); } catch { names = []; }
  for (const n of names) {
    const p = path.join(wtRoot, n);
    const why = refuseTarget(repo, p);
    if (why) { kept.push({ path: p, reason: why }); continue; }
    const wt = registered.get(lower(path.resolve(p)));
    if (wt) {
      if (!branch || branch === 'HEAD' || !list.ok) { kept.push({ path: p, reason: 'current branch unknown' }); continue; }
      const st = git(p, ['status', '--porcelain', '--untracked-files=no']);
      if (!st.ok || st.out.trim()) { kept.push({ path: p, reason: 'uncommitted changes' }); continue; }
      const ch = git(repo, ['cherry', branch, wt.head]);
      if (!ch.ok || ch.out.split(/\r?\n/).some((l) => l.startsWith('+'))) { kept.push({ path: p, reason: 'unmerged commits' }); continue; }
      items.push({ kind: 'worktree', path: p, bytes: sizeOf(p) });
    } else if (existsSync(path.join(p, '.git'))) kept.push({ path: p, reason: 'a git folder that is not a registered worktree' });
    else items.push({ kind: 'leftover', path: p, bytes: sizeOf(p) });
  }
  const tests = path.join(repo, 'out', 'host', 'tests');
  if (existsSync(tests)) { const why = refuseTarget(repo, tests); if (why) kept.push({ path: tests, reason: why }); else items.push({ kind: 'host-tests', path: tests, bytes: sizeOf(tests) }); }
  const dist = path.join(repo, 'out', 'dist');
  let files = []; try { files = readdirSync(dist); } catch { files = []; }
  // The version in a release file name: Ujwalam-Setup-<v>.exe(.sha256), ujwalam-<v>-win64.zip(.sha256)/.files.txt;
  // <v> is "X.Y.Z-alpha.N" or, from 1.0.0 on, "X.Y.Z" (services/common/version.mjs).
  const ver = (n) => VER_IN_NAME.exec(n)?.[1] ?? null;
  // The newest complete release counts from its .exe / .zip only: a stray unpacked folder of a newer version never makes
  // the last complete release "old"; such a folder is kept too (newer than the newest release). With no .exe / .zip at
  // all there is no known newest, so nothing versioned is removed.
  const newest = files.filter((f) => /\.(exe|zip)$/i.test(f)).map(ver).filter(Boolean).sort(cmpVersion).pop() ?? null;
  for (const f of files) {
    const p = path.join(dist, f);
    if (/^Ujwalam-Setup\.exe(\.sha256)?$/i.test(f) || !ver(f) || newest === null || cmpVersion(ver(f), newest) >= 0) { kept.push({ path: p, reason: 'newest release' }); continue; }
    const why = refuseTarget(repo, p);
    if (why) kept.push({ path: p, reason: why }); else items.push({ kind: 'old-release', path: p, bytes: sizeOf(p) });
  }
  return { items, kept, branch };
}

/** Removes the planned items. -> { removed: [...], failed: [{ path, reason }] }. */
export function applyTidy(plan, repo = REPO) {
  const removed = []; const failed = [];
  for (const it of plan.items) {
    const why = refuseTarget(repo, it.path);
    if (why) { failed.push({ path: it.path, reason: why }); continue; }
    try {
      removeLinks(it.path);
      if (it.kind === 'worktree') {
        const r = git(repo, ['worktree', 'remove', it.path]);
        if (!r.ok) { failed.push({ path: it.path, reason: `git worktree remove: ${r.err.trim().split(/\r?\n/)[0]}` }); continue; }
      } else rmSync(it.path, { recursive: true, force: true, maxRetries: 2 });
      removed.push(it);
    } catch (e) { failed.push({ path: it.path, reason: String(e?.code ?? e?.message ?? 'error') }); }
  }
  return { removed, failed };
}

const gb = (b) => `${(b / 1024 ** 3).toFixed(2)} GB`;

function main(argv) {
  const apply = argv.includes('--apply');
  const busy = busyReason();
  if (busy) { console.log(`tidy-project: refused: ${busy}. Nothing was changed.`); return 2; }
  const plan = planTidy(REPO);
  const by = {};
  for (const it of plan.items) { by[it.kind] ??= { n: 0, bytes: 0 }; by[it.kind].n++; by[it.kind].bytes += it.bytes; }
  for (const [k, v] of Object.entries(by)) console.log(`${apply ? 'remove' : 'would remove'} ${k}: ${v.n} item(s), ${gb(v.bytes)}`);
  for (const k of plan.kept.filter((x) => x.reason !== 'newest release')) console.log(`kept ${path.relative(REPO, k.path)}: ${k.reason}`);
  const total = plan.items.reduce((s, i) => s + i.bytes, 0);
  if (!apply) { console.log(`tidy-project: dry run, would free ${gb(total)}. Run with --apply to remove.`); return 0; }
  const r = applyTidy(plan, REPO);
  for (const f of r.failed) console.log(`not removed ${path.relative(REPO, f.path)}: ${f.reason}`);
  if (r.removed.some((x) => x.kind === 'worktree')) git(REPO, ['worktree', 'prune']);
  console.log(`tidy-project: freed ${gb(r.removed.reduce((s, i) => s + i.bytes, 0))}, ${r.failed.length} not removed`);
  return r.failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
