// SPDX-License-Identifier: GPL-3.0-or-later
// Stream setup (D327, OS1/OS2): the user's stream settings and output list, kept in <dataDir>/stream-setup.json, and
// the output-graph plan they make (toPlan). The plan goes through the same validator and planner as every other plan
// (services/outputs/validate.mjs, app/host/lib/outputs-plan.mjs), so sinks never own encoders, equal rungs are
// deduplicated and audio is encoded once. Platform limits come from data/platforms only; a value over a limit is
// refused here with the platform's own message (setupProblems), never clamped.
//
// File shape (version 1):
//   { version: 1, canvasMode: "main" | "multi",
//     video: { fps, output: <resolution id>, hardware: bool, bitrateKbps, portraitBitrateKbps, quality: <preset id>, audioKbps,
//              portraitOutput?: <portrait resolution id> (D378; absent = stream-options portrait, 1080x1920),
//              latency?: 'ultraLow' | 'low' | 'normal' (YouTube latency mode of the events made at Go live; absent = normal) },
//     outputs: [ { id, name, platform, canvas: "H" | "V", enabled: bool, video?: { output, bitrateKbps } } ] }
// output.video (H only) gives that output its own rung (e.g. Twitch at 6000 kbps); without it the output uses the main
// rung of its canvas. canvasMode "main": portrait outputs stay in the list but are left out of the plan.
// A missing file is seeded from the live plan (stream-options.json seedPlan), values copied, never guessed.
// D453 (release 1.0 phase 3): Facebook and Instagram are normal outputs here (stream-options platforms "single" and
// "sharedStream"): one each, id = platform id, no bitrate of their own. toPlan adds their sinks with the add-on logic
// (services/outputs/facebook.mjs, instagram.mjs): an existing rung is reused when it passes the platform's limits, else
// the add-on rung is added. Their stream address and key: Facebook's are made at each Go live, Instagram's are pasted.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlatforms, validate } from '../outputs/validate.mjs';
import { liveSchemesOf, plan, PLATFORMS_DIR } from '../../app/host/lib/outputs-plan.mjs';
import { addInstagram, connectRow as instagramRow, loadAddon as instagramAddon } from '../outputs/instagram.mjs';
import { addFacebook, loadFacebookAddon } from '../outputs/facebook.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SETUP_FILE = 'stream-setup.json';
export const OPTIONS_FILE = path.join(REPO, 'data', 'stream', 'stream-options.json');
export const OUTPUT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_OUTPUTS = 12;
export const CANVAS_MODES = Object.freeze(['main', 'multi']);
// D378 -> D385: a stream may be sent larger than its canvas (GPU-scaled up, same aspect ratio), e.g. the 1080p canvas
// sent as 1440p so YouTube gives it its higher-quality encode. The user's bug report (2026-11-15) retired the switch
// (flag stream-upscale): picking 2K or 4K in Settings > Stream is the decision. Callers pass upscale: true.
// Validator codes that mean "a value is over a platform limit". Severity "warning" in data/platforms is still a limit
// for the settings page: the user asked for values to be refused, with the limit shown (D327).
export const LIMIT_CODES = Object.freeze(['BITRATE_RANGE', 'RESOLUTION_MAX', 'FPS_MAX', 'GOP_MAX', 'CODEC_REFUSED', 'RC_REFUSED', 'PROTO_UNSUPPORTED', 'AUDIO_BITRATE_RANGE', 'AUDIO_CODEC_REFUSED']);

export function readOptions(file = OPTIONS_FILE) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const keysOnly = (o, allowed, where, out) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) out.push({ field: where, message: `${where}: unknown setting "${k}"` }); };

function resolutionOf(options, id) { return options.resolutions.find((r) => r.id === id); }
/** The portrait stream size: video.portraitOutput from stream-options portraitResolutions, else the portrait default. */
export function portraitOf(options, v) {
  if (v?.portraitOutput === undefined) return options.portrait;
  return (options.portraitResolutions ?? []).find((r) => r.id === v.portraitOutput) ?? null;
}

