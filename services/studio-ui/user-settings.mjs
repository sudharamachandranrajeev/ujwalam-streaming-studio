// SPDX-License-Identifier: GPL-3.0-or-later
// The user's app settings (D284): <dataDir>/settings.json, written by the studio window (Settings) and by the updater
// (Install-Ujwalam.ps1 -ClipsWhenRecording ...). Plain choices, no flags:
//   clips.recording / clips.live: "ask" (ask after each one) | "after" (make clips when it stops) |
//                                 "while" (find moments while it runs, edit them into clips when it stops) | "off"
//   clips.matchGate: which matches become clips (D286 proposed, services/clip/match_gate.py):
//                    { top3: true|false (the streamer is in the top 3 on the end screen),
//                      minKills: null (kills rule off) | whole number 1..200 (the streamer's kills in the match) }
//                    a match passes when any rule that is on holds; default { top3: true, minKills: null }
//   clips.recordLive: true (default) | false: record H and V while a stream runs, started with the stream and stopped
//                     when it ends, so the reels can be made after it (LC2, D334 proposed; services/studio-ui/server.mjs)
//   clips.cleanGameplay: true (default) | false: while recording, also record the capture card alone (no overlays) for
//                        montages (D413; services/studio-ui/clean-gameplay.mjs, app/host/src/outputs.h)
//   clips.cleanGameplayPauseLive: true (default) | false: the clean gameplay recording pauses while a stream runs (one
//                        video encoder less on air; D488 b); record-only sessions still record it
//   clips.reelLengths: the longest and shortest reel of each type (CL1, D350; defaults and the upper bound in
//                      data/clip/reel-length.json, read by services/clip/reel_length.py): { <type>: { minSec, maxSec } },
//                      only the types the user changed; absent = the defaults. A reel longer than its maximum is split.
//   clips.reelHooks: open each reel type with its best moment, and the teaser length (ED1, D352; defaults, strategies
//                    and the 1-3 s range in data/clip/reel-hook.json, read by services/clip/reel_hook.py):
//                    { <type>: { on, teaserSec } }, only the types the user changed. Used while the reel-hook flag is on.
//   clips.reelTransition: the join between the pieces of a reel (RP1; kinds and the length range in
//                         data/clip/transitions.json, read by services/clip/reel_transition.py): { kind, ms }.
//                         Absent = the default kind. Used while the reel-transitions flag is on.
//   clips.look: the clip look (FX1-FX4, D411): ticks per style group, randomise, locks and tunables (data/clip/look.json).
//   clips.realismLooks: the realism look per edit type (RL4, D445): off, one look, or random from ticked looks. D459:
//                       a type left out (or saved wrongly) = data/clip/reel-edit-defaults.json (random, natural looks).
//   clips.slowMotion: slow motion per edit type (D459): { byType: { <type>: { on, factor 0.5..0.9 } } }; a type left out
//                     = the default in data/clip/reel-edit-defaults.json (on, half speed on the first kill).
//   clips.montageMusic: the NCS library for BeatDrop montages (D413/D414): { on, folder, mode, fixedTrack, avoidLast }.
//   clips.goEasy: true (default, absent) | false: "Go easy while I use the PC" (2026-11-27): post-stream clip work runs at
//                 a quarter speed while the user is at the PC and waits during a full-screen game or on battery
//                 (the old pacing.json duty cycle, removed 2026-11-30). Stored only once set.
//                 Superseded by clips.speed (D462): kept in old files; read only to pick the first speed stage until
//                 clips.speed is saved.
//   clips.speed: Settings > Clips & task panel universal clip speed (D502 Part 2): a pickable stage id of
//                 data/clip/speed-stages.json (paused | gentle | balanced | fast; absent = balanced). Older stage ids
//                 and goEasy:false migrate on read; gamingSpeed is automatic (gentle); Full runs while away.
//   clips.quality: Settings > Clips video quality (D502 Part 2): standard | high (absent) | best. Migrates older
//                 clips.taskQuality (fast -> standard, balanced -> high, best -> best) on read.
//   folders.recordings: where recordings are saved (used from the next start); null = <host data>/recordings
//   folders.replays: where instant replays are saved (optional); omitted/null = <recordings>/replay
//   folders.clips: where finished clips are saved; null = <dataDir>/clips
//   folders.beatdrop: where finished BeatDrop videos are saved (optional); omitted/null = <clips>
//   folders.longVideos: where finished long highlights videos are saved (optional); omitted/null = <clips>
//   folders.postPackages: where post packages & covers are saved (optional); omitted/null = <dataDir>/posting/packages
//   ui.motion (D290), ui.guide (D294 proposed): see the blocks below
//   ui.workspace (D477): "streaming" | "creation" | "socials": the workspace the studio window opens on (the last one chosen).
//   ui.snap (D335): true = layers dragged on the preview snap to the canvas edges and centre and to the other layers;
//                   absent or false (default) = no snapping
// Read by the launcher (record-clips.mjs), the UI server and the Python clipper (clip_common.clip_settings).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateSpeed, pickableIds } from './speed-stages.mjs';
import { cleanLooks } from '../looks/overrides.mjs';

export const SETTINGS_FILE = 'settings.json';
export const CLIP_MODES = Object.freeze(['ask', 'after', 'while', 'off']);
export const MIN_KILLS = Object.freeze({ min: 1, max: 200 }); // match gate
/** D502 Part 2: Video quality in Settings > Clips (standard | high | best; default high). Migrates old clips.taskQuality. */
export const VIDEO_QUALITIES = Object.freeze(['standard', 'high', 'best']);
export const DEFAULT_VIDEO_QUALITY = 'high';
export const QUALITY_MIGRATION = Object.freeze({ fast: 'standard', balanced: 'high', best: 'best', standard: 'standard', high: 'high' });
export const migrateQuality = (v) => (typeof v === 'string' && Object.hasOwn(QUALITY_MIGRATION, v) ? QUALITY_MIGRATION[v] : null);
export const videoQuality = (settings) => migrateQuality(settings?.clips?.quality ?? settings?.clips?.taskQuality) ?? DEFAULT_VIDEO_QUALITY;
/** D502 Part 2: a settings patch that changes nothing but clips.speed (allowed while live, saved quietly). */
export const speedOnly = (patch) => !!patch && typeof patch === 'object' && Object.keys(patch).length === 1 && !!patch.clips && typeof patch.clips === 'object'
  && !Array.isArray(patch.clips) && Object.keys(patch.clips).length === 1 && patch.clips.speed !== undefined;

export const FOLDER_KEYS = Object.freeze(['recordings', 'replays', 'clips', 'beatdrop', 'longVideos', 'postPackages']);
export const OPTIONAL_FOLDER_KEYS = Object.freeze(['replays', 'beatdrop', 'longVideos', 'postPackages']);

export const DEFAULTS = Object.freeze({
  clips: Object.freeze({ recording: 'ask', live: 'ask', recordLive: true, cleanGameplay: true, cleanGameplayPauseLive: true, matchGate: Object.freeze({ top3: true, minKills: null }) }),
  folders: Object.freeze({ recordings: null, clips: null }),
});

