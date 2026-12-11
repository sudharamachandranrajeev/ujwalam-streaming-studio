// SPDX-License-Identifier: GPL-3.0-or-later
// Stream Mascots director (2026-12-06 gameplay live-fx plan). Node stdlib only.
//
// Loads committed mascot definitions (data/mascots/packs.json) and discovers optional local .webm loops in
// <dataDir>/mascots/<id>/ (strictly local, never committed). Supports:
//   - active mascot selection before stream or live switch (persisted in <dataDir>/mascots.json)
//   - seeded random rotation: 'match' (on win/loss, default), 'timer' (every 5 min), or 'manual', no-repeat-last-1
//   - chat greeting with filtered viewer display names (blocklist + ASCII-alphanumeric check; neverEchoViewerText: true)
//   - game event reactions (kill, multikill, win, loss, mvp) with per-event cooldowns
//   - shared effect guard / budget reservation + stream brake >= 2 calming
//   - Speaker.bot voice dispatch (speech.mascot RPC via opts.speak)
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';
import { cleanName, compileBlocklist, loadBlocklistJson, normalise } from '../event-core/moderation/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_PACKS_FILE = path.join(REPO, 'data', 'mascots', 'packs.json');
export const MASCOTS_FLAG = 'mascots';
export const MASCOT_MEDIA_PATH = '/_ujwalam/mascot-media/';
export const MASCOTS_JSON_PATH = '/_ujwalam/mascots.json';
export const MASCOT_PREFS_FILE = 'mascots.json';
export const MASCOT_STATES = Object.freeze(['idle', 'talk', 'react', 'smirk']);
export const ROTATION_MODES = Object.freeze(['match', 'timer', 'manual']);
export const DEFAULT_INTERVAL_MS = 300_000;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 3_600_000;
const BUBBLE_MS = 4_500;
const GREET_COOLDOWN_MS = 15_000;
const MIN_GAME_GAP_MS = 15_000;
const MIN_MULTI_GAP_MS = 5_000;
const NAME_MAX = 22;
const SPEECH_MAX = 120;
const SAFE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,60}\.webm$/;
const SAFE_VOICE_RE = /^[A-Za-z0-9 _.-]{0,80}$/;
const SAFE_LINE_RE = /^[A-Za-z0-9 .,!?'{}-]{1,120}$/;
const SAFE_SPEECH_RE = /^[A-Za-z0-9 _.,!?'-]{1,120}$/;
const SAFE_TOKEN_RE = /^--[a-z0-9-]{1,40}$/;
const SAFE_VIEWER_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,21}$/;
const INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;
const COMBINING_RE = /\p{M}+/gu;
const LINK_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]{2,}\.(?:com|net|org|io|gg|tv|ly|be|me|co|in|xyz|app|dev|link|live|shop|info|ru|cn|uk|de|fr|jp|cc|to|ai)\b)/i;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isSafeMascotId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

export function isSafeMascotFile(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('/') || name.includes('\\') || name.includes(':') || name.includes('\0') || name.includes('..') || name.startsWith('.')) return false;
  return SAFE_FILE_RE.test(name);
}

export function mascotMediaRoot(dataDir) {
  return typeof dataDir === 'string' && dataDir ? path.join(dataDir, 'mascots') : null;
}

function safeRealDir(dir) {
  let lst;
  try { lst = lstatSync(dir); } catch { return { ok: false, status: 404, reason: 'missing' }; }
  if (lst.isSymbolicLink()) return { ok: false, status: 403, reason: 'symlink' };
  if (!lst.isDirectory()) return { ok: false, status: 404, reason: 'not-dir' };
  try { return { ok: true, real: realpathSync(dir) }; } catch { return { ok: false, status: 404, reason: 'missing' }; }
}

/**
 * Resolve <dataDir>/mascots/<id>/<file>.webm safely: validates id and filename, rejects symlinks and path escapes.
 * Returns { ok: true, file, size, ext } or { ok: false, status, reason }.
 */
