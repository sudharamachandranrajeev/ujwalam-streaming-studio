// SPDX-License-Identifier: GPL-3.0-or-later
// UI server routes for Spoken chat (D450, docs/plan/2026-11-28-spoken-chat.md). No flag: a requested feature ships on
// (inline toggle in Settings > Chat). Every change is written to <dataDir>/spoken-chat.json and the event core reads it
// within a quarter second, so it applies while live. No chat text and no secret passes through here.
//
//   GET  /ui/api/spoken-chat                 { value (settings in effect), exists, corrupt, strip: true|false|null }
//   POST /ui/api/spoken-chat {value}         saves enabled, voice, sitrepVoice (D500 radio voice), nameSays, maxChars, maxBacklog, words, botNames (partial)
//                                            -> { ok, value } | 422 { problems }. Turning it on adds the Spoken chat
//                                            strip when it is missing (best effort: { strip: 'added'|'there'|'not-added' }).
//   POST /ui/api/spoken-chat/skip            stops the message being spoken (skipSeq + 1) -> { ok }
//   POST /ui/api/spoken-chat/mute {on}       Mute speech on/off -> { ok, muted }
//   POST /ui/api/spoken-chat/strip           the Spoken chat mixer strip (audio-routes op speaker-strip)
//   POST /ui/api/spoken-chat/test            Test spoken chat: the event core says one fixed sentence through Speaker.bot
//                                            (testSeq + 1; works while spoken chat is off or muted) -> { ok }
// GET also returns status: the event core's status file (spoken-chat-status.json: line, state, speakerbot, chat, heard
// counts per platform; no chat text, no names). Older than STATUS_STALE_MS: state 'unknown' (R1 phase 5, 2026-11-29).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { effectiveSettings, readUserSettings, writeUserSettings } from '../event-core/spoken-chat-settings.mjs';
import { STATUS_FILE } from '../event-core/spoken-chat.mjs';

export const SPOKEN_ROUTES = Object.freeze(['/ui/api/spoken-chat', '/ui/api/spoken-chat/skip', '/ui/api/spoken-chat/mute', '/ui/api/spoken-chat/strip', '/ui/api/spoken-chat/test']);
export const STATUS_STALE_MS = 15_000;

/** The event core's spoken chat status, or state 'unknown' when it is missing or old. */
export function readSpokenStatus(dataDir, nowMs = Date.now()) {
  const unknown = { state: 'unknown', line: 'Spoken chat: status unknown (the event core has not reported yet)' };
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, STATUS_FILE), 'utf8'));
    const at = Date.parse(j?.at);
    if (!Number.isFinite(at) || nowMs - at > STATUS_STALE_MS || typeof j.line !== 'string') return unknown;
    return { state: String(j.state), line: j.line, speakerbot: j.speakerbot, chat: j.chat, heard: j.heard ?? {}, spoken: j.spoken ?? 0, tests: j.tests ?? 0 };
  } catch { return unknown; }
}
const SETTABLE = ['enabled', 'voice', 'sitrepVoice', 'nameSays', 'maxChars', 'maxBacklog', 'words', 'botNames'];
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const pick = (s) => Object.fromEntries(['enabled', 'muted', 'voice', 'sitrepVoice', 'nameSays', 'maxChars', 'maxBacklog', 'words', 'botNames'].map((k) => [k, s[k]]));

/** opts: { dataDir, json, audio?: audio routes ({ hasSpeakerStrip(), addSpeakerStrip(res) }), log? } */
export function createSpokenChatRoutes(opts) {
  const { json } = opts;
  const dataDir = typeof opts.dataDir === 'string' ? opts.dataDir : null;
  const log = opts.log ?? (() => {});
  const strip = () => { try { return opts.audio?.hasSpeakerStrip?.() ?? null; } catch { return null; } };

  async function addStrip() {
    if (!opts.audio?.addSpeakerStrip) return 'not-added';
    if (strip() === true) return 'there';
    // the audio routes answer a collector instead of an HTTP response (audio-routes.mjs json)
    let r = null;
    try { await opts.audio.addSpeakerStrip({ __collect: (status, b) => { r = { status, body: b }; } }); } catch { return 'not-added'; }
    return r && r.status === 200 ? (r.body?.existed ? 'there' : 'added') : 'not-added';
  }

  async function handle(method, route, body, res) {
    if (!SPOKEN_ROUTES.includes(route)) return false;
    if (!dataDir) return json(res, 409, { error: 'no-data-dir' }), true;
    if (method === 'GET' && route === '/ui/api/spoken-chat') {
      const u = readUserSettings(dataDir);
      return json(res, 200, { value: pick(effectiveSettings(dataDir)), exists: u.exists, corrupt: u.corrupt === true, strip: strip(), status: readSpokenStatus(dataDir) }), true;
    }
    if (method !== 'POST') return json(res, 405, { error: 'method-not-allowed' }), true;
    if (route === '/ui/api/spoken-chat') {
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'value') || !isPlain(body.value) || Object.keys(body.value).some((k) => !SETTABLE.includes(k))) return json(res, 400, { error: 'bad-params' }), true;
      const wasOn = effectiveSettings(dataDir).enabled === true;
      const w = writeUserSettings(dataDir, body.value);
      if (!w.ok) return json(res, 422, { error: 'refused', problems: w.problems }), true;
      log(`[studio-ui] spoken chat: settings saved (${effectiveSettings(dataDir).enabled ? 'on' : 'off'})`);
      const turnedOn = !wasOn && body.value.enabled === true;
      const stripState = turnedOn ? await addStrip() : undefined;
      return json(res, 200, { ok: true, value: pick(effectiveSettings(dataDir)), ...(stripState ? { strip: stripState } : {}) }), true;
    }
    if (route === '/ui/api/spoken-chat/skip') {
      if (body && Object.keys(body).length) return json(res, 400, { error: 'bad-params' }), true;
      const seq = (effectiveSettings(dataDir).skipSeq ?? 0) + 1;
      const w = writeUserSettings(dataDir, { skipSeq: seq });
      return json(res, w.ok ? 200 : 500, { ok: w.ok }), true;
    }
    if (route === '/ui/api/spoken-chat/test') {
      if (body && Object.keys(body).length) return json(res, 400, { error: 'bad-params' }), true;
      const w = writeUserSettings(dataDir, { testSeq: (effectiveSettings(dataDir).testSeq ?? 0) + 1 });
      log('[studio-ui] spoken chat: test sentence asked');
      return json(res, w.ok ? 200 : 500, { ok: w.ok }), true;
    }
    if (route === '/ui/api/spoken-chat/mute') {
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'on') || typeof body.on !== 'boolean') return json(res, 400, { error: 'bad-params' }), true;
      const w = writeUserSettings(dataDir, { muted: body.on });
      log(`[studio-ui] spoken chat: ${body.on ? 'muted' : 'unmuted'}`);
      return json(res, w.ok ? 200 : 500, { ok: w.ok, muted: body.on }), true;
    }
    // /ui/api/spoken-chat/strip
    if (!opts.audio?.addSpeakerStrip) return json(res, 409, { error: 'no-mixer' }), true;
    await opts.audio.addSpeakerStrip(res);
    return true;
  }
  return { handle };
}