// ---- reel length (CL1, D350) begin: clips.reelLengths checks and read; also marked "reel length" in readSettings,
// settingsProblems and writeSettings. Same rules as services/clip/reel_length.py limits_problems().
export const REEL_LENGTH_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'reel-length.json');
export const REEL_MIN_MAX_SEC = 5;
let reelDefaultsCache = null;
/** { limitMaxSec, types: [{ id, label, hint, minSec, maxSec }] } from data/clip/reel-length.json, or null when unreadable. */
export function reelDefaults(file = REEL_LENGTH_FILE) {
  if (file === REEL_LENGTH_FILE && reelDefaultsCache) return reelDefaultsCache;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const d = { limitMaxSec: Number(j.limitMaxSec), types: j.types.map((t) => ({ id: String(t.id), label: String(t.label ?? t.id), hint: String(t.hint ?? ''), minSec: Number(t.minSec), maxSec: Number(t.maxSec) })) };
    if (!(d.limitMaxSec > 0) || d.types.some((t) => !(t.minSec >= 0 && t.minSec <= t.maxSec && t.maxSec <= d.limitMaxSec))) return null;
    if (file === REEL_LENGTH_FILE) reelDefaultsCache = d;
    return d;
  } catch { return null; }
}
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Problems with a clips.reelLengths value { <type>: { minSec, maxSec } } (both numbers for each type); [] when fine. */
export function reelLengthProblems(v, d = reelDefaults()) {
  if (!d) return ['reel lengths are not available (data/clip/reel-length.json is missing)'];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['clips.reelLengths must be an object'];
  const out = [];
  for (const [k, x] of Object.entries(v)) {
    if (!d.types.some((t) => t.id === k)) { out.push(`unknown reel type ${k}`); continue; }
    if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join() !== 'maxSec,minSec') out.push(`clips.reelLengths.${k} needs minSec and maxSec`);
    else if (!isNum(x.minSec) || !isNum(x.maxSec)) out.push(`clips.reelLengths.${k} lengths must be numbers`);
    else if (!Number.isInteger(x.minSec) || !Number.isInteger(x.maxSec)) out.push(`${k}: lengths are whole seconds`);
    else if (x.minSec < 0) out.push(`${k}: the minimum cannot be below 0 s`);
    else if (x.maxSec < REEL_MIN_MAX_SEC) out.push(`${k}: the maximum cannot be below ${REEL_MIN_MAX_SEC} s`);
    else if (x.maxSec > d.limitMaxSec) out.push(`${k}: the maximum cannot be above ${d.limitMaxSec} s`);
    else if (x.minSec > x.maxSec) out.push(`${k}: the minimum cannot be longer than the maximum`);
  }
  return out;
}

/** The valid per-type values of a settings file value (the rest is ignored). */
function readReelLengths(v) {
  const d = reelDefaults();
  if (!d || !v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) if (reelLengthProblems({ [k]: x }, d).length === 0) out[k] = { minSec: x.minSec, maxSec: x.maxSec };
  return out;
}

/** Defaults + the user's values per type, for the Settings page: { limitMaxSec, types: [{ id, label, hint, minSec, maxSec,
 *  defaultMinSec, defaultMaxSec }] }, or null when the defaults file is unreadable. */
export function reelLengthInfo(dataDir) {
  const d = reelDefaults();
  if (!d) return null;
  const mine = readReelLengths(readSettings(dataDir).clips.reelLengths);
  return { limitMaxSec: d.limitMaxSec, types: d.types.map((t) => ({ id: t.id, label: t.label, hint: t.hint, defaultMinSec: t.minSec, defaultMaxSec: t.maxSec,
    minSec: mine[t.id]?.minSec ?? t.minSec, maxSec: mine[t.id]?.maxSec ?? t.maxSec })) };
}

/** The reelLengths to store after a patch: per type, a value equal to the default is dropped; null when none is left. */
function mergeReelLengths(cur, patch) {
  const d = reelDefaults();
  const all = { ...(cur ?? {}), ...(patch ?? {}) };
  for (const [k, x] of Object.entries(all)) { const t = d?.types.find((y) => y.id === k); if (!t || (x.minSec === t.minSec && x.maxSec === t.maxSec)) delete all[k]; }
  return Object.keys(all).length ? all : null;
}
// ---- reel length end

// ---- reel hook (ED1, D352) begin: clips.reelHooks checks and read; also marked "reel hook" in readSettings,
// settingsProblems and writeSettings. Same rules as services/clip/reel_hook.py hooks_problems().
export const REEL_HOOK_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'reel-hook.json');
let hookDefaultsCache = null;
/** { flag, teaserMin, teaserMax, types: [{ id, label, strategy, on, teaserSec }] } from data/clip/reel-hook.json, or null. */
export function hookDefaults(file = REEL_HOOK_FILE) {
  if (file === REEL_HOOK_FILE && hookDefaultsCache) return hookDefaultsCache;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const d = { flag: String(j.flag), teaserMin: Number(j.teaserSec.min), teaserMax: Number(j.teaserSec.max),
      types: j.types.map((t) => ({ id: String(t.id), label: String(t.label ?? t.id), strategy: String(t.strategy), on: t.on === true, teaserSec: Number(t.teaserSec) })) };
    if (!(d.teaserMin >= 1 && d.teaserMin <= d.teaserMax) || d.types.some((t) => !(t.teaserSec >= d.teaserMin && t.teaserSec <= d.teaserMax))) return null;
    if (file === REEL_HOOK_FILE) hookDefaultsCache = d;
    return d;
  } catch { return null; }
}

/** Problems with a clips.reelHooks value { <type>: { on, teaserSec } }; [] when fine. */
export function reelHookProblems(v, d = hookDefaults()) {
  if (!d) return ['reel openings are not available (data/clip/reel-hook.json is missing)'];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['clips.reelHooks must be an object'];
  const out = [];
  for (const [k, x] of Object.entries(v)) {
    if (!d.types.some((t) => t.id === k)) { out.push(`unknown reel type ${k}`); continue; }
    if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join() !== 'on,teaserSec') out.push(`clips.reelHooks.${k} needs on and teaserSec`);
    else if (typeof x.on !== 'boolean') out.push(`clips.reelHooks.${k}.on must be true or false`);
    else if (!Number.isInteger(x.teaserSec)) out.push(`${k}: the teaser length is whole seconds`);
    else if (x.teaserSec < d.teaserMin || x.teaserSec > d.teaserMax) out.push(`${k}: the teaser length must be ${d.teaserMin} to ${d.teaserMax} s`);
  }
  return out;
}

function readReelHooks(v) {
  const d = hookDefaults();
  if (!d || !v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) if (reelHookProblems({ [k]: x }, d).length === 0) out[k] = { on: x.on, teaserSec: x.teaserSec };
  return out;
}

/** Defaults + the user's values per type, for the Settings page: { flag, teaserMin, teaserMax, types: [{ id, label,
 *  strategy, on, teaserSec, defaultOn, defaultTeaserSec }] }, or null when the defaults file is unreadable. */
export function reelHookInfo(dataDir) {
  const d = hookDefaults();
  if (!d) return null;
  const mine = readReelHooks(readSettings(dataDir).clips.reelHooks);
  return { flag: d.flag, teaserMin: d.teaserMin, teaserMax: d.teaserMax, types: d.types.map((t) => ({ id: t.id, label: t.label, strategy: t.strategy,
    defaultOn: t.on, defaultTeaserSec: t.teaserSec, on: mine[t.id]?.on ?? t.on, teaserSec: mine[t.id]?.teaserSec ?? t.teaserSec })) };
}

function mergeReelHooks(cur, patch) {
  const d = hookDefaults();
  const all = { ...(cur ?? {}), ...(patch ?? {}) };
  for (const [k, x] of Object.entries(all)) { const t = d?.types.find((y) => y.id === k); if (!t || (x.on === t.on && x.teaserSec === t.teaserSec)) delete all[k]; }
  return Object.keys(all).length ? all : null;
}
// ---- reel hook end

// ---- reel transition (RP1) begin: clips.reelTransition checks and read; also marked "reel transition" in
// readSettings, settingsProblems and writeSettings. Same rules as services/clip/reel_transition.py transition_problems().
export const REEL_TRANSITION_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'transitions.json');
let transitionDefaultsCache = null;
/** { flag, default, kinds: [{ id, label, about, ms: { min, max, default } | null }] } from data/clip/transitions.json, or null. */
export function transitionDefaults(file = REEL_TRANSITION_FILE) {
  if (file === REEL_TRANSITION_FILE && transitionDefaultsCache) return transitionDefaultsCache;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const d = { flag: String(j.flag), default: String(j.default), kinds: j.kinds.map((k) => ({ id: String(k.id), label: String(k.label ?? k.id), about: String(k.about ?? ''),
      ms: k.ms ? { min: Number(k.ms.min), max: Number(k.ms.max), default: Number(k.ms.default) } : null })) };
    if (!d.kinds.some((k) => k.id === d.default) || d.kinds.some((k) => k.ms && !(k.ms.min > 0 && k.ms.min <= k.ms.default && k.ms.default <= k.ms.max))) return null;
    if (file === REEL_TRANSITION_FILE) transitionDefaultsCache = d;
    return d;
  } catch { return null; }
}

