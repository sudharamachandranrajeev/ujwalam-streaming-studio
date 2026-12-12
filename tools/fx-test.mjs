#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// fx test (v1 F4): measure the real flash rate of an effect from rendered-frame luminance and fail above the limit
// (at most 3 flashes per second per canvas, AGENTS.md flash safety). Definition: services/overlay-server/flash-detect.mjs.
//
//   node tools/fx-test.mjs --effect gg --host [--canvas h|v] [--query k=v&..] [--write]   render on the host (libobs +
//                                                 obs-browser), fire once, record, analyse the recording. --query replaces
//                                                 the page query from data/effects/fx-test.json (e.g. color=red for storm)
//   node tools/fx-test.mjs --effect gg --video rec.mkv [--start s] [--duration s] [--fps n] [--canvas h|v] [--write]
//   node tools/fx-test.mjs --effect gg --frames <dir> --fps 30 [--canvas h|v] [--write]   (png/jpg/bmp, sorted by name)
//   npm run fx:test -- --effect gg --host
//   node tools/fx-test.mjs --effect el-ko-pop --host --seed-library <dir>   (D521) element pops: a local imported library
//                                                 (library.json + items/) copied into the host's data folder first
//   node tools/fx-test.mjs --campop <fx> [--canvas h|v] [--write]   fx: one of CAMPOP_FX   (D491 review) a camera pop effect the host
//                                                 draws itself (no page): a camera colour layer over a bright game layer,
//                                                 one pop (the spotlight: a big-moment pop that dims the game layer),
//                                                 recorded and analysed. Written as effect campop-<fx>.
//
// --write stores the result in data/effects/flash-measurements.json (or --measurements <file>) with date, frames and
// fps as evidence; the effect guards load that file at start and refuse an effect measured above the limit.
// --json prints the result as JSON. Exit: 0 pass, 1 above the limit, 2 usage or run error, 3 host render drew nothing.
// Frames are decoded with ffmpeg (FFMPEG / FFPROBE env, else PATH); every child runs with windowsHide. Host mode runs
// the host without a preview (no windows) and with UJWALAM_HEADLESS=1. Nothing about the input but its file name is kept.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createFlashAnalyser, DEFINITION } from '../services/overlay-server/flash-detect.mjs';
import { loadGuardConfig, saveFlashMeasurement } from '../services/overlay-server/guards.mjs';
// D517 L1 review: the host render lives in services/looks (the installed app's previews use it too)
import { GUARDS_FILE, SETTINGS_FILE, camPopProject, fxProject, loadSettings, renderCamPopOnHost as renderCamPopOnHostIn, renderOnHost as renderOnHostIn } from '../services/looks/host-render.mjs';
export { GUARDS_FILE, SETTINGS_FILE, fxProject, loadSettings };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const renderOnHost = (o) => renderOnHostIn({ outDir: path.join(REPO, 'out', 'fx-test'), ...o });
export const MEASUREMENTS_FILE = path.join(REPO, 'data', 'effects', 'flash-measurements.json');
const FFMPEG = () => process.env.FFMPEG || 'ffmpeg';
const FFPROBE = () => process.env.FFPROBE || 'ffprobe';
const IMAGE = /\.(png|jpe?g|bmp)$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/** Frame rate of the first video stream (ffprobe), or null. */
export function probeFps(file) {
  const r = spawnSync(FFPROBE(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate,r_frame_rate', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  try {
    const s = JSON.parse(r.stdout).streams?.[0] ?? {};
    for (const k of ['avg_frame_rate', 'r_frame_rate']) {
      const [a, b] = String(s[k] ?? '').split('/').map(Number);
      const f = b ? a / b : a;
      if (f > 0 && f <= 1000) return f;
    }
  } catch { /* fall through */ }
  return null;
}

const scaleFilter = ({ width, height }) => `scale=${width}:${height}:flags=area,format=rgb24`;

/** Decode a video to rgb24 frames of `sample` size and run them through the analyser. Also measures how much was drawn
 *  (share of pixels that differ from the first frame by more than 24 levels, peak over frames). */
export function analyseVideo(file, { sample, fps, start, duration, drawnLevel = 24 } = {}) {
  if (!existsSync(file)) return Promise.reject(new Error(`no such video: ${path.basename(file)}`));
  const rate = fps ?? probeFps(file);
  if (!rate) return Promise.reject(new Error('frame rate unknown: pass --fps'));
  const an = createFlashAnalyser({ width: sample.width, height: sample.height, fps: rate });
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (start) args.push('-ss', String(start));
  args.push('-i', file);
  if (duration) args.push('-t', String(duration));
  args.push('-an', '-sn', '-vf', scaleFilter(sample), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let pending = Buffer.alloc(0);
    let first = null;
    let drawnPeak = 0;
    const err = [];
    const onFrame = (f) => {
      if (!first) first = Buffer.from(f);
      else drawnPeak = Math.max(drawnPeak, changedShare(first, f, drawnLevel));
      an.push(f);
    };
    child.stdout.on('data', (d) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d;
      let off = 0;
      while (pending.length - off >= an.frameBytes) { onFrame(pending.subarray(off, off + an.frameBytes)); off += an.frameBytes; }
      pending = pending.subarray(off);
    });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => reject(new Error(`ffmpeg not runnable: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString().trim().split('\n').pop()}`));
      if (!an.frames) return reject(new Error('no frames decoded'));
      resolve({ ...an.result(), drawnPeak });
    });
  });
}

