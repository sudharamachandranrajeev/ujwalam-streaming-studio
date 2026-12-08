// SPDX-License-Identifier: GPL-3.0-or-later
// Theme revamp, 3 new reference themes (Tactile Forge, Mint Paper, Aurora Glass), and GPU-free surface engine
// (docs/plan/2026-12-08-theme-revamp-and-memory-efficiency.md). Part 1 (no Qt): 15 shipped packs, default preserved,
// Theme.grad and Theme.rim members and caching in QmlTheme, theme::available() cache + watcher invalidation,
// ShadowLayers steps reduced from 14 to 6, zero GPU/effect items in QML, and UTexture/RareUI preservation.
// Part 2 (headless probe, skipped when the studio shell is not built): verifies Theme.grad and Theme.rim in full vs plain.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');
const text = (...p) => readFileSync(path.join(REPO, ...p), 'utf8');
const themeDir = path.join(REPO, 'data', 'themes');
const packFiles = readdirSync(themeDir).filter((f) => f.endsWith('.json') && f !== 'theme.schema.json').sort();
const packs = packFiles.map((f) => JSON.parse(text('data', 'themes', f)));

describe('theme revamp & 3 new reference themes (files, no Qt)', () => {
  test('15 packs ship including tactile-forge, mint-paper and aurora-glass; violet-night stays default', () => {
    assert.equal(packs.length, 15);
    const byId = Object.fromEntries(packs.map((p) => [p.id, p]));
    for (const id of ['tactile-forge', 'mint-paper', 'aurora-glass']) assert.ok(byId[id], `${id}.json exists`);
    assert.equal(byId['tactile-forge'].dark, true);
    assert.equal(byId['tactile-forge'].name, 'Tactile Forge');
    assert.equal(byId['mint-paper'].dark, false);
    assert.equal(byId['mint-paper'].name, 'Mint Paper');
    assert.equal(byId['aurora-glass'].dark, true);
    assert.equal(byId['aurora-glass'].name, 'Aurora Glass');
    assert.match(text('app', 'studio', 'src', 'theme.cpp'), /kDefaultId = QStringLiteral\("violet-night"\)/);
    for (const p of packs) {
      assert.ok(p.gradients?.window && p.gradients?.panel && p.gradients?.accent && p.gradients?.control, `${p.id} has full gradients`);
      assert.ok(p.system?.elevation && p.system?.ring, `${p.id} has system elevation & ring`);
    }
  });

  test('theme::available() is cached and invalidated on file watcher / reload / apply', () => {
    const cpp = text('app', 'studio', 'src', 'theme.cpp');
    assert.match(cpp, /g_availCache/);
    assert.match(cpp, /if \(g_availCached && g_availDirs == dirs\)\s*return g_availCache;/);
    assert.match(cpp, /invalidateAvailableCache\(\)/);
    // QFileSystemWatcher kick lambda invalidates cache before scheduling reload
    const watch = cpp.slice(cpp.indexOf('void startWatch()'), cpp.indexOf('} // namespace'));
    assert.match(watch, /invalidateAvailableCache\(\)/);
    const h = text('app', 'studio', 'src', 'theme.h');
    assert.match(h, /QJsonObject gradientsBlock\(\);/);
    assert.match(h, /QJsonObject depthBlock\(\);/);
  });

  test('QmlTheme exposes pre-built grad and rim properties, never rebuilt in effectsSwitched, verified by checkCache', () => {
    const h = text('app', 'studio', 'src', 'qml_bridge.h');
    assert.match(h, /Q_PROPERTY\(QVariantMap grad READ grad NOTIFY fxChanged\)/);
    assert.match(h, /Q_PROPERTY\(QVariantMap rim READ rim NOTIFY fxChanged\)/);
    const cpp = text('app', 'studio', 'src', 'qml_bridge.cpp');
    for (const k of ['winTop', 'winBot', 'panelTop', 'panelBot', 'accentTop', 'accentBot', 'ctrlTop', 'ctrlBot', 'hasWindow', 'hasPanel', 'hasAccent', 'hasControl'])
      assert.ok(cpp.includes(`"${k}"`), `grad key ${k}`);
    for (const k of ['top', 'topAlpha', 'bot', 'botAlpha', 'glow', 'glowAlpha'])
      assert.ok(cpp.includes(`"${k}"`), `rim key ${k}`);
    assert.match(cpp, /grad_ = buildGrad\(\);[\s\S]*gradPlain_ = buildGradPlain\(\);[\s\S]*rim_ = buildRim\(\);[\s\S]*rimPlain_ = buildRimPlain\(\);/);
    assert.match(cpp, /QmlTheme::grad\(\) const \{ return fx\(\) == QStringLiteral\("plain"\) \? gradPlain_ : grad_; \}/);
    assert.match(cpp, /QmlTheme::rim\(\) const \{ return fx\(\) == QStringLiteral\("plain"\) \? rimPlain_ : rim_; \}/);
    assert.match(cpp, /buildGrad\(\), buildRim\(\)/, 'checkCache covers grad and rim');
    const fxSwitched = cpp.slice(cpp.indexOf('void QmlTheme::effectsSwitched()'), cpp.indexOf('QString QmlTheme::id()'));
    assert.ok(!fxSwitched.includes('rebuild()'), 'effectsSwitched never calls rebuild()');
  });

  test('ShadowLayers reduces steps from 14 to 6 and QML surfaces use zero GPU effects / shaders', () => {
    const sh = text('app', 'studio', 'qml', 'ShadowLayers.qml');
    assert.match(sh, /property int steps:\s*6\b/);
    const qmlFiles = ['ShadowLayers.qml', 'Main.qml', 'UPanel.qml', 'UCard.qml', 'UButton.qml', 'UField.qml', 'USwitch.qml', 'USlider.qml'];
    for (const f of qmlFiles) {
      const src = text('app', 'studio', 'qml', f);
      assert.ok(src.startsWith('// SPDX-License-Identifier: GPL-3.0-or-later\n'), `${f} SPDX`);
      assert.ok(!src.includes('\r'), `${f} uses LF`);
      const code = src.replace(/\/\/.*$/gm, '');
      assert.ok(!/MultiEffect|DropShadow|FastBlur|ShaderEffect|OpacityMask|\bGlow\b|layer\.enabled\s*:\s*true/.test(code), `${f} uses zero GPU/shader effects`);
    }
    assert.match(text('app', 'studio', 'qml', 'Main.qml'), /Theme\.fx !== "plain" && Theme\.grad\.hasWindow/);
    assert.match(text('app', 'studio', 'qml', 'UPanel.qml'), /Theme\.fx !== "plain" && Theme\.grad\.hasPanel/);
    assert.match(text('app', 'studio', 'qml', 'UCard.qml'), /!cardTex\.on && Theme\.fx !== "plain" && Theme\.grad\.hasPanel/);
    assert.match(text('app', 'studio', 'qml', 'UButton.qml'), /b\.look === "" && !b\.bare && !btex\.on/);
    assert.match(text('app', 'studio', 'qml', 'UField.qml'), /!fieldTex\.on && !f\.activeFocus && !f\.error/);
    assert.match(text('app', 'studio', 'qml', 'USwitch.qml'), /Theme\.grad\.hasAccent/);
    assert.match(text('app', 'studio', 'qml', 'USlider.qml'), /!trackTex\.on && Theme\.fx !== "plain"/);
  });
});

