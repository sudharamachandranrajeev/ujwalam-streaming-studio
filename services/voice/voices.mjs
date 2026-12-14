// SPDX-License-Identifier: GPL-3.0-or-later
// Character voices (R1 phase 6c, D458). Node stdlib only.
//
// Data: data/games/<game>/voices.json (characters -> chain; the host's voice filter runs the chain and knows no
// character). The user's choice: <dataDir>/voice.json, kept over a restart and an update.
//
// D536 (user 2026-12-14: "voice is only required when the streamer is roleplaying a character"): two choices.
//   character  who you play (roleplay): 'off', a character id, or 'auto' (the game-screen reading, a later step;
//              until a reading arrives it counts as no character). Shared with the face side: the live avatar
//              (facial mocap addendum F-M2) reads the same choice.
//   voice      'follow' (default): the character's voice only while you roleplay, that is a character is chosen AND
//              the face tracking (flag face-ai, "Face AI on the camera") is on; otherwise your plain voice.
//              Manual override: 'off' (always plain) or a character id (that voice always, face or not).
// Old files { mode, manual, auto } (D458) are read as character = manual (or 'auto'), voice = 'follow'.
//
// setCharacter(id, source):
//   source 'manual': id is a character id, 'off' or 'auto' -> the roleplay character.
//   source 'auto':   the game-screen reading. Stored; it counts only while the character is 'auto'.
// setVoice(v): 'follow', 'off' or a character id.
// Every change is one host call (voice.apply on the mic's project sound): it crossfades, works while live. A face
// tracking switch is picked up by sync() (the UI server calls it every 5 s).

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const voicesFile = (game = 'codm') => path.join(REPO, 'data', 'games', game, 'voices.json');
export const STATE_FILE = 'voice.json';

