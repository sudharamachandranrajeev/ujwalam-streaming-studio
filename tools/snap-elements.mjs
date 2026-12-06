#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// D490: render the 3D element library of kill snaps (data/posting/snap-elements.json) with the portable Blender,
// offline only. Each recipe -> Blender frames (services/clip/blender/snapfx.py, killfx.py or title3d.py) -> WebM VP9
// with alpha (ffmpeg, CPU, -threads 2) -> its flash count (services/overlay-server/flash-detect.mjs, over black) ->
// one entry in <out>/manifest.json (id, theme, tags, duration, place, safe band check input, flashes, render time).
//
//   node tools/snap-elements.mjs [--only REGEX] [--out DIR] [--force] [--dry] [--manifest-only]
// --manifest-only: copy changed recipe metadata (place, slot, needs, tags) into the manifest, no render.
//
// Rules: never while live (tools/live-check.mjs runs before every Blender job; LIVE or unknown stops the run), one
// Blender job at a time, below-normal priority, Blender -t threads from the data (4), no console window. Brand
// elements ({brand}, {initials}) take the text from data/profile.local.json (brand.wordmark) and are written only to
// the local output folder (default data/posting/local/snap-elements, gitignored); without a profile they are skipped.
// Nothing is downloaded or installed. The frames are deleted after the encode.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBlender, modelsDirFor } from '../services/common/blender.mjs';
import { createFlashAnalyser, DEFINITION } from '../services/overlay-server/flash-detect.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RECIPES_FILE = path.join(REPO, 'data', 'posting', 'snap-elements.json');
export const DEFAULT_OUT = path.join(REPO, 'data', 'posting', 'local', 'snap-elements');
const BLENDER_DIR = path.join(REPO, 'services', 'clip', 'blender');
const SCRIPT = { snapfx: 'snapfx.py', killfx: 'killfx.py', title3d: 'title3d.py' };
const FFMPEG = () => process.env.FFMPEG || 'ffmpeg';
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** '#RRGGBB' -> linear RGB (sRGB transfer undone), as Blender's colour inputs want. */
export function linear(hex) {
  const h = String(hex).replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new RangeError(`bad colour ${String(hex).slice(0, 12)}`);
  return [0, 2, 4].map((i) => { const c = parseInt(h.slice(i, i + 2), 16) / 255; return Math.round((c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * 1e5) / 1e5; });
}
/** Every '#RRGGBB' string in a value (deep) -> linear RGB. */
export function linearDeep(v) {
  if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) return linear(v);
  if (Array.isArray(v)) return v.map(linearDeep);
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, linearDeep(x)]));
  return v;
}

/** The brand text values of the local profile: { brand, initials } or null. */
export function brandValues(profile) {
  const w = typeof profile?.brand?.wordmark === 'string' ? profile.brand.wordmark.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) : '';
  if (!w) return null;
  const words = w.split(/[\s_.-]+/).filter(Boolean);
  const initials = (words.length > 1 ? words.map((x) => x[0]).join('') : w.slice(0, 2)).toUpperCase().slice(0, 3);
  return { brand: w.toUpperCase(), initials };
}

const TITLE3D_DEFAULTS = Object.freeze({ inMs: 400, pop: 1.18, settleDeg: 14, widthOfFrame: 0.8, heightOfFrame: 0.24, extrude: 0.12, bevel: 0.02, bevelResolution: 3, spacing: 1.1, wordSpacing: 1.3,
  metallic: 0.6, roughness: 0.2, emissionStrength: 0.35, coat: 0.5, worldStrength: 1.0, keyLight: 900, rimLight: 600, lensMm: 50, azimuthStartDeg: -12, azimuthEndDeg: 10,
  elevationStartDeg: 6, elevationEndDeg: 2, distanceStart: 1.35, distanceEnd: 1.05, samples: 16, shutter: 0.8, viewTransform: 'Standard',
  baseColour: '#CFF4FC', emissionColour: '#A0F2FF', skyColour: '#F2FFFF', groundColour: '#3E9199', sideColour: '#1E5C66' });