/** Image frames in a folder (sorted by name), each scaled to `sample`, at `fps`. */
export function analyseFrames(dir, { sample, fps, drawnLevel = 24 }) {
  if (!(fps > 0)) throw new RangeError('--frames needs --fps');
  const files = readdirSync(dir).filter((f) => IMAGE.test(f)).sort();
  if (!files.length) throw new Error('no png/jpg/bmp frames in the folder');
  const an = createFlashAnalyser({ width: sample.width, height: sample.height, fps });
  let first = null;
  let drawnPeak = 0;
  for (const f of files) {
    const r = spawnSync(FFMPEG(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', path.join(dir, f), '-frames:v', '1', '-vf', scaleFilter(sample), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: 16 << 20, windowsHide: true });
    if (r.error) throw new Error(`ffmpeg not runnable: ${r.error.message}`);
    if (r.status !== 0 || r.stdout.length < an.frameBytes) throw new Error(`could not decode frame ${f}`);
    const fr = r.stdout.subarray(0, an.frameBytes);
    if (!first) first = Buffer.from(fr); else drawnPeak = Math.max(drawnPeak, changedShare(first, fr, drawnLevel));
    an.push(fr);
  }
  return { ...an.result(), drawnPeak };
}

function changedShare(a, b, level) {
  let c = 0;
  const n = a.length / 3;
  for (let i = 0; i < a.length; i += 3) {
    if (Math.abs(a[i] - b[i]) > level || Math.abs(a[i + 1] - b[i + 1]) > level || Math.abs(a[i + 2] - b[i + 2]) > level) c++;
  }
  return c / n;
}

// D491 review: the camera pop effects that change brightness, measured as drawn by the host (app/host/src/campop.h).
// D491 c: rim (the glow follows a choppy test voice, loud and quiet every 150 ms: the worst case), tilt (the sheen),
// takeover (V; on H it is a plain grow) and <fx>-extend: a second trigger lands in the effect's fade-out, so it fades
// back in (the extend review fix).
// D491 d: freeze (the game layer's frame freezes and zooms on a kill chain; on this still colour game layer the frozen
// frame equals the live one, so the measurement covers the zoom and the crossfade only, not a moving game).
export const CAMPOP_FX = Object.freeze(['neon', 'spotlight', 'rim', 'tilt', 'takeover', 'freeze', 'neon-extend', 'spotlight-extend']);
// the camera pop scene and its host render moved to services/looks/host-render.mjs (D517 L2: the Looks previews use them)
export { camPopProject };
const renderCamPopOnHost = (o) => renderCamPopOnHostIn({ ...o, outDir: path.join(REPO, 'out', 'fx-test') });

/** Run one fx test. opts: { effect, canvas, host?, video?, frames?, fps?, start?, duration?, settings?, guardsFile? }. */
export async function runFxTest(opts) {
  const guards = loadGuardConfig(opts.guardsFile ?? GUARDS_FILE);
  const settings = opts.settings ?? loadSettings();
  const canvas = opts.canvas ?? 'h';
  if (opts.campop !== undefined) {
    if (!CAMPOP_FX.includes(opts.campop)) throw new RangeError(`--campop: ${CAMPOP_FX.join(' or ')}`);
    if (!['h', 'v'].includes(canvas)) throw new RangeError('canvas must be h or v');
    const rec = await renderCamPopOnHost({ fx: opts.campop, canvas, settings, guards, log: opts.log ?? (() => {}) });
    const lead = settings.render.leadMs / 1000;
    const res = await analyseVideo(rec.file, { sample: settings.sample[canvas], start: Math.max(0.2, rec.fired - lead), duration: lead + (rec.durationMs + settings.render.tailMs) / 1000 });
    const r = { effect: `campop-${opts.campop}`, canvas, method: 'host', input: path.basename(rec.file), ...res };
    return { ...r, noRender: res.drawnPeak < settings.sample.drawnThreshold };
  }
  if (!guards.effects[opts.effect]) throw new RangeError(`unknown effect ${String(opts.effect).slice(0, 32)} (data/effects/guards.json)`);
  if (!['h', 'v'].includes(canvas)) throw new RangeError('canvas must be h or v');
  const sample = settings.sample[canvas];
  const log = opts.log ?? (() => {});
  let res, method, input;
  if (opts.host) {
    if (opts.query !== undefined) {
      if (!/^[A-Za-z0-9_.=&,-]{0,200}$/.test(opts.query)) throw new RangeError('--query: letters, digits and _ . = & , - only');
      settings.pages[opts.effect] = { ...settings.pages[opts.effect], query: opts.query };
    }
    const rec = await renderOnHost({ effect: opts.effect, canvas, settings, guards, log, seedLibrary: opts.seedLibrary ?? null });
    const lead = settings.render.leadMs / 1000;
    res = await analyseVideo(rec.file, { sample, start: Math.max(0.2, rec.fired - lead), duration: lead + (rec.durationMs + settings.render.tailMs) / 1000 });
    method = 'host'; input = path.basename(rec.file);
    const q = settings.pages[opts.effect].query;
    if (q) input += `?${q}`;
    if (res.drawnPeak < settings.sample.drawnThreshold) return { effect: opts.effect, canvas, method, input, ...res, noRender: true };
  } else if (opts.video) {
    res = await analyseVideo(opts.video, { sample, fps: opts.fps, start: opts.start, duration: opts.duration });
    method = 'video'; input = path.basename(opts.video);
  } else if (opts.frames) {
    res = analyseFrames(opts.frames, { sample, fps: opts.fps });
    method = 'frames'; input = path.basename(path.resolve(opts.frames));
  } else throw new RangeError('one of --host, --video or --frames is required');
  return { effect: opts.effect, canvas, method, input, ...res, noRender: false };
}

/** The record persisted per effect and canvas (numbers and the input's base name only). */
export function measurementRecord(r, date = new Date().toISOString().slice(0, 10)) {
  return {
    flashesPerSecond: r.peakFlashesPerSecond,
    pass: r.pass,
    limit: r.limit,
    maxTransitionsInWindow: r.maxTransitionsInWindow,
    worstWindowStartSec: r.worstWindowStartSec === null ? null : Math.round(r.worstWindowStartSec * 1000) / 1000,
    worstRegion: r.worstRegion,
    worstKind: r.worstKind,
    generalPeak: r.generalPeak,
    redPeak: r.redPeak,
    frames: r.frames,
    fps: Math.round(r.fps * 1000) / 1000,
    durationSec: Math.round(r.durationSec * 1000) / 1000,
    regions: r.regions,
    drawnPeak: Math.round(r.drawnPeak * 10000) / 10000,
    method: r.method,
    input: r.input,
    date,
    definition: r.definition,
    tool: 'tools/fx-test.mjs',
    status: 'measured',
  };
}

async function main(argv) {
  let a;
  try {
    ({ values: a } = parseArgs({ args: argv, options: {
      effect: { type: 'string' }, canvas: { type: 'string', default: 'h' }, host: { type: 'boolean' }, video: { type: 'string' }, frames: { type: 'string' },
      query: { type: 'string' }, fps: { type: 'string' }, start: { type: 'string' }, duration: { type: 'string' }, write: { type: 'boolean' }, measurements: { type: 'string' },
      json: { type: 'boolean' }, help: { type: 'boolean' }, campop: { type: 'string' }, 'seed-library': { type: 'string' },
    } }));
  } catch (e) { console.error(`fx test: ${e.message}`); return 2; }
  if (a.help || (!a.effect && !a.campop)) { console.error('usage: node tools/fx-test.mjs --effect <name> (--host [--query k=v] | --video <file> | --frames <dir> --fps <n>) | --campop <' + CAMPOP_FX.join('|') + '> [--canvas h|v] [--start s] [--duration s] [--write] [--measurements <file>] [--json]'); return a.help ? 0 : 2; }
  const n = (v) => (v === undefined ? undefined : Number(v));
  let r;
  try {
    r = await runFxTest({ seedLibrary: a['seed-library'] ? path.resolve(a['seed-library']) : null, effect: a.effect, campop: a.campop, canvas: a.canvas, host: a.host, query: a.query, video: a.video, frames: a.frames, fps: n(a.fps), start: n(a.start), duration: n(a.duration), log: (s) => console.error(s) });
  } catch (e) { console.error(`fx test: ${e.message}`); return 2; }
  if (a.json) console.log(JSON.stringify(r, null, 2));
  if (r.noRender) {
    console.log(`fx test ${r.effect} ${r.canvas}: NO RENDER (peak drawn ${(r.drawnPeak * 100).toFixed(2)} % of pixels); nothing written`);
    return 3;
  }
  console.log(`fx test ${r.effect} ${r.canvas}: ${r.pass ? 'PASS' : 'FAIL'} peak ${r.peakFlashesPerSecond} flashes/s (limit ${r.limit}; ${r.maxTransitionsInWindow} transitions in the worst 1 s window, ${r.worstKind ?? 'none'}, region ${r.worstRegion}) over ${r.frames} frames at ${r.fps.toFixed(2)} fps (${DEFINITION.id})`);
  if (a.write) {
    const file = a.measurements ? path.resolve(a.measurements) : MEASUREMENTS_FILE;
    saveFlashMeasurement(file, { effect: r.effect, canvas: r.canvas, record: measurementRecord(r), definition: DEFINITION.id });
    console.log(`fx test: written to ${path.relative(REPO, file) || file}`);
  }
  return r.pass ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
