// SPDX-License-Identifier: GPL-3.0-or-later
// Look previews (D517, L0): a preview card plays a short loop of the real look. Loops are made one job at a time at low
// priority by the existing renderers and cached in <dataDir>/looks/previews/<key>/ (frame-01.png ...; never in the
// repo), keyed by item + its params (the override hash), so Settings opens instantly and only a changed card renders.
// A loop is a few small PNG frames the card cycles (the studio has no video player module; frames also keep alpha).
//   kind "file":   a stinger .webm, an imported element or any picture/video: frames read with ffmpeg
//   kind "transition": a scene transition (L1) drawn on the CPU from two test cards with the engine's formulas
//                   (transition-render.mjs) in a worker thread; never starts a host, so it is not an engine renderer.
//   kind "host-fx": a live game effect drawn by the host (services/looks/host-render.mjs renderOnHost: headless libobs + the
//                   effect page, fired once, recorded), then frames read from the recording. It draws the look as it
//                   ships (the user's changes are not passed in yet, so its key holds no params; L2). A second host is
//                   never started while the studio's engine runs (a headless NVENC host beside the studio's reset the GPU
//                   on 2026-11-12): the job waits and the card says so.
//   kind "host-livefx" (L2): a live game effect with the user's values and look: the page ujwalam-live-fx plays the cues
//                   in a loop (host-render.mjs renderLiveFxOnHost); kind "host-campop" (L2): one camera pop with the user's
//                   values on a test camera (renderCamPopOnHost). Both start a host of their own: the same rules as host-fx.
//   kind "host-page" (L3): an overlay page that loops itself from its query (renderPageOnHost): the same rules.
// Never on air: before each job isOnAir() is asked (fail closed: unknown = on air); while on air the job waits and the
// card says the preview is made after the stream. Self-healing: a failed or stuck job (no result within stuckMs) is
// stopped (its renderer gets an AbortSignal and kills its child; the queue waits for it to end, so only one heavy job
// ever runs), tried once more, then the card shows a plain message. Each job is a task in the task manager (kind "preview").
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FRAME_FPS = 5;
export const TRANSITION_FPS = 10; // transition-render.mjs PREVIEW_FPS
export const MAX_FRAMES = 15;
export const FRAME_WIDTH = 240;
export const STUCK_MS = 4 * 60_000;
export const LIVE_POLL_MS = 30_000;
export const RETRIES = 1;
export const GRACE_MS = 60_000; // a stopped renderer gets this long to end before the queue gives up on it
const KEY = /^[0-9a-f]{16}$/;
export const PREVIEW_TEXT = Object.freeze({
  queued: 'The preview is in line to be made.',
  rendering: 'Making the preview...',
  'after-stream': 'The preview is made after the stream.',
  'engine-busy': "The preview is made when the studio's engine is free.",
  failed: 'The preview could not be made. The look itself still works.',
  none: 'No preview yet.',
});

const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
/** The cache key of a look as it would play: category, item, what it is drawn from and its params. */
export function previewKey({ category, id, kind, source = null, effect = null, params = {} }) {
  return createHash('sha256').update(JSON.stringify(stable({ category, id, kind, source, effect, params }))).digest('hex').slice(0, 16);
}

export const previewsDir = (dataDir) => path.join(dataDir, 'looks', 'previews');

/** The cached loop of a key: { frames: [abs paths], fps } or null. */
export function cachedLoop(dir, key) {
  if (!KEY.test(key)) return null;
  const d = path.join(dir, key);
  try {
    const meta = JSON.parse(readFileSync(path.join(d, 'meta.json'), 'utf8'));
    const frames = readdirSync(d).filter((f) => /^frame-\d{2}\.png$/.test(f)).sort().map((f) => path.join(d, f));
    return frames.length ? { frames, fps: Number(meta.fps) || FRAME_FPS } : null;
  } catch { return null; }
}

/** ffmpeg argv that reads up to MAX_FRAMES small PNG frames from a picture or video. */
export function frameArgs(src, outPattern, { startSec = null, durationSec = null } = {}) {
  const vp9 = /\.webm$/i.test(src) ? ['-c:v', 'libvpx-vp9'] : []; // VP9 alpha is only read by libvpx
  return ['-v', 'error', '-y', ...(startSec !== null ? ['-ss', String(startSec)] : []), '-protocol_whitelist', 'file', ...vp9, '-i', src,
    ...(durationSec !== null ? ['-t', String(durationSec)] : []), '-vf', `fps=${FRAME_FPS},scale=${FRAME_WIDTH}:-2:flags=bicubic`,
    '-frames:v', String(MAX_FRAMES), '-threads', '2', '-an', outPattern];
}

