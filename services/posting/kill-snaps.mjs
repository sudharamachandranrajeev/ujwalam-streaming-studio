// SPDX-License-Identifier: GPL-3.0-or-later
// SM15 (D474): kill snaps while live. Node stdlib only.
//   loadKillSnapsConfig(file)                 -> data/posting/kill-snaps.json (checked)
//   lookFilter(look, lutsDir)                 -> the CPU ffmpeg filter chain of a realism look (data/looks/<id>.json)
//   snapArgs({ ... })                         -> the ffmpeg argv of one snap (still or clip, 9:16, a CPU H.264 encoder only)
//   probeCpuEncoder(ffmpeg, candidates)       -> the first CPU encoder of data cpuEncoders this ffmpeg has (libx264, libopenh264)
//   createKillSnaps({ dataDir, story, ... })  -> { observe(outputsStatus), state() }
// Flow: observe() is called with every host outputs status (off the stream path, never awaited by it). While an output
// is live, a new row in the live clipper's newest saves.jsonl (a replay save of a kill) makes one snap: a frame (or a
// few seconds) of that save with a realism look picked by the seeded no-repeat pool, rendered by ffmpeg on the CPU at
// below-normal priority, then queued as story kind 'kill-snap' through the story poster (first post waits for the
// user's click "Allow kill snaps"). A kill is DROPPED (never queued) when a snap renders already, the per-stream cap or
// the minimum gap is hit, the stream lags (lag-pause data), or the kind is switched off. It never touches the stream.
// D492: with a Blender found and a style ticked, a kill that passes the cap and the gap is QUEUED instead and renders in 3D
// after the stream (snap3d/snap3d.mjs): only when every output has been off for quietSeconds and tools/live-check.mjs
// says off air, one at a time; an output that starts stops the render and keeps the kill queued. observe(status, full):
// status = the stream sinks (the live test), full = every sink (records too; the off-air test of the 3D runner).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';
import { createLagPause } from '../studio-ui/lag-pause.mjs';
import { socialsLine } from './reach-text.mjs';
import { createSnapPicker, ctaLayer, hookLayers, LOCAL_ELEMENTS_DIR, loadElementLibrary, loadSnapText, recipeFilters, styledSnapArgs, varsFromRow } from './snap-style.mjs';
import { GPU_ENCODER, h264Args, loadStoriesConfig, probeCpuEncoder, resolveFont, runFfmpeg } from './stories.mjs';
import { findBlender, modelsDirFor, pickStyle, queueFile, readQueue, regionsFromProject, renderSnap3d, snapTexts, STYLE_IDS, styleSwitch, writeQueue } from './snap3d/snap3d.mjs';
import { outputsOnAir } from '../studio-ui/record-clips.mjs';
import { projectFile } from '../project/store.mjs';

export { GPU_ENCODER, probeCpuEncoder };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const KILL_SNAPS_FILE = path.join(REPO, 'data', 'posting', 'kill-snaps.json');
export const LOOKS_DIR = path.join(REPO, 'data', 'looks');
export const LUTS_DIR = path.join(REPO, 'data', 'luts');
const LIVE_CHECK = path.join(REPO, 'tools', 'live-check.mjs');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const LIVE = new Set(['live', 'starting', 'retrying']);

