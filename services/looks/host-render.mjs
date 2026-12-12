// SPDX-License-Identifier: GPL-3.0-or-later
// One live effect drawn by a headless host (moved from tools/fx-test.mjs, D517 L1 review): load a one-layer project,
// record, fire the effect once, stop. Used by tools/fx-test.mjs (flash measurement; output in out/fx-test) and the Looks
// preview queue (services/looks/previews.mjs; output in the user's data folder, never the install folder). The queue's
// rules stay there: never on air, never while the studio's engine runs, stopped by its signal.
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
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
export async function renderOnHost({ effect, canvas, settings, guards, outDir, log = () => {}, signal = null, seedLibrary = null }) {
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
  const dataDir = mkdtempSync(path.join(out, `${effect}-${canvas}-`));
  // D521: the element pops play the user's imported clips; seedLibrary (a local folder with library.json and items/) is
  // copied into the host's own data folder first. Read only: the folder itself is never changed.
  if (seedLibrary) {
    const lib = path.join(dataDir, 'looks', 'elements');
    mkdirSync(lib, { recursive: true });
    cpSync(path.join(seedLibrary, 'library.json'), path.join(lib, 'library.json'));
    cpSync(path.join(seedLibrary, 'items'), path.join(lib, 'items'), { recursive: true });
  }
  const h = await launchHost({ dataDir, overlay: true, env: { UJWALAM_HEADLESS: '1' }, ...(seedLibrary ? { extraArgs: ['--overlay-data-dir', dataDir] } : {}), // the overlay child reads this library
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

// ---- D517 L2: live game effects and camera pops for the Looks previews ----
const enc64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const LIVEFX_PAGE = 'ujwalam-live-fx/index.html';

/** The live effects page's preview query: the cues (with the user's values and look) played again every everyMs. */
export function liveFxPreviewQuery(cues, canvas = 'h', everyMs = 3000) {
  const q = enc64url(JSON.stringify(cues));
  if (q.length > 8192) throw new RangeError('preview cues too long');
  return `canvas=${canvas}&preview=${q}&previewEvery=${Math.round(everyMs)}`;
}

/** Render live game effect cues on the host: the page ujwalam-live-fx plays them in a loop (query preview), the host
 *  records lead + two loops. Returns { file, fired (s: where a whole loop starts), durationMs (one loop) }. */
export async function renderLiveFxOnHost({ cues, canvas = 'h', everyMs = 3000, settings, guards, outDir, log = () => {}, signal = null, effectName = 'lfx-preview' }) {
  return renderPageOnHost({ rel: LIVEFX_PAGE, query: liveFxPreviewQuery(cues, canvas, everyMs), canvas, loopMs: everyMs, settings, guards, outDir, log, signal, name: effectName });
}

/** D517 L3: any overlay page that plays itself in a loop from its query (a chat storm with test=1, the alert box with
 *  demo=1, the chat spotlight with preview=): the host loads it on one canvas, records lead + two loops. rel: the page
 *  under the overlay root. Returns { file, fired, durationMs (one loop) }. */
export async function renderPageOnHost({ rel, query = '', canvas = 'h', loopMs = 3000, settings, guards, outDir, log = () => {}, signal = null, name = 'page-preview' }) {
  if (typeof outDir !== 'string') throw new Error('renderPageOnHost: outDir is required');
  if (typeof rel !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}\/index\.html$/.test(rel)) throw new Error('renderPageOnHost: bad page');
  const { launchHost, stopHost } = await import('../../app/host/lib/launch.mjs');
  const { loadIntoHost } = await import('../../app/host/lib/project.mjs');
  const { HOST_DIR } = await import('../../app/host/lib/config.mjs');
  mkdirSync(outDir, { recursive: true });
  const r = settings.render;
  const page = { rel, query };
  const h = await launchHost({ dataDir: mkdtempSync(path.join(outDir, `page-${canvas}-`)), overlay: true, env: { UJWALAM_HEADLESS: '1' },
    project: path.join(HOST_DIR, 'projects', 'test-card.project.json') });
  const c = h.client;
  const onAbort = () => { try { h.child.kill(); } catch { /* gone */ } };
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const waitFor = async (fn, ms, what) => {
    const t0 = Date.now();
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(100); }
  };
  try {
    const built = await loadIntoHost(c, fxProject({ effect: name, canvas, page, settings, guards }));
    if (!built?.built?.overlayLayers) throw new Error('the host did not build the overlay layer');
    await sleep(r.settleMs);
    const rung = { id: 'r', canvas: canvas.toUpperCase(), codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: r.rung[canvas].w, h: r.rung[canvas].h, fps: r.fps, bitrate: 2500, gopSec: 1 };
    await c.call('outputs.configure', { rungs: [rung], audio: { bitrate: 128, sampleRate: 48000 }, sinks: [{ id: 'rec', rung: 'r', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: `${name}-${canvas}.mkv` } }] });
    await c.call('record.start', {});
    await waitFor(async () => (await c.call('outputs.status')).sinks[0].state === 'live', 5000, 'recording live');
    await sleep(r.leadMs + 2 * loopMs);
    await c.call('record.stop', {});
    const st = await waitFor(async () => { const s = await c.call('outputs.status'); return s.sinks[0].state === 'stopped' && s; }, 8000, 'recording stopped');
    return { file: st.sinks[0].path, fired: r.leadMs / 1000, durationMs: loopMs };
  } finally {
    const s = await stopHost(h);
    log(`# host: stopped (exit ${s.code ?? 'killed'})`);
  }
}
// The camera pop scene and render (moved from tools/fx-test.mjs, D517 L2). fx: a pop name or <name>-extend.
const BIG_POPS = ['spotlight', 'takeover', 'freeze'];
const CAM_RECT = { h: { x: 20, y: 609, width: 394, height: 374 }, v: { x: 431, y: 21, width: 521, height: 445 } };

