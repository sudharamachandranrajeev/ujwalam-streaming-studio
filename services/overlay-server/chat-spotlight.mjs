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
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';
import { createChatLooks } from '../looks/chat.mjs';
import { cleanName, compileBlocklist, loadBlocklistJson, normalise } from '../event-core/moderation/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_SPOTLIGHT_FILE = path.join(REPO, 'data', 'effects', 'chat-spotlight.json');
export const SPOTLIGHT_PREFS_FILE = 'chat-spotlight.json';
export const SPOTLIGHT_CTL_FILE = 'chat-spotlight-ctl.json';
export const SPOTLIGHT_RECENT_FILE = 'chat-spotlight-recent.json';
export const SPOTLIGHT_MODES = Object.freeze(['auto', 'manual', 'paused']);
export const STYLE_MODES = Object.freeze(['random', 'theme', 'fixed']);
export const RARITY_TIERS = Object.freeze(['common', 'rare', 'epic', 'legendary']);
export const PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'facebook']);

const SAFE_SOUND_URL = /^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const GUARD_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;
const COMBINING_RE = /\p{M}+/gu;

// Links and obfuscated domains (http://, hxxp://, www., 1+ char domain.tld, "foo dot com", "site[.]com", "site(.)gg", etc.)
export const LINKISH = /(?:(?:https?|hxxps?|ftp|[a-z][a-z0-9+.-]*):\/\/|(?:^|[^a-z0-9-])www\.|(?:^|[^a-z0-9-])[a-z0-9][a-z0-9-]{0,62}\s*(?:\.|\[(?:\.|dot)\]|\((?:\.|dot)\)|\bdot\b)\s*(?:com|net|org|io|gg|tv|ly|be|me|co|in|xyz|app|dev|link|live|shop|info|ru|cn|uk|de|fr|jp|cc|to|ai|gl|tk|ml|ga|cf|gq|site|online|store|club|vip|click)\b)/i;

// PII patterns: email, IPv4, US/intl phone numbers (3+3+4) & Indian 5+5 mobile numbers (+91 98765 43210 / 98765 43210), 13-19 digit card numbers
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|1?\d\d?)\b/;
const PHONE_RE = /(?:^|[^\d])(?:(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}|(?:\+?91[\s.-]?)?[6-9]\d{4}[\s.-]?\d{5})(?:[^\d]|$)/;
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

/** True if text is a chat command (!cmd or /cmd, including fullwidth NFKD variants). */
export function isCommand(text) {
  const s = stripInvisible(text);
  const d = deobfuscate(text);
  return s.startsWith('!') || s.startsWith('/') || d.startsWith('!') || d.startsWith('/');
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

/** Cap text at maxChars code points on a word boundary (never splits UTF-16 emoji surrogate pairs). */
export function capText(text, maxChars = 140) {
  const s = stripInvisible(text);
  const chars = [...s];
  if (chars.length <= maxChars) return s;
  const slice = chars.slice(0, maxChars - 1).join('');
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(slice.length * 0.6) ? slice.slice(0, lastSpace) : slice;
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
  if (c.recentMax !== undefined && !isInt(c.recentMax, 1, 100)) bad('recentMax must be 1..100');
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

const CTL_MAX_CMDS = 10;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
let ctlCounter = 0;

function atomicWriteJson(filePath, obj) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (attempt >= 4 || !RETRY_CODES.has(err?.code)) throw err;
        const until = Date.now() + 5 * (attempt + 1);
        while (Date.now() < until) { /* brief Windows file-lock backoff */ }
      }
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/** Read persisted Chat Spotlight preferences from <dataDir>/chat-spotlight.json. Returns object or null. */
export function readSpotlightPrefs(dataDir, styles = null) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, SPOTLIGHT_PREFS_FILE), 'utf8'));
    if (!isObj(raw)) return null;
    const validIds = Array.isArray(styles) ? new Set(styles.map((s) => s.id)) : null;
    const out = {};
    if (SPOTLIGHT_MODES.includes(raw.mode)) out.mode = raw.mode;
    if (STYLE_MODES.includes(raw.styleMode)) out.styleMode = raw.styleMode;
    if (typeof raw.fixedStyle === 'string' && ID_RE.test(raw.fixedStyle) && (!validIds || validIds.has(raw.fixedStyle))) {
      out.fixedStyle = raw.fixedStyle;
    }
    return out;
  } catch { return null; }
}