export function loadKillSnapsConfig(file = KILL_SNAPS_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const okN = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  const looks = j?.pool?.looks;
  if (!['still', 'clip'].includes(j.mode) || !okN(j.seconds, 3, 5) || !Number.isInteger(j.maxPerStream) || !okN(j.maxPerStream, 1, 50)
    || !okN(j.minGapMinutes, 0, 240) || !Number.isInteger(j.threads) || !okN(j.threads, 1, 4) || typeof j.text !== 'string'
    || !Array.isArray(looks) || !looks.length || !looks.every((l) => typeof l?.id === 'string' && /^[a-z0-9-]+$/.test(l.id) && okN(l.weight, 0.001, 1000))
    || !Number.isInteger(j.pool.noRepeatLast) || j.pool.noRepeatLast < 0
    || !Array.isArray(j.cpuEncoders) || !j.cpuEncoders.length || !j.cpuEncoders.every((e) => typeof e === 'string' && !GPU_ENCODER.test(e))) throw new Error('kill-snaps.json is not valid');
  const st = j.style;
  if (st !== undefined && !(isPlain(st) && Array.isArray(st.filters) && st.filters.length && st.filters.every((f) => typeof f?.id === 'string' && /^[a-z0-9-]+$/.test(f.id) && okN(f.weight, 0.001, 1000)
    && (f.look === undefined || /^[a-z0-9-]+$/.test(f.look)) && (f.recipe === undefined || ['glow', 'chroma-split', 'grain', 'punch-zoom'].includes(f.recipe)))
    && isPlain(st.safe) && ['top', 'bottom', 'left', 'right'].every((k) => okN(st.safe[k], 0, 600)) && okN(st.maxFlashesPerSecond, 0, 3))) throw new Error('kill-snaps.json style is not valid');
  const s3 = j.snap3d;
  if (s3 !== undefined && !(isPlain(s3) && typeof s3.enabled === 'boolean' && Number.isInteger(s3.seed) && Number.isInteger(s3.noRepeatLast) && okN(s3.noRepeatLast, 0, 3)
    && okN(s3.quietSeconds, 0, 3600) && Number.isInteger(s3.maxQueue) && okN(s3.maxQueue, 1, 100) && okN(s3.maxAgeHours, 1, 168) && okN(s3.maxFlashesPerSecond, 0, 3)
    && Number.isInteger(s3.samples) && okN(s3.samples, 1, 64) && Array.isArray(s3.encoders) && s3.encoders.length && s3.encoders.every((e) => typeof e === 'string' && /^[a-z0-9_]+$/.test(e)))) throw new Error('kill-snaps.json snap3d is not valid');
  return j;
}

/** The first decoder of `name` this ffmpeg has (libvpx-vp9 keeps the alpha of the element WebM). -> boolean */
export function probeDecoder(ffmpeg, name, spawnFn = spawn) {
  return new Promise((resolve) => {
    let p; let txt = '';
    try { p = spawnFn(ffmpeg, ['-hide_banner', '-decoders'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return resolve(false); }
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(false); }, 15000);
    p.stdout?.on('data', (b) => { if (txt.length < 200000) txt += b; });
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('close', () => { clearTimeout(t); resolve(txt.split(/\r?\n/).some((l) => l.trim().split(/\s+/)[1] === name)); });
  });
}

// ---------------------------------------------------------------- filters

const fq = (p) => `'${String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, '')}'`;
const n2 = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0)).toFixed(3);

/** The look's effects as CPU ffmpeg filters (lut3d blended by amount, unsharp, noise, vignette). bloom and chromatic
 *  have no cheap CPU equivalent and are left out. -> string (may be '' for a look with no usable effect). */
export function lookFilter(look, lutsDir = LUTS_DIR) {
  const parts = [];
  for (const e of Array.isArray(look?.effects) ? look.effects : []) {
    if (!isPlain(e)) continue;
    if (e.type === 'lut' && e.file?.base === 'luts' && typeof e.file.rel === 'string' && /^[A-Za-z0-9._-]+\.cube$/.test(e.file.rel)) {
      const lut = `lut3d=file=${fq(path.join(lutsDir, e.file.rel))}`;
      const a = Number(e.amount ?? 1);
      parts.push(a >= 0.999 ? lut : `split[ks0][ks1];[ks1]${lut}[ks2];[ks2][ks0]blend=all_mode=normal:all_opacity=${n2(a, 0, 1)}`);
    } else if (e.type === 'sharpen') parts.push(`unsharp=5:5:${n2((e.amount ?? 0.3) * 1.5, 0, 1.5)}`);
    else if (e.type === 'clarity') parts.push(`unsharp=13:13:${n2((e.amount ?? 0.3) * 0.8, 0, 1.5)}`);
    else if (e.type === 'grain') parts.push(`noise=alls=${Math.round(Math.min(40, Math.max(0, (e.amount ?? 0.15) * 60)))}:allf=t`);
    else if (e.type === 'vignette') parts.push(`vignette=angle=${n2(0.2 + (e.amount ?? 0.25) * 1.2, 0.1, 1.5)}`);
  }
  return parts.join(',');
}

