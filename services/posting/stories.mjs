// SPDX-License-Identifier: GPL-3.0-or-later
// D472: Instagram stories (SM12 a story for each reel, SM10/D going-live and stream-ended stories). Node stdlib only.
//   loadStoriesConfig(file)            -> data/posting/stories.json (checked)
//   createStoryGate(dataDir)           -> the user's one click per kind: { allowed(kind), allow(kind), state() }
//   createStoryQueue(file, nowMs)      -> <data>/posting/instagram-stories.json: items { id, kind, state, ... } (no token, no chat text)
//   renderTeaser / renderCard          -> ffmpeg 9:16 videos (no console window, below-normal priority); `run` is a test seam
//   createStoryPoster(opts)            -> { enqueueReel(reelId), enqueueNow(kind, payload), enqueueSnap(key, file), pass(store, { kinds, live }), summary(), allow(kind) }
// Rules: stories use media_type=STORIES with the Reels resumable upload (publishReel, mediaType STORIES; UNVERIFIED for
// video stories on the real account). The FIRST real post of each gate kind waits for the user's click: until then items
// are drafts. A story never posts while a stream is live except the going-live ones (they are the point and are small).
// Story text is made by the app (data/posting/stories.json + the socials line); chat and viewer text never enters it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSafePages } from './safe-pages.mjs';
import { InstagramError, loadIgConfig, publishReel } from './instagram.mjs';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STORIES_FILE = path.join(REPO, 'data', 'posting', 'stories.json');
export const STORY_QUEUE_NAME = 'instagram-stories.json';
export const APPROVALS_NAME = 'story-approvals.json';
/** Item kind -> the approval the user gives once. */
export const GATE_OF = Object.freeze({ 'reel-story': 'story', 'clip-story': 'story', 'golive-story': 'golive-story', 'ended-story': 'golive-story', 'facebook-post': 'facebook-post', 'reshare-story': 'reshare', 'news-story': 'news-story', 'kill-snap': 'kill-snap' });
export const GATE_TEXT = Object.freeze({
  'story': 'Allow automatic stories',
  'golive-story': 'Allow going-live stories',
  'facebook-post': 'Allow Facebook Page posts',
  'reshare': 'Allow reshares',
  'news-story': 'Allow news stories',
  'kill-snap': 'Allow kill snaps',
});
/** D490: user switches that are not a story kind (no gate, no queue items): 'kill-snap-style' = the new snap look.
 *  D492: 'snap-style-a'..'snap-style-d' = the ticks of the 3D snap styles (all on unless unticked). */
export const SWITCH_ONLY = Object.freeze(['kill-snap-style', 'snap-style-a', 'snap-style-b', 'snap-style-c', 'snap-style-d']);
/** A known switch: a story kind or a switch-only key. */
export const isSwitch = (kind) => !!GATE_OF[kind] || SWITCH_ONLY.includes(kind);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const iso = (t) => new Date(t).toISOString();
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const DAY = 24 * 3600 * 1000;

export function loadStoriesConfig(file = STORIES_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const okN = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!okN(j.perDayMax, 1, 50) || !okN(j.teaserSeconds, 3, 60) || !isPlain(j.goLive) || !okN(j.goLive.stableSeconds, 10, 600) || typeof j.teaserText !== 'string') throw new Error('stories.json is not valid');
  if (j.clipStorySeconds !== undefined && !okN(j.clipStorySeconds, 3, 60)) throw new Error('stories.json clipStorySeconds must be a whole number from 3 to 60');
  if (j.prompts !== undefined && !(isPlain(j.prompts) && Array.isArray(j.prompts.items) && j.prompts.items.every((s) => typeof s === 'string' && s.trim() && s.length <= 60))) throw new Error('stories.json prompts are not valid');
  return j;
}

/** D475 S5: the drawn-on reply prompt for reel teasers (the API cannot publish poll or question stickers). Seeded pool,
 *  no repeat of the last N; rebuilt when the prompt list in the data changes. -> () => text | null */
export function createPromptPicker() {
  let key = null; let pool = null;
  return (cfg) => {
    const items = isPlain(cfg?.prompts) && Array.isArray(cfg.prompts.items) ? cfg.prompts.items : [];
    if (!items.length) return null;
    const k = JSON.stringify(items);
    if (k !== key) {
      key = k;
      const noRepeatLast = Math.min(Number.isInteger(cfg.prompts.noRepeatLast) ? cfg.prompts.noRepeatLast : 2, items.length - 1);
      pool = createPool({ items: items.map((id) => ({ id, weight: 1 })), noRepeatLast: Math.max(0, noRepeatLast), rng: mulberry32(Number.isInteger(cfg.prompts.seed) ? cfg.prompts.seed : 1) });
    }
    return pool.pick();
  };
}

