// SPDX-License-Identifier: GPL-3.0-or-later
// Go live platforms (D520, user's answers 2026-12-11): the per-platform part of the Go live window and of the live
// "join" card. One state for "is this platform on": the stream setup's outputs[].enabled while off air and the host's
// sink state while live; it is written only through POST /ui/api/outputs/toggle (settings-routes.mjs), which the
// Outputs panel, the Go live window and Settings > Stream all call. This file never writes `enabled`.
//
//   GET  /ui/api/golive/platforms                      { live, sharedTitle, rows: [row], customAllowed }
//        row: { id, name, platform, canvas, enabled, on, state, missing, connect: { ok, action, reason },
//               title: { can, value, reason }, category: { can, value, reason },
//               quality: { can, reason, output, bitrateKbps, choices: [{ output, label, bitrateKbps, ok, reason }] },
//               freshKey: { needed, ready } }
//   POST /ui/api/golive/platforms/details {id?, sharedTitle?, title?, categoryId?}   titles and categories (no secrets)
//   POST /ui/api/golive/platforms/quality {id, output, bitrateKbps}  that output's own rung, through the stream setup
//        save (platform limits from data/platforms, equal rungs merged by the validator). Off air only.
//        -> { ok, appliesAt, rungs } | 409 { error: 'no-room', text, nearest } | 422 { error: 'refused', text }
//   POST /ui/api/golive/custom {name, server, key}    a custom RTMP/RTMPS destination: the output is added to the
//        stream setup (switched on); the server address and key go to Windows Credential Manager only. Never logged,
//        never written to a file, never sent back.
//
// Titles: one shared title by default; a platform's own title replaces it for that platform only. Where a platform
// cannot be set from the app with the connections Ujwalam has, the row says why in plain words (greyed in the window).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadPlatforms, validate } from '../outputs/validate.mjs';
import { PLATFORMS_DIR } from '../../app/host/lib/outputs-plan.mjs';
import { readOptions, readSetup, setupProblems, toPlan } from './stream-setup.mjs';

export const DETAILS_FILE = 'golive-details.json';
export const TITLE_MAX = 100;

/** What each platform lets the app set, with the plain reason when it cannot (D520). Data the UI shows as is. */
export const ABILITIES = Object.freeze({
  youtube: { title: null, category: null, quality: 'Pick the YouTube size in the YouTube part of this window.' },
  facebook: { title: null, category: 'Set on Facebook: Ujwalam cannot set a category there.', quality: 'Facebook uses a shared stream that fits its limits.' },
  twitch: { title: "Set on Twitch's website: Ujwalam's Twitch connection can only read.", category: "Set on Twitch's website: Ujwalam's Twitch connection can only read.", quality: null },
  kick: { title: "Set on Kick's website: Kick goes through Streamer.bot, which Ujwalam only reads.", category: "Set on Kick's website: Kick goes through Streamer.bot, which Ujwalam only reads.", quality: null },
  instagram: { title: 'Set in the Instagram app.', category: 'Instagram has no category.', quality: 'Instagram uses a shared stream that fits its limits.' },
  custom: { title: 'A custom server has no title.', category: 'A custom server has no category.', quality: null },
});
const UNKNOWN = { title: 'Ujwalam cannot set this here.', category: 'Ujwalam cannot set this here.', quality: 'Ujwalam cannot set this here.' };
export const abilitiesOf = (platform) => ABILITIES[platform] ?? UNKNOWN;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

