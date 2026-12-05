// SPDX-License-Identifier: GPL-3.0-or-later
// tools/package/sandbox/sandbox-check.mjs: the Sandbox sees the setup and the harness read-only and writes only the
// out folder; paths are XML-escaped.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { wsbConfig } from '../tools/package/sandbox/sandbox-check.mjs';
import { innoWsb, oldSetups } from '../tools/package/sandbox/inno-check.mjs';

test('wsb maps setup and harness read-only, only the out folder writable', () => {
  const x = wsbConfig({ distDir: 'C:\\b&d\\dist', harnessDir: 'C:\\h', outDir: 'C:\\o', setupName: 'Ujwalam-Setup-0.1.0-alpha.9.exe', download: 'face-ai-models', keepOpen: false });
  const maps = [...x.matchAll(/<HostFolder>([^<]*)<\/HostFolder><SandboxFolder>([^<]*)<\/SandboxFolder><ReadOnly>(\w+)<\/ReadOnly>/g)].map((m) => m.slice(1));
  assert.deepEqual(maps, [['C:\\b&amp;d\\dist', 'C:\\ujw\\dist', 'true'], ['C:\\h', 'C:\\ujw\\harness', 'true'], ['C:\\o', 'C:\\ujw\\out', 'false']]);
  assert.match(x, /Test-Path 'C:\\ujw\\harness\\in-sandbox\.ps1'/); // waits for the mapped folders
  assert.match(x, /-Setup 'C:\\ujw\\dist\\Ujwalam-Setup-0\.1\.0-alpha\.9\.exe' -Out 'C:\\ujw\\out' -Download 'face-ai-models'&quot;<\/Command>/);
  assert.doesNotMatch(x, /KeepOpen/);
  assert.match(wsbConfig({ distDir: 'a', harnessDir: 'b', outDir: 'c', setupName: 's.exe', download: 'd', keepOpen: true }), /-KeepOpen&quot;<\/Command>/);
});

test('Inno installer check (2026-12-04): networking off, setups and harness read-only, only the out folder writable', () => {
  const x = innoWsb({ distDir: 'C:\\d', harnessDir: 'C:\\h', outDir: 'C:\\o', names: { new: 'Ujwalam-Setup-1.0.5.exe', plus1: 'Ujwalam-Setup-1.0.5+1-test.exe', prev: 'Ujwalam-Setup-1.0.3.exe', old: 'Ujwalam-Setup-1.0.1.exe' }, keepOpen: false });
  const maps = [...x.matchAll(/<HostFolder>([^<]*)<\/HostFolder><SandboxFolder>([^<]*)<\/SandboxFolder><ReadOnly>(\w+)<\/ReadOnly>/g)].map((m) => m.slice(1));
  assert.deepEqual(maps, [['C:\\d', 'C:\\ujw\\dist', 'true'], ['C:\\h', 'C:\\ujw\\harness', 'true'], ['C:\\o', 'C:\\ujw\\out', 'false']]);
  assert.match(x, /<Networking>Disable<\/Networking>/);
  // D481: the 1.0.3 setup (version folders) for the migration scenario, and the versions the checks expect.
  assert.match(x, /in-sandbox-inno\.ps1' -New 'C:\\ujw\\dist\\Ujwalam-Setup-1\.0\.5\.exe' -Plus1 'C:\\ujw\\dist\\Ujwalam-Setup-1\.0\.5\+1-test\.exe' -Prev 'C:\\ujw\\dist\\Ujwalam-Setup-1\.0\.3\.exe' -Old 'C:\\ujw\\dist\\Ujwalam-Setup-1\.0\.1\.exe' -Version '1\.0\.5' -Plus1Version '1\.0\.5\+1' -Out 'C:\\ujw\\out'&quot;/);
  assert.doesNotMatch(x, /KeepOpen/);
});

test('Inno installer check (D481): the in-Sandbox script covers the one-folder scenarios', () => {
  const ps = readFileSync(new URL('../tools/package/sandbox/in-sandbox-inno.ps1', import.meta.url), 'utf8');
  for (const name of ['a-install', 'e-outside-writes', 'a-first-start', 'd1-uninstall-keep', 'r-reinstall-kept-data', 'm-migrate-103', 'b-old-install', 'f-old-updater-args', 'b-wizard-move-settings', 'g-studio-update', 'c-upgrade-running', 'd2-uninstall-delete',
    'i-fresh-copy-move', 'j-fresh-copy-copy', 'k-repair', 'l-startup-uninstall-groups']) {
    assert.ok(ps.includes(`Step '${name}'`), name);
  }
  assert.ok(ps.includes('$steps.Count -eq 16'));
  // D483: the data choices, repair, start with Windows and uninstall by group, through the documented switches.
  for (const sw of ['/IMPORT=move', '/IMPORT=copy /GROUPS=settings,posting', '/REPAIR', '/MERGETASKS=`"startup`"', '/DELETEGROUPS=logs,clipwork']) assert.ok(ps.includes(sw), sw);
  assert.ok(ps.includes("Page 'b-2-earlier-installs.png'") && ps.includes("Page 'b-4-bring-over.png'"), 'b: the new wizard pages');
  assert.ok(ps.includes('earlier install found: $OldRoot (old'), 'b: the earlier install is found');
  assert.ok(ps.includes('stale-marker.txt'), 'c: a file planted in program\\ must be gone after the update');
  assert.ok(!/\$Root[AB]\\current\.txt|\$Root[AB]\\1\.0\.2/.test(ps), 'no version-folder checks left for the new installs');
  assert.ok(ps.includes("Step 'm-migrate-103'") && ps.includes('$Prev '), 'm installs the 1.0.3 setup first');
  assert.ok(ps.includes("program\\runtime\\node\\node.exe"), 'g: the studio server runs from the program folder');
  // Review HIGH: the stand-in server's working folder is program\, as the start exe gives the real one.
  assert.ok(ps.includes('-WorkingDirectory "$RootB\\program"'), 'g: the server works in program\\');
  assert.ok(ps.includes('\r\n') && !/[^\r]\n/.test(ps), 'CRLF (.gitattributes)');
});

test('Inno installer check (review 2026-12-05): the 1.0.3 and 1.0.1 setups are kept where no build prunes them', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-kept-'));
  try {
    const kept = path.join(d, 'kept');
    mkdirSync(path.join(d, 'dist'));
    const prev = path.join(d, 'dist', 'Ujwalam-Setup-1.0.3.exe');
    writeFileSync(prev, 'v103');
    assert.deepEqual(oldSetups({ prev }, kept), { prev }, 'old not given and none kept: left to the "is needed" error');
    assert.equal(readFileSync(path.join(kept, 'Ujwalam-Setup-1.0.3.exe'), 'utf8'), 'v103');
    rmSync(prev);
    assert.equal(oldSetups({}, kept).prev, path.join(kept, 'Ujwalam-Setup-1.0.3.exe'), 'the build pruned it: the kept copy is used');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