const writeJsonAtomic = (file, obj) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, `${JSON.stringify(obj, null, 2)}\n`); renameSync(`${file}.tmp`, file); };
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

/** The user's one click per kind, kept in local settings (<data>/posting/story-approvals.json). */
export function createStoryGate(dataDir, nowMs = () => Date.now()) {
  const file = path.join(dataDir, 'posting', APPROVALS_NAME);
  const read = () => { const j = readJson(file); return { allowed: isPlain(j?.allowed) ? j.allowed : {}, off: isPlain(j?.off) ? j.off : {}, note: typeof j?.note === 'string' ? j.note.slice(0, 200) : '' }; };
  return {
    allowed: (gate) => typeof read().allowed[gate] === 'string',
    allow(gate) { if (!GATE_TEXT[gate]) return false; const s = read(); if (!s.allowed[gate]) s.allowed[gate] = iso(nowMs()); writeJsonAtomic(file, { version: 1, ...s }); return true; },
    /** The user's own switch per item kind (inline in the manager); a kind is on unless switched off here or in the data. */
    switchOn: (kind) => read().off[kind] !== true,
    setSwitch(kind, on) { if (!isSwitch(kind)) return false; const s = read(); if (on) delete s.off[kind]; else s.off[kind] = true; writeJsonAtomic(file, { version: 1, ...s }); return true; },
    /** A plain one-line note for the manager (e.g. "Reconnect Facebook to allow posts"); '' clears it. */
    setNote(text) { const s = read(); s.note = typeof text === 'string' ? text.slice(0, 200) : ''; writeJsonAtomic(file, { version: 1, ...s }); },
    state: () => { const s = read(); return { off: s.off, allowed: Object.fromEntries(Object.keys(GATE_TEXT).map((k) => [k, typeof s.allowed[k] === 'string'])), note: s.note }; },
  };
}

/** The story job list. Items: { id, kind, state: draft|waiting|posting|done|failed|dropped, payload?, dueAt, postedAt?, reason? }. */
export function createStoryQueue(file, nowMs = () => Date.now()) {
  const load = () => { const j = readJson(file); return { items: Array.isArray(j?.items) ? j.items.filter((i) => isPlain(i) && typeof i.id === 'string') : [] }; };
  const save = (d) => writeJsonAtomic(file, { version: 1, items: d.items });
  return {
    items: () => load().items,
    get: (id) => load().items.find((i) => i.id === id) ?? null,
    add(item) { const d = load(); if (d.items.some((i) => i.id === item.id)) return false; d.items.push({ createdAt: iso(nowMs()), ...item }); save(d); return true; },
    patch(id, p) { const d = load(); const i = d.items.find((x) => x.id === id); if (!i) return false; Object.assign(i, p); save(d); return true; },
    /** Keeps the newest `max` drafts; older ones are dropped. */
    trimDrafts(max) { const d = load(); const dr = d.items.filter((i) => i.state === 'draft').sort((a, b) => (ms(b.createdAt) ?? 0) - (ms(a.createdAt) ?? 0)); for (const i of dr.slice(max)) { i.state = 'dropped'; i.reason = 'too-many-drafts'; } save(d); },
  };
}

// ---------------------------------------------------------------- ffmpeg

const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
export function runFfmpeg(ffmpeg, args, timeoutMs, spawnFn = spawn) {
  return new Promise((resolve) => {
    let p; try { p = spawnFn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true }); } catch { return resolve(false); }
    try { if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(false); }, timeoutMs);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('close', (c) => { clearTimeout(t); resolve(c === 0); });
  });
}
/** The first existing font of data fontCandidates (repo-relative, or %WINDIR%), or null (then no text is drawn). */
export function resolveFont(candidates, { repo = REPO, env = process.env } = {}) {
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (typeof c !== 'string' || !c) continue;
    const abs = c.includes('%WINDIR%') ? (env.WINDIR ? c.replace('%WINDIR%', env.WINDIR) : null) : path.resolve(repo, c);
    if (abs && existsSync(abs)) return abs;
  }
  return null;
}
// The bundled ffmpeg and the winget one are LGPL builds without libx264 (2026-12-02): every story render probes once for
// the first CPU H.264 encoder it has (libx264, else libopenh264) and uses it; never a GPU encoder (live budget).
export const CPU_ENCODERS = Object.freeze(['libx264', 'libopenh264']);
/** -c:v args of a CPU H.264 encoder: libx264 by quality, others by bitrate. */
export const h264Args = (encoder = 'libx264') => ['-c:v', encoder, ...(encoder === 'libx264' ? ['-preset', 'veryfast', '-crf', '23'] : ['-b:v', '6M'])];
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

