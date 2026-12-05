// SPDX-License-Identifier: GPL-3.0-or-later
// D1 x264 fallback with NVENC options (D488 review, 2026-12-05). The host runs with --test-hooks --test-no-nvenc, so
// configure treats NVENC as missing. An NVENC plan with NVENC-only options (the D488 f default psychoVisual false, and
// the D486 preset values: preset, tune, multipass, lookahead) must still configure: the rung falls back to x264, the
// NVENC-only options are dropped with a warning, bf stays. Before the fix this was refused ("bad psychoVisual"), so a
// host that lost NVENC (driver reset) could not configure outputs. Also: the D486 Settings > Stream plans and the
// option checks that still hold (a bad NVENC preset, an explicit x264 rung with psychoVisual). Configure only: no
// output starts, no network. Needs the built host and the OBS runtime.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { plan } from '../lib/outputs-plan.mjs';
import { REPO_ROOT, HOST_DIR } from '../lib/config.mjs';
import { readOptions, seedSetup, toPlan } from '../../../services/studio-ui/stream-setup.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const CARD = path.join(HOST_DIR, 'projects', 'test-card.project.json');
const AUDIO = { bitrate: 160, sampleRate: 48000 };
const SINK = { id: 'f', rung: 'r', platform: 'youtube', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: 19399, app: 'live', stream: 'x' } };
const rung = (options, extra = {}) => ({ id: 'r', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: 1920, h: 1080, fps: 60, bitrate: 6000, gopSec: 2, options, ...extra });
let h;

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'x264fb-')), project: CARD, extraArgs: ['--headless', '--test-hooks', '--test-no-nvenc'] });
});
after(async () => { if (h) await stopHost(h); });

test('--test-no-nvenc needs --test-hooks', async () => {
  await assert.rejects(launchHost({ dataDir: mkdtempSync(path.join(OUT, 'x264fb-')), extraArgs: ['--headless', '--test-no-nvenc'] }), /exited with 64/);
});

test('an NVENC rung with NVENC-only options falls back to x264: options dropped with a warning, bf kept', async () => {
  const r = await h.client.call('outputs.configure', {
    rungs: [rung({ preset: 'p4', tune: 'hq', multipass: 'disabled', lookahead: false, psychoVisual: false, bf: 1 })], audio: AUDIO, sinks: [SINK],
  });
  assert.ok(r.warnings.some((w) => /NVENC not available, using x264 \(D1 fallback\)/.test(w)), JSON.stringify(r.warnings));
  const w = r.warnings.find((x) => /x264 fallback ignores the NVENC options/.test(x));
  assert.ok(w, JSON.stringify(r.warnings));
  for (const k of ['preset', 'tune', 'multipass', 'lookahead', 'psychoVisual']) assert.match(w, new RegExp(`\\b${k}\\b`));
  const x = (await h.client.call('outputs.status')).rungs.find((y) => y.id === 'r');
  assert.equal(x.encoderId, 'obs_x264');
  if (x.settings) {
    assert.equal(x.settings.adaptive_quantization, undefined, 'no NVENC setting reaches x264');
    assert.equal(x.settings.multipass, undefined);
    assert.notEqual(x.settings.preset, 'p4');
  }
});

test('the D486 Settings > Stream plans (quality, balanced, performance) configure on the fallback', async () => {
  const options = readOptions();
  for (const quality of ['quality', 'balanced', 'performance']) {
    const s = seedSetup({ options });
    s.video.quality = quality;
    const { config, targets } = toPlan(s, { options, recordName: 'rec.mkv', upscale: true });
    const lb = Object.fromEntries(Object.keys(targets).map((id, i) => [id, /^record/.test(id) ? targets[id] : { transport: 'rtmp', port: 19400 + i, app: 'live', stream: id }]));
    const { params } = plan(config, lb);
    assert.ok(params.rungs.every((y) => y.options?.psychoVisual === false), 'the plan sends psychoVisual false');
    const r = await h.client.call('outputs.configure', params);
    const st = await h.client.call('outputs.status');
    for (const y of st.rungs.filter((z) => z.codec === 'h264' || z.codec === undefined)) assert.equal(y.encoderId, 'obs_x264', `${quality} ${y.id}`);
    assert.ok(r.warnings.some((w) => /x264 fallback ignores the NVENC options/.test(w)), `${quality}: ${JSON.stringify(r.warnings)}`);
  }
});

test('still refused: a bad NVENC value, and psychoVisual on an explicit x264 rung', async () => {
  await assert.rejects(h.client.call('outputs.configure', { rungs: [rung({ preset: 'veryfast' })], audio: AUDIO, sinks: [SINK] }), (e) => e.code === -32602 && /preset/.test(e.message));
  await assert.rejects(h.client.call('outputs.configure', { rungs: [rung({ psychoVisual: false }, { encoder: 'x264' })], audio: AUDIO, sinks: [SINK] }), (e) => e.code === -32602 && /bad psychoVisual/.test(e.message));
});