/** Seeds a setup from a live plan file (copies the rung values of its config; nothing guessed). */
export function seedSetup({ options = readOptions(), planFile = path.join(REPO, options.seedPlan) } = {}) {
  const w = JSON.parse(readFileSync(planFile, 'utf8'));
  const cfg = typeof w.config === 'string' ? JSON.parse(readFileSync(path.resolve(REPO, w.config), 'utf8')) : w.config;
  const enc = new Map(cfg.encoders.map((e) => [e.id, e]));
  const realSinks = cfg.sinks.filter((s) => s.platform !== 'local');
  const hCanvas = cfg.canvases.find((c) => c.id === 'H');
  // The main H rung is the one the first H sink uses (the preset's direct YouTube rung).
  const firstH = realSinks.find((s) => enc.get(s.encoder)?.canvas === 'H');
  const firstV = realSinks.find((s) => enc.get(s.encoder)?.canvas === 'V');
  const mainH = enc.get(firstH.encoder);
  const mainV = firstV ? enc.get(firstV.encoder) : null;
  const resId = (e) => options.resolutions.find((r) => r.w === Math.max(e.w, e.h) && r.h === Math.min(e.w, e.h))?.id;
  const quality = options.qualityPresets.find((q) => q.id === options.seedQuality).id;
  return {
    version: 1,
    canvasMode: mainV ? 'multi' : 'main',
    video: {
      fps: mainH.fps ?? hCanvas.fps,
      output: resId(mainH),
      hardware: (mainH.encoder ?? 'nvenc') === 'nvenc',
      bitrateKbps: mainH.bitrate,
      portraitBitrateKbps: mainV ? mainV.bitrate : mainH.bitrate,
      quality,
      audioKbps: cfg.audio?.tracks?.[0]?.bitrate ?? 160
    },
    outputs: realSinks.map((s) => {
      const e = enc.get(s.encoder);
      const o = { id: s.id, name: platformLabel(options, s.platform) + (e.canvas === 'V' ? ' (portrait)' : ''), platform: s.platform, canvas: e.canvas, enabled: true };
      if (e.canvas === 'H' && e !== mainH) o.video = { output: resId(e), bitrateKbps: e.bitrate };
      return o;
    })
  };
}

export const platformLabel = (options, id) => options.platforms.find((p) => p.id === id)?.label ?? id;