// ---- titles and categories (not secret: plain words the user typed) ----
export function readDetails(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, DETAILS_FILE), 'utf8'));
    const per = isPlain(j?.perOutput) ? j.perOutput : {};
    return { sharedTitle: typeof j?.sharedTitle === 'string' ? j.sharedTitle : '', perOutput: per };
  } catch { return { sharedTitle: '', perOutput: {} }; }
}
function writeDetails(dataDir, d) {
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, DETAILS_FILE);
  writeFileSync(`${f}.tmp`, `${JSON.stringify({ version: 1, sharedTitle: d.sharedTitle, perOutput: d.perOutput }, null, 2)}\n`);
  renameSync(`${f}.tmp`, f);
}
/** A title problem in plain words, or '' (empty = use the shared title). */
export function titleProblem(t) {
  if (typeof t !== 'string') return 'The title must be text.';
  if (t.trim().length > TITLE_MAX) return `The title is longer than ${TITLE_MAX} characters.`;
  if (/[<>]/.test(t)) return 'The title cannot contain < or >.';
  return '';
}
/** The title a platform goes live with: its own, else the shared one ('' = the platform keeps its own). */
export function titleFor(details, id) {
  const own = details.perOutput?.[id]?.title;
  return typeof own === 'string' && own.trim() !== '' ? own.trim() : String(details.sharedTitle ?? '').trim();
}

// ---- quality: one rung per distinct quality (encoder pool), limits from data/platforms ----
/** The NVENC rungs a setup's switched-on outputs use, after the validator merged equal rungs. */
export function rungsInUse(setup, { options = readOptions(), platforms = loadPlatforms(PLATFORMS_DIR) } = {}) {
  const on = { ...setup, outputs: setup.outputs.filter((o) => o.enabled) };
  if (!on.outputs.length) return [];
  const { config } = toPlan(on, { options, platforms, recordName: null, upscale: true });
  const res = validate(config, platforms);
  const used = new Set();
  for (const s of config.sinks) {
    const r = res.rungs.find((x) => x.id === s.encoder || (x.mergedFrom ?? []).includes(s.encoder));
    if (r) used.add(r.id);
  }
  return res.rungs.filter((r) => used.has(r.id)).map((r) => ({ id: r.id, canvas: r.canvas, w: r.w, h: r.h, bitrate: r.bitrate }));
}
function recommendedFor(platforms, platformId, resId, fps) {
  const v = platforms[platformId]?.videoBitrateKbps?.recommendedByResolution?.value;
  return v && Number.isInteger(v[`${resId}${fps}`]) ? v[`${resId}${fps}`] : null;
}
function ownProblems(setup, id, opts) {
  // Only this output's own problems: another output's fault (outputs[n] of a different n) never greys this one's sizes.
  const at = `outputs[${setup.outputs.findIndex((x) => x.id === id)}]`;
  return setupProblems(setup, { ...opts, upscale: true }).filter((p) => p.field === `output:${id}` || p.field === at || p.field?.startsWith(`${at}.`));
}
/** Each size an output can be sent at, with the bitrate it would use and whether its platform's limits allow it. */
export function qualityChoices(setup, id, { options = readOptions(), platforms = loadPlatforms(PLATFORMS_DIR) } = {}) {
  const o = setup.outputs.find((x) => x.id === id);
  if (!o || o.canvas !== 'H') return [];
  const fps = setup.video.fps;
  return options.resolutions.map((r) => {
    const cur = o.video?.output === r.id ? o.video.bitrateKbps : null;
    // Its saved bitrate, else the platform's recommendation for that size (data/platforms), else the main bitrate kept
    // inside the platform's own maximum (data/platforms videoBitrateKbps.max; never a hardcoded limit).
    const max = platforms[o.platform]?.videoBitrateKbps?.max?.value;
    const base = o.video?.bitrateKbps ?? setup.video.bitrateKbps;
    const kbps = cur ?? recommendedFor(platforms, o.platform, r.id, fps) ?? (Number.isInteger(max) ? Math.min(base, max) : base);
    const trial = withVideo(setup, id, { output: r.id, bitrateKbps: kbps });
    const bad = ownProblems(trial, id, { options, platforms });
    return { output: r.id, label: r.label, bitrateKbps: kbps, ok: bad.length === 0, reason: bad.length ? bad[0].message : '' };
  });
}
// The current quality: its own saved size, else the main size at the bitrate its choice list offers (kept inside the
// platform's maximum), so the list always shows what this Go live will send.
function qualityRow(setup, o, live, choices) {
  const output = o.video?.output ?? setup.video.output;
  const bitrateKbps = o.video?.bitrateKbps ?? choices.find((c) => c.output === output)?.bitrateKbps ?? setup.video.bitrateKbps;
  return { can: !live, reason: live ? 'Quality changes apply from the next Go live.' : '', output, bitrateKbps, choices };
}