// Same ranges as app/host/src/voice_dsp.h parse_params (the host clamps; this check refuses).
export const RANGES = Object.freeze({
  highpassHz: [0, 2000], lowpassHz: [0, 20000], gainDb: [-24, 24], ceilingDb: [-12, -1],
  sibilantHz: [0, 12000], // D536: the band above stays out of the pitch shifter (host default 4500; 0 = no split)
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

const FRESH = Object.freeze({ version: 2, character: 'off', voice: 'follow', auto: 'off' });
const str = (v, d) => (typeof v === 'string' && v ? v : d);

/** A saved choice (either file shape) -> { version: 2, character, voice, auto }. Unknown ids stay; they resolve to off. */
export function normaliseState(j) {
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return { ...FRESH };
  const auto = str(j.auto, 'off');
  if (j.version === 2) return { version: 2, character: str(j.character, 'off'), voice: str(j.voice, 'follow'), auto };
  // D458 shape: { mode: 'manual'|'auto', manual, auto }
  return { version: 2, character: j.mode === 'auto' ? 'auto' : str(j.manual, 'off'), voice: 'follow', auto };
}

function readState(dataDir) {
  try { return normaliseState(JSON.parse(readFileSync(path.join(dataDir, STATE_FILE), 'utf8'))); } catch { return { ...FRESH }; }
}
function writeState(dataDir, s) {
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, STATE_FILE);
  writeFileSync(f + '.tmp', JSON.stringify(s, null, 2) + '\n');
  renameSync(f + '.tmp', f);
}

/**
 * opts: { dataDir, host ({ call(method, params) }), micAudio: () => string|null, mocapOn?: () => bool (face tracking
 *         on: flag face-ai; absent = off), file?, log? }
 * Returns { list(), current(), setCharacter(id, source), setVoice(v), reapply(), sync() }.
 */
export function createVoiceControl(opts) {
  const log = opts.log ?? (() => {});
  const data = loadVoices(opts.file ?? voicesFile());
  const byId = new Map(data.characters.map((c) => [c.id, c]));
  let state = opts.dataDir ? readState(opts.dataDir) : { ...FRESH };
  let last = null; // last host answer

  const mocap = () => { try { return opts.mocapOn?.() === true; } catch { return false; } };
  // Who you play now: the chosen character, or the game's reading while the choice is 'auto' (unknown ids = none).
  const playing = () => {
    const id = state.character === 'auto' ? state.auto : state.character;
    return byId.has(id) ? id : 'off';
  };
  // The voice the mic should have now, and why (the studio turns `why` into one plain sentence).
  function resolve() {
    const who = playing();
    if (state.voice !== 'follow') {
      const id = byId.has(state.voice) ? state.voice : 'off';
      return { id, why: id === 'off' ? 'always-plain' : 'manual' };
    }
    if (who === 'off') return { id: 'off', why: state.character === 'auto' ? 'waiting-for-game' : 'no-character' };
    if (!mocap()) return { id: 'off', why: 'face-ai-off' };
    return { id: who, why: 'roleplay' };
  }
  const list = () => ({ version: data.version, characters: data.characters.map(({ id, name, says, tags }) => ({ id, name, says, tags })) });
  const current = () => {
    const r = resolve();
    return {
      character: state.character, voice: state.voice, auto: state.auto, playing: playing(), mocap: mocap(),
      roleplay: playing() !== 'off' && mocap(), active: r.id, activeName: byId.get(r.id)?.name ?? '', why: r.why, host: last,
    };
  };

  async function push() {
    const audio = opts.micAudio?.();
    if (!audio) return { applied: false, reason: 'no-mic' };
    const c = byId.get(resolve().id);
    last = await opts.host.call('voice.apply', { audio, chain: c ? c.chain : null, label: c ? c.name : '' });
    return { applied: true };
  }
  async function change(next, what) {
    const before = resolve().id;
    state = next;
    if (opts.dataDir) writeState(opts.dataDir, state);
    const now = resolve();
    const r = now.id !== before || last === null ? await push() : { applied: false, reason: 'same' };
    log(`[voice] ${what} -> voice ${now.id} (${now.why})`);
    return { ...current(), ...r };
  }

  async function setCharacter(id, source = 'manual') {
    if (source !== 'manual' && source !== 'auto') throw Object.assign(new Error('source must be manual or auto'), { code: 'bad-params' });
    if (typeof id !== 'string' || !(id === 'off' || byId.has(id) || (id === 'auto' && source === 'manual'))) throw Object.assign(new Error('unknown character'), { code: 'unknown-character' });
    if (source === 'auto') {
      const overridden = state.character !== 'auto'; // a chosen character holds over the game's reading
      const r = await change({ ...state, auto: id }, `game reading ${id}`);
      return { ...r, overridden, ...(overridden && !r.applied ? { reason: 'manual-holds' } : {}) };
    }
    return { ...(await change({ ...state, character: id }, `character ${id}`)), overridden: false };
  }

  async function setVoice(v) {
    if (typeof v !== 'string' || !(v === 'follow' || v === 'off' || byId.has(v))) throw Object.assign(new Error('unknown voice'), { code: 'unknown-character' });
    return change({ ...state, voice: v }, `voice ${v}`);
  }

  // Makes the host match the choice: after a host restart, a mic source the host built without it, or the face
  // tracking switched on or off (the voice follows within one call, every 5 s). Read-only when the host already
  // matches. Returns { synced: bool, reason? }.
  async function sync() {
    const audio = opts.micAudio?.();
    if (!audio) return { synced: false, reason: 'no-mic' };
    let st;
    try { st = await opts.host.call('voice.status', { audio }); } catch { return { synced: false, reason: 'host' }; }
    const want = byId.get(resolve().id);
    if (st?.on === !!want && (!want || st.label === want.name)) return { synced: false, reason: 'matches' };
    if (!want && !st?.on) return { synced: false, reason: 'matches' };
    try { await push(); } catch { return { synced: false, reason: 'host' }; }
    const r = resolve();
    log(`[voice] made to match: voice ${r.id} (${r.why})`);
    return { synced: true };
  }

  return { list, current, setCharacter, setVoice, reapply: push, sync };
}
