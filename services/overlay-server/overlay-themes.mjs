// SPDX-License-Identifier: GPL-3.0-or-later
// Overlay theme packs (theme packs plan 2026-12-13, TP0). Node stdlib only.
//
// data/overlay-themes/<id>.json holds one theme's overlay tokens: the same token names as the brand token set that
// every overlay page reads (../../brand/tokens.css). This module checks each file and turns the set into CSS blocks
// [data-theme="<id>"] { --token: value; }, served by the static server at /_ujwalam/overlay-themes.css. A page that
// sets data-theme to one of these ids picks the theme up; a page that does not keeps the brand theme.
//
// Values are written into a stylesheet, so they are checked strictly: only known token names, and only a value made of
// hex colours, rgb()/rgba(), plain numbers with px or % and commas and spaces (shadow lists). Anything else (a ';', a
// brace, a quote, a slash, url(...), var(...), an expression) refuses the whole file. A refused file is left out and
// named in problems; it never reaches the CSS.

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStatCache } from '../common/stat-cache.mjs';

export const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'overlay-themes');

/** The brand token names an overlay theme may set (the brand token set the pages read). */
export const TOKEN_NAMES = Object.freeze([
  'stage', 'ink', 'ink-shadow', 'dust', 'dust-deep', 'soot', 'steel', 'plate-bone', 'plate-bone-deep',
  'ember', 'ember-deep', 'flare', 'hud-cyan', 'threat', 'bus-yellow', 'brass', 'brass-deep', 'olive', 'glass',
  'chat-name', 'twitch-counter-from', 'twitch-counter-to', 'youtube-counter-from', 'youtube-counter-to',
  'goal-fill', 'goal-fill-deep', 'goal-track', 'platform-twitch', 'platform-youtube', 'platform-kick',
  'platform-discord', 'text-outline', 'threat-glow', 'ember-glow', 'hud-glow',
]);
const TOKEN_SET = new Set(TOKEN_NAMES);

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HEX = '#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})';
const NUM = '-?\\d+(?:\\.\\d+)?';
const RGB = `rgba?\\(\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*(?:,\\s*${NUM}\\s*)?\\)`;
const COLOUR = `(?:${HEX}|${RGB})`;
const LEN = `${NUM}(?:px|%)?`;
const SHADOW = `${LEN}(?:\\s+${LEN}){1,3}\\s+${COLOUR}`;
const VALUE_RE = new RegExp(`^(?:${COLOUR}|${SHADOW}(?:\\s*,\\s*${SHADOW})*)$`, 'i');

/** true when v is a value this module will write into CSS. */
export function validValue(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 160 && VALUE_RE.test(v.trim());
}

/** Problems with one parsed theme file (plain words; [] when it is well formed). */
export function themeProblems(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return ['the file is not a JSON object'];
  const out = [];
  if (typeof t.id !== 'string' || !ID_RE.test(t.id) || t.id.length > 40) out.push('id must be lower-case words joined by "-" (at most 40 characters)');
  if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 40) out.push('name must be 1 to 40 characters');
  if (typeof t.dark !== 'boolean') out.push('dark must be true or false');
  if (!t.tokens || typeof t.tokens !== 'object' || Array.isArray(t.tokens)) return [...out, 'tokens must be an object'];
  for (const [k, v] of Object.entries(t.tokens)) {
    if (!TOKEN_SET.has(k)) out.push(`unknown token "${k.slice(0, 40)}"`);
    else if (!validValue(v)) out.push(`token "${k}" has a value that is not a colour or a shadow list`);
  }
  for (const k of TOKEN_NAMES) if (!(k in t.tokens)) out.push(`token "${k}" is missing`);
  return out;
}

/** Reads every <id>.json in dir. -> { themes: [theme], problems: [{ file, problems }] }. The file name must match the id. */
export function loadOverlayThemes(dir = DEFAULT_DIR, fs = { readdirSync, readFileSync }) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return { themes: [], problems: [] }; }
  const themes = [], problems = [];
  for (const file of names) {
    let t;
    try { t = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { problems.push({ file, problems: ['not valid JSON'] }); continue; }
    const p = themeProblems(t);
    if (!p.length && `${t.id}.json` !== file) p.push(`the file name must be ${t.id}.json`);
    if (p.length) { problems.push({ file, problems: p }); continue; }
    themes.push(t);
  }
  return { themes, problems };
}