/** Shape problems (types, ranges of the UI choices, ids). Platform limits are checked by setupProblems. */
export function shapeProblems(s, options = readOptions()) {
  const out = [];
  if (!isObj(s)) return [{ field: '', message: 'the stream setup must be an object' }];
  keysOnly(s, ['version', 'canvasMode', 'video', 'outputs'], 'setup', out);
  if (s.version !== 1) out.push({ field: 'version', message: 'version must be 1' });
  if (!CANVAS_MODES.includes(s.canvasMode)) out.push({ field: 'canvasMode', message: `canvas mode must be ${CANVAS_MODES.join(' or ')}` });
  const b = options.videoBitrateKbps;
  const kbps = (v, field, label) => {
    if (!Number.isInteger(v) || v < b.min || v > b.max) out.push({ field, message: `${label} must be a whole number of kbps from ${b.min} to ${b.max}` });
  };
  const v = s.video;
  if (!isObj(v)) out.push({ field: 'video', message: 'video settings are missing' });
  else {
    keysOnly(v, ['fps', 'output', 'hardware', 'bitrateKbps', 'portraitBitrateKbps', 'quality', 'audioKbps', 'portraitOutput', 'latency'], 'video', out);
    if (v.latency !== undefined && !LATENCY_MODES.includes(v.latency)) out.push({ field: 'video.latency', message: `stream latency must be one of ${LATENCY_MODES.join(', ')}` });
    if (!options.frameRates.includes(v.fps)) out.push({ field: 'video.fps', message: `frame rate must be one of ${options.frameRates.join(', ')}` });
    if (!resolutionOf(options, v.output)) out.push({ field: 'video.output', message: `output resolution must be one of ${options.resolutions.map((r) => r.id).join(', ')}` });
    if (!portraitOf(options, v)) out.push({ field: 'video.portraitOutput', message: `portrait resolution must be one of ${(options.portraitResolutions ?? []).map((r) => r.id).join(', ')}` });
    if (typeof v.hardware !== 'boolean') out.push({ field: 'video.hardware', message: 'hardware encoder must be on or off' });
    kbps(v.bitrateKbps, 'video.bitrateKbps', 'main video bitrate');
    kbps(v.portraitBitrateKbps, 'video.portraitBitrateKbps', 'portrait video bitrate');
    if (!options.qualityPresets.some((q) => q.id === v.quality)) out.push({ field: 'video.quality', message: `quality preset must be one of ${options.qualityPresets.map((q) => q.id).join(', ')}` });
    if (!options.audioBitratesKbps.includes(v.audioKbps)) out.push({ field: 'video.audioKbps', message: `audio bitrate must be one of ${options.audioBitratesKbps.join(', ')} kbps` });
  }
  if (!Array.isArray(s.outputs)) out.push({ field: 'outputs', message: 'outputs must be a list' });
  else {
    if (s.outputs.length > MAX_OUTPUTS) out.push({ field: 'outputs', message: `at most ${MAX_OUTPUTS} outputs` });
    const seen = new Set();
    s.outputs.forEach((o, i) => {
      const w = `outputs[${i}]`;
      if (!isObj(o)) { out.push({ field: w, message: `${w} must be an object` }); return; }
      keysOnly(o, ['id', 'name', 'platform', 'canvas', 'enabled', 'video'], w, out);
      // "record" and "record-v" are the plan's local recording sinks; ids double as Credential Manager names (Ujwalam/stream/<id>,
      // <id>-server, <id>-<quality key id>), so an id never ends like one of those suffixes.
      if (typeof o.id !== 'string' || !OUTPUT_ID.test(o.id) || o.id.length > 25 || RECORD_IDS.includes(o.id) || reservedSuffix(options, o.id)) out.push({ field: `${w}.id`, message: `${w}: id must be lowercase letters, digits and dashes (at most 25), not "record" or "record-v", and not end in ${['server', ...qualityKeysOf(options).map((q) => q.id)].map((x) => `"-${x}"`).join(', ')}` });
      else if (seen.has(o.id)) out.push({ field: `${w}.id`, message: `${w}: id "${o.id}" is used twice` });
      else seen.add(o.id);
      if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 60) out.push({ field: `${w}.name`, message: `${w}: name must be 1 to 60 characters` });
      const p = options.platforms.find((x) => x.id === o.platform);
      if (!p) out.push({ field: `${w}.platform`, message: `${w}: platform must be one of ${options.platforms.map((x) => x.id).join(', ')}` });
      else if (!p.canvases.includes(o.canvas)) out.push({ field: `${w}.canvas`, message: `${w}: ${p.label} takes the ${p.canvases.join(' or ')} canvas` });
      // D453: Facebook and Instagram: one output each, with the platform id as its id (fixed key names).
      if (p?.single === true && o.id !== p.id) out.push({ field: `${w}.id`, message: `Only one ${p.label} output can be added.` });
      if (p?.sharedStream === true && o.video !== undefined) out.push({ field: `${w}.video`, message: `${p.label} uses a shared stream and has no bitrate of its own.` });
      if (typeof o.enabled !== 'boolean') out.push({ field: `${w}.enabled`, message: `${w}: enabled must be true or false` });
      if (o.video !== undefined) {
        if (!isObj(o.video)) out.push({ field: `${w}.video`, message: `${w}: video must be an object` });
        else {
          keysOnly(o.video, ['output', 'bitrateKbps'], `${w}.video`, out);
          if (o.canvas !== 'H') out.push({ field: `${w}.video`, message: `${w}: only main-canvas outputs can have their own resolution and bitrate` });
          if (!resolutionOf(options, o.video.output)) out.push({ field: `${w}.video.output`, message: `${w}: output resolution must be one of ${options.resolutions.map((r) => r.id).join(', ')}` });
          kbps(o.video.bitrateKbps, `${w}.video.bitrateKbps`, `${w} video bitrate`);
        }
      }
    });
  }
  return out;
}