/** Problems with a clips.reelTransition value { kind, ms }; [] when fine. */
export function reelTransitionProblems(v, d = transitionDefaults()) {
  if (!d) return ['reel transitions are not available (data/clip/transitions.json is missing)'];
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join() !== 'kind,ms') return ['clips.reelTransition needs kind and ms'];
  const k = d.kinds.find((x) => x.id === v.kind);
  if (!k) return [`clips.reelTransition.kind must be one of ${d.kinds.map((x) => x.id).join(', ')}`];
  if (k.ms && (!isNum(v.ms) || v.ms < k.ms.min || v.ms > k.ms.max)) return [`clips.reelTransition.ms must be ${k.ms.min}-${k.ms.max}`];
  return [];
}

const readReelTransition = (v) => (v !== undefined && reelTransitionProblems(v).length === 0 ? { kind: v.kind, ms: v.ms } : null);

/** Defaults + the user's choice, for the Settings page: { flag, kind, ms, kinds }, or null when the defaults file is unreadable. */
export function reelTransitionInfo(dataDir) {
  const d = transitionDefaults();
  if (!d) return null;
  const k = d.kinds.find((x) => x.id === d.default);
  const mine = readReelTransition(readSettings(dataDir).clips.reelTransition);
  return { flag: d.flag, kinds: d.kinds, kind: mine?.kind ?? k.id, ms: mine?.ms ?? k.ms?.default ?? 0 };
}
// ---- reel transition end

// ---- clip look (FX1-FX4, D411) begin: clips.look checks and read; also marked "clip look" in readSettings,
// settingsProblems and writeSettings. Same rules and messages as services/clip/clip_look.py look_problems() (shared
// cases: tests/fixtures/clip-look-cases.json). Any part may be left out; the rest keeps its default (data/clip/look.json).
export const CLIP_LOOK_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'look.json');
export const LOOK_GROUPS = Object.freeze(['music', 'transitions', 'name']);
// D439: the long video's K.O. card styles: checked and merged like a group, never a per-reel pick (clip_look.py CARDS)
const LOOK_ALL = Object.freeze([...LOOK_GROUPS, 'cards']);
const LOOK_KEYS = Object.freeze({ music: ['modes', 'sources', 'folder', 'levelDb', 'lock', 'packOffered', 'aiOffered', 'aiRuntime',
  'underGameDb', 'voiceDuckDb', 'fadeInSec', 'fadeOutSec', 'fadeCurve', 'loudnessLufs'], transitions: ['styles', 'sfx', 'beatSync', 'lock'],
  name: ['styles', 'position', 'colour', 'sizePct', 'durationSec', 'logo', 'looks3d', 'lock'], cards: ['styles'] });
let lookCache = null;
/** data/clip/look.json, or null when unreadable. */
export function lookDefaults(file = CLIP_LOOK_FILE) {
  if (file === CLIP_LOOK_FILE && lookCache) return lookCache;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (!LOOK_ALL.every((g) => Array.isArray(j.groups?.[g]?.options) && j.defaults?.[g])) return null;
    if (file === CLIP_LOOK_FILE) lookCache = j;
    return j;
  } catch { return null; }
}
const lookIds = (d, g) => d.groups[g].options.map((o) => o.id);
const lookTicks = (v, allowed, where) => (!Array.isArray(v) || v.some((x) => typeof x !== 'string') || new Set(v).size !== v.length
  || v.some((x) => !allowed.includes(x)) ? [`${where} must be a list of ${allowed.join(', ')} (each once)`] : []);
const lookRange = (v, r, where, integer = false) => (isNum(v) && v >= r.min && v <= r.max && (!integer || Number.isInteger(v)) ? [] : [`${where} must be from ${r.min} to ${r.max}`]);
const plainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** FX6 (D429): "" (not set) or an absolute folder path (drive, UNC or /), <= 260 chars, no control chars (clip_look.py ai_runtime_ok). */
export const aiRuntimeOk = (v) => typeof v === 'string' && v.length <= 260 && !/[\x00-\x1f]/.test(v)
  && (v === '' || /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/.test(v));