const plainText = (s) => String(s ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').slice(0, 300);

/** argv of one snap. video = the replay save; back = seconds before the file's end where the kill is. */
export function snapArgs({ video, out, mode, seconds, back, look, textFile, fontFile, threads, encoder = 'libx264' }) {
  const s = Math.max(3, Math.min(5, seconds));
  const fit = 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920';
  const txt = fontFile && textFile ? `,drawtext=fontfile=${fq(fontFile)}:textfile=${fq(textFile)}:x=(w-text_w)/2:y=h*0.10:fontsize=64:line_spacing=16:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=22` : '';
  const lk = look ? `,${look}` : '';
  const common = ['-threads', String(threads), '-filter_threads', '1', '-r', '30', ...h264Args(encoder), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out];
  if (mode === 'clip') {
    const from = Math.max(s, Number(back) + s / 2);
    return ['-y', '-v', 'error', '-sseof', `-${from.toFixed(2)}`, '-i', video, '-t', String(s), '-vf', `${fit}${lk}${txt}`, '-map', '0:v:0', '-map', '0:a:0?', ...common];
  }
  const from = Math.max(0.2, Number(back) || 0.2);
  return ['-y', '-v', 'error', '-sseof', `-${from.toFixed(2)}`, '-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(s),
    '-vf', `trim=end_frame=1,setpts=PTS-STARTPTS,${fit}${lk}${txt},tpad=stop_mode=clone:stop_duration=${s}`, '-map', '0:v:0', '-map', '1:a:0', ...common];
}

// ---------------------------------------------------------------- saves

/** The newest live clipper session folder that holds saves.jsonl, or null. */
function newestSaves(dataDir) {
  const root = path.join(dataDir, 'live-clips');
  try {
    return readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory() && existsSync(path.join(root, x.name, 'saves.jsonl')))
      .map((x) => path.join(root, x.name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
  } catch { return null; }
}
/** Rows of the newest saves.jsonl with at > after (ISO strings compare in time order). */
export function newSaveRows(dataDir, after) {
  const dir = newestSaves(dataDir);
  if (!dir) return [];
  try {
    return readFileSync(path.join(dir, 'saves.jsonl'), 'utf8').split(/\r?\n/).flatMap((l) => {
      if (!l.trim()) return [];
      try { const r = JSON.parse(l); return isPlain(r) && typeof r.at === 'string' && (!after || r.at > after) ? [r] : []; } catch { return []; }
    });
  } catch { return []; }
}
/** The existing files of a save row by canvas: { h, v } (null where none). */
export function saveFiles(row) {
  const files = Array.isArray(row?.files) ? row.files.filter((f) => typeof f?.path === 'string' && f.path && existsSync(f.path)) : [];
  const on = (cv) => files.find((f) => String(f.canvas ?? '').toLowerCase() === cv)?.path ?? null;
  return { h: on('h'), v: on('v') };
}
/** The exit code of tools/live-check.mjs (0 off air, 1 live, 2 unknown), run in a hidden child: its process check blocks. */
export function runLiveCheck(spawnFn = spawn) {
  return new Promise((resolve) => {
    let p; try { p = spawnFn(process.execPath, [LIVE_CHECK], { windowsHide: true, stdio: 'ignore' }); } catch { return resolve(2); }
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(2); }, 60000);
    p.on('error', () => { clearTimeout(t); resolve(2); });
    p.on('close', (c) => { clearTimeout(t); resolve(Number.isInteger(c) ? c : 2); });
  });
}
/** The V (9:16) file of a save row, else the H one, else null. Only existing files. */
export function saveFile(row) {
  const files = Array.isArray(row?.files) ? row.files.filter((f) => typeof f?.path === 'string' && f.path && existsSync(f.path)) : [];
  // The host names canvases "H"/"V" (replay.cpp); compare case-blind (2026-12-05 stream test: snaps came from H).
  const on = (cv) => files.find((f) => String(f.canvas ?? '').toLowerCase() === cv);
  return (on('v') ?? on('h') ?? files[0])?.path ?? null;
}

// ---------------------------------------------------------------- snaps

/**
 * D499: blender.exe for the 3D snaps, cheap to ask often. A found path is kept while the file is there; once it is gone
 * (Settings > Remove 3D snaps) or while none is found, the lookup (find: modelsDir -> path | null) runs at most every
 * 30 s, so a copy downloaded meanwhile is picked up without a restart.
 * -> { get(): path | '', forget() (look again at the next get) }
 */
export function blenderLookup({ find, exists = existsSync, nowMs = () => Date.now(), everyMs = 30000 }) {
  let at = ''; let lookedAt = -Infinity;
  const forget = () => { at = ''; lookedAt = -Infinity; };
  return {
    forget,
    get() {
      if (at && !exists(at)) forget();
      if (!at && nowMs() - lookedAt >= everyMs) { lookedAt = nowMs(); at = find() ?? ''; }
      return at;
    },
  };
}

