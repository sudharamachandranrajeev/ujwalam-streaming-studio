// SPDX-License-Identifier: GPL-3.0-or-later
// Theme packs TP1 (plan 2026-12-13): turn a folder of reference animation clips (MP4, no alpha) into transparent
// VP9 WebM for one theme pack, plus a manifest. Nothing is downloaded; input and output are folders the user names,
// kept outside the repo (reference clips are the user's own and never committed).
//
//   node tools/theme-pack-convert.mjs --in <folder> --out <folder> --theme <id> [--dry] [--limit N]
//   node tools/theme-pack-convert.mjs --check <out folder>     (TP3) fx test and trim hints for every converted clip
//   node tools/theme-pack-convert.mjs --prepare <pack root> [--theme <id>]   (TP3 clips) stingers, alpha loops, marks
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

// ---- --prepare (D523 TP3 clips): what the bindings in data/theme-packs/<theme>.json need, made from converted clips ----
// For each binding whose theme has a folder under <pack root>, one clip at a time, at the lowest priority:
//   stingers  <clip>.stinger-h.webm (1920x1080) and, with v "crop", <clip>.stinger-v.webm (1080x1920, the middle 9:16 of
//             the frame: these clips are abstract full-frame motion, nothing in them must stay whole). The window
//             [inMs, outMs] of the opaque source, faded in and out in alpha: the old scene fades into the clip, the cut happens under the full clip, the clip
//             fades out over the new scene. The cut point is checked on the made file: every frame's lowest alpha is
//             read (alphaextract, 96x54, nearest pixel) and pointMs must fall inside the span where it is 255.
//             Each made stinger also gets the fx test (at most 3 flashes per second).
//   alpha     <clip>.alpha.webm for a black-backed clip (blend screen) that an element or the ambient layer uses: alpha
//             from brightness ((luma - 20) x 3, so a near-black vignette goes clear), the colours kept, so it sits on a transparent page.
//   marks     for every bound element clip: the drawn box (union of the frames drawn at least half as much as the
//             fullest, as fractions of the frame) and fullFromMs / fullToMs (first and last frame drawn at least 95 % as
//             much as the fullest): the entrance ends and the exit starts there.
// The manifest gains variants { stingerH, stingerV, alpha } (file, sha256, and for stingers pointMs, opaque span, flash)
// plus box and marks per clip. Nothing is written outside <pack root>/<theme>.
const PREP_ENC = ['-c:v', 'libvpx-vp9', '-row-mt', '0', '-threads', '1', '-deadline', 'good', '-cpu-used', '4', '-b:v', '0', '-crf', '32', '-auto-alt-ref', '0', '-pix_fmt', 'yuva420p'];

/** ffmpeg arguments for a stinger variant. s: binding stinger; canvas: 'h' | 'v'. Pure. */
export function stingerArgs({ input, output, s, canvas }) {
  const len = s.outMs - s.inMs;
  const geo = canvas === 'v' ? 'crop=ih*9/16:ih,scale=1080:1920:flags=lanczos' : 'scale=1920:1080:flags=lanczos';
  const body = `trim=start=${(s.inMs / 1000).toFixed(3)}:end=${(s.outMs / 1000).toFixed(3)},setpts=PTS-STARTPTS,${geo},format=yuva420p`;
  const fades = `fade=t=in:st=0:d=${(s.fadeInMs / 1000).toFixed(3)}:alpha=1,fade=t=out:st=${((len - s.fadeOutMs) / 1000).toFixed(3)}:d=${(s.fadeOutMs / 1000).toFixed(3)}:alpha=1`;
  return ['-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-an', '-filter_complex', `[0:v]${body},${fades}[o]`, '-map', '[o]', ...PREP_ENC, output];
}

/** ffmpeg arguments for the alpha version of a black-backed clip. Pure. */
export function alphaArgs({ input, output }) {
  return ['-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-an', '-filter_complex',
    "[0:v]format=rgb24,split[c][a];[a]format=gray,lut=c0='clip((val-20)*3,0,255)'[al];[c][al]alphamerge,format=yuva420p[o]", '-map', '[o]', ...PREP_ENC, output];
}