/** Atomically persist Chat Spotlight preferences to <dataDir>/chat-spotlight.json. */
export function writeSpotlightPrefs(dataDir, prefs) {
  if (typeof dataDir !== 'string' || !dataDir) return false;
  const out = {};
  if (SPOTLIGHT_MODES.includes(prefs?.mode)) out.mode = prefs.mode;
  if (STYLE_MODES.includes(prefs?.styleMode)) out.styleMode = prefs.styleMode;
  if (typeof prefs?.fixedStyle === 'string' && ID_RE.test(prefs.fixedStyle)) out.fixedStyle = prefs.fixedStyle;
  atomicWriteJson(path.join(dataDir, SPOTLIGHT_PREFS_FILE), out);
  return true;
}

/** Read the bounded control command queue from <dataDir>/chat-spotlight-ctl.json. Returns { cmds: [...] }. */
export function readSpotlightControl(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return { cmds: [] };
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, SPOTLIGHT_CTL_FILE), 'utf8'));
    if (!isObj(raw) || !Array.isArray(raw.cmds)) return { cmds: [] };
    const cmds = [];
    for (const c of raw.cmds.slice(-CTL_MAX_CMDS)) {
      if (!isObj(c) || typeof c.id !== 'string' || !c.id || c.id.length > 64) continue;
      if (c.op !== 'pin' && c.op !== 'clear') continue;
      const entry = { id: c.id, op: c.op, at: Number.isFinite(c.at) ? c.at : 0 };
      if (c.op === 'pin') {
        if (typeof c.msgId === 'string' && /^cs-\d{1,12}$/.test(c.msgId)) entry.msgId = c.msgId;
        if (isObj(c.msg)) entry.msg = c.msg;
        if (typeof c.style === 'string' && ID_RE.test(c.style)) entry.style = c.style;
        if (!entry.msgId && !entry.msg) continue;
      }
      cmds.push(entry);
    }
    return { cmds };
  } catch { return { cmds: [] }; }
}

/** Atomically append a one-click control command ('pin' | 'clear') to <dataDir>/chat-spotlight-ctl.json (max 10). */
export function writeSpotlightControl(dataDir, cmd, nowMs = Date.now()) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  const op = cmd?.op ?? cmd?.action;
  if (!isObj(cmd) || (op !== 'pin' && op !== 'clear')) throw new RangeError('chat-spotlight: bad control action');
  const entry = {
    id: `${nowMs}-${++ctlCounter}-${randomBytes(3).toString('hex')}`,
    op,
    at: nowMs,
  };
  if (op === 'pin') {
    const msgId = cmd.msgId ?? cmd.id;
    if (typeof msgId === 'string' && /^cs-\d{1,12}$/.test(msgId)) entry.msgId = msgId;
    if (isObj(cmd.msg)) entry.msg = cmd.msg;
    if (typeof cmd.style === 'string' && ID_RE.test(cmd.style)) entry.style = cmd.style;
    if (!entry.msgId && !entry.msg) throw new RangeError('chat-spotlight: pin requires id or msg');
  }
  const existing = readSpotlightControl(dataDir).cmds;
  const cmds = existing.concat([entry]).slice(-CTL_MAX_CMDS);
  atomicWriteJson(path.join(dataDir, SPOTLIGHT_CTL_FILE), { cmds });
  return entry;
}

