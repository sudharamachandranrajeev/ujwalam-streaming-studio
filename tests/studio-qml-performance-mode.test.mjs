// SPDX-License-Identifier: GPL-3.0-or-later
// High performance mode rework (D471, HP6): one fixed headless scenario (UJWALAM_HEADLESS=1, offscreen, never on a
// screen) run in both modes: start, open Settings, switch the effects 5 times there and back, a mock recording start and
// stop on the fake host, then the probe. The counts are deterministic and asserted (an effects switch rebuilds no token
// map and re-reads no colour or size; going on air in High performance tells nothing; plain makes fewer items). Times
// are only reported (UJWALAM_HP_REPORT=<file> writes them for the evidence), never a CI gate.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    const t = setTimeout(() => child.kill(), 50_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

function countItems(nodes) {
  let n = 0;
  for (const x of nodes || []) n += 1 + countItems(x.children);
  return n;
}

// the studio log lines (HP1) in the run's own data folder
function logText(dataDir) {
  const out = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/studio.*\.log$/.test(e.name)) out.push(readFileSync(f, 'utf8')); } };
  try { walk(dataDir); } catch { /* no log folder */ }
  return out.join('\n');
}

const TOGGLES = 5;
// start in `mode`; toggle=false runs the same timeline with no effects switch (the baseline for reads per toggle)
async function scenario(mode, toggle) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-hp-'));
  const other = mode === 'performance' ? 'full' : 'performance';
  const actions = ['settings-open'];
  for (let i = 0; i < TOGGLES; i++) actions.push(toggle ? `effects:${other}` : 'settings-page:Appearance', toggle ? `effects:${mode}` : 'settings-page:Appearance');
  const flags = createFlags({ dataDir });
  const fake = createFakeHost({ outputsReady: true });
  const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
  const key = 'h'.repeat(40);
  const srv = createStudioServer({ uiRoot: UI, core, host: fake, launchKey: key, dataDir, flags, authority: null, limits: { statusPollMs: 50 }, log: () => {} });
  const { port } = await srv.listen();
  // the mock on-air span: a recording on the fake host after the switches (2.5 s + 11 actions x 0.7 s), for two status polls
  const on = setTimeout(() => fake.call('record.start', {}).catch(() => {}), 11_000);
  const off = setTimeout(() => fake.call('record.stop', {}).catch(() => {}), 15_000);
  try {
    const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: '18000',
      UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(','), UJWALAM_EFFECTS: mode, UJWALAM_DATA_ROOT: dataDir, UJWALAM_STUDIO_LOG_DIR: path.join(dataDir, 'logs') });
    assert.equal(r.code, 0, r.err);
    const m = /^studio probe: (.+)$/m.exec(r.out);
    assert.ok(m, `no probe line: ${r.out} ${r.err}`);
    const p = JSON.parse(m[1]);
    assert.ok(p.actions.every((a) => a.done), JSON.stringify(p.actions));
    const sw = Object.entries(p.lag.work).filter(([k]) => k.startsWith('probe effects:')).map(([, v]) => v);
    return {
      mode, toggle, items: p.itemCount ?? countItems(p.tree), reads: p.themeReads,
      lag: { over50: p.lag.over50, over100: p.lag.over100, over250: p.lag.over250, maxGapMs: p.lag.maxGapMs },
      toggleMaxMs: sw.length ? Math.max(...sw.map((v) => v.maxMs)) : 0,
      effectsLogLines: (logText(dataDir) + r.err + r.out).match(/theme: effects /g)?.length ?? 0,
    };
  } finally { clearTimeout(on); clearTimeout(off); srv.close(); rmSync(dataDir, { recursive: true, force: true }); }
}

