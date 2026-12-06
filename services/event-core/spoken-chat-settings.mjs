// SPDX-License-Identifier: GPL-3.0-or-later
// Spoken chat settings (D450). Node stdlib only. Shared by the event core (services/event-core/spoken-chat.mjs checks the
// file's modification time every 250 ms and parses it only when it changed, so a change applies while live) and the studio
// UI server (Settings > Chat, Skip, Mute).
//
// A damaged file never turns speech back on (review 2026-11-28): a bad key is dropped and the valid keys are kept;
// unreadable JSON reads as value null, and the event core then keeps its last good settings (muted when it has none).
//
// Defaults: data/chat/spoken-chat.json (committed). The user's choices: <dataDir>/spoken-chat.json, holding only the
// keys in USER_KEYS. skipSeq is a counter, not a setting: each Skip click adds one, and the speaker stops the message
// being spoken when it sees a new value. testSeq works the same for the Test spoken chat button (R1 phase 5): each click adds
// one, and the speaker says one fixed test sentence through Speaker.bot. No secret and no chat text is ever stored here.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULTS_FILE = path.join(REPO, 'data', 'chat', 'spoken-chat.json');
export const SETTINGS_FILE = 'spoken-chat.json';
export const USER_KEYS = Object.freeze(['enabled', 'muted', 'voice', 'sitrepVoice', 'nameSays', 'maxChars', 'maxBacklog', 'words', 'botNames', 'skipSeq', 'testSeq']);
export const LIMITS = Object.freeze({ maxChars: [20, 500], maxBacklog: [1, 50], words: 500, wordLen: 60, botNames: 200, voiceLen: 64 });

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const inRange = (n, [lo, hi]) => Number.isInteger(n) && n >= lo && n <= hi;
const strList = (v, max, len) => Array.isArray(v) && v.length <= max && v.every((s) => typeof s === 'string' && s.trim() !== '' && s.length <= len);

/** The committed defaults (throws on a broken file: that is a repo error, caught by the tests). */
export function loadDefaults(file = DEFAULTS_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  if (j.version !== 1) throw new Error('spoken-chat defaults: version must be 1');
  return j;
}

/** Problems with a user value (partial: only the keys given are checked). [] = fine. */
export function settingsProblems(v) {
  if (!isObj(v)) return [{ field: '', message: 'spoken chat settings must be an object' }];
  const out = [];
  for (const k of Object.keys(v)) if (!USER_KEYS.includes(k)) out.push({ field: k, message: `unknown setting "${k}"` });
  for (const k of ['enabled', 'muted', 'nameSays']) if (k in v && typeof v[k] !== 'boolean') out.push({ field: k, message: `${k} must be on or off` });
  if ('voice' in v && (typeof v.voice !== 'string' || v.voice.length > LIMITS.voiceLen || /[\u0000-\u001f]/.test(v.voice))) out.push({ field: 'voice', message: `the voice name must be text of at most ${LIMITS.voiceLen} characters` });
  // D500: the Mission SITREP radio voice (Settings > Mission), same rule as the chat voice name
  if ('sitrepVoice' in v && (typeof v.sitrepVoice !== 'string' || v.sitrepVoice.length > LIMITS.voiceLen || /[\u0000-\u001f]/.test(v.sitrepVoice))) out.push({ field: 'sitrepVoice', message: `the radio voice name must be text of at most ${LIMITS.voiceLen} characters` });
  if ('maxChars' in v && !inRange(v.maxChars, LIMITS.maxChars)) out.push({ field: 'maxChars', message: `the longest message must be ${LIMITS.maxChars[0]} to ${LIMITS.maxChars[1]} characters` });
  if ('maxBacklog' in v && !inRange(v.maxBacklog, LIMITS.maxBacklog)) out.push({ field: 'maxBacklog', message: `the waiting list must hold ${LIMITS.maxBacklog[0]} to ${LIMITS.maxBacklog[1]} messages` });
  if ('words' in v && !strList(v.words, LIMITS.words, LIMITS.wordLen)) out.push({ field: 'words', message: `words to skip: at most ${LIMITS.words}, each 1 to ${LIMITS.wordLen} characters` });
  if ('botNames' in v && !strList(v.botNames, LIMITS.botNames, 64)) out.push({ field: 'botNames', message: `bot names: at most ${LIMITS.botNames}, each 1 to 64 characters` });
  for (const k of ['skipSeq', 'testSeq']) if (k in v && !(Number.isInteger(v[k]) && v[k] >= 0)) out.push({ field: k, message: `${k} must be a whole number` });
  return out;
}

/** The user's stored value: { exists, value, corrupt? }. Bad keys are dropped one by one (the valid ones are kept);
 *  unreadable JSON (or not an object) gives value null: the caller keeps what it had. */
export function readUserSettings(dataDir) {
  const f = path.join(dataDir, SETTINGS_FILE);
  if (!existsSync(f)) return { exists: false, value: {} };
  let j;
  try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { return { exists: true, value: null, corrupt: true }; }
  if (!isObj(j)) return { exists: true, value: null, corrupt: true };
  const { $comment, ...v } = j;
  const value = {};
  let corrupt = false;
  for (const [k, x] of Object.entries(v)) {
    if (settingsProblems({ [k]: x }).length) corrupt = true; else value[k] = x;
  }
  return corrupt ? { exists: true, value, corrupt: true } : { exists: true, value };
}

/** mtime of the user file in ms (0 when missing): the event core parses the file only when it changes. */
export function settingsStamp(dataDir) {
  try { return statSync(path.join(dataDir, SETTINGS_FILE)).mtimeMs; } catch { return 0; }
}

/** Merges `patch` into the stored value and writes it atomically. -> { ok, problems, value } */
export function writeUserSettings(dataDir, patch) {
  const problems = settingsProblems(patch);
  if (problems.length) return { ok: false, problems };
  const value = { ...(readUserSettings(dataDir).value ?? {}), ...patch };
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, SETTINGS_FILE);
  writeFileSync(`${f}.tmp`, JSON.stringify({ $comment: 'Ujwalam spoken chat (Settings > Chat, D450). Applies while live. No secrets, no chat text.', ...value }, null, 2));
  renameSync(`${f}.tmp`, f);
  return { ok: true, problems: [], value };
}

/** Defaults + the user's value: the settings in effect. */
export function effectiveSettings(dataDir, defaults = loadDefaults(), last = null) {
  const u = typeof dataDir === 'string' ? readUserSettings(dataDir).value : {};
  if (u === null) return last ?? { ...defaults, muted: true, facebook: { ...(defaults.facebook ?? {}) }, skipSeq: 0, testSeq: 0 }; // unreadable: never speech back on
  return { ...defaults, ...u, facebook: { ...(defaults.facebook ?? {}) }, skipSeq: Number.isInteger(u.skipSeq) ? u.skipSeq : 0, testSeq: Number.isInteger(u.testSeq) ? u.testSeq : 0 };
}