/** The Blender job (pure data) of one recipe. text: the element's text with placeholders filled (or null). */
export function jobFor(r, { fps, threads, text = null }) {
  const base = { frames: r.frames, fps, threads, samples: r.samples ?? 16, shutter: r.shutter ?? 0, seed: r.seed ?? 4900 };
  const font = r.font ? path.join(REPO, r.font) : null;
  if (r.script === 'killfx') return { ...base, kind: 'particles', size: r.width, particles: linearDeep(r.params) };
  if (r.script === 'title3d') {
    const p = { ...TITLE3D_DEFAULTS, ...r.params };
    return {
      text, font, frames: r.frames, width: r.width, height: r.height, fps, threads, samples: p.samples, shutter: p.shutter, viewTransform: p.viewTransform,
      geometry: { extrude: p.extrude, bevel: p.bevel, bevelResolution: p.bevelResolution, spacing: p.spacing, wordSpacing: p.wordSpacing },
      material: { base: linear(p.baseColour), side: linear(p.sideColour), metallic: p.metallic, roughness: p.roughness, emission: linear(p.emissionColour), emissionStrength: p.emissionStrength, coat: p.coat },
      world: { sky: linear(p.skyColour), ground: linear(p.groundColour), strength: p.worldStrength },
      lights: { key: p.keyLight, rim: p.rimLight },
      camera: { lensMm: p.lensMm, azimuthDeg: [p.azimuthStartDeg, p.azimuthEndDeg], elevationDeg: [p.elevationStartDeg, p.elevationEndDeg], distance: [p.distanceStart, p.distanceEnd] },
      entrance: { inFrames: Math.max(1, Math.round(p.inMs / 1000 * fps)), pop: p.pop, settleDeg: p.settleDeg },
      fit: { widthOfFrame: p.widthOfFrame, heightOfFrame: p.heightOfFrame, scale: 1.0 },
    };
  }
  const job = { ...base, kind: r.kind, width: r.width, height: r.height, [r.kind]: linearDeep(r.params) };
  if (r.world) job.world = linearDeep(r.world);
  if (text !== null) { job.text = text; job.font = font; }
  return job;
}

/** Fill {brand}/{initials} of a recipe text; null when a brand value is needed and missing. */
export function recipeText(r, brand) {
  if (typeof r.text !== 'string') return null;
  if (!/\{(brand|initials)\}/.test(r.text)) return r.text;
  if (!brand) return null;
  return r.text.replace(/\{brand\}/g, brand.brand).replace(/\{initials\}/g, brand.initials);
}

/** The manifest fields that come from the recipe alone (no render needed to change them). */
export const entryMeta = (r) => ({ id: r.id, theme: r.theme, tags: r.tags, slot: r.slot, place: { x: Math.round((1080 - r.width) / 2), y: r.place.y, w: r.width, h: r.height },
  hold: r.hold === true, needs: r.needs ?? [], brand: r.brand === true });

export function loadRecipes(file = RECIPES_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const ids = new Set();
  for (const r of j.elements ?? []) {
    if (typeof r.id !== 'string' || !/^[a-z0-9-]+$/.test(r.id) || ids.has(r.id)) throw new Error(`snap-elements.json: bad or repeated id ${String(r.id).slice(0, 40)}`);
    ids.add(r.id);
    if (!SCRIPT[r.script] || !['game', 'streamer', 'trend'].includes(r.theme) || !['centre', 'top', 'full'].includes(r.slot)) throw new Error(`snap-elements.json: ${r.id} has a bad script, theme or slot`);
    if (!(r.width % 2 === 0 && r.height % 2 === 0 && r.width <= 1080 && r.height <= 1920 && Number.isInteger(r.frames) && r.frames >= 2 && r.frames <= 120)) throw new Error(`snap-elements.json: ${r.id} size or frames out of range`);
  }
  return j;
}

