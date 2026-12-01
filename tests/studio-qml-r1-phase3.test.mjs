// SPDX-License-Identifier: GPL-3.0-or-later
// Release 1.0 phase 3 (D453) in the QML studio: Facebook and Instagram as normal outputs of Settings > Stream, and the
// Settings > Connections "Paste key..." box under its row with the cursor in the key box.
//   1. Add output > Instagram > paste the stream URL and key > Save: both stored (in-memory store, never the real
//      Credential Manager), the boxes hidden like passwords and empty after Save, status "Ready for your next stream".
//   2. The full URL with the key on its end in the Stream URL box alone also saves.
//   3. Add output > Facebook > Pick your Page > a Page: picked (fake Facebook, no Meta call); not connected: one sentence.
//   4. Connections: Paste key... opens the box under the clicked row with the focus in the key box.
// The Edit output window is a window of its own: UJWALAM_STUDIO_PROBE_SHOT=<png> also saves <png>-win2.png for it.
// Step pictures: set UJWALAM_QML_SHOTS=<folder> and each test saves a PNG of the Settings window after each step
// (settings-shot). The URL and key boxes are password boxes, so a picture never shows them; the probe line lists the typing
// actions without their text (main.cpp shownProbeAction).
// Headless probe (UJWALAM_HEADLESS=1, offscreen, never on a screen) against a real UI server and the fake host. Skipped
// when the shell is not built. Not run next to the user's open studio (AGENTS.md: no QML studio runs while it is open).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeBots, createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createMemoryStores } from '../services/platform-connect/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;
const SHOTS = process.env.UJWALAM_QML_SHOTS ? path.resolve(process.env.UJWALAM_QML_SHOTS) : null;
const IG_KEY = 'IGLive_MockQmlKeyRR7_0123456789abcdef'; // lint-allow: secret (a made-up test marker, not a credential)
const IG_URL = 'rtmps://rr7-mock.live-upload.example.net:443/rtmp/';
const KICK_KEY = 'sk_us-west-2_MockQmlKickKeyRR7abcdef'; // lint-allow: secret (a made-up test marker, not a credential)
const TYPED = [IG_KEY, IG_URL, KICK_KEY];