const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;

describe('theme revamp in the studio window (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe(themeId, actions = []) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-threv-'));
    dirs.push(dataDir);
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'v'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags: createFlags({ dataDir }), authority: null, limits: { statusPollMs: 50 }, log: () => {} });
    const { port } = await srv.listen();
    try {
      const r = await new Promise((resolve) => {
        const child = spawn(SHELL_EXE, [], {
          windowsHide: true,
          env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1', UJWALAM_THEME: themeId,
            QT_QPA_FONTDIR: path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts'),
            UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: '6000', UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') },
        });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        const t = setTimeout(() => child.kill(), 30_000);
        child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
      });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      return JSON.parse(m[1]);
    } finally { await srv.close(); }
  }

  test('new themes expose grad and rim in full mode and disable cleanly in performance (plain) mode', async () => {
    const aurora = await probe('aurora-glass');
    assert.equal(aurora.state.fx, 'full');
    assert.equal(aurora.state.themeGrad.hasWindow, true);
    assert.equal(aurora.state.themeGrad.hasPanel, true);
    assert.equal(aurora.state.themeGrad.hasAccent, true);
    assert.equal(aurora.state.themeGrad.hasControl, true);
    assert.ok(aurora.state.themeRim.topAlpha > 0 && aurora.state.themeRim.glowAlpha > 0);

    const plain = await probe('aurora-glass', ['effects:performance']);
    assert.equal(plain.state.fx, 'plain');
    assert.equal(plain.state.themeGrad.hasWindow, false);
    assert.equal(plain.state.themeGrad.hasPanel, false);
    assert.equal(plain.state.themeGrad.hasAccent, false);
    assert.equal(plain.state.themeGrad.hasControl, false);
    assert.equal(plain.state.themeRim.topAlpha, 0);
    assert.equal(plain.state.themeRim.botAlpha, 0);
    assert.equal(plain.state.themeRim.glowAlpha, 0);
    assert.ok(plain.itemCount < aurora.itemCount, `plain items (${plain.itemCount}) < full items (${aurora.itemCount})`);
  });

  test('tactile-forge and mint-paper load cleanly with Settings > Appearance open', async () => {
    for (const id of ['tactile-forge', 'mint-paper']) {
      const p = await probe(id, ['settings-open', 'settings-page:Appearance']);
      assert.equal(p.theme, id);
      assert.ok(p.tree.some((n) => n.name === `themeCard:${id}`));
      assert.ok(p.state.themeRim.topAlpha > 0);
    }
  });
});