/** The camera pop scene: a bright game layer (the worst case for the dim: the largest luminance step), the camera (a
 *  green colour layer, the neon draws around it) and an alert layer that must never change. */
export function camPopProject(canvas, settings) {
  const W = { h: [1920, 1080], v: [1080, 1920] };
  const [w, hgt] = W[canvas];
  const place = (p) => ({ [canvas]: { visible: true, ...p } });
  return {
    version: 1, id: `fxtest-campop-${canvas}`, name: 'fx test camera pop', activeScene: 'fx',
    // the host needs canvas h (the libobs main canvas) even when V is measured
    canvases: [{ id: 'h', width: 1920, height: 1080, fps: settings.render.fps }, ...(canvas === 'v' ? [{ id: 'v', width: w, height: hgt, fps: settings.render.fps }] : [])],
    devices: [], overlays: [], outputs: [],
    scenes: [{ id: 'fx', name: 'FX', layers: [
      { id: 'game', type: 'color', name: 'Game', source: { color: '#d8d8d8' }, placements: place({ x: 0, y: 0, width: w, height: hgt }) },
      { id: 'cam', type: 'color', name: 'Camera', source: { color: '#00ff00' }, placements: place(CAM_RECT[canvas]) },
    ] }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
  };
}

/** Render one camera pop on the host and record it. Returns { file, fired, durationMs }. effects / motion: the values to
 *  pop with (default guards.json rules.campop; the Looks previews pass the user's). signal: kills the host at once. */
export async function renderCamPopOnHost({ fx, canvas, settings, guards, outDir, effects = null, motion = null, log = () => {}, signal = null }) {
  if (typeof outDir !== 'string') throw new Error('renderCamPopOnHost: outDir is required');
  const { launchHost, stopHost } = await import('../../app/host/lib/launch.mjs');
  const { loadIntoHost } = await import('../../app/host/lib/project.mjs');
  mkdirSync(outDir, { recursive: true });
  const r = settings.render;
  const E = effects ?? guards.rules.campop.effects;
  const m = motion ?? guards.rules.campop.motion;
  const durationMs = guards.effects.campop.durationMs;
  const nums = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => typeof v === 'number'));
  const h = await launchHost({ dataDir: mkdtempSync(path.join(outDir, `campop-${fx}-${canvas}-`)), extraArgs: ['--headless', '--test-hooks'], env: { UJWALAM_HEADLESS: '1' } });
  const c = h.client;
  const onAbort = () => { try { h.child.kill(); } catch { /* gone */ } };
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const waitFor = async (fn, ms, what) => {
    const t0 = Date.now();
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(100); }
  };
  try {
    await loadIntoHost(c, camPopProject(canvas, settings));
    await c.call('campop.testDecider', { alive: true }); // no overlay child here
    const base = fx.replace(/-extend$/, '');
    const big = BIG_POPS.includes(base);
    const fxp = { enabled: big ? ['grow', base] : [base], seed: 7,
      neon: { rimPct: E.neon.rimPct, glowPct: E.neon.glowPct, color: parseInt(String(E.neon.color).slice(1), 16) },
      spotlight: { ...nums(E.spotlight), dimLayers: ['game'] }, rim: nums(E.rim), tilt: nums(E.tilt), bounce: nums(E.bounce),
      punch: nums(E.punch), flip: nums(E.flip), squash: nums(E.squash), slide: nums(E.slide),
      takeover: { ...nums(E.takeover), underLayers: ['game'] }, freeze: { ...nums(E.freeze), layers: ['game'] } };
    await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: { fromScale: m.fromScale, steps: m.steps, inMs: m.inMs, outMs: m.outMs, anchor: 'centre' }, fx: fxp });
    await sleep(r.settleMs);
    const rung = { id: 'r', canvas: canvas.toUpperCase(), codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: r.rung[canvas].w, h: r.rung[canvas].h, fps: r.fps, bitrate: 2500, gopSec: 1 };
    await c.call('outputs.configure', { rungs: [rung], audio: { bitrate: 128, sampleRate: 48000 }, sinks: [{ id: 'rec', rung: 'r', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: `fx-campop-${fx}-${canvas}.mkv` } }] });
    await c.call('record.start', {});
    await waitFor(async () => (await c.call('outputs.status')).sinks[0].state === 'live', 5000, 'recording live');
    const t0 = Date.now();
    await sleep(r.leadMs + 1000);
    const fired = (Date.now() - t0) / 1000;
    const res = await c.call('campop.testTrigger', { durationMs, source: base === 'freeze' ? 'campop-freeze-kill' : big ? 'campop-spotlight-kill' : 'test' });
    if (res?.up !== true || (base === 'spotlight' && res.spotlight !== true) || (base === 'takeover' && res.takeover !== true) || (base === 'freeze' && res.freeze !== true) || res.effect !== (big ? 'grow' : base)) throw new Error(`campop.testTrigger: no ${fx} pop`);
    const tp = Date.now();
    if (base === 'rim' || base === 'bounce') { // a choppy voice for the whole pop
      for (let i = 0; Date.now() - tp < durationMs; i++) { await c.call('campop.testVoice', { level: i % 2 ? E.bounce.floor : E.bounce.ceil }); await sleep(150); }
      await c.call('campop.testVoice', { level: null });
    }
    if (fx !== base) { // into the fade-out (the spotlight's last outMs, the neon's shrink), then a plain trigger lengthens the pop
      const fade = base === 'spotlight' ? E.spotlight.outMs : m.outMs;
      await sleep(Math.max(0, durationMs - fade / 2 - (Date.now() - tp)));
      const x = await c.call('campop.testTrigger', { durationMs, source: 'test' });
      if (x?.phase !== 'extend') throw new Error(`campop.testTrigger: the ${fx} extend came too late (${x?.phase})`);
      log(`# host: extended ${Date.now() - tp} ms into the pop`);
    }
    await sleep(Math.max(0, (fx !== base ? 2 * durationMs - m.outMs / 2 : durationMs) + r.tailMs - (Date.now() - tp)));
    const st0 = await c.call('campop.status', {});
    log(`# host: pop drawn over ${st0.ticks} ticks (${st0.busyTicks} busy)`);
    await c.call('record.stop', {});
    const st = await waitFor(async () => { const s = await c.call('outputs.status'); return s.sinks[0].state === 'stopped' && s; }, 8000, 'recording stopped');
    return { file: st.sinks[0].path, fired, durationMs: fx !== base ? 2 * durationMs : durationMs };
  } finally {
    const s = await stopHost(h);
    log(`# host: stopped (exit ${s.code ?? 'killed'})`);
  }
}
