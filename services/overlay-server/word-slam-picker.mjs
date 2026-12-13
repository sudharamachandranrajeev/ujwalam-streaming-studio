// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Word Slam word picker (D522, docs/plan/2026-12-13-chat-word-slam.md). Pure: no DOM, no I/O, no clock.
//
//   const cfg = resolveWordSlamConfig(JSON.parse(text of data/effects/word-slam.json));
//   pickWordSlam(chatEvent, { cfg, blocklist, rng })  -> { kind: 'keyword', key, text, accent, tilt, sound }
//                                                       | { kind: 'word', text } | null
//   explainWordSlam(...) is the same pick with the reason a message gave no pop ({ job, reason }).
//
// Port of the legacy "Word slam" pick (legacy/spark/comic-pop.html:239-342), stricter where the plan's Safety list asks:
//   - control, zero-width and bidi characters are stripped first (chat-spotlight stripInvisible);
//   - a message with personal details (email, phone, IP, card), a blocklisted term, a blocked sender name, or a link
//     spread over several tokens ("site dot com") gives NO pop (fail closed);
//   - links, @mentions, #channels, emotes (the event's emote names and :name: codes) and bare numbers never pop;
//   - a !command or /command never pops, except a keyword command such as !gg (the keyword's own text shows);
//   - a keyword anywhere in the message wins (first mention); otherwise the most shoutable word (legacy scoring:
//     length up to a cap, ALL CAPS, a letter three times; stopwords out), ties broken by the seeded rng;
//   - the shown word is upper case, at most maxLen code points (cut to maxLen - 1 plus an ellipsis), and is itself
//     checked against the blocklist. Only that one word is returned: never the sender or the rest of the message.
import { deobfuscate, hasLink, hasPii, stripInvisible } from './chat-spotlight.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const TOKEN_ID = /^[a-z0-9]{1,24}$/;
const TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
const SOUNDS = new Set(['tick', 'click', 'whoosh']);
const LINK_START = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i;
const EMOTE_CODE = /^:[A-Za-z0-9_+-]{1,32}:$/;
const SPLIT_WORDS = /[^\p{L}\p{N}\p{M}'*]+/u;
const NOT_WORD = /[^\p{L}\p{N}\p{M}]+/gu;
const BARE_NUMBER = /^\p{N}+$/u;
const REPEAT = /(.)\1{2,}/u;

const val = (x) => (isObj(x) && Object.hasOwn(x, 'value') ? x.value : x);
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** data/effects/word-slam.json (parsed) -> the flat values the picker and the director use. Throws RangeError. */
export function resolveWordSlamConfig(raw) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(raw)) throw new RangeError('word-slam: config must be an object');
  if (raw.version !== 1) bad('version must be 1');
  const t = raw.timings ?? {};
  const out = {
    seed: Number.isInteger(raw.seed) ? raw.seed : 1,
    flags: { master: raw.flags?.master ?? 'chat-word-slam', sound: raw.flags?.sound ?? 'chat-word-slam-sound' },
    slots: Array.isArray(raw.guard?.slots) ? raw.guard.slots.slice() : [],
    popEveryMessage: val(raw.popEveryMessage) !== false,
    holdMs: val(t.holdMs), enterMs: val(t.enterMs), exitMs: val(t.exitMs), cooldownMs: val(t.cooldownMs),
    maxConcurrent: val(t.maxConcurrent), queueMax: val(t.queueMax), perUserCooldownMs: val(t.perUserCooldownMs),
    jobTtlMs: val(t.jobTtlMs), retryMs: val(t.retryMs),
    minLen: val(raw.word?.minLen), maxLen: val(raw.word?.maxLen),
    jitterPct: val(raw.motion?.jitterPct), maxTiltDeg: val(raw.motion?.maxTiltDeg),
    scoring: { lengthCap: val(raw.scoring?.lengthCap), shout: val(raw.scoring?.shout), repeat: val(raw.scoring?.repeat), number: val(raw.scoring?.number) },
    palette: val(raw.palette),
    keywords: {},
    stopwords: new Set(),
    sound: { kinds: raw.sound?.kinds, volume: val(raw.sound?.volume), max: raw.sound?.volume?.max },
    entrances: val(raw.entrances),
    particles: val(raw.particles),
    noRepeatStyles: val(raw.noRepeatStyles),
    pauseOn: val(raw.pauseOn),
  };
  if (!out.slots.length || !out.slots.every((s) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s))) bad('guard.slots must list guards effect ids');
  if (!int(out.holdMs, 1000, 10_000)) bad('timings.holdMs must be 1000..10000');
  if (!int(out.enterMs, 0, 599)) bad('timings.enterMs must be under 600 ms (overlay rule)');
  if (!int(out.exitMs, 0, 399)) bad('timings.exitMs must be under 400 ms (overlay rule)');
  if (!int(out.cooldownMs, 0, 60_000)) bad('timings.cooldownMs must be 0..60000');
  if (!int(out.maxConcurrent, 1, out.slots.length || 1)) bad('timings.maxConcurrent must be 1..number of guard slots');
  if (!int(out.queueMax, 0, 64)) bad('timings.queueMax must be 0..64');
  if (!int(out.perUserCooldownMs, 0, 600_000)) bad('timings.perUserCooldownMs must be 0..600000');
  if (!int(out.jobTtlMs, 100, 60_000)) bad('timings.jobTtlMs must be 100..60000');
  if (!int(out.retryMs, 50, 5000)) bad('timings.retryMs must be 50..5000');
  if (!int(out.minLen, 1, 8)) bad('word.minLen must be 1..8');
  if (!int(out.maxLen, 4, 32) || out.maxLen < out.minLen) bad('word.maxLen must be 4..32 and >= minLen');
  if (typeof out.jitterPct !== 'number' || out.jitterPct < 0 || out.jitterPct > 25) bad('motion.jitterPct must be 0..25');
  if (typeof out.maxTiltDeg !== 'number' || out.maxTiltDeg < 0 || out.maxTiltDeg > 8) bad('motion.maxTiltDeg must be 0..8');
  for (const k of ['lengthCap', 'shout', 'repeat', 'number']) if (typeof out.scoring[k] !== 'number' || !Number.isFinite(out.scoring[k])) bad(`scoring.${k} must be a number`);
  if (!Array.isArray(out.palette) || !out.palette.length || !out.palette.every((p) => TOKEN_NAME.test(p))) bad('palette must list token names');
  if (!isObj(raw.keywords)) bad('keywords must be an object');
  else {
    for (const [key, k] of Object.entries(raw.keywords)) {
      if (!TOKEN_ID.test(key)) { bad(`keyword ${key}: lower-case letters and digits only`); continue; }
      if (!isObj(k) || typeof k.text !== 'string' || !k.text || [...k.text].length > (int(out.maxLen, 4, 32) ? out.maxLen : 16)) { bad(`keyword ${key}: text`); continue; }
      if (!TOKEN_NAME.test(k.accent ?? '')) bad(`keyword ${key}: accent must be a token name`);
      if (!Number.isInteger(k.tilt) || Math.abs(k.tilt) > 8) bad(`keyword ${key}: tilt`);
      if (!SOUNDS.has(k.sound)) bad(`keyword ${key}: sound must be tick, click or whoosh`);
      if (typeof k.source !== 'string' || !k.source) bad(`keyword ${key}: source`);
      out.keywords[key] = { text: k.text, accent: k.accent, tilt: k.tilt, sound: k.sound };
    }
  }
  if (!Array.isArray(raw.stopwords) || !raw.stopwords.every((w) => typeof w === 'string' && w)) bad('stopwords must be a list of words');
  else for (const w of raw.stopwords) out.stopwords.add(w.toLowerCase());
  if (!Array.isArray(out.sound.kinds) || !out.sound.kinds.every((s) => SOUNDS.has(s))) bad('sound.kinds must be tick, click, whoosh');
  if (typeof out.sound.volume !== 'number' || out.sound.volume < 0 || out.sound.volume > 0.3) bad('sound.volume must be 0..0.3');
  if (!Array.isArray(out.entrances) || !out.entrances.length) bad('entrances must be a list');
  if (!Array.isArray(out.particles) || !out.particles.length) bad('particles must be a list');
  if (!int(out.noRepeatStyles, 0, 10)) bad('noRepeatStyles must be 0..10');
  if (!Array.isArray(out.pauseOn) || !out.pauseOn.every((s) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s))) bad('pauseOn must list guards effect ids');
  if (errs.length) throw new RangeError(`word-slam: ${errs.join('; ')}`);
  return out;
}

