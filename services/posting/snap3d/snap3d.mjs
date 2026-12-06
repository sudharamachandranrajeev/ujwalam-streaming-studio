// SPDX-License-Identifier: GPL-3.0-or-later
// D492: kill snaps in 3D (user 2026-12-06: "Good, polish it", all four lab styles; Ujwalam picks one per snap). One
// replay save of a kill -> one 6 s 9:16 snap in style A (velocity speed ramp), B (3D kinetic text), C (streamer reaction
// cut) or D (glitch HUD), rendered by Blender (EEVEE on the GPU) AFTER the stream only (user 2026-12-06: Blender GPU
// renders only off air; services/posting/kill-snaps.mjs owns that wait). Node stdlib; Blender and ffmpeg run as hidden
// child processes at below-normal priority, one at a time, and stop on the caller's abort signal.
//   STYLE_IDS, styleSwitch(id)          -> 'A'..'D', the user switch per style ('snap-style-a'..'snap-style-d')
//   timing(id, calm)                    -> the style's time remap; calm = the second try after a flash check over the limit
//   curves(timing, dur)                 -> { srcOf, camOf, audioOf }: output time -> source seconds from the kill
//   pickStyle(enabled, history, n, rng) -> a style id (seeded, never one of the last n while another is on), or null
//   snapTexts({ row, profile, text, history, rng }) -> { label, label2, cta, labels } from data/posting/snap-text.json only
//   findBlender({ env, repo })          -> blender.exe (UJWALAM_BLENDER, the repo's .vendor, Program Files; 5.x+) or null
//   killAnchorSec(durationSec, row)     -> the kill's time in a save file (the file's length minus row.anchorBack)
//   regionsFromProject(project)         -> { game, faces } rects of the active scene's capture layers (H, and V faces)
//   renderSnap3d(o)                     -> { ok, style, calm, flash, ms, encoder } | { ok: false, reason }
// The snap never comes from the V layout: the gameplay and the audio come from the H save, the face from the bigger
// camera region (H or V). Only those two regions are cut out, so no other layer (and no chroma-keyed wordmark) is drawn.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFlashAnalyser } from '../../overlay-server/flash-detect.mjs';
import { fillTemplate, pickNoRepeat, varsFromRow } from '../snap-style.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
export const FONTS_DIR = path.join(REPO, 'data', 'fonts');
export const STYLE_IDS = Object.freeze(['A', 'B', 'C', 'D']);
export const STYLE_NAMES = Object.freeze({ A: 'Velocity speed ramp', B: '3D kinetic text', C: 'Streamer reaction cut', D: 'Glitch HUD' });
export const styleSwitch = (id) => `snap-style-${String(id).toLowerCase()}`;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------- timing

const smooth = (a, b, x) => { const u = Math.min(1, Math.max(0, (x - a) / (b - a))); return u * u * (3 - 2 * u); };
/** The time remap of one style (output seconds). calm: gentler ramps, fewer punches, a shorter stutter. */
export function timing(id, calm = false) {
  switch (id) {
    case 'A': return { killAt: 2.0, boom: true, swell: !calm, speed: calm
      ? (t) => 1 + 0.5 * smooth(0.9, 1.6, t) - 1.15 * smooth(1.7, 2.0, t) + 0.65 * smooth(3.1, 3.5, t)
      : (t) => 1 + 0.85 * smooth(0.9, 1.6, t) - 1.63 * smooth(1.78, 1.98, t) + 0.78 * smooth(3.15, 3.45, t) }; // back to 1x: the source's own turns flash about 3/s at 1x
    case 'B': { const d = calm ? 0.45 : 0.55; return { killAt: 1.6, boom: true, swell: false, speed: (t) => 1 - d * smooth(1.35, 1.6, t) + d * smooth(2.6, 3.1, t) }; }
    case 'C': return { killAt: 1.8, boom: true, swell: false, freeze: [2.0, 3.5], punches: calm ? [2.0] : [2.0, 2.62], audioFollowsCam: true };
    case 'D': return { killAt: 2.0, boom: false, swell: false, stutter: calm ? { at: 2.0, len: 0.2, reps: 2 } : { at: 2.0, len: 0.14, reps: 3 } };
    default: throw new Error(`unknown snap style ${id}`);
  }
}