export function resolveMascotMediaFile(dataDir, id, file) {
  if (!isSafeMascotId(id) || !isSafeMascotFile(file)) return { ok: false, status: 400, reason: 'invalid' };
  const root = mascotMediaRoot(dataDir);
  if (!root) return { ok: false, status: 404, reason: 'no-root' };
  const rootInfo = safeRealDir(root);
  if (!rootInfo.ok) return rootInfo;

  const idDir = path.join(rootInfo.real, id);
  const idInfo = safeRealDir(idDir);
  if (!idInfo.ok) return idInfo;
  if (path.dirname(idInfo.real) !== rootInfo.real) return { ok: false, status: 403, reason: 'escape' };

  const candidate = path.join(idInfo.real, file);
  let lst;
  try { lst = lstatSync(candidate); } catch { return { ok: false, status: 404, reason: 'missing' }; }
  if (lst.isSymbolicLink()) return { ok: false, status: 403, reason: 'symlink' };
  if (!lst.isFile()) return { ok: false, status: 404, reason: 'not-file' };
  let real;
  try { real = realpathSync(candidate); } catch { return { ok: false, status: 404, reason: 'missing' }; }
  if (path.dirname(real) !== idInfo.real) return { ok: false, status: 403, reason: 'escape' };
  return { ok: true, file: real, size: lst.size, ext: '.webm' };
}

/** Check which local .webm loops exist for a pack under <dataDir>/mascots/<id>/. */
export function scanMascotLoops(dataDir, pack) {
  const out = {};
  for (const st of MASCOT_STATES) {
    const f = pack?.loops?.[st];
    const r = f ? resolveMascotMediaFile(dataDir, pack.id, f) : { ok: false };
    out[st] = r.ok ? `${MASCOT_MEDIA_PATH}${pack.id}/${f}` : null;
  }
  return out;
}

function validRect(r) {
  return isObj(r) && ['x', 'y', 'width', 'height'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]))
    && r.x >= 0 && r.x <= 1 && r.y >= 0 && r.y <= 1 && r.width > 0 && r.width <= 1 && r.height > 0 && r.height <= 1
    && r.x + r.width <= 1 + 1e-9 && r.y + r.height <= 1 + 1e-9;
}

function validRotation(rot) {
  return isObj(rot) && ROTATION_MODES.includes(rot.mode)
    && Number.isInteger(rot.intervalMs) && rot.intervalMs >= MIN_INTERVAL_MS && rot.intervalMs <= MAX_INTERVAL_MS;
}