/** Problems with a clips.look value; [] when fine. */
export function lookProblems(v, d = lookDefaults()) {
  if (!d) return ['the clip look is not available (data/clip/look.json is missing)'];
  if (!plainObj(v)) return ['clips.look must be an object'];
  const out = [];
  for (const k of Object.keys(v)) if (k !== 'randomise' && !LOOK_ALL.includes(k)) out.push(`unknown clips.look setting ${k}`);
  if ('randomise' in v && typeof v.randomise !== 'boolean') out.push('clips.look.randomise must be true or false');
  for (const g of LOOK_ALL) {
    if (!(g in v)) continue;
    const gv = v[g]; const w = `clips.look.${g}`;
    if (!plainObj(gv)) { out.push(`${w} must be an object`); continue; }
    for (const k of Object.keys(gv)) if (!LOOK_KEYS[g].includes(k)) out.push(`unknown ${w} setting ${k}`);
    const tk = d.groups[g].ticks;
    if (tk in gv) out.push(...lookTicks(gv[tk], lookIds(d, g), `${w}.${tk}`));
    if ('lock' in gv && gv.lock !== null && !lookIds(d, g).includes(gv.lock)) out.push(`${w}.lock must be empty or one of ${lookIds(d, g).join(', ')}`);
    for (const b of ['sfx', 'beatSync', 'logo', 'looks3d']) if (b in gv && typeof gv[b] !== 'boolean') out.push(`${w}.${b} must be true or false`);
  }
  const m = plainObj(v.music) ? v.music : {};
  if ('sources' in m) out.push(...lookTicks(m.sources, d.sources.map((s) => s.id), 'clips.look.music.sources'));
  if ('folder' in m && (typeof m.folder !== 'string' || m.folder.length > d.folderMaxChars || /[\x00-\x1f]/.test(m.folder))) out.push(`clips.look.music.folder must be a folder path up to ${d.folderMaxChars} characters`);
  if ('levelDb' in m) out.push(...lookRange(m.levelDb, d.levelDb, 'clips.look.music.levelDb'));
  for (const [k, r] of [['underGameDb', 'underGameDb'], ['voiceDuckDb', 'voiceDuckDb'], ['fadeInSec', 'fadeSec'], ['fadeOutSec', 'fadeSec']]) {
    if (k in m) out.push(...lookRange(m[k], d[r], `clips.look.music.${k}`)); // D437
  }
  if ('loudnessLufs' in m && m.loudnessLufs !== null) out.push(...lookRange(m.loudnessLufs, d.loudnessLufs, 'clips.look.music.loudnessLufs')); // D440: null = as it is
  if ('fadeCurve' in m && !d.fadeCurves.includes(m.fadeCurve)) out.push(`clips.look.music.fadeCurve must be one of ${d.fadeCurves.join(', ')}`);
  if ('aiRuntime' in m && !aiRuntimeOk(m.aiRuntime)) out.push('clips.look.music.aiRuntime must be empty or a full folder path up to 260 characters');
  for (const b of ['packOffered', 'aiOffered']) if (b in m && typeof m[b] !== 'boolean') out.push(`clips.look.music.${b} must be true or false`);
  const n = plainObj(v.name) ? v.name : {};
  if ('position' in n && !d.positions.includes(n.position)) out.push(`clips.look.name.position must be one of ${d.positions.join(', ')}`);
  if ('colour' in n && !(n.colour === 'theme' || (typeof n.colour === 'string' && /^#[0-9A-Fa-f]{6}$/.test(n.colour)))) out.push('clips.look.name.colour must be theme or a colour like #FF3B5C');
  if ('sizePct' in n) out.push(...lookRange(n.sizePct, d.sizePct, 'clips.look.name.sizePct', true));
  if ('durationSec' in n) out.push(...lookRange(n.durationSec, d.durationSec, 'clips.look.name.durationSec'));
  return out;
}

/** Problems with a one-clip look choice from "Make clips?" ({ music?, transitions?, name? }: an option id or "off",
 *  same as clip_look.override_from_env); [] when fine. Nothing of it is saved. */
export function lookOverrideProblems(v, d = lookDefaults()) {
  if (!d) return ['the clip look is not available (data/clip/look.json is missing)'];
  if (!plainObj(v)) return ['look must be an object'];
  return Object.entries(v).flatMap(([g, x]) => (!LOOK_GROUPS.includes(g) ? [`unknown look part ${g}`]
    : x === 'off' || lookIds(d, g).includes(x) ? [] : [`look.${g} must be off or one of ${lookIds(d, g).join(', ')}`]));
}

const readLook = (v) => (v !== undefined && lookDefaults() && lookProblems(v).length === 0 ? migrateLookAi(migrateLookPack(structuredClone(v))) : null);
/**
 * D427 one-time move: music sources saved before the free pack existed (no packOffered) could not be a choice against
 * it, so the pack is added once and packOffered records that; the next save stores it, and a later untick stays off.
 * Same rule as services/clip/clip_look.py migrate_pack.
 */
export function migrateLookPack(v) { return migrateLookSource(v, 'pack', 'packOffered'); }
/** D429: the same one-time move for the FX6 AI source (aiOffered). Same rule as clip_look.py migrate_ai. */
export function migrateLookAi(v) { return migrateLookSource(v, 'ai', 'aiOffered'); }
function migrateLookSource(v, id, mark) {
  const m = v?.music;
  if (!plainObj(m) || m[mark] === true || !Array.isArray(m.sources)) return v;
  const ids = (lookDefaults()?.sources ?? []).map((s) => s.id);
  m.sources = ids.filter((x) => x === id || m.sources.includes(x));
  m[mark] = true;
  return v;
}

/** The stored look after a patch: group by group, part by part. */
function mergeLook(cur, patch) {
  if (patch === undefined) return cur ?? null;
  const out = structuredClone(cur ?? {});
  if ('randomise' in patch) out.randomise = patch.randomise;
  for (const g of LOOK_ALL) if (patch[g]) out[g] = { ...(out[g] ?? {}), ...structuredClone(patch[g]) };
  if (Array.isArray(patch.music?.sources)) Object.assign(out.music, { packOffered: true, aiOffered: true }); // D427/D429: chosen with both on offer
  return Object.keys(out).length ? out : null;
}

/** For the Settings page: { groups, sources, positions, ranges, defaults, look (defaults + the user's value) }, or null. */
export function lookInfo(dataDir) {
  const d = lookDefaults();
  if (!d) return null;
  const mine = readSettings(dataDir).clips.look ?? {};
  const look = structuredClone(d.defaults);
  if ('randomise' in mine) look.randomise = mine.randomise;
  for (const g of LOOK_ALL) Object.assign(look[g], mine[g] ?? {});
  return { flag: d.flag, groups: d.groups, sources: d.sources, positions: d.positions, levelDb: d.levelDb, sizePct: d.sizePct,
    durationSec: d.durationSec, underGameDb: d.underGameDb, voiceDuckDb: d.voiceDuckDb, fadeSec: d.fadeSec, fadeCurves: d.fadeCurves, loudnessLufs: d.loudnessLufs, defaults: d.defaults, look, packReady: musicPackReady(dataDir), aiReady: musicAiReady(look.music.aiRuntime) };
}
/**
 * FX6 (D429): true when the ACE-Step runtime folder (env UJWALAM_ACESTEP_RUNTIME, else the setting
 * clips.look.music.aiRuntime) holds its Python. Same rule as services/clip/music_gen.py runtime_python.
 */
export function musicAiReady(setting, env = process.env) {
  try {
    const dir = env.UJWALAM_ACESTEP_RUNTIME || setting;
    if (typeof dir !== 'string' || !dir || !aiRuntimeOk(dir)) return false;
    const py = JSON.parse(readFileSync(path.join(path.dirname(CLIP_LOOK_FILE), 'music-gen.json'), 'utf8')).python;
    return existsSync(path.join(dir, ...py.split('/')));
  } catch { return false; }
}
/** FX5 (D427): true when the free music pack's download finished (its marker is in the pack folder). */
export function musicPackReady(dataDir) {
  try {
    const pk = JSON.parse(readFileSync(path.join(path.dirname(CLIP_LOOK_FILE), 'music-library.json'), 'utf8')).pack;
    return typeof dataDir === 'string' && existsSync(path.join(dataDir, ...pk.folder.split('/'), pk.marker));
  } catch { return false; }
}
// ---- clip look end
// ---- reel styles (RS3, D412) begin: clips.reelStyles checks and read; also marked "reel styles" in readSettings,
// settingsProblems and writeSettings. { byType?: { reel|impact|montage: style id | null }, pool?: [style id] }: the
// style per reel type, and the styles that join the clip look's mix (services/clip/reel_style.py pick()).
export const REEL_STYLE_TYPES = Object.freeze(['reel', 'impact', 'montage']);
const STYLE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_POOL = 16;
/** Problems with a clips.reelStyles value; [] when fine. */
export function reelStylesProblems(v) {
  if (!plainObj(v)) return ['clips.reelStyles must be an object'];
  const out = [];
  for (const k of Object.keys(v)) if (!['byType', 'pool'].includes(k)) out.push(`unknown clips.reelStyles setting ${k}`);
  if ('byType' in v) {
    if (!plainObj(v.byType)) out.push('clips.reelStyles.byType must be an object');
    else for (const [t, id] of Object.entries(v.byType)) {
      if (!REEL_STYLE_TYPES.includes(t)) out.push(`clips.reelStyles.byType: unknown reel type ${t}`);
      else if (id !== null && !(typeof id === 'string' && STYLE_ID.test(id))) out.push(`clips.reelStyles.byType.${t} must be empty or a style id`);
    }
  }
  if ('pool' in v && (!Array.isArray(v.pool) || v.pool.length > MAX_POOL || v.pool.some((x) => typeof x !== 'string' || !STYLE_ID.test(x))
    || new Set(v.pool).size !== v.pool.length)) out.push(`clips.reelStyles.pool must be up to ${MAX_POOL} different style ids`);
  return out;
}
const readReelStyles = (v) => (v !== undefined && reelStylesProblems(v).length === 0 ? structuredClone(v) : null);
/** The stored value after a patch: byType merges type by type; pool is replaced whole. */
function mergeReelStyles(cur, patch) {
  if (patch === undefined) return cur ?? null;
  const out = structuredClone(cur ?? {});
  if (patch.byType) out.byType = { ...(out.byType ?? {}), ...patch.byType };
  if (patch.pool) out.pool = [...patch.pool];
  return Object.keys(out).length ? out : null;
}
// ---- reel styles end
// ---- edit defaults (D459) begin: data/clip/reel-edit-defaults.json, read by services/clip/clip_realism.py and
// clip_slowmo.py too (one source): the edit types and what each gets when nothing is saved.
export const REEL_EDIT_DEFAULTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'reel-edit-defaults.json');
let redCache = null;
/** data/clip/reel-edit-defaults.json (cached); throws when missing: the clipper needs it as much. */
export function reelEditDefaults() {
  if (!redCache) redCache = JSON.parse(readFileSync(REEL_EDIT_DEFAULTS_FILE, 'utf8'));
  return redCache;
}
export const EDIT_TYPES = Object.freeze([...reelEditDefaults().types]);
// ---- edit defaults end
// ---- realism looks (RL4, D445) begin: clips.realismLooks checks and read; also marked "realism looks" in readSettings,
// settingsProblems and writeSettings. { byType?: { <edit type>: { mode: off|one|random, look: id|null,
// ticks: [id] } } }: Settings > Clips > Clip look > Realism look per edit type (D459: every edit type). Same rules as
// services/clip/clip_realism.py problems(); a look id that is later removed from data/looks is skipped by the clipper.
export const REALISM_MODES = Object.freeze(['off', 'one', 'random']);
const LOOK_ID = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_REALISM_TICKS = 32;
/** Problems with a clips.realismLooks value; [] when fine. */
export function realismLooksProblems(v) {
  if (!plainObj(v)) return ['clips.realismLooks must be an object'];
  const out = [];
  for (const k of Object.keys(v)) if (k !== 'byType') out.push(`unknown clips.realismLooks setting ${k}`);
  if (!('byType' in v)) return out;
  if (!plainObj(v.byType)) return [...out, 'clips.realismLooks.byType must be an object'];
  for (const [t, x] of Object.entries(v.byType)) {
    const w = `clips.realismLooks.byType.${t}`;
    if (!EDIT_TYPES.includes(t)) { out.push(`clips.realismLooks.byType: unknown reel type ${t}`); continue; }
    if (!plainObj(x)) { out.push(`${w} must be an object`); continue; }
    for (const k of Object.keys(x)) if (!['mode', 'look', 'ticks'].includes(k)) out.push(`unknown ${w} setting ${k}`);
    if (!REALISM_MODES.includes(x.mode)) out.push(`${w}.mode must be one of ${REALISM_MODES.join(', ')}`);
    if (x.look !== undefined && x.look !== null && !(typeof x.look === 'string' && LOOK_ID.test(x.look))) out.push(`${w}.look must be empty or a look id`);
    const tk = x.ticks ?? [];
    if (!Array.isArray(tk) || tk.length > MAX_REALISM_TICKS || tk.some((i) => typeof i !== 'string' || !LOOK_ID.test(i)) || new Set(tk).size !== tk.length) {
      out.push(`${w}.ticks must be up to ${MAX_REALISM_TICKS} different look ids`);
    }
    if (x.mode === 'one' && !x.look) out.push(`${w}: one look needs the look`);
  }
  return out;
}
/** The stored value as read: D459 keeps each saved type that passes (a broken type is left out = its default, as
 *  clip_realism.effective does); null when nothing usable is saved. */
function readRealismLooks(v) {
  if (!plainObj(v) || !plainObj(v.byType ?? {})) return null;
  const by = {};
  for (const [t, x] of Object.entries(v.byType ?? {})) if (realismLooksProblems({ byType: { [t]: x } }).length === 0) by[t] = structuredClone(x);
  return Object.keys(by).length ? { byType: by } : null;
}
/** D459: what Settings shows for a type with nothing saved. */
export const realismDefault = () => structuredClone(reelEditDefaults().realismLooks);
/** The stored value after a patch: byType merges type by type (each type replaced whole). */
function mergeRealismLooks(cur, patch) {
  if (patch === undefined) return cur ?? null;
  const out = structuredClone(cur ?? {});
  if (patch.byType) out.byType = { ...(out.byType ?? {}), ...structuredClone(patch.byType) };
  return Object.keys(out).length ? out : null;
}
// ---- realism looks end
// ---- slow motion (D459) begin: clips.slowMotion checks and read; also marked "slow motion" in readSettings,
// settingsProblems and writeSettings. { byType?: { <type>: { on: boolean, factor: 0.5..0.9 } } }: Settings > Clips >
// Slow motion per edit type. Same rules as services/clip/clip_slowmo.py problems(); a type left out = the default.
export const SLOW_MOTION_TYPES = Object.freeze([...reelEditDefaults().slowMotionTypes]);
/** Problems with a clips.slowMotion value; [] when fine. */
export function slowMotionProblems(v) {
  if (!plainObj(v)) return ['clips.slowMotion must be an object'];
  const out = [];
  for (const k of Object.keys(v)) if (k !== 'byType') out.push(`unknown clips.slowMotion setting ${k}`);
  if (!('byType' in v)) return out;
  if (!plainObj(v.byType)) return [...out, 'clips.slowMotion.byType must be an object'];
  const { min, max } = reelEditDefaults().slowMotion.factorRange;
  for (const [t, x] of Object.entries(v.byType)) {
    const w = `clips.slowMotion.byType.${t}`;
    if (!SLOW_MOTION_TYPES.includes(t)) { out.push(`clips.slowMotion.byType: unknown edit type ${t}`); continue; }
    if (!plainObj(x)) { out.push(`${w} must be an object`); continue; }
    for (const k of Object.keys(x)) if (!['on', 'factor'].includes(k)) out.push(`unknown ${w} setting ${k}`);
    if ('on' in x && typeof x.on !== 'boolean') out.push(`${w}.on must be true or false`);
    if ('factor' in x && !(typeof x.factor === 'number' && Number.isFinite(x.factor) && x.factor >= min && x.factor <= max)) out.push(`${w}.factor must be a number from ${min} to ${max}`);
  }
  return out;
}
/** The stored value as read: each saved type that passes (a broken type is left out = its default); null when none. */
function readSlowMotion(v) {
  if (!plainObj(v) || !plainObj(v.byType ?? {})) return null;
  const by = {};
  for (const [t, x] of Object.entries(v.byType ?? {})) if (slowMotionProblems({ byType: { [t]: x } }).length === 0) by[t] = structuredClone(x);
  return Object.keys(by).length ? { byType: by } : null;
}
/** The stored value after a patch: type by type, each type merged part by part. */
function mergeSlowMotion(cur, patch) {
  if (patch === undefined) return cur ?? null;
  const out = structuredClone(cur ?? {});
  if (patch.byType) {
    out.byType = { ...(out.byType ?? {}) };
    for (const [t, x] of Object.entries(patch.byType)) out.byType[t] = { ...(out.byType[t] ?? {}), ...structuredClone(x) };
  }
  return Object.keys(out).length ? out : null;
}
/** What Settings > Clips > Slow motion offers: the types, the default, the speed range and the saved value per type
 *  (a type with nothing saved shows the default). */
export function slowMotionInfo(dataDir) {
  const d = reelEditDefaults().slowMotion;
  const saved = (readSettings(dataDir).clips.slowMotion ?? {}).byType ?? {};
  const value = { byType: {} };
  for (const t of SLOW_MOTION_TYPES) value.byType[t] = { on: saved[t]?.on ?? d.on, factor: saved[t]?.factor ?? d.factor };
  return { types: [...SLOW_MOTION_TYPES], defaults: { on: d.on, factor: d.factor }, range: { ...d.factorRange }, sec: d.sec, value };
}
// ---- slow motion end
// ---- montage music (D413 item 2, D414) begin: clips.montageMusic checks and read; also marked "montage music" in
// readSettings, settingsProblems and writeSettings. { on, folder, mode: random|fixed, fixedTrack: track id|null,
// avoidLast }: the user's NCS library for BeatDrop montages (data/clip/montage-music.json; the folder's drive rule and
// the credits live in services/clip/montage_music.py). Requested feature: on by default.
export const MONTAGE_MUSIC_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'montage-music.json');
let mmCache = null;
/** data/clip/montage-music.json, or null when unreadable. */
export function montageMusicDefaults() {
  if (mmCache) return mmCache;
  try { const j = JSON.parse(readFileSync(MONTAGE_MUSIC_FILE, 'utf8')); if (plainObj(j.defaults) && Array.isArray(j.modes)) mmCache = j; return mmCache; } catch { return null; }
}
const TRACK_ID = /^[0-9a-f]{16}$/;
/** Problems with a clips.montageMusic value; [] when fine. */
export function montageMusicProblems(v, d = montageMusicDefaults()) {
  if (!d) return ['montage music is not available (data/clip/montage-music.json is missing)'];
  if (!plainObj(v)) return ['clips.montageMusic must be an object'];
  const out = [];
  for (const k of Object.keys(v)) if (!Object.hasOwn(d.defaults, k)) out.push(`unknown clips.montageMusic setting ${k}`);
  if ('on' in v && typeof v.on !== 'boolean') out.push('clips.montageMusic.on must be true or false');
  if ('folder' in v && (typeof v.folder !== 'string' || v.folder.length > d.folderMaxChars || /[\x00-\x1f]/.test(v.folder)
    || (v.folder !== '' && (!path.win32.isAbsolute(v.folder) || v.folder.startsWith('\\\\'))))) out.push('clips.montageMusic.folder must be empty or a full folder path on this PC (like D:\\Music\\NCS)');
  if ('mode' in v && !d.modes.includes(v.mode)) out.push(`clips.montageMusic.mode must be one of ${d.modes.join(', ')}`);
  if ('fixedTrack' in v && v.fixedTrack !== null && !(typeof v.fixedTrack === 'string' && TRACK_ID.test(v.fixedTrack))) out.push('clips.montageMusic.fixedTrack must be empty or a track of the folder');
  if ('avoidLast' in v) out.push(...lookRange(v.avoidLast, d.avoidLast, 'clips.montageMusic.avoidLast', true));
  if (v.mode === 'fixed' && 'fixedTrack' in v && v.fixedTrack === null) out.push('pick the track to use every time, or choose random');
  return out;
}
const readMontageMusic = (v) => (v !== undefined && montageMusicDefaults() && montageMusicProblems(v).length === 0 ? structuredClone(v) : null);
/** The value the Settings page shows: the defaults plus the user's saved parts. */
export function montageMusicInfo(dataDir) {
  const d = montageMusicDefaults();
  if (!d) return null;
  return { defaults: d.defaults, modes: d.modes, avoidLast: d.avoidLast, value: { ...d.defaults, ...(readSettings(dataDir).clips.montageMusic ?? {}) } };
}
// ---- montage music end
// ---- match gate (D286 proposed) begin: clips.matchGate checks and read; also one line each in DEFAULTS,
// readSettings, settingsProblems and writeSettings, marked "match gate"
const okMinKills = (v) => v === null || (Number.isInteger(v) && v >= MIN_KILLS.min && v <= MIN_KILLS.max);

/** Problems with a clips.matchGate value (whole or partial: { top3?, minKills? }); [] when fine. */
export function matchGateProblems(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return ['clips.matchGate must be an object'];
  const out = [];
  for (const [k, v] of Object.entries(g)) {
    if (k === 'top3') { if (typeof v !== 'boolean') out.push('clips.matchGate.top3 must be true or false'); }
    else if (k === 'minKills') { if (!okMinKills(v)) out.push(`clips.matchGate.minKills must be null or a whole number ${MIN_KILLS.min}-${MIN_KILLS.max}`); }
    else out.push(`unknown match gate setting ${k}`);
  }
  return out;
}

/** clips.matchGate from a settings file value: each part checked on its own, defaults for anything missing or bad. */
function readMatchGate(g) {
  const d = DEFAULTS.clips.matchGate;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return { ...d };
  return { top3: typeof g.top3 === 'boolean' ? g.top3 : d.top3, minKills: okMinKills(g.minKills) ? g.minKills : d.minKills };
}
// ---- match gate end

// --- ui settings (D290) -------------------------------------------------------------------------------------------
// ui.motion: how the studio window animates: "system" (follow the Windows animation setting) | "on" | "off".
// Present in the file and in readSettings() only once the user has chosen. UJWALAM_REDUCE_MOTION still overrides.
export const UI_MOTION = Object.freeze(['system', 'on', 'off']);
// ui.workspace (D477, W1.1): which of the studio window's three workspaces was open last. It only changes what the window shows.
export const UI_WORKSPACES = Object.freeze(['streaming', 'creation', 'socials']);

// ---- guide settings (D294 proposed) begin: ui.guide = { tips, dismissed, tourDone } for the tips and the welcome tour
// (app/studio/src/guide.*, data/guide/*.json). tips: show tips and hints; dismissed: ids ticked "Don't show again"
// (short slugs from the data files, at most 200); tourDone: the welcome tour was finished or skipped for good.
// Also marked "guide" below: one line each in uiProblems, uiRead, mergeUi and settingsRoute (server.mjs).
export const GUIDE_DEFAULTS = Object.freeze({ tips: true, dismissed: Object.freeze([]), tourDone: false });
export const GUIDE_MAX_IDS = 200;
const GUIDE_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** Problems with a ui.guide value (whole or partial: { tips?, dismissed?, tourDone? }); [] when fine. */
export function guideProblems(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return ['ui.guide must be an object'];
  const out = [];
  for (const [k, v] of Object.entries(g)) {
    if (k === 'tips' || k === 'tourDone') { if (typeof v !== 'boolean') out.push(`ui.guide.${k} must be true or false`); }
    else if (k === 'dismissed') {
      if (!Array.isArray(v)) out.push('ui.guide.dismissed must be a list of ids');
      else if (v.length > GUIDE_MAX_IDS) out.push(`ui.guide.dismissed holds at most ${GUIDE_MAX_IDS} ids`);
      else if (v.some((x) => typeof x !== 'string' || !GUIDE_ID.test(x))) out.push('ui.guide.dismissed ids must be short lower-case slugs (a-z, 0-9, -)');
    } else out.push(`unknown guide setting ${k}`);
  }
  return out;
}

/** ui.guide from a settings file value: each part checked on its own, defaults for anything missing or bad. */
function readGuide(g) {
  const d = GUIDE_DEFAULTS;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return { tips: d.tips, dismissed: [], tourDone: d.tourDone };
  const ids = Array.isArray(g.dismissed) ? [...new Set(g.dismissed.filter((x) => typeof x === 'string' && GUIDE_ID.test(x)))].slice(0, GUIDE_MAX_IDS) : [];
  return { tips: typeof g.tips === 'boolean' ? g.tips : d.tips, dismissed: ids, tourDone: typeof g.tourDone === 'boolean' ? g.tourDone : d.tourDone };
}

/** A settings patch that changes nothing but ui.guide or ui.workspace (allowed while live: it only changes what the window shows). */
export const guideOnly = (patch) => !!patch && typeof patch === 'object' && Object.keys(patch).length === 1 && !!patch.ui && typeof patch.ui === 'object'
  && !Array.isArray(patch.ui) && Object.keys(patch.ui).length === 1 && (patch.ui.guide !== undefined || patch.ui.workspace !== undefined);
// ---- guide settings end

const uiProblems = (ui) => {
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return ['ui must be an object'];
  const out = [];
  for (const [k, v] of Object.entries(ui)) {
    if (k === 'theme' || k === 'effects') out.push(...themeProblems(k, v)); // D293
    else if (k === 'guide') out.push(...guideProblems(v)); // guide
    else if (k === 'snap') { if (typeof v !== 'boolean') out.push('ui.snap must be true or false'); } // D335
    else if (k === 'workspace') { if (!UI_WORKSPACES.includes(v)) out.push(`ui.workspace must be one of ${UI_WORKSPACES.join(', ')}`); } // D477
    else if (k !== 'motion') out.push(`unknown ui setting ${k}`);
    else if (!UI_MOTION.includes(v)) out.push(`ui.motion must be one of ${UI_MOTION.join(', ')}`);
  }
  return out;
};
const uiRead = (j) => {
  const ui = { ...(j?.ui && typeof j.ui === 'object' && UI_MOTION.includes(j.ui.motion) ? { motion: j.ui.motion } : {}), ...themeRead(j?.ui) }; // D293
  if (j?.ui && typeof j.ui === 'object' && j.ui.guide !== undefined) ui.guide = readGuide(j.ui.guide); // guide
  if (typeof j?.ui?.snap === 'boolean') ui.snap = j.ui.snap; // D335
  if (UI_WORKSPACES.includes(j?.ui?.workspace)) ui.workspace = j.ui.workspace; // D477
  return Object.keys(ui).length ? { ui } : {};
};
/** ui after a checked patch: motion replaces; guide merges part by part (dismissed is replaced whole, de-duplicated). */
const mergeUi = (cur, patch) => {
  const out = { ...(cur ?? {}), ...(patch ?? {}) };
  if (patch?.guide !== undefined) out.guide = readGuide({ ...(cur?.guide ?? {}), ...patch.guide }); // guide
  return out;
};
// --- end ui settings ----------------------------------------------------------------------------------------------

// --- theme settings (D293) ----------------------------------------------------------------------------------------
// ui.theme: id of the studio theme (data/themes/<id>.json, or a custom theme file the user added): lower-case letters,
// digits and dashes. Not checked against the installed list here: the window falls back to "violet-night" when the
// theme is missing. ui.effects: "full" (shadow, glow and extrusion as the theme says) | "reduced" (none) |
// "performance" (High performance, 2026-11-10: none, and no gradients, backdrop pattern, hover overlays or animation).
// Present in the file and in readSettings() only once the user has chosen.
export const UI_EFFECTS = Object.freeze(['full', 'reduced', 'performance']);
export const THEME_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const themeProblems = (k, v) => {
  if (k === 'theme') return typeof v === 'string' && v.length <= 40 && THEME_ID.test(v) ? [] : ['ui.theme must be a theme id (lower-case letters, digits and dashes, up to 40 characters)'];
  return UI_EFFECTS.includes(v) ? [] : [`ui.effects must be one of ${UI_EFFECTS.join(', ')}`];
};
const themeRead = (ui) => ({
  ...(typeof ui?.theme === 'string' && ui.theme.length <= 40 && THEME_ID.test(ui.theme) ? { theme: ui.theme } : {}),
  ...(UI_EFFECTS.includes(ui?.effects) ? { effects: ui.effects } : {}),
});
// --- end theme settings -------------------------------------------------------------------------------------------

const inside = (dir, root) => { const r = path.relative(path.resolve(root), path.resolve(dir)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/** Why a folder cannot be used, or null. forbidden: folders it must not be inside (the clips corpus, the install). */
export function folderProblem(dir, { forbidden = [] } = {}) {
  if (dir === null) return null;
  if (typeof dir !== 'string' || !dir || dir.length > 400) return 'not a folder path';
  if (!path.isAbsolute(dir) || dir.startsWith('\\\\')) return 'needs a full path on this PC (like D:\\Videos\\Ujwalam)';
  if (/[\0<>"|?*]/.test(dir.slice(2))) return 'has characters Windows does not allow';
  for (const f of forbidden.filter(Boolean)) if (inside(dir, f) || inside(f, dir)) return `may not be inside or around ${f}`;
  return null;
}

/** Settings with defaults for anything missing or invalid (a bad file never stops Ujwalam). */
export function readSettings(dataDir) {
  let j = null;
  try { j = JSON.parse(readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8')); } catch { j = null; }
  const c = j?.clips ?? {}; const f = j?.folders ?? {};
  const mode = (v, d) => (CLIP_MODES.includes(v) ? v : d);
  const dir = (v) => (typeof v === 'string' && !folderProblem(v) ? v : null);
  return {
    exists: j !== null,
    clips: { recording: mode(c.recording, DEFAULTS.clips.recording), live: mode(c.live, DEFAULTS.clips.live),
      recordLive: typeof c.recordLive === 'boolean' ? c.recordLive : DEFAULTS.clips.recordLive,
      cleanGameplay: typeof c.cleanGameplay === 'boolean' ? c.cleanGameplay : DEFAULTS.clips.cleanGameplay, matchGate: readMatchGate(c.matchGate),
      cleanGameplayPauseLive: typeof c.cleanGameplayPauseLive === 'boolean' ? c.cleanGameplayPauseLive : DEFAULTS.clips.cleanGameplayPauseLive, // D488 b
      ...(Object.keys(readReelLengths(c.reelLengths)).length ? { reelLengths: readReelLengths(c.reelLengths) } : {}), // reel length
      ...(Object.keys(readReelHooks(c.reelHooks)).length ? { reelHooks: readReelHooks(c.reelHooks) } : {}), // reel hook
      ...(readReelTransition(c.reelTransition) ? { reelTransition: readReelTransition(c.reelTransition) } : {}), // reel transition
      ...(readLook(c.look) ? { look: readLook(c.look) } : {}), // clip look
      ...(readReelStyles(c.reelStyles) ? { reelStyles: readReelStyles(c.reelStyles) } : {}), // reel styles
      ...(readRealismLooks(c.realismLooks) ? { realismLooks: readRealismLooks(c.realismLooks) } : {}), // realism looks
      ...(readSlowMotion(c.slowMotion) ? { slowMotion: readSlowMotion(c.slowMotion) } : {}), // slow motion
      ...(readMontageMusic(c.montageMusic) ? { montageMusic: readMontageMusic(c.montageMusic) } : {}), // montage music
      ...(typeof c.goEasy === 'boolean' ? { goEasy: c.goEasy } : {}), // job pacing (absent = on; superseded by speed, D462)
      ...(migrateSpeed(c.speed) ? { speed: migrateSpeed(c.speed) } : c.speed === undefined && c.goEasy === false ? { speed: 'fast' } : {}), // universal speed (D502 Part 2; absent = Balanced; old stage ids & goEasy:false migrated)
      ...(migrateQuality(c.quality) ?? migrateQuality(c.taskQuality) ? { quality: migrateQuality(c.quality) ?? migrateQuality(c.taskQuality) } : {}) }, // D502 Part 2: video quality (absent = High; migrates old taskQuality)
    folders: {
      recordings: dir(f.recordings),
      clips: dir(f.clips),
      ...Object.fromEntries(OPTIONAL_FOLDER_KEYS.flatMap((k) => (dir(f[k]) ? [[k, dir(f[k])]] : []))),
    },
    ...uiRead(j), // D290
    ...featuresRead(j), // feature settings (2026-11-26)
    ...looksRead(j), // Looks (D517): written by services/looks only
  };
}

// Looks (D517, L0): looks = the user's own values per look and the choice per category (services/looks/overrides.mjs
// writes it through ui/api/looks). Kept as it is on every other save; not accepted in a settings patch.
const looksRead = (j) => { const l = cleanLooks(j?.looks); return Object.keys(l).length ? { looks: l } : {}; };

// ---- feature settings (2026-11-26) begin: features = { <flag id>: true|false } for the finished features whose switch
// is a Settings toggle (data/flags.json "setting": true). Written only by services/flags set() (ui/api/flags/set, which
// also works while live); kept as it is on every other save. Not accepted in a settings patch.
const featuresRead = (j) => {
  const f = j?.features;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return {};
  const out = {};
  for (const [k, v] of Object.entries(f)) if (typeof v === 'boolean' && /^[a-z][a-z0-9-]{0,47}$/.test(k)) out[k] = v;
  return Object.keys(out).length ? { features: out } : {};
};
// ---- feature settings end

/** Problems with a settings change { clips?: {recording?, live?, recordLive?, matchGate?: {top3?, minKills?}},
 *  folders?: {recordings?, replays?, clips?, beatdrop?, longVideos?, postPackages?} }; [] when fine. */
export function settingsProblems(patch, { forbidden = [] } = {}) {
  const out = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return ['settings must be an object'];
  for (const k of Object.keys(patch)) if (!['clips', 'folders', 'ui'].includes(k)) out.push(`unknown setting ${k}`);
  if (patch.ui !== undefined) out.push(...uiProblems(patch.ui)); // D290
  for (const [k, v] of Object.entries(patch.clips ?? {})) {
    if (k === 'matchGate') out.push(...matchGateProblems(v)); // match gate
    else if (k === 'reelLengths') out.push(...reelLengthProblems(v)); // reel length
    else if (k === 'reelHooks') out.push(...reelHookProblems(v)); // reel hook
    else if (k === 'reelTransition') out.push(...reelTransitionProblems(v)); // reel transition
    else if (k === 'look') out.push(...lookProblems(v)); // clip look
    else if (k === 'reelStyles') out.push(...reelStylesProblems(v)); // reel styles
    else if (k === 'realismLooks') out.push(...realismLooksProblems(v)); // realism looks
    else if (k === 'slowMotion') out.push(...slowMotionProblems(v)); // slow motion
    else if (k === 'montageMusic') out.push(...montageMusicProblems(v)); // montage music
    else if (k === 'recordLive') { if (typeof v !== 'boolean') out.push('clips.recordLive must be true or false'); } // LC2
    else if (k === 'cleanGameplay') { if (typeof v !== 'boolean') out.push('clips.cleanGameplay must be true or false'); } // D413
    else if (k === 'cleanGameplayPauseLive') { if (typeof v !== 'boolean') out.push('clips.cleanGameplayPauseLive must be true or false'); } // D488 b
    else if (k === 'goEasy') { if (typeof v !== 'boolean') out.push('clips.goEasy must be true or false'); } // job pacing
    else if (k === 'quality') { if (!VIDEO_QUALITIES.includes(v)) out.push(`clips.quality must be one of ${VIDEO_QUALITIES.join(', ')}`); } // D502 Part 2
    else if (k === 'speed') { if (!pickableIds().includes(v)) out.push(`clips.speed must be one of ${pickableIds().join(', ')}`); } // universal speed (D502 Part 2)
    else if (!['recording', 'live'].includes(k)) out.push(`unknown clip setting ${k}`);
    else if (!CLIP_MODES.includes(v)) out.push(`clips.${k} must be one of ${CLIP_MODES.join(', ')}`);
  }
  for (const [k, v] of Object.entries(patch.folders ?? {})) {
    if (!FOLDER_KEYS.includes(k)) { out.push(`unknown folder setting ${k}`); continue; }
    const p = folderProblem(v, { forbidden });
    if (p) out.push(`${k} folder ${p}`);
  }
  return out;
}

/** Merge a checked change into the file (atomic write) and return the new settings. */
export function writeSettings(dataDir, patch) {
  const cur = readSettings(dataDir);
  const next = {
    // match gate: matchGate merges part by part, so changing minKills keeps top3 (and the other way round)
    clips: { ...cur.clips, ...(patch.clips ?? {}), matchGate: { ...cur.clips.matchGate, ...(patch.clips?.matchGate ?? {}) } },
    folders: { ...cur.folders, ...(patch.folders ?? {}) },
    ...(cur.ui || patch.ui ? { ui: mergeUi(cur.ui, patch.ui) } : {}), // D290, guide
    ...(cur.features ? { features: cur.features } : {}), // feature settings: kept (written by services/flags only)
    ...(cur.looks ? { looks: cur.looks } : {}), // Looks (D517): kept (written by services/looks only)
  };
  // reel length: per type merge, so changing one type keeps the others; a value equal to its default is not stored
  const rls = mergeReelLengths(cur.clips.reelLengths, patch.clips?.reelLengths);
  if (rls) next.clips.reelLengths = rls; else delete next.clips.reelLengths;
  const rhs = mergeReelHooks(cur.clips.reelHooks, patch.clips?.reelHooks); // reel hook: per type, defaults not stored
  if (rhs) next.clips.reelHooks = rhs; else delete next.clips.reelHooks;
  const lk = mergeLook(cur.clips.look, patch.clips?.look); // clip look: group by group
  if (lk) next.clips.look = lk; else delete next.clips.look;
  const rst = mergeReelStyles(cur.clips.reelStyles, patch.clips?.reelStyles); // reel styles: type by type
  if (rst) next.clips.reelStyles = rst; else delete next.clips.reelStyles;
  const rlk = mergeRealismLooks(cur.clips.realismLooks, patch.clips?.realismLooks); // realism looks: type by type
  if (rlk) next.clips.realismLooks = rlk; else delete next.clips.realismLooks;
  const slm = mergeSlowMotion(cur.clips.slowMotion, patch.clips?.slowMotion); // slow motion: type by type
  if (slm) next.clips.slowMotion = slm; else delete next.clips.slowMotion;
  // montage music: part by part (a saved value that no longer passes is dropped, not merged)
  if (patch.clips?.montageMusic) next.clips.montageMusic = { ...(cur.clips.montageMusic ?? {}), ...structuredClone(patch.clips.montageMusic) };
  if (next.clips.montageMusic && montageMusicProblems(next.clips.montageMusic).length) delete next.clips.montageMusic;
  for (const k of OPTIONAL_FOLDER_KEYS) {
    if (typeof next.folders[k] !== 'string' || !next.folders[k]) delete next.folders[k];
  }
  for (const k of FOLDER_KEYS) if (typeof next.folders[k] === 'string') mkdirSync(next.folders[k], { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, SETTINGS_FILE);
  writeFileSync(`${f}.tmp`, JSON.stringify({ $comment: 'Ujwalam settings (Settings in the studio window). D284.', ...next }, null, 2));
  renameSync(`${f}.tmp`, f);
  return { exists: true, ...next };
}

const cleanDir = (v) => (typeof v === 'string' && v ? v : null);
export const recordingsFolder = (dataDir, s = readSettings(dataDir), baseRecordingsDir = null) =>
  s.folders.recordings ?? cleanDir(baseRecordingsDir) ?? path.join(dataDir, 'recordings');
export const replaysFolder = (dataDir, s = readSettings(dataDir), baseRecordingsDir = null) =>
  s.folders.replays ?? path.join(recordingsFolder(dataDir, s, baseRecordingsDir), 'replay');
export const clipsFolder = (dataDir, s = readSettings(dataDir)) => s.folders.clips ?? path.join(dataDir, 'clips');
export const beatdropFolder = (dataDir, s = readSettings(dataDir)) => s.folders.beatdrop ?? clipsFolder(dataDir, s);
export const longVideosFolder = (dataDir, s = readSettings(dataDir)) => s.folders.longVideos ?? clipsFolder(dataDir, s);
export const postPackagesFolder = (dataDir, s = readSettings(dataDir)) => s.folders.postPackages ?? path.join(dataDir, 'posting', 'packages');

/** Active default paths per folder kind (with recordings -> replays and clips -> beatdrop/longVideos fallback). */
export function defaultFolders(dataDir, { settings = readSettings(dataDir), recordingsDir = null } = {}) {
  const recDefault = cleanDir(recordingsDir) ?? path.join(dataDir, 'recordings');
  const activeRec = settings.folders.recordings ?? recDefault;
  const activeClips = clipsFolder(dataDir, settings);
  return {
    recordings: recDefault,
    replays: path.join(activeRec, 'replay'),
    clips: path.join(dataDir, 'clips'),
    beatdrop: activeClips,
    longVideos: activeClips,
    postPackages: path.join(dataDir, 'posting', 'packages'),
  };
}

/** Effective resolved paths per folder kind. */
export function resolvedFolders(dataDir, { settings = readSettings(dataDir), recordingsDir = null } = {}) {
  const recordings = recordingsFolder(dataDir, settings, recordingsDir);
  return {
    recordings,
    replays: replaysFolder(dataDir, settings, recordings),
    clips: clipsFolder(dataDir, settings),
    beatdrop: beatdropFolder(dataDir, settings),
    longVideos: longVideosFolder(dataDir, settings),
    postPackages: postPackagesFolder(dataDir, settings),
  };
}

export const settingsExist = (dataDir) => existsSync(path.join(dataDir, SETTINGS_FILE));