/** Stream latency choices (video.latency, user request 2026-12-09), lowest delay first; absent = 'normal' (as before). */
export const LATENCY_MODES = Object.freeze(['ultraLow', 'low', 'normal']);
export const LATENCY_LABEL = Object.freeze({ ultraLow: 'Ultra-low', low: 'Low', normal: 'Normal' });

/**
 * The YouTube latency mode for a stream whose shorter side is shortSide px: the chosen mode when YouTube allows it at
 * that size, else the next mode with more delay that does (data/platforms/youtube.json latencyModes: maxShortSide,
 * sourced). -> { mode, chosen, stepped } (stepped: the size did not allow the choice).
 */
export function youtubeLatencyOf(chosen, shortSide, platforms = loadPlatforms(PLATFORMS_DIR)) {
  const want = LATENCY_MODES.includes(chosen) ? chosen : 'normal';
  const rules = new Map((platforms?.youtube?.latencyModes?.value ?? []).map((m) => [m.id, m]));
  const fits = (id) => { const max = rules.get(id)?.maxShortSide; return max === null || max === undefined || !(shortSide > max); };
  const mode = LATENCY_MODES.slice(LATENCY_MODES.indexOf(want)).find(fits) ?? 'normal';
  return { mode, chosen: want, stepped: mode !== want };
}

/** The plan's local recording sink ids (H on the main rung; V on the portrait rung, LC1). Never an output id. */
export const RECORD_IDS = Object.freeze(['record', 'record-v']);
/** The V recording's file name from the H one: alpha.mkv -> alpha-v.mkv. */
export const vRecordName = (name) => name.replace(/(.[A-Za-z0-9]+)?$/, (ext) => `-v${ext}`);

const keyRefOf = (id) => `Ujwalam/stream/${id}`;

// D385: per-resolution stream keys (stream-options qualityKeys; a platform with keyPerQuality, YouTube). Largest first.
const qualityKeysOf = (options) => [...(options.qualityKeys ?? [])].sort((a, b) => b.minShortSide - a.minShortSide);
const keyPerQuality = (options, platformId) => options.platforms.some((p) => p.id === platformId && p.keyPerQuality === true);
const reservedSuffix = (options, id) => ['server', ...qualityKeysOf(options).map((q) => q.id)].some((x) => id.endsWith(`-${x}`));
/** The quality key entry ({ id, label, minShortSide }) for a stream of w x h, or null (the output's base key). */
export function qualityKeyOf(options, w, h) {
  const short = Math.min(w, h);
  return qualityKeysOf(options).find((q) => short >= q.minShortSide) ?? null;
}
/** The stream size (w, h) an output is sent at: its own rung, the portrait rung or the main rung. */
export function outputSize(setup, o, options = readOptions()) {
  if (o.canvas === 'V') return portraitOf(options, setup.video) ?? options.portrait;
  return resolutionOf(options, o.video?.output ?? setup.video.output);
}

/** A real target for an output, from the platform's ingest data (data/platforms/<id>.json ingest + protocols).
 *  quality: a qualityKeys entry when the output is sent at that size on a keyPerQuality platform (its own key). */
function targetOf(o, platform, quality = null) {
  const ingest = platform.ingest?.value;
  const protos = platform.protocols?.value ?? ['rtmps'];
  const keyRef = keyRefOf(quality ? `${o.id}-${quality.id}` : o.id);
  if (ingest?.serverFrom === 'data') {
    const srv = (ingest.servers ?? []).find((x) => x.url?.startsWith('rtmps://')) ?? ingest.servers?.[0];
    return { transport: srv.url.startsWith('rtmps://') ? 'rtmps' : 'rtmp', server: srv.id, keyRef };
  }
  // Per-account server, stored next to the key: rtmp or rtmps follows the stored address when the platform takes both.
  const transport = protos.includes('rtmp') && protos.includes('rtmps') ? 'auto' : (protos.includes('rtmps') ? 'rtmps' : 'rtmp');
  return { transport, serverRef: keyRefOf(`${o.id}-server`), keyRef };
}
/** D454: the size a YouTube stream key is for, from its key name (Ujwalam/stream/<id>[-1440p|-2160p]): '2K', '4K' or
 *  '1080p' (the plain key, used up to 1080p). Pure. */
