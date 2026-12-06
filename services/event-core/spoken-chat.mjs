// SPDX-License-Identifier: GPL-3.0-or-later
// Spoken chat (D450, docs/plan/2026-11-28-spoken-chat.md). Node stdlib only (global WebSocket, Node >= 22).
//
// chat.message (event core bus, after moderation) -> filter -> skip-ahead queue -> the user's Speaker.bot (WebSocket
// Speak request). Runs inside the event core service. Settings (data/chat/spoken-chat.json + <dataDir>/spoken-chat.json,
// see spoken-chat-settings.mjs) are read every TICK_MS, so the toggle, Mute, Skip and the word list apply while live.
// The Speaker.bot port is the one in Settings > Chat & bots (<dataDir>/integrations.json, integrations.mjs).
//
// Chat text is untrusted data: it is only filtered and passed to Speaker.bot as the message string, never run, logged
// or stored. Log lines carry counts and reason codes only.
//
// Speaker.bot WebSocket requests (https://speaker.bot/api/websocket/requests, read 2026-11-28):
//   { "id": "<id>", "request": "Speak", "voice": "EventVoice", "message": "This is a test message", "badWordFilter": true }
//   { "id": "<id>", "request": "Stop" }   stops only the current speech
//   { "id": "<id>", "request": "Clear" }  clears pending events in the TTS queue
// The user's Speaker.bot is 0.1.7 (WebSocket server on 127.0.0.1:8083, endpoint "/", Auto Start on; user screenshot
// 2026-11-28); the shapes above come from the current docs, so Speak/Stop/Clear on 0.1.7 stay UNVERIFIED until the first
// real run. The docs give no response shape and no authentication. UNVERIFIED against a real Speaker.bot: the exact answer, and
// what Speak does with no "voice" (sent only when the user names a voice alias). Speaker.bot does not tell us when a
// message finished, so the next one is sent after an estimate (msPerChar per character, between minSpeakMs and
// maxSpeakMs); Speaker.bot queues anything that arrives early.
// 2026-11-29 stream (Speaker.bot 0.1.5, not 0.1.7): the link was open and chat arrived, yet Speaker.bot's own log shows no
// line from Ujwalam; every spoken line carried a voice alias. Likely cause: Speak without "voice" is ignored. UNVERIFIED
// until a Test spoken chat click with and without a voice name; readiness warns while the voice name is empty.
// 2026-12-06 (user screenshot of Speaker.bot's log, studio running with no voice name set): Speak without "voice" is NOT
// ignored. Speaker.bot picks a voice for "Websocket speak action N" by itself, and on the user's setup that voice was a
// Google ko-KR Chirp3-HD voice that Speaker.bot could not find, so nothing was spoken ("... was not found for a Websocket
// speak action"). A second screenshot showed why: the user's only voice alias (used as Default, Highlight and Event
// voice) holds that one Google voice and nothing else, so naming the alias does not help either. Fix on the user's
// side, in Speaker.bot: give the alias a voice that Speaker.bot can play.
//
// D500 Mission SITREP voice: sitrep({ text, atMs }) (the API method speech.sitrep, called by the overlay child) reads a
// SITREP line through this same link with the radio voice (sitrepVoice), so Ujwalam keeps one Speaker.bot client.
// The lines come from data/overlays/mission-sitrep.json (plain text, never chat).

import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readIntegrations } from '../studio-ui/integrations.mjs';
import { joinWords, PLATFORM_LABELS, SB_PLATFORMS } from './chat-readers.mjs';
import { effectiveSettings, loadDefaults, settingsStamp } from './spoken-chat-settings.mjs';

export const TICK_MS = 250;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
const SEEN_MAX = 500;

// ---- filter ----
const COMMAND_RE = /^\s*[!/]/u;
const LINK_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]{2,}\.(?:com|net|org|io|gg|tv|ly|be|me|co|in|xyz|app|dev|link|live|shop|info|ru|cn)\b)/iu;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/gu;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/gu;            // then kept only when it has at least 8 digits
const TOKEN_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/gu; // long mixed letters+digits
const HEX_RE = /\b[0-9a-f]{20,}\b/giu;
const RUN_RE = /(.)\1{3,}/gu;                          // "loooool" -> "loool"

