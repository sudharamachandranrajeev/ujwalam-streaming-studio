// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Spotlight director & local CPU relevance scorer (D507, docs/plan/2026-12-07-chat-spotlight-plan.md).
// Node stdlib only. Zero GPU/VRAM; raw chat text never leaves this PC or touches Jev.
//
// Pipeline:
//   1. Fail-closed moderation & hygiene: NFKD + invisible-char strip, event-core blocklist (dropUser / dropMessage),
//      obfuscated link/domain drop (LINKISH), ! / commands drop, emote-only drop, PII drop (email/phone/IP/card),
//      cleanName <= 22 chars, text <= 140 chars at word boundary.
//   2. Sliding-window relevance scorer (windowMs: 6000): questions (+35), gameplay-moment proximity within 8 s of
//      a D494 game event (+25), sender role/support tier (+10..+30), substance 4..22 words (+15), per-user cooldown
//      (30 s), global cooldown (10 s), no-repeat-last-3 users preference, duplicate-text suppression.
//   3. Keyword-slam extractor (preserving combining marks, e.g. Malayalam) & Apex-style rarity tier classifier.
//   4. Seeded no-repeat style picker (random | theme | fixed) over user-enabled style flags.
//   5. One-click manual override: pin(msg) (priority 75, 10 s hold, still moderated), clear() (off: true),
//      setMode('auto' | 'manual' | 'paused'), recent() (bounded ring of 30 clean moderated messages).
//   6. Shared effect guard integration: gate, deliver, dropped, onPreempt (off: true), onBrake (>= 2 pauses auto),
//      onLiveState (resets window/cooldowns/recent), stop().
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';
import { cleanName, compileBlocklist, loadBlocklistJson, normalise } from '../event-core/moderation/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_SPOTLIGHT_FILE = path.join(REPO, 'data', 'effects', 'chat-spotlight.json');
export const SPOTLIGHT_MODES = Object.freeze(['auto', 'manual', 'paused']);
export const STYLE_MODES = Object.freeze(['random', 'theme', 'fixed']);
export const RARITY_TIERS = Object.freeze(['common', 'rare', 'epic', 'legendary']);
export const PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'facebook']);

const SAFE_SOUND_URL = /^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const GUARD_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;
const COMBINING_RE = /\p{M}+/gu;

// Links and obfuscated domains (http://, www., domain.tld, "foo dot com", discord.gg, bit.ly, t.me, etc.)
export const LINKISH = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]{2,}\s*(?:\.|\[dot\]|\(dot\)|\bdot\b)\s*(?:com|net|org|io|gg|tv|ly|be|me|co|in|xyz|app|dev|link|live|shop|info|ru|cn|uk|de|fr|jp|cc|to|ai|gl|tk|ml|ga|cf|gq|site|online|store|club|vip|click)\b)/i;

// PII patterns: email, IPv4, phone numbers (9+ digits with separators), 13-19 digit card-like sequences
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|1?\d\d?)\b/;
const PHONE_RE = /(?:^|[^\d])(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}(?:[^\d]|$)/;
const CARD_RE = /\b(?:\d[\s-]?){13,19}\b/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Strip invisible/bidi/control characters and normalize whitespace. */
export function stripInvisible(s) {
  return normalise(String(s ?? '').replace(INVISIBLE_RE, ''));
}