/** Runs ffmpeg hidden, at below-normal priority. Resolves the exit code (or -1 when it could not start). */
export function runFfmpeg(ffmpeg, args, { spawnFn = spawn, timeoutMs = 120_000, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(-1); return; }
    let child;
    try { child = spawnFn(ffmpeg, args, { windowsHide: true, stdio: 'ignore' }); } catch { resolve(-1); return; }
    if (child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    const kill = () => { try { child.kill(); } catch { /* gone */ } };
    const t = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    const end = (code) => { clearTimeout(t); signal?.removeEventListener('abort', kill); resolve(code); };
    child.on('error', () => end(-1));
    child.on('close', (code) => end(code ?? -1));
  });
}

/** The renderers: async (job, tmp, { signal }) that write frame-NN.png into tmp and stop their child when signal aborts.
 *  ffmpeg: the exe (FFMPEG env, else on PATH). renderOnHost: services/looks/host-render.mjs's (loaded when used). */
export function defaultRenderers({ ffmpeg = process.env.FFMPEG || 'ffmpeg', renderOnHost = null, renderers = null } = {}) {
  const frames = async (src, tmp, opts, signal) => {
    const code = await runFfmpeg(ffmpeg, frameArgs(src, path.join(tmp, 'frame-%02d.png'), opts), { signal });
    if (code !== 0) throw new Error('ffmpeg could not read the file');
  };
  return {
    // job.spec: the transition as it plays; job.canvas 'h' | 'v'; job.lumaFile: the wipe picture (absolute) or null
    transition: (job, tmp, { signal = null } = {}) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('stopped')); return; }
      const w = new Worker(new URL('./transition-render-worker.mjs', import.meta.url), { workerData: { spec: job.spec, canvas: job.canvas, lumaFile: job.lumaFile ?? null, outDir: tmp },
        resourceLimits: { maxOldGenerationSizeMb: 128 } }); // small test cards: a runaway render stops, never the studio
      const stop = () => { void w.terminate(); };
      signal?.addEventListener('abort', stop, { once: true });
      const end = (fn) => { signal?.removeEventListener('abort', stop); fn(); };
      w.once('message', (m) => end(() => (m?.ok ? resolve({ fps: TRANSITION_FPS }) : reject(new Error(m?.error ?? 'not drawn')))));
      w.once('error', (e) => end(() => reject(e)));
      w.once('exit', (code) => end(() => (code === 0 ? resolve({ fps: TRANSITION_FPS }) : reject(new Error('stopped')))));
    }),
    file: async (job, tmp, { signal = null } = {}) => {
      if (!job.source || !existsSync(job.source)) throw new Error('the file is missing');
      await frames(job.source, tmp, { durationSec: 3 }, signal);
    },
    'host-fx': async (job, tmp, { signal = null } = {}) => {
      const fx = await import('./host-render.mjs');
      const settings = fx.loadSettings();
      const guards = JSON.parse(readFileSync(fx.GUARDS_FILE, 'utf8'));
      // the host's own data and recording go under the job's temporary folder (in the user's data folder)
      const outDir = path.join(tmp, 'host');
      const r = await (renderOnHost ?? fx.renderOnHost)({ effect: job.effect, canvas: 'h', settings, guards, signal, outDir });
      try { await frames(r.file, tmp, { startSec: Math.max(0, r.fired - 0.2), durationSec: Math.min(3, r.durationMs / 1000 + 0.4) }, signal); }
      finally { try { rmSync(outDir, { recursive: true, force: true }); } catch { /* removed with the job's folder */ } }
    },
    // D517 L2: a live game effect with the user's values and look (job.cues: the page's cues), played in a loop by the page
    'host-livefx': async (job, tmp, { signal = null } = {}) => {
      const fx = await import('./host-render.mjs');
      const settings = fx.loadSettings();
      const guards = JSON.parse(readFileSync(fx.GUARDS_FILE, 'utf8'));
      const outDir = path.join(tmp, 'host');
      const r = await (renderers?.liveFx ?? fx.renderLiveFxOnHost)({ cues: job.cues, everyMs: job.everyMs, canvas: 'h', settings, guards, signal, outDir });
      try { await frames(r.file, tmp, { startSec: r.fired, durationSec: Math.min(3, r.durationMs / 1000) }, signal); }
      finally { try { rmSync(outDir, { recursive: true, force: true }); } catch { /* removed with the job's folder */ } }
    },
    // D517 L2: one camera pop with the user's values (job.fx, job.effects, job.motion) on a test camera
    'host-campop': async (job, tmp, { signal = null } = {}) => {
      const fx = await import('./host-render.mjs');
      const settings = fx.loadSettings();
      const guards = JSON.parse(readFileSync(fx.GUARDS_FILE, 'utf8'));
      const outDir = path.join(tmp, 'host');
      const r = await (renderers?.camPop ?? fx.renderCamPopOnHost)({ fx: job.fx, canvas: job.canvas ?? 'h', effects: job.effects, motion: job.motion, settings, guards, signal, outDir });
      try { await frames(r.file, tmp, { startSec: Math.max(0, r.fired - 0.2), durationSec: Math.min(3, r.durationMs / 1000 + 0.4) }, signal); }
      finally { try { rmSync(outDir, { recursive: true, force: true }); } catch { /* removed with the job's folder */ } }
    },
    // D517 L3: an overlay page that loops itself from its query (job.rel, job.query, job.loopMs): chat storms and charge,
    // the alert box, the chat spotlight
    'host-page': async (job, tmp, { signal = null } = {}) => {
      const fx = await import('./host-render.mjs');
      const settings = fx.loadSettings();
      const guards = JSON.parse(readFileSync(fx.GUARDS_FILE, 'utf8'));
      const outDir = path.join(tmp, 'host');
      const r = await (renderers?.page ?? fx.renderPageOnHost)({ rel: job.rel, query: job.query, loopMs: job.loopMs, canvas: 'h', settings, guards, signal, outDir });
      try { await frames(r.file, tmp, { startSec: r.fired, durationSec: Math.min(3, r.durationMs / 1000) }, signal); }
      finally { try { rmSync(outDir, { recursive: true, force: true }); } catch { /* removed with the job's folder */ } }
    },
    // D517 L5: a reel look drawn by the clip renderer (services/clip/looks_preview.py: the reel's own ASS name and
    // caption code and its transition sets on two test cards, ffmpeg on the CPU). job.python: the clip worker's Python;
    // job.look: { kind, id, params }. Never starts a host, so it is not an engine renderer.
    clip: async (job, tmp, { signal = null } = {}) => {
      if (!job.python) throw new Error('the clip maker is missing');
      const script = fileURLToPath(new URL('../clip/looks_preview.py', import.meta.url));
      const args = ['-I', script, '--kind', job.look.kind, '--id', job.look.id, '--params', JSON.stringify(job.look.params ?? {}), '--out', tmp, '--ffmpeg', ffmpeg,
        '--fps', String(FRAME_FPS * 2), '--frames', String(MAX_FRAMES), '--width', String(FRAME_WIDTH)];
      const code = await (renderers?.run ?? runFfmpeg)(job.python, args, { signal, timeoutMs: 90_000 });
      if (code !== 0) throw new Error('the clip renderer could not draw it');
      return { fps: FRAME_FPS * 2 };
    },
  };
}
/** Renderers that start a host of their own (and so wait while the studio's engine runs). */
export const ENGINE_RENDERERS = Object.freeze(['host-fx', 'host-livefx', 'host-campop', 'host-page']);