function integrate(speedFn, killAt, dur) {
  const dt = 1 / 1920; const n = Math.ceil(dur / dt) + 2; const tab = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { tab[i] = acc; acc += speedFn(i * dt) * dt; }
  const off = tab[Math.round(killAt / dt)];
  for (let i = 0; i < n; i++) tab[i] -= off;
  return (t) => { const x = Math.min(n - 1.001, Math.max(0, t / dt)); const i = Math.floor(x); const f = x - i; return tab[i] * (1 - f) + tab[i + 1] * f; };
}
/** Output time -> source seconds relative to the kill, for the gameplay (srcOf), the face (camOf) and the audio. */
export function curves(tm, dur) {
  if (tm.speed) { const f = integrate(tm.speed, tm.killAt, dur); return { srcOf: f, camOf: f, audioOf: f }; }
  if (tm.freeze) {
    const [a, b] = tm.freeze; const real = (t) => t - tm.killAt;
    return { srcOf: (t) => (t < a ? real(t) : t < b ? real(a) : real(t)), camOf: real, audioOf: real };
  }
  if (tm.stutter) {
    const { at, len, reps } = tm.stutter; const end = at + len * reps;
    const src = (t) => (t < at ? t - tm.killAt : t < end ? (at - tm.killAt) + ((t - at) % len) : (at - tm.killAt) + len + (t - end));
    return { srcOf: src, camOf: src, audioOf: src };
  }
  throw new Error('snap timing has no curve');
}
const outTimeOf = (srcOf, srcT, dur) => { for (let t = 0; t <= dur; t += 1 / 960) if (srcOf(t) >= srcT) return t; return null; };

// ---------------------------------------------------------------- picks

/** Seeded style pick over the switched-on styles; never one of the last n picks while another is on. */
export function pickStyle(enabled, history, n, rng) {
  const items = STYLE_IDS.filter((id) => enabled.includes(id)).map((id) => ({ id, weight: 1 }));
  return pickNoRepeat(items, history, Math.max(0, Math.min(n, items.length - 1)), rng)?.id ?? null;
}

/** The snap's words, only from data/posting/snap-text.json filled with whitelisted values (varsFromRow). label varies per
 *  snap (no repeat of the last text.noRepeatLast hooks), label2 is another hook (C's opener, D's tag) or null, cta comes
 *  from ctaAfter (the snap posts after the stream, so never "live now"). labels: only the save's multi-kill labels. */
export function snapTexts({ row, profile, text, history = { hooks: [], cta: [] }, rng }) {
  const vars = varsFromRow(row, profile, text);
  const hooks = text.hooks.map((h, i) => ({ id: `h${i}`, weight: h.weight, text: fillTemplate(h.text, vars) })).filter((h) => h.text && h.text.length <= 24);
  const first = pickNoRepeat(hooks, history.hooks, text.noRepeatLast ?? 3, rng);
  const rest = hooks.filter((h) => h.text !== first?.text);
  const second = rest.length ? pickNoRepeat(rest, [], 0, rng) : null;
  const ctas = (text.ctaAfter ?? []).map((c, i) => ({ id: `a${i}`, weight: 1, text: c }));
  const cta = pickNoRepeat(ctas, history.cta, 1, rng)?.text ?? null;
  const mp = text.labels?.multiPattern ? new RegExp(text.labels.multiPattern, 'i') : null;
  const labels = (Array.isArray(row?.labels) ? row.labels : []).filter((l) => typeof l === 'string' && l.length <= 40 && mp?.test(l.trim())).map((l) => l.trim().toUpperCase());
  return { label: first?.text ?? null, label2: second?.text ?? null, cta, labels };
}

// ---------------------------------------------------------------- where things are

const verOf = (name, re) => { const m = re.exec(name); return m ? [Number(m[1]), Number(m[2] ?? 0)] : null; };
const byVersionDesc = (re) => (a, b) => { const x = verOf(a, re); const y = verOf(b, re); return y[0] - x[0] || y[1] - x[1]; };
/** blender.exe of version 5 or newer (the scripts are tested on 5.3): UJWALAM_BLENDER, then the repo's .vendor (dev),
 *  then %ProgramFiles%\Blender Foundation. None ships with Ujwalam. -> path | null */