/** NFKD-deobfuscated lowercase form for moderation/link matching (strips combining marks & zero-width). */
export function deobfuscate(s) {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(INVISIBLE_RE, '')
    .replace(COMBINING_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True if text appears to contain personal identifying info (email, phone, IPv4, card number). */
export function hasPii(text) {
  const s = deobfuscate(text);
  if (!s) return false;
  return EMAIL_RE.test(s) || IPV4_RE.test(s) || PHONE_RE.test(s) || CARD_RE.test(s);
}

/** True if text is a chat command (!cmd or /cmd). */
export function isCommand(text) {
  const s = stripInvisible(text);
  return s.startsWith('!') || s.startsWith('/');
}

/** True if text contains a URL or obfuscated domain. */
export function hasLink(text) {
  const raw = stripInvisible(text);
  const deob = deobfuscate(text);
  return LINKISH.test(raw) || LINKISH.test(deob);
}

/** True if text has no meaningful words (only emotes like :kappa:, emoji, or punctuation). */
export function isEmoteOnly(text) {
  const stripped = stripInvisible(text)
    .replace(/:[A-Za-z0-9_+-]{1,32}:/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
  return stripped.length < 2;
}

/** Cap text at maxChars on a word boundary. */
export function capText(text, maxChars = 140) {
  const s = stripInvisible(text);
  if (s.length <= maxChars) return s;
  const slice = s.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}\u2026`;
}

/** Validate parsed data/effects/chat-spotlight.json. Throws RangeError on invalid config; returns config. */
export function validateChatSpotlightConfig(c) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(c)) throw new RangeError('chat-spotlight: config must be an object');
  if (c.version !== 1) bad('version must be 1');
  if (!Number.isInteger(c.seed)) bad('seed must be an integer');
  if (!GUARD_RE.test(c.guard ?? '')) bad('guard must be a valid guard effect id');
  if (!isInt(c.windowMs, 500, 60_000)) bad('windowMs must be 500..60000');
  if (!isObj(c.holdMs) || !isInt(c.holdMs.auto, 1000, 30_000) || !isInt(c.holdMs.pin, 1000, 30_000)) bad('holdMs.auto and holdMs.pin must be 1000..30000');
  if (!isObj(c.cooldownMs) || !isInt(c.cooldownMs.global, 0, 120_000) || !isInt(c.cooldownMs.perUser, 0, 600_000)) bad('cooldownMs.global and perUser invalid');
  if (!isInt(c.noRepeatUsers, 0, 20)) bad('noRepeatUsers must be 0..20');
  if (!isInt(c.gameWindowMs, 1000, 60_000)) bad('gameWindowMs must be 1000..60000');
  if (!isObj(c.weights) || !isNum(c.weights.question, 0, 100) || !isNum(c.weights.gameMoment, 0, 100) || !isNum(c.weights.substance, 0, 100) || !isObj(c.weights.roles)) {
    bad('weights missing question, gameMoment, substance or roles');
  }
  if (!Array.isArray(c.questionCues) || !c.questionCues.every((w) => typeof w === 'string' && w.length > 0)) bad('questionCues must be a list of strings');
  if (!Array.isArray(c.stopwords) || !c.stopwords.every((w) => typeof w === 'string' && w.length > 0)) bad('stopwords must be a list of strings');
  if (!Array.isArray(c.styles) || !c.styles.length) bad('styles must be a non-empty array');
  else {
    const seen = new Set();
    for (const s of c.styles) {
      if (!isObj(s) || !ID_RE.test(s.id ?? '') || !ID_RE.test(s.flag ?? '') || !isNum(s.weight, 0.01, 100)) bad(`bad style entry ${JSON.stringify(s)}`);
      else if (seen.has(s.id)) bad(`duplicate style id ${s.id}`);
      else seen.add(s.id);
    }
  }
  if (c.sound !== undefined) {
    if (!isObj(c.sound) || !SAFE_SOUND_URL.test(c.sound.url ?? '') || !isNum(c.sound.volume, 0, 0.35)) {
      bad('sound.url must be under /_ujwalam/kill-sounds/ and volume <= 0.35');
    }
  }
  if (errs.length) throw new RangeError(`chat-spotlight: ${errs.join('; ')}`);
  return c;
}

export function loadChatSpotlightConfig(file = DEFAULT_SPOTLIGHT_FILE) {
  return validateChatSpotlightConfig(JSON.parse(readFileSync(file, 'utf8')));
}

/** Extract a punchy display keyword from a moderated chat message, preserving combining marks (e.g. Malayalam). */
export function extractKeyword(text, cfg) {
  const tokens = stripInvisible(text).split(/\s+/).filter(Boolean);
  if (!tokens.length) return '';
  const praise = new Set((cfg?.praiseWords ?? []).map((w) => w.toUpperCase()));
  const stops = new Set((cfg?.stopwords ?? []).map((w) => w.toUpperCase()));
  const cues = new Set((cfg?.questionCues ?? []).map((w) => w.toUpperCase()));

  const words = [];
  for (const tok of tokens) {
    if (tok.startsWith('!') || tok.startsWith('/') || /^:[A-Za-z0-9_+-]+:$/.test(tok)) continue;
    // Keep letters, digits and combining marks (\p{M} preserves Malayalam/Indic vowel signs & chandrakkala)
    const cleaned = tok.replace(/^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu, '');
    if (cleaned.length >= 2) words.push(cleaned.toUpperCase());
  }
  if (!words.length) return '';

  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const s = (praise.has(w) ? 100 : 0)
      + (cues.has(w) ? 45 : 0)
      - (stops.has(w) ? 50 : 0)
      - w.length * 2
      - i;
    if (s > bestScore) { bestScore = s; bestIdx = i; }
  }
  return words[bestIdx].slice(0, 18);
}

/** Classify message into Apex-inspired rarity tier: common | rare | epic | legendary. */
export function classifyRarity({ roles = [], isQuestion = false, isGameMoment = false, pinned = false, superchat = false } = {}) {
  const set = new Set(roles.map((r) => String(r).toLowerCase()));
  if (pinned || superchat || set.has('broadcaster') || set.has('moderator') || set.has('superchat')) return 'legendary';
  if (set.has('vip') || set.has('subscriber') || set.has('member')) return 'epic';
  if (isQuestion || isGameMoment || set.has('follower')) return 'rare';
  return 'common';
}

/** Determine the primary display role badge from a user's roles list. */
export function primaryRole(roles = [], superchat = false) {
  const set = new Set(roles.map((r) => String(r).toLowerCase()));
  if (superchat || set.has('superchat')) return 'superchat';
  for (const r of ['broadcaster', 'moderator', 'vip', 'subscriber', 'member', 'follower']) {
    if (set.has(r)) return r;
  }
  return 'viewer';
}

/** Check if a clean text looks like a viewer question or loadout/settings help request. */
export function isQuestionText(text, questionCues = []) {
  const s = stripInvisible(text);
  if (!s) return false;
  if (s.includes('?')) return true;
  const lower = deobfuscate(s).toLowerCase();
  for (const cue of questionCues) {
    const re = new RegExp(`\\b${cue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(lower)) return true;
  }
  return false;
}

/** Score a clean moderated candidate message. Returns { score, isQuestion, isGameMoment, isSubstance, roleWeight }. */
export function scoreCandidate(cand, { nowMs, lastGameAt, recentUsers = [], cfg }) {
  const w = cfg.weights;
  const isQuestion = isQuestionText(cand.text, cfg.questionCues);
  const isGameMoment = lastGameAt !== null && (nowMs - lastGameAt) >= 0 && (nowMs - lastGameAt) <= cfg.gameWindowMs;
  const wordCount = cand.text.split(/\s+/).filter(Boolean).length;
  const minW = cfg.substanceWords?.min ?? 4;
  const maxW = cfg.substanceWords?.max ?? 22;
  const isSubstance = wordCount >= minW && wordCount <= maxW;

  let roleWeight = w.roles.viewer ?? 0;
  for (const r of cand.roles) {
    const rw = w.roles[String(r).toLowerCase()];
    if (typeof rw === 'number' && rw > roleWeight) roleWeight = rw;
  }
  if (cand.superchat && typeof w.roles.superchat === 'number' && w.roles.superchat > roleWeight) {
    roleWeight = w.roles.superchat;
  }

  let score = roleWeight
    + (isQuestion ? w.question : 0)
    + (isGameMoment ? w.gameMoment : 0)
    + (isSubstance ? w.substance : 0);

  // Soft preference against repeating the last N spotlighted users
  if (recentUsers.includes(cand.userKey)) score -= 25;

  return { score, isQuestion, isGameMoment, isSubstance, roleWeight };
}

function dedupeKey(text) {
  return deobfuscate(text).toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, '').replace(/\s+/g, ' ').trim();
}

