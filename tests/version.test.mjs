// SPDX-License-Identifier: GPL-3.0-or-later
// 1.0 plan Phase 7 (2026-12-02): release versions "X.Y.Z" next to the alpha "X.Y.Z-alpha.N" in every version check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmpVersion, parseVersion } from '../services/common/version.mjs';
import { newestPackage } from '../services/studio-ui/setup-update.mjs';
import { VERSION_RE } from '../services/studio-ui/storage.mjs';
import { releaseInfo } from '../tools/package/build-alpha.mjs';

const REPO = path.resolve(import.meta.dirname, '..');

test('parse: release and alpha forms; anything else is refused', () => {
  assert.deepEqual(parseVersion('1.0.0'), { major: 1, minor: 0, patch: 0, alpha: null, text: '1.0.0' });
  assert.equal(parseVersion('0.1.0-alpha.56').alpha, 56);
  for (const bad of ['1.0', '1.0.0-beta.1', '1.0.0-alpha.', 'v1.0.0', '1.0.0 ', '1234567.0.0', '', null, 7]) assert.equal(parseVersion(bad), null, String(bad));
});

test('order: a release ranks after every alpha of the same X.Y.Z and after every older one', () => {
  assert.equal(cmpVersion('1.0.0', '0.1.0-alpha.56'), 1);
  assert.equal(cmpVersion('0.1.0-alpha.56', '1.0.0'), -1);
  assert.equal(cmpVersion('1.0.0', '1.0.0-alpha.999'), 1);
  assert.equal(cmpVersion('1.0.1', '1.0.0'), 1);
  assert.equal(cmpVersion('1.0.0', '1.0.0'), 0);
  assert.equal(cmpVersion('0.1.0-alpha.10', '0.1.0-alpha.9'), 1);
  assert.equal(cmpVersion('junk', '0.1.0-alpha.1'), -1, 'an unreadable version is never newer');
});

test('the studio update finds Ujwalam-Setup-1.0.0.exe as newer than the alpha packages', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ujw-ver-'));
  try {
    for (const n of ['Ujwalam-Setup-0.1.0-alpha.56.exe', 'ujwalam-0.1.0-alpha.56-win64.zip', 'Ujwalam-Setup-1.0.0.exe', 'Ujwalam-Setup-1.0.0-beta.1.exe']) writeFileSync(path.join(d, n), 'x');
    const p = newestPackage(d);
    assert.equal(p.version, '1.0.0'); assert.equal(p.single, true);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('storage: release version folders count as app versions', () => {
  for (const ok of ['1.0.0', '0.1.0-alpha.56', '1.0.0.replaced-20261202-101010']) assert.match(ok, VERSION_RE);
  for (const no of ['1.0', 'data', '1.0.0-beta.1']) assert.doesNotMatch(no, VERSION_RE);
});

test('build: a build entry with a release version and its own changelog', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ujw-rel-'));
  try {
    mkdirSync(path.join(d, 'data', 'release'), { recursive: true });
    const rel = { base: '0.1.0', channel: 'alpha', current: 57, builds: [{ n: 56, title: 'a' }, { n: 57, title: 'b', version: '1.0.0', changelog: 'CHANGELOG-1.0.md' }] };
    writeFileSync(path.join(d, 'data', 'release', 'alpha.json'), JSON.stringify(rel));
    assert.deepEqual([releaseInfo(d).version, releaseInfo(d).changelog], ['1.0.0', 'CHANGELOG-1.0.md']);
    assert.deepEqual([releaseInfo(d, 56).version, releaseInfo(d, 56).changelog], ['0.1.0-alpha.56', 'CHANGELOG-alpha.md']);
    rel.builds[1].version = '1.0.0-alpha.1'; writeFileSync(path.join(d, 'data', 'release', 'alpha.json'), JSON.stringify(rel));
    assert.throws(() => releaseInfo(d), /X\.Y\.Z/);
    rel.builds[1].version = '1.0.0'; rel.builds[1].changelog = '../x.md'; writeFileSync(path.join(d, 'data', 'release', 'alpha.json'), JSON.stringify(rel));
    assert.throws(() => releaseInfo(d), /changelog/);
    // The alpha form follows the same grammar: base X.Y.Z with 1-6 digits each.
    for (const base of ['1234567.0.0', '0.1', '0.1.0-alpha.1']) {
      writeFileSync(path.join(d, 'data', 'release', 'alpha.json'), JSON.stringify({ ...rel, base }));
      assert.throws(() => releaseInfo(d, 56), /base must be X\.Y\.Z/, base);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('Install-Ujwalam.ps1 and Setup (setup.cpp) accept the release form (same grammar)', () => {
  const ps = readFileSync(path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1'), 'utf8');
  const res = [...ps.matchAll(/'\^\[0-9\]\{1,6\}\\\.\[0-9\]\{1,6\}\\\.\[0-9\]\{1,6\}([^']*)'/g)].map((m) => new RegExp(`^[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}${m[1]}`));
  assert.ok(res.length >= 5, `found ${res.length} version patterns`);
  for (const re of res) { assert.match('1.0.0', re); assert.match('999999.0.0', re); assert.doesNotMatch('1234567.0.0', re); }
  for (const re of res.filter((r) => r.source.includes('alpha'))) { assert.match('0.1.0-alpha.56', re); assert.doesNotMatch('0.1.0-alpha.1234567', re); }
  assert.doesNotMatch(ps, /'\^\[0-9\]\+\\\./, 'every version pattern caps each number at 1-6 digits (version.mjs, setup.cpp, start_stub.cpp)');
  assert.doesNotMatch(ps, /-alpha\\\.\[0-9\]\{1,6\}[^)]/, 'no pattern requires -alpha');
  const cpp = readFileSync(path.join(REPO, 'app', 'setup', 'src', 'setup.cpp'), 'utf8');
  assert.match(cpp, /if \(p == s\.size\(\)\) \{\s*parts\[3\] = kReleaseN;/, 'parseVer takes X.Y.Z as a release');
});
