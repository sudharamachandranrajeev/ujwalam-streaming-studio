// SPDX-License-Identifier: GPL-3.0-or-later
// Look previews (D517, L0): a preview card plays a short loop of the real look. Loops are made one job at a time at low
// priority by the existing renderers and cached in <dataDir>/looks/previews/<key>/ (frame-01.png ...; never in the
// repo), keyed by item + its params (the override hash), so Settings opens instantly and only a changed card renders.
// A loop is a few small PNG frames the card cycles (the studio has no video player module; frames also keep alpha).
//   kind "file":   a stinger .webm, an imported element or any picture/video: frames read with ffmpeg
//   kind "host-fx": a live game effect drawn by the host (tools/fx-test.mjs renderOnHost: headless libobs + the
//                   effect page, fired once, recorded), then frames read from the recording
// Never on air: before each job isOnAir() is asked (fail closed: unknown = on air); while on air the job waits and the
// card says the preview is made after the stream. Self-healing: a failed or stuck job (no result within stuckMs) is
// tried once more, then the card shows a plain message. Each job is a task in the task manager (kind "preview").
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FRAME_FPS = 5;
export const MAX_FRAMES = 15;
export const FRAME_WIDTH = 240;
export const STUCK_MS = 4 * 60_000;
export const LIVE_POLL_MS = 30_000;
export const RETRIES = 1;
const KEY = /^[0-9a-f]{16}$/;
export const PREVIEW_TEXT = Object.freeze({
  queued: 'The preview is in line to be made.',
  rendering: 'Making the preview...',
  'after-stream': 'The preview is made after the stream.',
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
export function runFfmpeg(ffmpeg, args, { spawnFn = spawn, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnFn(ffmpeg, args, { windowsHide: true, stdio: 'ignore' }); } catch { resolve(-1); return; }
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.on('error', () => { clearTimeout(t); resolve(-1); });
    child.on('close', (code) => { clearTimeout(t); resolve(code ?? -1); });
  });
}

/** The renderers. ffmpeg: the exe (FFMPEG env, else on PATH). renderOnHost: tools/fx-test.mjs's (loaded when used). */
export function defaultRenderers({ ffmpeg = process.env.FFMPEG || 'ffmpeg', renderOnHost = null } = {}) {
  const frames = async (src, tmp, opts) => {
    const code = await runFfmpeg(ffmpeg, frameArgs(src, path.join(tmp, 'frame-%02d.png'), opts));
    if (code !== 0) throw new Error('ffmpeg could not read the file');
  };
  return {
    file: async (job, tmp) => {
      if (!job.source || !existsSync(job.source)) throw new Error('the file is missing');
      await frames(job.source, tmp, { durationSec: 3 });
    },
    'host-fx': async (job, tmp) => {
      const fx = await import('../../tools/fx-test.mjs');
      const settings = fx.loadSettings();
      const guards = JSON.parse(readFileSync(fx.GUARDS_FILE, 'utf8'));
      const r = await (renderOnHost ?? fx.renderOnHost)({ effect: job.effect, canvas: 'h', settings, guards });
      try { await frames(r.file, tmp, { startSec: Math.max(0, r.fired - 0.2), durationSec: Math.min(3, r.durationMs / 1000 + 0.4) }); }
      finally { try { rmSync(r.file, { force: true }); } catch { /* left in out/ (gitignored) */ } }
    },
  };
}

/** opts: { dataDir, isOnAir: async () => bool, tasks (createTasks), renderers, now, stuckMs, livePollMs, sleep } */
export function createPreviewQueue({ dataDir, isOnAir, tasks = null, renderers = defaultRenderers(), stuckMs = STUCK_MS, livePollMs = LIVE_POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const dir = previewsDir(dataDir);
  const jobs = new Map(); // key -> { job, state, attempts, note }
  const line = [];
  let running = false;

  function status(key) {
    const loop = cachedLoop(dir, key);
    const j = jobs.get(key);
    if (j && j.state !== 'ready') return { state: j.state, text: PREVIEW_TEXT[j.state], ...(loop ? { loop } : {}) };
    return loop ? { state: 'ready', loop } : { state: 'none', text: PREVIEW_TEXT.none };
  }

  /** Asks for a preview. job: { key, kind, name, source?, effect? }. -> status. */
  function request(job) {
    if (!KEY.test(job?.key) || !renderers[job.kind]) return { state: 'failed', text: PREVIEW_TEXT.failed };
    if (cachedLoop(dir, job.key)) return status(job.key);
    const cur = jobs.get(job.key);
    if (cur && cur.state !== 'failed') return status(job.key);
    jobs.set(job.key, { job, state: 'queued', attempts: 0 });
    line.push(job.key);
    void pump();
    return status(job.key);
  }

  async function one(rec) {
    const tmp = path.join(dir, `${rec.job.key}.part`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    let timer;
    const stuck = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('stuck')), stuckMs); });
    try {
      await Promise.race([renderers[rec.job.kind](rec.job, tmp), stuck]);
      if (!readdirSync(tmp).some((f) => /^frame-\d{2}\.png$/.test(f))) throw new Error('no frames');
      writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ fps: FRAME_FPS, kind: rec.job.kind, made: new Date().toISOString() }));
      const final = path.join(dir, rec.job.key);
      rmSync(final, { recursive: true, force: true });
      renameSync(tmp, final);
    } finally { clearTimeout(timer); rmSync(tmp, { recursive: true, force: true }); }
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (line.length) {
        const key = line[0];
        const rec = jobs.get(key);
        let live = true;
        try { live = (await isOnAir()) !== false; } catch { live = true; }
        if (live) { rec.state = 'after-stream'; await sleep(livePollMs); continue; } // never on air: wait, then ask again
        line.shift();
        rec.state = 'rendering';
        rec.attempts += 1;
        const task = tasks?.start({ title: `Preview: ${String(rec.job.name ?? 'look').slice(0, 80)}`, kind: 'preview', total: null, stage: null });
        try {
          await one(rec);
          rec.state = 'ready';
          task?.done('Preview ready');
        } catch {
          if (rec.attempts <= RETRIES) { rec.state = 'queued'; line.push(key); task?.fail('Did not finish; trying once more'); }
          else { rec.state = 'failed'; task?.fail('The preview could not be made'); }
        }
      }
    } finally { running = false; }
  }

  return { request, status, idle: () => !running && !line.length, dir };
}