/**
 * opts: { dataDir, story (createStoryPoster), ffmpeg?, cfg? (kill-snaps.json), storiesCfg?, nowMs?, log?, profile?: () => profile,
 *         looks?: { [id]: look } (test seam), run? (ffmpeg runner seam), lag? ({ feed, paused } seam), lutsDir?, seed?,
 *         D492: blender? (path | null; default findBlender() with the data root's models folder, D499), render3d? (renderSnap3d seam), liveCheck? (() => exit code seam),
 *         project? (() => project seam), halted? (() => true after the tray's Stop all) }
 */
export function createKillSnaps(opts) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const cfg = () => opts.cfg ?? loadKillSnapsConfig();
  const sc = () => opts.storiesCfg ?? loadStoriesConfig();
  const run = opts.run ?? runFfmpeg;
  const lag = opts.lag ?? (() => { try { return createLagPause({ now: nowMs }); } catch { return null; } })();
  const c0 = cfg();
  const pool = createPool({ items: c0.pool.looks, noRepeatLast: c0.pool.noRepeatLast, rng: mulberry32(opts.seed ?? c0.seed ?? 1) });
  const tmpDir = path.join(opts.dataDir, 'posting', 'story-tmp');
  let encoder = opts.encoder ?? null; // probed once (off the stream path) on the first snap
  let stream = null; // { key, since (ISO), seen (ISO of the newest row handled), count, lastAt (ms) }
  let running = false;
  const stats = { made: 0, dropped: {} };
  const drop = (why) => { stats.dropped[why] = (stats.dropped[why] ?? 0) + 1; log(`posting: kill snap dropped (${why})`); return why; };

  const readLook = (id) => {
    if (opts.looks) return opts.looks[id] ?? null;
    try { return JSON.parse(readFileSync(path.join(LOOKS_DIR, `${id}.json`), 'utf8')); } catch { return null; }
  };
  const isLive = (st) => isPlain(st) && Array.isArray(st.sinks) && st.sinks.some((s) => isPlain(s) && (s.active === true || LIVE.has(s.state)));
  const kindOn = () => sc().storyKinds?.['kill-snap'] !== false && opts.story.gate.switchOn('kill-snap');

  async function make(row, key) {
    const c = cfg();
    const video = saveFile(row);
    if (!video) { drop('no-file'); return; }
    // before the user's click "Allow kill snaps": no render (no CPU spent), only a draft marker so the button shows
    if (!opts.story.gate.allowed('kill-snap')) { opts.story.enqueueSnap(`${key}:${row.at}`, null); log('posting: kill snap waits for "Allow kill snaps"'); return; }
    encoder ??= await probeCpuEncoder(opts.ffmpeg ?? 'ffmpeg', c.cpuEncoders);
    if (!encoder) { drop('no-cpu-encoder'); return; }
    mkdirSync(tmpDir, { recursive: true });
    const stamp = nowMs();
    const out = path.join(tmpDir, `k-${stamp}.mp4`);
    const back = Number.isFinite(row.anchorBack) ? row.anchorBack : Number.isFinite(row.endBack) ? row.endBack : 1;
    let profile = {}; try { profile = opts.profile?.() ?? {}; } catch { /* no profile values */ }
    const styled = styleOn(c);
    const files = [];
    let ok = false; let meta;
    try {
      if (styled) {
        const r = await styledRender({ c, row, video, out, back, profile, stamp, files });
        ok = r.ok; meta = r.meta;
      } else {
        const lookId = pool.pick();
        const look = readLook(lookId);
        const textFile = path.join(tmpDir, `k-${stamp}.txt`); files.push(textFile);
        let text = c.text; try { const s = socialsLine(profile); if (s) text = `${text}\n${s}`; } catch { /* text only */ }
        writeFileSync(textFile, plainText(text));
        ok = await run(opts.ffmpeg ?? 'ffmpeg', snapArgs({ video, out, mode: c.mode, seconds: c.seconds, back, look: look ? lookFilter(look, opts.lutsDir) : '', textFile, fontFile: resolveFont(sc().fontCandidates), threads: c.threads, encoder }), c.ffmpegTimeoutMs ?? 90000);
        meta = { look: lookId };
      }
    } finally { for (const f of files) { try { rmSync(f, { force: true }); } catch { /* ignore */ } } }
    if (!ok) { drop('render-failed'); return; }
    stats.made++;
    const added = opts.story.enqueueSnap(`${key}:${row.at}`, out, meta);
    log(`posting: kill snap made (${Object.entries(meta).map(([k, v]) => `${k} ${v}`).join(', ')})`);
    if (added) await opts.story.pass(null, { kinds: ['kill-snap'] });
  }

  // ---- D490: the new snap style (switch 'kill-snap-style', on unless the user switched it off) ----
  let picker = null; let vp9 = opts.vp9 ?? null;
  const styleOn = (c) => isPlain(c.style) && c.style.enabled !== false && opts.story.gate.switchOn('kill-snap-style');
  async function styledRender({ c, row, video, out, back, profile, stamp, files }) {
    const st = c.style;
    const text = opts.snapText ?? loadSnapText();
    picker ??= createSnapPicker({ style: st, text, rng: mulberry32(opts.seed ?? st.seed ?? 1) });
    vp9 ??= await probeDecoder(opts.ffmpeg ?? 'ffmpeg', 'libvpx-vp9');
    const lib = opts.library ?? loadElementLibrary([path.join(opts.dataDir, 'posting', 'snap-elements'), LOCAL_ELEMENTS_DIR], { maxFlashesPerSecond: st.maxFlashesPerSecond });
    const vars = varsFromRow(row, profile, text);
    // without the VP9 decoder the element's alpha is lost (a black box): no element then
    const p = picker.pick({ vars, elements: vp9 ? lib.elements : [] });
    const look = p.filter.look ? readLook(p.filter.look) : null;
    const recipe = p.filter.recipe ? recipeFilters(p.filter.recipe, st.recipes?.[p.filter.recipe]) : undefined;
    const element = p.element ? { file: path.join(lib.dir, p.element.file), place: p.element.place, hold: p.element.hold === true } : null;
    const band = p.element?.slot === 'top' ? 'lower' : 'top';
    const layers = p.hook ? hookLayers(p.textStyle, p.hook, band, text.bands, st.safe) : [];
    layers.push(ctaLayer(p.cta, text.ctaStyle));
    let social = ''; try { social = socialsLine(profile) ?? ''; } catch { /* none */ }
    if (social) {
      const cta = layers[layers.length - 1];
      const sl = ctaLayer(plainText(social).slice(0, 60), { ...text.ctaStyle, size: Math.round(text.ctaStyle.size * 0.78), y: cta.y + cta.h + 8 }, 0.55);
      if (sl.y + sl.h <= 1920 - st.safe.bottom && sl.w <= 1080 - st.safe.left - st.safe.right) layers.push(sl);
    }
    const tf = (i) => path.join(tmpDir, `k-${stamp}-${i}.txt`);
    layers.forEach((L, i) => { writeFileSync(tf(i), plainText(L.text)); files.push(tf(i)); });
    const args = styledSnapArgs({ video, out, mode: c.mode, seconds: c.seconds, back, look: look ? lookFilter(look, opts.lutsDir) : '', recipe, element, elementDelay: st.elementDelaySec ?? 0.1,
      layers, textFile: tf, threads: c.threads, encoderArgs: h264Args(encoder) });
    const ok = await run(opts.ffmpeg ?? 'ffmpeg', args, c.ffmpegTimeoutMs ?? 90000);
    return { ok, meta: { look: p.filter.id, element: p.element?.id ?? 'none', text: p.textStyle.id } };
  }

  // ---- D492: 3D snaps, queued while live and rendered after the stream ----
  // D499: looked up again while there is none (Settings can download it while the app runs) or the one found is gone
  // (Remove 3D snaps); the downloaded copy sits in <data root>\models next to this data folder
  const lookup = blenderLookup({ find: () => findBlender({ modelsDir: modelsDirFor({ dataDir: opts.dataDir }) }), nowMs });
  const blender = () => (opts.blender !== undefined ? opts.blender : lookup.get());
  const qFile = queueFile(opts.dataDir);
  const stylesOn = () => STYLE_IDS.filter((id) => opts.story.gate.switchOn(styleSwitch(id)));
  const use3d = (c) => isPlain(c.snap3d) && c.snap3d.enabled === true && !!blender() && stylesOn().length > 0;
  let lastOnAir = nowMs(); // the runner also waits quietSeconds after the app starts
  let retryAt = 0; let job3d = null;

  function queue3d(row, key, c) {
    const id = `${key}:${row.at}`;
    // before the user's click "Allow kill snaps": no queue, only the draft marker so the button shows
    if (!opts.story.gate.allowed('kill-snap')) { opts.story.enqueueSnap(id, null); log('posting: kill snap waits for "Allow kill snaps"'); return 'queued'; }
    const q = readQueue(qFile);
    if (q.items.some((i) => i.key === id)) return 'queued';
    const keep = { at: row.at, labels: Array.isArray(row.labels) ? row.labels.filter((l) => typeof l === 'string').slice(0, 12) : [], anchorBack: row.anchorBack, endBack: row.endBack,
      files: (Array.isArray(row.files) ? row.files : []).filter((f) => typeof f?.path === 'string').map((f) => ({ canvas: f.canvas, path: f.path })) };
    q.items.push({ key: id, row: keep, queuedAt: new Date(nowMs()).toISOString() });
    while (q.items.length > c.snap3d.maxQueue) { q.items.shift(); drop('queue-full'); }
    writeQueue(qFile, q);
    log('posting: kill snap queued for a 3D render after the stream');
    return 'queued';
  }

  function readProject() {
    if (opts.project) return opts.project();
    try { return JSON.parse(readFileSync(projectFile(opts.dataDir, 'alpha'), 'utf8')); } catch { return null; } // the studio's one project (studio-ui/alpha.mjs)
  }

  /** The oldest queued kill, rendered in 3D. Only called off air; checks live-check first. */
  async function render3d(c, signal) {
    const s3 = c.snap3d;
    const code = await (opts.liveCheck ?? runLiveCheck)();
    if (code !== 0) { retryAt = nowMs() + 60 * 1000; log(`posting: 3D kill snap waits (live-check: ${code === 1 ? 'live' : 'unknown'})`); return; }
    if (signal.aborted) return;
    const q = readQueue(qFile);
    const item = q.items[0];
    if (!item) return;
    const finish = (why) => { const q2 = readQueue(qFile); q2.items = q2.items.filter((i) => i.key !== item.key); writeQueue(qFile, q2); if (why) drop(why); };
    if (nowMs() - Date.parse(item.queuedAt) > s3.maxAgeHours * 3600 * 1000) return finish('too-old');
    if (!kindOn()) return finish('switched-off');
    const files = saveFiles(item.row);
    if (!files.h) return finish('no-file');
    const project = readProject();
    const reg = project ? regionsFromProject(project) : null;
    const face = reg?.faces.find((f) => !!files[f.canvas]);
    if (!reg?.game || !face) return finish('no-layout');
    const rng = mulberry32(s3.seed + q.n);
    const style = pickStyle(stylesOn(), q.hist.styles, s3.noRepeatLast, rng);
    const text = opts.snapText ?? loadSnapText();
    let profile = {}; try { profile = opts.profile?.() ?? {}; } catch { /* no profile values */ }
    const texts = snapTexts({ row: item.row, profile, text, history: q.hist, rng });
    if (!style || !texts.label || !texts.cta) return finish('no-text');
    const seed = s3.seed + q.n; q.n++;
    writeQueue(qFile, { ...readQueue(qFile), hist: q.hist, n: q.n }); // the picks count even when the render fails
    const stamp = nowMs();
    const work = path.join(opts.dataDir, 'posting', 'snap3d-work', `j-${stamp}`);
    mkdirSync(tmpDir, { recursive: true });
    const out = path.join(tmpDir, `k3-${stamp}.mp4`);
    let r;
    const exe = blender();
    if (!exe) { log('posting: 3D kill snap waits (no Blender now); it stays queued'); return; }
    try {
      r = await (opts.render3d ?? renderSnap3d)({ blender: exe, ffmpeg: opts.ffmpeg ?? 'ffmpeg', row: item.row, style, seed, texts, work, out, log, signal,
        game: { file: files.h, rect: reg.game.rect, canvasSize: reg.game.canvasSize }, face: { file: files[face.canvas], rect: face.rect, canvasSize: face.canvasSize },
        encoders: s3.encoders, maxFlashesPerSecond: s3.maxFlashesPerSecond, samples: s3.samples });
    } catch (e) {
      if (e?.code === 'aborted') { rmSync(out, { force: true }); log('posting: 3D kill snap stopped (an output started); it stays queued'); return; }
      r = { ok: false, reason: String(e?.code ?? e?.name ?? 'error').slice(0, 40) };
    } finally { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } }
    // D499: Blender removed (Settings > Remove 3D snaps) during the render: the kill stays queued for the next Blender
    if (!r?.ok && opts.blender === undefined && !existsSync(exe)) { rmSync(out, { force: true }); lookup.forget(); log('posting: 3D kill snap stopped (Blender was removed); it stays queued'); return; }
    if (!r?.ok) { rmSync(out, { force: true }); return finish(r?.reason === 'flash' ? 'flash' : 'render-failed'); }
    finish(null);
    stats.made++;
    const meta = { style, calm: r.calm === true, flashes: r.flash?.peakFlashesPerSecond ?? null };
    const added = opts.story.enqueueSnap(item.key, out, meta);
    log(`posting: kill snap made in 3D (style ${style}${meta.calm ? ', calm' : ''}, ${meta.flashes} flashes/s)`);
    if (added) await opts.story.pass(null, { kinds: ['kill-snap'] });
  }

  /** Off air: start the oldest queued 3D snap when every output has been off for quietSeconds. Never waits for it. */
  function runQueued() {
    if (job3d || opts.halted?.()) return;
    const c = cfg();
    if (!use3d(c) || nowMs() - lastOnAir < c.snap3d.quietSeconds * 1000 || nowMs() < retryAt) return;
    if (!readQueue(qFile).items.length) return;
    const ctl = new AbortController(); job3d = ctl;
    Promise.resolve().then(() => render3d(c, ctl.signal))
      .catch((e) => log(`posting: 3D kill snap failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`)).finally(() => { job3d = null; });
  }

  /** One kill (save row) -> 'started', 'queued' (3D, after the stream) or the reason it was dropped. Exposed for tests through observe(). */
  function consider(row) {
    const c = cfg();
    if (!kindOn()) return drop('switched-off');
    const three = use3d(c);
    if (!three && running) return drop('busy');
    if (!three && lag?.paused?.()) return drop('stream-lag');
    if (stream.count >= c.maxPerStream) return drop('stream-cap');
    if (stream.lastAt !== null && nowMs() - stream.lastAt < c.minGapMinutes * 60 * 1000) return drop('min-gap');
    stream.count++; stream.lastAt = nowMs();
    if (three) return queue3d(row, stream.key, c);
    running = true;
    const key = stream.key;
    Promise.resolve().then(() => make(row, key)).catch((e) => log(`posting: kill snap failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`)).finally(() => { running = false; });
    return 'started';
  }

  /** Called with every outputs status (status: stream sinks; full: every sink, default status). Never throws and never
   *  waits for a render. -> array of decisions (for tests). */
  function observe(status, full = status) {
    try {
      try { lag?.feed?.(status); } catch { /* no lag data: no pause */ }
      let onAir = true; try { onAir = isLive(status) || outputsOnAir(full); } catch { /* unknown = on air */ }
      if (onAir) { lastOnAir = nowMs(); if (job3d && !job3d.signal.aborted) job3d.abort(); }
      if (opts.halted?.() && job3d && !job3d.signal.aborted) job3d.abort();
      if (!isLive(status)) { stream = null; if (!onAir) runQueued(); return []; }
      if (!stream) { const t = new Date(nowMs()).toISOString(); stream = { key: `s${nowMs()}`, since: t, seen: t, count: 0, lastAt: null }; return []; }
      const rows = newSaveRows(opts.dataDir, stream.seen);
      if (!rows.length) return [];
      stream.seen = rows.reduce((m, r) => (r.at > m ? r.at : m), stream.seen);
      // only the newest kill can become a snap; older rows of the same read are dropped (a snap is about now)
      const res = rows.slice(0, -1).map(() => drop('older'));
      res.push(consider(rows[rows.length - 1]));
      return res;
    } catch (e) { log(`posting: kill snap check failed (${String(e?.code ?? 'error').slice(0, 40)})`); return []; }
  }
  return { observe, state: () => ({ running, rendering3d: !!job3d, queued3d: readQueue(qFile).items.length, stream: stream ? { count: stream.count, lastAt: stream.lastAt } : null, ...stats, dropped: { ...stats.dropped } }) };
}