// ---------------------------------------------------------------- running

function live() {
  const r = spawnSync(process.execPath, [path.join(REPO, 'tools', 'live-check.mjs')], { encoding: 'utf8', windowsHide: true });
  return { off: r.status === 0, text: (r.stdout || '').trim().split(/\r?\n/).pop() };
}

function run(exe, args, { timeoutMs, cwd } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(exe, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    try { if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    let tail = '';
    const keep = (b) => { tail = (tail + b).slice(-1500); };
    p.stdout.on('data', keep); p.stderr.on('data', keep);
    const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, timeoutMs ?? 900000);
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, sec: (Date.now() - t0) / 1000, tail: String(e.message) }); });
    p.on('close', (c) => { clearTimeout(timer); resolve({ ok: c === 0, code: c, sec: (Date.now() - t0) / 1000, tail }); });
  });
}

/** Flashes of an alpha WebM element over black at a small sample size (worst case for bright emissive shapes). */
export function measureElementFlash(file, { width, height, fps }) {
  const sw = Math.max(16, Math.round(width / 9 / 2) * 2), sh = Math.max(16, Math.round(height / 9 / 2) * 2);
  const an = createFlashAnalyser({ width: sw, height: sh, fps });
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-c:v', 'libvpx-vp9', '-i', file, '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}`,
      '-filter_complex', `[1:v][0:v]overlay=shortest=1:format=auto,scale=${sw}:${sh}:flags=area,format=rgb24`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
    const p = spawn(FFMPEG(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let pending = Buffer.alloc(0); let err = '';
    p.stdout.on('data', (d) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d;
      let off = 0;
      while (pending.length - off >= an.frameBytes) { an.push(pending.subarray(off, off + an.frameBytes)); off += an.frameBytes; }
      pending = pending.subarray(off);
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-400); });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 && an.frames ? resolve(an.result()) : reject(new Error(`flash measure failed: ${err.trim()}`))));
  });
}

function blenderVersion(exe) {
  const r = spawnSync(exe, ['-b', '--factory-startup', '--version'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return (r.stdout || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('Blender ')) ?? null;
}

async function main() {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
  const has = (k) => process.argv.includes(`--${k}`);
  const only = arg('only') ? new RegExp(arg('only')) : null;
  const out = path.resolve(arg('out', DEFAULT_OUT));
  const cfg = loadRecipes();
  // D499: the one lookup order (UJWALAM_BLENDER, the copy Settings downloaded, the repo's .vendor, Program Files)
  // the downloaded copy sits next to the studio's data folder: --data-dir, else UJWALAM_DATA_ROOT (UJWALAM_MODELS_DIR wins)
  const dataDir = arg('data-dir', process.env.UJWALAM_DATA_ROOT ?? null);
  const exe = findBlender({ modelsDir: modelsDirFor({ dataDir }) });
  if (!exe) { console.error('snap-elements: Blender 5+ not found (UJWALAM_BLENDER, Settings > Get 3D snaps (pass --data-dir), .vendor or Program Files; no install is made)'); process.exit(2); }
  let profile = null;
  try { profile = JSON.parse(readFileSync(path.join(REPO, 'data', 'profile.local.json'), 'utf8')); } catch { /* no brand elements */ }
  const brand = brandValues(profile);
  mkdirSync(out, { recursive: true });
  const manFile = path.join(out, 'manifest.json');
  const manifest = existsSync(manFile) ? JSON.parse(readFileSync(manFile, 'utf8')) : { version: 1, elements: [] };
  const version = has('dry') ? 'dry' : blenderVersion(exe);
  const save = () => { writeFileSync(`${manFile}.tmp`, `${JSON.stringify(manifest, null, 1)}\n`); renameSync(`${manFile}.tmp`, manFile); };
  if (has('manifest-only')) { // recipe metadata (place, slot, needs, tags, theme, hold) changed: no render
    for (const e of manifest.elements) {
      const r = cfg.elements.find((x) => x.id === e.id);
      if (r) Object.assign(e, entryMeta(r));
    }
    manifest.elements = manifest.elements.filter((e) => cfg.elements.some((x) => x.id === e.id));
    save(); console.log(`manifest updated (${manifest.elements.length} elements)`); return;
  }
  for (const r of cfg.elements) {
    if (only && !only.test(r.id)) continue;
    const file = path.join(out, `${r.id}.webm`);
    if (!has('force') && existsSync(file) && manifest.elements.some((e) => e.id === r.id)) { console.log(`${r.id}: kept (exists)`); continue; }
    const text = recipeText(r, brand);
    if (r.brand && text === null) { console.log(`${r.id}: skipped (no brand value in the local profile)`); continue; }
    if (r.script === 'title3d' && !text) { console.log(`${r.id}: skipped (no text)`); continue; }
    const job = jobFor(r, { fps: cfg.fps, threads: cfg.blender.threads, text });
    if (has('dry')) { console.log(`${r.id}: ${JSON.stringify(job).length} bytes of job`); continue; }
    const lv = live();
    if (!lv.off) { console.error(`snap-elements: stopped before ${r.id}: ${lv.text || 'live state unknown'}`); process.exitCode = 3; break; }
    const work = path.join(out, '_work', r.id);
    rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
    const jf = path.join(work, 'job.json');
    writeFileSync(jf, JSON.stringify({ ...job, out: work }));
    const b = await run(exe, ['-b', '--factory-startup', '-noaudio', '-t', String(cfg.blender.threads), '--python-exit-code', '1', '-P', path.join(BLENDER_DIR, SCRIPT[r.script]), '--', jf], { cwd: work, timeoutMs: cfg.blender.timeLimitSec * 1000 });
    const frames = readdirSync(work).filter((f) => /^f_\d{4}\.png$/.test(f)).length;
    if (!b.ok || frames < r.frames) { console.error(`${r.id}: Blender failed (exit ${b.code}, ${frames}/${r.frames} frames): ${b.tail.replace(/\s+/g, ' ').slice(-600)}`); continue; }
    const glow = r.glow ? 'format=rgba,split[a][b];[b]gblur=sigma=9,colorchannelmixer=aa=0.85[g];[g][a]overlay=format=auto,' : '';
    const e = await run(FFMPEG(), ['-hide_banner', '-v', 'error', '-y', '-framerate', String(cfg.fps), '-i', path.join(work, 'f_%04d.png'), '-vf', `${glow}format=yuva420p`, '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
      '-crf', String(cfg.encode.crf), '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-auto-alt-ref', '0', '-threads', String(cfg.encode.threads), '-an', file]);
    if (!e.ok) { console.error(`${r.id}: encode failed: ${e.tail.slice(-300)}`); continue; }
    const fl = await measureElementFlash(file, { width: r.width, height: r.height, fps: cfg.fps });
    rmSync(work, { recursive: true, force: true });
    const entry = {
      ...entryMeta(r), file: `${r.id}.webm`, width: r.width, height: r.height, fps: cfg.fps, frames: r.frames, durationSec: Math.round(r.frames / cfg.fps * 1000) / 1000,
      flash: { definition: DEFINITION.id, peakFlashesPerSecond: fl.peakFlashesPerSecond, over: 'black' }, renderSec: Math.round(b.sec * 10) / 10, encodeSec: Math.round(e.sec * 10) / 10,
      bytes: statSync(file).size, renderedAt: new Date().toISOString(), blender: version,
    };
    manifest.elements = manifest.elements.filter((x) => x.id !== r.id).concat(entry);
    save();
    console.log(`${r.id}: rendered in ${entry.renderSec} s, encoded in ${entry.encodeSec} s, ${Math.round(entry.bytes / 1024)} KiB, ${fl.peakFlashesPerSecond} flashes/s`);
  }
  rmSync(path.join(out, '_work'), { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(`snap-elements: ${e.message}`); process.exit(1); });
