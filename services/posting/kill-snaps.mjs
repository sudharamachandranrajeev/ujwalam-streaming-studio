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
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';
import { createLagPause } from '../studio-ui/lag-pause.mjs';
import { socialsLine } from './reach-text.mjs';
import { loadStoriesConfig, resolveFont, runFfmpeg } from './stories.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const KILL_SNAPS_FILE = path.join(REPO, 'data', 'posting', 'kill-snaps.json');
export const LOOKS_DIR = path.join(REPO, 'data', 'looks');
export const LUTS_DIR = path.join(REPO, 'data', 'luts');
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
  return j;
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
  const common = ['-threads', String(threads), '-filter_threads', '1', '-r', '30', '-c:v', encoder, ...(encoder === 'libx264' ? ['-preset', 'veryfast', '-crf', '23'] : ['-b:v', '6M']), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out];
  if (mode === 'clip') {
    const from = Math.max(s, Number(back) + s / 2);
    return ['-y', '-v', 'error', '-sseof', `-${from.toFixed(2)}`, '-i', video, '-t', String(s), '-vf', `${fit}${lk}${txt}`, '-map', '0:v:0', '-map', '0:a:0?', ...common];
  }
  const from = Math.max(0.2, Number(back) || 0.2);
  return ['-y', '-v', 'error', '-sseof', `-${from.toFixed(2)}`, '-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(s),
    '-vf', `trim=end_frame=1,setpts=PTS-STARTPTS,${fit}${lk}${txt},tpad=stop_mode=clone:stop_duration=${s}`, '-map', '0:v:0', '-map', '1:a:0', ...common];
}

/** The first CPU H.264 encoder of `candidates` (data: cpuEncoders) that this ffmpeg has, or null. Never a GPU one. */
export const GPU_ENCODER = /nvenc|cuda|qsv|amf|vaapi|vulkan|d3d1[12]va|_mf$|videotoolbox/i;
export function probeCpuEncoder(ffmpeg, candidates, spawnFn = spawn) {
  const want = (Array.isArray(candidates) ? candidates : []).filter((c) => typeof c === 'string' && /^[a-z0-9_]+$/.test(c) && !GPU_ENCODER.test(c));
  return new Promise((resolve) => {
    let p; let txt = '';
    try { p = spawnFn(ffmpeg, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return resolve(null); }
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(null); }, 15000);
    p.stdout?.on('data', (b) => { if (txt.length < 200000) txt += b; });
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('close', () => { clearTimeout(t); const have = new Set(txt.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[1]).filter(Boolean)); resolve(want.find((c) => have.has(c)) ?? null); });
  });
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
/** The V (9:16) file of a save row, else the H one, else null. Only existing files. */
export function saveFile(row) {
  const files = Array.isArray(row?.files) ? row.files.filter((f) => typeof f?.path === 'string' && f.path && existsSync(f.path)) : [];
  return (files.find((f) => f.canvas === 'v') ?? files.find((f) => f.canvas === 'h') ?? files[0])?.path ?? null;
}

// ---------------------------------------------------------------- snaps

/**
 * opts: { dataDir, story (createStoryPoster), ffmpeg?, cfg? (kill-snaps.json), storiesCfg?, nowMs?, log?, profile?: () => profile,
 *         looks?: { [id]: look } (test seam), run? (ffmpeg runner seam), lag? ({ feed, paused } seam), lutsDir?, seed? }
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
    const lookId = pool.pick();
    const look = readLook(lookId);
    encoder ??= await probeCpuEncoder(opts.ffmpeg ?? 'ffmpeg', c.cpuEncoders);
    if (!encoder) { drop('no-cpu-encoder'); return; }
    mkdirSync(tmpDir, { recursive: true });
    const out = path.join(tmpDir, `k-${nowMs()}.mp4`);
    const textFile = path.join(tmpDir, `k-${nowMs()}.txt`);
    let text = c.text; try { const s = socialsLine(opts.profile?.() ?? {}); if (s) text = `${text}\n${s}`; } catch { /* text only */ }
    writeFileSync(textFile, plainText(text));
    let ok = false;
    try {
      const back = Number.isFinite(row.anchorBack) ? row.anchorBack : Number.isFinite(row.endBack) ? row.endBack : 1;
      ok = await run(opts.ffmpeg ?? 'ffmpeg', snapArgs({ video, out, mode: c.mode, seconds: c.seconds, back, look: look ? lookFilter(look, opts.lutsDir) : '', textFile, fontFile: resolveFont(sc().fontCandidates), threads: c.threads, encoder }), c.ffmpegTimeoutMs ?? 90000);
    } finally { try { rmSync(textFile, { force: true }); } catch { /* ignore */ } }
    if (!ok) { drop('render-failed'); return; }
    stats.made++;
    const added = opts.story.enqueueSnap(`${key}:${row.at}`, out, { look: lookId });
    log(`posting: kill snap made (look ${lookId})`);
    if (added) await opts.story.pass(null, { kinds: ['kill-snap'] });
  }

  /** One kill (save row) -> 'started' or the reason it was dropped. Exposed for tests through observe(). */
  function consider(row) {
    const c = cfg();
    if (!kindOn()) return drop('switched-off');
    if (running) return drop('busy');
    if (lag?.paused?.()) return drop('stream-lag');
    if (stream.count >= c.maxPerStream) return drop('stream-cap');
    if (stream.lastAt !== null && nowMs() - stream.lastAt < c.minGapMinutes * 60 * 1000) return drop('min-gap');
    running = true; stream.count++; stream.lastAt = nowMs();
    const key = stream.key;
    Promise.resolve().then(() => make(row, key)).catch((e) => log(`posting: kill snap failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`)).finally(() => { running = false; });
    return 'started';
  }

  /** Called with every outputs status. Never throws and never waits for a render. -> array of decisions (for tests). */
  function observe(status) {
    try {
      try { lag?.feed?.(status); } catch { /* no lag data: no pause */ }
      if (!isLive(status)) { stream = null; return []; }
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
  return { observe, state: () => ({ running, stream: stream ? { count: stream.count, lastAt: stream.lastAt } : null, ...stats, dropped: { ...stats.dropped } }) };
}
