// SPDX-License-Identifier: GPL-3.0-or-later
// Alpha 0 packaging (tools/package/): zip writer/reader, PE import reader, the file allowlist and forbidden-path check,
// release info and changelog excerpt, the installed-run spec, the CRLF launcher scripts, and Install-Ujwalam.ps1 end
// to end on a tiny fake package in a temp install root (install, tamper, reinstall refused, second version, rollback).
// The full build (real host exe and OBS runtime) runs only with UJWALAM_PACKAGE_E2E=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXE as STUDIO_EXE, POSTING_EXE, START_EXE } from '../app/studio/tools/build.mjs';
import { changelogExcerpt, keepZipFor, releaseInfo, studioQmlFiles } from '../tools/package/build-alpha.mjs';
import { KILL_SOUNDS, KILL_SOUND_META, OFL_FONTS, OFL_FONT_LICENCES, OFL_FONT_LICENCE_SHA, allowProblems, dataRefProblems, disabledModules, fontNamesFromLicenceDoc, forbiddenProblems, importProblems, repoFiles } from '../tools/package/manifest.mjs';
import { peInfo } from '../tools/package/pe.mjs';
import { clipMakerNote, importOpen, installedSpec, nodeOk, pidRunning, pruneLaunchLogs } from '../tools/package/run-installed.mjs';
import { CLIP_MAKER_FIX, clipTools } from '../services/studio-ui/record-clips.mjs';
import { extractEntry, readZip, writeZip } from '../tools/package/zip.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICO = path.join(REPO, 'app', 'studio', 'res', 'ujwalam.ico');
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), `ujw-pkg-${p}-`));
const sha = (b) => createHash('sha256').update(b).digest('hex');

