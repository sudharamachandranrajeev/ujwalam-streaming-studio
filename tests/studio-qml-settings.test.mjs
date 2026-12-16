// SPDX-License-Identifier: GPL-3.0-or-later
// Settings in the QML studio (plan Q3, D355): the QML twins of the widget studio's Settings tests
// (studio-qt-shell.test.mjs, studio-qt-themes.test.mjs), with the same probe actions (settings-open, settings-page:<title>,
// settings-flag:<id>:on, settings-save ...). Headless probe (UJWALAM_HEADLESS=1, offscreen, never on a screen) against a
// real UI server and the fake host; the settings land in the test's own data folder. Skipped when the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;
const DEFS = JSON.parse(readFileSync(new URL('../data/flags.json', import.meta.url), 'utf8')).flags;

function runShell(env) {
  return new Promise((resolve) => {
    const child = spawn(SHELL_EXE, [], {
      windowsHide: true,
      env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1', ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill(), 40_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

describe('QML studio Settings (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  // refuse(method, url, body) → true: a server in front answers 400 bad-settings (an older server), else passes it on.
  async function probe(actions = [], ms = 6000, env = {}, prepare = null, refuse = null, srvOpts = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-set-')); dirs.push(dataDir);
    if (prepare) prepare(dataDir);
    const flags = createFlags({ dataDir });
    const fake = createFakeHost({ outputsReady: true });
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 's'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host: fake, launchKey: key, dataDir, flags, authority: null, limits: { statusPollMs: 50 }, log: () => {}, ...srvOpts });
    let { port } = await srv.listen();
    const front = refuse ? await frontOf(port, refuse) : null;
    if (front) port = front.address().port;
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms),
        UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(','), ...env });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError)/, 'no QML errors');
      const p = JSON.parse(m[1]);
      const file = path.join(dataDir, 'settings.json');
      return { p, s: p.state, flags, dataDir, saved: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null, out: r.out };
    } finally { front?.close(); srv.close(); }
  }
  function frontOf(port, refuse) {
    const s = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (refuse(req.method, req.url, body.toString('utf8'))) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end('{"error":"bad-settings"}');
        }
        const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${port}`, // the server checks both
          ...(req.headers.origin ? { origin: `http://127.0.0.1:${port}` } : {}) } }, (u) => {
          res.writeHead(u.statusCode, u.headers);
          u.pipe(res);
        });
        up.on('error', () => res.destroy());
        up.end(body);
      });
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
  }
  const node = (p, name) => p.tree.find((n) => n.name === name);
  const done = (p) => p.actions.map((a) => [a.action, a.done]);

  test('nav groups General / Live / Studio / Clips, the pages in them, Advanced last; each flag on its own page, A-Z, plain words only', async () => {
    const { p, s } = await probe(['settings-open', 'settings-section:Advanced']);
    assert.deepEqual(done(p), [['settings-open', true], ['settings-section:Advanced', true]]);
    assert.deepEqual(s.settings.navGroups, ['GENERAL', 'LIVE', 'STUDIO', 'CLIPS', 'LOOKS'], 'headings are not pages');
    assert.deepEqual(s.settings.sections, ['Appearance', 'Help & tips', 'Stream', 'Show', 'Scenes', 'Camera', 'Game effects', 'Mission', 'Transitions', 'Connections', 'Chat & bots', 'Chat layer', 'Editing', 'Preview', 'Clips', 'Posting & growth', 'Folders', 'Storage', 'Downloads',
      'Transition looks', 'Game effect looks', 'Camera pop looks', 'Chat effect looks', 'Overlay and alert looks', 'Mission and mascot looks', 'Scene looks', 'Reel looks', 'Music', 'Imported elements', // D517 Looks
      'Advanced']); // Downloads: D404 download manager; Storage: D469; Show: D511; Scenes: MV1 (D515)
    assert.equal(s.settings.motionChoices, 3, 'Follow Windows / Always on / Off');
    assert.equal(s.settings.motion, 'system');
    assert.equal(s.flagsInSettings, true);
    const rows = s.settings.flagRows;
    // A finished feature ("setting": true in data/flags.json, 2026-11-26) has its own switch in its section, not a FEATURES row.
    const featureFlags = s.flags.filter((f) => DEFS.find((x) => x.id === f.id)?.setting !== true);
    assert.equal(rows.length, featureFlags.length, 'a row for every flag the server lists that is not a finished feature');
    assert.ok(featureFlags.length < s.flags.length, 'some flags are finished features with their own switch');
    for (const r of rows) {
      const f = { ...DEFS.find((x) => x.id === r.id), ...s.flags.find((x) => x.id === r.id) };
      assert.equal(r.on, f.on, r.id);
      assert.equal(r.label, f.label, r.id);
      assert.equal(r.summary, f.summary, `${r.id}: its plain summary is shown`);
      assert.equal(r.page, f.page, r.id);
      assert.doesNotMatch(`${r.label} ${r.summary}`, /\bD\d{2,}\b|[\\/][\w.-]+\.(json|mjs|cpp|md)\b/, `${r.id}: no decision numbers or file paths`);
      if (r.page === 'advanced') assert.equal(r.visible, true, r.id);
    }
    const byPage = (pg) => rows.filter((r) => r.page === pg).map((r) => r.label);
    for (const pg of new Set(rows.map((r) => r.page))) {
      const labels = byPage(pg);
      assert.deepEqual(labels, [...labels].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), `${pg}: A-Z by name`);
    }
    assert.ok(byPage('advanced').length >= 1 && byPage('clips').length >= 10 && byPage('editing').includes('Layer effects'));
    assert.equal(s.settings.dirty, false, 'nothing changed yet');
    // the window itself: every flag switch shows its label and no flag id or description
    const sw = p.tree.filter((n) => n.name.startsWith('flag:'));
    assert.equal(sw.length, rows.length);
    for (const n of sw) assert.equal(n.text, rows.find((r) => `flag:${r.id}` === n.name).label);
  });

  test('Settings > Camera (D491): camera pops have their own page with every trigger and pop effect switch; "facecam" finds it; Chat & bots no longer holds them', async () => {
    const { p, s } = await probe(['settings-open', 'settings-page:Camera'], 7000);
    assert.deepEqual(done(p), [['settings-open', true], ['settings-page:Camera', true]]);
    assert.equal(s.settings.page, 'Camera');
    for (const n of ['campopCard', 'campopFxCard', 'campopSpotCard', 'campopGame']) assert.equal(node(p, n)?.visible, true, n); // D491 c: the game layer picker
    const ids = DEFS.filter((d) => d.id.startsWith('campop')).map((d) => d.id);
    assert.ok(ids.includes('campop-fx-punch') && ids.includes('campop-fx-neon'));
    for (const id of ids) {
      assert.equal(DEFS.find((d) => d.id === id).page, 'camera', id);
      assert.equal(node(p, `feature:${id}`)?.visible, true, `${id}: its switch is on the Camera page`);
    }
    assert.equal(s.settings.cameraPage.campopDecider, null, 'a fake host without the field: no "paused" line');
    assert.equal(node(p, 'campopDecider')?.visible, false);
    const c = await probe(['settings-open', 'settings-page:Chat%20%26%20bots'], 7000);
    for (const id of ids) assert.notEqual(node(c.p, `feature:${id}`)?.visible, true, `${id} is not on Chat & bots`);
    const q = await probe(['click:settingsBtn', 'settings-search:facecam'], 6000);
    assert.deepEqual(q.s.settings.shownPages, ['Camera']);
  });

  test('Settings > Game effects (D493): the live game effects page has every effect and look switch and the Add layers button; "hype meter" finds it', async () => {
    const { p, s } = await probe(['settings-open', 'settings-page:Game%20effects'], 7000);
    assert.deepEqual(done(p), [['settings-open', true], ['settings-page:Game%20effects', true]]);
    assert.equal(s.settings.page, 'Game effects');
    for (const n of ['livefxCard', 'livefxFxCard', 'livefxLookCard', 'livefxAdd']) assert.equal(node(p, n)?.visible, true, n);
    const ids = DEFS.filter((d) => d.id === 'live-fx' || d.id.startsWith('live-fx-')).map((d) => d.id);
    assert.equal(ids.length, 32);
    for (const id of ids) {
      assert.equal(DEFS.find((d) => d.id === id).page, 'livefx', id);
      assert.equal(node(p, `feature:${id}`)?.visible, true, `${id}: its switch is on the Game effects page`);
    }
    assert.equal(typeof s.settings.gameFxPage.livefxLoaded, 'boolean');
    const q = await probe(['click:settingsBtn', 'settings-search:hype meter'], 6000);
    assert.deepEqual(q.s.settings.shownPages, ['Game effects']);
  });

  test('Settings > Mission (D495): the mission theme page has every mission switch, looks included; "briefing" finds it', async () => {
    const { p, s } = await probe(['settings-open', 'settings-page:Mission'], 7000);
    assert.deepEqual(done(p), [['settings-open', true], ['settings-page:Mission', true]]);
    assert.equal(s.settings.page, 'Mission');
    const ids = DEFS.filter((d) => d.id === 'mission' || d.id.startsWith('mission-')).map((d) => d.id);
    assert.equal(ids.length, 21);
    for (const id of ids) {
      assert.equal(DEFS.find((d) => d.id === id).page, 'mission', id);
      assert.equal(node(p, `feature:${id}`)?.visible, true, `${id}: its switch is on the Mission page`);
    }
    const q = await probe(['click:settingsBtn', 'settings-search:briefing'], 6000);
    assert.deepEqual(q.s.settings.shownPages, ['Mission']);
  });

  test('Settings > Looks (D517 L0): a LOOKS group; pages not built yet say so with no controls; Imported elements lists the library with preview cards and a category list; a pick saves', async () => {
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const prepare = (dataDir) => {
      const lib = path.join(dataDir, 'looks', 'elements');
      mkdirSync(path.join(lib, 'items'), { recursive: true });
      writeFileSync(path.join(lib, 'items', 'imp-aaaaaaaaaaaa-1.png'), PNG);
      writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ version: 1, sources: { 'x.mp3': { state: 'failed', note: 'it is not a real audio file' } }, items: [
        { id: 'imp-aaaaaaaaaaaa-1', name: 'Badge', kind: 'image', file: 'items/imp-aaaaaaaaaaaa-1.png', width: 1, height: 1, suggested: 'overlays', category: null },
        { id: 'imp-bbbbbbbbbbbb-1', name: 'Song', kind: 'audio', file: null, durationSec: 2, suggested: 'music', category: null }] }));
    };
    const srvOpts = { looksOnAir: async () => false };
    const { p, s, dataDir } = await probe(['settings-open', 'settings-page:Imported%20elements', 'looks-category:imp-aaaaaaaaaaaa-1:alerts'], 9000, {}, prepare, null, srvOpts);
    assert.deepEqual(done(p), [['settings-open', true], ['settings-page:Imported%20elements', true], ['looks-category:imp-aaaaaaaaaaaa-1:alerts', true]]);
    const lp = s.settings.looksPage;
    assert.equal(lp.loaded, true);
    assert.deepEqual(lp.items.map((i) => [i.id, i.kind, i.suggested]), [['imp-aaaaaaaaaaaa-1', 'image', 'overlays'], ['imp-bbbbbbbbbbbb-1', 'audio', 'music']]);
    assert.equal(lp.items[1].preview, 'none', 'music has no picture');
    assert.ok(['queued', 'rendering', 'ready'].includes(lp.items[0].preview), lp.items[0].preview);
    assert.equal(lp.failed, 1);
    assert.equal(lp.folderShown, true);
    for (const n of ['looksElementsCard', 'looksScan', 'looksItems', 'looksFailed', 'lookCard:Badge', 'lookCard:Song']) assert.equal(node(p, n)?.visible, true, n);
    const picks = JSON.parse(readFileSync(path.join(dataDir, 'looks', 'elements', 'categories.json'), 'utf8'));
    assert.equal(picks['imp-aaaaaaaaaaaa-1'], 'alerts', 'the pick saved at once (beside the library, which the importer rewrites)');
    const soon = await probe(['settings-open', 'settings-page:Reel%20looks'], 6000);
    assert.equal(soon.s.settings.page, 'Reel looks');
    assert.notEqual(node(soon.p, 'settingsLead:Reel looks')?.text, 'Coming in a later update.', 'built in L5');
    const q = await probe(['click:settingsBtn', 'settings-search:green screen'], 6000);
    assert.deepEqual(q.s.settings.shownPages, ['Imported elements']);
  });

  // D521: generic test names only (no user files)
  const popsLibrary = (dataDir) => {
    const lib = path.join(dataDir, 'looks', 'elements');
    mkdirSync(path.join(lib, 'items'), { recursive: true });
    writeFileSync(path.join(lib, 'items', 'c1.webm'), 'webm');
    writeFileSync(path.join(lib, 'items', 'c2.webm'), 'webm');
    writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ version: 1, items: [
      { id: 'imp-aaaaaaaaaaaa-1', name: 'skull ko', kind: 'video', file: 'items/c1.webm', source: 'pack/skull ko.mp4', flashPerSec: 0, durationSec: 4 },
      { id: 'imp-bbbbbbbbbbbb-1', name: 'control', kind: 'video', file: 'items/c2.webm', source: 'game modes/control.mp4', flashPerSec: 0, durationSec: 4 }] }));
  };
  test('Settings > Imported elements (D521): What they play on lists each clip with its use and a switch, every chat trigger on, burst size; a switch and the burst save at once', async () => {
    const { p, s, saved } = await probe(['settings-open', 'settings-page:Imported%20elements', 'looks-use:imp-aaaaaaaaaaaa-1:off', 'looks-use:chat-laugh:off', 'looks-burst:3'], 9000, {}, popsLibrary, null, { looksOnAir: async () => false });
    assert.ok(done(p).every(([, d]) => d), JSON.stringify(done(p)));
    for (const n of ['looksUsesCard', 'looksUse:imp-aaaaaaaaaaaa-1', 'looksUse:imp-bbbbbbbbbbbb-1', 'looksTrigger:chat-laugh', 'looksBurst', 'looksStreakMin', 'looksQuickDeaths', 'looksQuickWithin']) assert.equal(node(p, n)?.visible, true, n);
    const u = s.settings.looksPage.uses;
    assert.ok(u.entries.includes('imp-aaaaaaaaaaaa-1:ko-pop:false'), JSON.stringify(u.entries));
    assert.ok(u.entries.includes('imp-bbbbbbbbbbbb-1:mode-title:true'), JSON.stringify(u.entries));
    assert.ok(u.triggers.includes('chat-laugh:false') && u.triggers.includes('chat-hype:true'), JSON.stringify(u.triggers));
    assert.equal(u.burst, 3);
    assert.deepEqual(saved.looks['element-uses'], { 'imp-aaaaaaaaaaaa-1': { params: { on: false } }, 'chat-laugh': { params: { on: false } }, burst: { params: { minViewers: 3 } } });
  });

  test('More menu (D521): Mode title shows with element pops on; its menu lists the modes; a pick fires el-mode-title with the mode', async () => {
    const fired = [];
    const fake = createFakeHost({ outputsReady: true });
    const host = { ...fake, call: async (m, q) => { if (m === 'effect.fire') { fired.push(q); return { ok: true }; } return fake.call(m, q); } };
    const { p } = await probe(['click:moreMenu:modetitle', 'click:modeMenu:control'], 9000, {}, popsLibrary, null, { host });
    assert.deepEqual(done(p), [['click:moreMenu:modetitle', true], ['click:modeMenu:control', true]]);
    assert.ok(node(p, 'moreMenu:modetitle'), 'the item is in the More menu');
    assert.deepEqual(fired, [{ name: 'el-mode-title', meta: { mode: 'control' } }]);
  });

  test('Settings > Transition looks (D517 L1): every transition as a card; Random from the ones ticked saves the ticks per canvas (never Move); a look opens its own controls and a change saves at once; Settings > Transitions links here', async () => {
    const acts = ['settings-open', 'settings-page:Transition%20looks', 'settings-trlook-mode:random', 'settings-trlook-tick:fade:on', 'settings-trlook-tick:slide:on',
      'settings-trlook-tick:move:on', 'settings-trlook-edit:slide', 'settings-trlook-set:durationMs:900', 'settings-trlook-edit:wipe'];
    const pdir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-trl-')); dirs.push(pdir);
    const file = path.join(pdir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, projectSync: createProjectSync({ file }) });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Transition looks');
    const tl = s.settings.transitionLooks;
    assert.equal(tl.loaded, true);
    assert.equal(tl.canvas, 'h');
    assert.equal(tl.mode, 'random');
    for (const id of ['cut', 'fade', 'slide', 'swipe', 'wipe', 'fade-color', 'move', 'blur-zoom', 'light-leak', 'motion-swipe', 'glitch', 'heartbeat', 'pop', 'stinger.neon-glitch'])
      assert.ok(tl.items.some((i) => i.id === id), id);
    assert.equal(tl.items.find((i) => i.id === 'move').randomOk, false);
    assert.deepEqual(saved.looks.transitions['choice-h'], { mode: 'random', ticked: ['fade', 'slide'] }, 'Move refused, the two ticks kept');
    assert.deepEqual(saved.looks.transitions.slide.params, { durationMs: 900 });
    assert.equal(tl.edit.id, 'wipe');
    assert.deepEqual(tl.edit.keys, ['durationMs', 'pattern', 'softness', 'invert'], 'only the controls a wipe takes');
    for (const n of ['trlookChoiceCard', 'trlookItemsCard', 'trlookEditCard', 'trlookMode:fixed', 'trlookMode:random', 'trlookCanvas:v', 'trlookTick:fade', 'lookControl:pattern'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(node(p, 'trlookTick:move')?.visible, false, 'Move has no tick');
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Transition looks' && n.text === 'Coming in a later update.'), false);
    const t = await probe(['settings-open', 'settings-page:Transitions', 'settings-trlook-open'], 6000, {}, null, null, {});
    assert.equal(t.s.settings.page, 'Transition looks', 'the link opens the page');
  });

  test('Settings > Transition looks, play mode menu: the shared picker shows the four plain choices; Random from all ticks every look that can be in the mix (never Move) and says so in one sentence; Only the selected one names the look', async () => {
    const acts = ['settings-open', 'settings-page:Transition%20looks', 'settings-trlook-mode:all'];
    const pdir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-trl-')); dirs.push(pdir);
    const file = path.join(pdir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, projectSync: createProjectSync({ file }) });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    const tl = s.settings.transitionLooks;
    const mix = tl.items.filter((i) => i.available && i.randomOk).map((i) => i.id);
    assert.ok(mix.length > 3 && !mix.includes('move'));
    assert.equal(tl.mode, 'random');
    assert.deepEqual([...saved.looks.transitions['choice-h'].ticked].sort(), [...mix].sort(), 'every look in the mix is ticked');
    for (const n of ['trlookMode:fixed', 'trlookMode:random', 'trlookMode:all', 'trlookMode:tickAll', 'trlookMode:untickAll'])
      assert.equal(node(p, n)?.visible, true, n);
    const sentence = node(p, 'trlookModeText');
    assert.ok(sentence && sentence.text.includes('any one of the ' + mix.length + ' looks'), sentence && sentence.text);
    assert.equal(p.tree.some((n) => n.visible && /Always this one|Use this one/.test(String(n.text || ''))), false, 'the old wording is gone');
    const f = await probe(['settings-open', 'settings-page:Transition%20looks', 'settings-trlook-use:fade'], 10000, {}, null, null, { looksOnAir: async () => false, projectSync: createProjectSync({ file }) });
    const sent = node(f.p, 'trlookModeText');
    assert.ok(sent && /Every scene switch plays Fade\./.test(sent.text), sent && sent.text);
  });

  test('Settings > Game effect looks (D517 L2): effects and looks as cards; a change saves at once; a flash past the guard is refused; Random from the ticked; a colour set; Game effects links here', async () => {
    const acts = ['settings-open', 'settings-page:Game%20effect%20looks', 'settings-gfxlook-edit:lfx-kill-stinger', 'settings-gfxlook-set:volume:0.2',
      'settings-gfxlook-edit:lfx-takeover', 'settings-gfxlook-set:flashPeak:0.5', 'settings-gfxlook-mode:looks:random', 'settings-gfxlook-tick:looks:lfx-look-neon:on',
      'settings-gfxlook-tick:looks:lfx-look-fire:on', 'settings-gfxlook-edit:lfx-look-fire', 'settings-gfxlook-setsave:My%20fire'];
    // previews would start a headless host: the engine counts as busy here, so they only queue
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Game effect looks');
    const g = s.settings.gameFxLooks;
    assert.equal(g.loaded, true);
    assert.equal(g.effects.length, 27);
    assert.ok(g.effects.every((e) => e.preview === 'none'), 'previews only on a click: nothing asked on page open');
    assert.ok(g.looks.some((l) => l.id === 'set-my-fire' && l.group === 'set'), JSON.stringify(g.looks));
    assert.equal(g.looksMode, 'random');
    assert.deepEqual(saved.looks['game-effects']['choice-looks'], { mode: 'random', ticked: ['lfx-look-neon', 'lfx-look-fire'] });
    assert.deepEqual(saved.looks['game-effects']['lfx-kill-stinger'].params, { volume: 0.2 });
    assert.equal(saved.looks['game-effects']['lfx-takeover'], undefined, 'the flash past the guard was refused');
    assert.equal(g.edit.id, 'lfx-look-fire');
    assert.equal(g.edit.keys.length, 7);
    for (const n of ['gfxlookChoiceCard', 'gfxlookLooksCard', 'gfxlookMomentCard', 'gfxlookEffectsCard', 'gfxlookEditCard', 'gfxlookTick:lfx-look-neon', 'gfxlookSetRow', 'lookControl:palette_a'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Game effect looks' && n.text === 'Coming in a later update.'), false);
    const t = await probe(['settings-open', 'settings-page:Game%20effects', 'click:gfxLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Game effect looks', 'Customise look opens the page');
  });

  test('Settings > Camera pop looks (D517 L2): the pops and the frame as cards; a change saves at once; an exit of 400 ms is refused; Only the selected one; Camera links here', async () => {
    const acts = ['settings-open', 'settings-page:Camera%20pop%20looks', 'settings-poplook-edit:cam-pop-punch', 'settings-poplook-set:inMs:250',
      'settings-poplook-set:outMs:450', 'settings-poplook-use:cam-pop-flip', 'settings-poplook-edit:cam-pop-neon', 'settings-poplook-show:cam-pop-tilt'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    const c = s.settings.cameraPopLooks;
    assert.equal(c.loaded, true);
    assert.equal(c.items.length, 13);
    assert.equal(c.items.find((i) => i.id === 'cam-pop-spotlight').pickable, false);
    assert.equal(c.items.find((i) => i.id === 'cam-pop-flip').preview, 'none', 'previews only on a click: nothing asked on page open');
    assert.ok(['queued', 'engine-busy'].includes(c.items.find((i) => i.id === 'cam-pop-tilt').preview), 'Show preview asks for one');
    assert.equal(c.mode, 'fixed');
    assert.deepEqual(saved.looks['camera-pops'].choice, { mode: 'fixed', ticked: ['cam-pop-flip'] });
    assert.deepEqual(saved.looks['camera-pops']['cam-pop-punch'].params, { inMs: 250 }, 'the long exit was refused');
    assert.equal(c.edit.id, 'cam-pop-neon');
    assert.ok(c.edit.keys.includes('colorToken'));
    for (const n of ['poplookChoiceCard', 'poplookItemsCard', 'poplookEditCard', 'poplookMode:random', 'poplookUse:cam-pop-rule', 'lookControl:colorToken', 'poplookShow:cam-pop-flip'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(node(p, 'poplookUse:cam-pop-spotlight')?.visible, false, 'a big-moment pop is never picked');
    const t = await probe(['settings-open', 'settings-page:Camera', 'click:popLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Camera pop looks', 'Customise look opens the page');
  });

  test('Settings > Chat effect looks (D517 L3): spotlight styles, storms and the charge as cards; a change saves at once; a long exit is refused; Only the selected one; Random charge parts; Chat links here', async () => {
    const acts = ['settings-open', 'settings-page:Chat%20effect%20looks', 'settings-chatlook-edit:cs-neural-shard', 'settings-chatlook-set:holdMs:4000',
      'settings-chatlook-set:exitMs:450', 'settings-chatlook-use:spotlight:cs-esports-vector', 'settings-chatlook-mode:charge:random',
      'settings-chatlook-tick:charge:charge-edge:on', 'settings-chatlook-edit:chat-storm-pool', 'settings-chatlook-show:chat-storm-red-lightning'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Chat effect looks');
    const c = s.settings.chatLooks;
    assert.equal(c.loaded, true);
    assert.equal(c.spotlight.length, 6);
    assert.equal(c.storms.length, 9);
    assert.deepEqual(c.charge, ['chat-charge']);
    assert.ok(c.spotlight.every((e) => e.preview === 'none'), 'previews only on a click: nothing asked on page open');
    assert.equal(c.modes.spotlight, 'fixed');
    assert.deepEqual(saved.looks['chat-effects']['choice-spotlight'], { mode: 'fixed', ticked: ['cs-esports-vector'] });
    assert.deepEqual(saved.looks['chat-effects']['choice-charge'], { mode: 'random', ticked: ['charge-edge'] });
    assert.deepEqual(saved.looks['chat-effects']['cs-neural-shard'].params, { holdMs: 4000 }, 'the long exit was refused');
    assert.equal(c.edit.id, 'chat-storm-pool');
    assert.ok(c.edit.keys.includes('flash'));
    for (const n of ['chatlookSpotlightCard', 'chatlookStormCard', 'chatlookChargeCard', 'chatlookEditCard', 'chatlookMode:spotlight:fixed', 'chatlookChargeTick:charge-edge', 'lookControl:flash'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Chat effect looks' && n.text === 'Coming in a later update.'), false);
    const t = await probe(['settings-open', 'settings-page:Chat%20%26%20bots', 'click:chatLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Chat effect looks', 'Customise look opens the page');
  });

  test('Settings previews while the studio runs (D527): Preview H/V on the look cards and the effect rows open overlay pages through the bridge (headless: checked, never opened); no overlay server = a plain note', async () => {
    const ports = { overlayPreview: { ports: async () => ({ staticPort: 4455 }) } };
    const acts = ['settings-open', 'settings-page:Chat%20effect%20looks', 'settings-chatlook-browser:cs-neural-shard:v'];
    const c = await probe(acts, 8000, {}, null, null, { looksEngineBusy: async () => true, ...ports });
    assert.deepEqual(done(c.p), acts.map((a) => [a, true]));
    assert.equal(c.s.settings.chatLooks.browser, 'headless');
    for (const n of ['chatlookPreviewH:cs-neural-shard', 'chatlookPreviewV:chat-storm-red-lightning']) assert.equal(node(c.p, n)?.visible, true, n);
    const gActs = ['settings-open', 'settings-page:Game%20effect%20looks', 'settings-gfxlook-browser:lfx-kill-slam:h'];
    const g = await probe(gActs, 8000, {}, null, null, { looksEngineBusy: async () => true, ...ports });
    assert.deepEqual(done(g.p), gActs.map((a) => [a, true]));
    assert.equal(g.s.settings.gameFxLooks.browser, 'headless');
    const fActs = ['settings-open', 'settings-page:Game%20effects', 'livefx-preview:kill-stinger:h'];
    const f = await probe(fActs, 8000, {}, null, null, ports);
    assert.deepEqual(done(f.p), fActs.map((a) => [a, true]));
    assert.equal(f.s.settings.gameFxPage.livefxPreview, 'headless');
    assert.match(f.s.settings.gameFxPage.livefxPreviewInfo, /kill sounds play in your browser/);
    for (const n of ['livefxPreviewH:kill-slam', 'livefxPreviewV:takeover', 'livefxListen']) assert.ok(node(f.p, n), n);
    const mActs = ['settings-open', 'settings-page:Mission%20and%20mascot%20looks', 'settings-missionlook-browser:sitrep-kill:v'];
    const m = await probe(mActs, 8000, {}, null, null, { looksEngineBusy: async () => true, ...ports });
    assert.deepEqual(done(m.p), mActs.map((a) => [a, true]));
    assert.equal(m.s.settings.missionLooks.browser, 'headless');
    const off = await probe(['settings-open', 'settings-page:Chat%20effect%20looks', 'settings-chatlook-browser:cs-neural-shard:h'], 8000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(off.s.settings.chatLooks.browser, 'no-overlay', 'the fake host has no overlay server');
    assert.match(off.s.settings.chatLooks.info, /studio engine running/);
  });

  test('Settings > Mission and mascot looks (D517 L4): tones, palettes, SITREP and mascots as cards; Only the selected one; SITREP lines save and a bad one is refused; Mission links here', async () => {
    const acts = ['settings-open', 'settings-page:Mission%20and%20mascot%20looks', 'settings-missionlook-use:tone:mission-tone-arcade',
      'settings-missionlook-mode:palette:random', 'settings-missionlook-tick:palette:mission-palette-nvg:on', 'settings-missionlook-edit:sitrep-kill',
      'settings-missionlook-set:line1:%22Target%20down%22', 'settings-missionlook-set:line2:%22%3Cb%3Ebad%3C%2Fb%3E%22', 'settings-missionlook-use:mascot:ashfang'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Mission and mascot looks');
    const m = s.settings.missionLooks;
    assert.equal(m.loaded, true);
    assert.equal(m.tones.length, 3);
    assert.equal(m.palettes.length, 3);
    assert.ok(m.sitrep.some((e) => e.id === 'sitrep-kill'));
    assert.deepEqual(saved.looks.mission['choice-tone'], { mode: 'fixed', ticked: ['mission-tone-arcade'] });
    assert.deepEqual(saved.looks.mission['choice-palette'], { mode: 'random', ticked: ['mission-palette-nvg'] });
    assert.deepEqual(saved.looks.mission['choice-mascot'], { mode: 'fixed', ticked: ['ashfang'] });
    assert.equal(saved.looks.mission['sitrep-kill'].params.line1, 'Target down');
    assert.equal(saved.looks.mission['sitrep-kill'].params.line2, undefined, 'a line with markup is refused');
    assert.equal(m.edit.id, 'sitrep-kill');
    for (const n of ['missionlookToneCard', 'missionlookPaletteCard', 'missionlookSitrepCard', 'missionlookMascotCard', 'missionlookEditCard', 'missionlookTick:mission-palette-nvg'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Mission and mascot looks' && n.text === 'Coming in a later update.'), false);
    const t = await probe(['settings-open', 'settings-page:Mission', 'click:missionLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Mission and mascot looks', 'Customise look opens the page');
    // the Looks mascot choice is in charge: the Game effects page says so, with Customise look
    const looks = { mission: { 'choice-mascot': { mode: 'fixed', ticked: ['ashfang'] } } };
    const g = await probe(['settings-open', 'settings-page:Game%20effects'], 6000, {}, (d) => writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ looks })), null, { looksEngineBusy: async () => true });
    assert.equal(node(g.p, 'livefxMascotNote')?.visible, true, 'note shown while the Looks page picks the mascot');
    assert.equal(node(g.p, 'livefxMascotLooksLink')?.visible, true);
    const g2 = await probe(['settings-open', 'settings-page:Game%20effects'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.notEqual(node(g2.p, 'livefxMascotNote')?.visible, true, 'Follow the switches: no note');
  });

  test('Settings > Reel looks (D517 L5): every reel part as a group; Only the selected one, Random from the ticked; a K.O. card change saves and a long exit is refused; a preview only on Show preview; Clips links here', async () => {
    const acts = ['settings-open', 'settings-page:Reel%20looks', 'settings-reellook-use:name3d:name-3d-ice',
      'settings-reellook-mode:theme:random', 'settings-reellook-tick:theme:theme-cyberpunk:on', 'settings-reellook-edit:ko-card-slam',
      'settings-reellook-set:inMs:300', 'settings-reellook-set:outMs:900', 'settings-reellook-preview:tr-clean'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Reel looks');
    const r = s.settings.reelLooks;
    assert.equal(r.loaded, true);
    assert.equal(r.items.transitions.length, 3);
    assert.equal(r.items.ko.length, 5);
    assert.deepEqual(saved.looks['reel-looks']['choice-name3d'], { mode: 'fixed', ticked: ['name-3d-ice'] });
    assert.deepEqual(saved.looks['reel-looks']['choice-theme'], { mode: 'random', ticked: ['theme-cyberpunk'] });
    assert.equal(saved.looks['reel-looks']['ko-card-slam'].params.inMs, 300);
    assert.equal(saved.looks['reel-looks']['ko-card-slam'].params.outMs, undefined, 'an exit past 400 ms is refused');
    assert.deepEqual(r.previews.map((x) => x.id), ['tr-clean'], 'only the clicked card asks for a preview');
    for (const n of ['reellookGroup:transitions', 'reellookGroup:ko', 'reellookGroup:theme', 'reellookEffects', 'reellookEditCard', 'reellookTick:theme-cyberpunk'])
      assert.equal(node(p, n)?.visible, true, n);
    const t = await probe(['settings-open', 'settings-page:Clips', 'click:reelLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Reel looks', 'Customise look opens the page');
  });

  test('Settings > Music (D517 L5): clip music modes and sources; an imported track for the BRB scene is made ready (never the made-here bed); volume in the scene limits; Clips links here', async () => {
    const T = 'imp-cccccccccccc-1';
    const prepare = (dataDir) => {
      const lib = path.join(dataDir, 'looks', 'elements');
      mkdirSync(path.join(lib, 'items'), { recursive: true });
      writeFileSync(path.join(lib, 'items', `${T}.mp3`), 'x');
      writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ version: 1, items: [{ id: T, name: 'Song', kind: 'audio', file: `items/${T}.mp3`, category: 'music' }] }));
    };
    const made = [];
    const reelLooks = { makeTrack: async (src, dest) => { made.push(dest); writeFileSync(dest, Buffer.alloc(100)); return true; } };
    const acts = ['settings-open', 'settings-page:Music', 'settings-musiclook-use:mode:mode-drop', `settings-musiclook-track:brb:${T}`,
      'settings-musiclook-edit:vol-brb', 'settings-musiclook-set:volumeDb:-12', 'settings-musiclook-set:volumeDb:6'];
    const { p, s, saved } = await probe(acts, 10000, {}, prepare, null, { looksOnAir: async () => false, looksEngineBusy: async () => true, reelLooks });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Music');
    const m = s.settings.musicLooks;
    assert.equal(m.loaded, true);
    assert.deepEqual(m.tracks, [T]);
    assert.deepEqual(saved.looks.music['choice-mode'], { mode: 'fixed', ticked: ['mode-drop'] });
    assert.deepEqual(saved.looks.music['choice-brb'], { mode: 'fixed', ticked: [T] });
    assert.equal(made.length, 1);
    assert.ok(made[0].endsWith(`track-${T}.wav`), 'the imported track, never a made-here bed');
    assert.equal(saved.looks.music['vol-brb'].params.volumeDb, -12, '+6 dB is past the scene music limit and refused');
    for (const n of ['musiclookGroup:mode', 'musiclookGroup:source', 'musiclookUse:brb', 'musiclookVolumes', `musiclookListen:brb:${T}`]) assert.equal(node(p, n)?.visible, true, n);
    const t = await probe(['settings-open', 'settings-page:Clips', 'click:musicLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Music', 'Customise music opens the page');
  });

  test('Settings > Scene looks (D517 L4): the 7 grades and the filters; a grade strength saves; bloom only calmer; Only the selected one; Editing links here', async () => {
    const acts = ['settings-open', 'settings-page:Scene%20looks', 'settings-scenelook-edit:filmic', 'settings-scenelook-set:lut_amount:0.5',
      'settings-scenelook-use:night-neon', 'settings-scenelook-edit:fx-film-grain-light'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Scene looks');
    const g = s.settings.sceneLooks;
    assert.equal(g.loaded, true);
    assert.equal(g.grades.length, 7);
    assert.ok(g.filters.includes('fx-film-grain-light'));
    assert.deepEqual(saved.looks['scene-looks'].filmic.params, { lut_amount: 0.5 });
    assert.deepEqual(saved.looks['scene-looks'].choice, { mode: 'fixed', ticked: ['night-neon'] });
    assert.equal(g.mode, 'fixed');
    assert.equal(g.edit.id, 'fx-film-grain-light');
    for (const n of ['scenelookGradeCard', 'scenelookScenesCard', 'scenelookFilterCard', 'scenelookEditCard', 'scenelookMode:random', 'scenelookUse:filmic'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Scene looks' && n.text === 'Coming in a later update.'), false);
    const t = await probe(['settings-open', 'settings-page:Editing', 'click:sceneLooksLink'], 6000, {}, null, null, { looksEngineBusy: async () => true });
    assert.equal(t.s.settings.page, 'Scene looks', 'Customise look opens the page');
  });

  test('Settings > Overlay and alert looks (D517 L3): element types with their styles; Only the selected one; the alerts change at once; a hold past the limit is refused', async () => {
    const acts = ['settings-open', 'settings-page:Overlay%20and%20alert%20looks', 'settings-ovlook-type:text-label', 'settings-ovlook-use:element-latest-follower-tag',
      'settings-ovlook-edit:alert-box', 'settings-ovlook-set:hold:5000', 'settings-ovlook-set:hold:60000'];
    const { p, s, saved } = await probe(acts, 10000, {}, null, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a) => [a, true]));
    assert.equal(s.settings.page, 'Overlay and alert looks');
    const o = s.settings.overlayLooks;
    assert.equal(o.loaded, true);
    assert.equal(o.types.length, 13);
    assert.equal(o.kind, 'text-label');
    assert.deepEqual(o.alerts, ['alert-box']);
    assert.deepEqual(saved.looks.overlays['choice-textlabel'], { mode: 'fixed', ticked: ['element-latest-follower-tag'] });
    assert.equal(o.mode, 'fixed');
    assert.deepEqual(saved.looks.overlays['alert-box'].params, { hold: 5000 }, 'the long hold was refused');
    assert.equal(o.edit.id, 'alert-box');
    for (const n of ['ovlookTypeCard', 'ovlookStyleCard', 'ovlookAlertsCard', 'ovlookEditCard', 'ovlookType:lower-third', 'ovlookMode:random', 'lookControl:hold'])
      assert.equal(node(p, n)?.visible, true, n);
    assert.equal(p.tree.some((n) => n.visible && n.name === 'settingsLead:Overlay and alert looks' && n.text === 'Coming in a later update.'), false);
  });

  test('Settings > Overlay and alert looks (D517 L3b): an imported graphic per alert kind, name under or beside; cleared with No graphic; an unknown kind does nothing', async () => {
    const lib = (d) => {
      const dir = path.join(d, 'looks', 'elements');
      mkdirSync(path.join(dir, 'items'), { recursive: true });
      writeFileSync(path.join(dir, 'items', 'banner.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c00000000049454e44ae426082', 'hex'));
      writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ items: [{ id: 'imp-0123456789ab-1', name: 'Banner', kind: 'image', file: 'items/banner.png', category: 'alerts' }] }));
    };
    const acts = ['settings-open', 'settings-page:Overlay%20and%20alert%20looks', 'settings-ovlook-alertgraphic:alert-raid:imp-0123456789ab-1:beside',
      'settings-ovlook-alertgraphic:alert-sub:imp-0123456789ab-1:under', 'settings-ovlook-alertgraphic:alert-sub:none', 'settings-ovlook-alertgraphic:alert-gift:imp-0123456789ab-1:under'];
    const { p, s, dataDir } = await probe(acts, 12000, {}, lib, null, { looksOnAir: async () => false, looksEngineBusy: async () => true });
    assert.deepEqual(done(p), acts.map((a, i) => [a, i < acts.length - 1]), 'gift takes no graphic');
    const o = s.settings.overlayLooks;
    assert.deepEqual(o.alertGraphics.map((g) => g.kind), ['alert-follow', 'alert-sub', 'alert-raid']);
    assert.equal(o.alertKind, 'alert-sub');
    const st = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).looks.overlays;
    assert.equal(st['graphic-alertraid'].params.item, 'imp-0123456789ab-1');
    assert.equal(st['graphic-alertraid'].params.place, 'beside');
    assert.equal(st['graphic-alertsub'], undefined, 'No graphic clears it');
    assert.deepEqual(o.alertGraphics.find((g) => g.kind === 'alert-raid').picked, { item: 'imp-0123456789ab-1', name: 'Banner', place: 'beside' });
    for (const n of ['ovlookAlertGraphicCard', 'ovlookAlertKind:alert-follow', 'ovlookAlertKind:alert-raid', 'ovlookAlertUnder:imp-0123456789ab-1', 'ovlookAlertBeside:imp-0123456789ab-1'])
      assert.equal(node(p, n)?.visible, true, n);
  });

  test('the Settings button opens the window on Clips; the search box narrows the list and picks a shown page', async () => {
    const { p, s } = await probe(['click:settingsBtn', 'settings-search:snap', 'settings-search:zzqq', 'settings-search:'], 7000);
    assert.deepEqual(done(p).map((x) => x[1]), [true, true, true, true]);
    assert.equal(s.settings.query, '');
    assert.equal(s.settings.shownPages.length, 30, 'an empty search shows every page (20 with Camera, Game effects, Mission, Show, Scenes and Chat layer, D491, D493, D495, D511, D515, D535; 10 Looks pages, D517)');
    const q = await probe(['click:settingsBtn', 'settings-search:snap'], 6000);
    assert.deepEqual(q.s.settings.shownPages, ['Preview']);
    assert.equal(q.s.settings.page, 'Preview', 'the page follows the search');
    const f = await probe(['click:settingsBtn', 'settings-search:reel hook'], 6000);
    assert.ok(f.s.settings.shownPages.includes('Clips'), 'a feature row\'s words find its page');
    const none = await probe(['click:settingsBtn', 'settings-search:zzqq'], 6000);
    assert.deepEqual(none.s.settings.shownPages, []);
    assert.equal(node(none.p, 'settingsNothing').visible, true);
  });

  test('no sideways scrolling: every page is as wide as its view; the window has its full size', async () => {
    const { p, s } = await probe(['settings-open', 'settings-page:Clips'], 6000);
    assert.ok(s.settings.size[0] >= 900 && s.settings.size[1] >= 700, `Settings is ${s.settings.size} (a window popup sized only to its footer is a regression)`);
    const page = node(p, 'settingsPage:Clips');
    const title = node(p, 'settingsTitle:Clips');
    assert.ok(page && title, 'the Clips page is in the tree');
    const [px, , pw] = page.rect;
    for (const n of p.tree.filter((x) => x.visible && x.rect && x.rect[2] > 0 && /^(reelMin_|reelMax_|hookOn_|settings(Recording|Live|RecordLive|Top3|TransKind))/.test(x.name)))
      assert.ok(n.rect[0] + n.rect[2] <= px + pw + 1, `${n.name} ends inside the page (${n.rect} vs ${page.rect})`);
  });

  test('layer effects on turns flag layer-effects on at Save, no phrase; animations Off is saved as ui.motion', async () => {
    const { p, s, flags, saved } = await probe(['settings-open', 'settings-flag:layer-effects:on', 'settings-motion:off', 'settings-save'], 12000); // the flags POST lands after Save: slower under CI load
    assert.deepEqual(done(p), [['settings-open', true], ['settings-flag:layer-effects:on', true], ['settings-motion:off', true], ['settings-save', true]]);
    assert.equal(flags.isOn('layer-effects'), true, 'applied on Save through the flags route');
    assert.equal(saved.ui.motion, 'off');
    assert.equal(s.motionMode, 'off');
    assert.equal(s.motion, false, 'no animation while the choice is Off');
    assert.equal(s.flagsInSettings, false, 'the window closed on Save');
  });

  test('a real click on a flag switch changes the draft only; Save applies it', async () => {
    const draft = await probe(['settings-open', 'settings-page:Editing', 'click:flag:layer-effects'], 6000);
    assert.equal(draft.s.settings.flagRows.find((r) => r.id === 'layer-effects').on, true);
    assert.equal(draft.s.settings.dirty, true);
    assert.equal(draft.flags.isOn('layer-effects'), false, 'nothing applied before Save');
    const saved = await probe(['settings-open', 'settings-page:Editing', 'click:flag:layer-effects', 'click:settingsSave'], 11000);
    assert.equal(saved.flags.isOn('layer-effects'), true);
  });

  test('Settings > Clips: reel length rows show the defaults, Save sends the changed type, a shortest over the longest blocks Save', async () => {
    const a = await probe(['settings-open', 'settings-page:Clips', 'settings-reel:montage:10:30', 'settings-save'], 8000);
    assert.deepEqual(done(a.p), [['settings-open', true], ['settings-page:Clips', true], ['settings-reel:montage:10:30', true], ['settings-save', true]]);
    assert.deepEqual(a.saved.clips.reelLengths, { montage: { minSec: 10, maxSec: 30 } });
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(Object.keys(q.s.settings.reelLengths.rows).sort(), ['impact-play', 'live-clip', 'match-reel', 'montage', 'short']);
    assert.deepEqual(q.s.settings.reelLengths.rows.montage, { min: 20, max: 60, maxLimit: 60 });
    assert.equal(q.s.settings.reelLengths.error, '');
    assert.equal(node(q.p, 'reelMin_montage').value, 20, 'the box shows the value');
    const r = await probe(['settings-open', 'settings-page:Clips', 'settings-reel:montage:50:40', 'settings-save'], 8000);
    assert.deepEqual(done(r.p).map((x) => x[1]), [true, true, true, false], 'Save refused');
    assert.match(r.s.settings.reelLengths.error, /montage: the shortest \(50 s\) is longer than the longest \(40 s\)/);
    assert.equal(r.s.settings.dirty, true, 'Settings stayed open with the edit');
    assert.equal(r.saved, null, 'nothing saved');
  });

  test('Settings > Clips: Processing speed (4 levels) and Video quality (3 levels); Save sends the picks (D502 Part 2)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.equal(q.s.settings.speed.value, 'balanced');
    assert.equal(q.s.settings.speed.visible, true);
    assert.deepEqual(q.s.settings.speed.stages, ['Paused', 'Gentle', 'Balanced', 'Fast'], 'Full is away-only, not offered');
    assert.equal(q.s.settings.quality.value, 'high');
    assert.equal(q.s.settings.quality.visible, true);
    assert.ok(node(q.p, 'settingsSpeed_balanced') && node(q.p, 'settingsQuality_high'), 'speed and quality controls are in the tree');
    assert.equal(node(q.p, 'settingsSpeed_full'), undefined);
    assert.equal(node(q.p, 'settingsGamingSpeed'), undefined, 'gamingSpeed removed');
    assert.equal(node(q.p, 'settingsTaskDefaults'), undefined, 'New tasks start with card removed');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-speed:gentle', 'settings-quality:best', 'settings-speed:full', 'settings-save'], 8000);
    assert.deepEqual(done(p.p).map((x) => x[1]), [true, true, true, true, false, true], 'Full cannot be picked');
    assert.equal(p.saved.clips.speed, 'gentle');
    assert.equal(p.saved.clips.quality, 'best');
  });

  test('Settings > Clips: reel opening rows show on and 2 s per type, Save sends only the changed type', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(Object.keys(q.s.settings.reelHooks).sort(), ['impact-play', 'live-clip', 'match-reel', 'montage']);
    assert.deepEqual(q.s.settings.reelHooks.montage, { on: true, teaserSec: 2, teaserEnabled: true, min: 1, max: 3 });
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-hook:match-reel:0:3', 'settings-save'], 8000);
    assert.deepEqual(done(p.p).map((x) => x[1]), [true, true, true, true]);
    assert.deepEqual(p.saved.clips.reelHooks, { 'match-reel': { on: false, teaserSec: 3 } });
  });

  test('Settings > Clips: Transition between pieces shows Cross fade 250 ms (150-500); Save sends the choice; Cut saves no length', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(q.s.settings.reelTransition, { kind: 'fade', label: 'Cross fade', ms: 250, msEnabled: true, min: 150, max: 500 });
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-transition:fade:400', 'settings-save'], 8000);
    assert.deepEqual(p.saved.clips.reelTransition, { kind: 'fade', ms: 400 });
    const c = await probe(['settings-open', 'settings-page:Clips', 'settings-transition:cut:0', 'settings-save'], 8000);
    assert.deepEqual(c.saved.clips.reelTransition, { kind: 'cut', ms: 0 });
  });

  test('Settings > Clips: Clip look shows every style ticked and mixing on; ticks, locks and mixing are saved at Save (D411)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.equal(q.s.settings.look.randomise, true);
    assert.deepEqual(q.s.settings.look.transitions.styles, ['punchy', 'cinematic', 'clean']);
    assert.deepEqual(q.s.settings.look.name.styles, ['lower-third', 'corner-tag', 'kinetic']);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-look-tick:transitions:punchy:off', 'settings-look-lock:name:corner-tag',
      'settings-look-random:off', 'settings-look-tick:music:drop:off', 'settings-save'], 9000);
    const l = p.saved.clips.look;
    assert.equal(l.randomise, false);
    assert.deepEqual(l.transitions.styles, ['cinematic', 'clean']);
    assert.equal(l.name.lock, 'corner-tag');
    assert.deepEqual(l.music.modes, ['intro-outro', 'full-bed']);
    assert.equal(l.music.levelDb, -20);
    assert.equal(l.music.underGameDb, 8);
    assert.equal(l.music.fadeCurve, 's-curve');
    const u = await probe(['settings-open', 'settings-page:Clips', 'settings-look-lock:name:kinetic', 'settings-look-tick:name:kinetic:off', 'settings-save'], 9000);
    assert.equal(u.saved.clips.look.name.lock, null, 'unticking the locked style clears the lock');
  });

  test('Settings > Clips: music under the game, voice duck and fades show their defaults and are saved at Save (D437)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    const m = q.s.settings.look.music;
    assert.deepEqual([m.levelDb, m.underGameDb, m.voiceDuckDb, m.fadeInSec, m.fadeOutSec, m.fadeCurve], [-20, 8, 8, 1.5, 1.5, 's-curve']);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-look-music:underGameDb:10', 'settings-look-music:voiceDuckDb:0',
      'settings-look-music:fadeInSec:2.5', 'settings-look-music:fadeOutSec:0.8', 'settings-look-music:fadeCurve:equal-power', 'settings-save'], 9000);
    const s = p.saved.clips.look.music;
    assert.deepEqual([s.underGameDb, s.voiceDuckDb, s.fadeInSec, s.fadeOutSec, s.fadeCurve], [10, 0, 2.5, 0.8, 'equal-power']);
  });

  test('Settings > Clips: K.O. card styles and the loudness target show their defaults and are saved at Save (D439, D440)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    const l = q.s.settings.look;
    assert.deepEqual(l.cards.styles, ['slam', 'slash', 'glitch', 'zoom-punch', 'stamp']);
    assert.equal(l.music.loudnessLufs, -14);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-look-tick:cards:glitch:off', 'settings-look-tick:cards:slash:off',
      'settings-look-music:loudnessLufs:-16', 'settings-save'], 9000);
    assert.deepEqual(p.saved.clips.look.cards.styles, ['slam', 'zoom-punch', 'stamp']);
    assert.equal(p.saved.clips.look.music.loudnessLufs, -16);
    const o = await probe(['settings-open', 'settings-page:Clips', 'settings-look-music:loudnessLufs:off', 'settings-save'], 9000);
    assert.equal(o.saved.clips.look.music.loudnessLufs, null);
  });

  test('Settings > Clips: Reel styles opens without QML errors; the style per reel type and the mix are saved at Save (RS3, D412)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-reel-style:reel:fast-warm', 'settings-reel-style:montage:none',
      'settings-reel-style-pool:calm:on', 'settings-save'], 9000);
    assert.deepEqual(p.saved.clips.reelStyles, { byType: { reel: 'fast-warm', montage: null }, pool: ['calm'] });
  });

  test('Settings > Clips: Realism look starts on Random from the natural looks for every edit type; one look, random ticks and off are saved at Save (RL4, D445, D459)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    const natural = { mode: 'random', look: null, ticks: ['filmic', 'cinematic', 'dark-cinematic', 'gritty-war'] };
    assert.deepEqual(q.s.settings.realismLooks.value, { byType: { reel: natural, impact: natural, montage: natural, beatdrop: natural, countdown: natural, long: natural } });
    assert.equal(q.s.settings.realismLooks.looks[0], 'filmic');
    assert.equal(q.s.settings.realismLooks.looks.length, 7);
    assert.equal(node(q.p, 'realismMode_reel')?.visible, true, 'one choice per edit type');
    assert.equal(node(q.p, 'realismMode_montage')?.visible, true);
    assert.equal(node(q.p, 'realismMode_long')?.visible, true, 'D459: the new edit types');
    assert.equal(node(q.p, 'realismTick_beatdrop_night-neon')?.checked, false, 'night-neon is not ticked by default');
    assert.match(node(q.p, 'realismHint').text, /replaces the reel style's colour/);
    assert.equal(q.s.settings.dirty, false);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-realism:reel:one:cinematic',
      'settings-realism-tick:impact:night-neon:on', 'settings-realism-tick:impact:cinematic:off', 'settings-realism:long:off', 'settings-save'], 9000);
    assert.deepEqual(p.saved.clips.realismLooks, { byType: { reel: { mode: 'one', look: 'cinematic', ticks: natural.ticks },
      impact: { mode: 'random', look: null, ticks: ['filmic', 'dark-cinematic', 'gritty-war', 'night-neon'] },
      long: { mode: 'off', look: null, ticks: natural.ticks } } }, 'only the changed types, ticks in library order');
    const r = await probe(['settings-open', 'settings-page:Clips', 'settings-realism:reel:off', 'settings-save'], 9000, {}, (d) => writeFileSync(
      path.join(d, 'settings.json'), JSON.stringify({ clips: { realismLooks: { byType: { reel: { mode: 'one', look: 'filmic', ticks: [] } } } } })));
    assert.equal(r.saved.clips.realismLooks.byType.reel.mode, 'off');
  });

  test('Settings > Clips: Slow motion is on at half speed for every edit type; a switch and the speed save only the changed types (D459)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    const def = { on: true, factor: 0.5 };
    assert.deepEqual(q.s.settings.slowMotion.value, { byType: { reel: def, impact: def, montage: def, beatdrop: def, long: def } });
    assert.equal(node(q.p, 'slowOn_reel')?.text, 'Slow motion on', 'the switch says what it does');
    assert.equal(node(q.p, 'slowSpeed_long')?.visible, true);
    assert.equal(node(q.p, 'slowOn_countdown'), undefined, 'countdown keeps the slow motion its clips have');
    assert.match(node(q.p, 'slowMotionHint').text, /captions/);
    assert.equal(q.saved, null);
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-slow:impact:off', 'settings-slow-speed:beatdrop:0.75',
      'settings-save'], 9000);
    assert.deepEqual(p.saved.clips.slowMotion, { byType: { impact: { on: false, factor: 0.5 }, beatdrop: { on: true, factor: 0.75 } } });
  });

  test('Settings > Clips > Your own looks: New look from a reference… opens the box; an own look is listed, renamed and deleted with one click each (RL5)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.equal(node(q.p, 'realismNewLook')?.text, 'New look from a reference…');
    assert.match(node(q.p, 'ownLooksHint').text, /nearest built-in look/);
    assert.equal(node(q.p, 'ownLooksNone')?.visible, true);
    assert.deepEqual(q.s.settings.realismLooks.own, []);
    const opened = await probe(['settings-open', 'settings-page:Clips', 'click:realismNewLook']);
    assert.equal(opened.s.lookRef.open, true);
    const seed = (d) => {
      const c = JSON.parse(readFileSync(path.join(REPO, 'data', 'looks', 'cinematic.json'), 'utf8'));
      mkdirSync(path.join(d, 'looks'));
      const own = { ...c, id: 'user-mine', name: 'Mine', summary: 'Your look from a reference: cool.', measured: { colour: { L: 50, a: 0, b: -6, contrast: 20 }, shift: { L: 0, a: 0, b: -6, contrast: 1 }, basedOn: 'cinematic' },
        effects: [{ type: 'lut', file: { base: 'userluts', rel: 'user-mine.cube' }, amount: 1 }, ...c.effects.slice(1)] };
      delete own.grade;
      writeFileSync(path.join(d, 'looks', 'user-mine.json'), JSON.stringify(own));
      writeFileSync(path.join(d, 'looks', 'user-mine.cube'), 'LUT_3D_SIZE 2\n');
    };
    const l = await probe(['settings-open', 'settings-page:Clips'], 6000, {}, seed);
    assert.deepEqual(l.s.settings.realismLooks.own, [{ id: 'user-mine', name: 'Mine' }]);
    assert.equal(l.s.settings.realismLooks.looks.at(-1), 'user-mine', 'also a choice for each reel type');
    assert.equal(node(l.p, 'ownLookName_user-mine')?.text, 'Mine');
    assert.equal(node(l.p, 'ownLooksNone')?.visible, false);
    const rn = await probe(['settings-open', 'settings-page:Clips', 'type:ownLookName_user-mine=Cold one', 'click:ownLookRename_user-mine'], 9000, {}, seed);
    assert.equal(JSON.parse(readFileSync(path.join(rn.dataDir, 'looks', 'user-mine.json'), 'utf8')).name, 'Cold one');
    assert.equal(rn.saved, null, 'rename is not a settings change');
    const del = await probe(['settings-open', 'settings-page:Clips', 'click:ownLookDelete_user-mine'], 9000, {}, seed);
    assert.deepEqual(readdirSync(path.join(del.dataDir, 'looks')), [], 'both files gone after one click');
    assert.deepEqual(del.s.settings.realismLooks.own, []);
  });

  test('Settings > Clips: Montage music is on by default with a random song; only the changed parts are saved at Save (D414)', async () => {
    const q = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(q.s.settings.montageMusic, { on: true, folder: '', mode: 'random', fixedTrack: null, avoidLast: 3 });
    assert.equal(node(q.p, 'montageMusicOn').checked, true);
    assert.equal(q.saved, null, 'nothing saved by looking');
    const p = await probe(['settings-open', 'settings-page:Clips', 'settings-montage:avoidLast:5', 'settings-montage:on:off', 'settings-save'], 9000);
    assert.deepEqual(p.saved.clips.montageMusic, { on: false, avoidLast: 5 });
  });

  test('Settings > Clips: Record while live is a switch row with its explanation, on by default; off is saved at Save', async () => {
    const p = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(p.s.settings.recordLive, { on: true, text: 'Record while live', visible: true,
      hint: 'Records the stream (H and V) to your recordings folder so reels can be made after it ends. Uses about 10 GB per hour.' });
    assert.equal(node(p.p, 'settingsRecordLive').checked, true);
    assert.equal(p.s.settings.dirty, false);
    const draft = await probe(['settings-open', 'click:settingsRecordLive']);
    assert.deepEqual([draft.s.settings.recordLive.on, draft.s.settings.dirty], [false, true], 'a draft until Save (D332)');
    const saved = await probe(['settings-open', 'settings-record-live:off', 'settings-save'], 8000);
    assert.equal(saved.saved.clips.recordLive, false);
  });

  test('Settings > Clips: Also record the game alone (D413) is a switch row with its explanation and disk use, on by default; off is saved at Save', async () => {
    const p = await probe(['settings-open', 'settings-page:Clips']);
    const c = p.s.settings.cleanGameplay;
    assert.deepEqual([c.on, c.text, c.visible], [true, 'Also record the game alone', true]);
    assert.match(c.hint, /capture card \(no overlays, no face cam, the full frame\)/);
    assert.match(c.hint, /Uses about [\d.]+ GB more per hour\./, 'its disk use is shown next to the switch');
    assert.equal(node(p.p, 'settingsCleanGameplay').checked, true);
    assert.equal(p.s.settings.dirty, false);
    const draft = await probe(['settings-open', 'click:settingsCleanGameplay']);
    assert.deepEqual([draft.s.settings.cleanGameplay.on, draft.s.settings.dirty], [false, true], 'a draft until Save (D332)');
    const saved = await probe(['settings-open', 'settings-clean-gameplay:off', 'settings-save'], 8000);
    assert.equal(saved.saved.clips.cleanGameplay, false);
  });

  test('Settings > Clips: Pause the clean gameplay recording while streaming (D488 b) is a switch row, on by default; off is saved at Save', async () => {
    const p = await probe(['settings-open', 'settings-page:Clips']);
    assert.deepEqual(p.s.settings.cleanPause, { on: true, text: 'Pause the clean gameplay recording while streaming', visible: true });
    const sw = node(p.p, 'settingsCleanPause');
    assert.equal(sw.checked, true);
    assert.equal(p.s.settings.dirty, false);
    const draft = await probe(['settings-open', 'click:settingsCleanPause']);
    assert.deepEqual([draft.s.settings.cleanPause.on, draft.s.settings.dirty], [false, true], 'a draft until Save (D332)');
    const saved = await probe(['settings-open', 'settings-clean-pause:off', 'settings-save'], 8000);
    assert.equal(saved.saved.clips.cleanGameplayPauseLive, false);
  });

  test('Settings > Appearance: a theme card click previews it, Save stores ui.theme and ui.effects', async () => {
    const p = await probe(['settings-open', 'settings-page:Appearance', 'click:themeCard:retro-wave', 'settings-reduce-effects:on', 'settings-save'], 22000);
    assert.deepEqual(done(p.p).map((x) => x[1]), [true, true, true, true, true]);
    assert.equal(p.p.theme, 'retro-wave');
    assert.equal(p.saved.ui.theme, 'retro-wave');
    assert.equal(p.saved.ui.effects, 'reduced');
  });

  test('Settings > Appearance: Cancel, then Discard in the unsaved-changes question, puts the old look back and saves nothing', async () => {
    const p = await probe(['settings-open', 'settings-theme:neon-arcade', 'settings-reduce-effects:on', 'settings-cancel', 'settings-unsaved:discard'], 9000);
    assert.equal(p.p.actions.every((a) => a.done), true, JSON.stringify(p.p.actions));
    assert.equal(p.p.theme, 'violet-night');
    assert.equal(p.s.effects, 'full');
    assert.equal(p.saved, null);
    assert.equal(p.s.flagsInSettings, false);
  });

  test('unsaved question: Cancel keeps Settings open with the edit; Save changes saves it', async () => {
    const k = await probe(['settings-open', 'settings-snap:on', 'settings-cancel', 'settings-unsaved:cancel']);
    assert.deepEqual([k.s.flagsInSettings, k.s.settings.dirty, k.s.settings.unsavedOpen], [true, true, false]);
    const s = await probe(['settings-open', 'settings-snap:on', 'settings-cancel', 'settings-unsaved:save'], 8000);
    assert.equal(s.saved.ui.snap, true);
    assert.equal(s.s.flagsInSettings, false);
  });

  test('High performance: turning it off gives back the Reduce effects choice the user had; it saves ui.effects "performance"', async () => {
    const b = await probe(['settings-open', 'settings-reduce-effects:on', 'settings-performance:on', 'settings-performance:off']);
    assert.equal(b.s.settings.effects, 'reduced');
    const p = await probe(['settings-open', 'settings-performance:on', 'settings-save'], 13000);
    assert.equal(p.saved.ui.effects, 'performance');
  });

  test('Folders: a typed folder is saved; Default saves none', async () => {
    const dir = path.join(os.tmpdir(), 'ujw-recordings');
    const p = await probe(['settings-open', 'settings-page:Folders', `type:folderRecordings=${dir}`, 'settings-save'], 8000);
    assert.equal(p.saved.folders.recordings, dir);
    assert.equal(p.saved.folders.clips, null);
  });

  test('Save sends what the widget sends: the reel keys and other ui keys only when they changed', async () => {
    const p = await probe(['settings-open', 'settings-snap:on', 'settings-save'], 8000);
    for (const k of ['reelLengths', 'reelHooks', 'reelTransition']) assert.equal(p.saved.clips[k], undefined, k);
    assert.deepEqual([typeof p.saved.clips.recording, typeof p.saved.clips.live], ['string', 'string'], 'both modes, always');
    assert.deepEqual(p.saved.ui, { snap: true });
  });

  // ---- twins of studio-qt-shell's Settings tests (preview snap, motion, match filter) ----
  test('Settings > Preview: snap is off by default with its words; on is a draft (nothing written) until Save; off again saves false', async () => {
    const d = await probe(['settings-open', 'settings-page:Preview', 'settings-snap:on']);
    const sw = node(d.p, 'settingsSnap');
    assert.equal(sw.text, 'Snap to preview edges and other layers');
    assert.deepEqual([d.s.settings.snap, d.s.settings.dirty], [true, true], 'a draft until Save');
    assert.equal(d.saved, null, 'nothing written before Save');
    const def = await probe(['settings-open', 'settings-page:Preview']);
    assert.deepEqual([def.s.settings.snap, def.s.settings.dirty, node(def.p, 'settingsSnap').checked], [false, false, false], 'off unless the user turns it on');
    const back = await probe(['settings-open', 'settings-snap:off', 'settings-save'], 8000, {}, (dir) => writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ui: { snap: true } })));
    assert.equal(back.saved.ui.snap, false, 'and off again');
  });

  test('motion: settings.json ui.motion is read at start; UJWALAM_REDUCE_MOTION still overrides it', async () => {
    const prep = (d) => writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ ui: { motion: 'off' } }));
    const off = await probe([], 4500, {}, prep);
    assert.deepEqual([off.s.motionMode, off.s.motion], ['off', false]);
    const env = await probe([], 4500, { UJWALAM_REDUCE_MOTION: '0' }, prep);
    assert.deepEqual([env.s.motionMode, env.s.motion], ['off', true], 'the environment wins');
    const on = await probe([], 4500, { UJWALAM_REDUCE_MOTION: '' }, (d) => writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ ui: { motion: 'on' } })));
    assert.deepEqual([on.s.motionMode, on.s.motion], ['on', true]);
  });

  test('Settings > Clips: the match filter is saved through the settings route, with a plain note', async () => {
    const p = await probe(['settings-open', 'settings-page:Clips', 'click:settingsTop3', 'click:settingsKillsOn', 'settings-save'], 9000);
    assert.ok(p.p.actions.every((a) => a.done), JSON.stringify(p.p.actions));
    const gate = p.saved.clips.matchGate;
    assert.equal(gate.top3, false, 'top 3 switched off');
    assert.equal(typeof gate.minKills, 'number', 'the kills box is on');
    assert.match(p.s.note, /^Settings saved\.$/);
    assert.doesNotMatch(p.s.note, /HTTP 400|bad-settings/);
  });
  test('Settings > Clips: an older server that refuses the match filter gives plain words; the other settings are saved again without it', async () => {
    const old = (m, url, body) => m === 'POST' && url.startsWith('/ui/api/settings') && body.includes('"matchGate"');
    const both = await probe(['settings-open', 'settings-page:Preview', 'settings-snap:on', 'settings-page:Clips', 'click:settingsTop3', 'settings-save'], 10000, {}, null, old);
    assert.ok(both.p.actions.every((a) => a.done), JSON.stringify(both.p.actions));
    assert.equal(both.s.note, 'Settings saved, except the match filter: this version of Ujwalam does not support it yet.');
    assert.equal(both.saved.ui.snap, true, 'the snap switch was saved');
    assert.notEqual(both.saved.clips?.matchGate?.top3, false, 'the refused match filter change did not land');
  });
  // D432: a Settings open must not block the window for seconds. Before the fix the open itself took 3.6 s and the
  // settings answer 3.4 s on the GUI thread (every page and every shadow built at once). The lag monitor (lag_monitor.h)
  // names each piece of GUI-thread work; the budgets leave room for a loaded CI machine.
  test('opening Settings and switching pages stays inside the GUI-thread budget (lag monitor)', async () => {
    const { p } = await probe(['settings-open', 'settings-page:Appearance', 'settings-page:Downloads', 'settings-page:Clips'], 8000);
    assert.equal(p.lag.on, true, 'the lag monitor runs');
    const w = (k) => (p.lag.work[k] || { maxMs: 0 }).maxMs;
    assert.ok(w('probe settings-open') < 1500, `the open: ${w('probe settings-open')} ms`);
    assert.ok(w('ui/api/settings') < 1500, `the settings answer: ${w('ui/api/settings')} ms`);
    for (const pg of ['Appearance', 'Downloads', 'Clips']) assert.ok(w(`probe settings-page:${pg}`) < 1000, `${pg}: ${w(`probe settings-page:${pg}`)} ms`);
  });

  test('Storage (D469): sizes per kind in plain words, models never offered, one click frees the old logs', async () => {
    const old = (Date.now() - 40 * 86_400_000) / 1000;
    const prepare = (dataDir) => {
      mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
      for (const n of ['studio-old-1.log', 'studio-old-2.log']) { const f = path.join(dataDir, 'logs', n); writeFileSync(f, 'x'.repeat(2048)); utimesSync(f, old, old); }
      writeFileSync(path.join(dataDir, 'logs', 'studio-now.log'), 'y'.repeat(100));
    };
    const wait = Array(5).fill('settings-page:Storage');
    const { p, dataDir } = await probe(['settings-open', ...wait, 'click:storageClear:logs', ...wait.slice(0, 3)], 9000, { UJWALAM_STUDIO_PROBE_STEP_MS: '700' }, prepare);
    assert.equal(node(p, 'settingsPage:Storage').visible, true);
    for (const id of ['recordings', 'replays', 'clips', 'runs', 'intermediates', 'packages', 'snapwork', 'versions', 'setup', 'logs', 'caches', 'backups', 'models']) assert.equal(node(p, `storageRow:${id}`).visible, true, id);
    assert.equal(node(p, 'storageClear:models').visible, false, 'models are never offered');
    assert.equal(node(p, 'storageClear:backups').visible, false, 'backups are never offered');
    assert.match(node(p, 'storageSummary').text, /Ujwalam's data uses /);
    assert.match(node(p, 'storageMessage').text, /^Freed /, 'the click freed the old logs');
    assert.equal(existsSync(path.join(dataDir, 'logs', 'studio-old-1.log')), false);
    assert.equal(existsSync(path.join(dataDir, 'logs', 'studio-now.log')), true);
    assert.equal(node(p, 'feature:storage-auto-tidy').visible, true, 'the automatic tidy switch, with its words');
  });
});