export function keySizeLabel(keyRef, options = readOptions()) {
  const q = qualityKeysOf(options).find((x) => String(keyRef ?? '').endsWith(`-${x.id}`));
  return q ? q.label : '1080p';
}
/** D454: the plain sentence for a YouTube output whose key for the size it streams at is missing. */
export const missingSizeKeyText = (label) => `YouTube now streams at ${label} and needs your ${label} stream key. Paste it in Settings > Stream.`;
/** D454: one sentence per enabled YouTube output whose key for its current size is not stored ([] when all are).
 *  present: Map or object of credential target id -> true when its key is stored (the connect status rows). Pure. */
export function missingSizeKeys(setup, present, options = readOptions()) {
  const has = (id) => (present instanceof Map ? present.get(id) : present?.[id]) === true;
  const out = [];
  for (const o of setup?.outputs ?? []) {
    if (o.enabled === false || !keyPerQuality(options, o.platform)) continue;
    const size = outputSize(setup, o, options);
    const q = size ? qualityKeyOf(options, size.w, size.h) : null;
    const id = q ? `${o.id}-${q.id}` : o.id;
    if (!has(id)) { const t = missingSizeKeyText(q ? q.label : '1080p'); if (!out.includes(t)) out.push(t); }
  }
  return out;
}
function planTargetOf(setup, o, platform, options) {
  if (!keyPerQuality(options, o.platform)) return targetOf(o, platform);
  const size = outputSize(setup, o, options);
  return targetOf(o, platform, size ? qualityKeyOf(options, size.w, size.h) : null);
}

/**
 * Credential targets of every output in a setup, for the platform sign-in service (D327): [{ id, platform, canvas,
 * transport, keyRef, serverRef?, schemes? }]. Same key names as toPlan (Ujwalam/stream/<id>), but all outputs, also those
 * the current canvas mode leaves out of the plan or that are switched off, so a new output can be connected before use.
 * D385: an output on a keyPerQuality platform also gets one row per quality key ({ id: <output>-<quality>, sinkId:
 * <output>, quality, qualityLabel, fps }), so its 2K and 4K keys can be pasted or fetched before they are used.
 */
export function connectTargets(setup, { platforms = loadPlatforms(PLATFORMS_DIR), options = readOptions() } = {}) {
  const out = [];
  const fps = Number.isInteger(setup?.video?.fps) ? setup.video.fps : null;
  // A setup saved before D385 may hold an output whose id ends like a key row (e.g. "youtube-h-1440p"): that row is not
  // made, so one id never names two things (Codex review); shapeProblems refuses such an id at the next save or start.
  const outputIds = new Set((Array.isArray(setup?.outputs) ? setup.outputs : []).map((o) => o?.id));
  for (const o of Array.isArray(setup?.outputs) ? setup.outputs : []) {
    const pf = platforms[o?.platform];
    if (!pf || typeof o.id !== 'string') continue;
    // D453: Facebook's address and key are made at each Go live (nothing to connect here); Instagram's are pasted.
    if (o.platform === 'facebook') continue;
    if (o.platform === 'instagram') { try { out.push({ ...instagramRow({ platforms }), id: o.id }); } catch { /* add-on unreadable */ } continue; }
    const row = (t, extra = {}) => ({ id: o.id, platform: o.platform, canvas: o.canvas, transport: t.transport, keyRef: t.keyRef, ...(t.serverRef ? { serverRef: t.serverRef } : {}),
      ...(t.transport === 'auto' ? { schemes: liveSchemesOf(pf) } : {}), ...extra });
    out.push(row(targetOf(o, pf)));
    if (!keyPerQuality(options, o.platform)) continue;
    for (const q of [...qualityKeysOf(options)].reverse()) {
      if (outputIds.has(`${o.id}-${q.id}`)) continue;
      out.push(row(targetOf(o, pf, q), { id: `${o.id}-${q.id}`, sinkId: o.id, quality: q.id, qualityLabel: q.label, ...(fps ? { fps } : {}) }));
    }
  }
  return out;
}