export function withVideo(setup, id, video) {
  return { ...setup, outputs: setup.outputs.map((x) => (x.id === id ? { ...x, video: { output: video.output, bitrateKbps: video.bitrateKbps } } : x)) };
}
/**
 * Does a new quality for one output fit the encoder sessions there are room for? available: the NVENC sessions the host
 * probed (null = not known yet: the host's own probe at Go live decides, and its refusal is shown in plain words).
 * -> { ok, rungs, needed, available, text?, nearest? } nearest: a quality another switched-on output already uses that
 * this platform's limits allow (no new rung), or null.
 */
export function qualityFit(setup, id, video, { available = null, options = readOptions(), platforms = loadPlatforms(PLATFORMS_DIR) } = {}) {
  const next = withVideo(setup, id, video);
  const rungs = rungsInUse(next, { options, platforms });
  const nvenc = setup.video.hardware !== false;
  if (!nvenc || !Number.isInteger(available) || rungs.length <= available) return { ok: true, rungs: rungs.length, needed: rungs.length, available };
  const nearest = nearestShared(setup, id, video, { options, platforms });
  const text = `This graphics card has room for ${available} video encode${available === 1 ? '' : 's'} and this choice needs ${rungs.length}. `
    + (nearest ? `Use ${nearest.label} at ${Math.round(nearest.bitrateKbps / 100) / 10} Mbps instead: another platform already sends that, so it adds nothing.` : 'Pick the same quality as another platform.');
  return { ok: false, rungs: rungs.length, needed: rungs.length, available, text, nearest };
}
/** The quality closest to `video` that an existing main-canvas rung already sends and this output's limits allow. */
export function nearestShared(setup, id, video, { options = readOptions(), platforms = loadPlatforms(PLATFORMS_DIR) } = {}) {
  const others = { ...setup, outputs: setup.outputs.filter((o) => o.id !== id) };
  const want = options.resolutions.find((r) => r.id === video.output);
  const cands = [];
  for (const r of rungsInUse(others, { options, platforms })) {
    if (r.canvas !== 'H') continue;
    const res = options.resolutions.find((x) => x.w === Math.max(r.w, r.h) && x.h === Math.min(r.w, r.h));
    if (!res) continue;
    const v = { output: res.id, bitrateKbps: r.bitrate };
    if (ownProblems(withVideo(setup, id, v), id, { options, platforms }).length) continue;
    const d = Math.abs((want ? want.w * want.h : 0) - res.w * res.h) * 1e3 + Math.abs(video.bitrateKbps - r.bitrate);
    cands.push({ ...v, label: res.label, d });
  }
  cands.sort((a, b) => a.d - b.d);
  return cands.length ? { output: cands[0].output, bitrateKbps: cands[0].bitrateKbps, label: cands[0].label } : null;
}
/** "NVENC sessions available: 2, needed: 3" (the host's start refusal) -> 2, else null. */
export function availableFromHostError(msg) {
  const m = /NVENC sessions available:\s*(\d+)/.exec(String(msg ?? ''));
  return m ? Number(m[1]) : null;
}

