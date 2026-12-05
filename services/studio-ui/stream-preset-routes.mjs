// SPDX-License-Identifier: GPL-3.0-or-later
// UI server routes for stream presets (D486; Settings > Stream > Preset). Flag stream-settings, like the page.
//
//   GET  /ui/api/stream/presets                 { presets: [{ id, label, explain, cost, notes }], inUse: id | null }
//   POST /ui/api/stream/presets/load {id}       the user's click (D332): live-locked (409 live-locked / host-unavailable);
//                                               the preset's values go through the one save path (settings-routes
//                                               saveSetup: setup checks + validate.mjs), then the checks run:
//                                               { ok, appliesAt, inUse, checks: { rows, computer, at } } | 422 { problems }
//   POST /ui/api/stream/presets/check {}        the checks again, nothing saved: { checks }
//   POST /ui/api/stream/presets/loopback {}     the short local test encode (preset-loopback.mjs): only while nothing
//                                               streams or records (409 busy otherwise): { row }
//   POST /ui/api/stream/presets/twitch-speed-test {}  the user's click only: the Twitch output streams for SPEED_TEST_S
//                                               seconds in Twitch's bandwidth-test mode (?bandwidthtest=true on the key at
//                                               connect: Twitch takes the video and shows it to no viewer), then stops:
//                                               { row }. Never run by the checks. Live-locked.
// Nothing here logs or answers a key: the checks read key presence only (preset-checks.mjs).
import { readSetup, readOptions } from './stream-setup.mjs';
import { applyPreset, loadStreamPresets, presetInUse, presetView } from './stream-presets.mjs';
import { runPresetChecks } from './preset-checks.mjs';
import { loopbackRow, runPresetLoopback } from './preset-loopback.mjs';
import { loadPlatforms } from '../outputs/validate.mjs';
import { PLATFORMS_DIR } from '../../app/host/lib/outputs-plan.mjs';

