// SPDX-License-Identifier: GPL-3.0-or-later
// UI server routes for the character voice (R1 phase 6c, D458; roleplay D536). No flag: a requested feature ships on,
// with the "Character" button in the mixer heading. Acts on the click (no confirm), also while live.
//
//   GET  /ui/api/voice   { characters: [{id, name, says, tags}], current: {character, voice, playing, mocap, roleplay,
//                        active, activeName, why, ...}, mic: the mic's project sound id or null }
//   POST /ui/api/voice   {character?, source?, voice?} (at least one of character / voice)
//                        character: a character id, 'off' or 'auto' = who you play (source 'manual', the default;
//                        source 'auto' is the game-screen reading, a later step: it counts only while the character
//                        is 'auto'). voice: 'follow' (the character's voice while Face AI is on), 'off' (always
//                        plain) or a character id (always that voice). -> { ok, ...current, applied, reason? }

import { loadProject } from '../project/store.mjs';
import { createVoiceControl, micAudioOf } from '../voice/voices.mjs';

export const VOICE_ROUTES = Object.freeze(['/ui/api/voice']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** opts: { dataDir, host, json, projectSync?, mocapOn? (face tracking on: flag face-ai), log?, control? (tests), now? (clock, tests) } */
export function createVoiceRoutes(opts) {
  const { json } = opts;
  const log = opts.log ?? (() => {});
  let control = opts.control ?? null;
  let loadError = null;
  // Host refusals back the 5 s sync off (5 -> 10 -> 20 -> 40 -> 60 s); logged once per failure streak.
  const now = opts.now ?? Date.now;
  let backoffMs = 0, nextSyncAt = 0;
  function hostFailed(why) {
    if (backoffMs === 0) log(`[studio-ui] voice: the host refused (${why}); retrying less often`);
    backoffMs = Math.min(60_000, backoffMs ? backoffMs * 2 : 5_000);
    nextSyncAt = now() + backoffMs;
  }
  function hostOk() {
    if (backoffMs) log('[studio-ui] voice: the host answers again');
    backoffMs = 0; nextSyncAt = 0;
  }
  function micAudio() {
    const file = opts.projectSync?.status?.().file;
    if (typeof file !== 'string') return null;
    try { return micAudioOf(loadProject(file).project); } catch { return null; }
  }
  function get() {
    if (control || loadError) return control;
    try { control = createVoiceControl({ dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null, host: opts.host, micAudio, mocapOn: opts.mocapOn, log }); } catch (e) { loadError = e.message; log(`[studio-ui] voice: ${e.message}`); }
    return control;
  }

  async function handle(method, route, body, res) {
    if (!VOICE_ROUTES.includes(route)) return false;
    const c = get();
    if (!c) return json(res, 500, { error: 'voices-unreadable', text: 'The character voice list could not be read.' }), true;
    if (method === 'GET') return json(res, 200, { ...c.list(), current: c.current(), mic: micAudio() }), true; // mic: its mixer strip (CUE)
    if (method !== 'POST') return json(res, 405, { error: 'method-not-allowed' }), true;
    const keys = isPlain(body) ? Object.keys(body) : null;
    if (!keys || !keys.length || keys.some((k) => k !== 'character' && k !== 'source' && k !== 'voice')
      || (body.character === undefined && body.voice === undefined)
      || (body.character !== undefined && typeof body.character !== 'string') || (body.voice !== undefined && typeof body.voice !== 'string')
      || (body.source !== undefined && (body.character === undefined || (body.source !== 'manual' && body.source !== 'auto')))) return json(res, 400, { error: 'bad-params' }), true;
    const ids = new Set(c.list().characters.map((x) => x.id)); // both checked before either changes
    if ((body.voice !== undefined && !(body.voice === 'follow' || body.voice === 'off' || ids.has(body.voice)))
      || (body.character !== undefined && !(body.character === 'off' || body.character === 'auto' || ids.has(body.character)))) {
      return json(res, 422, { error: 'unknown-character', text: 'There is no such character or voice.' }), true;
    }
    try {
      let r = null;
      if (body.voice !== undefined) r = await c.setVoice(body.voice);
      if (body.character !== undefined) {
        const a = await c.setCharacter(body.character, body.source ?? 'manual');
        r = r ? { ...a, applied: r.applied || a.applied } : a;
      }
      if (r.applied) hostOk();
      return json(res, 200, { ok: true, ...r }), true;
    } catch (e) {
      if (e.code === 'unknown-character') return json(res, 422, { error: e.code, text: 'There is no such character or voice.' }), true;
      hostFailed(e.message ?? 'host error');
      return json(res, 503, { error: 'host', text: 'The voice could not change now: ' + (e.message ?? 'host error') }), true;
    }
  }
  // Called every 5 s by the UI server: the saved voice comes back after a host restart, and the voice follows the face
  // tracking switch (D536).
  async function sync() {
    const c = get();
    if (!c) return { synced: false, reason: 'voices-unreadable' };
    if (now() < nextSyncAt) return { synced: false, reason: 'backoff' };
    const r = await c.sync();
    if (r.reason === 'host') hostFailed('sync'); else if (r.reason !== 'no-mic') hostOk();
    return r;
  }
  return { handle, micAudio, sync, backoffMs: () => backoffMs };
}