// ---- custom RTMP / RTMPS servers ----
// Host, optional port, optional path of plain URL characters only (no spaces, control characters, quotes, ? or #).
const SERVER_RE = /^rtmps?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/i;
/** The first problem with a custom server, in plain words, or ''. Never echoes the key. */
export function customProblem(b) {
  const name = typeof b?.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 60) return 'Give the server a name (1 to 60 characters).';
  if (/[<>]/.test(name)) return 'The name cannot contain < or >.';
  const server = typeof b?.server === 'string' ? b.server.trim() : '';
  if (!SERVER_RE.test(server)) return 'The server address must start with rtmp:// or rtmps:// (for example rtmps://live.example.com/app).';
  const key = typeof b?.key === 'string' ? b.key : '';
  if (!key || key.length > 512 || /[\s\x00-\x1f\x7f]/.test(key)) return 'Paste the stream key (no spaces or control characters).';
  return '';
}
export function newCustomId(setup) {
  const ids = new Set(setup.outputs.map((o) => o.id));
  for (let n = 1; ; n++) if (!ids.has(`custom-${n}`)) return `custom-${n}`;
}

// ---- rows ----
/**
 * The window's rows. Pure. setup: the stream setup; info: Map id -> outputs.status sink ({ state, keyPresent, urlPresent })
 * or null; live: bool; details: readDetails(); extras: golive/extras view or null.
 */
export function platformRows(setup, { info = null, live = false, details = { sharedTitle: '', perOutput: {} }, extras = null, options = readOptions(), platforms = loadPlatforms(PLATFORMS_DIR) } = {}) {
  const included = new Set(toPlan(setup, { options, platforms, recordName: null, upscale: true }).included);
  return setup.outputs.map((o) => {
    const ab = abilitiesOf(o.platform);
    const s = info?.get?.(o.id) ?? null;
    const state = typeof s?.state === 'string' ? s.state : null;
    const running = state === 'live' || state === 'starting' || state === 'retrying';
    const missing = s?.keyPresent === false ? 'key' : s?.urlPresent === false ? 'server' : null;
    let connect = { ok: true, action: null, reason: '' };
    if (!included.has(o.id)) connect = { ok: false, action: 'settings', reason: 'This one needs the portrait canvas. Turn it on in Settings > Stream.' };
    else if (o.platform === 'facebook' && extras?.facebook && extras.facebook.ready !== true) connect = { ok: false, action: 'connect', reason: String(extras.facebook.text ?? 'Connect Facebook in Settings > Stream.') };
    else if (missing === 'key') connect = { ok: false, action: 'key', reason: 'No stream key saved. Click Add the key.' };
    else if (missing === 'server') connect = { ok: false, action: 'key', reason: 'No server address saved. Click Add the key.' };
    const per = details.perOutput?.[o.id] ?? {};
    const igReady = o.platform === 'instagram' ? extras?.instagram?.ready === true : true;
    return {
      id: o.id, name: o.name, platform: o.platform, canvas: o.canvas, enabled: o.enabled === true,
      on: live ? running : o.enabled === true, state, missing, connect,
      title: ab.title ? { can: false, value: '', reason: ab.title } : { can: true, value: typeof per.title === 'string' ? per.title : '', reason: '' },
      category: ab.category ? { can: false, value: '', reason: ab.category } : { can: true, value: typeof per.categoryId === 'string' ? per.categoryId : '', reason: '' },
      quality: ab.quality || o.canvas !== 'H'
        ? { can: false, reason: ab.quality ?? 'Portrait outputs use the portrait size in Settings > Stream.', output: null, bitrateKbps: null, choices: [] }
        : qualityRow(setup, o, live, qualityChoices(setup, o.id, { options, platforms })),
      freshKey: { needed: o.platform === 'instagram', ready: igReady },
    };
  });
}

/**
 * opts: { dataDir, host, json, saveSetup(setup) (settings-routes), extrasView?() -> golive/extras view,
 *         storeFor(target) -> { set(v), get(), delete() } (Windows Credential Manager; tests: memory), log? }
 */