export const PRESETS_FLAG = 'stream-settings';
export const SPEED_TEST_S = 20;
const BUSY = new Set(['starting', 'live', 'retrying', 'stopping', 'reconnecting']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * opts: { dataDir, flags, host, json, log, settings (createSettingsRoutes: saveSetup, applyPendingBeforeStart),
 *         checkDeps: () => deps for runPresetChecks, loopback?(setup) (tests), canvases?() , sleep? (tests) }
 */
export function createStreamPresetRoutes(opts) {
  const { host, json } = opts;
  const dataDir = typeof opts.dataDir === 'string' ? opts.dataDir : null;
  const log = opts.log ?? (() => {});
  const wait = opts.sleep ?? sleep;
  const on = () => !!opts.flags && opts.flags.isOn(PRESETS_FLAG);
  let presets = null;
  const list = () => (presets ??= loadStreamPresets(opts.presetsFile));
  let running = null; // one slow job at a time (checks, test encode, speed test)

  async function hostIdle() {
    let hs;
    try { hs = await host.call('host.status', {}); } catch { return { ok: false, error: 'host-unavailable' }; }
    if (hs?.live !== false) return { ok: false, error: hs ? 'live-locked' : 'host-unavailable' };
    return { ok: true };
  }
  async function nothingRuns() {
    try {
      const st = await host.call('outputs.status', {});
      return !(Array.isArray(st?.sinks) ? st.sinks : []).some((s) => s?.active === true || BUSY.has(s?.state));
    } catch { return false; }
  }
  const planBase = () => ({ options: readOptions(), platforms: loadPlatforms(PLATFORMS_DIR), canvases: (() => { try { return opts.canvases?.(); } catch { return undefined; } })() });
  async function checks(setup) {
    let deps = {};
    try { deps = opts.checkDeps?.() ?? {}; } catch { deps = {}; }
    return runPresetChecks(setup, { ...planBase(), deps });
  }
  async function exclusive(res, fn) {
    if (running) return json(res, 409, { error: 'busy', message: 'A check is still running.' }), true;
    running = fn().finally(() => { running = null; });
    await running;
    return true;
  }

  async function speedTest() {
    const { setup } = readSetup(dataDir);
    const tw = setup.outputs.find((o) => o.platform === 'twitch' && o.enabled !== false);
    const row = (status, text) => ({ id: 'twitch-speed', label: 'Twitch speed test', status, word: { ok: 'OK', warning: 'Warning', problem: 'Problem' }[status], text });
    if (!tw) return row('warning', 'Not run: no switched-on Twitch output.');
    try { await opts.settings.applyPendingBeforeStart?.(); } catch { /* the host's plan stays */ }
    try { await host.call('stream.start', { sinks: [tw.id], bandwidthTest: true }); } catch (e) {
      return row('problem', `Not run: ${String(e?.message ?? e).slice(0, 160)}.`);
    }
    log(`[studio-ui] Twitch speed test started (${SPEED_TEST_S} s, not shown to viewers)`);
    const samples = [];
    let live = false;
    try {
      for (let t = 0; t < 15000 && !live; t += 500) {
        const s = (await host.call('outputs.status', {})).sinks?.find((x) => x.id === tw.id);
        live = s?.state === 'live';
        if (!live) await wait(500);
      }
      if (!live) return row('problem', 'Twitch did not take the test stream within 15 seconds: check the key and server in Settings > Connections.');
      for (let t = 0; t < SPEED_TEST_S * 1000; t += 1000) {
        await wait(1000);
        const s = (await host.call('outputs.status', {})).sinks?.find((x) => x.id === tw.id);
        if (s?.bandwidthTest !== true) return row('problem', 'Stopped: the stream was not in test mode.');
        if (typeof s?.kbps === 'number') samples.push({ kbps: s.kbps, dropped: s.droppedFrames ?? 0, total: s.totalFrames ?? 0 });
        if (s?.state !== 'live') break;
      }
    } finally {
      try { await host.call('stream.stop', { sinks: [tw.id] }); } catch { /* the host stops it on exit */ }
      log('[studio-ui] Twitch speed test stopped');
    }
    if (samples.length < 3) return row('problem', 'The test stream stopped early: the connection to Twitch dropped.');
    const steady = samples.slice(2);
    const avg = Math.round(steady.reduce((a, s) => a + s.kbps, 0) / steady.length);
    const last = samples.at(-1); const first = samples[0];
    const dropped = Math.max(0, last.dropped - first.dropped); const total = Math.max(1, last.total - first.total);
    const pct = Math.round((dropped / total) * 1000) / 10;
    const want = tw.video?.bitrateKbps ?? setup.video.bitrateKbps; // its own rung, else the shared main one
    const ok = pct <= 1 && avg >= want * 0.85;
    return row(ok ? 'ok' : 'problem', `Sent about ${(avg / 1000).toFixed(1)} Mbps for ${SPEED_TEST_S} seconds (the plan sends ${(want / 1000).toFixed(1)}), ${pct} % of frames dropped.${ok ? '' : ' The connection may not carry this stream: try a nearer server or a lower bitrate.'}`);
  }

  async function handle(method, route, body, res) {
    if (!route.startsWith('/ui/api/stream/presets')) return false;
    if (!on()) return json(res, 404, { error: `${PRESETS_FLAG}-off` }), true;
    if (!dataDir) return json(res, 409, { error: 'no-data-dir' }), true;
    let all;
    try { all = list(); } catch { return json(res, 409, { error: 'presets-unreadable' }), true; }
    if (method === 'GET' && route === '/ui/api/stream/presets') {
      let inUse = null;
      try { inUse = presetInUse(readSetup(dataDir).setup, all); } catch { inUse = null; }
      return json(res, 200, { presets: all.map(presetView), inUse }), true;
    }
    if (method !== 'POST') return json(res, 405, { error: 'method-not-allowed' }), true;
    if (route === '/ui/api/stream/presets/load') {
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'id') || typeof body.id !== 'string') return json(res, 400, { error: 'bad-params' }), true;
      const p = all.find((x) => x.id === body.id);
      if (!p) return json(res, 404, { error: 'unknown-preset' }), true;
      const idle = await hostIdle();
      if (!idle.ok) return json(res, 409, { error: idle.error, message: idle.error === 'live-locked' ? 'Not while live: load a preset when the stream has ended.' : 'The studio engine is not running.' }), true;
      return exclusive(res, async () => {
        let setup;
        try { setup = applyPreset(readSetup(dataDir).setup, p); } catch { return json(res, 409, { error: 'setup-unreadable' }); }
        const w = await opts.settings.saveSetup(setup);
        if (!w.ok) return json(res, 422, { error: 'refused', problems: w.problems });
        log(`[studio-ui] stream preset ${p.id} loaded (applies ${w.appliesAt})`);
        let c = null;
        try { c = await checks(w.setup); } catch (e) { log(`[studio-ui] preset checks failed: ${String(e?.message ?? e).slice(0, 120)}`); }
        return json(res, 200, { ok: true, appliesAt: w.appliesAt, inUse: p.id, checks: c });
      });
    }
    if (route === '/ui/api/stream/presets/check') {
      return exclusive(res, async () => {
        try { return json(res, 200, { checks: await checks(readSetup(dataDir).setup) }); } catch { return json(res, 500, { error: 'checks-failed' }); }
      });
    }
    if (route === '/ui/api/stream/presets/loopback') {
      const idle = await hostIdle();
      if (!idle.ok) return json(res, 409, { error: idle.error }), true;
      if (!(await nothingRuns())) return json(res, 200, { row: loopbackRow({ ran: false, why: 'a stream or recording is running' }) }), true;
      return exclusive(res, async () => {
        const { setup } = readSetup(dataDir);
        const r = opts.loopback ? await opts.loopback(setup) : await runPresetLoopback(setup, { ...planBase(), dataDir });
        log(`[studio-ui] preset test encode: ${r.ran ? (r.ok ? 'matched' : 'did not match') : `not run (${r.why})`}`);
        return json(res, 200, { row: loopbackRow(r) });
      });
    }
    if (route === '/ui/api/stream/presets/twitch-speed-test') {
      const idle = await hostIdle();
      if (!idle.ok) return json(res, 409, { error: idle.error, message: 'Not while live.' }), true;
      if (!(await nothingRuns())) return json(res, 409, { error: 'busy', message: 'Stop the recording first.' }), true;
      return exclusive(res, async () => json(res, 200, { row: await speedTest() }));
    }
    return json(res, 404, { error: 'not-found' }), true;
  }

  return { handle };
}