const textFilter = (textFile, fontFile) => `drawtext=fontfile='${esc(fontFile)}':textfile='${esc(textFile)}':x=(w-text_w)/2:y=h*0.12:fontsize=64:line_spacing=18:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=24`;
const plainText = (s) => String(s ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').slice(0, 300);

/** First `seconds` of a reel as a 9:16 story with the text on top. -> true | false. `run` is the test seam. */
export async function renderTeaser({ ffmpeg, video, out, seconds, text, fontFile, tmpDir, timeoutMs = 120000, run = runFfmpeg, encoder = 'libx264' }) {
  mkdirSync(tmpDir, { recursive: true });
  const tf = path.join(tmpDir, `t-${process.pid}-${Date.now()}.txt`);
  writeFileSync(tf, plainText(text));
  try {
    const vf = `scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2${fontFile ? `,${textFilter(tf, fontFile)}` : ''}`;
    return await run(ffmpeg, ['-y', '-v', 'error', '-i', video, '-t', String(seconds), '-vf', vf, '-r', '30', ...h264Args(encoder), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], timeoutMs);
  } finally { try { rmSync(tf, { force: true }); } catch { /* ignore */ } }
}
/** A plain text card video (live now / stream ended). -> true | false. */
export async function renderCard({ ffmpeg, out, seconds, text, fontFile, tmpDir, timeoutMs = 120000, run = runFfmpeg, encoder = 'libx264' }) {
  mkdirSync(tmpDir, { recursive: true });
  const tf = path.join(tmpDir, `c-${process.pid}-${Date.now()}.txt`);
  writeFileSync(tf, plainText(text));
  try {
    return await run(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=0x101820:s=1080x1920:r=30:d=${seconds}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(seconds), ...(fontFile ? ['-vf', textFilter(tf, fontFile).replace('y=h*0.12', 'y=(h-text_h)/2')] : []),
      ...h264Args(encoder), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', out], timeoutMs);
  } finally { try { rmSync(tf, { force: true }); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------- poster

/**
 * opts: { dataDir, auth, ffmpeg, cfg? (instagram.json), storiesCfg?, fetchImpl?, endpoints?, sleep?, nowMs?, log?, gate?, render?: { teaser, card } (test seam),
 *         liveBlock?: async () => string|null, facebook?: { postToPage } }
 */
export function createStoryPoster(opts) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const sc = () => opts.storiesCfg ?? loadStoriesConfig();
  const promptFor = createPromptPicker();
  const queue = createStoryQueue(path.join(opts.dataDir, 'posting', STORY_QUEUE_NAME), nowMs);
  const gate = opts.gate ?? createStoryGate(opts.dataDir, nowMs);
  const tmpDir = path.join(opts.dataDir, 'posting', 'story-tmp');
  const render = opts.render ?? { teaser: renderTeaser, card: renderCard };
  let encoderP = null; // probed once per poster; no CPU H.264 encoder found -> libx264, and the render reports its own failure
  // injected renders (tests) never spawn the probe
  const cpuEncoder = async () => (opts.encoder ?? (opts.render ? null : await (encoderP ??= probeCpuEncoder(opts.ffmpeg ?? 'ffmpeg', CPU_ENCODERS)))) ?? 'libx264';
  const kindOn = (kind) => sc().storyKinds?.[kind] !== false && gate.switchOn(kind);
  // reel teasers and overflow clip stories (D475 S3) share one daily count
  const COUNTED = new Set(['reel-story', 'clip-story']);
  const doneToday = () => queue.items().filter((i) => i.state === 'done' && COUNTED.has(i.kind) && ms(i.postedAt) !== null && nowMs() - ms(i.postedAt) < DAY).length;

  /** SM12: one story per posted reel (never twice for the same reel). Kept as a draft until the user allows stories. */
  function enqueueReel(reelId) {
    if (!kindOn('reel-story')) return false;
    const added = queue.add({ id: `reel:${reelId}`, kind: 'reel-story', reelId, state: gate.allowed('story') ? 'waiting' : 'draft', dueAt: iso(nowMs()) });
    if (added) queue.trimDrafts(sc().draftsMax ?? 20);
    return added;
  }
  /** D475 S3: a clip with no Instagram Reel slot inside the horizon (30 days) goes out whole as a story instead. Taken only
   *  while automatic stories are allowed and the kind is on (no drafts: a draft could be trimmed while the Instagram queue
   *  still counts the clip as a story). -> true when queued. */
  function enqueueClip(postId) {
    if (!kindOn('clip-story') || !gate.allowed('story')) return false;
    return queue.add({ id: `clip:${postId}`, kind: 'clip-story', postId, state: 'waiting', dueAt: iso(nowMs()) });
  }
  /** Going-live, stream-ended and Facebook items. payload: { text, link? } (app-made text only). Draft until allowed. */
  function enqueueNow(kind, key, payload) {
    if (!GATE_OF[kind] || !kindOn(kind)) return false;
    const added = queue.add({ id: `${kind}:${key}`, kind, state: gate.allowed(GATE_OF[kind]) ? 'waiting' : 'draft', dueAt: iso(nowMs()), payload: { text: plainText(payload?.text), ...(payload?.link ? { link: String(payload.link).slice(0, 300) } : {}) } });
    if (added) queue.trimDrafts(sc().draftsMax ?? 20);
    return added;
  }
  const safe = () => opts.safePages ?? createSafePages(opts.dataDir);
  /** SM14: a story mention from a safe page (or a follower) is reshared with credit. file = the mention's video, a local file inside the data folder. */
  function enqueueReshare(handle, file, { follower = false } = {}) {
    if (!kindOn('reshare-story')) return false;
    const sp = safe(); const page = sp.find(handle);
    if (!page && !(follower && (opts.safeCfg?.reshareFollowers ?? true))) return false;
    const rel = path.relative(path.resolve(opts.dataDir), path.resolve(String(file ?? '')));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false; // only files inside the data folder
    const h = String(handle).replace(/^@/, '');
    const added = queue.add({ id: `reshare-story:${h.toLowerCase()}:${path.basename(rel)}`, kind: 'reshare-story', state: gate.allowed('reshare') ? 'waiting' : 'draft', dueAt: iso(nowMs()), payload: { text: sp.creditFor(h), file: path.resolve(String(file)) } });
    if (added) queue.trimDrafts(sc().draftsMax ?? 20);
    return added;
  }
  /** SM13: a news or leak text card in the user's own words, credited to a listed news or leaks page. No copied media. */
  function enqueueNews(sourceHandle, text) {
    if (!kindOn('news-story')) return false;
    const sp = safe(); const src = sp.newsSources().find((p) => p.handle.toLowerCase() === String(sourceHandle).replace(/^@/, '').toLowerCase());
    const body = plainText(text).trim().slice(0, 200);
    if (!src || !body) return false;
    const added = queue.add({ id: `news-story:${nowMs()}:${src.handle.toLowerCase()}`, kind: 'news-story', state: gate.allowed('news-story') ? 'waiting' : 'draft', dueAt: iso(nowMs()), payload: { text: `${body}
${sp.creditFor(src.handle)}` } });
    if (added) queue.trimDrafts(sc().draftsMax ?? 20);
    return added;
  }
  /** SM15 (D474): a kill snap rendered while live (file inside the story tmp folder). Before the user's click only a draft
   *  marker is kept (no file: a snap is about now, so it is never posted later); the click allows the next ones. */
  function enqueueSnap(key, file, { look = null, element = null, text = null, style = null, calm = false } = {}) {
    if (!kindOn('kill-snap')) { if (file) try { rmSync(file, { force: true }); } catch { /* ignore */ } return false; }
    const allowed = gate.allowed('kill-snap');
    if (!allowed && file) { try { rmSync(file, { force: true }); } catch { /* ignore */ } }
    const added = queue.add({ id: `kill-snap:${key}`, kind: 'kill-snap', state: allowed ? 'waiting' : 'draft', dueAt: iso(nowMs()), payload: { ...(allowed && file ? { file: path.resolve(String(file)) } : {}), ...(look ? { look: String(look).slice(0, 40) } : {}),
      ...(element ? { element: String(element).slice(0, 40) } : {}), ...(text ? { text: String(text).slice(0, 40) } : {}),
      ...(style && /^[A-D]$/.test(style) ? { style, calm: calm === true } : {}) } }); // D492: the 3D style of an after-stream snap
    if (added) queue.trimDrafts(sc().draftsMax ?? 20);
    return added;
  }
  /** The user's click: allows the kind and moves its drafts to waiting (going-live drafts older than staleMinutes expire). */
  function allow(g) {
    if (!gate.allow(g)) return 0;
    const stale = (sc().goLive?.staleMinutes ?? 30) * 60 * 1000; let n = 0;
    for (const i of queue.items()) {
      if (i.state !== 'draft' || GATE_OF[i.kind] !== g) continue;
      if (i.kind === 'kill-snap') { queue.patch(i.id, { state: 'dropped', reason: 'before-allow' }); continue; }
      if (i.kind !== 'reel-story' && nowMs() - (ms(i.createdAt) ?? 0) > stale) queue.patch(i.id, { state: 'dropped', reason: 'stale' });
      else { queue.patch(i.id, { state: 'waiting' }); n++; }
    }
    return n;
  }

  /** Posts at most one due story. opts2: { kinds? (default all), live? true = going-live kinds only skip the live check }. -> { posted?, skipped? } */
  async function pass(store, { kinds = null } = {}) {
    const cfg = sc();
    const due = queue.items().filter((i) => i.state === 'waiting' && (!kinds || kinds.includes(i.kind)) && (!i.nextAt || ms(i.nextAt) <= nowMs()) && gate.allowed(GATE_OF[i.kind]));
    if (!due.length) return { skipped: 'none-due' };
    // overflow clip stories go behind every other kind, so a backlog of them never holds back a reel teaser
    const job = due.sort((a, b) => (a.kind === 'clip-story') - (b.kind === 'clip-story') || (ms(a.dueAt) ?? 0) - (ms(b.dueAt) ?? 0))[0];
    const fail = (reason) => { queue.patch(job.id, { state: 'failed', reason }); log(`posting: story ${job.kind} failed (${reason})`); return { skipped: reason }; };
    const later = (reason, wait = 15 * 60 * 1000) => { queue.patch(job.id, { reason, nextAt: iso(nowMs() + wait) }); return { skipped: reason }; };
    // going-live items and kill snaps (SM15) are made for the live stream; they post while it runs
    const live = GATE_OF[job.kind] === 'golive-story' || job.kind === 'facebook-post' || job.kind === 'kill-snap' ? false : await (opts.liveBlock?.() ?? null);
    if (live) return { skipped: live === 'output-live' ? 'stream-live' : live };
    if (COUNTED.has(job.kind) && doneToday() >= cfg.perDayMax) return { skipped: 'daily-count' };
    queue.patch(job.id, { state: 'posting', reason: null });
    try {
      if (job.kind === 'facebook-post') {
        if (!opts.facebook) return fail('no-facebook');
        try { await opts.facebook.postToPage({ message: job.payload?.text ?? '', link: job.payload?.link }); } catch (e) {
          if (e?.code === 'reconnect') { gate.setNote(e.message); queue.patch(job.id, { state: 'waiting' }); return later('reconnect-facebook', 60 * 60 * 1000); }
          if (['no-page', 'not-connected'].includes(e?.code)) return fail(e.code);
          queue.patch(job.id, { state: 'waiting' }); return later('facebook-error');
        }
        gate.setNote('');
        queue.patch(job.id, { state: 'done', postedAt: iso(nowMs()), reason: null });
        return { posted: job.id };
      }
      let file;
      mkdirSync(tmpDir, { recursive: true });
      const out = path.join(tmpDir, `s-${Date.now()}.mp4`);
      if (job.kind === 'reel-story') {
        const post = store?.get?.(job.reelId); const video = post ? store.media(job.reelId, 'video') : null;
        if (!video) return fail('video-missing');
        if (!(await render.teaser({ ffmpeg: opts.ffmpeg, encoder: await cpuEncoder(), video: video.file, out, seconds: cfg.teaserSeconds, text: [cfg.teaserText, promptFor(cfg)].filter(Boolean).join('\n'), fontFile: resolveFont(cfg.fontCandidates), tmpDir, timeoutMs: cfg.ffmpegTimeoutMs }))) return fail('render-failed');
        file = out;
      } else if (job.kind === 'clip-story') {
        // the whole clip (up to clipStorySeconds) with one reply prompt drawn on
        const post = store?.get?.(job.postId); const video = post ? store.media(job.postId, 'video') : null;
        if (!video) return fail('video-missing');
        if (!(await render.teaser({ ffmpeg: opts.ffmpeg, encoder: await cpuEncoder(), video: video.file, out, seconds: cfg.clipStorySeconds ?? 60, text: promptFor(cfg) ?? '', fontFile: resolveFont(cfg.fontCandidates), tmpDir, timeoutMs: cfg.ffmpegTimeoutMs }))) return fail('render-failed');
        file = out;
      } else if (job.kind === 'kill-snap') {
        const src = job.payload?.file;
        if (typeof src !== 'string' || !existsSync(src)) return fail('video-missing');
        file = src; // rendered by kill-snaps.mjs on the CPU; removed after the upload below
      } else if (job.kind === 'reshare-story') {
        const src = job.payload?.file;
        if (typeof src !== 'string' || !existsSync(src)) return fail('video-missing');
        if (!(await render.teaser({ ffmpeg: opts.ffmpeg, encoder: await cpuEncoder(), video: src, out, seconds: Math.max(cfg.teaserSeconds, 15), text: job.payload.text, fontFile: resolveFont(cfg.fontCandidates), tmpDir, timeoutMs: cfg.ffmpegTimeoutMs }))) return fail('render-failed');
        file = out;
      } else {
        if (!(await render.card({ ffmpeg: opts.ffmpeg, encoder: await cpuEncoder(), out, seconds: cfg.goLive?.cardSeconds ?? 6, text: job.payload?.text ?? '', fontFile: resolveFont(cfg.fontCandidates), tmpDir, timeoutMs: cfg.ffmpegTimeoutMs }))) return fail('render-failed');
        file = out;
      }
      try {
        const guard = async () => { if (GATE_OF[job.kind] === 'golive-story' || job.kind === 'kill-snap') return; const b = await (opts.liveBlock?.() ?? null); if (b) throw new InstagramError(b === 'output-live' ? 'stream-live' : b, 'a stream is live or starting'); };
        const r = await publishReel({ auth: opts.auth, videoPath: file, caption: '', mediaType: 'STORIES', cfg: opts.cfg ?? loadIgConfig(), fetchImpl: opts.fetchImpl, endpoints: opts.endpoints, sleep: opts.sleep, beforeStep: guard });
        queue.patch(job.id, { state: 'done', mediaId: r.mediaId, postedAt: iso(nowMs()), reason: null });
        log(`posting: posted 1 Instagram story (${job.kind})`);
        return { posted: job.id };
      } catch (e) {
        const code = typeof e?.code === 'string' ? e.code.slice(0, 40) : 'error';
        if (['stream-live', 'output-state-unreadable', 'limit-reached', 'rate-limited', 'reauth-needed', 'graph-transient', 'network-error', 'request-timeout', 'processing-timeout'].includes(code)) { queue.patch(job.id, { state: 'waiting' }); return later(code); }
        const attempts = (job.attempts ?? 0) + 1;
        if (attempts >= 3) { queue.patch(job.id, { attempts }); return fail(code); }
        queue.patch(job.id, { state: 'waiting', attempts }); return later(code, 30 * 60 * 1000);
      } finally { try { rmSync(file, { force: true }); } catch { /* ignore */ } }
    } catch (e) { queue.patch(job.id, { state: 'waiting' }); return later(typeof e?.code === 'string' ? e.code.slice(0, 40) : 'error'); }
  }

  function summary() {
    const items = queue.items(); const n = (s) => items.filter((i) => i.state === s).length;
    const g = gate.state();
    return { draft: n('draft'), waiting: n('waiting'), done: n('done'), failed: n('failed'), doneToday: doneToday(), perDayMax: sc().perDayMax, kinds: Object.fromEntries([...Object.keys(GATE_OF), ...SWITCH_ONLY].map((k) => [k, kindOn(k)])),
      allowed: g.allowed, note: g.note, needsClick: Object.entries(g.allowed).filter(([k, v]) => !v && items.some((i) => i.state === 'draft' && GATE_OF[i.kind] === k)).map(([k]) => ({ gate: k, text: GATE_TEXT[k] })) };
  }
  return { queue, gate, enqueueReel, enqueueClip, enqueueNow, enqueueReshare, enqueueNews, enqueueSnap, allow, pass, summary };
}