export function createGoLivePlatforms(opts) {
  const { dataDir, host, json } = opts;
  const log = opts.log ?? (() => {});
  const ROUTES = new Set(['/ui/api/golive/platforms', '/ui/api/golive/platforms/details', '/ui/api/golive/platforms/quality', '/ui/api/golive/custom']);
  let lastAvailable = null; // NVENC sessions the host said were free at its last refusal (runtime probe), else null

  async function sinkInfo() {
    try {
      const r = await host.call('outputs.status', {});
      return new Map((Array.isArray(r?.sinks) ? r.sinks : []).filter((x) => typeof x?.id === 'string').map((x) => [x.id, x]));
    } catch { return null; }
  }
  async function hostLive() { try { return (await host.call('host.status', {}))?.live === true; } catch { return false; } }

  // One write at a time (custom, quality, details): each reads the setup inside the lock, so two parallel adds never
  // pick the same custom id or delete each other's Credential Manager entries (review MED-3).
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  async function handle(method, route, body, res) {
    if (!ROUTES.has(route)) return false;
    if (!dataDir) { json(res, 409, { error: 'no-data-dir' }); return true; }
    if (method === 'POST') return serial(() => handleInner(method, route, body, res));
    return handleInner(method, route, body, res);
  }
  async function handleInner(method, route, body, res) {
    let setup;
    try { setup = readSetup(dataDir).setup; } catch { json(res, 409, { error: 'setup-unreadable' }); return true; }
    if (method === 'GET' && route === '/ui/api/golive/platforms') {
      const [info, live] = await Promise.all([sinkInfo(), hostLive()]);
      let extras = null; try { extras = (await opts.extrasView?.()) ?? null; } catch { extras = null; }
      const details = readDetails(dataDir);
      json(res, 200, { live, sharedTitle: details.sharedTitle, rows: platformRows(setup, { info, live, details, extras }), customAllowed: setup.outputs.length < 12 });
      return true;
    }
    if (method !== 'POST' || !isPlain(body)) { json(res, 400, { error: 'bad-params' }); return true; }
    if (route === '/ui/api/golive/platforms/details') {
      const allowed = ['id', 'sharedTitle', 'title', 'categoryId'];
      if (Object.keys(body).some((k) => !allowed.includes(k))) { json(res, 400, { error: 'bad-params' }); return true; }
      const d = readDetails(dataDir);
      if (body.sharedTitle !== undefined) {
        const p = titleProblem(body.sharedTitle);
        if (p) { json(res, 422, { error: 'refused', text: p }); return true; }
        d.sharedTitle = body.sharedTitle.trim();
      }
      if (body.id !== undefined) {
        const o = setup.outputs.find((x) => x.id === body.id);
        if (!o) { json(res, 404, { error: 'unknown-output' }); return true; }
        const ab = abilitiesOf(o.platform);
        const cur = { ...(d.perOutput[o.id] ?? {}) };
        if (body.title !== undefined) {
          if (ab.title) { json(res, 422, { error: 'refused', text: ab.title }); return true; }
          const p = titleProblem(body.title);
          if (p) { json(res, 422, { error: 'refused', text: p }); return true; }
          cur.title = body.title.trim();
        }
        if (body.categoryId !== undefined) {
          if (ab.category) { json(res, 422, { error: 'refused', text: ab.category }); return true; }
          if (typeof body.categoryId !== 'string' || !/^\d{0,4}$/.test(body.categoryId)) { json(res, 400, { error: 'bad-category' }); return true; }
          cur.categoryId = body.categoryId;
        }
        d.perOutput = { ...d.perOutput, [o.id]: cur };
      }
      writeDetails(dataDir, d);
      json(res, 200, { ok: true, sharedTitle: d.sharedTitle, perOutput: d.perOutput });
      return true;
    }
    if (route === '/ui/api/golive/platforms/quality') {
      if (Object.keys(body).some((k) => !['id', 'output', 'bitrateKbps'].includes(k)) || typeof body.id !== 'string' || typeof body.output !== 'string'
        || !Number.isInteger(body.bitrateKbps) || body.bitrateKbps <= 0) { json(res, 400, { error: 'bad-params' }); return true; }
      const o = setup.outputs.find((x) => x.id === body.id);
      if (!o) { json(res, 404, { error: 'unknown-output' }); return true; }
      const ab = abilitiesOf(o.platform);
      if (ab.quality || o.canvas !== 'H') { json(res, 422, { error: 'refused', text: ab.quality ?? 'Portrait outputs use the portrait size in Settings > Stream.' }); return true; }
      if (await hostLive()) { json(res, 409, { error: 'live', text: 'Quality changes apply from the next Go live. Stop the stream to change it now.' }); return true; }
      const video = { output: String(body.output ?? ''), bitrateKbps: body.bitrateKbps };
      const fit = qualityFit(setup, o.id, video, { available: lastAvailable });
      if (!fit.ok) { json(res, 409, { error: 'no-room', text: fit.text, nearest: fit.nearest }); return true; }
      const w = await opts.saveSetup(withVideo(setup, o.id, video));
      if (!w.ok) { json(res, 422, { error: 'refused', text: (w.problems ?? []).map((p) => p.message).join(' ') || 'That quality is not allowed.' }); return true; }
      json(res, 200, { ok: true, appliesAt: w.appliesAt, rungs: fit.rungs });
      return true;
    }
    if (route === '/ui/api/golive/custom') {
      if (Object.keys(body).some((k) => !['name', 'server', 'key'].includes(k))) { json(res, 400, { error: 'bad-params' }); return true; }
      const problem = customProblem(body);
      if (problem) { json(res, 422, { error: 'refused', text: problem }); return true; }
      if (setup.outputs.length >= 12) { json(res, 422, { error: 'refused', text: 'There are already 12 destinations. Delete one in Settings > Stream first.' }); return true; }
      const id = newCustomId(setup);
      // While live it is saved switched off: a saved setup is applied live (D387), and a platform joins a running stream
      // only through its join card / outputs/toggle (review MED-1).
      const live = await hostLive();
      const next = { ...setup, outputs: [...setup.outputs, { id, name: body.name.trim(), platform: 'custom', canvas: 'H', enabled: !live }] };
      const problems = setupProblems(next, { upscale: true });
      if (problems.length) { json(res, 422, { error: 'refused', text: problems[0].message }); return true; }
      // The secrets go to Credential Manager first; the output is saved only when both are stored.
      try {
        await opts.storeFor(`Ujwalam/stream/${id}-server`).set(body.server.trim());
        await opts.storeFor(`Ujwalam/stream/${id}`).set(body.key);
      } catch {
        await Promise.allSettled([opts.storeFor(`Ujwalam/stream/${id}-server`).delete(), opts.storeFor(`Ujwalam/stream/${id}`).delete()]);
        json(res, 500, { error: 'store-failed', text: 'The server address and key could not be saved in Windows Credential Manager.' });
        return true;
      }
      const w = await opts.saveSetup(next);
      if (!w.ok) {
        await Promise.allSettled([opts.storeFor(`Ujwalam/stream/${id}-server`).delete(), opts.storeFor(`Ujwalam/stream/${id}`).delete()]);
        json(res, 422, { error: 'refused', text: (w.problems ?? []).map((p) => p.message).join(' ') || 'Not added.' });
        return true;
      }
      log('[studio-ui] golive: custom server added (address and key in Credential Manager)');
      json(res, 200, { ok: true, id, enabled: !live, appliesAt: w.appliesAt });
      return true;
    }
    json(res, 404, { error: 'not-found' });
    return true;
  }
  /** The host refused a start or a join for lack of NVENC sessions: remember how many it said were free. */
  function noteHostRefusal(msg) { const n = availableFromHostError(msg); if (n !== null) lastAvailable = n; }
  return { handle, noteHostRefusal, available: () => lastAvailable, titleFor: (id) => titleFor(readDetails(dataDir), id) };
}

export const detailsExist = (dataDir) => existsSync(path.join(dataDir, DETAILS_FILE));
