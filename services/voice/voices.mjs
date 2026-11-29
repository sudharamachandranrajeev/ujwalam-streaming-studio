// SPDX-License-Identifier: GPL-3.0-or-later
// Character voices (R1 phase 6c, D458). Node stdlib only.
//
// Data: data/games/<game>/voices.json (characters -> chain; the host's voice filter runs the chain and knows no
// character). The user's choice: <dataDir>/voice.json { mode: 'auto'|'manual', manual, auto } so it survives a
// restart and an update.
//
// setCharacter(id, source):
//   source 'manual': id is a character id or 'off' -> that voice now, and it holds (auto readings are kept but not
//                    applied); id 'auto' -> back to auto: the last auto reading is applied (Off when none yet).
//   source 'auto':   the game-screen reading (a later step). Applied only while the mode is auto.
// Every change is one host call (voice.apply on the mic's project sound): it crossfades, works while live.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const voicesFile = (game = 'codm') => path.join(REPO, 'data', 'games', game, 'voices.json');
export const STATE_FILE = 'voice.json';

// Same ranges as app/host/src/voice_dsp.h parse_params (the host clamps; this check refuses).
export const RANGES = Object.freeze({
  highpassHz: [0, 2000], lowpassHz: [0, 20000], gainDb: [-24, 24], ceilingDb: [-12, -0.1],
  'pitch.semitones': [-12, 12], 'pitch.grainMs': [10, 40],
  'comb.ms': [0, 30], 'comb.feedback': [0, 0.9], 'comb.mix': [0, 1],
  'ring.hz': [0, 2000], 'ring.mix': [0, 1],
  'drive.amount': [0, 40], 'drive.mix': [0, 1],
  'breath.level': [0, 0.5],
  'bubble.rate': [0, 10], 'bubble.level': [0, 0.5],
  'squelch.level': [0, 0.5], 'squelch.ms': [20, 400],
  'compressor.thresholdDb': [-60, 0], 'compressor.ratio': [1, 20],
  'eq.hz': [20, 16000], 'eq.db': [-24, 24], 'eq.q': [0.1, 20],
});
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED = new Set(['off', 'auto']);