/**
 * The output-graph config and targets for a setup: { config, targets, included }.
 * canvases: { H: {w,h}, V: {w,h} } the project's canvas sizes (default: the main output size and stream-options portrait).
 * opts.platforms: loaded data/platforms (tests); opts.recordName: the local recording file on the main H rung (null = none).
 * With a recording and a portrait (V) stream in the plan, the V canvas is recorded too ("record-v", <name>-v.mkv) on the
 * portrait stream's rung, so the kill montages and match reels can be cut after the stream (LC1, D333 proposed). It is
 * optional: a start without the V stream (output toggles) leaves it out, so it never adds an encoder.
 */
export function toPlan(setup, { options = readOptions(), canvases, platforms = loadPlatforms(PLATFORMS_DIR), recordName = 'stream.mkv', upscale = false } = {}) {
  const v = setup.video;
  const main = resolutionOf(options, v.output);
  const portrait = portraitOf(options, v);
  const cv = { H: canvases?.H ?? { w: main.w, h: main.h }, V: canvases?.V ?? options.portrait };
  const q = options.qualityPresets.find((x) => x.id === v.quality);
  const encoder = v.hardware ? 'nvenc' : 'x264';
  // D454 (release 1.0 phase 1): live rungs encode in one pass. Two-pass (qres) cost encode time on every frame of three
  // NVENC rungs on the laptop GPU (stream of 2026-11-28: 25-33 % of frames skipped for encoding lag).
  // D486: a quality preset may carry more NVENC settings (stream-options qualityPresets nvencOptions: tune, B-frames,
  // lookahead, Psycho Visual Tuning); they go on every NVENC rung of this plan.
  // Stream latency Ultra-low (2026-12-09): the NVENC low-latency tune and no B-frames (stream-options
  // latencyModes[].nvencOptions) replace the quality preset's tune and B-frames, so frames leave the encoder without
  // waiting for later ones. Other modes keep the quality preset as it is.
  const latOpts = (options.latencyModes ?? []).find((m) => m.id === v.latency)?.nvencOptions ?? {};
  const encOpts = encoder === 'nvenc' ? { preset: q[encoder], multipass: 'disabled', ...(q.nvencOptions ?? {}), ...latOpts } : { preset: q[encoder] };
  // upscale (D378, always on from D385): every rung may be larger than its canvas; the validator and the host still
  // refuse one that changes the canvas aspect ratio. The launcher plans without the project's canvas sizes, so the
  // mark goes on every rung, not only on those larger than the sizes known here.
  const rung = (id, canvas, w, h, bitrate) => ({
    id, canvas, w, h, fps: v.fps, codec: options.codec, bitrate, rc: options.rateControl, gop_sec: options.keyframeSec, encoder,
    encoderOptions: { ...encOpts }, ...(upscale ? { upscale: true } : {})
  });
  const included = setup.outputs.filter((o) => setup.canvasMode === 'multi' || o.canvas === 'H');
  const shared = (o) => options.platforms.some((p) => p.id === o.platform && p.sharedStream === true);
  const encoders = [rung('h-main', 'H', main.w, main.h, v.bitrateKbps)];
  if (included.some((o) => o.canvas === 'V' && !shared(o))) encoders.push(rung('v-main', 'V', portrait.w, portrait.h, v.portraitBitrateKbps));
  let sinks = [];
  const targets = {};
  included.forEach((o, i) => {
    if (shared(o)) return; // D453: added below, on a rung that fits the platform's limits
    let enc = o.canvas === 'V' ? 'v-main' : 'h-main';
    if (o.video) {
      const r = resolutionOf(options, o.video.output);
      enc = `h-${o.id}`;
      encoders.push(rung(enc, 'H', r.w, r.h, o.video.bitrateKbps));
      // D470: the re-encoder rung (Twitch/Kick, 1080p60 6 Mbps) uses the lighter encoder settings of stream-options
      // reencodeRung (NVENC p4, one pass, no lookahead): at 6 Mbps a slower preset adds encode time, not visible detail.
      // Only for the platforms reencodeRung.platforms names (D470 review): a YouTube output with its own size keeps the preset.
      const lighter = (options.reencodeRung?.platforms ?? []).includes(o.platform) ? options.reencodeRung?.[encoder] : null;
      if (lighter) encoders[encoders.length - 1].encoderOptions = { ...encoders[encoders.length - 1].encoderOptions, ...lighter };
    }
    sinks.push({ id: o.id, platform: o.platform, encoder: enc, proto: 'rtmps', priority: i + 1 });
    targets[o.id] = planTargetOf(setup, o, platforms[o.platform], options);
  });
  // D453: Facebook (H, the Twitch/Kick rung when it fits) and Instagram (V, the portrait rung when it fits), else the
  // add-on rung with this setup's encoder choice. The sink id is the platform id (shapeProblems), targets from the add-on.
  const audio = { tracks: [{ id: 'master', name: 'Master Track', codec: 'aac', bitrate: v.audioKbps, sampleRate: 48000 }] };
  const canvasList = [{ id: 'H', w: cv.H.w, h: cv.H.h, fps: v.fps }, { id: 'V', w: cv.V.w, h: cv.V.h, fps: v.fps }];
  for (const o of included.filter(shared)) {
    const addon = o.platform === 'facebook' ? loadFacebookAddon() : instagramAddon();
    const base = { canvases: canvasList, encoders: [...encoders], audio, sinks };
    const r = o.platform === 'facebook' ? addFacebook(base, { platforms, addon }) : addInstagram(base, { platforms, addon });
    const next = r.config.encoders.map((e) => (e.id === r.rung && !r.reused ? { ...e, encoder, encoderOptions: { ...encOpts } } : e));
    encoders.splice(0, encoders.length, ...next);
    sinks = r.config.sinks;
    targets[addon.sink.id] = { ...addon.target };
  }
  if (recordName) {
    sinks.push({ id: 'record', platform: 'local', encoder: 'h-main', proto: 'file', priority: included.length + 1 });
    targets.record = { transport: 'file', name: recordName };
    if (encoders.some((e) => e.id === 'v-main')) {
      sinks.push({ id: 'record-v', platform: 'local', encoder: 'v-main', proto: 'file', priority: included.length + 2 });
      targets['record-v'] = { transport: 'file', name: vRecordName(recordName), optional: true };
    }
  }
  const config = {
    name: 'Stream setup (Settings > Stream)',
    canvases: canvasList,
    encoders,
    audio,
    sinks
  };
  return { config, targets, included: included.map((o) => o.id) };
}