describe('High performance mode (D471, headless scenario)', { skip }, () => {
  const results = [];
  after(() => { if (process.env.UJWALAM_HP_REPORT) writeFileSync(process.env.UJWALAM_HP_REPORT, JSON.stringify(results, null, 2)); });

  for (const mode of ['full', 'performance']) {
    test(`${mode}: ${TOGGLES} switches there and back rebuild no token map and re-read no colour or size`, async () => {
      const base = await scenario(mode, false);
      const sw = await scenario(mode, true);
      results.push(base, sw);
      assert.equal(sw.reads.rebuilds, base.reads.rebuilds, 'an effects switch rebuilds no token map');
      // Theme.c / sp / ty / family are not on the effects signals: only items made or destroyed by a Loader read them.
      // Before D471 every switch re-read them all (about 1,900 reads per switch); the margin covers decoration Loaders.
      for (const k of ['c', 'sp', 'ty', 'family']) {
        const perSwitch = (sw.reads[k] - base.reads[k]) / (TOGGLES * 2);
        assert.ok(perSwitch < 60, `${k}: ${perSwitch} reads per switch`);
      }
      assert.ok(sw.effectsLogLines >= TOGGLES * 2, `a log line per switch: ${sw.effectsLogLines}`);
    });
  }

  // Every theme pack in all three modes: a theme switch while High performance is on, then reduced, then full. At each
  // effects switch the headless studio compares its cached token maps with a fresh build (qml_bridge.cpp checkCache).
  const THEMES = readdirSync(path.join(REPO, 'data', 'themes')).filter((f) => f.endsWith('.json') && !f.endsWith('.schema.json')).map((f) => f.slice(0, -5));
  for (let i = 0; i < THEMES.length; i += 4) {
    const group = THEMES.slice(i, i + 4);
    test(`no stale colour or size after effects switches: ${group.join(', ')}`, async () => {
      const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-hp-th-'));
      const flags = createFlags({ dataDir });
      const fake = createFakeHost({ outputsReady: true });
      const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
      const key = 't'.repeat(40);
      const srv = createStudioServer({ uiRoot: UI, core, host: fake, launchKey: key, dataDir, flags, authority: null, limits: { statusPollMs: 50 }, log: () => {} });
      const { port } = await srv.listen();
      try {
        const actions = group.flatMap((id) => ['effects:performance', `theme:${id}`, 'effects:reduced', 'effects:full']);
        const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: '4000',
          UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(','), UJWALAM_DATA_ROOT: dataDir });
        assert.equal(r.code, 0, r.err);
        const p = JSON.parse(/^studio probe: (.+)$/m.exec(r.out)[1]);
        assert.ok(p.actions.every((a) => a.done), JSON.stringify(p.actions));
        assert.equal(p.theme, group.at(-1));
        assert.deepEqual(p.themeReads.stale, [], 'no cached map differs from the pack');
        assert.ok(p.themeReads.checks >= group.length * 2, `checks: ${p.themeReads.checks}`);
        const sw = Object.entries(p.lag.work).filter(([k]) => k.startsWith('probe theme:')).map(([k, v]) => [k.slice(12), v.maxMs]);
        results.push({ themes: group, themeSwitchMs: Object.fromEntries(sw) });
      } finally { srv.close(); rmSync(dataDir, { recursive: true, force: true }); }
    });
  }

  test('performance <= full: items, fx signals on air, GUI blocks over 250 ms (counts)', async () => {
    const full = results.find((r) => r.mode === 'full' && !r.toggle) ?? await scenario('full', false);
    const perf = results.find((r) => r.mode === 'performance' && !r.toggle) ?? await scenario('performance', false);
    assert.ok(perf.items <= full.items, `items: performance ${perf.items}, full ${full.items}`);
    assert.equal(perf.reads.fxEmits, 0, 'going on air in High performance tells no fx binding (already plain)');
    assert.ok(full.reads.fxEmits >= 1, 'in full, on air switches the fx level');
    assert.ok(perf.lag.over250 <= full.lag.over250 + 1, `blocks over 250 ms: performance ${perf.lag.over250}, full ${full.lag.over250}`);
  });
});