/** opts: { dataDir, isOnAir: async () => bool, engineBusy: async () => bool (a host-fx job waits while true; unknown =
 *  busy), tasks (createTasks), renderers, stuckMs, livePollMs, sleep } */
export function createPreviewQueue({ dataDir, isOnAir, engineBusy = async () => true, tasks = null, renderers = defaultRenderers(), stuckMs = STUCK_MS,
  // the wait poll never keeps the process alive on its own (a job waiting for the engine or for the stream to end)
  graceMs = GRACE_MS, livePollMs = LIVE_POLL_MS, sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); }) }) {
  const dir = previewsDir(dataDir);
  const jobs = new Map(); // key -> { job, state, attempts }
  const line = [];
  let running = false;

  function status(key) {
    const loop = cachedLoop(dir, key);
    const j = jobs.get(key);
    if (j && j.state !== 'ready') return { state: j.state, text: PREVIEW_TEXT[j.state], ...(loop ? { loop } : {}) };
    return loop ? { state: 'ready', loop } : { state: 'none', text: PREVIEW_TEXT.none };
  }

  /** Asks for a preview. job: { key, kind, name, slot?, source?, effect? }. slot: the card it is for (a page item); a
   *  newer ask for the same slot drops the older one that still waits (its values are no longer current). -> status. */
  function request(job) {
    if (!KEY.test(job?.key) || !renderers[job.kind]) return { state: 'failed', text: PREVIEW_TEXT.failed };
    if (typeof job.slot === 'string') {
      for (let i = line.length - 1; i >= 0; i -= 1) {
        const old = jobs.get(line[i]);
        if (line[i] !== job.key && old?.job.slot === job.slot && old.state !== 'rendering') { jobs.delete(line[i]); line.splice(i, 1); }
      }
    }
    if (cachedLoop(dir, job.key)) return status(job.key);
    const cur = jobs.get(job.key);
    if (cur && cur.state !== 'failed') return status(job.key);
    jobs.set(job.key, { job, state: 'queued', attempts: 0 });
    line.push(job.key);
    void pump();
    return status(job.key);
  }

  /** One render. A stuck renderer is aborted and waited for (its child killed) before tmp is removed or a retry starts.
   *  One that does not end within graceMs after the stop throws 'hung': no retry then (it may still hold the GPU). */
  async function one(rec) {
    const tmp = path.join(dir, `${rec.job.key}.part`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), stuckMs);
    try {
      let made = null; // a renderer may answer { fps } (its own frame rate)
      const work = Promise.resolve().then(() => renderers[rec.job.kind](rec.job, tmp, { signal: stop.signal })).then((r) => { made = r; });
      const stopped = new Promise((r) => stop.signal.addEventListener('abort', r, { once: true }));
      const first = await Promise.race([work.then(() => 'done', () => 'done'), stopped.then(() => 'stopped')]);
      if (first === 'stopped') {
        let grace;
        const ended = await Promise.race([work.then(() => true, () => true), new Promise((r) => { grace = setTimeout(() => r(false), graceMs); })]);
        clearTimeout(grace);
        throw new Error(ended ? 'stuck' : 'hung');
      }
      await work;
      if (!readdirSync(tmp).some((f) => /^frame-\d{2}\.png$/.test(f))) throw new Error('no frames');
      writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ fps: Number(made?.fps) > 0 ? Number(made.fps) : FRAME_FPS, kind: rec.job.kind, made: new Date().toISOString() }));
      const final = path.join(dir, rec.job.key);
      rmSync(final, { recursive: true, force: true });
      renameSync(tmp, final);
    } finally { clearTimeout(timer); rmSync(tmp, { recursive: true, force: true }); }
  }

  const yes = async (fn) => { try { return (await fn()) !== false; } catch { return true; } }; // unknown = yes (fail closed)

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (line.length) {
        if (await yes(isOnAir)) { // never on air: every job waits, then ask again
          for (const k of line) jobs.get(k).state = 'after-stream';
          await sleep(livePollMs);
          continue;
        }
        // a job that needs a host of its own waits while the studio's engine runs; the others go first
        let at = -1;
        for (let i = 0; i < line.length && at < 0; i += 1) {
          const rec = jobs.get(line[i]);
          if (!ENGINE_RENDERERS.includes(rec.job.kind) || !(await yes(engineBusy))) at = i;
          else rec.state = 'engine-busy';
        }
        for (const k of line) { const r = jobs.get(k); if (r.state === 'after-stream') r.state = 'queued'; }
        if (at < 0) { await sleep(livePollMs); continue; }
        const [key] = line.splice(at, 1);
        const rec = jobs.get(key);
        rec.state = 'rendering';
        rec.attempts += 1;
        const task = tasks?.start({ title: `Preview: ${String(rec.job.name ?? 'look').slice(0, 80)}`, kind: 'preview', total: null, stage: null });
        try {
          await one(rec);
          rec.state = 'ready';
          task?.done('Preview ready');
        } catch (e) {
          if (rec.attempts <= RETRIES && e?.message !== 'hung') { rec.state = 'queued'; line.push(key); task?.fail('Did not finish; trying once more'); }
          else { rec.state = 'failed'; task?.fail('The preview could not be made'); }
        }
      }
    } finally { running = false; }
  }

  return { request, status, idle: () => !running && !line.length, waiting: () => line.length, dir };
}