/** Validate parsed data/mascots/packs.json. Throws RangeError on invalid input; returns doc. */
export function validateMascotPacks(doc) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(doc)) throw new RangeError('mascots: packs must be an object');
  if (doc.version !== 1) bad('version must be 1');
  if (!isSafeMascotId(doc.defaultId)) bad('defaultId must be a valid mascot id');
  if (!validRotation(doc.rotation)) bad('rotation must have valid mode and intervalMs');
  if (!Array.isArray(doc.packs) || !doc.packs.length) bad('packs must be a non-empty array');
  const seen = new Set();
  for (const p of (Array.isArray(doc.packs) ? doc.packs : [])) {
    if (!isObj(p)) { bad('pack must be an object'); continue; }
    if (!isSafeMascotId(p.id)) bad(`bad pack id ${String(p.id)}`);
    else if (seen.has(p.id)) bad(`duplicate pack id ${p.id}`);
    else seen.add(p.id);
    if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 40) bad(`${p.id}: bad name`);
    if (typeof p.mood !== 'string' || !p.mood.trim() || p.mood.length > 60) bad(`${p.id}: bad mood`);
    if (!isObj(p.loops) || !MASCOT_STATES.every((s) => isSafeMascotFile(p.loops[s]))) bad(`${p.id}: loops must name safe .webm files for idle, talk, react, smirk`);
    if (typeof p.speakerbotVoice !== 'string' || !SAFE_VOICE_RE.test(p.speakerbotVoice)) bad(`${p.id}: bad speakerbotVoice`);
    if (!isObj(p.personality) || p.personality.neverEchoViewerText !== true || !isObj(p.personality.lines)) {
      bad(`${p.id}: personality must set neverEchoViewerText: true and provide lines`);
    } else {
      for (const k of ['greet', 'kill', 'multi', 'win', 'loss']) {
        const arr = p.personality.lines[k];
        if (!Array.isArray(arr) || !arr.length || !arr.every((s) => typeof s === 'string' && SAFE_LINE_RE.test(s))) bad(`${p.id}: bad lines.${k}`);
      }
      if (p.personality.lines.mvp !== undefined) {
        const arr = p.personality.lines.mvp;
        if (!Array.isArray(arr) || !arr.length || !arr.every((s) => typeof s === 'string' && SAFE_LINE_RE.test(s))) bad(`${p.id}: bad lines.mvp`);
      }
    }
    if (!isObj(p.placement) || !validRect(p.placement.h) || !validRect(p.placement.v)) bad(`${p.id}: placement.h and placement.v must be normalised rects within 0..1`);
    if (!validRotation(p.rotation)) bad(`${p.id}: bad rotation`);
    if (p.palette !== undefined) {
      if (!isObj(p.palette) || !['accent', 'glow', 'ink'].every((k) => typeof p.palette[k] === 'string' && SAFE_TOKEN_RE.test(p.palette[k]))) bad(`${p.id}: bad palette`);
    }
  }
  if (seen.size && !seen.has(doc.defaultId)) bad(`defaultId ${doc.defaultId} not found in packs`);
  if (errs.length) throw new RangeError(`mascots: ${errs.join('; ')}`);
  return doc;
}

export function loadMascotPacks(file = DEFAULT_PACKS_FILE) {
  return validateMascotPacks(JSON.parse(readFileSync(file, 'utf8')));
}

/** Persist active mascot and rotation prefs in <dataDir>/mascots.json (shared between studio-ui and overlay-server). */
export function readMascotPrefs(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, MASCOT_PREFS_FILE), 'utf8'));
    if (!isObj(raw)) return null;
    const out = {};
    if (isSafeMascotId(raw.activeId)) out.activeId = raw.activeId;
    if (ROTATION_MODES.includes(raw.rotationMode)) out.rotationMode = raw.rotationMode;
    if (Number.isInteger(raw.intervalMs) && raw.intervalMs >= MIN_INTERVAL_MS && raw.intervalMs <= MAX_INTERVAL_MS) out.intervalMs = raw.intervalMs;
    return out;
  } catch { return null; }
}

export function writeMascotPrefs(dataDir, prefs) {
  if (typeof dataDir !== 'string' || !dataDir) return false;
  mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, MASCOT_PREFS_FILE);
  const body = JSON.stringify({
    ...(isSafeMascotId(prefs?.activeId) ? { activeId: prefs.activeId } : {}),
    ...(ROTATION_MODES.includes(prefs?.rotationMode) ? { rotationMode: prefs.rotationMode } : {}),
    ...(Number.isInteger(prefs?.intervalMs) ? { intervalMs: prefs.intervalMs } : {}),
  }, null, 2);
  writeFileSync(`${f}.tmp`, body, 'utf8');
  renameSync(`${f}.tmp`, f);
  return true;
}

function prefsStamp(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  try { return statSync(path.join(dataDir, MASCOT_PREFS_FILE)).mtimeMs; } catch { return null; }
}

/**
 * Prepare a templated line for speech.mascot: normalize underscores to spaces, clamp to <= 120 chars at a word
 * boundary, and verify against SAFE_SPEECH_RE. Returns the safe string or null.
 */