/** Every problem of a setup: shape first, then the platform limits (validator), with the limit's message. */
export function setupProblems(setup, { options = readOptions(), canvases, platforms = loadPlatforms(PLATFORMS_DIR), upscale = false } = {}) {
  const shape = shapeProblems(setup, options);
  if (shape.length) return shape;
  const { config } = toPlan(setup, { options, canvases, platforms, upscale });
  const res = validate(config, platforms);
  const out = [];
  const seen = new Set();
  for (const e of [...res.errors, ...res.warnings.filter((w) => LIMIT_CODES.includes(w.code))]) {
    if (e.code === 'SHARED_RUNG_CONFLICT' || !e.message || seen.has(e.message)) continue;
    seen.add(e.message);
    out.push({ field: e.sink ? `output:${e.sink}` : 'video', code: e.code, platform: e.platform, message: e.message });
  }
  return out;
}

/**
 * D385: the main video bitrate the page sets when the output resolution or frame rate changes: "<resolution id><fps>"
 * -> kbps, from the main output's platform data (YouTube recommendedByResolution, data/platforms). The main H rung goes
 * to YouTube (output topology, 2026-10-27). Only listed pairs; any other pair keeps the bitrate as it is.
 */
export function recommendedKbps(platforms = loadPlatforms(PLATFORMS_DIR), platformId = 'youtube') {
  const v = platforms[platformId]?.videoBitrateKbps?.recommendedByResolution?.value;
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, n]) => /^\d{3,4}p\d{2}$/.test(k) && Number.isInteger(n))) : {};
}

/** Plans a setup through the host planner (refuses what the planner refuses). allowLive for real targets. */
export function planSetup(setup, opts = {}) {
  const { config, targets } = toPlan(setup, opts);
  return { ...plan(config, targets, { platformsDir: opts.platformsDir, allowLive: opts.allowLive === true, policy: opts.policy, schemes: opts.schemes }), config, targets };
}