/** CSS for the given (already checked) themes, in TOKEN_NAMES order. */
export function overlayThemesCss(themes) {
  const head = '/* Ujwalam overlay theme packs (data/overlay-themes). Generated on request; do not edit. */\n';
  return head + themes.map((t) => {
    const lines = TOKEN_NAMES.filter((k) => validValue(t.tokens[k])).map((k) => `  --${k}: ${t.tokens[k].trim()};`);
    return `[data-theme="${t.id}"] {\n${lines.join('\n')}\n}\n`;
  }).join('');
}

/** The list the studio and the theme engine read: [{ id, name, dark, accent, flag?, keyColour? }]. accent is the theme's
 *  main light (the ember token), used for the palette match; flag names the pack's own feature flag. */
const FLAG_RE = /^theme-pack-[a-z0-9-]{1,40}$/;
export function overlayThemeList(themes) {
  return themes.map((t) => ({
    id: t.id, name: t.name, dark: t.dark, accent: t.tokens.ember,
    ...(typeof t.flag === 'string' && FLAG_RE.test(t.flag) ? { flag: t.flag } : {}),
    ...(typeof t.keyColour === 'string' ? { keyColour: t.keyColour.slice(0, 20) } : {}),
  }));
}

// ---- colour themes from the studio themes (TP4: every existing theme can be picked) ----
export const UI_THEMES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'themes');
const HEX6 = /^#[0-9a-f]{6}$/i;
const rgbOf = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hexOf = (c) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
/** a mixed toward b by t (0..1), sRGB. */
const mix = (a, b, t) => { const x = rgbOf(a), y = rgbOf(b); return hexOf(x.map((v, i) => v + (y[i] - v) * t)); };
const rgba = (h, a) => `rgba(${rgbOf(h).join(', ')}, ${a})`;
const UI_KEYS = ['bg', 'panel', 'field', 'border', 'text', 'muted', 'accent', 'accentHi', 'danger', 'ok', 'disabled'];
/** The platform colours stay the platforms' own in every theme (same as the packs). */
const PLATFORM = { 'platform-twitch': '#9146ff', 'platform-youtube': '#ff0000', 'platform-kick': '#53fc18', 'platform-discord': '#5865f2' };

/** A studio theme's colours (data/themes/<id>.json colors) -> the 35 overlay tokens, or null when a colour is missing
 *  or not #rrggbb. Background, panels and text map one to one; the accent becomes the main light (ember), the
 *  ok colour the cyan tick; the rest are mixes of those, so a colour theme needs no extra data. */
export function uiThemeTokens(c) {
  if (!c || typeof c !== 'object' || UI_KEYS.some((k) => !HEX6.test(c[k] ?? ''))) return null;
  const bg = c.bg.toLowerCase();
  const inkShadow = mix(bg, '#000000', 0.6);
  const emberDeep = mix(c.accent, bg, 0.3);
  return {
    stage: bg, ink: c.text, 'ink-shadow': inkShadow, dust: c.muted, 'dust-deep': c.disabled, soot: c.panel, steel: c.border,
    'plate-bone': c.field, 'plate-bone-deep': mix(c.panel, bg, 0.5), ember: c.accent, 'ember-deep': emberDeep, flare: c.accentHi,
    'hud-cyan': c.ok, threat: c.danger, 'bus-yellow': c.accentHi, brass: mix(c.accent, c.accentHi, 0.5), 'brass-deep': mix(c.accent, bg, 0.55),
    olive: mix(c.ok, bg, 0.6), glass: rgba(c.panel, 0.72), 'chat-name': c.accentHi, 'twitch-counter-from': c.disabled, 'twitch-counter-to': c.ok,
    'youtube-counter-from': emberDeep, 'youtube-counter-to': c.accent, 'goal-fill': c.accent, 'goal-fill-deep': emberDeep, 'goal-track': rgba(bg, 0.6),
    ...PLATFORM, 'text-outline': `0 2px 0 ${inkShadow}, 0 0 6px ${inkShadow}`, 'threat-glow': `0 0 14px ${c.danger}`, 'ember-glow': `0 0 18px ${c.accent}`, 'hud-glow': `0 0 14px ${c.ok}`,
  };
}

/** Every studio theme (data/themes/*.json, theme.schema.json) as an overlay colour theme: { id, name, dark, tokens,
 *  kind: 'colour' }. A file that does not read, or whose colours do not map, is left out (the studio checks those
 *  files itself). */
