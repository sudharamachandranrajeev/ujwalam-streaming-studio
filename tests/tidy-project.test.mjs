// SPDX-License-Identifier: GPL-3.0-or-later
// tools/tidy-project.mjs (D469, plan "Project folder optimisation" item 5) on a temp git repo with fake worktrees:
// only clean, patch-merged worktrees and non-git leftovers go; a junction inside is removed without following it (its
// target survives); out/host/tests goes; out/dist keeps the newest release and Ujwalam-Setup.exe; data/ is untouched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { applyTidy, planTidy, refuseTarget } from '../tools/tidy-project.mjs';

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };
function g(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, env: ENV });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const put = (f, s = 'x') => { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, s); };

test('tidy-project: dry run lists, apply removes only clean merged worktrees, leftovers, host tests and old releases', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ujw-tidy-')); dirs.push(base);
  const repo = path.join(base, 'repo'); const keep = path.join(base, 'keep');
  put(path.join(keep, 'precious.txt'), 'must survive');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  put(path.join(repo, 'a.txt'), 'a'); put(path.join(repo, '.gitignore'), 'nm\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'one');
  const wt = (n) => path.join(repo, '.claude', 'worktrees', n);
  g(repo, 'worktree', 'add', '-q', '-b', 'merged', wt('merged'));
  symlinkSync(keep, path.join(wt('merged'), 'nm'), 'junction');
  g(repo, 'worktree', 'add', '-q', '-b', 'ahead', wt('ahead'));
  put(path.join(wt('ahead'), 'b.txt'), 'b'); g(wt('ahead'), 'add', '.'); g(wt('ahead'), 'commit', '-q', '-m', 'unmerged');
  g(repo, 'worktree', 'add', '-q', '-b', 'dirty', wt('dirty'));
  put(path.join(wt('dirty'), 'a.txt'), 'changed');
  g(repo, 'worktree', 'add', '-q', '-b', 'picked', wt('picked'));
  put(path.join(wt('picked'), 'c.txt'), 'c'); g(wt('picked'), 'add', '.'); g(wt('picked'), 'commit', '-q', '-m', 'same patch');
  g(repo, 'cherry-pick', g(wt('picked'), 'rev-parse', 'HEAD')); // merged by content, another commit id
  put(path.join(wt('leftover'), 'junk.bin'), 'j'.repeat(100));
  symlinkSync(keep, path.join(wt('leftover'), 'link'), 'junction');
  put(path.join(repo, 'out', 'host', 'tests', 'run1', 'x.mkv'), 'v'.repeat(500));
  for (const f of ['ujwalam-0.1.0-alpha.9-win64.zip', 'Ujwalam-Setup-0.1.0-alpha.9.exe', 'ujwalam-0.1.0-alpha.10-win64.zip', 'Ujwalam-Setup-0.1.0-alpha.10.exe.sha256', 'Ujwalam-Setup.exe', 'Ujwalam-Setup.exe.sha256']) put(path.join(repo, 'out', 'dist', f), 'd'.repeat(50));
  put(path.join(repo, 'data', 'x.json'), '{}');

  const plan = planTidy(repo);
  const names = plan.items.map((i) => `${i.kind}:${path.basename(i.path)}`).sort();
  assert.deepEqual(names, ['host-tests:tests', 'leftover:leftover', 'old-release:Ujwalam-Setup-0.1.0-alpha.9.exe', 'old-release:ujwalam-0.1.0-alpha.9-win64.zip', 'worktree:merged', 'worktree:picked']);
  const why = Object.fromEntries(plan.kept.filter((k) => k.path.includes('worktrees')).map((k) => [path.basename(k.path), k.reason]));
  assert.deepEqual(why, { ahead: 'unmerged commits', dirty: 'uncommitted changes' });
  assert.equal(plan.items.find((i) => i.kind === 'leftover').bytes, 100, 'a junction counts as nothing');
  assert.ok(existsSync(wt('merged')), 'a dry run changes nothing');

  const r = applyTidy(plan, repo);
  assert.deepEqual(r.failed, []);
  for (const n of ['merged', 'picked', 'leftover']) assert.equal(existsSync(wt(n)), false, n);
  for (const n of ['ahead', 'dirty']) assert.ok(existsSync(wt(n)), n);
  assert.equal(readFileSync(path.join(keep, 'precious.txt'), 'utf8'), 'must survive', 'the junction target survives');
  assert.equal(existsSync(path.join(repo, 'out', 'host', 'tests')), false);
  assert.deepEqual(['ujwalam-0.1.0-alpha.10-win64.zip', 'Ujwalam-Setup-0.1.0-alpha.10.exe.sha256', 'Ujwalam-Setup.exe', 'Ujwalam-Setup.exe.sha256'].filter((f) => existsSync(path.join(repo, 'out', 'dist', f))).length, 4);
  assert.ok(existsSync(path.join(repo, 'data', 'x.json')));
  assert.equal(refuseTarget(repo, path.join(repo, 'data')), 'protected');
  assert.equal(refuseTarget(repo, path.join(repo, 'node_modules', 'x')), 'protected');
  assert.equal(refuseTarget(repo, path.join(repo, 'out', 'install')), 'protected', 'an install by hand in out\\install');
  assert.equal(refuseTarget(repo, path.join(repo, 'OUT', 'Install', 'data')), 'protected');
  assert.equal(refuseTarget(repo, keep), 'outside-repo');
});