/** Problems in one chain object (empty = fine). */
export function chainProblems(chain, where = 'chain') {
  const out = [];
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(chain)) return [`${where} must be an object`];
  const check = (key, v) => {
    const r = RANGES[key];
    if (!r) return out.push(`${where}: unknown setting ${key}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < r[0] || v > r[1]) out.push(`${where}: ${key} must be a number ${r[0]}..${r[1]}`);
  };
  for (const [k, v] of Object.entries(chain)) {
    if (k === 'eq') {
      if (!Array.isArray(v) || v.length > 6) { out.push(`${where}: eq must be a list of at most 6 bands`); continue; }
      v.forEach((b, i) => (isObj(b) ? Object.entries(b).forEach(([bk, bv]) => check(`eq.${bk}`, bv)) : out.push(`${where}: eq band ${i} must be an object`)));
    } else if (isObj(v)) for (const [sk, sv] of Object.entries(v)) check(`${k}.${sk}`, sv);
    else check(k, v);
  }
  return out;
}

/** Reads and checks voices.json -> { version, characters: [{id, name, says, tags, chain}] }. Throws with all problems. */
export function loadVoices(file = voicesFile()) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const p = [];
  if (typeof j.version !== 'string') p.push('version must be a string');
  if (typeof j.source !== 'string') p.push('source must be a string');
  if (!Array.isArray(j.characters) || !j.characters.length) p.push('characters must be a non-empty list');
  const seen = new Set();
  for (const c of j.characters ?? []) {
    const w = `character ${c?.id}`;
    if (!ID_RE.test(c?.id ?? '') || RESERVED.has(c.id)) p.push(`${w}: id must be lowercase letters, digits, - (not off/auto)`);
    if (seen.has(c?.id)) p.push(`${w}: id used twice`);
    seen.add(c?.id);
    if (typeof c?.name !== 'string' || !c.name) p.push(`${w}: name missing`);
    if (!Array.isArray(c?.tags) || !c.tags.length) p.push(`${w}: tags missing`);
    p.push(...chainProblems(c?.chain, w));
  }
  if (p.length) throw new Error('voices.json: ' + p.join('; '));
  return j;
}

/** The project sound of the first microphone device (or null). */
export function micAudioOf(doc) {
  const mics = new Set((doc?.devices ?? []).filter((d) => d.kind === 'microphone').map((d) => d.id));
  return (doc?.audio?.sources ?? []).find((s) => mics.has(s.device))?.id ?? null;
}

function readState(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, STATE_FILE), 'utf8'));
    return { mode: j.mode === 'manual' ? 'manual' : 'auto', manual: typeof j.manual === 'string' ? j.manual : 'off', auto: typeof j.auto === 'string' ? j.auto : 'off' };
  } catch { return { mode: 'manual', manual: 'off', auto: 'off' }; }
}
function writeState(dataDir, s) {
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, STATE_FILE);
  writeFileSync(f + '.tmp', JSON.stringify(s, null, 2) + '\n');
  renameSync(f + '.tmp', f);
}

/**
 * opts: { dataDir, host ({ call(method, params) }), micAudio: () => string|null, file?, log? }
 * Returns { list(), current(), setCharacter(id, source), reapply() }.
 */
export function createVoiceControl(opts) {
  const log = opts.log ?? (() => {});
  const data = loadVoices(opts.file ?? voicesFile());
  const byId = new Map(data.characters.map((c) => [c.id, c]));
  let state = opts.dataDir ? readState(opts.dataDir) : { mode: 'manual', manual: 'off', auto: 'off' };
  let last = null; // last host answer

  const active = () => (state.mode === 'manual' ? state.manual : state.auto);
  const list = () => ({ version: data.version, characters: data.characters.map(({ id, name, says, tags }) => ({ id, name, says, tags })) });
  const current = () => ({ mode: state.mode, character: active(), manual: state.manual, auto: state.auto, host: last });

  async function push() {
    const audio = opts.micAudio?.();
    if (!audio) return { applied: false, reason: 'no-mic' };
    const id = active();
    const c = byId.get(id);
    last = await opts.host.call('voice.apply', { audio, chain: c ? c.chain : null, label: c ? c.name : '' });
    return { applied: true };
  }

  async function setCharacter(id, source = 'manual') {
    if (source !== 'manual' && source !== 'auto') throw Object.assign(new Error('source must be manual or auto'), { code: 'bad-params' });
    if (typeof id !== 'string' || !(id === 'off' || byId.has(id) || (id === 'auto' && source === 'manual'))) throw Object.assign(new Error('unknown character'), { code: 'unknown-character' });
    const before = active();
    if (source === 'auto') state = { ...state, auto: id };
    else if (id === 'auto') state = { ...state, mode: 'auto' };
    else state = { ...state, mode: 'manual', manual: id };
    if (opts.dataDir) writeState(opts.dataDir, state);
    const overridden = source === 'auto' && state.mode === 'manual';
    let r = { applied: false, reason: overridden ? 'manual-holds' : 'same' };
    if (!overridden && active() !== before) r = await push();
    else if (!overridden && last === null) r = await push();
    log(`[voice] ${source} ${id} -> ${active()} (${state.mode})`);
    return { ...current(), ...r, overridden };
  }

  // Puts the saved voice back when the host does not have it: after a host restart, or a mic source the host built
  // without it. Read-only when the host already matches. Returns { synced: bool, reason? }.
  async function sync() {
    const audio = opts.micAudio?.();
    if (!audio) return { synced: false, reason: 'no-mic' };
    let st;
    try { st = await opts.host.call('voice.status', { audio }); } catch { return { synced: false, reason: 'host' }; }
    const want = byId.get(active());
    if (st?.on === !!want && (!want || st.label === want.name)) return { synced: false, reason: 'matches' };
    if (!want && !st?.on) return { synced: false, reason: 'matches' };
    try { await push(); } catch { return { synced: false, reason: 'host' }; }
    log(`[voice] put back: ${active()}`);
    return { synced: true };
  }

  return { list, current, setCharacter, reapply: push, sync };
}
