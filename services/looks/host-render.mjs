// SPDX-License-Identifier: GPL-3.0-or-later
// One live effect drawn by a headless host (moved from tools/fx-test.mjs, D517 L1 review): load a one-layer project,
// record, fire the effect once, stop. Used by tools/fx-test.mjs (flash measurement; output in out/fx-test) and the Looks
// preview queue (services/looks/previews.mjs; output in the user's data folder, never the install folder). The queue's
// rules stay there: never on air, never while the studio's engine runs, stopped by its signal.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO } from './overrides.mjs';

export const GUARDS_FILE = path.join(REPO, 'data', 'effects', 'guards.json');
export const SETTINGS_FILE = path.join(REPO, 'data', 'effects', 'fx-test.json');
export const loadSettings = (file = SETTINGS_FILE) => JSON.parse(readFileSync(file, 'utf8'));
const HOST_SETUP_METHODS = ['campop.set'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The fx-test project: a background colour and one browser layer with the effect's page, on one canvas. */
export function fxProject({ effect, canvas, page, settings, guards }) {
  const cv = settings.render.canvases[canvas];
  const src = guards.canvases[canvas];
  const place = { visible: true, x: 0, y: 0, width: cv.width, height: cv.height };
  // The host always needs canvas h (the libobs main canvas); a v test adds v and draws the effect there only.
  const ids = canvas === 'h' ? ['h'] : ['h', 'v'];
  const all = settings.render.canvases;
  const bgPlace = Object.fromEntries(ids.map((id) => [id, { visible: true, x: 0, y: 0, width: all[id].width, height: all[id].height }]));
  return {
    version: 1, id: 'fx-test', name: 'fx test', activeScene: 'main',
    canvases: ids.map((id) => ({ id, width: all[id].width, height: all[id].height, fps: settings.render.fps })),
    devices: [], outputs: [],
    overlays: [{ id: 'ov-fx', name: `fx ${effect}`, file: { base: 'overlays', rel: page.rel } }],
    scenes: [{
      id: 'main', name: 'Main', layers: [
        { id: 'bg', type: 'color', name: 'Bg', source: { color: settings.render.background }, placements: bgPlace },
        { id: 'fx', type: 'browser', name: 'FX', source: { overlay: 'ov-fx', width: src.width, height: src.height, ...(page.query ? { query: page.query } : {}) }, placements: { [canvas]: place } },
      ],
    }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
  };
}

/** Render on the host: load the project, record, fire the effect once, stop. Returns { file, fired, durationMs }.
 *  signal (optional AbortSignal): kills the host at once (a stuck preview, D517); the render then fails. */
export async function renderOnHost({ effect, canvas, settings, guards, outDir, log = () => {}, signal = null }) {
  if (typeof outDir !== 'string') throw new Error('renderOnHost: outDir is required');
  const page = settings.pages[effect];
  if (!page) throw new Error(`no page for ${effect} in data/effects/fx-test.json`);
  const { launchHost, stopHost } = await import('../../app/host/lib/launch.mjs');
  const { loadIntoHost } = await import('../../app/host/lib/project.mjs');
  const { HOST_DIR } = await import('../../app/host/lib/config.mjs');
  const out = outDir;
  mkdirSync(out, { recursive: true });
  const r = settings.render;
  const def = guards.effects[effect];
  const h = await launchHost({ dataDir: mkdtempSync(path.join(out, `${effect}-${canvas}-`)), overlay: true, env: { UJWALAM_HEADLESS: '1' },
    project: path.join(HOST_DIR, 'projects', 'test-card.project.json') });
  const c = h.client;
  const onAbort = () => { try { h.child.kill(); } catch { /* gone */ } };
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const waitFor = async (fn, ms, what) => {
    const t0 = Date.now();
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(100); }
  };
  try {
    const built = await loadIntoHost(c, fxProject({ effect, canvas, page, settings, guards }));
    if (!built?.built?.overlayLayers) throw new Error('the host did not build the overlay layer');
    // page.hostSetup: host calls the page needs before it can draw (the Cam-Pop Frame needs the camera rect the host
    // sends with campop.set). Only methods in HOST_SETUP_METHODS.
    for (const st of page.hostSetup ?? []) {
      if (!HOST_SETUP_METHODS.includes(st?.method)) throw new Error(`hostSetup: method not allowed: ${String(st?.method).slice(0, 32)}`);
      await c.call(st.method, st.params ?? {});
    }
    log(`# host: project loaded, waiting ${r.settleMs} ms for the page`);
    await sleep(r.settleMs);
    const rung = { id: 'r', canvas: canvas.toUpperCase(), codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: r.rung[canvas].w, h: r.rung[canvas].h, fps: r.fps, bitrate: 2500, gopSec: 1 };
    await c.call('outputs.configure', { rungs: [rung], audio: { bitrate: 128, sampleRate: 48000 }, sinks: [{ id: 'rec', rung: 'r', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: `fx-${effect}-${canvas}.mkv` } }] });
    await c.call('record.start', {});
    await waitFor(async () => (await c.call('outputs.status')).sinks[0].state === 'live', 5000, 'recording live');
    const t0 = Date.now();
    await sleep(r.leadMs + 1000);
    const fired = (Date.now() - t0) / 1000;
    const res = await c.call('effect.fire', { name: effect });
    if (!res?.ok) throw new Error(`effect.fire refused: ${String(res?.reason ?? 'unknown').slice(0, 40)}`);
    await sleep(def.durationMs + r.tailMs);
    await c.call('record.stop', {});
    const st = await waitFor(async () => { const s = await c.call('outputs.status'); return s.sinks[0].state === 'stopped' && s; }, 8000, 'recording stopped');
    return { file: st.sinks[0].path, fired, durationMs: def.durationMs };
  } finally {
    const s = await stopHost(h);
    log(`# host: stopped (exit ${s.code ?? 'killed'})`);
  }
}