/**
 * Create the Chat Spotlight director.
 * opts: {
 *   config?: object, configFile?: string, blocklist?: object,
 *   flags?: { isOn(id): boolean }, flagOn?: (id) => boolean,
 *   gate?: (effect) => { allow, reason? }, extend?: (name, ms) => boolean,
 *   publish?: (frame) => void,
 *   now?: () => number, setTimer?: (fn, ms) => handle, clearTimer?: (h) => void,
 *   flushDelayMs?: number, log?: (msg) => void,
 * }
 */
export function createChatSpotlight(opts = {}) {
  const cfg = opts.config ? validateChatSpotlightConfig(opts.config) : loadChatSpotlightConfig(opts.configFile ?? DEFAULT_SPOTLIGHT_FILE);
  const bl = compileBlocklist(opts.blocklist ?? loadBlocklistJson().json);
  const now = opts.now ?? Date.now;
  const setT = opts.setTimer ?? setTimeout;
  const clearT = opts.clearTimer ?? clearTimeout;
  const flagOn = typeof opts.flagOn === 'function'
    ? opts.flagOn
    : (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  const gate = typeof opts.gate === 'function' ? opts.gate : () => ({ allow: true });
  const extend = typeof opts.extend === 'function' ? opts.extend : null;
  const publish = typeof opts.publish === 'function' ? opts.publish : () => {};
  const flushDelayMs = Number.isInteger(opts.flushDelayMs) && opts.flushDelayMs >= 0
    ? Math.min(opts.flushDelayMs, cfg.windowMs)
    : Math.min(1200, cfg.windowMs);

  const rng = mulberry32(cfg.seed);
  let mode = 'auto';             // 'auto' | 'manual' | 'paused'
  let styleMode = 'random';      // 'random' | 'theme' | 'fixed'
  let fixedStyle = cfg.styles[0].id;
  let activeTheme = null;
  let brake = 0;
  let seq = 0;
  let msgSeq = 0;

  let lastGameAt = null;
  let lastGameEvent = null;
  let lastAutoAt = -Infinity;
  let activeCue = null;          // { seq, id, style, endsAt, pinned }
  let pendingCue = null;         // queued cue waiting for guards.deliver()
  let flushTimer = null;

  const windowBuf = [];          // clean candidates in sliding window
  const recentRing = [];         // bounded ring of last cfg.recentMax clean moderated messages
  const userCooldown = new Map(); // userKey -> last spotlight timestamp
  const recentUsers = [];        // last cfg.noRepeatUsers spotlighted user keys
  const recentTexts = new Map(); // dedupeKey -> timestamp

  // Track style history for no-repeat-last-1 across dynamic enabled subsets
  let lastStyleId = null;
  const stylePools = new Map();

  const stats = {
    received: 0, moderated: 0, dropped: {}, shownAuto: 0, shownPin: 0,
    queued: 0, refused: {}, preempted: 0, cleared: 0,
  };
  const dropStat = (r) => { stats.dropped[r] = (stats.dropped[r] ?? 0) + 1; };
  const refuseStat = (r) => { stats.refused[r] = (stats.refused[r] ?? 0) + 1; };

  function masterOn() {
    return flagOn(cfg.flags?.master ?? 'chat-spotlight');
  }

  function soundOn() {
    return brake < 2 && flagOn(cfg.flags?.sound ?? 'chat-spotlight-sound');
  }

  function enabledStyles() {
    const on = cfg.styles.filter((s) => flagOn(s.flag));
    return on.length ? on : cfg.styles;
  }

  function pickStyle(overrideStyle) {
    const allIds = new Set(cfg.styles.map((s) => s.id));
    if (overrideStyle && allIds.has(overrideStyle)) {
      lastStyleId = overrideStyle;
      return overrideStyle;
    }
    const enabled = enabledStyles();
    if (styleMode === 'fixed') {
      const found = enabled.find((s) => s.id === fixedStyle) ?? cfg.styles.find((s) => s.id === fixedStyle);
      if (found) { lastStyleId = found.id; return found.id; }
    }
    if (styleMode === 'theme' && activeTheme) {
      const tLower = String(activeTheme).toLowerCase();
      const matched = enabled.find((s) => s.theme && tLower.includes(s.theme));
      if (matched) { lastStyleId = matched.id; return matched.id; }
    }
    if (enabled.length === 1) {
      lastStyleId = enabled[0].id;
      return enabled[0].id;
    }
    const key = enabled.map((s) => s.id).join(',');
    let pool = stylePools.get(key);
    if (!pool) {
      pool = createPool({ items: enabled.map((s) => ({ id: s.id, weight: s.weight })), noRepeatLast: 1, rng });
      stylePools.set(key, pool);
    }
    let chosen = pool.pick();
    if (chosen === lastStyleId && enabled.length > 1) chosen = pool.pick();
    lastStyleId = chosen;
    return chosen;
  }

  /** Fail-closed moderation & hygiene gate. Returns { ok: true, clean } or { ok: false, reason }. */
  function moderateMessage(ev) {
    if (!ev || typeof ev !== 'object') return { ok: false, reason: 'malformed' };
    const rawPlatform = String(ev.platform ?? '').toLowerCase();
    const platform = PLATFORMS.includes(rawPlatform) ? rawPlatform : null;
    if (!platform) return { ok: false, reason: 'bad-platform' };

    const rawName = String(ev.user?.displayName ?? ev.user?.name ?? ev.displayName ?? '');
    const normName = stripInvisible(rawName);
    const deobName = deobfuscate(rawName);
    if (!normName || !deobName) return { ok: false, reason: 'bad-name' };

    // Bot check (dropUser) on both raw lowercase and deobfuscated lowercase
    if (bl.dropUser.has(normName.toLowerCase()) || bl.dropUser.has(deobName.toLowerCase())) {
      return { ok: false, reason: 'bot' };
    }

    // Display name hygiene (cleanName + NFKD blocklist check + <= 22 chars)
    const safeName = cleanName(normName, bl.dropMessage);
    if (!safeName) return { ok: false, reason: 'bad-name' };
    for (const rx of bl.dropMessage) {
      if (rx.test(deobName)) return { ok: false, reason: 'bad-name' };
    }
    const displayName = safeName.slice(0, cfg.nameMaxChars ?? 22).trim();
    if (!displayName) return { ok: false, reason: 'bad-name' };

    // Text hygiene
    const rawText = typeof ev.text === 'string' ? ev.text : (typeof ev.message === 'string' ? ev.message : '');
    const stripped = stripInvisible(rawText);
    if (!stripped) return { ok: false, reason: 'empty' };
    if (isCommand(stripped)) return { ok: false, reason: 'command' };
    if (hasPii(rawText)) return { ok: false, reason: 'pii' };
    if (hasLink(rawText)) return { ok: false, reason: 'link' };
    if (isEmoteOnly(stripped)) return { ok: false, reason: 'emote-only' };

    // Blocklist check on both stripped and NFKD-deobfuscated forms
    const deobText = deobfuscate(rawText);
    for (const rx of bl.dropMessage) {
      if (rx.test(stripped) || rx.test(deobText)) return { ok: false, reason: 'blocked' };
    }

    const text = capText(stripped, cfg.textMaxChars ?? 140);
    const roles = Array.isArray(ev.user?.roles)
      ? ev.user.roles.filter((r) => typeof r === 'string').map((r) => r.toLowerCase()).slice(0, 8)
      : (Array.isArray(ev.roles) ? ev.roles.filter((r) => typeof r === 'string').map((r) => r.toLowerCase()).slice(0, 8) : []);
    const superchat = ev.superchat === true || roles.includes('superchat');
    const userKey = `${platform}:${String(ev.user?.id ?? displayName).toLowerCase()}`;

    return {
      ok: true,
      clean: {
        id: `cs-${++msgSeq}`,
        at: now(),
        platform,
        user: displayName,
        userKey,
        roles,
        role: primaryRole(roles, superchat),
        superchat,
        text,
        keyword: extractKeyword(text, cfg),
        dedupe: dedupeKey(text),
      },
    };
  }

  function pruneMaps(t) {
    const dupWin = cfg.duplicateWindowMs ?? 60_000;
    for (const [k, at] of recentTexts) if (t - at > dupWin) recentTexts.delete(k);
    const uWin = Math.max(cfg.cooldownMs.perUser * 2, 60_000);
    if (userCooldown.size > 400) {
      for (const [k, at] of userCooldown) if (t - at > uWin) userCooldown.delete(k);
    }
    while (windowBuf.length && t - windowBuf[0].at > cfg.windowMs) windowBuf.shift();
  }

  function buildFrame(cand, { pinned, styleOverride } = {}) {
    const t = now();
    const holdMs = pinned ? cfg.holdMs.pin : cfg.holdMs.auto;
    const style = pickStyle(styleOverride);
    const scored = scoreCandidate(cand, { nowMs: t, lastGameAt, recentUsers, cfg });
    const rarity = classifyRarity({
      roles: cand.roles,
      isQuestion: scored.isQuestion,
      isGameMoment: scored.isGameMoment,
      pinned: !!pinned,
      superchat: cand.superchat,
    });
    const frame = {
      seq: ++seq,
      effect: cfg.guard,
      style,
      id: cand.id,
      platform: cand.platform,
      user: cand.user,
      role: cand.role,
      text: cand.text,
      keyword: cand.keyword,
      rarity,
      pinned: !!pinned,
      priority: pinned ? 75 : 55,
      holdMs,
      maxMs: holdMs + 500,
    };
    if (soundOn() && cfg.sound) {
      frame.sound = { url: cfg.sound.url, volume: Math.min(0.35, cfg.sound.volume) };
    }
    return frame;
  }

  function commitShow(cand, frame) {
    const t = now();
    activeCue = { seq: frame.seq, id: cand.id, style: frame.style, endsAt: t + frame.maxMs, pinned: frame.pinned };
    if (!frame.pinned) {
      lastAutoAt = t;
      userCooldown.set(cand.userKey, t);
      if (cand.dedupe) recentTexts.set(cand.dedupe, t);
      recentUsers.push(cand.userKey);
      const maxU = Math.max(cfg.noRepeatUsers, 1);
      while (recentUsers.length > maxU) recentUsers.shift();
      stats.shownAuto++;
    } else {
      stats.shownPin++;
    }
    publish(frame);
  }

  function scheduleFlush(delay) {
    if (flushTimer) return;
    flushTimer = setT(() => {
      flushTimer = null;
      evaluate();
    }, delay);
  }

  function cancelFlush() {
    if (flushTimer) { clearT(flushTimer); flushTimer = null; }
  }

  /** Evaluate buffered candidates in the sliding window and spotlight the best eligible one. */
  function evaluate() {
    const t = now();
    pruneMaps(t);
    if (!masterOn() || mode !== 'auto' || brake >= 2 || !windowBuf.length) return { ok: false, reason: 'idle' };

    // Respect active card and global cooldown
    if (activeCue && t < activeCue.endsAt) {
      scheduleFlush(Math.max(50, activeCue.endsAt - t + 50));
      return { ok: false, reason: 'active' };
    }
    const sinceGlobal = t - lastAutoAt;
    if (sinceGlobal < cfg.cooldownMs.global) {
      scheduleFlush(Math.max(50, cfg.cooldownMs.global - sinceGlobal + 20));
      return { ok: false, reason: 'global-cooldown' };
    }

    // Rank eligible candidates in window
    let best = null;
    let bestScore = -Infinity;
    const minScore = cfg.minScore ?? 20;
    for (const c of windowBuf) {
      const lastU = userCooldown.get(c.userKey);
      if (lastU !== undefined && t - lastU < cfg.cooldownMs.perUser) continue;
      if (c.dedupe && recentTexts.has(c.dedupe)) continue;
      const sc = scoreCandidate(c, { nowMs: t, lastGameAt, recentUsers, cfg });
      if (sc.score < minScore) continue;
      if (sc.score > bestScore || (sc.score === bestScore && c.at > best.at)) {
        best = c;
        bestScore = sc.score;
      }
    }

    if (!best) return { ok: false, reason: 'no-candidate' };

    // Remove chosen from window
    const idx = windowBuf.indexOf(best);
    if (idx >= 0) windowBuf.splice(idx, 1);

    const v = gate({ name: cfg.guard, source: 'auto' });
    if (v?.allow) {
      const frame = buildFrame(best, { pinned: false });
      commitShow(best, frame);
      return { ok: true, frame };
    }
    if (v?.reason === 'queued') {
      stats.queued++;
      pendingCue = { cand: best, pinned: false, styleOverride: null };
      return { ok: false, reason: 'queued' };
    }
    const reason = String(v?.reason ?? 'blocked');
    refuseStat(reason);
    return { ok: false, reason };
  }

  /** Handle an incoming chat.message event from event-core. */
  function onChat(ev) {
    stats.received++;
    const res = moderateMessage(ev);
    if (!res.ok) {
      dropStat(res.reason);
      return { ok: false, reason: res.reason };
    }
    stats.moderated++;
    const clean = res.clean;
    const t = now();
    const sc = scoreCandidate(clean, { nowMs: t, lastGameAt, recentUsers, cfg });
    const rarity = classifyRarity({
      roles: clean.roles,
      isQuestion: sc.isQuestion,
      isGameMoment: sc.isGameMoment,
      pinned: false,
      superchat: clean.superchat,
    });

    // Bounded ring of last N clean moderated messages (for Studio / Control page Pin picker)
    const entry = {
      id: clean.id,
      at: clean.at,
      platform: clean.platform,
      user: clean.user,
      role: clean.role,
      text: clean.text,
      keyword: clean.keyword,
      rarity,
      score: sc.score,
      _clean: clean,
    };
    recentRing.unshift(entry);
    const maxRecent = cfg.recentMax ?? 30;
    if (recentRing.length > maxRecent) recentRing.length = maxRecent;

    if (!masterOn() || mode !== 'auto' || brake >= 2) {
      return { ok: true, buffered: false, id: clean.id };
    }

    pruneMaps(t);
    windowBuf.push(clean);
    if (windowBuf.length > 100) windowBuf.shift();

    if (flushDelayMs === 0) {
      evaluate();
    } else {
      scheduleFlush(flushDelayMs);
    }
    return { ok: true, buffered: true, id: clean.id };
  }

  /** One-click manual pin (priority 75, 10 s hold). Always runs moderation; never bypasses safety. */
  function pin(msg, optsPin = {}) {
    if (!masterOn()) return { ok: false, reason: 'flag-off' };
    if (mode === 'paused') return { ok: false, reason: 'paused' };

    let clean = null;
    if (typeof msg === 'string') {
      const hit = recentRing.find((r) => r.id === msg);
      if (!hit) return { ok: false, reason: 'not-found' };
      clean = hit._clean;
    } else if (isObj(msg) && typeof msg.id === 'string' && !msg.text) {
      const hit = recentRing.find((r) => r.id === msg.id);
      if (!hit) return { ok: false, reason: 'not-found' };
      clean = hit._clean;
    } else {
      const res = moderateMessage(msg);
      if (!res.ok) {
        dropStat(res.reason);
        return { ok: false, reason: res.reason };
      }
      clean = res.clean;
    }

    const t = now();
    const holdMs = cfg.holdMs.pin;
    // If spotlight is already up on screen, extend the guard and swap immediately
    if (activeCue && t < activeCue.endsAt) {
      if (extend) extend(cfg.guard, holdMs + 500);
      const frame = buildFrame(clean, { pinned: true, styleOverride: optsPin.style });
      commitShow(clean, frame);
      return { ok: true, frame };
    }

    const v = gate({ name: cfg.guard, source: 'manual' });
    if (v?.allow) {
      const frame = buildFrame(clean, { pinned: true, styleOverride: optsPin.style });
      commitShow(clean, frame);
      return { ok: true, frame };
    }
    if (v?.reason === 'queued') {
      stats.queued++;
      pendingCue = { cand: clean, pinned: true, styleOverride: optsPin.style ?? null };
      return { ok: false, reason: 'queued' };
    }
    const reason = String(v?.reason ?? 'blocked');
    refuseStat(reason);
    return { ok: false, reason };
  }

  /** One-click dismiss / clear active spotlight card (< 350 ms exit on page). */
  function clear() {
    cancelFlush();
    pendingCue = null;
    activeCue = null;
    stats.cleared++;
    const frame = { seq: ++seq, effect: cfg.guard, off: true };
    publish(frame);
    return { ok: true, frame };
  }

  function setMode(next) {
    if (!SPOTLIGHT_MODES.includes(next)) throw new RangeError(`chat-spotlight: bad mode ${String(next)}`);
    mode = next;
    if (mode !== 'auto') {
      cancelFlush();
      windowBuf.length = 0;
    }
    return mode;
  }

  function setStyleMode(next, styleId) {
    if (!STYLE_MODES.includes(next)) throw new RangeError(`chat-spotlight: bad styleMode ${String(next)}`);
    styleMode = next;
    if (styleId !== undefined) {
      if (!cfg.styles.some((s) => s.id === styleId)) throw new RangeError(`chat-spotlight: unknown style ${String(styleId)}`);
      fixedStyle = styleId;
    }
    return { styleMode, fixedStyle };
  }

  function setTheme(themeName) {
    activeTheme = typeof themeName === 'string' && themeName.trim() ? themeName.trim().slice(0, 40) : null;
    return activeTheme;
  }

  function onGame(d) {
    if (!d || typeof d !== 'object') return;
    lastGameAt = now();
    lastGameEvent = typeof d.event === 'string' ? d.event : null;
  }

  function onPreempt(p) {
    if (p?.name !== cfg.guard) return;
    stats.preempted++;
    activeCue = null;
    pendingCue = null;
    publish({ seq: ++seq, effect: cfg.guard, off: true });
  }

  function onBrake(level) {
    if (!Number.isInteger(level) || level < 0 || level > 2) return;
    brake = level;
    if (brake >= 2) {
      cancelFlush();
      windowBuf.length = 0;
      if (activeCue && !activeCue.pinned) {
        activeCue = null;
        publish({ seq: ++seq, effect: cfg.guard, off: true });
      }
    }
  }

  function onLiveState(_live) {
    cancelFlush();
    windowBuf.length = 0;
    recentRing.length = 0;
    userCooldown.clear();
    recentUsers.length = 0;
    recentTexts.clear();
    lastGameAt = null;
    lastGameEvent = null;
    lastAutoAt = -Infinity;
    pendingCue = null;
    if (activeCue) {
      activeCue = null;
      publish({ seq: ++seq, effect: cfg.guard, off: true });
    }
  }

  function owns(name) {
    return name === cfg.guard;
  }

  function deliver(name) {
    if (name !== cfg.guard || !pendingCue) return false;
    const job = pendingCue;
    pendingCue = null;
    if (!masterOn() || (brake >= 2 && !job.pinned)) return false;
    const frame = buildFrame(job.cand, { pinned: job.pinned, styleOverride: job.styleOverride });
    commitShow(job.cand, frame);
    return true;
  }

  function dropped(name) {
    if (name === cfg.guard) pendingCue = null;
  }

  function recent() {
    return recentRing.map(({ _clean, ...pub }) => ({ ...pub }));
  }

  function state() {
    const t = now();
    const active = activeCue && t < activeCue.endsAt ? { ...activeCue } : null;
    return {
      on: masterOn(),
      mode,
      styleMode,
      fixedStyle,
      activeTheme,
      brake,
      active,
      buffered: windowBuf.length,
      recentCount: recentRing.length,
      lastGameEvent,
      styles: cfg.styles.map((s) => ({ id: s.id, flag: s.flag, enabled: flagOn(s.flag) })),
    };
  }

  function stop() {
    cancelFlush();
    pendingCue = null;
  }

  return {
    config: cfg,
    onChat,
    onGame,
    onPreempt,
    onBrake,
    onLiveState,
    pin,
    clear,
    setMode,
    setStyleMode,
    setTheme,
    evaluate,
    recent,
    owns,
    deliver,
    dropped,
    state,
    stats: () => ({ ...stats, dropped: { ...stats.dropped }, refused: { ...stats.refused } }),
    stop,
  };
}
