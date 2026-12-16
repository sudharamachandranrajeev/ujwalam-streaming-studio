// SPDX-License-Identifier: GPL-3.0-or-later
// Theme packs TP1 (plan 2026-12-13): turn a folder of reference animation clips (MP4, no alpha) into transparent
// VP9 WebM for one theme pack, plus a manifest. Nothing is downloaded; input and output are folders the user names,
// kept outside the repo (reference clips are the user's own and never committed).
//
//   node tools/theme-pack-convert.mjs --in <folder> --out <folder> --theme <id> [--dry] [--limit N]
//   node tools/theme-pack-convert.mjs --check <out folder>     (TP3) fx test and trim hints for every converted clip
//
// Per clip, one at a time:
//   1. SHA-256 of the file: byte-identical copies ("name (1).mp4") are converted once and listed as duplicates.
//   2. Probe size and length (ffprobe).
//   3. Read one small frame and classify the border colour: green or magenta = a key colour (keyed to alpha),
//      near-black = a light effect for screen blending (kept opaque, manifest blend "screen"), anything else = left
//      out and named in the manifest (it needs a person to look at it).
//   4. Convert: chromakey + despill to VP9 with alpha (yuva420p), same size and length.
// Load: every converter run is single-threaded (-threads 1, row-mt off) at the lowest process priority, so the live
// studio keeps the CPU (the live-lane rule). --dry does steps 1-3 only.
//
// --check (TP3): each converted clip is decoded small (192 x 108), over black (a keyed clip's alpha applied; a black
// clip as it is), single-threaded at the lowest priority, and fed to the flash detector the effects' fx test uses
// (services/overlay-server/flash-detect.mjs, at most 3 flashes per second). The manifest gains per clip
// flash { peak, pass, definition, checked } and visibleMs { first, last }: the first and last frame where anything is
// drawn, as trim hints for TP3 (entrances under 600 ms and exits under 400 ms are set when a clip is bound to an element).

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFlashAnalyser } from '../services/overlay-server/flash-detect.mjs';

const FF = () => process.env.FFMPEG || 'ffmpeg';
const FFPROBE = () => process.env.FFPROBE || 'ffprobe';
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Border pixels (rgb byte triples) -> { kind: 'green' | 'magenta' | 'black' | 'other', key: '0xRRGGBB' } where key is the
 *  border median: generated green screens are not pure (one measured 17,184,30), and keying on the measured colour
 *  at a tight similarity clears the background without eating cyan or teal accents. Pure. */