export function loadUiColourThemes(dir = UI_THEMES_DIR, fs = { readdirSync, readFileSync }) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.endsWith('.schema.json')).sort(); } catch { return []; }
  const out = [];
  for (const file of names) {
    let t;
    try { t = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { continue; }
    if (typeof t?.id !== 'string' || !ID_RE.test(t.id) || `${t.id}.json` !== file || typeof t.name !== 'string') continue;
    const tokens = uiThemeTokens(t.colors);
    if (!tokens || themeProblems({ id: t.id, name: t.name.slice(0, 40), dark: t.dark === true, tokens }).length) continue;
    out.push({ id: t.id, name: t.name.slice(0, 40), dark: t.dark === true, tokens, kind: 'colour' });
  }
  return out;
}

// ---- the themes the stream can show (TP4) ----
export const AUTO_THEME_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'live', 'auto-theme.json');
const MD_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** data/live/auto-theme.json -> { brandThemes: [{ id, name, dark, accent, season? }], ... }; throws in plain words. */
export function loadAutoThemeConfig(file = AUTO_THEME_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const bad = (m) => { throw new Error(`auto-theme: ${m}`); };
  const num = (k, lo, hi) => { const v = j[k]; if (typeof v !== 'number' || !(v >= lo && v <= hi)) bad(`${k} must be ${lo}..${hi}`); return v; };
  if (!Array.isArray(j.brandThemes)) bad('brandThemes must be a list');
  const brandThemes = j.brandThemes.map((b, i) => {
    if (typeof b?.id !== 'string' || !ID_RE.test(b.id) || typeof b.name !== 'string' || !b.name.trim() || typeof b.dark !== 'boolean' || !HEX6.test(b.accent ?? '')) bad(`brandThemes[${i}]`);
    if (b.season !== undefined && !(MD_RE.test(b.season?.from ?? '') && MD_RE.test(b.season?.to ?? ''))) bad(`brandThemes[${i}].season must be { from: "MM-DD", to: "MM-DD" }`);
    return Object.freeze({ id: b.id, name: b.name.slice(0, 40), dark: b.dark, accent: b.accent.toLowerCase(), ...(b.season ? { season: Object.freeze({ from: b.season.from, to: b.season.to }) } : {}) });
  });
  return Object.freeze({ version: String(j.version ?? ''), status: String(j.status ?? ''), minGapMinutes: num('minGapMinutes', 0, 240), noRepeatLast: num('noRepeatLast', 0, 10),
    paletteStaleSec: num('paletteStaleSec', 5, 600), brandThemes: Object.freeze(brandThemes) });
}

/** The themes the stream can show, one list for the studio picker, the theme engine and the CSS:
 *  packs (data/overlay-themes) first, then the brand themes (built into brand/tokens.css), then the studio colour
 *  themes. An id is used once: a pack wins over a colour theme of the same id.
 *  -> { list: [{ id, name, dark, accent, kind: 'pack'|'brand'|'colour', flag?, keyColour?, season? }], css, problems } */
export function liveThemes({ packDir = DEFAULT_DIR, uiDir = UI_THEMES_DIR, cfg = null } = {}) {
  // Cached by the two folders, the brand config and every theme file's name, size and change time: the CSS is asked
  // for by every overlay page, so the files are read and checked again only when one of them changed.
  const key = `${packDir}|${uiDir}`;
  const sig = `${dirSignature(packDir)}|${dirSignature(uiDir)}`;
  let hit = LIVE_CACHE.get(key);
  if (!hit || hit.sig !== sig || hit.cfg !== cfg) {
    hit = { sig, cfg, value: buildLiveThemes(packDir, uiDir, cfg) };
    LIVE_CACHE.set(key, hit);
    if (LIVE_CACHE.size > 8) LIVE_CACHE.delete(LIVE_CACHE.keys().next().value);
  }
  const v = hit.value;
  return { list: v.list.map((t) => ({ ...t })), css: v.css, problems: v.problems.slice() };
}
const LIVE_CACHE = new Map(); // `${packDir}|${uiDir}` -> { sig, cfg, value }
/** name:size:mtime of every .json file in dir (sorted), '' when the folder does not read. */
export function dirSignature(dir) {
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return ''; }
  return names.map((n) => {
    try { const st = statSync(path.join(dir, n)); return `${n}:${st.size}:${st.mtimeMs}`; } catch { return `${n}:-`; }
  }).join('/');
}
function buildLiveThemes(packDir, uiDir, cfg) {
  const packs = loadOverlayThemes(packDir);
  const brand = cfg?.brandThemes ?? [];
  const seen = new Set();
  const take = (id) => (seen.has(id) ? false : (seen.add(id), true));
  const packRows = overlayThemeList(packs.themes).filter((t) => take(t.id)).map((t) => ({ ...t, kind: 'pack' }));
  const brandRows = brand.filter((b) => take(b.id)).map((b) => ({ ...b, kind: 'brand' }));
  const colour = loadUiColourThemes(uiDir).filter((t) => take(t.id));
  const list = [...packRows, ...brandRows, ...colour.map((t) => ({ id: t.id, name: t.name, dark: t.dark, accent: t.tokens.ember, kind: 'colour' }))];
  const generated = [...packs.themes.filter((t) => packRows.some((r) => r.id === t.id)), ...colour];
  return { list, css: overlayThemesCss(generated), problems: packs.problems };
}