export function findBlender({ env = process.env, repo = REPO, exists = existsSync, list = readdirSync } = {}) {
  const c = [];
  if (env.UJWALAM_BLENDER) c.push(env.UJWALAM_BLENDER);
  const scan = (dir, re) => { try { for (const n of list(dir).filter((x) => (verOf(x, re)?.[0] ?? 0) >= 5).sort(byVersionDesc(re))) c.push(path.join(dir, n, 'blender.exe')); } catch { /* not there */ } };
  scan(path.join(repo, '.vendor'), /^blender-(\d+)\.(\d+)/i);
  if (env.ProgramFiles) scan(path.join(env.ProgramFiles, 'Blender Foundation'), /^Blender (\d+)\.(\d+)/i);
  return c.find((p) => { try { return exists(p); } catch { return false; } }) ?? null;
}

/** Seconds from the start of a save file to the kill: its length minus the row's anchorBack (else endBack, else 1). */
export function killAnchorSec(durationSec, row) {
  const back = Number.isFinite(row?.anchorBack) ? row.anchorBack : Number.isFinite(row?.endBack) ? row.endBack : 1;
  return Math.min(durationSec, Math.max(0, durationSec - back));
}

/** The active scene's gameplay and face regions in canvas pixels [x0, y0, x1, y1] (clipped to the canvas):
 *  game = the capture-card layer on H (else the biggest capture layer), faces = the camera layer on H and on V (direct
 *  or a duplicate of it, never a blurred one), biggest first. The face is inset 5 % per side (the rounded corners and the
 *  shadow of the layer stay out). -> { game: { canvas, rect } | null, faces: [{ canvas, rect, area }] } */
export function regionsFromProject(project) {
  const scenes = Array.isArray(project?.scenes) ? project.scenes : [];
  const scene = scenes.find((s) => s?.id === project.activeScene) ?? scenes[0];
  const layers = Array.isArray(scene?.layers) ? scene.layers : [];
  const byId = new Map(layers.map((l) => [l?.id, l]));
  const devKind = new Map((Array.isArray(project?.devices) ? project.devices : []).map((d) => [d?.id, d?.kind]));
  const canvas = new Map((Array.isArray(project?.canvases) ? project.canvases : []).map((c) => [String(c?.id).toLowerCase(), c]));
  const found = [];
  for (const l of layers) {
    const root = l?.type === 'duplicate' ? byId.get(l.source?.layer) : l;
    if (root?.type !== 'capture' || (Array.isArray(l.effects) && l.effects.some((e) => e?.type === 'blur'))) continue;
    for (const [cv, p] of Object.entries(isPlain(l.placements) ? l.placements : {})) {
      const c = canvas.get(cv.toLowerCase());
      if (!isPlain(p) || p.visible === false || !c || ![p.x, p.y, p.width, p.height].every(Number.isFinite)) continue;
      const x0 = Math.max(0, p.x); const y0 = Math.max(0, p.y); const x1 = Math.min(c.width, p.x + p.width); const y1 = Math.min(c.height, p.y + p.height);
      if (x1 - x0 < 64 || y1 - y0 < 64) continue;
      found.push({ canvas: cv.toLowerCase(), canvasSize: { width: c.width, height: c.height }, kind: devKind.get(root.source?.device) ?? null, rect: [x0, y0, x1, y1], area: (x1 - x0) * (y1 - y0) });
    }
  }
  const onH = found.filter((f) => f.canvas === 'h').sort((a, b) => b.area - a.area);
  const game = onH.find((f) => f.kind === 'capture-card') ?? onH[0] ?? null;
  const cams = found.filter((f) => f.kind === 'camera');
  const faces = (cams.length ? cams : found.filter((f) => f !== game && f.kind !== 'capture-card'))
    .map((f) => { const [x0, y0, x1, y1] = f.rect; const ix = (x1 - x0) * 0.05; const iy = (y1 - y0) * 0.05; const r = [x0 + ix, y0 + iy, x1 - ix, y1 - iy].map(Math.round); return { canvas: f.canvas, canvasSize: f.canvasSize, rect: r, area: (r[2] - r[0]) * (r[3] - r[1]) }; })
    .sort((a, b) => b.area - a.area);
  return { game: game ? { canvas: 'h', canvasSize: game.canvasSize, rect: game.rect } : null, faces };
}