function runShell(env) {
  return new Promise((resolve) => {
    const child = spawn(SHELL_EXE, [], {
      windowsHide: true,
      env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1', ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill(), 45_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
function allFiles(dir) { return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? allFiles(p) : [p]; }); }

// A fake Facebook live (createFacebookLive seam): no Meta call. connected: signed in with Page live permission.
function fakeFacebook({ connected }) {
  let page = null;
  const pages = [{ id: '111', name: 'Test Page', canLive: true }, { id: '222', name: 'Other Page', canLive: false }];
  return {
    status: async () => ({ connected, scopesOk: connected ? true : null, missing: [], page }),
    listPages: async () => { if (!connected) { const e = new Error('no'); e.code = 'not-connected'; throw e; } return pages; },
    choosePage: async (id) => { const p = pages.find((x) => x.id === id && x.canLive); if (!p) { const e = new Error('no'); e.code = 'page-not-found'; throw e; } page = { id: p.id, name: p.name }; return { pageId: p.id, name: p.name }; },
    readState: () => ({ live: [] }),
    liveStatus: async () => null,
  };
}

describe('QML studio release 1.0 phase 3: Facebook and Instagram outputs (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe({ actions = [], name = 'run', ms = Math.max(10000, 4000 + actions.length * 700), fbConnected = true,
    flagsOn = ['stream-settings', 'platform-connect'], shotDir = SHOTS, env = {} } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-r1p3-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    for (const id of flagsOn) flags.set(id, true);
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => (m === 'outputs.status' ? { configured: true, sinks: [] } : fake.call(m, p)) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const mem = createMemoryStores({});
    const ig = { server: mem.storeFor('Ujwalam/stream/instagram-server'), key: mem.storeFor('Ujwalam/stream/instagram') };
    const key = 'r'.repeat(40);
    const logs = [];
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }),
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}), connect: { storeFor: mem.storeFor, sleep: async () => {} },
      liveExtras: { facebook: fakeFacebook({ connected: fbConnected }), igServerStore: ig.server, igKeyStore: ig.key, browserOpen: async () => {} },
      log: (m) => logs.push(String(m)) });
    const { port } = await srv.listen();
    // Step pictures: a settings-shot after each step when UJWALAM_QML_SHOTS is set.
    let all = actions;
    if (shotDir) {
      mkdirSync(shotDir, { recursive: true });
      all = actions.flatMap((a, i) => [a, `settings-shot:${path.join(shotDir, `${name}-${String(i + 1).padStart(2, '0')}.png`)}`]);
    }
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms + (shotDir ? all.length * 300 : 0)),
        UJWALAM_STUDIO_PROBE_ACTIONS: all.join(','), ...env });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      for (const v of TYPED) {
        assert.ok(!m[1].includes(v), 'a typed secret reached the probe line');
        assert.ok(!r.out.includes(v) && !r.err.includes(v), 'a typed secret reached the shell output');
        assert.ok(!logs.some((l) => l.includes(v)), 'a typed secret reached a server log line');
        for (const f of allFiles(dataDir)) if (!f.endsWith('.png')) assert.ok(!readFileSync(f, 'utf8').includes(v), `a typed secret reached ${path.basename(f)}`);
      }
      const p = JSON.parse(m[1]);
      const sf = path.join(dataDir, 'stream-setup.json');
      return { p, st: p.state.settings?.streamPage, cn: p.state.settings?.connectionsPage, mem, ig,
        setup: existsSync(sf) ? JSON.parse(readFileSync(sf, 'utf8')) : null };
    } finally { await srv.close(); }
  }
  const doneOf = (p, action) => Object.fromEntries(p.actions.map((a) => [a.action, a.done]))[action];
  const WAIT = ['settings-page:Stream', 'settings-page:Stream', 'settings-page:Stream'];
  const open = ['settings-open', 'settings-page:Stream'];

  test('Add output lists Facebook and Instagram; Instagram: URL + key > Save stores both, boxes hidden and emptied, Ready', async () => {
    const r = await probe({ name: 'ig-two-fields', actions: [...open, 'stream-output-add', ...WAIT, 'stream-output-platform:instagram', ...WAIT,
      `stream-ig-url:${IG_URL}`, `stream-ig-key:${IG_KEY}`, ...WAIT, 'stream-ig-save', ...WAIT, ...WAIT] });
    const ed = r.st.outputEditor;
    assert.ok(ed.platforms.includes('facebook') && ed.platforms.includes('instagram'), JSON.stringify(ed.platforms));
    assert.equal(doneOf(r.p, 'stream-ig-save'), true, JSON.stringify(r.p.actions));
    assert.equal(ed.platform, 'instagram');
    assert.deepEqual([ed.instagram.urlHidden, ed.instagram.keyHidden], [true, true], 'both boxes are password boxes');
    assert.deepEqual([ed.instagram.urlEmpty, ed.instagram.keyEmpty], [true, true], 'emptied after Save');
    assert.equal(ed.instagram.status, 'Ready for your next stream');
    assert.equal(await r.ig.key.get(), IG_KEY);
    assert.equal(await r.ig.server.get(), IG_URL);
    assert.ok(r.p.actions.some((a) => a.action === 'stream-ig-key:(hidden)'), 'the probe line hides the typed key');
  });

  test('Instagram: the full URL with the key on its end in the Stream URL box alone also saves; OK + Save adds the output', async () => {
    const r = await probe({ name: 'ig-full-url', actions: [...open, 'stream-output-add', ...WAIT, 'stream-output-platform:instagram', ...WAIT,
      `stream-ig-url:${IG_URL}${IG_KEY}`, 'stream-ig-save', ...WAIT, 'stream-output-ok', ...WAIT, 'settings-save', ...WAIT, ...WAIT] });
    assert.equal(await r.ig.key.get(), IG_KEY);
    assert.equal(await r.ig.server.get(), IG_URL);
    assert.ok(r.setup?.outputs.some((o) => o.id === 'instagram' && o.platform === 'instagram' && o.canvas === 'V'), JSON.stringify(r.setup?.outputs));
  });

  test('Facebook: Pick your Page lists the Pages; a Page you cannot post on is greyed; picking one shows it in the status', async () => {
    const r = await probe({ name: 'fb-page', actions: [...open, 'stream-output-add', ...WAIT, 'stream-output-platform:facebook', ...WAIT,
      'stream-fb-pages', ...WAIT, 'stream-fb-page:111', ...WAIT, ...WAIT] });
    const fb = r.st.outputEditor.facebook;
    assert.equal(doneOf(r.p, 'stream-fb-page:111'), true, JSON.stringify(r.p.actions));
    assert.equal(fb.connectShown, false);
    assert.match(fb.status, /^Goes live on your Page "Test Page"\./);
    assert.equal(r.st.outputEditor.canvas, 'H');
  });

  test('Edit output window is captured headless: the probe picture also saves every other open window (<name>-win2.png)', async () => {
    const dir = SHOTS ?? mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-r1p3-shots-')); if (!SHOTS) dirs.push(dir); mkdirSync(dir, { recursive: true });
    const png = path.join(dir, 'final.png');
    const r = await probe({ name: 'edit-output', env: { UJWALAM_STUDIO_PROBE_SHOT: png },
      actions: [...open, 'stream-output-add', ...WAIT, 'stream-output-platform:instagram', ...WAIT, ...WAIT] });
    const names = new Set(r.p.tree.map((n) => n.name));
    for (const n of ['outputBox', 'outputPlatform', 'outputName', 'outputInstagramOpen', 'outputInstagramSave', 'outputCancel', 'outputOk']) assert.ok(names.has(n), `${n} missing from the tree`);
    assert.equal(r.p.shot, true);
    const files = readdirSync(dir);
    assert.ok(files.includes('final.png') && files.includes('final-win2.png'), `pictures: ${files.join(',')}`);
    for (const f of files) assert.ok(statSync(path.join(dir, f)).size > 2000, `${f} is empty`);
  });

  test('Facebook not connected: one sentence and the Connect with Facebook button', async () => {
    const r = await probe({ name: 'fb-not-connected', fbConnected: false, actions: [...open, 'stream-output-add', ...WAIT, 'stream-output-platform:facebook', ...WAIT, ...WAIT] });
    const fb = r.st.outputEditor.facebook;
    assert.equal(fb.status, 'Facebook is not connected. Click Connect with Facebook.');
    assert.deepEqual([fb.connectShown, fb.pagesShown], [true, false]);
  });

  test('Connections: Paste key... opens the box right under the clicked row with the cursor in the key box', async () => {
    const C = 'settings-page:Connections';
    const r = await probe({ name: 'conn-paste', actions: ['settings-open', C, C, C, 'conn-paste:kick', C, C, `conn-key:${KICK_KEY}`, C] });
    assert.equal(doneOf(r.p, 'conn-paste:kick'), true, JSON.stringify(r.p.actions));
    assert.equal(r.cn.paste.output, 'kick');
    assert.equal(r.cn.paste.underRow, 'kick', 'the box sits under the Kick row');
    assert.equal(r.cn.paste.keyFocus, true, 'the cursor is in the key box');
    assert.equal(r.cn.paste.password, true);
    const boxes = r.p.tree.filter((n) => n.name === 'connPasteBox');
    assert.equal(boxes.length, 1, 'one paste box');
  });
});