/** Read the bounded recent moderated chat ring from <dataDir>/chat-spotlight-recent.json. */
export function readSpotlightRecent(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return [];
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, SPOTLIGHT_RECENT_FILE), 'utf8'));
    if (!isObj(raw) || !Array.isArray(raw.items)) return [];
    const out = [];
    for (const r of raw.items.slice(0, 30)) {
      if (!isObj(r) || typeof r.id !== 'string' || typeof r.user !== 'string' || typeof r.text !== 'string') continue;
      if (!PLATFORMS.includes(r.platform)) continue;
      out.push({
        id: r.id.slice(0, 24),
        at: Number.isFinite(r.at) ? r.at : 0,
        platform: r.platform,
        user: r.user.slice(0, 32),
        role: typeof r.role === 'string' ? r.role.slice(0, 20) : 'viewer',
        text: r.text.slice(0, 160),
        keyword: typeof r.keyword === 'string' ? r.keyword.slice(0, 24) : '',
        rarity: RARITY_TIERS.includes(r.rarity) ? r.rarity : 'common',
        score: Number.isFinite(r.score) ? r.score : 0,
      });
    }
    return out;
  } catch { return []; }
}

/** Atomically persist the bounded recent moderated chat ring to <dataDir>/chat-spotlight-recent.json. */
export function writeSpotlightRecent(dataDir, items, nowMs = Date.now()) {
  if (typeof dataDir !== 'string' || !dataDir) return false;
  const clean = Array.isArray(items) ? items.slice(0, 30).map((r) => ({
    id: r.id, at: r.at, platform: r.platform, user: r.user, role: r.role,
    text: r.text, keyword: r.keyword, rarity: r.rarity, score: r.score,
  })) : [];
  atomicWriteJson(path.join(dataDir, SPOTLIGHT_RECENT_FILE), { at: nowMs, items: clean });
  return true;
}

function fileStamp(filePath) {
  try { const s = statSync(filePath); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return null; }
}