// ---------------------------------------------------------------- the after-stream queue (<data>/posting/snap3d-queue.json)

export const queueFile = (dataDir) => path.join(dataDir, 'posting', 'snap3d-queue.json');
const strs = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string').slice(-64) : []);
/** { items: [{ key, row, queuedAt }], hist: { styles, hooks, cta }, n } (n = snaps picked so far: the seed offset). */
export function readQueue(file) {
  let j = null; try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet */ }
  return { items: Array.isArray(j?.items) ? j.items.filter((i) => isPlain(i) && typeof i.key === 'string' && isPlain(i.row) && typeof i.queuedAt === 'string') : [],
    hist: { styles: strs(j?.hist?.styles), hooks: strs(j?.hist?.hooks), cta: strs(j?.hist?.cta) }, n: Number.isInteger(j?.n) && j.n >= 0 ? j.n : 0 };
}
export function writeQueue(file, q) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, ...q }, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
}

// ---------------------------------------------------------------- child processes

const children = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return; exitHooked = true;
  process.once('exit', () => { for (const p of children) { try { p.kill(); } catch { /* gone */ } } });
}
/** Run one hidden child at below-normal priority. Rejects on a non-zero exit, the timeout or the abort signal. */
export function runChild(exe, args, { env, signal, timeoutMs = 20 * 60 * 1000, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('aborted'), { code: 'aborted' })); return; }
    let p;
    try { p = spawnFn(exe, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    hookExit(); children.add(p);
    try { if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    let out = ''; let err = ''; let why = null;
    const stop = (code) => { why ??= code; try { p.kill(); } catch { /* gone */ } };
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    const t = setTimeout(() => stop('timeout'), timeoutMs);
    p.stdout?.on('data', (d) => { out += d; if (out.length > 1e6) out = out.slice(-5e5); });
    p.stderr?.on('data', (d) => { err += d; if (err.length > 1e6) err = err.slice(-5e5); });
    const done = () => { clearTimeout(t); children.delete(p); signal?.removeEventListener('abort', onAbort); };
    p.on('error', (e) => { done(); reject(e); });
    p.on('close', (c) => {
      done();
      if (why) reject(Object.assign(new Error(why), { code: why }));
      else if (c === 0) resolve({ out, err });
      else reject(Object.assign(new Error(`${path.basename(exe)} exit ${c}: ${(err || out).slice(-600)}`), { code: 'exit' }));
    });
  });
}
/** ffprobe next to the given ffmpeg (same folder), else FFPROBE or PATH. */
export function ffprobeFor(ffmpeg, env = process.env) {
  if (typeof ffmpeg === 'string' && /[\\/]/.test(ffmpeg)) return path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
  return env.FFPROBE || 'ffprobe';
}

// ---------------------------------------------------------------- render

const ENCODER_ARGS = {
  h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '19', '-b:v', '16M', '-maxrate', '24M'],
  h264_mf: ['-c:v', 'h264_mf', '-b:v', '16M'],
  libopenh264: ['-c:v', 'libopenh264', '-b:v', '14M'],
  libx264: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18'],
};
export const ENCODERS = Object.freeze(Object.keys(ENCODER_ARGS));
const even = (v) => Math.round(v / 2) * 2;
const pad5 = (i) => String(i).padStart(5, '0');

async function probe(run, ffprobe, file, env, signal) {
  const { out } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file], { env, signal, timeoutMs: 60000 });
  const j = JSON.parse(out);
  const s = j.streams?.[0] ?? {};
  const d = Number(j.format?.duration);
  if (!(s.width > 0 && s.height > 0 && d > 0)) throw Object.assign(new Error('the save file cannot be read'), { code: 'probe' });
  return { width: s.width, height: s.height, duration: d };
}
/** A canvas rect scaled to the file's pixels (a save may be smaller than its canvas) -> even [x, y, w, h]. */
function fileRect(rect, canvasSize, fileSize) {
  const sx = fileSize.width / canvasSize.width; const sy = fileSize.height / canvasSize.height;
  const x = even(rect[0] * sx); const y = even(rect[1] * sy);
  return [x, y, Math.min(even((rect[2] - rect[0]) * sx), fileSize.width - x), Math.min(even((rect[3] - rect[1]) * sy), fileSize.height - y)];
}