export function classifyBorder(pixels) {
  if (!pixels.length) return { kind: 'other', key: null };
  const med = (i) => { const v = pixels.map((p) => p[i]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const [r, g, b] = [med(0), med(1), med(2)];
  const key = '0x' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  const kind = g > 150 && r < 110 && b < 110 ? 'green' : r > 150 && b > 150 && g < 110 ? 'magenta' : r < 28 && g < 28 && b < 28 ? 'black' : 'other';
  return { kind, key };
}

/** Border of a w x h rgb24 frame buffer, as [r, g, b] triples (outer ring of pixels). */
export function borderPixels(buf, w, h) {
  const out = [];
  const at = (x, y) => { const o = (y * w + x) * 3; out.push([buf[o], buf[o + 1], buf[o + 2]]); };
  for (let x = 0; x < w; x++) { at(x, 0); at(x, h - 1); }
  for (let y = 1; y < h - 1; y++) { at(0, y); at(w - 1, y); }
  return out;
}

/** Converter arguments for one clip. kind: 'green' | 'magenta' | 'black'; key: the measured key colour. Pure. */
export function convertArgs({ input, output, kind, key }) {
  const filter = kind === 'black' ? 'format=yuv420p'
    : `chromakey=${key}:0.12:0.06,despill=type=${kind === 'green' ? 'green' : 'blue'}:mix=0.5:expand=0,format=yuva420p`;
  return [
    '-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-an',
    '-vf', filter, '-c:v', 'libvpx-vp9', '-row-mt', '0', '-threads', '1', '-deadline', 'good', '-cpu-used', '4',
    '-b:v', '0', '-crf', '32', ...(kind === 'black' ? [] : ['-auto-alt-ref', '0']), output,
  ];
}

/** Output file name: lower-case words, the clip's own words without the generator's hash and size tags. Pure. */
export function cleanName(file) {
  const base = path.basename(file, path.extname(file)).replace(/\s*\(\d+\)$/, '').replace(/_(?:[0-9a-f]{8})(?:_\d{3,4}p)?$/i, '');
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'clip';
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function lowPriority(child) {
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* the child may have exited already */ }
}

function probe(file) {
  const r = spawnSync(FFPROBE(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.status !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const s = j.streams?.[0] ?? {};
    const [n, d] = String(s.r_frame_rate ?? '0/1').split('/').map(Number);
    return { width: s.width, height: s.height, fps: d ? Math.round((n / d) * 100) / 100 : null, durationMs: Math.round(Number(j.format?.duration ?? 0) * 1000) };
  } catch { return null; }
}

function run(args, { buffer = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(FF(), args, { stdio: ['ignore', buffer ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    lowPriority(child);
    const out = [], err = [];
    child.stdout?.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => resolve({ ok: code === 0, out: Buffer.concat(out), error: Buffer.concat(err).toString().trim().split('\n').pop() }));
  });
}

const W = 64, H = 36;
async function sampleKind(file, durationMs) {
  const at = Math.min(500, Math.max(0, durationMs / 2)) / 1000;
  const r = await run(['-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', at.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { buffer: true });
  if (!r.ok || r.out.length < W * H * 3) return { kind: 'other', key: null };
  return classifyBorder(borderPixels(r.out, W, H));
}

export async function convertFolder({ inDir, outDir, theme, dry = false, limit = Infinity, log = console.log }) {
  if (!ID_RE.test(theme)) throw new Error('theme must be a lower-case id');
  const files = readdirSync(inDir).filter((f) => f.toLowerCase().endsWith('.mp4')).sort();
  const seen = new Map(), clips = [], duplicates = [], skipped = [];
  const used = new Set();
  if (!dry) mkdirSync(outDir, { recursive: true });
  let done = 0;
  for (const f of files) {
    if (done >= limit) break;
    const src = path.join(inDir, f);
    const hash = await sha256(src);
    if (seen.has(hash)) { duplicates.push({ file: f, sameAs: seen.get(hash) }); log(`dup   ${f}`); continue; }
    seen.set(hash, f);
    const info = probe(src);
    if (!info) { skipped.push({ file: f, reason: 'could not read the video' }); log(`skip  ${f} (unreadable)`); continue; }
    const { kind, key } = await sampleKind(src, info.durationMs);
    if (kind === 'other') { skipped.push({ file: f, reason: 'background is not a key colour or black: needs a look' }); log(`skip  ${f} (background)`); continue; }
    let name = cleanName(f);
    for (let i = 2; used.has(name); i++) name = `${cleanName(f)}-${i}`;
    used.add(name);
    const entry = { id: name, source: f, sha256: hash, kind, ...(kind === 'black' ? {} : { key }), blend: kind === 'black' ? 'screen' : 'alpha', ...info, file: `${name}.webm` };
    if (!dry) {
      const tmp = path.join(outDir, `${name}.part.webm`);
      const t0 = Date.now();
      const r = await run(convertArgs({ input: src, output: tmp, kind, key }));
      if (!r.ok) { rmSync(tmp, { force: true }); skipped.push({ file: f, reason: `convert failed: ${String(r.error).slice(0, 160)}` }); log(`fail  ${f}`); continue; }
      renameSync(tmp, path.join(outDir, entry.file));
      entry.convertMs = Date.now() - t0;
    }
    clips.push(entry);
    done++;
    log(`${dry ? 'plan ' : 'done '} ${entry.file} (${kind}, ${info.width}x${info.height}, ${info.durationMs} ms)`);
  }
  const manifest = { theme, version: 1, generated: new Date().toISOString().slice(0, 10), status: 'unverified (fx test and trim points pending)', clips, duplicates, skipped };
  if (!dry) writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const CW = 192, CH = 108;
const DRAWN_LEVEL = 24, DRAWN_SHARE = 0.01;

/** Decoder arguments for --check: over black, small, rgb24 to stdout. A keyed clip is read with the libvpx decoder (the
 *  built-in VP9 decoder drops alpha) and premultiplied, so its keyed-out background is black. Pure. */
export function checkArgs({ file, blend }) {
  const alpha = blend === 'alpha';
  return ['-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', ...(alpha ? ['-c:v', 'libvpx-vp9'] : []), '-i', file, '-an',
    '-vf', `${alpha ? 'format=rgba,premultiply=inplace=1,' : ''}scale=${CW}:${CH}:flags=area,format=rgb24`, '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'];
}

/** Share of pixels of an rgb24 frame brighter than `level` on any channel (drawn over black). Pure. */
export function drawnShare(buf, level = DRAWN_LEVEL) {
  let n = 0;
  const px = buf.length / 3;
  for (let i = 0; i < buf.length; i += 3) if (buf[i] > level || buf[i + 1] > level || buf[i + 2] > level) n++;
  return px ? n / px : 0;
}

/** Per-frame drawn shares -> { first, last } in ms (null when nothing is ever drawn). Pure. */
export function visibleSpan(shares, fps, min = DRAWN_SHARE) {
  const first = shares.findIndex((v) => v >= min);
  if (first < 0 || !(fps > 0)) return null;
  let last = shares.length - 1;
  while (last > first && shares[last] < min) last--;
  return { first: Math.round((first / fps) * 1000), last: Math.round(((last + 1) / fps) * 1000) };
}

function measure(file, blend, fps) {
  return new Promise((resolve) => {
    const an = createFlashAnalyser({ width: CW, height: CH, fps });
    const shares = [];
    const child = spawn(FF(), checkArgs({ file, blend }), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    lowPriority(child);
    let pending = Buffer.alloc(0);
    const err = [];
    child.stdout.on('data', (d) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d;
      let off = 0;
      while (pending.length - off >= an.frameBytes) { const fr = pending.subarray(off, off + an.frameBytes); an.push(fr); shares.push(drawnShare(fr)); off += an.frameBytes; }
      pending = pending.subarray(off);
    });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => {
      if (code !== 0 || !an.frames) return resolve({ ok: false, error: Buffer.concat(err).toString().trim().split('\n').pop() || 'no frames decoded' });
      resolve({ ok: true, result: an.result(), span: visibleSpan(shares, fps) });
    });
  });
}

/** --check: measure every clip in <outDir>/manifest.json, one at a time, and write the results back into it. */
export async function checkFolder({ outDir, log = console.log, today = new Date().toISOString().slice(0, 10) }) {
  const file = path.join(outDir, 'manifest.json');
  const m = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(m.clips)) throw new Error('manifest has no clips');
  let failed = 0, over = 0;
  for (const c of m.clips) {
    const src = path.join(outDir, path.basename(String(c.file)));
    if (!existsSync(src)) { c.flash = { error: 'file missing', checked: today }; failed++; log(`miss  ${c.file}`); continue; }
    const r = await measure(src, c.blend, c.fps > 0 ? c.fps : 30);
    if (!r.ok) { c.flash = { error: String(r.error).slice(0, 160), checked: today }; failed++; log(`fail  ${c.file}`); continue; }
    c.flash = { peak: Math.round(r.result.peakFlashesPerSecond * 100) / 100, pass: r.result.pass, definition: r.result.definition, over: 'black', checked: today };
    c.visibleMs = r.span;
    if (!r.result.pass) over++;
    log(`${r.result.pass ? 'pass ' : 'OVER '} ${c.file} (${c.flash.peak}/s, visible ${r.span ? `${r.span.first}-${r.span.last} ms` : 'never'})`);
  }
  m.status = `unverified (fx test ${today}: ${m.clips.length - failed - over} pass, ${over} over the limit, ${failed} not measured; trim points pending)`;
  writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  return { clips: m.clips.length, over, failed };
}

function parseArgs(argv) {
  const o = { dry: false, limit: Infinity };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--in') o.inDir = argv[++i];
    else if (a === '--out') o.outDir = argv[++i];
    else if (a === '--theme') o.theme = argv[++i];
    else if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--dry') o.dry = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.inDir || !o.theme || (!o.dry && !o.outDir)) throw new Error('usage: --in <folder> --out <folder> --theme <id> [--dry] [--limit N]');
  if (!existsSync(o.inDir)) throw new Error('input folder not found');
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === '--check') {
      if (argv.length !== 2 || !existsSync(argv[1])) throw new Error('usage: --check <out folder>');
      const r = await checkFolder({ outDir: argv[1] });
      console.log(`theme-pack-convert: ${r.clips} clip(s) checked, ${r.over} over the flash limit, ${r.failed} not measured`);
      if (r.over) process.exitCode = 1;
    } else {
      const m = await convertFolder(parseArgs(argv));
      console.log(`theme-pack-convert: ${m.clips.length} clip(s), ${m.duplicates.length} duplicate(s), ${m.skipped.length} left out`);
    }
  } catch (e) { console.error(`theme-pack-convert: ${e.message}`); process.exitCode = 1; }
}