test('zip: round trip (deflated and stored entries, CRC checked); unsafe and duplicate names are refused', () => {
  const d = tmp('zip');
  try {
    const f = path.join(d, 'a.bin');
    const big = Buffer.alloc(10_000, 'abc');
    writeFileSync(f, big);
    const z = path.join(d, 'x.zip');
    writeZip(z, [{ name: 'top/a.bin', file: f }, { name: 'top/sub/b.txt', data: 'hi' }, { name: 'top/rand', data: Buffer.from(createHash('sha512').update('x').digest()) }]);
    const e = readZip(z);
    assert.deepEqual(e.map((x) => x.name), ['top/a.bin', 'top/sub/b.txt', 'top/rand']);
    assert.equal(e[0].method, 8);
    assert.ok(e[0].compressedSize < 1000);
    assert.equal(e[2].method, 0, 'incompressible data is stored');
    assert.deepEqual(extractEntry(z, e[0]), big);
    assert.equal(extractEntry(z, e[1]).toString(), 'hi');
    for (const bad of ['../x', '/abs', 'C:/x', 'a\\b', 'a//b', '']) assert.throws(() => writeZip(path.join(d, 'y.zip'), [{ name: bad, data: 'x' }]), undefined, bad);
    assert.throws(() => writeZip(path.join(d, 'y.zip'), [{ name: 'a', data: 'x' }, { name: 'A', data: 'y' }]));
    assert.ok(!existsSync(path.join(d, 'y.zip')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('PE reader: node.exe is x64 PE32+ with KERNEL32 imports', () => {
  const pe = peInfo(readFileSync(process.execPath));
  assert.equal(pe.machine, 0x8664);
  assert.equal(pe.pe32plus, true);
  assert.ok(pe.imports.some((n) => n.toLowerCase() === 'kernel32.dll'), pe.imports.join(','));
});

test('repo file set: no tests, docs or local files, Python only the clip and face workers and the 3D snap scripts; every relative import resolves inside the package', () => {
  const files = repoFiles(REPO);
  assert.ok(files.length > 100);
  for (const f of files) assert.ok(!/(^|\/)(tests?|fixtures)\/|\.md$|\.local\.|(^|\/)\./.test(f), f);
  // single-file setup (2026-11-19): the workers' sources ship for the bundled Python; no other Python, no test module
  // D492: the Blender scripts of the 3D kill snaps run in Blender's own Python, flat in services/posting/snap3d
  for (const f of files.filter((x) => x.endsWith('.py'))) assert.ok(/^services\/(clip|face|posting\/snap3d)\/[a-z0-9_]+\.py$/.test(f) && !/\/test_/.test(f), f);
  assert.ok(files.includes('services/clip/clipper.py') && files.includes('services/face/face_worker.py'));
  for (const s of ['snaplib', 'style_a', 'style_b', 'style_c', 'style_d']) assert.ok(files.includes(`services/posting/snap3d/${s}.py`), s);
  assert.ok(files.includes('data/games/codm/detectors.json') && files.includes('data/models/face-ai.json'));
  assert.ok(files.includes('services/studio-ui/launch.mjs'));
  assert.ok(files.includes('tools/diag/bundle.mjs'));
  assert.deepEqual(importProblems(REPO, files), []);
  // alpha.22 shipped without data/posting/auto-post-rules.json (and three more): the task panel said "file missing"
  assert.deepEqual(dataRefProblems(REPO, files), []);
  for (const f of ['data/posting/auto-post-rules.json', 'data/posting/schedule.json', 'data/clip/targets.json', 'data/stream/stream-options.json']) assert.ok(files.includes(f), f);
  assert.ok(files.includes('data/luts/realism-filmic.cube'), 'the shipped LUTs (base luts, D381)');
  assert.ok(files.includes('data/looks/dark-cinematic.json') && files.includes('data/luts/look-dark-cinematic.cube'), 'the realism looks and their LUTs (D445)');
  assert.ok(files.includes('data/look-settings/categories.json') && files.includes('data/look-settings/transition-looks.json'), 'the Looks settings data (D517)');
  for (const f of ['data/look-settings/element-uses.json', 'services/looks/element-uses.mjs', 'data/games/codm/hud-zones.json', 'data/games/codm/live-events.json', 'data/overlays/mission-theme.json']) assert.ok(files.includes(f), `elements pack 2: ${f}`);
  for (const f of ['services/overlay-server/element-pops.mjs', 'services/overlay-server/pages/ujwalam-element-pops/index.html', 'services/overlay-server/pages/ujwalam-element-pops/pops.js']) assert.ok(files.includes(f), `element pops (D521): ${f}`);
  for (const f of ['data/look-settings/camera-pop-looks.json', 'services/looks/effects.mjs', 'services/looks/host-render.mjs', 'services/studio-ui/looks-effect-routes.mjs',
    'data/effects/guards.json', 'data/effects/live-fx.json']) assert.ok(files.includes(f), `${f} ships (D517 L2: game effect and camera pop looks)`);
  for (const f of ['data/look-settings/chat-looks.json', 'data/look-settings/overlay-looks.json', 'services/looks/chat.mjs', 'services/looks/overlays.mjs',
    'services/studio-ui/looks-chat-routes.mjs']) assert.ok(files.includes(f), `${f} ships (D517 L3: chat effect and overlay looks)`);
  for (const f of ['services/looks/mission.mjs', 'services/looks/scenes.mjs', 'services/studio-ui/looks-mission-routes.mjs', 'data/look-settings/categories.json',
    'data/overlays/mission-sitrep.json', 'data/mascots/packs.json']) assert.ok(files.includes(f), `${f} ships (D517 L4: mission, mascot and scene looks)`);
  for (const f of ['services/looks/reels.mjs', 'services/studio-ui/looks-reel-routes.mjs', 'services/clip/reel_looks.py', 'services/clip/looks_preview.py',
    'data/clip/look.json', 'data/clip/beatdrop.json', 'data/clip/thumbnail.json', 'data/clip/long-video.json']) assert.ok(files.includes(f), `${f} ships (D517 L5: reel looks and music)`);
  for (const f of ['services/looks/overrides.mjs', 'services/looks/elements.mjs', 'services/looks/previews.mjs', 'services/looks/transitions.mjs',
    'services/looks/transition-render.mjs', 'services/looks/transition-render-worker.mjs', 'services/clip/looks.py', 'services/clip/elements_import.py',
    'data/scene-templates/packs/gameplay-rotation/pack.json', 'data/scene-templates/packs/gameplay-rotation/rot-pip.json']) assert.ok(files.includes(f), `${f} ships (D517, D519)`);
  for (const f of ['services/assistant/providers.mjs', 'services/assistant/context.mjs', 'services/assistant/suggest.mjs', 'services/assistant/assistant.mjs',
    'services/studio-ui/assistant-routes.mjs']) assert.ok(files.includes(f), `${f} ships (D518 Ask AI)`);
  assert.ok(files.includes('data/scene-templates/gameplay.json'), 'the scenario templates (Add a scene for a scenario; missing up to alpha.53)');
  for (const f of ['data/clip/themes/cyberpunk.json', 'data/clip/themes/romance-pink.json', 'data/clip/themes/moods/romance-glow.json', 'data/music/moods/starting-soon.json', 'data/schemas/music-mood.schema.json']) {
    assert.ok(files.includes(f), f);
  }
  assert.deepEqual(dataRefProblems(REPO, files.filter((f) => f !== 'data/posting/auto-post-rules.json')).length, 1, 'the check sees a missing file');
  {
    // Codex review: either quote style counts; comments and joins on another folder (the data dir) do not
    const d = tmp('dataref');
    try {
      mkdirSync(path.join(d, 'data', 'x'), { recursive: true });
      mkdirSync(path.join(d, 'services'), { recursive: true });
      for (const f of ['a.json', 'b.json', 'c.json', 'd.json', 'e.json']) writeFileSync(path.join(d, 'data', 'x', f), '{}');
      writeFileSync(path.join(d, 'services', 'm.mjs'), [
        `const A = path.join(REPO, 'data', 'x', 'a.json');`,
        `const B = path.join(REPO_ROOT, "data", "x", "b.json");`,
        `// const C = path.join(REPO, 'data', 'x', 'c.json');`,
        `/* path.join(REPO, 'data', 'x', 'c.json') */`,
        `const D = path.join(dataDir, 'data', 'x', 'd.json');`,
        // alpha.27 shipped without data/live/host-watch.json: a path climbing from the module's own folder counts too
        `const E = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'x', 'e.json');`,
      ].join('\n'));
      const p = dataRefProblems(d, ['services/m.mjs']);
      assert.deepEqual(p.map((x) => x.replace(/^.*reads /, '').replace(/,.*$/, '')).sort(), ['data/x/a.json', 'data/x/b.json', 'data/x/e.json']);
    } finally { rmSync(d, { recursive: true, force: true }); }
  }
  assert.deepEqual(allowProblems(files), []);
  assert.deepEqual(forbiddenProblems(files, { fontNames: ['Corbel', 'Consolas'] }), []);
  const dis = disabledModules(REPO);
  for (const m of ['obs-websocket', 'rtmp-services', 'obs-vst', 'nv-filters']) assert.ok(dis.includes(m), m);
  // win-capture loads with --allow-screen-capture only (D390, allowed by the user 2026-11-18), so the package ships it
  assert.ok(!dis.includes('win-capture'), 'win-capture ships');
});

test('forbidden paths: legacy, local files, Microsoft fonts, any font, private evidence, feedback, out/, user data, secrets', () => {
  const fontNames = fontNamesFromLicenceDoc(readFileSync(path.join(REPO, 'docs', 'licence-headers.md'), 'utf8'));
  assert.deepEqual(fontNames.sort(), ['Consolas', 'Corbel']);
  const bad = ['legacy/x.js', 'data/profile.local.json', 'data/x.local.json', 'ui/fonts/corbel.ttf', 'ui/fonts/Consolas-Bold.woff2', 'ui/fonts/free.otf',
    'docs/evidence/private/a.png', 'docs/x.md', 'feedback/2026/moment.json', 'out/host/build/ujwalam-host.exe', 'recordings/a.mkv', 'markers/s.jsonl',
    '.env', 'node_modules/ajv/x.js', 'host.local.json', 'data/labels/a.json', 'data/games/codm/local/x.json', 'logs/host.log', 'bin/ujwalam-host.pdb'];
  for (const p of bad) assert.ok(forbiddenProblems([p], { fontNames }).length > 0, p);
  // D344: the pinned OFL fonts are the only font files that may ship; a same-named file with other bytes is caught at build time, any other font stays forbidden
  for (const p of Object.keys(OFL_FONTS)) assert.deepEqual(forbiddenProblems([p], { fontNames }), [], p);
  for (const p of ['data/fonts/Corbel.ttf', 'data/fonts/Consolas-Regular.ttf', 'data/fonts/Inter-Italic.ttf', 'data/fonts/Other.otf', 'studio/fonts/Inter-Regular.ttf', 'data/fonts/inter-regular.ttf']) assert.ok(forbiddenProblems([p], { fontNames }).length > 0, p);
  for (const p of ['ui/corbel-colours.css']) assert.deepEqual(forbiddenProblems([p], { fontNames }), [], 'a css file that merely starts with the name is not a font');
  assert.deepEqual(allowProblems(['bin/ujwalam-host.exe', 'studio/ujwalam-studio.exe', 'studio/Qt6Core.dll', 'studio/Qt6Network.dll', 'studio/platforms/qwindows.dll', 'studio/platforms/qoffscreen.dll', 'obs/bin/64bit/obs.dll', 'obs/obs-plugins/64bit/locales/en-US.pak', 'notices/GPL-2.0.txt', 'Install-Ujwalam.ps1']), []);
  assert.equal(allowProblems(['tests/x.test.mjs', 'random.txt', 'bin/other.exe', 'obs/cef/x.dll', 'obs/bin/64bit/platforms/qminimal.dll', 'obs/bin/64bit/imageformats/qjpeg.dll', 'obs/bin/64bit/platforms/qwindows.dll', 'bin/ujwalam-studio.exe', 'studio/Qt6Svg.dll', 'studio/platforms/qminimal.dll']).length, 10);
  // D360: Qt Quick for the QML studio window, its imports under studio/qml (QtQml and QtQuick only)
  assert.deepEqual(allowProblems(['studio/Qt6Quick.dll', 'studio/Qt6QuickControls2Basic.dll', 'studio/qml/QtQuick/qmldir', 'studio/qml/QtQuick/qtquick2plugin.dll',
    'studio/qml/QtQuick/Controls/Basic/Button.qml', 'studio/qml/QtQuick/Controls/Basic/impl/qmldir', 'studio/qml/QtQml/Models/plugins.qmltypes']), []);
  assert.equal(allowProblems(['studio/Qt6Quick3D.dll', 'studio/qml/QtWebEngine/qmldir', 'studio/qml/QtQuick/x.exe', 'studio/qml/qmldir']).length, 4);
});

test('studioQmlFiles: the listed QML folders, subfolders only where asked, no debug builds or symbols (D360)', () => {
  const kit = path.join(os.tmpdir(), 'kit');
  const f = (name) => ({ name, isFile: () => true, isDirectory: () => false });
  const d = (name) => ({ name, isFile: () => false, isDirectory: () => true });
  const tree = {
    QtQml: [f('qmldir'), f('qmlplugin.dll'), f('qmlplugind.dll'), f('qmlplugin.pdb'), d('Models'), d('XmlListModel')],
    'QtQml/Models': [f('qmldir'), f('modelsplugin.dll')], 'QtQml/WorkerScript': [f('qmldir')],
    QtQuick: [f('qmldir'), d('Controls'), d('Particles')], 'QtQuick/Window': [f('qmldir')], 'QtQuick/Templates': [f('qmldir')],
    'QtQuick/Controls': [f('qmldir'), d('Basic'), d('Material')], 'QtQuick/Controls/impl': [f('qmldir')],
    'QtQuick/Controls/Basic': [f('Button.qml'), d('impl')], 'QtQuick/Controls/Basic/impl': [f('qmldir')],
    'QtQuick/Layouts': [f('qmldir')], 'QtQuick/Dialogs': [f('qmldir'), d('quickimpl')],
    'QtQuick/Dialogs/quickimpl': [f('qmldir'), d('qml')], 'QtQuick/Dialogs/quickimpl/qml': [f('FolderDialog.qml'), d('+Fusion')],
  };
  const list = (dir) => tree[path.relative(path.join(kit, 'qml'), dir).split(path.sep).join('/')] ?? assert.fail(`read ${dir}`);

  const files = studioQmlFiles(kit, { list }).map(([dest]) => dest);
  assert.deepEqual(files.sort(), ['studio/qml/QtQml/Models/modelsplugin.dll', 'studio/qml/QtQml/Models/qmldir', 'studio/qml/QtQml/WorkerScript/qmldir', 'studio/qml/QtQml/qmldir',
    'studio/qml/QtQml/qmlplugin.dll', 'studio/qml/QtQuick/Controls/Basic/Button.qml', 'studio/qml/QtQuick/Controls/Basic/impl/qmldir', 'studio/qml/QtQuick/Controls/impl/qmldir',
    'studio/qml/QtQuick/Controls/qmldir', 'studio/qml/QtQuick/Dialogs/qmldir', 'studio/qml/QtQuick/Dialogs/quickimpl/qml/FolderDialog.qml',
    'studio/qml/QtQuick/Dialogs/quickimpl/qmldir', 'studio/qml/QtQuick/Layouts/qmldir', 'studio/qml/QtQuick/Templates/qmldir',
    'studio/qml/QtQuick/Window/qmldir', 'studio/qml/QtQuick/qmldir']);
  assert.ok(!files.some((p) => p.includes('+')), 'style variants (+Fusion) are left out');
  assert.deepEqual(allowProblems(files), [], 'every file it picks may ship');
});

test('release info and changelog excerpt for the current build (1.0.28), every 1.0.x before it, the last alpha and alpha.1; node version check', () => {
  const cur = JSON.parse(readFileSync(path.join(REPO, 'data', 'release', 'alpha.json'), 'utf8')).current;
  const r = releaseInfo(REPO);
  // 1.0 plan Phase 7: the current build is a release (1.0.28, build 85; posting tray auto-start, theme pack clips &
  // stingers behind flag, Studio stability polish); 1.0.27 (84, faster Settings & navigation, lower idle load,
  // clearer error feedback); 1.0.26 (83, background posting tray, local dashboard,
  // multi-platform analytics and growth charts, D540); 1.0.25 (82, auto mode titles, chat box, faster BeatDrop,
  // clearer Looks menus, stability fixes); 1.0.24 (81, every recording made into clips or reported, task
  // steps, games-only pacing, lucky draw); 1.0.23 (80, own green-screen effects, mode titles, face reactions, D521); 1.0.22 (79, Go live window + platform choice, Looks, rotation, Ask AI); 1.0.21 (78, delay to viewers + Go live event changes + NVENC self-heal); 1.0.20 (77, Instagram rows in plain words + Remove); 1.0.19 (76, BR kills from the game's kill counter,
  // D510); 1.0.18 (75) back to 1.0.0 (57) are in the same changelog file, one build each; older entries stay alphas (last: 56).
  assert.equal(r.version, '1.0.28');
  assert.equal(r.changelog, 'CHANGELOG-1.0.md');
  const log10 = readFileSync(path.join(REPO, 'data', 'release', 'CHANGELOG-1.0.md'), 'utf8');
  assert.match(changelogExcerpt(log10, r.version), /^# Ujwalam 1\.0\.28\n/);
  assert.doesNotMatch(changelogExcerpt(log10, r.version), /## 1\.0\.27/, 'the 1.0.28 excerpt ends before the 1.0.27 section');
  for (let k = 1; k <= 28; k++) assert.equal(releaseInfo(REPO, cur - k).version, `1.0.${28 - k}`);
  assert.match(changelogExcerpt(log10, '1.0.0'), /^# Ujwalam 1\.0\.0\n/);
  assert.doesNotMatch(changelogExcerpt(log10, r.version), /## 1\.0\.0/, 'no 1.0.0 section in the current excerpt');
  const lastAlpha = 56;
  assert.equal(releaseInfo(REPO, lastAlpha).version, `0.1.0-alpha.${lastAlpha}`);
  assert.equal(releaseInfo(REPO, 1).version, '0.1.0-alpha.1', 'an older listed build can still be packaged');
  assert.throws(() => releaseInfo(REPO, 99));
  assert.throws(() => releaseInfo(REPO, 0));
  const log = readFileSync(path.join(REPO, 'data', 'release', 'CHANGELOG-alpha.md'), 'utf8');
  for (const n of [1, lastAlpha]) assert.match(changelogExcerpt(log, `0.1.0-alpha.${n}`), new RegExp(`^# Ujwalam 0\\.1\\.0-alpha\\.${n}\\n`));
  assert.throws(() => changelogExcerpt('## 0.1.0-alpha.2\nx', '0.1.0-alpha.1'));
  assert.equal(changelogExcerpt('## 0.1.0-alpha.1 — d\na\n## 0.1.0-alpha.0\nb\n', '0.1.0-alpha.1'), '# Ujwalam 0.1.0-alpha.1\n\na\n');
  assert.equal(nodeOk('v22.13.0', '22.13.0'), true);
  assert.equal(nodeOk('v22.12.9', '22.13.0'), false);
  assert.equal(nodeOk('26.12.1', '22.13.0'), true);
  assert.equal(nodeOk('v21.99.0', '22.13.0'), false);
});

test('installed spec: data dirs under the data root, OBS runtime and host exe from the install, config from ujwalam.json', () => {
  const d = tmp('spec');
  try {
    const install = path.join(d, 'Ujwalam', '0.1.0-alpha.1');
    const dataRoot = path.join(d, 'Ujwalam', 'data');
    mkdirSync(dataRoot, { recursive: true });
    let s = installedSpec({ install, dataRoot, userArgs: ['--mock', '--no-open'] });
    assert.equal(s.env.UJWALAM_OBS_RUNTIME, path.join(install, 'obs'));
    assert.equal(s.env.UJWALAM_HOST_EXE, path.join(install, 'bin', 'ujwalam-host.exe'));
    assert.equal(s.env.UJWALAM_HOST_DATA, path.join(dataRoot, 'host'));
    assert.equal(s.overlayRoot, path.join(dataRoot, 'overlays'));
    assert.equal(s.profile, path.join(dataRoot, 'profile.local.json'));
    assert.deepEqual(s.argv, ['--alpha', '--data-dir', path.join(dataRoot, 'core'), '--feedback-dir', path.join(dataRoot, 'feedback'), '--profile', s.profile, '--mock', '--no-open']);
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ overlayRoot: path.join(d, 'my-overlays'), profile: 'p/me.json' }));
    s = installedSpec({ install, dataRoot, userArgs: ['--profile', 'x.json'] });
    assert.equal(s.overlayRoot, path.join(d, 'my-overlays'));
    assert.ok(!s.argv.includes(path.join(dataRoot, 'p', 'me.json')), 'a --profile argument wins');
    // D278: an overlayRoot naming the overlays/ folder itself (installs from 2026-11-03) is read as its parent.
    mkdirSync(path.join(d, 'legacy', 'overlays', 'alert-box'), { recursive: true });
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ overlayRoot: path.join(d, 'legacy', 'overlays') }));
    assert.equal(installedSpec({ install, dataRoot }).overlayRoot, path.join(d, 'legacy'));
    mkdirSync(path.join(d, 'kit2', 'overlays', 'overlays'), { recursive: true });
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ overlayRoot: path.join(d, 'kit2', 'overlays') }));
    assert.equal(installedSpec({ install, dataRoot }).overlayRoot, path.join(d, 'kit2', 'overlays'), 'a root that holds overlays/ stays');
    // D283: clipRoot reaches the launcher as UJWALAM_CLIP_ROOT; unset, no clip env
    assert.equal(installedSpec({ install, dataRoot }).env.UJWALAM_CLIP_ROOT, undefined);
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ clipRoot: path.join(d, 'repo') }));
    assert.equal(installedSpec({ install, dataRoot }).env.UJWALAM_CLIP_ROOT, path.join(d, 'repo'));
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ overlayRoot: install }));
    assert.throws(() => installedSpec({ install, dataRoot }), /install dir/);
    assert.throws(() => installedSpec({ install, dataRoot: path.join(install, 'data') }), /install dir/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('clip maker check: the package carries its Python (runtime/python); a damaged install says so in plain words and names the fix', () => {
  // the repo part of the zip has the clipper but no venv; the bundled Python lives under runtime/python only
  const files = repoFiles(REPO);
  for (const f of files) assert.ok(!/(^|\/)\.venv|python\.exe$/.test(f), f);
  assert.ok(files.includes('services/clip/clipper.py'));
  assert.ok(allowProblems(['.venv/Scripts/python.exe']).length > 0 && allowProblems(['python/python.exe']).length > 0, 'a Python outside runtime/ would be refused');
  assert.deepEqual(allowProblems(['runtime/python/python.exe', 'runtime/node/node.exe', 'runtime/ffmpeg/ffmpeg.exe', 'bin/msvcp140.dll', 'studio/vcruntime140.dll', 'msvcp140.dll']), []);
  assert.ok(allowProblems(['data/msvcp140.dll']).length > 0, 'VC++ DLLs only next to the exes');
  const d = tmp('clipcheck');
  try {
    const install = path.join(d, 'Ujwalam', '0.1.0-alpha.1');
    const dataRoot = path.join(d, 'Ujwalam', 'data');
    mkdirSync(path.join(install, 'services', 'studio-ui'), { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    // 1) no clipRoot in ujwalam.json: the launcher uses the install dir; here its runtime\python is missing (damaged)
    const spec = installedSpec({ install, dataRoot });
    assert.equal(spec.clipRoot, null);
    const t = clipTools({ clipRoot: spec.clipRoot ?? install });
    assert.deepEqual([t.py, t.missing], [null, 'python']);
    assert.match(t.reason, /^the clip maker's Python is missing \(no runtime\\python\\python\.exe in /);
    assert.equal(t.fix, CLIP_MAKER_FIX);
    const note = clipMakerNote(t);
    assert.match(note, /^\[ujwalam\] Clips can't be made on this PC yet: the clip maker's Python is missing/);
    assert.ok(note.includes('Repair'), note);
    assert.match(note, /Everything else works\.$/);
    // 1b) the bundled Python and clipper in place: ready
    mkdirSync(path.join(install, 'runtime', 'python'), { recursive: true });
    writeFileSync(path.join(install, 'runtime', 'python', 'python.exe'), '');
    mkdirSync(path.join(install, 'services', 'clip'), { recursive: true });
    writeFileSync(path.join(install, 'services', 'clip', 'clipper.py'), '');
    const ok = clipTools({ clipRoot: install });
    assert.deepEqual([ok.py, ok.missing], [path.join(install, 'runtime', 'python', 'python.exe'), null]);
    assert.equal(clipMakerNote(ok), null);
    rmSync(path.join(install, 'runtime'), { recursive: true, force: true });
    rmSync(path.join(install, 'services', 'clip'), { recursive: true, force: true });
    // 2) clipRoot names a folder with Python but no clipper: the clipper is named
    const maker = path.join(d, 'checkout');
    mkdirSync(path.join(maker, '.venv', 'Scripts'), { recursive: true });
    writeFileSync(path.join(maker, '.venv', 'Scripts', 'python.exe'), '');
    writeFileSync(path.join(dataRoot, 'ujwalam.json'), JSON.stringify({ clipRoot: maker }));
    const s2 = installedSpec({ install, dataRoot });
    const t2 = clipTools({ clipRoot: s2.clipRoot });
    assert.deepEqual([t2.py, t2.missing], [null, 'script']);
    assert.match(t2.reason, /clipper\.py/);
    // 3) a folder with both: ready, no note
    mkdirSync(path.join(maker, 'services', 'clip'), { recursive: true });
    writeFileSync(path.join(maker, 'services', 'clip', 'clipper.py'), '');
    const t3 = clipTools({ clipRoot: s2.clipRoot });
    assert.equal(t3.py, path.join(maker, '.venv', 'Scripts', 'python.exe'));
    assert.equal(t3.missing, null);
    assert.equal(clipMakerNote(t3), null);
    // 4) the GPU venv wins when both exist (the clip maker's own preference)
    mkdirSync(path.join(maker, '.venv-gpu', 'Scripts'), { recursive: true });
    writeFileSync(path.join(maker, '.venv-gpu', 'Scripts', 'python.exe'), '');
    assert.equal(clipTools({ clipRoot: maker }).py, path.join(maker, '.venv-gpu', 'Scripts', 'python.exe'));
    // 5) nothing set at all (a checkout run with clipRoot null is never passed; a null root says "not set up")
    assert.deepEqual([clipTools({ clipRoot: null }).missing, clipMakerNote(clipTools({ clipRoot: null })).includes('not set up')], ['root', true]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('installed run without a profile: the first start makes one from the example and starts; an existing one is kept', () => {
  // Sandbox check 2026-11-24: on a new PC the shortcut started nothing (exit 2, message only in the log).
  const d = tmp('noprof');
  try {
    const pkg = path.join(d, 'pkg');
    mkdirSync(path.join(pkg, 'tools', 'package'), { recursive: true });
    mkdirSync(path.join(pkg, 'services', 'studio-ui'), { recursive: true });
    mkdirSync(path.join(pkg, 'data'), { recursive: true });
    copyFileSync(path.join(REPO, 'tools', 'package', 'run-installed.mjs'), path.join(pkg, 'tools', 'package', 'run-installed.mjs'));
    mkdirSync(path.join(pkg, 'services', 'common'), { recursive: true });
    copyFileSync(path.join(REPO, 'services', 'common', 'install-root.mjs'), path.join(pkg, 'services', 'common', 'install-root.mjs'));
    copyFileSync(path.join(REPO, 'data', 'profile.example.json'), path.join(pkg, 'data', 'profile.example.json'));
    writeFileSync(path.join(pkg, 'release.json'), JSON.stringify({ version: '0.1.0-alpha.0', nodeMin: '22.13.0' }));
    writeFileSync(path.join(pkg, 'services', 'studio-ui', 'launch.mjs'), "export function main() { console.log('LAUNCHED'); return 0; }\n");
    const dataRoot = path.join(d, 'data');
    const run = () => spawnSync(process.execPath, [path.join(pkg, 'tools', 'package', 'run-installed.mjs'), '--mock'], { encoding: 'utf8', env: { ...process.env, UJWALAM_DATA_ROOT: dataRoot }, windowsHide: true });
    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /first start: made .*profile\.local\.json from the example/);
    assert.match(r.stdout, /LAUNCHED/);
    const prof = path.join(dataRoot, 'profile.local.json');
    assert.equal(readFileSync(prof, 'utf8'), readFileSync(path.join(REPO, 'data', 'profile.example.json'), 'utf8'));
    writeFileSync(prof, '{"mine":true}');
    const r2 = run();
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.doesNotMatch(r2.stdout, /first start/);
    assert.equal(readFileSync(prof, 'utf8'), '{"mine":true}');
    // Review M3 (D483): while Setup has not finished bringing data over (its journal next to data\), nothing starts.
    const journal = path.join(d, 'ujwalam-import.json');
    writeFileSync(journal, '{"items":[]}');
    assert.equal(importOpen(dataRoot), journal);
    const r3 = run();
    assert.equal(r3.status, 16, r3.stdout + r3.stderr);
    assert.match(r3.stdout, /Setup has not finished bringing your data over .*Nothing was started/);
    assert.doesNotMatch(r3.stdout, /LAUNCHED/);
    rmSync(journal);
    assert.equal(importOpen(dataRoot), null);
    assert.equal(run().status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('launcher scripts: CRLF line endings, SPDX header, Install-Ujwalam.ps1 parses in Windows PowerShell 5.1', () => {
  for (const f of ['tools/package/Install-Ujwalam.ps1', 'tools/package/Ujwalam.cmd']) {
    const t = readFileSync(path.join(REPO, f), 'latin1');
    assert.ok(!/[^\r]\n/.test(t), `${f} has LF-only lines`);
    assert.match(t, /SPDX-License-Identifier: GPL-3\.0-or-later/);
  }
  const ps = path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1').replace(/'/g, "''");
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps}', [ref]$null, [ref]$e); $e.Count`], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0');
});

test('Install-Ujwalam.ps1 running check: only WMI "Call cancelled" is tried again; any other error stops at once with exit 8 (D539)', { skip: process.platform !== 'win32' && 'Windows PowerShell only' }, () => {
  // The installer's own functions (read from the file by the PowerShell parser, not copied), with Get-ProcessTable,
  // the one WMI query, replaced by a stand-in that prints "call" each time it is asked and then throws or answers.
  const d = tmp('wmi');
  try {
    const harness = path.join(d, 'harness.ps1');
    writeFileSync(harness, [
      'param([string]$Script, [string]$Mode, [string]$Dir)',
      "$ErrorActionPreference = 'Stop'",
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)',
      "foreach ($n in 'Fail', 'Norm-Path', 'Get-ProcessTable', 'Test-WmiCancelled', 'Get-RunningUnder') {",
      '  $f = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $n }, $true)',
      '  if (-not $f) { Write-Host "missing $n"; exit 99 }',
      '  . ([scriptblock]::Create($f.Extent.Text))',
      '}',
      '$script:calls = 0',
      'function Get-ProcessTable {',
      '  $script:calls++; Write-Host "call $script:calls"',
      "  if ($Mode -eq 'other') { throw [System.UnauthorizedAccessException]::new('Access denied') }",
      "  if ($Mode -eq 'always' -or $script:calls -eq 1) { throw [System.Runtime.InteropServices.COMException]::new('Call cancelled', -2147217358) }",
      "  return @(@{ ProcessId = 4242; ParentProcessId = 1; Name = 'ujwalam-studio.exe'; ExecutablePath = (Join-Path $Dir 'ujwalam-studio.exe'); CommandLine = '' })",
      '}',
      '$found = @(Get-RunningUnder $Dir)',
      'Write-Host "found $($found.Count) $($found[0].Name) $($found[0].Id)"',
      'exit 0',
    ].join('\r\n'));
    const ps1 = path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1');
    const run = (mode) => {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness, ps1, mode, d], { encoding: 'utf8', windowsHide: true });
      return { code: r.status, calls: (r.stdout.match(/^call \d+$/gm) ?? []).length, out: `${r.stdout}${r.stderr}` };
    };
    // Cancelled once, then answered: tried again, and the answer is used.
    let r = run('once');
    assert.equal(r.code, 0, r.out);
    assert.equal(r.calls, 2, r.out);
    assert.match(r.out, /found 1 ujwalam-studio\.exe 4242/);
    // Any other error: no retry, the install stops with exit 8 and the error's text.
    r = run('other');
    assert.equal(r.code, 8, r.out);
    assert.equal(r.calls, 1, r.out);
    assert.match(r.out, /\[install\] STOP: could not list running programs .*Access denied/);
    // Cancelled every time: 5 tries, then exit 8 (never "nothing runs").
    r = run('always');
    assert.equal(r.code, 8, r.out);
    assert.equal(r.calls, 5, r.out);
    assert.match(r.out, /\[install\] STOP: could not list running programs .*Call cancelled/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

function fakePackage(root, version) {
  const pkg = path.join(root, `pkg-${version}`);
  mkdirSync(path.join(pkg, 'tools', 'package'), { recursive: true });
  copyFileSync(path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1'), path.join(pkg, 'Install-Ujwalam.ps1'));
  copyFileSync(path.join(REPO, 'tools', 'package', 'Ujwalam.cmd'), path.join(pkg, 'Ujwalam.cmd'));
  // The real start stub when it is built (npm run build:studio); otherwise a stand-in file the installer only copies.
  if (existsSync(START_EXE)) copyFileSync(START_EXE, path.join(pkg, 'ujwalam-start.exe'));
  else writeFileSync(path.join(pkg, 'ujwalam-start.exe'), 'stand-in\n');
  copyFileSync(ICO, path.join(pkg, 'ujwalam.ico'));
  writeFileSync(path.join(pkg, 'release.json'), JSON.stringify({ version, nodeMin: '22.13.0' }));
  writeFileSync(path.join(pkg, 'tools', 'package', 'run-installed.mjs'), `// ${version}\nconsole.log('fake ${version}');\n`);
  // The real settings helper: the installer backs the data folder up with it before an update (2026-11-18).
  copyFileSync(path.join(REPO, 'tools', 'package', 'settings-backup.mjs'), path.join(pkg, 'tools', 'package', 'settings-backup.mjs'));
  // ...and the version grammar it imports (1.0 plan Phase 7).
  mkdirSync(path.join(pkg, 'services', 'common'), { recursive: true });
  copyFileSync(path.join(REPO, 'services', 'common', 'version.mjs'), path.join(pkg, 'services', 'common', 'version.mjs'));
  const rels = ['Install-Ujwalam.ps1', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam.ico', 'release.json', 'tools/package/run-installed.mjs', 'tools/package/settings-backup.mjs', 'services/common/version.mjs'];
  writeFileSync(path.join(pkg, 'SHA256SUMS.txt'), rels.map((r) => `${sha(readFileSync(path.join(pkg, r)))}  ${r}\n`).join(''));
  return pkg;
}

/** System.AppUserModel.ID of each shortcut in dir, read through Shell.Application ('' when none). */
function shortcutAppIds(dir, names) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = (New-Object -ComObject Shell.Application).NameSpace('${dir}'); foreach ($n in ${names.map((n) => `'${n}'`).join(',')}) { '[' + $f.ParseName($n).ExtendedProperty('System.AppUserModel.ID') + ']' }`],
  { encoding: 'utf8', windowsHide: true });
  return out.trim().split(/\r?\n/).map((l) => l.trim().slice(1, -1));
}

function install(pkg, root, ...extra) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(pkg, 'Install-Ujwalam.ps1'),
    '-InstallRoot', path.join(root, 'Ujwalam'), '-StartMenuDir', path.join(root, 'start'), '-DesktopDir', path.join(root, 'desk'), '-TaskbarPinDir', path.join(root, 'pins'), ...extra], { encoding: 'utf8', windowsHide: true });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('Install-Ujwalam.ps1 on a fake package: install, shortcuts, tamper refused, reinstall refused, second version keeps the first, rollback', { timeout: 120_000 }, (t) => {
  const root = tmp('install');
  try {
    const p1 = fakePackage(root, '0.1.0-alpha.1');
    const ir = path.join(root, 'Ujwalam');
    // A pin from an earlier install (no taskbar id) and someone else's pin: only the app's own gets the id (2026-11-19).
    const pins = path.join(root, 'pins');
    mkdirSync(pins, { recursive: true });
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut('${path.join(pins, 'Ujwalam (alpha).lnk')}'); $l.TargetPath = '${path.join(ir, 'ujwalam-start.exe')}'; $l.Arguments = '--live --allow-devices'; $l.Save(); $l = $s.CreateShortcut('${path.join(pins, 'Other.lnk')}'); $l.TargetPath = 'C:\\Windows\\notepad.exe'; $l.Save()`],
    { windowsHide: true });
    let r = install(p1, root);
    if (r.code === 6) { t.skip(`prerequisites missing on this machine: ${r.out}`); return; }
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8'), '0.1.0-alpha.1\r\n');
    assert.ok(!existsSync(path.join(ir, 'previous.txt')));
    for (const f of ['0.1.0-alpha.1/release.json', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam.ico', 'data']) assert.ok(existsSync(path.join(ir, f)), f);
    for (const d of ['start', 'desk']) assert.ok(existsSync(path.join(root, d, 'Ujwalam (alpha).lnk')), d);
    for (const d of ['start', 'desk']) assert.ok(existsSync(path.join(root, d, 'Ujwalam (alpha, practice).lnk')), `${d} practice (D354)`);
    for (const d of ['start', 'desk']) assert.ok(!existsSync(path.join(root, d, 'Ujwalam (alpha, LIVE).lnk')), `${d} no old LIVE shortcut (D354)`);
    // Arguments: devices on both (D282); the default shortcut is the LIVE start, practice has no stream targets (D354;
    // read back through the shell COM object).
    // Target: the windowless ujwalam-start.exe, not Ujwalam.cmd, so no console window opens (D191; 2026-11-08).
    const lnks = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = New-Object -ComObject WScript.Shell; foreach ($n in 'Ujwalam (alpha).lnk','Ujwalam (alpha, practice).lnk') { $l = $s.CreateShortcut((Join-Path '${path.join(root, 'start')}' $n)); $l.Arguments; $l.TargetPath; $l.IconLocation }`],
    { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
    assert.deepEqual([lnks[0], lnks[3]], ['--live --allow-devices', '--allow-devices']);
    for (const target of [lnks[1], lnks[4]]) assert.equal(target.toLowerCase(), path.join(ir, 'ujwalam-start.exe').toLowerCase());
    // Both shortcuts carry the app icon (the .ico copied into the install root).
    for (const loc of [lnks[2], lnks[5]]) assert.equal(loc.toLowerCase(), `${path.join(ir, 'ujwalam.ico')},0`.toLowerCase());
    // Taskbar id (2026-11-19): both app shortcuts and the app's own pin carry it, read back through the shell (not the
    // installer's own code); someone else's pin is left without one.
    assert.deepEqual(shortcutAppIds(path.join(root, 'start'), ['Ujwalam (alpha).lnk', 'Ujwalam (alpha, practice).lnk']), ['Ujwalam.Studio', 'Ujwalam.Studio']);
    assert.deepEqual(shortcutAppIds(path.join(root, 'desk'), ['Ujwalam (alpha).lnk', 'Ujwalam (alpha, practice).lnk']), ['Ujwalam.Studio', 'Ujwalam.Studio']);
    assert.deepEqual(shortcutAppIds(pins, ['Ujwalam (alpha).lnk', 'Other.lnk']), ['Ujwalam.Studio', '']);
    assert.match(r.out, /pinned taskbar shortcut: taskbar id set on Ujwalam \(alpha\)\.lnk/);
    // The root launcher follows current.txt to that version's launcher and on to its run-installed.mjs.
    let run = spawnSync('cmd.exe', ['/d', '/c', path.join(ir, 'Ujwalam.cmd')], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.stdout.trim(), 'fake 0.1.0-alpha.1');

    r = install(p1, root, '-NoShortcuts');
    assert.equal(r.code, 4, r.out);

    const p2 = fakePackage(root, '0.1.0-alpha.2');
    writeFileSync(path.join(p2, 'tools', 'package', 'run-installed.mjs'), 'tampered\n');
    r = install(p2, root, '-NoShortcuts');
    assert.equal(r.code, 7, r.out);
    assert.match(r.out, /changed tools\/package\/run-installed\.mjs/);
    writeFileSync(path.join(p2, 'extra.txt'), 'x');
    rmSync(path.join(p2, 'SHA256SUMS.txt'));
    fakePackage(root, '0.1.0-alpha.2');
    r = install(p2, root, '-NoShortcuts');
    assert.equal(r.code, 7, r.out);
    assert.match(r.out, /extra file extra\.txt/);
    rmSync(path.join(p2, 'extra.txt'));
    r = install(p2, root, '-NoShortcuts');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), '0.1.0-alpha.2');
    assert.equal(readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim(), '0.1.0-alpha.1');
    run = spawnSync('cmd.exe', ['/d', '/c', path.join(ir, 'Ujwalam.cmd')], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.stdout.trim(), 'fake 0.1.0-alpha.2');

    r = install(p2, root, '-Rollback');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(ir, 'current.txt'), 'utf8').trim(), '0.1.0-alpha.1');
    assert.equal(readFileSync(path.join(ir, 'previous.txt'), 'utf8').trim(), '0.1.0-alpha.2');
    run = spawnSync('cmd.exe', ['/d', '/c', path.join(ir, 'Ujwalam.cmd')], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.stdout.trim(), 'fake 0.1.0-alpha.1');
    assert.ok(existsSync(path.join(ir, '0.1.0-alpha.2', 'release.json')), 'nothing deleted');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test('Install-Ujwalam.ps1 -SettingsOnly: clip choices and folders merged into data\\core\\settings.json, clip maker into ujwalam.json, nothing installed (D284)', { timeout: 60_000 }, () => {
  const root = tmp('settings');
  try {
    const p = fakePackage(root, '0.1.0-alpha.1');
    const ir = path.join(root, 'Ujwalam');
    const sf = path.join(ir, 'data', 'core', 'settings.json');
    const maker0 = path.join(root, 'maker');
    mkdirSync(path.join(maker0, 'services', 'clip'), { recursive: true });
    writeFileSync(path.join(maker0, 'services', 'clip', 'clipper.py'), '');
    let r0 = install(p, root, '-SettingsOnly', '-ClipMaker', maker0);
    if (r0.code === 6) return;
    assert.equal(r0.code, 0, r0.out);
    assert.ok(!existsSync(sf), 'clip maker alone: no settings file, so the first-run welcome still asks');
    mkdirSync(path.dirname(sf), { recursive: true });
    writeFileSync(sf, JSON.stringify({ clips: { recording: 'off', live: 'off' }, folders: { recordings: 'E:\\Rec', clips: null }, keep: 1 }));
    const maker = path.join(root, 'maker');
    mkdirSync(path.join(maker, 'services', 'clip'), { recursive: true });
    writeFileSync(path.join(maker, 'services', 'clip', 'clipper.py'), '');
    let r = install(p, root, '-SettingsOnly', '-ClipsWhenLive', 'while', '-ClipsFolder', 'D:\\Clips', '-ClipMaker', maker);
    if (r.code === 6) return;
    assert.equal(r.code, 0, r.out);
    const s = JSON.parse(readFileSync(sf, 'utf8'));
    assert.deepEqual(s.clips, { recording: 'off', live: 'while' }, 'only the given choice changes');
    assert.deepEqual(s.folders, { recordings: 'E:\\Rec', clips: 'D:\\Clips' });
    assert.equal(s.keep, 1, 'other settings kept');
    assert.equal(JSON.parse(readFileSync(path.join(ir, 'data', 'ujwalam.json'), 'utf8')).clipRoot, maker);
    assert.ok(!existsSync(path.join(ir, 'current.txt')), 'nothing installed');
    r = install(p, root, '-SettingsOnly', '-ClipsFolder', 'relative\\clips');
    assert.equal(r.code, 2, r.out);
    r = install(p, root, '-SettingsOnly', '-RecordingsFolder', path.join(ir, '0.1.0-alpha.1', 'rec'));
    assert.equal(r.code, 2, 'not inside the install folder');
    r = install(p, root, '-SettingsOnly');
    assert.equal(r.code, 2, 'needs a setting');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test('full build (real host exe + OBS runtime)', { skip: process.env.UJWALAM_PACKAGE_E2E !== '1' && 'set UJWALAM_PACKAGE_E2E=1 (needs out/host/build and the OBS runtime)', timeout: 600_000 }, async () => {
  const { buildAlpha } = await import('../tools/package/build-alpha.mjs');
  const out = tmp('build');
  try {
    const r = await buildAlpha({ outDir: out });
    const names = readZip(r.zip).map((e) => e.name.replace(/^[^/]+\//, ''));
    assert.deepEqual(allowProblems(names), []);
    assert.deepEqual(forbiddenProblems(names, { fontNames: ['Corbel', 'Consolas'] }), []);
    for (const n of ['ujwalam.ico', 'bin/ujwalam-host.exe', 'studio/ujwalam-studio.exe', 'studio/platforms/qwindows.dll', 'studio/platforms/qoffscreen.dll', 'studio/Qt6Network.dll', 'studio/Qt6Widgets.dll', 'Install-Ujwalam.ps1', 'Ujwalam.cmd', 'ujwalam-start.exe', 'SHA256SUMS.txt', 'notices/GPL-2.0.txt', 'notices/SOURCE-OFFER.txt']) assert.ok(names.includes(n), n);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('packager fails closed without the studio exe, naming npm run build:studio', async () => {
  const { buildAlpha } = await import('../tools/package/build-alpha.mjs');
  const dir = tmp('nostudio');
  try {
    await assert.rejects(buildAlpha({ hostExe: process.execPath, runtime: dir, studioExe: path.join(dir, 'none.exe'), outDir: dir, log: () => {} }), /studio exe not found: .*npm run build:studio/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ujwalam-start.exe (the shortcuts\' target): runs current.txt\'s run-installed.mjs with no console, output to data\\core\\logs\\launcher-*.log, arguments and exit code passed through', {
  skip: (process.platform !== 'win32' || !existsSync(START_EXE)) && 'start stub not built (npm run build:studio)', timeout: 60_000,
}, () => {
  const root = tmp('start');
  try {
    const ir = path.join(root, 'Ujwalam');
    const data = path.join(root, 'data');
    const v = '0.1.0-alpha.7';
    mkdirSync(path.join(ir, v, 'tools', 'package'), { recursive: true });
    copyFileSync(START_EXE, path.join(ir, 'ujwalam-start.exe'));
    writeFileSync(path.join(ir, 'current.txt'), `${v}\r\n`);
    writeFileSync(path.join(ir, v, 'tools', 'package', 'run-installed.mjs'),
      'console.log(JSON.stringify({ argv: process.argv.slice(2), noConsole: process.env.UJWALAM_NO_CONSOLE, log: process.env.UJWALAM_LAUNCH_LOG, cwd: process.cwd() }));\nconsole.error("to stderr");\nprocess.exit(7);\n');
    const env = { ...process.env, UJWALAM_DATA_ROOT: data };
    const run = (exe, args = []) => spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, env, timeout: 30_000 });
    const logs = () => readdirSync(path.join(data, 'core', 'logs')).filter((n) => /^launcher-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-p\d+\.log$/.test(n));

    const r = run(path.join(ir, 'ujwalam-start.exe'), ['--live', '--allow-devices']);
    assert.equal(r.status, 7, 'the launcher\'s exit code');
    assert.equal(r.stdout, '', 'nothing on its own stdout: a GUI exe');
    assert.equal(logs().length, 1);
    const logFile = path.join(data, 'core', 'logs', logs()[0]);
    const text = readFileSync(logFile, 'utf8');
    const seen = JSON.parse(text.split(/\r?\n/).find((l) => l.startsWith('{')));
    assert.deepEqual(seen.argv, ['--live', '--allow-devices']);
    assert.equal(seen.noConsole, '1');
    assert.equal(seen.log.toLowerCase(), logFile.toLowerCase());
    assert.equal(seen.cwd.toLowerCase(), path.join(ir, v).toLowerCase());
    assert.match(text, /^to stderr$/m);
    assert.match(text, /\[ujwalam-start\] launcher ended \(exit 7\)/);

    // 1.0 plan Phase 7: a release version "1.0.0" in current.txt runs that folder too (services/common/version.mjs).
    const rv = '1.0.0';
    mkdirSync(path.join(ir, rv, 'tools', 'package'), { recursive: true });
    writeFileSync(path.join(ir, rv, 'tools', 'package', 'run-installed.mjs'), 'console.log(JSON.stringify({ cwd: process.cwd() }));\nprocess.exit(5);\n');
    writeFileSync(path.join(ir, 'current.txt'), `${rv}\r\n`);
    assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 5, 'current.txt "1.0.0" runs the 1.0.0 folder');
    assert.ok(logs().some((n) => readFileSync(path.join(data, 'core', 'logs', n), 'utf8').includes(JSON.stringify({ cwd: path.join(ir, rv) }))), 'ran in the 1.0.0 folder');
    for (const bad of ['1.0', '1.0.0-beta.1', '1.0.0-alpha.', '1234567.0.0', '1.0.0-alpha.1234567', '1..0.0', '1.0.0-alpha.1.2']) {
      mkdirSync(path.join(ir, bad, 'tools', 'package'), { recursive: true });
      writeFileSync(path.join(ir, bad, 'tools', 'package', 'run-installed.mjs'), 'process.exit(5);\n');
      writeFileSync(path.join(ir, 'current.txt'), `${bad}\r\n`);
      assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 3, `current.txt "${bad}" is not a version`);
    }
    writeFileSync(path.join(ir, 'current.txt'), `${v}\r\n`);

    rmSync(path.join(ir, v, 'tools', 'package', 'run-installed.mjs'));
    assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 3, 'missing version folder');
    writeFileSync(path.join(ir, 'current.txt'), '..\\..\\x\r\n');
    assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 3, 'current.txt must name a version');
    assert.ok(logs().some((n) => /not a version/.test(readFileSync(path.join(data, 'core', 'logs', n), 'utf8'))));

    // D481, one folder (1.0.4 on): next to ujwalam-install.json it runs <root>\program, also while a current.txt is
    // still there (a change from version folders that stopped half way); no program folder = 3.
    writeFileSync(path.join(ir, 'ujwalam-install.json'), '{"layout":"single-folder","program":"program","version":"1.0.4"}\r\n');
    assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 3, 'marker but no program folder');
    mkdirSync(path.join(ir, 'program', 'tools', 'package'), { recursive: true });
    writeFileSync(path.join(ir, 'program', 'tools', 'package', 'run-installed.mjs'), 'console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));\nprocess.exit(4);\n');
    assert.equal(run(path.join(ir, 'ujwalam-start.exe')).status, 4, 'the program folder runs');
    assert.ok(logs().some((n) => readFileSync(path.join(data, 'core', 'logs', n), 'utf8').includes(JSON.stringify({ cwd: path.join(ir, 'program'), argv: ['--live', '--allow-devices'] }))), 'in the program folder, the main shortcut\'s arguments');
    rmSync(path.join(ir, 'current.txt'));
    assert.equal(run(path.join(ir, 'ujwalam-start.exe'), ['--mock']).status, 4);
    // With no UJWALAM_DATA_ROOT, the log goes to <root>\data (install_root.h): the user's data folder next to program.
    const env2 = { ...process.env, LOCALAPPDATA: path.join(root, 'no-such-local') };
    delete env2.UJWALAM_DATA_ROOT;
    assert.equal(spawnSync(path.join(ir, 'ujwalam-start.exe'), [], { encoding: 'utf8', windowsHide: true, env: env2, timeout: 30_000 }).status, 4);
    assert.ok(readdirSync(path.join(ir, 'data', 'core', 'logs')).some((n) => /^launcher-.*\.log$/.test(n)), 'log in <root>\\data\\core\\logs');
    assert.ok(!existsSync(path.join(root, 'no-such-local')), 'never the old %LOCALAPPDATA% folder');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test('launcher logs: the newest 10 launcher-*.log files are kept, other files untouched', () => {
  const d = tmp('launchlogs');
  try {
    for (let i = 0; i < 13; i++) writeFileSync(path.join(d, `launcher-2026-11-${String(i + 1).padStart(2, '0')}T10-00-00-p${100 + i}.log`), 'x');
    writeFileSync(path.join(d, 'host-2026-11-01T10-00-00.log'), 'x');
    const asked = [];
    const removed = pruneLaunchLogs(d, 10, { running: (pid) => { asked.push(pid); return false; } }); // no launcher runs
    assert.deepEqual(removed, ['launcher-2026-11-01T10-00-00-p100.log', 'launcher-2026-11-02T10-00-00-p101.log', 'launcher-2026-11-03T10-00-00-p102.log']);
    assert.deepEqual(asked, [100, 101, 102], 'only the logs past the newest 10 are checked, by the pid in their name');
    assert.equal(readdirSync(d).filter((n) => n.startsWith('launcher-')).length, 10);
    assert.ok(existsSync(path.join(d, 'host-2026-11-01T10-00-00.log')));
    assert.deepEqual(pruneLaunchLogs(path.join(d, 'none')), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('launcher logs: an old log whose -p<pid> is a running launcher is kept (D540 M1: it still writes it)', () => {
  const d = tmp('launchlogs-run');
  try {
    for (let i = 0; i < 12; i++) writeFileSync(path.join(d, `launcher-2026-11-${String(i + 1).padStart(2, '0')}T10-00-00-p${100 + i}.log`), 'x');
    assert.deepEqual(pruneLaunchLogs(d, 10, { running: (pid) => pid === 100 }), ['launcher-2026-11-02T10-00-00-p101.log']);
    assert.ok(existsSync(path.join(d, 'launcher-2026-11-01T10-00-00-p100.log')), 'the running launcher\'s log stays');
    assert.equal(pidRunning(process.pid), true, 'this process runs');
    assert.deepEqual(pruneLaunchLogs(d, 10, { running: () => false }), ['launcher-2026-11-01T10-00-00-p100.log'], 'removed once it ended');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('HOW-TO.md ships in the zip: allowlisted top file, built from docs/how-to.md by the packager', () => {
  assert.deepEqual(allowProblems(['HOW-TO.md']), []);
  assert.deepEqual(forbiddenProblems(['HOW-TO.md'], { fontNames: ['Corbel', 'Consolas'] }), []);
  const doc = readFileSync(path.join(REPO, 'docs', 'how-to.md'), 'utf8');
  assert.match(doc, /^# Ujwalam how-to/);
  const build = readFileSync(path.join(REPO, 'tools', 'package', 'build-alpha.mjs'), 'utf8');
  assert.match(build, /put\('HOW-TO\.md', 'generated', \{ src: path\.join\(REPO, 'docs', 'how-to\.md'\) \}\)/);
});

// ---- app icon (tools/make-icon.mjs) ----------------------------------------------------------------------------------
// Top-level resource types of a PE file (RT_ICON = 3, RT_GROUP_ICON = 14), read from its resource directory.
function peResourceTypes(file) {
  const b = readFileSync(file);
  const pe = b.readUInt32LE(0x3c);
  const nSec = b.readUInt16LE(pe + 6), optSize = b.readUInt16LE(pe + 20), opt = pe + 24;
  const dd = opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96);
  const rva = b.readUInt32LE(dd + 2 * 8);
  if (!rva) return [];
  let off = -1;
  for (let i = 0; i < nSec; i++) {
    const s = opt + optSize + i * 40, va = b.readUInt32LE(s + 12), raw = b.readUInt32LE(s + 20), len = Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16));
    if (rva >= va && rva < va + len) off = raw + (rva - va);
  }
  if (off < 0) return [];
  const nNamed = b.readUInt16LE(off + 12), nId = b.readUInt16LE(off + 14), ids = [];
  for (let i = 0; i < nNamed + nId; i++) if (i >= nNamed) ids.push(b.readUInt32LE(off + 16 + i * 8));
  return ids;
}

test('app icon: .ico has all sizes as PNG entries, matches the generator, and ships (allowlist, installer, packager)', async () => {
  const { build, ICO_SIZES } = await import('../tools/make-icon.mjs');
  const ico = readFileSync(ICO);
  assert.equal(ico.readUInt16LE(2), 1, 'type = icon');
  const n = ico.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < n; i++) {
    const o = 6 + 16 * i, w = ico[o] || 256, len = ico.readUInt32LE(o + 8), off = ico.readUInt32LE(o + 12);
    assert.equal(ico.subarray(off, off + 8).toString('hex'), '89504e470d0a1a0a', `entry ${w} is a PNG`);
    assert.equal(ico.readUInt32BE(off + 16), w, 'PNG width = entry width');
    assert.ok(off + len <= ico.length);
    sizes.push(w);
  }
  assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 256]);
  assert.deepEqual(sizes, [...ICO_SIZES]);
  assert.ok(build().ico.equals(ico), 'committed .ico equals the generator output (run node tools/make-icon.mjs)');
  assert.ok(readFileSync(path.join(REPO, 'app', 'studio', 'res', 'ujwalam.svg'), 'utf8').startsWith('<svg'));
  assert.ok(readFileSync(path.join(REPO, 'ui', 'favicon.svg'), 'utf8').startsWith('<svg'));
  assert.match(readFileSync(path.join(REPO, 'ui', 'index.html'), 'utf8'), /<link rel="icon"[^>]*href="\/favicon\.svg"/);
  assert.deepEqual(allowProblems(['ujwalam.ico', 'ui/favicon.svg']), []);
  const ps = readFileSync(path.join(REPO, 'tools', 'package', 'Install-Ujwalam.ps1'), 'utf8');
  assert.equal((ps.match(/\.IconLocation = \$iconLoc/g) ?? []).length, 3, 'the two start shortcuts and the setup shortcut (2026-11-18) set IconLocation');
  assert.match(readFileSync(path.join(REPO, 'tools', 'package', 'build-alpha.mjs'), 'utf8'), /put\('ujwalam\.ico'/);
  const cm = readFileSync(path.join(REPO, 'app', 'studio', 'CMakeLists.txt'), 'utf8');
  assert.equal((cm.match(/res\/ujwalam\.rc/g) ?? []).length, 3, 'the studio, start and posting tray (D540 M1) exes get the .rc');
});

test('app icon: the built studio, start and posting tray exes carry an icon resource', (t) => {
  const exes = [STUDIO_EXE, START_EXE, POSTING_EXE].filter((f) => existsSync(f));
  if (exes.length < 3) { t.skip('build the studio first (npm run build:studio)'); return; }
  for (const f of exes) {
    const ids = peResourceTypes(f);
    assert.ok(ids.includes(14) && ids.includes(3), `${path.basename(f)} has RT_GROUP_ICON and RT_ICON (types: ${ids})`);
  }
});

test('bundled OFL fonts (D344): the repo files are the pinned bytes, each family has its licence text, notices record every hash', async () => {
  const { createHash } = await import('node:crypto');
  const notices = readFileSync(path.join(REPO, 'docs', 'third-party-notices.md'), 'utf8');
  for (const [rel, sha] of Object.entries(OFL_FONTS)) {
    assert.equal(createHash('sha256').update(readFileSync(path.join(REPO, rel))).digest('hex'), sha, rel);
    assert.ok(notices.includes(sha), `docs/third-party-notices.md lists ${rel}`);
  }
  for (const [rel, sha] of Object.entries(OFL_FONT_LICENCE_SHA)) {
    assert.equal(createHash('sha256').update(readFileSync(path.join(REPO, rel))).digest('hex'), sha, `${rel} is the pinned licence text`);
    assert.ok(notices.includes(sha), `docs/third-party-notices.md lists the hash of ${rel}`);
  }
  for (const rel of OFL_FONT_LICENCES) assert.match(readFileSync(path.join(REPO, rel), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/, rel);
  const all = repoFiles(REPO);
  for (const rel of [...Object.keys(OFL_FONTS), ...OFL_FONT_LICENCES]) assert.ok(all.includes(rel), `${rel} is packaged`);
  assert.deepEqual(allowProblems([...Object.keys(OFL_FONTS), ...OFL_FONT_LICENCES]), []);
});

test('D517 L3b: the storm, charge and alert box ports ship (pages and scripts), and the feed scopes that route the old pages to them', () => {
  const all = repoFiles(REPO);
  const rels = ['ujwalam-chat-storm/index.html', 'ujwalam-chat-storm/storm.js', 'ujwalam-chat-charge/index.html', 'ujwalam-chat-charge/charge.js',
    'ujwalam-alert-box/index.html', 'ujwalam-alert-box/alerts.js'].map((r) => `services/overlay-server/pages/${r}`);
  for (const rel of [...rels, 'data/overlays/feed-scopes.json', 'data/look-settings/chat-looks.json', 'data/look-settings/overlay-looks.json']) {
    assert.ok(all.includes(rel), `${rel} is packaged`);
    assert.deepEqual(allowProblems([rel]), [], rel);
    assert.deepEqual(forbiddenProblems([rel], { fontNames: [] }), [], rel);
  }
});

test('D391: the generated cyberpunk stingers ship (presets and per-canvas WebM), no other media does', () => {
  const all = repoFiles(REPO);
  for (const id of ['neon-glitch', 'synthwave-sweep', 'cyan-grid']) {
    for (const rel of [`data/transitions/stingers/${id}.json`, `data/transitions/stingers/${id}-h.webm`, `data/transitions/stingers/${id}-v.webm`]) {
      assert.ok(all.includes(rel), `${rel} is packaged`);
      assert.deepEqual(allowProblems([rel]), [], rel);
      assert.deepEqual(forbiddenProblems([rel], { fontNames: [] }), [], rel);
    }
  }
  assert.ok(all.includes('data/transitions/easing.json'));
  for (const p of ['data/transitions/stingers/x.mp4', 'data/transitions/other/a-h.webm', 'data/media/neon-glitch-h.webm', 'data/transitions/stingers/Bad-h.webm']) assert.ok(forbiddenProblems([p], { fontNames: [] }).length > 0, p);
});

test('bundled kill sounds (CC0 1.0): all 17 .ogg files match manifest.json and KILL_SOUNDS, notices record every hash, arbitrary .ogg stays forbidden', () => {
  const notices = readFileSync(path.join(REPO, 'docs', 'third-party-notices.md'), 'utf8');
  const manifest = JSON.parse(readFileSync(path.join(REPO, 'data', 'audio', 'kill-sounds', 'manifest.json'), 'utf8'));
  assert.equal(manifest.files.length, 17);
  assert.equal(Object.keys(KILL_SOUNDS).length, 17);
  for (const entry of manifest.files) {
    const rel = `data/audio/kill-sounds/${entry.name}`;
    assert.equal(KILL_SOUNDS[rel], entry.sha256, rel);
    assert.equal(sha(readFileSync(path.join(REPO, rel))), entry.sha256, rel);
    assert.ok(notices.includes(entry.sha256), `docs/third-party-notices.md lists ${rel}`);
  }
  assert.match(readFileSync(path.join(REPO, 'data', 'audio', 'kill-sounds', 'LICENSE-CC0.txt'), 'utf8'), /CC0 1\.0 Universal/);
  const all = repoFiles(REPO);
  for (const rel of [...Object.keys(KILL_SOUNDS), ...KILL_SOUND_META]) {
    assert.ok(all.includes(rel), `${rel} is packaged`);
    assert.deepEqual(allowProblems([rel]), [], rel);
    assert.deepEqual(forbiddenProblems([rel], { fontNames: [] }), [], rel);
  }
  for (const p of ['data/audio/kill-sounds/extra.ogg', 'data/audio/other.ogg', 'data/media/hit-01.ogg']) {
    assert.ok(allowProblems([p]).length > 0, `not allowlisted: ${p}`);
    assert.ok(forbiddenProblems([p], { fontNames: [] }).length > 0, `forbidden media: ${p}`);
  }
});

test('transition (Codex review 2026-11-20): the zip and its .sha256 stay next to the single setup unless --drop-zip; installs from alpha.35 and older find it', () => {
  assert.equal(keepZipFor(), true);
  assert.equal(keepZipFor({}), true);
  assert.equal(keepZipFor({ dropZip: true }), false);
  // The pattern the alpha.35 updater (services/studio-ui/setup-update.mjs before the single file) scans the folder with.
  const OLD_ZIP_RE = /^ujwalam-(\d{1,6}\.\d{1,6}\.\d{1,6}-alpha\.\d{1,6})-win64\.zip$/;
  // An alpha build's zip still matches it; the release 1.0.0 is offered only through Setup.exe (alpha.36 and later).
  const v = releaseInfo(REPO, 56).version;
  assert.match(`ujwalam-${v}-win64.zip`, OLD_ZIP_RE);
  const src = readFileSync(path.join(REPO, 'tools', 'package', 'build-alpha.mjs'), 'utf8');
  assert.match(src, /if \(!keepZipFor\(opts\)\)/, 'the build removes the zip only through keepZipFor');
});