const normName = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const normText = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Cuts at a word boundary at most `max` characters long (code points), no ellipsis. */
export function cut(text, max) {
  const cps = [...text];
  if (cps.length <= max) return text;
  const head = cps.slice(0, max).join('');
  const sp = head.lastIndexOf(' ');
  return (sp > max * 0.6 ? head.slice(0, sp) : head).trim();
}

/** Removes emails, phone-like numbers and token-like strings; collapses long letter runs and spaces. */
export function scrub(text) {
  return String(text)
    .replace(EMAIL_RE, ' ')
    .replace(TOKEN_RE, ' ')
    .replace(HEX_RE, ' ')
    .replace(PHONE_RE, (m) => ((m.match(/\d/g) ?? []).length >= 8 ? ' ' : m))
    .replace(RUN_RE, '$1$1$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * A stateful filter. check(event, settings, nowMs) -> { ok: true, text, name } | { ok: false, reason }.
 * reason: not-chat | empty | command | link | bot | word | repeat | flood
 */
export function createSpokenFilter() {
  const recent = new Map();   // normalised text -> last ms
  const perUser = new Map();  // user key -> [ms, ...] within the last minute
  let wordsKey = null; let wordsRe = null;

  function wordRe(words) {
    const key = words.join('\u0001');
    if (key !== wordsKey) {
      wordsKey = key;
      const parts = words.map((w) => w.trim()).filter(Boolean).map(escapeRe);
      wordsRe = parts.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join('|')})(?![\\p{L}\\p{N}])`, 'iu') : null;
    }
    return wordsRe;
  }

  function check(ev, s, now) {
    if (ev?.kind !== 'chat.message' || typeof ev.text !== 'string') return { ok: false, reason: 'not-chat' };
    const raw = ev.text.trim();
    if (!raw) return { ok: false, reason: 'empty' };
    if (COMMAND_RE.test(raw)) return { ok: false, reason: 'command' };
    if (LINK_RE.test(raw)) return { ok: false, reason: 'link' };
    const name = typeof ev.user?.displayName === 'string' ? ev.user.displayName : '';
    const bots = new Set((s.botNames ?? []).map(normName));
    if (name && bots.has(normName(name))) return { ok: false, reason: 'bot' };
    const re = wordRe(Array.isArray(s.words) ? s.words : []);
    if (re && (re.test(raw) || re.test(name))) return { ok: false, reason: 'word' };
    const text = cut(scrub(raw), s.maxChars ?? 200);
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return { ok: false, reason: 'empty' };

    const windowMs = (s.repeatWindowSec ?? 60) * 1000;
    const key = normText(text);
    const last = recent.get(key);
    if (last !== undefined && now - last < windowMs) return { ok: false, reason: 'repeat' };
    const who = ev.user?.pseudoId ?? `${ev.platform}:${normName(name)}`;
    const times = (perUser.get(who) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= (s.perUserPerMinute ?? 6)) { perUser.set(who, times); return { ok: false, reason: 'flood' }; }
    times.push(now); perUser.set(who, times);
    recent.delete(key); recent.set(key, now); // re-inserted so the map stays in time order for the prune below
    if (recent.size > SEEN_MAX) for (const [k, t] of recent) { if (now - t >= windowMs || recent.size > SEEN_MAX) recent.delete(k); else break; }
    if (perUser.size > SEEN_MAX) perUser.delete(perUser.keys().next().value);
    // the name is untrusted too: a name that is a link is never read, and it is cut short (review 2026-11-28)
    const said = LINK_RE.test(name) ? '' : cut(scrub(name), 40);
    return { ok: true, text, name: said };
  }
  return { check };
}

// ---- queue ----
/** Skip-ahead queue: when full, the oldest waiting message is dropped, so speech never runs minutes behind. */
export function createSpeechQueue() {
  let items = []; let dropped = 0;
  return {
    push(item, maxBacklog) {
      items.push(item);
      while (items.length > Math.max(1, maxBacklog)) { items.shift(); dropped++; }
    },
    next: () => items.shift() ?? null,
    clear() { const n = items.length; items = []; return n; },
    size: () => items.length,
    dropped: () => dropped,
  };
}

/** The message string Speaker.bot gets: "name says: text" when nameSays is on. */
export const spokenText = (item, s) => (s.nameSays && item.name ? `${item.name} says: ${item.text}` : item.text);

/** Speak request (shape: Speaker.bot docs, see the top of this file). voice only when the user named one. */
export function speakRequest(id, message, voice) {
  const r = { id, request: 'Speak', message, badWordFilter: true };
  if (typeof voice === 'string' && voice.trim()) r.voice = voice.trim();
  return r;
}

// ---- Speaker.bot link ----
/**
 * Keeps one WebSocket to Speaker.bot while wanted. opts: { url() -> 'ws://127.0.0.1:port/' | null, WebSocketImpl?,
 * now?, log? }. send(obj) -> true when written. Never throws.
 */
export function createSpeakerbotLink(opts) {
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  let ws = null; let open = false; let nextTry = 0; let delay = RECONNECT_MIN_MS;
  const st = { connects: 0, failures: 0, sent: 0, answers: 0, errors: 0 };

  function drop() {
    if (ws) { try { ws.close(); } catch { /* gone */ } }
    ws = null; open = false;
  }
  function ensure() {
    if (ws || now() < nextTry || typeof WS !== 'function') return;
    const url = opts.url();
    if (!url) { nextTry = now() + RECONNECT_MAX_MS; return; }
    let sock;
    try { sock = new WS(url); } catch { st.failures++; nextTry = now() + delay; delay = Math.min(delay * 2, RECONNECT_MAX_MS); return; }
    ws = sock;
    sock.onopen = () => { if (ws !== sock) return; open = true; st.connects++; delay = RECONNECT_MIN_MS; log('[spoken-chat] Speaker.bot connected'); };
    sock.onmessage = (m) => {
      st.answers++;
      try { const j = JSON.parse(String(m.data)); if (j && (j.status === 'error' || j.error)) st.errors++; } catch { /* not JSON: ignored */ }
    };
    const lost = () => {
      if (ws !== sock) return;
      if (open) log('[spoken-chat] Speaker.bot connection closed');
      else st.failures++;
      ws = null; open = false; nextTry = now() + delay; delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
    sock.onclose = lost;
    sock.onerror = lost;
  }
  return {
    want(on) { if (on) ensure(); else if (ws) drop(); },
    isOpen: () => open,
    send(obj) {
      if (!open || !ws) return false;
      try { ws.send(JSON.stringify(obj)); st.sent++; return true; } catch { return false; }
    },
    stats: () => ({ open, ...st }),
    close: drop,
  };
}

/** The Speaker.bot address from Settings > Chat & bots (127.0.0.1 only). */
export function speakerbotUrl(dataDir) {
  try {
    const port = readIntegrations(dataDir).value?.bots?.speakerbot?.port;
    return Number.isInteger(port) ? `ws://127.0.0.1:${port}/` : null;
  } catch { return null; }
}

// ---- status (R1 phase 5, 2026-11-29) ----
export const STATUS_FILE = 'spoken-chat-status.json';
/** The fixed sentence the Test spoken chat button says (never chat text). */
export const TEST_SENTENCE = 'This is a test of spoken chat from Ujwalam.';
export const UNREACHABLE_AFTER_MS = 5_000; // Speaker.bot wanted but not open this long: "not reachable"
const TEST_GIVE_UP_MS = 10_000;

/**
 * The one-line status the studio shows. in: { enabled, muted, speakerbot: 'connected'|'connecting'|'not-reachable',
 * chat: 'connected'|'not-connected', heard: { platform: n } } -> { state, line }
 */
export function statusLine(i) {
  if (i.enabled !== true) return { state: 'off', line: 'Spoken chat: off' };
  if (i.muted === true) return { state: 'muted', line: 'Spoken chat: muted' };
  if (i.speakerbot === 'not-reachable') return { state: 'speakerbot-unreachable', line: 'Spoken chat: Speaker.bot not reachable (start Speaker.bot and turn on its WebSocket server)' };
  // only readers that are connected: the Streamer.bot three together, others (Facebook) once they delivered a message
  const extra = Object.keys(i.heard ?? {}).filter((p) => !SB_PLATFORMS.includes(p) && PLATFORM_LABELS[p]);
  const on = [...(i.chat === 'connected' ? SB_PLATFORMS : []), ...extra].map((p) => PLATFORM_LABELS[p]);
  if (!on.length) return { state: 'no-chat', line: 'Spoken chat: no chat coming in (Streamer.bot not connected)' };
  return { state: 'listening', line: `Spoken chat: listening on ${joinWords(on)}` };
}

// ---- the service part ----
/**
 * opts: { bus, dataDir, readerState?() (the Streamer.bot connector's state(), seeds the reader status), settings?() (test seam: returns the settings in effect), link? (test seam), url?(),
 *         WebSocketImpl?, now?, setInterval?, clearInterval?, log? }
 * -> { stats(), skip(), stop() }
 */
export function createSpokenChat(opts) {
  const now = opts.now ?? Date.now;
  const si = opts.setInterval ?? setInterval;
  const ci = opts.clearInterval ?? clearInterval;
  const log = opts.log ?? (() => {});
  const defaults = opts.settings ? null : loadDefaults();
  // The user file is parsed only when its modification time changes (settingsStamp); a damaged file keeps the last good
  // settings (effectiveSettings with last).
  let stamp = null; let cached = null;
  const readSettings = opts.settings ?? (() => {
    const m = settingsStamp(opts.dataDir);
    if (cached && m === stamp) return cached;
    stamp = m;
    cached = effectiveSettings(opts.dataDir, defaults, cached);
    return cached;
  });
  const link = opts.link ?? createSpeakerbotLink({ url: opts.url ?? (() => speakerbotUrl(opts.dataDir)), WebSocketImpl: opts.WebSocketImpl, now, log });
  const filter = createSpokenFilter();
  const queue = createSpeechQueue();
  const st = { heard: 0, queued: 0, spoken: 0, skipped: 0, notSent: 0, byReason: {} };
  let s = readSettings();
  let active = s.enabled === true && s.muted !== true;
  let lastSkip = s.skipSeq ?? 0;
  let lastTest = s.testSeq ?? 0;
  let busyUntil = 0; let seq = 0; let stopped = false;
  // D500: when a SITREP line may still be playing (kept apart from busyUntil, the chat line's time, so turning spoken
  // chat off never cuts a radio line: that has its own switch; Mute cuts both)
  let srBusyUntil = 0;
  // Mascots voice: kept apart from chat's busyUntil too; Mute and Skip cut it
  let mcBusyUntil = 0;
  const rid = () => `ujw-spoken-${++seq}`;
  // status: the chat readers (one Streamer.bot connection for YouTube, Twitch and Kick), messages heard per platform
  // (counts only), Speaker.bot reachability, and a pending Test spoken chat click
  // seeded from the connector (review 2026-11-29): at a swap hand-off it may be connected before this subscribes
  const seeded = (() => { try { return opts.readerState?.() === 'connected'; } catch { return false; } })();
  let chatState = seeded ? 'connected' : 'not-connected'; const heard = {};
  let keepLinkUntil = 0; // the link stays wanted this long after a test sentence, so it is not closed mid-send
  let wantedSince = null; let testUntil = 0; let lastStatus = null; let lastWrite = 0;

  function apply(next) {
    const want = next.enabled === true && next.muted !== true;
    if (active && !want) { // turned off or muted: nothing waiting is read later
      queue.clear();
      // Clear and Stop act on Speaker.bot's whole queue (its own alerts and announcements too), so they are sent only
      // while one of our messages may still be playing (review 2026-11-28; UNVERIFIED what Speaker.bot cuts).
      // D500: Mute also cuts a SITREP line; plain "off" only a chat line
      const muting = next.muted === true;
      if (now() < busyUntil || (muting && (now() < srBusyUntil || now() < mcBusyUntil))) {
        link.send({ id: rid(), request: 'Clear' });
        link.send({ id: rid(), request: 'Stop' });
      }
      busyUntil = 0;
      if (muting) { srBusyUntil = 0; mcBusyUntil = 0; }
      log(`[spoken-chat] ${next.enabled === true ? 'muted' : 'off'}`);
    } else if (!active && want) log('[spoken-chat] on');
    else if (!active && next.muted === true && s.muted !== true && (now() < srBusyUntil || now() < mcBusyUntil)) { // D500: a SITREP or mascot line read with chat off
      link.send({ id: rid(), request: 'Clear' });
      link.send({ id: rid(), request: 'Stop' });
      srBusyUntil = 0;
      mcBusyUntil = 0;
    }
    active = want;
    if ((next.skipSeq ?? 0) !== lastSkip) { lastSkip = next.skipSeq ?? 0; skip(); }
    if ((next.testSeq ?? 0) !== lastTest) { lastTest = next.testSeq ?? 0; testUntil = now() + TEST_GIVE_UP_MS; log('[spoken-chat] test sentence asked'); }
    s = next;
  }

  /** Skip: Stop only while our message's estimated time has not passed (Stop would cut whatever Speaker.bot says). */
  function skip() {
    if (now() < Math.max(busyUntil, srBusyUntil, mcBusyUntil) && link.send({ id: rid(), request: 'Stop' })) st.skipped++;
    busyUntil = 0; srBusyUntil = 0; mcBusyUntil = 0;
  }

  function onChat(ev) {
    if (stopped) return;
    if (typeof ev?.platform === 'string' && PLATFORM_LABELS[ev.platform]) heard[ev.platform] = (heard[ev.platform] ?? 0) + 1;
    if (!active) return;
    st.heard++;
    const r = filter.check(ev, s, now());
    if (!r.ok) { st.byReason[r.reason] = (st.byReason[r.reason] ?? 0) + 1; return; }
    queue.push({ text: r.text, name: r.name }, s.maxBacklog ?? 5);
    st.queued++;
  }

  function speakerState() {
    if (link.isOpen()) return 'connected';
    return wantedSince !== null && now() - wantedSince >= UNREACHABLE_AFTER_MS ? 'not-reachable' : 'connecting';
  }

  function status() {
    const sp = speakerState();
    const r = statusLine({ enabled: s.enabled, muted: s.muted, speakerbot: sp, chat: chatState, heard });
    return { ...r, speakerbot: sp, chat: chatState, heard: { ...heard }, spoken: st.spoken, tests: st.tests ?? 0 };
  }

  /** The status file for the studio (no chat text, no names): rewritten when the line changes, else every 5 s. */
  function publishStatus() {
    const cur = status();
    const changed = !lastStatus || cur.line !== lastStatus.line;
    if (changed) log(`[spoken-chat] ${cur.line}`);
    if (typeof opts.dataDir === 'string' && (changed || now() - lastWrite >= 5_000)) {
      lastWrite = now();
      try {
        const f = path.join(opts.dataDir, STATUS_FILE);
        writeFileSync(`${f}.tmp`, JSON.stringify({ ...cur, at: new Date(now()).toISOString() }));
        renameSync(`${f}.tmp`, f);
      } catch { /* the status file is a convenience; speech goes on */ }
    }
    lastStatus = cur;
  }

  // ---- D500 Mission SITREP voice ----
  // One line at a time from the overlay (speech.sitrep). Read with the radio voice (sitrepVoice) through this same link,
  // also while spoken chat itself is off (its own switch is the mission-sitrep-voice flag, checked by the overlay), but
  // never while Mute speech is on. At most one line per sitrep.minGapMs; a line older than sitrep.staleMs (from its
  // game moment) is dropped, never read late by Ujwalam (it waits while one of our chat lines plays, then goes stale);
  // Speaker.bot's own queue (e.g. Streamer.bot alerts) can still delay it. A newer line replaces one still waiting.
  const sr = { asked: 0, spoken: 0, muted: 0, stale: 0, rate: 0, replaced: 0, notSent: 0 };
  let srPending = null; // { text, atMs }
  let srLastAt = -Infinity;
  const srCfg = () => ({ minGapMs: s.sitrep?.minGapMs ?? 20_000, staleMs: s.sitrep?.staleMs ?? 5_000, maxChars: s.sitrep?.maxChars ?? 120 });
  /** -> 'none' | 'muted' | 'stale' | 'waiting' | 'busy' | 'sent' | 'not-sent' */
  function sitrepSend() {
    if (!srPending) return 'none';
    const c = srCfg();
    if (s.muted === true) { srPending = null; sr.muted++; return 'muted'; }
    if (now() - srPending.atMs > c.staleMs) { srPending = null; sr.stale++; return 'stale'; }
    if (!link.isOpen()) return 'waiting'; // the tick sends it once the link is open, unless it goes stale first
    // one of our chat lines may still be playing: Speaker.bot would queue the radio line behind it and read it late,
    // so it waits here (the tick sends it when the chat line ends, or the stale check drops it)
    if (now() < busyUntil || now() < srBusyUntil || now() < mcBusyUntil) return 'busy';
    const msg = srPending.text;
    srPending = null;
    if (link.send(speakRequest(rid(), msg, s.sitrepVoice))) {
      sr.spoken++; srLastAt = now();
      const est = [...msg].length * (s.msPerChar ?? 70);
      srBusyUntil = now() + Math.min(s.maxSpeakMs ?? 15000, Math.max(s.minSpeakMs ?? 1200, est)); // Mute and Skip cut it too
      keepLinkUntil = Math.max(keepLinkUntil, srBusyUntil + 2_000); // chat switched off meanwhile never closes the link mid-line
      return 'sent';
    }
    sr.notSent++;
    return 'not-sent';
  }
  /** -> { ok, reason }: ok true = sent or waiting for the link (it may still go stale); reason on a drop. */
  function sitrep(p) {
    if (stopped) return { ok: false, reason: 'stopped' };
    try { apply(readSettings()); } catch { /* keep the last settings */ }
    const c = srCfg();
    const text = typeof p?.text === 'string' ? p.text.trim() : '';
    const atMs = Number.isFinite(p?.atMs) ? Math.min(p.atMs, now()) : now(); // a future time would never go stale
    if (!text || [...text].length > c.maxChars || !/^[A-Za-z0-9 .,!?'-]+$/.test(text)) return { ok: false, reason: 'bad-text' };
    sr.asked++;
    if (s.muted === true) { sr.muted++; return { ok: false, reason: 'muted' }; }
    if (now() - atMs > c.staleMs) { sr.stale++; return { ok: false, reason: 'stale' }; }
    if (now() - srLastAt < c.minGapMs) { sr.rate++; return { ok: false, reason: 'rate' }; }
    if (srPending) sr.replaced++;
    srPending = { text, atMs };
    if (!link.isOpen()) { keepLinkUntil = Math.max(keepLinkUntil, now() + c.staleMs + 2_000); link.want(true); }
    const r = sitrepSend();
    return { ok: r === 'sent' || r === 'waiting' || r === 'busy', reason: r };
  }

  // ---- Mascots voice (speech.mascot) ----
  // Templated mascot lines (never raw viewer chat text) read with the mascot's Speaker.bot voice alias through this
  // same link. Respects muted, minGapMs, busyUntil / srBusyUntil / mcBusyUntil, stale drop, and badWordFilter: true.
  const mc = { asked: 0, spoken: 0, muted: 0, stale: 0, rate: 0, replaced: 0, notSent: 0 };
  let mcPending = null; // { text, voice, atMs }
  let mcLastAt = -Infinity;
  const mcCfg = () => ({ minGapMs: s.mascot?.minGapMs ?? 15_000, staleMs: s.mascot?.staleMs ?? 5_000, maxChars: s.mascot?.maxChars ?? 120 });
  function mascotSend() {
    if (!mcPending) return 'none';
    const c = mcCfg();
    if (s.muted === true) { mcPending = null; mc.muted++; return 'muted'; }
    if (now() - mcPending.atMs > c.staleMs) { mcPending = null; mc.stale++; return 'stale'; }
    if (!link.isOpen()) return 'waiting';
    if (now() < busyUntil || now() < srBusyUntil || now() < mcBusyUntil) return 'busy';
    const { text: msg, voice } = mcPending;
    mcPending = null;
    if (link.send(speakRequest(rid(), msg, voice || s.voice))) {
      mc.spoken++; mcLastAt = now();
      const est = [...msg].length * (s.msPerChar ?? 70);
      mcBusyUntil = now() + Math.min(s.maxSpeakMs ?? 15000, Math.max(s.minSpeakMs ?? 1200, est));
      keepLinkUntil = Math.max(keepLinkUntil, mcBusyUntil + 2_000);
      return 'sent';
    }
    mc.notSent++;
    return 'not-sent';
  }
  function mascot(p) {
    if (stopped) return { ok: false, reason: 'stopped' };
    try { apply(readSettings()); } catch { /* keep the last settings */ }
    const c = mcCfg();
    const text = typeof p?.text === 'string' ? p.text.trim() : '';
    const voice = typeof p?.voice === 'string' ? p.voice.trim() : '';
    const atMs = Number.isFinite(p?.atMs) ? Math.min(p.atMs, now()) : now();
    if (!text || [...text].length > c.maxChars || !/^[A-Za-z0-9 _.,!?'-]+$/.test(text)) return { ok: false, reason: 'bad-text' };
    if (voice && (voice.length > 80 || !/^[A-Za-z0-9 _.-]+$/.test(voice))) return { ok: false, reason: 'bad-voice' };
    mc.asked++;
    if (s.muted === true) { mc.muted++; return { ok: false, reason: 'muted' }; }
    if (now() - atMs > c.staleMs) { mc.stale++; return { ok: false, reason: 'stale' }; }
    if (now() - mcLastAt < c.minGapMs) { mc.rate++; return { ok: false, reason: 'rate' }; }
    if (mcPending) mc.replaced++;
    mcPending = { text, voice, atMs };
    if (!link.isOpen()) { keepLinkUntil = Math.max(keepLinkUntil, now() + c.staleMs + 2_000); link.want(true); }
    const r = mascotSend();
    return { ok: r === 'sent' || r === 'waiting' || r === 'busy', reason: r };
  }

  function tick() {
    if (stopped) return;
    try { apply(readSettings()); } catch { /* a bad read keeps the last settings */ }
    try { sitrepSend(); } catch { /* never stops chat speech */ }
    try { mascotSend(); } catch { /* never stops chat speech */ }
    const testing = now() < testUntil;
    const want = active || testing || now() < keepLinkUntil || srPending !== null || mcPending !== null;
    if (want && !link.isOpen()) { if (wantedSince === null) wantedSince = now(); } else wantedSince = null;
    link.want(want);
    if (testing && link.isOpen()) {
      // the Test spoken chat click: one fixed sentence, sent even when spoken chat is off or muted
      testUntil = 0; keepLinkUntil = now() + 2_000;
      if (link.send(speakRequest(rid(), TEST_SENTENCE, s.voice))) { st.tests = (st.tests ?? 0) + 1; log('[spoken-chat] test sentence sent to Speaker.bot'); }
    } else if (testUntil && !testing) { testUntil = 0; log('[spoken-chat] test sentence not sent: Speaker.bot not reachable'); }
    try { publishStatus(); } catch { /* never stops speech */ }
    if (!active || !link.isOpen() || now() < busyUntil || now() < srBusyUntil || now() < mcBusyUntil) return;
    const item = queue.next();
    if (!item) return;
    const msg = spokenText(item, s);
    if (link.send(speakRequest(rid(), msg, s.voice))) {
      st.spoken++;
      const est = [...msg].length * (s.msPerChar ?? 70);
      busyUntil = now() + Math.min(s.maxSpeakMs ?? 15000, Math.max(s.minSpeakMs ?? 1200, est));
    } else st.notSent++;
  }

  const unsubscribe = opts.bus.subscribe({ name: 'spoken-chat', kinds: ['chat.message'], handler: onChat });
  const unsubscribeSys = opts.bus.subscribe({ name: 'spoken-chat-readers', kinds: ['system.connected', 'system.disconnected'], handler: (ev) => {
    if (ev?.target === 'streamerbot') chatState = ev.kind === 'system.connected' ? 'connected' : 'not-connected';
  } });
  const timer = si(tick, TICK_MS);
  timer?.unref?.();
  return {
    tick, // test seam
    skip,
    status,
    sitrep, // D500: speech.sitrep
    mascot, // Mascots: speech.mascot
    stats: () => ({ active, waiting: queue.size(), droppedOld: queue.dropped(), ...st, byReason: { ...st.byReason }, sitrep: { ...sr, pending: srPending !== null }, mascot: { ...mc, pending: mcPending !== null }, link: link.stats() }),
    stop() {
      if (stopped) return;
      stopped = true;
      ci(timer);
      try { unsubscribe?.(); } catch { /* ignore */ }
      try { unsubscribeSys?.(); } catch { /* ignore */ }
      link.close();
    },
  };
}