function blocked(bl, ...texts) {
  for (const rx of bl?.dropMessage ?? []) for (const s of texts) if (s && rx.test(s)) return true;
  return false;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** First keyword mentioned anywhere in `text` (with or without a leading '!'), or null. Legacy findKeyword. */
export function findKeyword(text, keywords) {
  let best = null;
  const s = String(text ?? '');
  for (const key of Object.keys(keywords ?? {})) {
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])!?${escapeRe(key)}(?:[^\\p{L}\\p{N}]|$)`, 'iu');
    const m = re.exec(s);
    if (m && (best === null || m.index < best.index)) best = { index: m.index, key };
  }
  return best ? best.key : null;
}

/** Legacy scoreWord over one token; -1 = never shown. */
export function scoreToken(tok, cfg) {
  const bare = tok.toLowerCase().replace(NOT_WORD, '');
  const len = [...bare].length;
  if (len < cfg.minLen) return -1;
  if (cfg.stopwords.has(bare)) return -1;
  if (BARE_NUMBER.test(bare)) return -1; // plan Safety: bare numbers never pop (legacy only lowered them)
  let score = Math.min(len, cfg.scoring.lengthCap);
  if (tok === tok.toUpperCase() && tok !== tok.toLowerCase()) score += cfg.scoring.shout;
  if (REPEAT.test(tok)) score += cfg.scoring.repeat;
  return score;
}

/** Upper case, at most maxLen code points (maxLen - 1 plus an ellipsis when cut). */
export function capWord(word, maxLen) {
  const chars = [...String(word).toUpperCase()];
  return chars.length <= maxLen ? chars.join('') : `${chars.slice(0, maxLen - 1).join('')}…`;
}

/** { job, reason }: job as pickWordSlam; reason a short code when job is null ('empty', 'bot', 'pii', 'blocked',
 *  'link', 'command', 'no-keyword', 'no-word'). ctx: { cfg (resolveWordSlamConfig), blocklist (compileBlocklist), rng }. */
export function explainWordSlam(ev, ctx) {
  const { cfg, blocklist: bl } = ctx;
  const rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
  const raw = typeof ev?.text === 'string' ? ev.text : '';
  const clean = stripInvisible(raw);
  if (!clean) return { job: null, reason: 'empty' };
  const name = String(ev?.user?.displayName ?? '');
  if (name && bl?.dropUser?.size) {
    const n = stripInvisible(name).toLowerCase();
    const d = deobfuscate(name).toLowerCase();
    if (bl.dropUser.has(n) || bl.dropUser.has(d) || bl.dropUser.has(d.replace(/[^a-z0-9_]/g, ''))) return { job: null, reason: 'bot' };
  }
  if (hasPii(raw)) return { job: null, reason: 'pii' };
  const deob = deobfuscate(raw);
  if (blocked(bl, clean, deob)) return { job: null, reason: 'blocked' };

  const emoteNames = new Set((Array.isArray(ev?.emotes) ? ev.emotes : []).map((e) => String(e?.name ?? '')).filter(Boolean));
  const tokens = clean.split(/\s+/).filter(Boolean);

  // A command never pops, except a keyword command (!gg): the keyword's own text shows.
  const first = deobfuscate(tokens[0] ?? '');
  if (first.startsWith('!') || first.startsWith('/')) {
    const cmd = first.slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
    const k = cfg.keywords[cmd];
    return k ? { job: { kind: 'keyword', key: cmd, ...k }, reason: null } : { job: null, reason: 'command' };
  }

  const kept = [];
  for (const tok of tokens) {
    if (tok.startsWith('@') || tok.startsWith('#')) continue;                 // @mentions, #channels
    if (emoteNames.has(tok) || EMOTE_CODE.test(tok)) continue;                // emotes
    if (LINK_START.test(tok) || LINK_START.test(deobfuscate(tok)) || hasLink(tok)) continue; // links
    kept.push(tok);
  }
  const rest = kept.join(' ');
  if (rest && hasLink(rest)) return { job: null, reason: 'link' }; // a link spread over tokens ("site dot com")

  const key = findKeyword(deobfuscate(rest).toLowerCase(), cfg.keywords);
  if (key) return { job: { kind: 'keyword', key, ...cfg.keywords[key] }, reason: null };
  if (!cfg.popEveryMessage) return { job: null, reason: 'no-keyword' };

  let bestScore = -1;
  let best = [];
  for (const tok of rest.split(SPLIT_WORDS)) {
    if (!tok) continue;
    const s = scoreToken(tok, cfg);
    if (s < 0) continue;
    if (blocked(bl, tok, deobfuscate(tok))) continue;
    if (s > bestScore) { bestScore = s; best = [tok]; } else if (s === bestScore) best.push(tok);
  }
  if (!best.length) return { job: null, reason: 'no-word' };
  const word = best[Math.min(best.length - 1, Math.floor(rng() * best.length))];
  const text = capWord(word, cfg.maxLen);
  if (blocked(bl, text, deobfuscate(text))) return { job: null, reason: 'blocked' };
  return { job: { kind: 'word', text }, reason: null };
}

/** Chat event -> one pop job or null. See the header for the rules. */
export function pickWordSlam(ev, ctx) {
  return explainWordSlam(ev, ctx).job;
}