/** Cut the gameplay (60 fps JPG + 240 fps interpolated where it plays slow), the face (2x lanczos, light denoise and
 *  sharpen) and the audio, remap them along the style's curves and write the audio (varispeed, plus impact and whoosh
 *  sounds made from the clip's own audio). -> what the Blender job needs. */
async function prep({ run, ffmpeg, env, signal, tm, fps, dur, work, game, face }) {
  const { srcOf, camOf, audioOf } = curves(tm, dur);
  const N = Math.round(dur * fps);
  let lo = Infinity; let hi = -Infinity;
  for (let i = 0; i <= N; i++) { const t = i / fps; for (const f of [srcOf, camOf, audioOf]) { const v = f(t); lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  const gs0 = Math.max(0, game.kill + lo - 0.25); const gs1 = game.kill + hi + 0.6;
  const cs0 = Math.max(0, face.kill + lo - 0.25);
  const [gx, gy, gW, gH] = game.crop; const [cx, cy, cW0, cH0] = face.crop;
  const up = cW0 < 720 ? 2 : 1; const cW = even(cW0 * up); const cH = even(cH0 * up);
  const ff = (a) => run(ffmpeg, ['-hide_banner', '-v', 'error', '-nostdin', '-threads', '4', '-y', ...a], { env, signal });
  for (const d of ['g60', 'cam', 'seq/game', 'seq/cam']) mkdirSync(path.join(work, d), { recursive: true });
  await ff(['-ss', gs0.toFixed(3), '-i', game.file, '-t', (gs1 - gs0).toFixed(3), '-vf', `fps=60,crop=${gW}:${gH}:${gx}:${gy}`, '-q:v', '2', path.join(work, 'g60', '%05d.jpg'),
    '-map', '0:a:0', '-ac', '2', '-ar', '48000', '-f', 'f32le', path.join(work, 'audio.f32')]);
  // light temporal denoise (atadenoise: in the LGPL ffmpeg builds; hqdn3d is GPL-only and missing there), then sharpen
  await ff(['-ss', cs0.toFixed(3), '-i', face.file, '-t', (gs1 - gs0).toFixed(3), '-an',
    '-vf', `fps=60,crop=${cW0}:${cH0}:${cx}:${cy},atadenoise=s=5,scale=${cW}:${cH}:flags=lanczos,unsharp=5:5:0.7:5:5:0`, '-q:v', '2', path.join(work, 'cam', '%05d.jpg')]);
  // slow windows: where the gameplay advances < 0.6 source s per output s, interpolate to 240 fps
  const slow = [];
  for (let i = 0; i < N; i++) { const t = i / fps; const sp = (srcOf(t + 1 / fps) - srcOf(t)) * fps; if (sp > 0.01 && sp < 0.6) slow.push(srcOf(t)); }
  let hiWin = null;
  if (slow.length) {
    const a = Math.max(gs0, game.kill + Math.min(...slow) - 0.1); const b = Math.min(gs1, game.kill + Math.max(...slow) + 0.15);
    hiWin = { a, b, dir: path.join(work, 'g240') }; mkdirSync(hiWin.dir, { recursive: true });
    await ff(['-ss', Math.max(0, a - 0.3).toFixed(3), '-i', game.file, '-t', (b - a + 0.6).toFixed(3), '-an',
      '-vf', `crop=${gW}:${gH}:${gx}:${gy},fps=60,minterpolate=fps=240:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`, '-q:v', '2', path.join(hiWin.dir, '%05d.jpg')]);
    hiWin.from = Math.max(0, a - 0.3);
  }
  const count = (d) => readdirSync(d).filter((f) => f.endsWith('.jpg')).length;
  const nLo = count(path.join(work, 'g60')); const nCam = count(path.join(work, 'cam')); const nHi = hiWin ? count(hiWin.dir) : 0;
  if (!nLo || !nCam) throw Object.assign(new Error('no frames cut from the save'), { code: 'prep' });
  const link = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
  const speeds = [];
  for (let i = 0; i < N; i++) {
    const t = i / fps; const abs = game.kill + srcOf(t);
    const from = hiWin && nHi && abs >= hiWin.a && abs <= hiWin.b
      ? path.join(hiWin.dir, `${pad5(Math.min(nHi, Math.max(1, Math.round((abs - hiWin.from) * 240) + 1)))}.jpg`)
      : path.join(work, 'g60', `${pad5(Math.min(nLo, Math.max(1, Math.round((abs - gs0) * 60) + 1)))}.jpg`);
    link(from, path.join(work, 'seq', 'game', `${pad5(i + 1)}.jpg`));
    link(path.join(work, 'cam', `${pad5(Math.min(nCam, Math.max(1, Math.round((face.kill + camOf(t) - cs0) * 60) + 1)))}.jpg`), path.join(work, 'seq', 'cam', `${pad5(i + 1)}.jpg`));
    speeds.push(Number(((srcOf(t + 1 / fps) - srcOf(t)) * fps).toFixed(3)));
  }
  // one anchor per save row: the kill itself is the only hit (flash spacing >= 0.34 s keeps flashes <= 3/s)
  const hits = [];
  for (const h of [0]) { const t = outTimeOf(srcOf, h, dur); if (t !== null && t > 0.15 && t < dur - 0.3 && hits.every((x) => Math.abs(x - t) >= 0.34)) hits.push(Number(t.toFixed(3))); }
  writeAudio({ work, tm, srcOf, audioOf, dur, kill: game.kill, s0: gs0, hits });
  return { N, gameSize: [gW, gH], camSize: [cW, cH], hits, speeds };
}

function writeAudio({ work, tm, srcOf, audioOf, dur, kill, s0, hits }) {
  let src = new Float32Array(0);
  try { const raw = readFileSync(path.join(work, 'audio.f32')); src = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4)); } catch { /* a save without audio: silence */ }
  const SR = 48000; const nOut = Math.round(dur * SR); const out = new Float32Array(nOut * 2);
  const at = (pos, ch) => { const i = Math.floor(pos); const f = pos - i; if (i < 0 || i + 1 >= src.length / 2) return 0; return src[i * 2 + ch] * (1 - f) + src[(i + 1) * 2 + ch] * f; };
  for (let j = 0; j < nOut; j++) { const pos = (kill + audioOf(j / SR) - s0) * SR; out[j * 2] = at(pos, 0); out[j * 2 + 1] = at(pos, 1); }
  const addBoom = (tOut, srcAbs, gain) => { // the shot itself, an octave down, low-passed, decaying: a heavy impact
    let lp0 = 0; let lp1 = 0; const a = 1 - Math.exp(-2 * Math.PI * 260 / SR);
    const len = Math.round(0.75 * SR); const start = Math.round(tOut * SR);
    for (let j = 0; j < len && start + j < nOut; j++) {
      const pos = (srcAbs - s0 - 0.01) * SR + j * 0.5; const env = Math.exp(-j / (0.22 * SR)) * Math.min(1, j / 48);
      lp0 += a * (at(pos, 0) - lp0); lp1 += a * (at(pos, 1) - lp1);
      if (start + j >= 0) { out[(start + j) * 2] += lp0 * env * gain; out[(start + j) * 2 + 1] += lp1 * env * gain; }
    }
  };
  const addSwell = (tEnd, srcAbs) => { // the next 0.6 s of the clip reversed, fading in up to the kill: a whoosh
    const len = Math.round(0.6 * SR); const end = Math.round(tEnd * SR);
    for (let j = 0; j < len; j++) {
      const o2 = end - len + j; if (o2 < 0 || o2 >= nOut) continue; const pos = (srcAbs - s0) * SR + (len - j) * 0.8;
      const env = (j / len) ** 2.2 * 0.8; out[o2 * 2] += at(pos, 0) * env; out[o2 * 2 + 1] += at(pos, 1) * env;
    }
  };
  if (tm.swell) addSwell(tm.killAt, kill);
  if (tm.boom) for (const t of hits) addBoom(t, kill + srcOf(t), 2.2);
  for (const t of tm.punches ?? []) addBoom(t, kill, 2.6);
  let peak = 1e-9; for (let j = 0; j < out.length; j++) { out[j] = Math.tanh(out[j] * 1.2); peak = Math.max(peak, Math.abs(out[j])); }
  const g = Math.min(0.89 / peak, 8); const wav = Buffer.alloc(44 + nOut * 4);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + nOut * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(SR, 24); wav.writeUInt32LE(SR * 4, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(nOut * 4, 40);
  for (let j = 0; j < nOut * 2; j++) wav.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[j] * g * 32767))), 44 + j * 2);
  writeFileSync(path.join(work, 'audio.wav'), wav);
}