test('tidy-project: a release (1.0.0) is the newest; every alpha, 1.0.0-alpha.N included, is an old release', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ujw-tidy-rel-')); dirs.push(base);
  const repo = path.join(base, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  put(path.join(repo, 'a.txt'), 'a'); g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'one');
  const keepNames = ['Ujwalam-Setup-1.0.0.exe', 'Ujwalam-Setup-1.0.0.exe.sha256', 'ujwalam-1.0.0-win64.zip', 'ujwalam-1.0.0-win64.files.txt', 'Ujwalam-Setup.exe', 'notes.txt'];
  for (const f of [...keepNames, 'Ujwalam-Setup-0.1.0-alpha.56.exe', 'ujwalam-0.1.0-alpha.56-win64.zip', 'ujwalam-1.0.0-alpha.3-win64.zip']) put(path.join(repo, 'out', 'dist', f), 'd');
  // The unpacked package folders (ujwalam-<v>-win64) count like their zips; a look-alike name does not.
  // A stray unpacked folder of a newer version (no .exe / .zip): the newest complete release is still 1.0.0, both kept.
  for (const d of ['ujwalam-0.1.0-alpha.56-win64', 'ujwalam-1.0.0-win64', 'ujwalam-1.0.0-win64x', 'ujwalam-1.0.1-win64']) put(path.join(repo, 'out', 'dist', d, 'release.json'), '{}');
  const plan = planTidy(repo);
  assert.deepEqual(plan.items.filter((i) => i.kind === 'old-release').map((i) => path.basename(i.path)).sort(),
    ['Ujwalam-Setup-0.1.0-alpha.56.exe', 'ujwalam-0.1.0-alpha.56-win64', 'ujwalam-0.1.0-alpha.56-win64.zip', 'ujwalam-1.0.0-alpha.3-win64.zip']);
  for (const f of [...keepNames, 'ujwalam-1.0.0-win64', 'ujwalam-1.0.0-win64x', 'ujwalam-1.0.1-win64']) assert.ok(plan.kept.some((k) => path.basename(k.path) === f), f);
});

test('tidy-project: with no .exe or .zip in out/dist there is no known newest, so no versioned file or folder goes', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ujw-tidy-none-')); dirs.push(base);
  const repo = path.join(base, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  put(path.join(repo, 'a.txt'), 'a'); g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'one');
  for (const d of ['ujwalam-0.1.0-alpha.56-win64', 'ujwalam-1.0.0-win64']) put(path.join(repo, 'out', 'dist', d, 'release.json'), '{}');
  put(path.join(repo, 'out', 'dist', 'ujwalam-1.0.0-win64.files.txt'), 'f');
  const plan = planTidy(repo);
  assert.deepEqual(plan.items.filter((i) => i.kind === 'old-release'), []);
});