// ---- the live overlay theme (TP4 wiring) ----
// One owner writes it: the studio UI server (the user's pick, Keep this theme, Shuffle now and the automatic picks,
// services/studio-ui/auto-theme.mjs) into <dataDir>/live/overlay-theme.json. The overlay server only reads it and
// serves it at /_ujwalam/theme.json; every page follows it (relay/theme-follow.js) and a page opened with ?theme=
// keeps its own. null = the page's brand theme.
export const THEME_LIVE_FILE = path.join('live', 'overlay-theme.json');
const PICK_SOURCES = ['manual', 'auto'];
const EMPTY = Object.freeze({ theme: null, source: 'manual', at: 0, rev: 0, locked: false });

/** <dataDir>/live/overlay-theme.json, checked: { theme: id | null, source, at, rev, locked }. Missing or bad: EMPTY. */
export function readThemeLive(dataDir, fs = { readFileSync }) {
  if (typeof dataDir !== 'string' || !dataDir) return { ...EMPTY };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, THEME_LIVE_FILE), 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ...EMPTY };
    return {
      theme: typeof j.theme === 'string' && ID_RE.test(j.theme) && j.theme.length <= 40 ? j.theme : null,
      source: PICK_SOURCES.includes(j.source) ? j.source : 'manual',
      at: Number.isSafeInteger(j.at) && j.at >= 0 ? j.at : 0,
      rev: Number.isSafeInteger(j.rev) && j.rev >= 0 ? j.rev : 0,
      locked: j.locked === true,
    };
  } catch { return { ...EMPTY }; }
}

function writeThemeLive(dataDir, v) {
  const file = path.join(dataDir, THEME_LIVE_FILE);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(v)}\n`);
  renameSync(tmp, file);
}

/** Which overlay theme the pages show now. opts: { dataDir? (no dataDir: kept in memory only, for tests), list?: () =>
 *  [{ id }] (the ids set() accepts), now? }. set() takes only a listed id (or null), so a page never receives an
 *  unknown name. json() is what the pages read. */
export function createThemeState({ dataDir = null, list = () => liveThemes().list, now = Date.now } = {}) {
  let mem = { ...EMPTY };
  const cache = createStatCache();
  const file = typeof dataDir === 'string' && dataDir ? path.join(dataDir, THEME_LIVE_FILE) : null;
  const read = () => (file ? cache(file, () => readThemeLive(dataDir)) : mem);
  const write = (v) => { if (file) writeThemeLive(dataDir, v); else mem = v; };
  return {
    current: () => read().theme,
    locked: () => read().locked,
    state: () => ({ ...read() }),
    // touch: a pick of the theme already on air still counts as a change time (at), so the gap starts again (no rev
    // bump: the colours did not change).
    set(id, { source: s = 'manual', touch = false } = {}) {
      if (!PICK_SOURCES.includes(s)) return { ok: false, reason: 'bad-source' };
      if (id !== null && !list().some((t) => t.id === id)) return { ok: false, reason: 'unknown-theme' };
      const cur = file ? readThemeLive(dataDir) : mem;
      if (id === cur.theme) {
        if (touch === true) write({ ...cur, source: s, at: now() });
        return { ok: true, changed: false, theme: cur.theme };
      }
      write({ ...cur, theme: id, source: s, at: now(), rev: cur.rev + 1 });
      return { ok: true, changed: true, theme: id };
    },
    lock(on) {
      if (typeof on !== 'boolean') return { ok: false, reason: 'bad-params' };
      const cur = file ? readThemeLive(dataDir) : mem;
      if (cur.locked !== on) write({ ...cur, locked: on });
      return { ok: true, locked: on };
    },
    json: () => { const v = read(); return { theme: v.theme, source: v.source, at: v.at, rev: v.rev }; },
  };
}