export const setupExists = (dataDir) => existsSync(path.join(dataDir, SETUP_FILE));

/** The stored setup, or the seed when there is none ({ exists }). A corrupt file throws (never silently replaced). */
export function readSetup(dataDir, { options = readOptions() } = {}) {
  const f = path.join(dataDir, SETUP_FILE);
  if (!existsSync(f)) return { exists: false, setup: seedSetup({ options }) };
  const { $comment, ...setup } = JSON.parse(readFileSync(f, 'utf8'));
  return { exists: true, setup };
}

/** Writes a setup after every check; returns { ok, problems, setup }. Nothing is written when a check fails. */
export function writeSetup(dataDir, setup, opts = {}) {
  const problems = setupProblems(setup, opts);
  if (problems.length) return { ok: false, problems };
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, SETUP_FILE);
  writeFileSync(`${f}.tmp`, JSON.stringify({ $comment: 'Ujwalam stream setup (Settings > Stream, D327). Used at the next live start.', ...setup }, null, 2));
  renameSync(`${f}.tmp`, f);
  return { ok: true, problems: [], setup };
}

/** Writes the plan file launch.mjs passes to the planner (planFile format), next to the setup. Returns its path. */
export function writePlanFile(dataDir, setup, opts = {}) {
  const { config, targets } = toPlan(setup, opts);
  const dir = path.join(dataDir, 'outputs');
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'stream-setup-plan.json');
  const body = { $comment: 'Generated from stream-setup.json at live start (D327). Do not edit; change Settings > Stream.', config, targets, policy: opts.policy ?? { retryBaseMs: 2000, retryCapMs: 30000, retryMax: 0, retryResetLiveMs: 30000 } };
  writeFileSync(`${f}.tmp`, JSON.stringify(body, null, 2));
  renameSync(`${f}.tmp`, f);
  return f;
}

/** A one-line summary for an output row: "1080p @ 60fps 7,500 kbps · Main canvas". */
export const FACEBOOK_OWN_ENCODE = 'Adds one more video encode (no Twitch or Kick output to share)';
export function outputSummary(setup, o, options = readOptions()) {
  const v = setup.video;
  if (options.platforms.some((p) => p.id === o.platform && p.sharedStream === true)) {
    // D453: the rung the plan binds it to (shared with another output when that one fits the platform's limits).
    const canvas = o.canvas === 'V' ? 'Portrait canvas' : 'Main canvas';
    if (o.canvas === 'V' && setup.canvasMode !== 'multi') return `Needs Main + portrait · ${canvas}`;
    try {
      const { config } = toPlan(setup, { options, recordName: null });
      const s = config.sinks.find((x) => x.id === o.id);
      const e = s && config.encoders.find((x) => x.id === s.encoder);
      // D453 review: Facebook on a rung of its own (no Twitch or Kick rung that fits) costs one more encode: say so.
      const alone = o.platform === 'facebook' && e && !config.sinks.some((x) => x.id !== o.id && x.encoder === e.id);
      if (e) return `${e.w}x${e.h} @ ${e.fps}fps ${e.bitrate.toLocaleString('en-US')} kbps · ${canvas}${alone ? ` · ${FACEBOOK_OWN_ENCODE}` : ''}`;
    } catch { /* below */ }
    return canvas;
  }
  const p = portraitOf(options, v) ?? options.portrait;
  const res = o.canvas === 'V' ? `${p.w}x${p.h}` : (o.video?.output ?? v.output);
  const kbps = o.canvas === 'V' ? v.portraitBitrateKbps : (o.video?.bitrateKbps ?? v.bitrateKbps);
  const canvas = o.canvas === 'V' ? 'Portrait canvas' : 'Main canvas';
  return `${res} @ ${v.fps}fps ${kbps.toLocaleString('en-US')} kbps · ${canvas}`;
}

/** A free output id for a platform (youtube-2, twitch-2, ...). */
export function newOutputId(setup, platform) {
  const ids = new Set(setup.outputs.map((o) => o.id));
  if (!ids.has(platform)) return platform;
  for (let n = 2; ; n++) if (!ids.has(`${platform}-${n}`)) return `${platform}-${n}`;
}
