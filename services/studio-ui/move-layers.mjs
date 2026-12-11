// SPDX-License-Identifier: GPL-3.0-or-later
// Move layers between scenes (MV1, D512 / D515): Settings > Scenes "Move layers between scenes" (flag move-layers, a
// Settings feature, on by default). While it is on and the host runs the Move plugin, every scene switch on both
// canvases uses Move: a layer the two scenes share glides from its old place to its new one, the rest fades. A scene's
// own transition (set on that scene) still wins. The plugin missing, failed or disabled: the project's transition runs
// as before, and the page says why (transitions.types move.why). Loaded but it makes no transition ("broken", from
// transitions.types or from a switch the host ran as a fade, noteFallback): the same, with its own reason.
//
// The Move settings offered are the host's (transitions.types move.settings: each wrapped from the plugin's own
// obs_properties, its list or its range); the length is the transition's. Stored in <dataDir>/move-layers.json:
// { durationMs?, moveEasing?, moveFunction?, curve?, zoom? } (absent = the default: MOVE_DEFAULT_MS, the plugin's own).
// Move is never in a random pick or pool (auto-scenes.mjs POOL_EXCLUDED_TRANSITIONS).
//
// Routes (the server's token, Origin and CSRF checks apply as for every /ui/api route):
//   GET  /ui/api/move-layers           { on, available, why, reason, active, settings, values, durationMs, durationRange }
//   POST /ui/api/move-layers/settings  { durationMs?, <field>?: value | null (null = default) } -> the GET answer
//     checked against the host's own list (409 move-unavailable when the host does not run the plugin). Works while live
//     (one click, D332): the next switch uses it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MOVE_LAYERS_FLAG = 'move-layers';
export const MOVE_LAYERS_FILE = 'move-layers.json';
export const MOVE_LAYERS_ROUTES = Object.freeze(['/ui/api/move-layers', '/ui/api/move-layers/settings']);
// the glide length: 1 s as measured in MV0 (docs/evidence/2026-12-11-mv0-move-plugin.md); 0.1-5 s offered (agent values)
export const MOVE_DEFAULT_MS = 1000;
export const MOVE_MS_RANGE = Object.freeze([100, 5000]);
export const MOVE_FIELDS = Object.freeze(['moveEasing', 'moveFunction', 'curve', 'zoom']);
const TYPES_TTL_MS = 15_000;