const MW = 96, MH = 54;
/** Per frame of an alpha clip: { min, area, box: [x0, y0, x1, y1] | null } from the alpha plane (96x54, nearest). */
function alphaFrames(file) {
  return new Promise((resolve) => {
    const child = spawn(FF(), ['-threads', '1', '-hide_banner', '-loglevel', 'error', '-nostdin', '-c:v', 'libvpx-vp9', '-i', file, '-an',
      '-vf', `alphaextract,scale=${MW}:${MH}:flags=neighbor,format=gray`, '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    lowPriority(child);
    const frames = []; const err = [];
    let pending = Buffer.alloc(0);
    const size = MW * MH;
    child.stdout.on('data', (d) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d;
      let off = 0;
      while (pending.length - off >= size) { frames.push(alphaStats(pending.subarray(off, off + size), MW, MH)); off += size; }
      pending = pending.subarray(off);
    });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => resolve(code === 0 && frames.length ? { ok: true, frames } : { ok: false, error: Buffer.concat(err).toString().trim().split('\n').pop() || 'no frames' }));
  });
}

/** One alpha plane (w x h bytes) -> { min, area (share of pixels above `level`), box }. The box takes only columns and
 *  rows with at least `thin` drawn pixels, so loose sparks and key noise do not stretch it. Pure. */
export function alphaStats(buf, w, h, level = 64, thin = 2) {
  let min = 255, n = 0;
  const cols = new Array(w).fill(0), rows = new Array(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = buf[y * w + x];
    if (v < min) min = v;
    if (v > level) { n++; cols[x]++; rows[y]++; }
  }
  const x0 = cols.findIndex((c) => c >= thin), y0 = rows.findIndex((c) => c >= thin);
  const x1 = w - 1 - [...cols].reverse().findIndex((c) => c >= thin), y1 = h - 1 - [...rows].reverse().findIndex((c) => c >= thin);
  return { min, area: n / (w * h), box: x0 < 0 || y0 < 0 ? null : [x0, y0, x1 + 1, y1 + 1] };
}

/** Frames -> { box: [x, y, w, h] fractions, fullFromMs, fullToMs } (null when nothing is drawn). Pure. */
export function marksOf(frames, fps, w = MW, h = MH) {
  const max = Math.max(0, ...frames.map((f) => f.area));
  if (!(max > 0) || !(fps > 0)) return null;
  let bx0 = w, by0 = h, bx1 = 0, by1 = 0;
  for (const f of frames) if (f.box && f.area >= max * 0.5) { bx0 = Math.min(bx0, f.box[0]); by0 = Math.min(by0, f.box[1]); bx1 = Math.max(bx1, f.box[2]); by1 = Math.max(by1, f.box[3]); }
  const full = frames.map((f) => f.area >= max * 0.95);
  const first = full.indexOf(true), last = full.lastIndexOf(true);
  const r4 = (v) => Math.round(v * 10000) / 10000;
  return { box: [r4(bx0 / w), r4(by0 / h), r4((bx1 - bx0) / w), r4((by1 - by0) / h)], fullFromMs: Math.round((first / fps) * 1000), fullToMs: Math.round(((last + 1) / fps) * 1000) };
}

/** Frames -> the span (ms) where every pixel is fully opaque, or null. Pure. */
export function opaqueSpan(frames, fps) {
  const ok = frames.map((f) => f.min === 255);
  const first = ok.indexOf(true);
  if (first < 0 || !(fps > 0)) return null;
  let last = first;
  while (last + 1 < ok.length && ok[last + 1]) last++;
  return { fromMs: Math.round((first / fps) * 1000), toMs: Math.round(((last + 1) / fps) * 1000) };
}

async function made(file) { return { file: path.basename(file), sha256: await sha256(file) }; }