/** Standalone fail-closed moderation & hygiene gate for a chat message (reused by director and studio-ui routes). */
export function moderateSpotlightMessage(ev, { bl, cfg, nowMs = Date.now(), id = '' } = {}) {
  if (!ev || typeof ev !== 'object') return { ok: false, reason: 'malformed' };
  const rawPlatform = String(ev.platform ?? '').toLowerCase();
  const platform = PLATFORMS.includes(rawPlatform) ? rawPlatform : null;
  if (!platform) return { ok: false, reason: 'bad-platform' };

  const rawName = String(ev.user?.displayName ?? ev.user?.name ?? ev.displayName ?? (typeof ev.user === 'string' ? ev.user : ''));
  const normName = stripInvisible(rawName);
  const deobName = deobfuscate(rawName);
  if (!normName || !deobName) return { ok: false, reason: 'bad-name' };

  const compactName = deobName.toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (bl.dropUser.has(normName.toLowerCase()) || bl.dropUser.has(deobName.toLowerCase()) || bl.dropUser.has(compactName)) {
    return { ok: false, reason: 'bot' };
  }

  if (hasPii(rawName) || hasPii(normName) || hasPii(deobName)) return { ok: false, reason: 'bad-name' };
  if (hasLink(rawName) || hasLink(normName) || hasLink(deobName)) return { ok: false, reason: 'bad-name' };

  const safeName = cleanName(normName, bl.dropMessage);
  if (!safeName) return { ok: false, reason: 'bad-name' };
  for (const rx of bl.dropMessage) {
    if (rx.test(deobName)) return { ok: false, reason: 'bad-name' };
  }
  if (Array.isArray(bl.rejectReply)) {
    for (const rx of bl.rejectReply) {
      if (rx.test(normName) || rx.test(deobName)) return { ok: false, reason: 'bad-name' };
    }
  }
  const displayName = [...safeName].slice(0, cfg?.nameMaxChars ?? 22).join('').trim();
  if (!displayName) return { ok: false, reason: 'bad-name' };

  const rawText = typeof ev.text === 'string' ? ev.text : (typeof ev.message === 'string' ? ev.message : '');
  const stripped = stripInvisible(rawText);
  if (!stripped) return { ok: false, reason: 'empty' };
  if (isCommand(rawText)) return { ok: false, reason: 'command' };
  if (hasPii(rawText)) return { ok: false, reason: 'pii' };
  if (hasLink(rawText)) return { ok: false, reason: 'link' };
  if (isEmoteOnly(stripped)) return { ok: false, reason: 'emote-only' };

  const deobText = deobfuscate(rawText);
  for (const rx of bl.dropMessage) {
    if (rx.test(stripped) || rx.test(deobText)) return { ok: false, reason: 'blocked' };
  }
  if (Array.isArray(bl.rejectReply)) {
    for (const rx of bl.rejectReply) {
      if (rx.test(stripped) || rx.test(deobText)) return { ok: false, reason: 'blocked' };
    }
  }

  const text = capText(stripped, cfg?.textMaxChars ?? 140);
  const roles = Array.isArray(ev.user?.roles)
    ? ev.user.roles.filter((r) => typeof r === 'string').map((r) => r.toLowerCase()).slice(0, 8)
    : (Array.isArray(ev.roles) ? ev.roles.filter((r) => typeof r === 'string').map((r) => r.toLowerCase()).slice(0, 8) : []);
  const superchat = ev.superchat === true || roles.includes('superchat');
  const userKey = `${platform}:${String(ev.user?.id ?? displayName).toLowerCase()}`;

  return {
    ok: true,
    clean: {
      id,
      at: nowMs,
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
  const pinGuard = `${cfg.guard}-pin`;
  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir ? opts.dataDir : null;
  const prefsFile = dataDir ? path.join(dataDir, SPOTLIGHT_PREFS_FILE) : null;
  const ctlFile = dataDir ? path.join(dataDir, SPOTLIGHT_CTL_FILE) : null;
  const settingsFile = dataDir ? path.join(dataDir, 'settings.json') : null;
  const pollMs = Number.isInteger(opts.pollMs) && opts.pollMs >= 0 ? opts.pollMs : 500;
  // D517 L3: Settings > Chat effect looks (which style, and each style's timing), read on every card: a click plays from
  // the next card, also on air. Any error there answers "as shipped" (null).
  const looks = opts.looks === false ? null : (opts.looks ?? (dataDir ? createChatLooks({ dataDir }) : null));
  looks?.warm?.();

  let mode = 'auto';             // 'auto' | 'manual' | 'paused'
  let styleMode = 'random';      // 'random' | 'theme' | 'fixed'
  let fixedStyle = cfg.styles[0].id;
  let activeTheme = null;
  let brake = 0;
  let seq = 0;
  let msgSeq = 0;
  let lastPrefsStamp = null;
  let lastCtlStamp = null;
  let lastSettingsStamp = null;
  const processedCtlIds = new Set();
  const CTL_ID_LIMIT = 100;
  let pollTimer = null;

  function markCtlProcessed(id) {
    processedCtlIds.add(id);
    if (processedCtlIds.size > CTL_ID_LIMIT) {
      const oldest = processedCtlIds.values().next().value;
      if (oldest !== undefined) processedCtlIds.delete(oldest);
    }
  }

  function readThemeFromSettings() {
    if (!settingsFile) return null;
    try {
      const j = JSON.parse(readFileSync(settingsFile, 'utf8'));
      const t = j?.ui?.theme;
      return typeof t === 'string' && t.trim() ? t.trim().slice(0, 40) : null;
    } catch { return null; }
  }

  if (dataDir) {
    const saved = readSpotlightPrefs(dataDir, cfg.styles);
    if (saved) {
      if (saved.mode) mode = saved.mode;
      if (saved.styleMode) styleMode = saved.styleMode;
      if (saved.fixedStyle) fixedStyle = saved.fixedStyle;
    }
    const initTheme = readThemeFromSettings();
    if (initTheme) activeTheme = initTheme;
    lastPrefsStamp = fileStamp(prefsFile);
    lastCtlStamp = fileStamp(ctlFile);
    lastSettingsStamp = fileStamp(settingsFile);
    for (const c of readSpotlightControl(dataDir).cmds) markCtlProcessed(c.id);
    // MEDIUM 2: clear stale recent chat file on startup so old pre-restart messages never linger
    try { writeSpotlightRecent(dataDir, [], now()); } catch { /* ignore */ }
  }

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
    // D517 L3: a fixed style clicked on the control page (live) wins over the stored look choice; then the look choice
    if (styleMode === 'fixed') {
      const found = enabled.find((s) => s.id === fixedStyle) ?? cfg.styles.find((s) => s.id === fixedStyle);
      if (found) { lastStyleId = found.id; return found.id; }
    }
    const chosen0 = looks ? looks.spotlightStyle(enabled.map((s) => s.id)) : null;
    if (chosen0 && allIds.has(chosen0)) { lastStyleId = chosen0; return chosen0; }
    if (styleMode === 'theme' && activeTheme) {
      const tLower = String(activeTheme).toLowerCase();
      const alias = tLower.includes('mission') || tLower.includes('military') || tLower.includes('tactical') ? 'tactical'
        : tLower.includes('cyber') || tLower.includes('neon') ? 'neon'
        : tLower.includes('esport') || tLower.includes('valorant') ? 'esports'
        : tLower.includes('arcade') || tLower.includes('comic') || tLower.includes('persona') ? 'arcade'
        : tLower.includes('fire') || tLower.includes('ember') || tLower.includes('apex') ? 'fire'
        : tLower.includes('combat') || tLower.includes('spark') || tLower.includes('armour') ? 'combat'
        : tLower;
      const matched = enabled.find((s) => s.theme && (alias.includes(s.theme) || tLower.includes(s.theme)));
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
    const res = moderateSpotlightMessage(ev, { bl, cfg, nowMs: now(), id: '' });
    if (res.ok) res.clean.id = `cs-${++msgSeq}`;
    return res;
  }

  function persistRecent() {
    if (!dataDir) return;
    try { writeSpotlightRecent(dataDir, recent(), now()); } catch { /* disk hiccup never breaks live path */ }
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
    const style = pickStyle(styleOverride);
    const lk = looks ? looks.spotlightParams(style) : null;
    const holdMs = pinned ? cfg.holdMs.pin : (Number.isInteger(lk?.holdMs) ? lk.holdMs : cfg.holdMs.auto);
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
    if (lk) {
      if (Number.isInteger(lk.enterMs)) frame.enterMs = lk.enterMs;
      if (Number.isInteger(lk.exitMs)) frame.exitMs = lk.exitMs;
      if (lk.keywordSlam === false) frame.keyword = '';
      if (lk.showHoldBar === false) frame.showHoldBar = false;
    }
    if (soundOn() && cfg.sound) {
      frame.sound = { url: cfg.sound.url, volume: Math.min(0.35, cfg.sound.volume) };
    }
    return frame;
  }

  function commitShow(cand, frame, guardName = frame.pinned ? pinGuard : cfg.guard) {
    const t = now();
    activeCue = { seq: frame.seq, id: cand.id, style: frame.style, endsAt: t + frame.maxMs, pinned: frame.pinned, guardName };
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
    if (masterOn() && mode !== 'paused') persistRecent();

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
    // If spotlight is already up on screen, try extending the active guard first; ONLY swap immediately if extend() succeeds
    if (activeCue && t < activeCue.endsAt) {
      const curGuard = activeCue.guardName ?? cfg.guard;
      const extended = extend ? extend(curGuard, holdMs + 500) === true : false;
      if (extended) {
        const frame = buildFrame(clean, { pinned: true, styleOverride: optsPin.style });
        commitShow(clean, frame, curGuard);
        return { ok: true, frame };
      }
    }

    // Use dedicated pinGuard (priority 75, 10500 ms) so manual pins receive proper guard coverage & priority
    const v = gate({ name: pinGuard, source: 'manual' });
    if (v?.allow) {
      const frame = buildFrame(clean, { pinned: true, styleOverride: optsPin.style });
      commitShow(clean, frame, pinGuard);
      return { ok: true, frame };
    }
    if (v?.reason === 'queued') {
      stats.queued++;
      pendingCue = { cand: clean, pinned: true, styleOverride: optsPin.style ?? null, guardName: pinGuard };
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
      if (pendingCue && !pendingCue.pinned) pendingCue = null;
    }
    if (mode === 'paused') {
      pendingCue = null;
      if (activeCue && !activeCue.pinned) {
        activeCue = null;
        publish({ seq: ++seq, effect: cfg.guard, off: true });
      }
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
    if (p?.name !== cfg.guard && p?.name !== pinGuard) return;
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
      if (pendingCue && !pendingCue.pinned) pendingCue = null;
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
    persistRecent();
  }

  function owns(name) {
    return name === cfg.guard || name === pinGuard;
  }

  function deliver(name) {
    if (!owns(name) || !pendingCue) return false;
    const job = pendingCue;
    pendingCue = null;
    if (!masterOn()) return false;
    if (job.pinned && mode === 'paused') return false;
    if (!job.pinned && (mode !== 'auto' || brake >= 2)) return false;
    if (job.pinned && extend) extend(name, cfg.holdMs.pin + 500);
    const frame = buildFrame(job.cand, { pinned: job.pinned, styleOverride: job.styleOverride });
    commitShow(job.cand, frame, name);
    return true;
  }

  function dropped(name) {
    if (owns(name)) pendingCue = null;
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

  /** Poll <dataDir>/chat-spotlight.json, settings.json, and chat-spotlight-ctl.json for live Studio/Control Page updates. */
  function syncControl() {
    if (!dataDir) return;
    const pm = fileStamp(prefsFile);
    if (pm !== null && pm !== lastPrefsStamp) {
      lastPrefsStamp = pm;
      const saved = readSpotlightPrefs(dataDir, cfg.styles);
      if (saved) {
        if (saved.mode && saved.mode !== mode) { try { setMode(saved.mode); } catch { /* ignore */ } }
        if (saved.styleMode || saved.fixedStyle) {
          try { setStyleMode(saved.styleMode ?? styleMode, saved.fixedStyle ?? fixedStyle); } catch { /* ignore */ }
        }
      }
    }
    const sm = fileStamp(settingsFile);
    if (sm !== null && sm !== lastSettingsStamp) {
      lastSettingsStamp = sm;
      const th = readThemeFromSettings();
      if (th) setTheme(th);
    }
    const cm = fileStamp(ctlFile);
    if (cm !== null && cm !== lastCtlStamp) {
      lastCtlStamp = cm;
      const ctl = readSpotlightControl(dataDir);
      for (const c of ctl.cmds) {
        if (processedCtlIds.has(c.id)) continue;
        markCtlProcessed(c.id);
        if (c.op === 'clear') {
          clear();
        } else if (c.op === 'pin') {
          const optStyle = c.style ? { style: c.style } : {};
          if (c.msgId) {
            const r = pin(c.msgId, optStyle);
            if (!r.ok && r.reason === 'not-found' && c.msg) pin(c.msg, optStyle);
          } else if (c.msg) {
            pin(c.msg, optStyle);
          }
        }
      }
    }
  }

  if (dataDir && pollMs > 0) {
    pollTimer = setInterval(syncControl, pollMs);
    pollTimer.unref?.();
  }

  function stop() {
    cancelFlush();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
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
    syncControl,
    owns,
    deliver,
    dropped,
    state,
    stats: () => ({ ...stats, dropped: { ...stats.dropped }, refused: { ...stats.refused } }),
    stop,
  };
}