/** Peak flashes per second of a rendered file (WCAG 2.3.1, services/overlay-server/flash-detect.mjs) on 1/9-scale frames. */
export async function measureFlash(file, { ffmpeg = 'ffmpeg', ffprobe = ffprobeFor(ffmpeg), env, signal, run = runChild, spawnFn = spawn } = {}) {
  const { out } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'csv=p=0', file], { env, signal, timeoutMs: 60000 });
  const [w, h, rr] = out.trim().split(','); const [a, b] = rr.split('/').map(Number);
  const sw = Math.max(16, Math.round(Number(w) / 9 / 2) * 2); const sh = Math.max(16, Math.round(Number(h) / 9 / 2) * 2);
  const an = createFlashAnalyser({ width: sw, height: sh, fps: a / (b || 1) });
  await new Promise((resolve, reject) => {
    const p = spawnFn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-vf', `scale=${sw}:${sh}:flags=area,format=rgb24`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'ignore'] });
    try { if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    const onAbort = () => { try { p.kill(); } catch { /* gone */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    let pending = Buffer.alloc(0);
    p.stdout.on('data', (d) => { pending = Buffer.concat([pending, d]); while (pending.length >= an.frameBytes) { an.push(pending.subarray(0, an.frameBytes)); pending = pending.subarray(an.frameBytes); } });
    p.on('error', reject);
    p.on('close', (c) => { signal?.removeEventListener('abort', onAbort); if (signal?.aborted) reject(Object.assign(new Error('aborted'), { code: 'aborted' })); else if (c === 0) resolve(); else reject(new Error('flash measure failed')); });
  });
  const r = an.result();
  return { peakFlashesPerSecond: r.peakFlashesPerSecond, worstKind: r.worstKind ?? null, worstWindowStartSec: r.worstWindowStartSec ?? null };
}

/**
 * One snap. o: { blender, ffmpeg, game: { file, rect, canvasSize }, face: { file, rect, canvasSize }, row (anchorBack),
 *   style ('A'..'D'), seed, texts ({ label, label2, cta, labels }), work (an empty folder of its own; removed after),
 *   out (.mp4), encoders (tried in order), maxFlashesPerSecond (<= 3), signal?, fps?, dur?, samples?, run? (seam),
 *   flash? (seam), log? }
 * The flash check runs on the finished file; over the limit, the style renders once more with its calm timing
 * (job.calm: half-strength flashes and glitch); still over -> { ok: false, reason: 'flash' } and no file.
 */
export async function renderSnap3d(o) {
  const run = o.run ?? runChild; const log = o.log ?? (() => {});
  const fps = o.fps ?? 60; const dur = o.dur ?? 6;
  const limit = Math.min(3, o.maxFlashesPerSecond ?? 3);
  const tmp = path.join(o.work, 'tmp'); mkdirSync(tmp, { recursive: true });
  const env = { ...process.env, TEMP: tmp, TMP: tmp };
  const ffprobe = o.ffprobe ?? ffprobeFor(o.ffmpeg);
  const t0 = Date.now();
  const [g, f] = await Promise.all([probe(run, ffprobe, o.game.file, env, o.signal), o.face.file === o.game.file ? null : probe(run, ffprobe, o.face.file, env, o.signal)]);
  const fInfo = f ?? g;
  const game = { file: o.game.file, kill: killAnchorSec(g.duration, o.row), crop: fileRect(o.game.rect, o.game.canvasSize, g) };
  const face = { file: o.face.file, kill: killAnchorSec(fInfo.duration, o.row), crop: fileRect(o.face.rect, o.face.canvasSize, fInfo) };
  const script = path.join(HERE, `style_${o.style.toLowerCase()}.py`);
  if (!STYLE_IDS.includes(o.style) || !existsSync(script)) throw Object.assign(new Error(`unknown snap style ${o.style}`), { code: 'style' });
  const ms = {}; let last = null;
  for (const calm of [false, true]) {
    const tm = timing(o.style, calm);
    const work = path.join(o.work, calm ? 'calm' : 'main');
    rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
    const a = Date.now();
    const p = await prep({ run, ffmpeg: o.ffmpeg, env, signal: o.signal, tm, fps, dur, work, game, face });
    const b = Date.now();
    const frames = path.join(work, 'frames'); mkdirSync(frames, { recursive: true });
    const fwd = (x) => x.replaceAll('\\', '/');
    const job = { style: o.style, seed: o.seed, fps, frames: p.N, dur, label: o.texts.label, label2: o.texts.label2, cta: o.texts.cta, labels: o.texts.labels,
      step: 1, engine: 'EEVEE', scale: 100, samples: o.samples ?? 16, calm,
      game: { first: fwd(path.join(work, 'seq', 'game', '00001.jpg')), size: p.gameSize }, cam: { first: fwd(path.join(work, 'seq', 'cam', '00001.jpg')), size: p.camSize },
      killAt: tm.killAt, punches: tm.punches ?? [], hits: p.hits, speeds: p.speeds, freeze: tm.freeze ?? null, stutter: tm.stutter ?? null, fonts: fwd(FONTS_DIR), out: fwd(frames) };
    const jobFile = path.join(work, 'job.json'); writeFileSync(jobFile, JSON.stringify(job));
    await run(o.blender, ['-b', '--factory-startup', '-P', script, '--', jobFile], { env, signal: o.signal, timeoutMs: o.blenderTimeoutMs ?? 30 * 60 * 1000 });
    const c = Date.now();
    const pngs = readdirSync(frames).filter((x) => /^f_\d+\.png$/.test(x)).sort();
    if (!pngs.length) throw Object.assign(new Error('Blender wrote no frames'), { code: 'blender' });
    const start = Number(pngs[0].match(/(\d+)/)[1]);
    let encoder = null;
    for (const e of o.encoders ?? ['h264_nvenc', 'h264_mf', 'libopenh264']) {
      if (!ENCODER_ARGS[e]) continue;
      try {
        await run(o.ffmpeg, ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-framerate', String(fps), '-start_number', String(start), '-i', path.join(frames, 'f_%05d.png'), '-i', path.join(work, 'audio.wav'),
          '-map', '0:v', '-map', '1:a', ...ENCODER_ARGS[e], '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', o.out], { env, signal: o.signal, timeoutMs: 10 * 60 * 1000 });
        encoder = e; break;
      } catch (err) { if (err?.code === 'aborted') throw err; log(`posting: 3D snap encoder ${e} failed, trying the next`); }
    }
    if (!encoder) throw Object.assign(new Error('no encoder worked'), { code: 'encode' });
    const d = Date.now();
    const flash = await (o.flash ?? measureFlash)(o.out, { ffmpeg: o.ffmpeg, ffprobe, env, signal: o.signal, run });
    const e2 = Date.now();
    ms[calm ? 'calm' : 'main'] = { prep: b - a, blender: c - b, encode: d - c, flash: e2 - d };
    last = { style: o.style, calm, flash, encoder, ms: { ...ms, total: e2 - t0 } };
    if (flash.peakFlashesPerSecond <= limit) return { ok: true, ...last };
    log(`posting: 3D snap style ${o.style}${calm ? ' (calm)' : ''} flashes ${flash.peakFlashesPerSecond}/s, over ${limit}`);
    rmSync(o.out, { force: true });
  }
  return { ok: false, reason: 'flash', ...last };
}