/** --prepare: bindings dir + pack root -> writes variants and marks into each pack's manifest. */
export async function prepareFolder({ packRoot, bindingsDir, log = console.log, only = null, today = new Date().toISOString().slice(0, 10) }) {
  const { listBindings, loadBinding } = await import('../services/themes/theme-pack-assets.mjs');
  const report = [];
  for (const theme of listBindings(bindingsDir)) {
    if (only && theme !== only) continue;
    const dir = path.join(packRoot, theme);
    const mf = path.join(dir, 'manifest.json');
    if (!existsSync(mf)) { log(`skip  ${theme}: no converted pack on this PC`); continue; }
    const { binding, note } = loadBinding(theme, bindingsDir);
    if (!binding) { log(`skip  ${theme}: ${note}`); continue; }
    const m = JSON.parse(readFileSync(mf, 'utf8'));
    const byId = new Map(m.clips.map((c) => [c.id, c]));
    const enc = async (args, out) => { const tmp = out.replace(/\.webm$/, '.part.webm'); const r = await run(args.map((a) => (a === out ? tmp : a))); if (!r.ok) { rmSync(tmp, { force: true }); return r.error; } renameSync(tmp, out); return null; };
    for (const s of binding.stingers) {
      const c = byId.get(s.clip);
      if (!c) { log(`miss  ${theme}/${s.clip} (not converted)`); report.push({ theme, clip: s.clip, ok: false, why: 'not converted' }); continue; }
      c.variants ??= {};
      for (const canvas of s.v === 'crop' ? ['h', 'v'] : ['h']) {
        const out = path.join(dir, `${s.clip}.stinger-${canvas}.webm`);
        const e = await enc(stingerArgs({ input: path.join(dir, c.file), output: out, s, canvas }), out);
        if (e) { log(`fail  ${theme}/${s.clip} ${canvas}: ${e}`); report.push({ theme, clip: s.clip, canvas, ok: false, why: e }); continue; }
        const fr = await alphaFrames(out);
        const span = fr.ok ? opaqueSpan(fr.frames, c.fps) : null;
        const fl = await measure(out, 'alpha', c.fps);
        const atPoint = span !== null && s.pointMs >= span.fromMs && s.pointMs < span.toMs;
        const key = canvas === 'h' ? 'stingerH' : 'stingerV';
        c.variants[key] = { ...(await made(out)), pointMs: s.pointMs, durationMs: s.outMs - s.inMs, window: [s.inMs, s.outMs], opaque: span, opaqueAtPoint: atPoint,
          method: 'alpha plane of every frame of the made file, 96x54 nearest pixel; fully opaque = lowest alpha 255',
          flash: fl.ok ? { peak: Math.round(fl.result.peakFlashesPerSecond * 100) / 100, pass: fl.result.pass, checked: today } : { error: String(fl.error).slice(0, 120), checked: today } };
        if (!atPoint) delete c.variants[key].pointMs; // never hand out a cut point that is not under the full clip
        log(`${atPoint && fl.ok && fl.result.pass ? 'done ' : 'CHECK'} ${theme}/${s.clip} ${canvas}: opaque ${span ? `${span.fromMs}-${span.toMs}` : 'never'} ms, cut ${s.pointMs} ms, flash ${fl.ok ? fl.result.peakFlashesPerSecond : '?'}/s`);
        report.push({ theme, clip: s.clip, canvas, ok: atPoint && fl.ok && fl.result.pass, opaque: span, pointMs: s.pointMs });
      }
    }
    const used = new Set([...Object.values(binding.elements).map((e) => e.clip), ...binding.ambient.map((a) => a.clip)]);
    for (const id of used) {
      const c = byId.get(id);
      if (!c) { log(`miss  ${theme}/${id} (not converted)`); report.push({ theme, clip: id, ok: false, why: 'not converted' }); continue; }
      let src = path.join(dir, c.file);
      if (c.blend === 'screen') {
        const out = path.join(dir, `${id}.alpha.webm`);
        const e = await enc(alphaArgs({ input: src, output: out }), out);
        if (e) { log(`fail  ${theme}/${id} alpha: ${e}`); report.push({ theme, clip: id, ok: false, why: e }); continue; }
        (c.variants ??= {}).alpha = await made(out);
        src = out;
      }
      const fr = await alphaFrames(src);
      const mk = fr.ok ? marksOf(fr.frames, c.fps) : null;
      if (mk) { c.box = mk.box; c.marks = { fullFromMs: mk.fullFromMs, fullToMs: mk.fullToMs, method: 'drawn share of the alpha plane per frame (96x54); full = at least 95 % of the fullest frame', checked: today }; }
      log(`${mk ? 'done ' : 'CHECK'} ${theme}/${id}: box ${mk ? mk.box.join(',') : '?'}, full ${mk ? `${mk.fullFromMs}-${mk.fullToMs}` : '?'} ms`);
      report.push({ theme, clip: id, ok: !!mk });
    }
    m.prepared = today;
    writeFileSync(mf, `${JSON.stringify(m, null, 2)}\n`);
  }
  return report;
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
    } else if (argv[0] === '--prepare') {
      // --prepare <pack root> [--theme <id>]: bindings from data/theme-packs
      if (!(argv.length === 2 || (argv.length === 4 && argv[2] === '--theme' && ID_RE.test(argv[3]))) || !existsSync(argv[1])) throw new Error('usage: --prepare <pack root> [--theme <id>]');
      const bindingsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'theme-packs');
      const r = await prepareFolder({ packRoot: path.resolve(argv[1]), bindingsDir, only: argv[3] ?? null });
      const bad = r.filter((x) => !x.ok).length;
      console.log(`theme-pack-convert: ${r.length} item(s) prepared, ${bad} need a look`);
      if (bad) process.exitCode = 1;
    } else {
      const m = await convertFolder(parseArgs(argv));
      console.log(`theme-pack-convert: ${m.clips.length} clip(s), ${m.duplicates.length} duplicate(s), ${m.skipped.length} left out`);
    }
  } catch (e) { console.error(`theme-pack-convert: ${e.message}`); process.exitCode = 1; }
}