export function prepareSpeechText(text) {
  if (typeof text !== 'string') return null;
  let s = text.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.length > SPEECH_MAX) {
    const head = s.slice(0, SPEECH_MAX);
    const sp = head.lastIndexOf(' ');
    s = (sp > SPEECH_MAX * 0.6 ? head.slice(0, sp) : head).trim();
  }
  return SAFE_SPEECH_RE.test(s) ? s : null;
}

/**
 * Filter a viewer display name through invisible/NFKD folding, moderation blocklist, link detection, and safe
 * ASCII-alphanumeric capping (<= 22 chars). Returns { ok: true, name } or { ok: false, reason, name: null }.
 */
export function filterViewerName(displayName, compiledBlocklist) {
  if (typeof displayName !== 'string') return { ok: false, reason: 'empty', name: null };
  const folded = displayName
    .replace(INVISIBLE_RE, '')
    .normalize('NFKD')
    .replace(COMBINING_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return { ok: false, reason: 'empty', name: null };

  const ascii = folded.replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
  const compact = folded.toLowerCase().replace(/[^a-z0-9_]/g, '');

  if (compiledBlocklist?.dropUser) {
    if (
      compiledBlocklist.dropUser.has(folded.toLowerCase()) ||
      compiledBlocklist.dropUser.has(ascii.toLowerCase()) ||
      compiledBlocklist.dropUser.has(compact)
    ) {
      return { ok: false, reason: 'bot', name: null };
    }
  }
  if (LINK_RE.test(folded) || LINK_RE.test(ascii)) return { ok: false, reason: 'blocklist', name: null };

  const normFolded = normalise(folded);
  const normAscii = normalise(ascii);
  if (Array.isArray(compiledBlocklist?.dropMessage)) {
    for (const re of compiledBlocklist.dropMessage) {
      if (re.test(normFolded) || re.test(folded) || (ascii && (re.test(normAscii) || re.test(ascii)))) {
        return { ok: false, reason: 'blocklist', name: null };
      }
    }
  }
  if (Array.isArray(compiledBlocklist?.rejectReply)) {
    for (const re of compiledBlocklist.rejectReply) {
      if (re.test(folded) || (ascii && re.test(ascii))) return { ok: false, reason: 'blocklist', name: null };
    }
  }

  if (!ascii || !SAFE_VIEWER_RE.test(ascii)) return { ok: false, reason: 'unsafe-chars', name: null };
  const cleaned = compiledBlocklist?.dropMessage ? cleanName(ascii, compiledBlocklist.dropMessage) : ascii;
  if (cleaned === null || !SAFE_VIEWER_RE.test(cleaned)) return { ok: false, reason: 'blocklist', name: null };
  return { ok: true, name: cleaned };
}

function loadDefaultBlocklist() {
  try { return compileBlocklist(loadBlocklistJson().json); } catch { return { dropUser: new Set(), dropMessage: [], rejectReply: [] }; }
}

/**
 * opts: { packs?, packsFile?, dataDir?, flags?, guards?, speak?, now?, seed?, blocklist?, looks? (D517 L4 createMissionLooks),
 *         greetCooldownMs?, minGameGapMs?, minMultiGapMs?, bubbleMs?, setTimer?, clearTimer?, log? }
 */
export function createMascotDirector(opts = {}) {
  const doc = opts.packs ? validateMascotPacks(opts.packs) : loadMascotPacks(opts.packsFile ?? DEFAULT_PACKS_FILE);
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const blocklist = opts.blocklist ?? loadDefaultBlocklist();
  const greetCooldownMs = opts.greetCooldownMs ?? GREET_COOLDOWN_MS;
  const minGameGapMs = opts.minGameGapMs ?? MIN_GAME_GAP_MS;
  const minMultiGapMs = opts.minMultiGapMs ?? MIN_MULTI_GAP_MS;
  const bubbleMs = opts.bubbleMs ?? BUBBLE_MS;
  const byId = new Map(doc.packs.map((p) => [p.id, p]));
  const rng = mulberry32(opts.seed ?? doc.seed ?? 20261206);
  const packPool = createPool({
    items: doc.packs.map((p) => ({ id: p.id, weight: 1 })),
    noRepeatLast: Math.min(1, Math.max(0, doc.packs.length - 1)),
    rng,
  });

  const saved = readMascotPrefs(opts.dataDir);
  let activeId = (saved?.activeId && byId.has(saved.activeId)) ? saved.activeId : doc.defaultId;
  let rotationMode = saved?.rotationMode ?? doc.rotation.mode;
  let intervalMs = saved?.intervalMs ?? doc.rotation.intervalMs;
  let lastStamp = prefsStamp(opts.dataDir);
  let lastRotateAt = now();
  let pendingRotateAt = null;
  let lastGreetAt = -Infinity;
  const lastGameAt = new Map(); // kind -> ms
  let brake = 0;
  let seq = 0;
  let bubble = null; // { seq, text, viewer, event, state, atMs, untilMs }
  let activeHold = null;
  let stopped = false;
  const lineIdx = new Map();
  const stats = { greets: 0, gameReactions: 0, rotations: 0, spoken: 0, filteredOut: 0, calmed: 0, guardRefused: 0 };

  const flagOn = () => {
    if (!opts.flags) return true;
    try { return opts.flags.isOn(MASCOTS_FLAG) === true; } catch { return false; }
  };

  function releaseHold() {
    if (activeHold !== null && typeof opts.guards?.release === 'function') {
      try { opts.guards.release(activeHold); } catch { /* ignore */ }
    }
    activeHold = null;
  }

  // D517 L4 (Settings > Mission and mascot looks): the user's mascot choice, read on each use. Always this one: that pack
  // and no rotation; random from the ticked: the rotation keeps to the ticked packs. A failing read: as before.
  const looksChoice = () => { if (!opts.looks) return null; try { const c = opts.looks.mascotChoice(); return c && Array.isArray(c.ticked) ? { mode: c.mode, ticked: c.ticked.filter((id) => byId.has(id)) } : null; } catch { return null; } };
  function applyChoice() {
    const c = looksChoice();
    if (!c || !c.ticked.length || c.ticked.includes(activeId) && c.mode !== 'fixed') return;
    const next = c.mode === 'fixed' ? c.ticked[0] : c.ticked[Math.floor(rng() * c.ticked.length)];
    if (next === activeId) return;
    activeId = next;
    bubble = null; // never let the new mascot wear the previous mascot's line
    releaseHold();
  }

  function syncPrefs() {
    applyChoice();
    if (!opts.dataDir) return;
    const st = prefsStamp(opts.dataDir);
    if (st === lastStamp) return;
    lastStamp = st;
    const p = readMascotPrefs(opts.dataDir);
    if (!p) return;
    if (p.activeId && byId.has(p.activeId)) activeId = p.activeId;
    if (p.rotationMode) rotationMode = p.rotationMode;
    if (p.intervalMs) intervalMs = p.intervalMs;
    applyChoice(); // the look choice wins over a pack the prefs name
  }

  function flushPendingRotate(t = now()) {
    if (pendingRotateAt !== null && t >= pendingRotateAt) {
      pendingRotateAt = null;
      if (rotationMode === 'match') rotate('match');
    }
  }

  function pickLine(pack, key) {
    const arr = pack.personality.lines[key] ?? pack.personality.lines.win;
    const mapKey = `${pack.id}:${key}`;
    const prev = lineIdx.get(mapKey);
    let idx = Math.floor(rng() * arr.length);
    if (arr.length > 1 && idx === prev) idx = (idx + 1) % arr.length;
    lineIdx.set(mapKey, idx);
    return arr[idx];
  }

  function reserveGuard(pack, durationMs) {
    if (!opts.guards || typeof opts.guards.reserve !== 'function') return true;
    const h = pack.placement.h;
    const v = pack.placement.v;
    const r = opts.guards.reserve({
      name: `mascot-${pack.id}`,
      rects: [
        { canvas: 'h', r: [h.x, h.y, h.width, h.height] },
        { canvas: 'v', r: [v.x, v.y, v.width, v.height] },
      ],
      durationMs,
    });
    if (!r?.ok) {
      stats.guardRefused++;
      return false;
    }
    // Release the previous hold only AFTER the new reservation succeeds, so a failed reserve never leaves an existing bubble unguarded.
    const prevHold = activeHold;
    activeHold = r.id ?? null;
    if (prevHold !== null && prevHold !== activeHold && typeof opts.guards.release === 'function') {
      try { opts.guards.release(prevHold); } catch { /* ignore */ }
    }
    return true;
  }

  function emitReaction({ event, state, text, viewer = null, speak = true }) {
    const pack = byId.get(activeId);
    if (!pack) return { ok: false, reason: 'no-pack' };
    const t = now();
    if (!reserveGuard(pack, bubbleMs)) return { ok: false, reason: 'guard' };
    const displayText = text.length > SPEECH_MAX ? `${text.slice(0, SPEECH_MAX - 1).trimEnd()}.` : text;
    bubble = { seq: ++seq, text: displayText, viewer, event, state, atMs: t, untilMs: t + bubbleMs };
    if (speak && typeof opts.speak === 'function') {
      const spokenLine = prepareSpeechText(displayText);
      if (spokenLine) {
        try {
          Promise.resolve(opts.speak({ text: spokenLine, voice: pack.speakerbotVoice, atMs: t }))
            .then((res) => { if (res && (res.ok === true || res.spoken === true)) stats.spoken++; })
            .catch(() => {});
        } catch (e) { log(`mascots: speak failed (${e?.message ?? e})`); }
      }
    }
    return { ok: true, bubble: { ...bubble }, mascotId: pack.id };
  }

  function rotate(reason = 'manual') {
    if (doc.packs.length < 2) return activeId;
    const c = looksChoice();
    if (c && c.mode === 'fixed' && c.ticked.length) { pendingRotateAt = null; return activeId; } // D517 L4: always this one
    const allowed = c && c.ticked.length ? c.ticked : null;
    let nextId = packPool.pick();
    if (nextId === activeId || (allowed && !allowed.includes(nextId))) nextId = packPool.pick();
    if (nextId === activeId || (allowed && !allowed.includes(nextId))) {
      const alt = (allowed ?? doc.packs.map((p) => p.id)).find((id) => id !== activeId);
      if (!alt) { pendingRotateAt = null; return activeId; }
      nextId = alt;
    }
    activeId = nextId;
    lastRotateAt = now();
    pendingRotateAt = null;
    bubble = null; // never let the new mascot wear the previous mascot's line
    releaseHold();
    stats.rotations++;
    if (opts.dataDir) {
      try {
        writeMascotPrefs(opts.dataDir, { activeId, rotationMode, intervalMs });
        lastStamp = prefsStamp(opts.dataDir);
      } catch (e) { log(`mascots: prefs write failed (${e?.message ?? e})`); }
    }
    log(`[mascots] rotated to ${activeId} (${reason})`);
    return activeId;
  }

  function select({ id, rotationMode: mode, intervalMs: iv } = {}) {
    if (id !== undefined) {
      if (!isSafeMascotId(id) || !byId.has(id)) throw new RangeError(`mascots: unknown mascot id ${String(id)}`);
      activeId = id;
      lastRotateAt = now();
      pendingRotateAt = null;
      bubble = null;
      releaseHold();
    }
    if (mode !== undefined) {
      if (!ROTATION_MODES.includes(mode)) throw new RangeError(`mascots: bad rotationMode ${String(mode)}`);
      rotationMode = mode;
      lastRotateAt = now();
      if (mode !== 'match') pendingRotateAt = null;
    }
    if (iv !== undefined) {
      if (!Number.isInteger(iv) || iv < MIN_INTERVAL_MS || iv > MAX_INTERVAL_MS) throw new RangeError('mascots: bad intervalMs');
      intervalMs = iv;
    }
    if (opts.dataDir) {
      writeMascotPrefs(opts.dataDir, { activeId, rotationMode, intervalMs });
      lastStamp = prefsStamp(opts.dataDir);
    }
    return state();
  }

  function onChat(ev) {
    if (stopped || !flagOn()) return { ok: false, reason: 'off' };
    syncPrefs();
    const t = now();
    flushPendingRotate(t);
    if (brake >= 2) { stats.calmed++; return { ok: false, reason: 'brake' }; }
    if (ev?.kind !== 'chat.message') return { ok: false, reason: 'not-chat' };
    if (t - lastGreetAt < greetCooldownMs) return { ok: false, reason: 'cooldown' };

    // neverEchoViewerText: raw ev.text is NEVER read or used; only the filtered display name is used in a template.
    const checked = filterViewerName(ev.user?.displayName, blocklist);
    if (!checked.ok && (checked.reason === 'bot' || checked.reason === 'blocklist')) {
      stats.filteredOut++;
      return { ok: false, reason: checked.reason };
    }
    const viewer = checked.ok ? checked.name : null;
    const pack = byId.get(activeId);
    const tpl = pickLine(pack, 'greet');
    const text = tpl.replace(/\{viewer\}/g, viewer ?? 'challenger');
    const res = emitReaction({ event: 'greet', state: 'talk', text, viewer, speak: true });
    if (res.ok) {
      lastGreetAt = t;
      stats.greets++;
    }
    return res;
  }

  function onGame(ev) {
    if (stopped || !flagOn()) return { ok: false, reason: 'off' };
    syncPrefs();
    const t = now();
    flushPendingRotate(t);
    if (!isObj(ev) || typeof ev.event !== 'string') return { ok: false, reason: 'bad-event' };
    let kind = null;
    let st = 'react';
    let gapMs = 0;
    switch (ev.event) {
      case 'kill': kind = 'kill'; st = 'react'; gapMs = minGameGapMs; break;
      case 'multikill':
      case 'multi': kind = 'multi'; st = 'react'; gapMs = minMultiGapMs; break;
      case 'medal':
        if (Number(ev.tier ?? 0) >= 2) { kind = 'multi'; st = 'react'; gapMs = minMultiGapMs; }
        else return { ok: false, reason: 'ignored' };
        break;
      case 'win': kind = 'win'; st = 'react'; gapMs = 0; break;
      case 'loss': kind = 'loss'; st = 'smirk'; gapMs = 0; break;
      case 'mvp': kind = 'mvp'; st = 'smirk'; gapMs = 0; break;
      default: return { ok: false, reason: 'ignored' };
    }
    const matchEnd = kind === 'win' || kind === 'loss';
    if (brake >= 2) {
      stats.calmed++;
      if (matchEnd && rotationMode === 'match') rotate('match');
      return { ok: false, reason: 'brake' };
    }
    const prevAt = lastGameAt.get(kind) ?? -Infinity;
    if (gapMs > 0 && t - prevAt < gapMs) return { ok: false, reason: 'cooldown' };
    const pack = byId.get(activeId);
    const text = pickLine(pack, kind);
    const res = emitReaction({ event: kind, state: st, text, viewer: null, speak: true });
    if (res.ok) {
      lastGameAt.set(kind, t);
      stats.gameReactions++;
    }
    if (matchEnd && rotationMode === 'match') {
      if (res.ok) pendingRotateAt = t + bubbleMs; // rotate after the win/loss bubble finishes
      else rotate('match');
    }
    return res;
  }

  function onBrake(level) {
    const n = Number(level);
    if (Number.isInteger(n) && n >= 0 && n <= 2) {
      brake = n;
      if (brake >= 2) {
        bubble = null;
        releaseHold();
      }
    }
    return brake;
  }

  function tick() {
    if (stopped) return;
    syncPrefs();
    const t = now();
    if (!flagOn()) {
      bubble = null;
      releaseHold();
      return;
    }
    if (bubble && t >= bubble.untilMs) {
      bubble = null;
      releaseHold();
    }
    flushPendingRotate(t);
    if (rotationMode === 'timer' && t - lastRotateAt >= intervalMs) {
      rotate('timer');
    }
  }

  function state() {
    syncPrefs();
    const t = now();
    flushPendingRotate(t);
    const activeBubble = bubble && t < bubble.untilMs ? { ...bubble } : null;
    return {
      activeId,
      rotation: { mode: rotationMode, intervalMs },
      brake,
      state: activeBubble ? activeBubble.state : 'idle',
      bubble: activeBubble,
    };
  }

  function json(canvas = 'h') {
    syncPrefs();
    const cv = String(canvas ?? 'h').toLowerCase() === 'v' ? 'v' : 'h';
    if (!flagOn()) {
      bubble = null;
      releaseHold();
      return { on: false, canvas: cv };
    }
    const t = now();
    flushPendingRotate(t);
    if (rotationMode === 'timer' && t - lastRotateAt >= intervalMs) rotate('timer');
    const activeBubble = bubble && t < bubble.untilMs ? bubble : null;
    const pack = byId.get(activeId);
    // D517 L4: an imported loop the user picked for this pack stands in for all four states; colours from the looks
    let own = null, pal = null;
    try { own = opts.looks?.mascotLoop(pack.id) ?? null; } catch { own = null; }
    try { pal = opts.looks?.mascotPalette(pack.id) ?? null; } catch { pal = null; }
    const ownUrl = own && resolveMascotMediaFile(opts.dataDir, pack.id, own).ok ? `${MASCOT_MEDIA_PATH}${pack.id}/${own}` : null;
    const loops = ownUrl ? Object.fromEntries(MASCOT_STATES.map((st) => [st, ownUrl])) : scanMascotLoops(opts.dataDir, pack);
    const basePal = pack.palette ?? { accent: '--hud-cyan', glow: '--flare', ink: '--ink' };
    const palette = pal ? { ...basePal, ...Object.fromEntries(Object.entries(pal).filter(([k, v]) => (k === 'accent' || k === 'glow') && SAFE_TOKEN_RE.test(v))) } : basePal;
    return {
      on: true,
      canvas: cv,
      brake,
      rotation: { mode: rotationMode, intervalMs },
      active: {
        id: pack.id,
        name: pack.name,
        mood: pack.mood,
        state: activeBubble ? activeBubble.state : 'idle',
        placement: pack.placement[cv],
        palette,
        loops,
      },
      bubble: activeBubble ? {
        seq: activeBubble.seq,
        text: activeBubble.text,
        viewer: activeBubble.viewer,
        event: activeBubble.event,
        atMs: activeBubble.atMs,
        untilMs: activeBubble.untilMs,
      } : null,
    };
  }

  function list() {
    syncPrefs();
    return doc.packs.map((p) => {
      const loops = scanMascotLoops(opts.dataDir, p);
      return {
        id: p.id,
        name: p.name,
        mood: p.mood,
        speakerbotVoice: p.speakerbotVoice,
        loopsAvailable: Object.fromEntries(MASCOT_STATES.map((s) => [s, loops[s] !== null])),
      };
    });
  }

  const si = opts.setTimer ?? ((fn, ms) => { const h = setInterval(fn, ms); h.unref?.(); return h; });
  const ci = opts.clearTimer ?? clearInterval;
  const timer = si(tick, 5_000);

  return {
    select,
    rotate,
    onChat,
    onGame,
    onBrake,
    tick,
    state,
    json,
    list,
    stats: () => ({ ...stats, activeId, rotationMode, intervalMs, brake }),
    stop() {
      if (stopped) return;
      stopped = true;
      try { ci(timer); } catch { /* ignore */ }
      releaseHold();
    },
  };
}
