// SPDX-License-Identifier: GPL-3.0-or-later
// Searchable help in the QML studio (2026-11-29): F1 / ? opens the help panel with a search box, typing filters the topics,
// a topic opens, and the palette lists "Help: <title>". Headless probe (UJWALAM_HEADLESS=1, offscreen) against a real UI
// server (ui/api/help) and the fake host. Skipped when the shell is not built.
// NOT RUN on the day it was written (the studio was not built while a stream was live).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;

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

describe('QML studio: searchable help (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe(actions) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-help-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'h'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, authority: null, limits: { statusPollMs: 50 }, log: () => {} });
    const { port } = await srv.listen();
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key,
        UJWALAM_STUDIO_PROBE_MS: String(Math.max(6000, 3500 + actions.length * 600)), UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      return JSON.parse(m[1]);
    } finally { await srv.close(); }
  }

  test('help: opens, loads topics, search filters and ranks, a topic opens', async () => {
    const p = await probe(['help-open', 'help-type:stream%20key', 'help-topic:stream-keys']);
    assert.deepEqual(p.actions.map((a) => [a.action, a.done]), [['help-open', true], ['help-type:stream%20key', true], ['help-topic:stream-keys', true]]);
    const h = p.state.guide.help;
    assert.equal(h.open, true);
    assert.ok(h.topicCount >= 15);
    assert.equal(h.query, 'stream key');
    assert.equal(h.results[0], 'stream-keys');
    assert.equal(h.current, 'stream-keys');
  });

  test('help: nonsense shows the empty state; the palette lists help topics', async () => {
    const p = await probe(['help-open', 'help-type:zzzqqq', 'palette-open', 'palette-type:help%20stream']);
    assert.deepEqual(p.state.guide.help.results, []);
    assert.ok(p.state.palette.items.some((t) => t.startsWith('Help: ')));
  });
});