/** Why Move cannot run, in plain words (Settings > Scenes). */
export const MOVE_WHY = Object.freeze({
  missing: 'The Move plugin is not installed. Download it in Settings > Transitions; it loads the next time the studio starts. Until then your scene transition runs.',
  failed: 'The Move plugin is installed but did not load (it may not fit this studio version). Your scene transition runs instead.',
  disabled: 'The Move plugin is switched off (it is on the plugin block list, or the studio started without plugins). Your scene transition runs instead.',
  broken: 'The Move plugin is installed but could not start its transition. Your scene transition runs instead. Restart the studio; if this stays, download the plugin again in Settings > Transitions.',
  'no-host': 'The studio engine is not running, so Move cannot be checked.',
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The stored values with a valid shape (ranges are the host's, checked on save). */
export function readMoveValues(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return {};
  let j = null;
  try { j = JSON.parse(readFileSync(path.join(dataDir, MOVE_LAYERS_FILE), 'utf8')); } catch { return {}; }
  if (!isPlain(j)) return {};
  const out = {};
  if (Number.isInteger(j.durationMs) && j.durationMs >= MOVE_MS_RANGE[0] && j.durationMs <= MOVE_MS_RANGE[1]) out.durationMs = j.durationMs;
  for (const k of ['moveEasing', 'moveFunction']) if (typeof j[k] === 'string' && /^[a-zA-Z]{1,16}$/.test(j[k])) out[k] = j[k];
  for (const k of ['curve', 'zoom']) if (typeof j[k] === 'number' && Number.isFinite(j[k])) out[k] = j[k];
  return out;
}

/** Problems of a change against the host's Move settings ([] when fine). null clears a field. */
export function moveValueProblems(patch, settings) {
  if (!isPlain(patch) || !Object.keys(patch).length) return ['nothing to change'];
  const out = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'durationMs') {
      if (v !== null && !(Number.isInteger(v) && v >= MOVE_MS_RANGE[0] && v <= MOVE_MS_RANGE[1])) out.push(`durationMs must be ${MOVE_MS_RANGE[0]}..${MOVE_MS_RANGE[1]}`);
      continue;
    }
    const f = Array.isArray(settings) ? settings.find((s) => s?.field === k) : null;
    if (!f) { out.push(`${k} is not a Move setting`); continue; }
    if (v === null) continue;
    if (f.kind === 'choice') { if (!f.choices.some((c) => c.id === v)) out.push(`${k} must be one of ${f.choices.map((c) => c.id).join(', ')}`); }
    else if (!(typeof v === 'number' && Number.isFinite(v) && v >= f.min && v <= f.max)) out.push(`${k} must be ${f.min}..${f.max}`);
  }
  return out;
}

/**
 * opts: { host: { call }, flags, dataDir, json, log?, now? }
 * want(): the transitions.set params every canvas switch should use ({ type: 'move', durationMs, ...fields }), or null
 * (flag off, or the host does not run Move). Reads transitions.types at most every 15 s.
 * noteFallback(why): the host ran a Move switch as a fade (server.mjs transitionSync, which then runs the canvas's
 * own transition); the page says why, and want() is null, until the studio restarts.
 */
export function createMoveLayers(opts) {
  const now = opts.now ?? Date.now;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let cache = { at: -Infinity, move: null, ok: false };
  let pending = null;
  let faded = null; // MV1 review: why the host last ran Move as a fade ('broken' / 'missing'), or null

  async function types(fresh = false) {
    if (!fresh && now() - cache.at < TYPES_TTL_MS) return cache;
    if (pending) return pending;
    pending = (async () => {
      let r = null;
      try { r = await opts.host.call('transitions.types', {}); } catch { r = null; }
      const move = Array.isArray(r?.types) ? r.types.find((t) => t?.type === 'move') ?? null : null;
      const was = cache.move?.available === true;
      cache = { at: now(), move, ok: Array.isArray(r?.types) };
      if (was !== (move?.available === true)) log(`move layers: the Move plugin is ${move?.available === true ? 'running' : `not running (${move?.why ?? 'not listed'})`}`);
      return cache;
    })();
    try { return await pending; } finally { pending = null; }
  }

  const on = () => !!opts.flags && opts.flags.isOn(MOVE_LAYERS_FLAG);
  // only the values this host still offers (a plugin update may drop a choice: that field is the plugin's default again)
  function params(move) {
    const v = readMoveValues(opts.dataDir);
    const p = { type: 'move', durationMs: v.durationMs ?? MOVE_DEFAULT_MS };
    for (const k of MOVE_FIELDS) if (v[k] !== undefined && moveValueProblems({ [k]: v[k] }, move?.settings).length === 0) p[k] = v[k];
    return p;
  }

  async function want() {
    if (!on()) return null;
    const c = await types();
    return c.move?.available === true && !faded ? params(c.move) : null;
  }

  function noteFallback(why) {
    const w = MOVE_WHY[why] ? why : 'broken';
    if (faded !== w) log(`move layers: the host ran Move as a fade (${w}); the scene transition runs`);
    faded = w;
  }

  async function view(fresh = false) {
    const c = await types(fresh);
    const available = c.move?.available === true && !faded;
    const why = available ? null : !c.ok ? 'no-host' : c.move?.available === true ? faded : MOVE_WHY[c.move?.why] ? c.move.why : 'missing';
    const p = params(c.move);
    return {
      on: on(), available, why, reason: why ? MOVE_WHY[why] : '', active: on() && available,
      settings: available && Array.isArray(c.move.settings) ? c.move.settings : [],
      values: Object.fromEntries(MOVE_FIELDS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]])),
      durationMs: p.durationMs, durationRange: MOVE_MS_RANGE, defaultMs: MOVE_DEFAULT_MS,
    };
  }

  function save(patch) {
    const cur = readMoveValues(opts.dataDir);
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete cur[k]; else cur[k] = v; }
    mkdirSync(opts.dataDir, { recursive: true });
    const f = path.join(opts.dataDir, MOVE_LAYERS_FILE);
    writeFileSync(`${f}.tmp`, JSON.stringify({ $comment: 'Ujwalam: Move layers between scenes (Settings > Scenes).', ...cur }, null, 2));
    renameSync(`${f}.tmp`, f);
  }

  async function handle(method, route, body, res) {
    if (!MOVE_LAYERS_ROUTES.includes(route)) return false;
    if (method === 'GET' && route === '/ui/api/move-layers') { opts.json(res, 200, await view(true)); return true; }
    if (method !== 'POST' || route !== '/ui/api/move-layers/settings') return false;
    if (typeof opts.dataDir !== 'string' || !opts.dataDir) { opts.json(res, 409, { error: 'no-data-dir' }); return true; }
    if (!isPlain(body) || Object.keys(body).some((k) => k !== 'durationMs' && !MOVE_FIELDS.includes(k))) { opts.json(res, 400, { error: 'bad-params' }); return true; }
    const c = await types(true);
    if (c.move?.available !== true || faded) { opts.json(res, 409, { error: 'move-unavailable', text: MOVE_WHY[faded ?? c.move?.why] ?? MOVE_WHY[c.ok ? 'missing' : 'no-host'] }); return true; }
    const problems = moveValueProblems(body, c.move.settings);
    if (problems.length) { opts.json(res, 400, { error: 'bad-params', problems }); return true; }
    try { save(body); } catch { opts.json(res, 500, { error: 'not-saved' }); return true; }
    opts.json(res, 200, await view());
    return true;
  }

  return { want, view, handle, noteFallback };
}
