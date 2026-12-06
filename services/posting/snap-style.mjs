// SPDX-License-Identifier: GPL-3.0-or-later
// D490: the new kill snap style (user 2026-12-05): from the V save, one random filter, one 3D element and one modern
// text style per snap. Node stdlib only; the render stays on the CPU (no GPU filter, no hardware encoder).
//   loadSnapText(file)                    -> data/posting/snap-text.json (checked)
//   loadElementLibrary(dirs, opts)         -> { dir, elements } from the first folder with a manifest.json (local, rendered
//                                            offline by tools/snap-elements.mjs); only existing files within the flash limit
//   varsFromRow(row, profile, text)        -> { kills?, killWord?, medal?, streak?, weapon?, brand? } (whitelisted labels only)
//   fillTemplate(tpl, vars)                -> the filled hook, or null when a placeholder has no value
//   createSnapPicker({ style, text, seed }) -> { pick({ vars, elements }) -> { filter, element, textStyle, hook, cta } }
//   recipeFilters(recipeId, params)        -> { still, motion } CPU ffmpeg filters (still: once on the frame; motion: per frame)
//   hookLayers(style, hook, band, safe)    -> drawtext layers (pure; their boxes are checked against the safe zone in tests)
//   styledSnapArgs({ ... })                -> the ffmpeg argv of one styled snap
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SNAP_TEXT_FILE = path.join(REPO, 'data', 'posting', 'snap-text.json');
export const LOCAL_ELEMENTS_DIR = path.join(REPO, 'data', 'posting', 'local', 'snap-elements');
export const FRAME = Object.freeze({ width: 1080, height: 1920 });
export const RECIPES = Object.freeze(['glow', 'chroma-split', 'grain', 'punch-zoom']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const HEX = /^#[0-9A-Fa-f]{6}$/;
const PH = /\{(kills|killWord|medal|streak|weapon|brand)\}/g;

// ---------------------------------------------------------------- data

export function loadSnapText(file = SNAP_TEXT_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const okStyle = (s) => isPlain(s) && /^[a-z0-9-]+$/.test(s.id) && s.weight > 0 && typeof s.font === 'string' && /^data\/fonts\/[A-Za-z0-9-]+\.ttf$/.test(s.font)
    && Number.isFinite(s.size) && s.size >= 40 && s.size <= 220 && HEX.test(s.colour) && s.charWidth > 0.2 && s.charWidth < 1 && ['pop', 'slide-up', 'words'].includes(s.anim);
  if (!Array.isArray(j.hooks) || !j.hooks.length || !j.hooks.every((h) => typeof h.text === 'string' && h.text.length <= 40 && Array.isArray(h.needs) && h.weight > 0
    && [...h.text.matchAll(PH)].every((m) => h.needs.includes(m[1])) && !/\{(?!kills|killWord|medal|streak|weapon|brand)/.test(h.text))) throw new Error('snap-text.json hooks are not valid');
  if (!Array.isArray(j.styles) || !j.styles.length || !j.styles.every(okStyle)) throw new Error('snap-text.json styles are not valid');
  if (!Array.isArray(j.cta) || !j.cta.length || !j.cta.every((c) => typeof c === 'string' && c.length <= 40) || !isPlain(j.bands?.top) || !isPlain(j.bands?.lower)) throw new Error('snap-text.json cta or bands are not valid');
  // D492: the call-to-action of a snap rendered after the stream (the 3D snaps): never "live now"
  if (j.ctaAfter !== undefined && !(Array.isArray(j.ctaAfter) && j.ctaAfter.length && j.ctaAfter.every((c) => typeof c === 'string' && c.length <= 40 && !/\blive\b/i.test(c)))) throw new Error('snap-text.json ctaAfter is not valid');
  return j;
}

/** The element library: the first dir holding manifest.json. Elements over the flash limit or without their file are left out. */
export function loadElementLibrary(dirs, { maxFlashesPerSecond = 3 } = {}) {
  for (const dir of dirs) {
    const f = path.join(dir, 'manifest.json');
    if (!existsSync(f)) continue;
    let m; try { m = JSON.parse(readFileSync(f, 'utf8')); } catch { continue; }
    const elements = (Array.isArray(m?.elements) ? m.elements : []).filter((e) => isPlain(e) && typeof e.id === 'string' && /^[a-z0-9-]+$/.test(e.id)
      && typeof e.file === 'string' && /^[a-z0-9-]+\.webm$/.test(e.file) && existsSync(path.join(dir, e.file)) && isPlain(e.place)
      && Number.isFinite(e.flash?.peakFlashesPerSecond) && e.flash.peakFlashesPerSecond <= maxFlashesPerSecond);
    return { dir, elements };
  }
  return { dir: null, elements: [] };
}

const clean = (s, n = 24) => String(s ?? '').replace(/[\u0000-\u001f\u007f{}]/g, '').trim().slice(0, n);

/** Snap values from a save row: only labels the data whitelists or its patterns match (never free text). */
export function varsFromRow(row, profile, text) {
  const L = text.labels ?? {};
  const v = {};
  const multi = new Set(L.multi ?? []); const streakMedals = new Set(L.streak ?? []);
  const mp = L.multiPattern ? new RegExp(L.multiPattern) : null; const sp = L.streakPattern ? new RegExp(L.streakPattern) : null;
  for (const raw of Array.isArray(row?.labels) ? row.labels : []) {
    if (typeof raw !== 'string' || raw.length > 40) continue;
    const lab = raw.trim();
    if (multi.has(lab)) { v.killWord ??= lab.toUpperCase(); v.medal ??= lab.toUpperCase(); if (L.kills?.[lab]) v.kills ??= String(L.kills[lab]); continue; }
    if (streakMedals.has(lab)) { v.medal ??= lab.toUpperCase(); continue; }
    const m = mp?.exec(lab);
    if (m) { const n = m[1] ?? m[2]; v.kills = m[2] ? `${n}+` : n; v.killWord ??= lab.toUpperCase(); continue; }
    const s = sp?.exec(lab);
    if (s) v.streak = s[1];
  }
  if (typeof row?.weapon === 'string' && /^[A-Za-z0-9 .-]{2,16}$/.test(row.weapon)) v.weapon = row.weapon.toUpperCase();
  const brand = clean(profile?.brand?.wordmark);
  if (brand) v.brand = brand.toUpperCase();
  return v;
}
/** What a snap has, for element needs: multi (2+ kills or a multi medal), streak (a streak or a streak medal). */
export const hasNeeds = (vars) => ({ multi: !!(vars.kills || vars.killWord), streak: !!vars.streak || (!!vars.medal && !vars.killWord) });

export function fillTemplate(tpl, vars) {
  let missing = false;
  const out = String(tpl).replace(PH, (_, k) => { const x = vars?.[k]; if (x === undefined || x === null || x === '') { missing = true; return ''; } return String(x); });
  return missing || /[{}]/.test(out) ? null : out.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- picking

/** Weighted pick that never repeats the last n picks of `history` while another choice exists (same rule as guards createPool). */
export function pickNoRepeat(items, history, n, rng) {
  if (!items.length) return null;
  const recent = new Set(n ? history.slice(-n) : []);
  let pool = items.filter((i) => !recent.has(i.id));
  if (!pool.length) pool = items.length > 1 ? items.filter((i) => i.id !== history[history.length - 1]) : items;
  const total = pool.reduce((s, i) => s + i.weight, 0);
  let r = rng() * total; let chosen = pool[pool.length - 1];
  for (const i of pool) { r -= i.weight; if (r < 0) { chosen = i; break; } }
  history.push(chosen.id);
  if (history.length > 64) history.splice(0, history.length - 64);
  return chosen;
}

export function createSnapPicker({ style, text, rng }) {
  const hist = { filters: [], elements: [], text: [], hooks: [], cta: [] };
  const nr = style.noRepeatLast ?? {};
  return {
    history: () => JSON.parse(JSON.stringify(hist)),
    /** elements: library elements (already within the flash limit). -> { filter, element|null, textStyle, hook, cta } */
    pick({ vars = {}, elements = [] } = {}) {
      const filter = pickNoRepeat(style.filters, hist.filters, nr.filters ?? 2, rng);
      const have = hasNeeds(vars);
      const ok = elements.filter((e) => (e.needs ?? []).every((k) => have[k]) && (!e.brand || vars.brand) && (!style.lightOnly || e.place.h <= 480)
        && (e.flash?.peakFlashesPerSecond ?? Infinity) <= (style.maxFlashesPerSecond ?? 3));
      const element = pickNoRepeat(ok.map((e) => ({ ...e, weight: (style.themes?.[e.theme] ?? 1) })), hist.elements, nr.elements ?? 3, rng);
      const textStyle = pickNoRepeat(text.styles, hist.text, nr.text ?? 2, rng);
      const hooks = text.hooks.map((h, i) => ({ id: `h${i}`, weight: h.weight, text: fillTemplate(h.text, vars) })).filter((h) => h.text && h.text.length <= 24);
      const hook = pickNoRepeat(hooks, hist.hooks, text.noRepeatLast ?? 3, rng)?.text ?? null;
      const cta = pickNoRepeat(text.cta.map((c, i) => ({ id: `c${i}`, weight: 1, text: c })), hist.cta, 1, rng).text;
      return { filter, element, textStyle, hook, cta };
    },
  };
}

// ---------------------------------------------------------------- filters

const n3 = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0)).toFixed(3);
/** A cheap CPU recipe as ffmpeg filters: still = once on the held frame (before it is cloned), motion = per output frame.
 *  No recipe changes brightness over time (flash-safe): glow and chroma split are static, grain is low and even, the
 *  punch zoom moves the picture only. */
export function recipeFilters(id, p = {}) {
  if (id === 'glow') return { still: `split[gl0][gl1];[gl1]scale=iw/4:ih/4,gblur=sigma=${n3(p.sigma ?? 7, 1, 30)},scale=1080:1920[gl2];[gl0][gl2]blend=all_mode=screen:all_opacity=${n3(p.opacity ?? 0.35, 0, 0.6)}`, motion: '' };
  if (id === 'chroma-split') { const s = Math.round(Math.min(12, Math.max(1, p.shift ?? 5))); return { still: `rgbashift=rh=-${s}:bh=${s}`, motion: '' }; }
  if (id === 'grain') return { still: '', motion: `noise=c0s=${Math.round(Math.min(20, Math.max(1, p.strength ?? 10)))}:c0f=t` };
  if (id === 'punch-zoom') {
    const from = n3(p.from ?? 1.14, 1.01, 1.3); const sec = n3(p.sec ?? 0.3, 0.1, 1);
    return { still: '', motion: `zoompan=z='if(lt(in_time,${sec}),${from}-(${from}-1)*in_time/${sec},1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30` };
  }
  return { still: '', motion: '' };
}

// ---------------------------------------------------------------- text

const col = (hex, a = 1) => `0x${hex.slice(1)}@${Math.min(1, Math.max(0, a)).toFixed(2)}`;
/** Extra px a style draws round the glyphs: { side (each side), x (extrude right), y (top + bottom incl. extrude down) }. */
export function styleExtra(style) {
  const halo = Math.max(0, ...(style.halo ?? []).map((x) => x.width));
  const side = Math.max(style.stroke?.width ?? 0, halo, style.box?.pad ?? 0);
  const ex = style.extrude ? { x: style.extrude.layers * style.extrude.dx, y: style.extrude.layers * style.extrude.dy } : { x: 0, y: 0 };
  return { side, x: ex.x, y: 2 * side + ex.y };
}
/** Font size that fits `chars` (estimated glyph width charWidth x size) and the style's extras in the safe width. */
export const fitSize = (style, chars, safe) => {
  const e = styleExtra(style);
  return Math.max(40, Math.min(style.size, Math.floor((FRAME.width - safe.left - safe.right - 2 * e.side - e.x - 24) / Math.max(1, chars * style.charWidth))));
};

/**
 * The drawtext layers of one hook: [{ text, font, size, colour, x, y, w, h, start, anim, stroke?, box?, alpha? }].
 * x/y/w/h: the layer's box estimate on the 1080x1920 frame (for the safe-zone check); start: when it appears (s).
 */
export function hookLayers(style, hook, bandName, bands, safe, delay = 0.15) {
  const band = bands[bandName];
  const words = String(hook).split(' ').filter(Boolean);
  let lines;
  if (style.anim === 'words') lines = words.map((w, i) => ({ text: w, start: delay + i * (style.wordGapSec ?? 0.16), accent: i === words.length - 1 }));
  else if (style.split === 'last-word' && words.length > 1) lines = [{ text: words.slice(0, -1).join(' '), start: delay, lead: true }, { text: words[words.length - 1], start: delay + 0.08, accent: true }];
  else lines = [{ text: words.join(' '), start: delay }];
  const sizes = lines.map((l) => (l.lead ? Math.round(fitSize(style, l.text.length, safe) * 0.62) : fitSize(style, l.text.length, safe)));
  const e = styleExtra(style);
  const lh = (s) => Math.round(s * 1.18) + e.y;
  const total = sizes.reduce((a, s) => a + lh(s), 0);
  const k = total > band.maxHeight ? band.maxHeight / total : 1; // too tall for the band: shrink every line
  const out = []; let y = band.y;
  lines.forEach((l, i) => {
    let size = Math.max(36, Math.floor(sizes[i] * k));
    while (size > 36 && y + lh(size) > band.y + band.maxHeight) size -= 2;
    const w = Math.round(l.text.length * style.charWidth * size) + 2 * e.side + e.x;
    // the drawn glyph line sits e.side below the box top (the stroke, halo or block pad above it)
    out.push({ text: l.text, font: style.font, size, colour: l.accent && style.accent ? style.accent : style.colour, x: Math.round((FRAME.width - w) / 2), y, w, h: lh(size), ty: y + e.side, th: Math.round(size * 1.18), start: l.start, anim: style.anim === 'words' ? 'pop' : style.anim,
      stroke: style.stroke, box: style.box, extrude: style.extrude, halo: style.halo });
    y += lh(size);
  });
  return out;
}

/** Rect inside the frame minus the story UI bands? */
export const insideSafe = (r, safe) => r.x >= safe.left && r.x + r.w <= FRAME.width - safe.right && r.y >= safe.top && r.y + r.h <= FRAME.height - safe.bottom;

const fq = (p) => `'${String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, '')}'`;

/** drawtext filters of layers; textFile(i) -> the path of layer i's text file (written by the caller). */
export function drawtextChain(layers, textFile, repo = REPO) {
  const parts = [];
  layers.forEach((L, i) => {
    const font = fq(path.join(repo, L.font));
    const t0 = L.start.toFixed(2);
    const en = `enable='gte(t,${t0})'`;
    const size = L.anim === 'pop' ? `fontsize='if(lt(t-${t0},0.22),${L.size}*(1.3-1.364*(t-${t0})),${L.size})'` : `fontsize=${L.size}`;
    const ty = L.ty ?? L.y; const th = L.th ?? L.h;
    const y = (dy) => (L.anim === 'slide-up' ? `y='${ty + dy}+(${th}-text_h)/2+90*pow(max(0,1-(t-${t0})/0.25),3)'` : `y=${ty + dy}+(${th}-text_h)/2`);
    const x = (dx) => `x=(w-text_w)/2${dx ? `+${dx}` : ''}`;
    const alpha = L.anim === 'slide-up' ? `:alpha='min(1,max(0,(t-${t0})/0.2))'` : '';
    const base = `drawtext=fontfile=${font}:textfile=${fq(textFile(i))}:${size}:${en}${alpha}`;
    for (const h of L.halo ?? []) parts.push(`${base}:${x(0)}:${y(0)}:fontcolor=${col(L.colour, 0)}:borderw=${h.width}:bordercolor=${col(h.colour, h.alpha)}`);
    // 3D bevel: the same text stacked down-right in the side colour, the face on top
    if (L.extrude) for (let k = L.extrude.layers; k >= 1; k--) parts.push(`${base}:${x(k * L.extrude.dx)}:${y(k * L.extrude.dy)}:fontcolor=${col(L.extrude.colour)}`);
    const box = L.box ? `:box=1:boxcolor=${col(L.box.colour, L.box.alpha)}:boxborderw=${L.box.pad}` : '';
    const stroke = L.stroke ? `:borderw=${L.stroke.width}:bordercolor=${col(L.stroke.colour)}` : '';
    parts.push(`${base}:${x(0)}:${y(0)}:fontcolor=${col(L.colour)}${stroke}${box}`);
  });
  return parts.join(',');
}

/** The call-to-action layer (small, fixed, bottom of the safe band). */
export function ctaLayer(text, cs, start = 0.4) {
  const pad = cs.box?.pad ?? 0;
  const h = Math.round(cs.size * 1.2) + 2 * pad;
  const w = Math.round(text.length * cs.size * 0.5) + 2 * pad;
  return { text, font: cs.font, size: cs.size, colour: cs.colour, x: Math.round((FRAME.width - w) / 2), y: cs.y, w, h, ty: cs.y + pad, th: Math.round(cs.size * 1.2), start, anim: 'slide-up', box: cs.box };
}

// ---------------------------------------------------------------- argv

/**
 * argv of one styled snap. video = the V save; back = seconds before its end where the kill is; look = the look's CPU
 * filters ('' for none); recipe = recipeFilters(); element = { file (absolute), place, hold } or null; layers +
 * textFile(i) = the text; encoder = the probed CPU H.264 encoder (never a GPU one).
 */
export function styledSnapArgs({ video, out, mode, seconds, back, look = '', recipe = { still: '', motion: '' }, element = null, elementDelay = 0.1, layers = [], textFile, threads, encoderArgs, repo = REPO }) {
  const s = Math.max(3, Math.min(5, seconds));
  const fit = 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920';
  const still = [fit, look, recipe.still].filter(Boolean).join(',');
  const g = [];
  const args = ['-y', '-v', 'error'];
  if (mode === 'clip') {
    const from = Math.max(s, Number(back) + s / 2);
    args.push('-sseof', `-${from.toFixed(2)}`, '-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo');
    g.push(`[0:v]${still},fps=30${recipe.motion ? `,${recipe.motion}` : ''}[b0]`);
  } else {
    const from = Math.max(0.2, Number(back) || 0.2);
    args.push('-sseof', `-${from.toFixed(2)}`, '-i', video, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo');
    g.push(`[0:v]trim=end_frame=1,setpts=PTS-STARTPTS,${still},tpad=stop_mode=clone:stop_duration=${s},fps=30${recipe.motion ? `,${recipe.motion}` : ''}[b0]`);
  }
  let last = 'b0';
  if (element) {
    args.push('-c:v', 'libvpx-vp9', '-i', element.file);
    const hold = element.hold ? `,tpad=stop_mode=clone:stop_duration=${s}` : '';
    g.push(`[2:v]setpts=PTS-STARTPTS+${elementDelay.toFixed(2)}/TB${hold},format=yuva420p[el]`);
    g.push(`[b0][el]overlay=x=${element.place.x}:y=${element.place.y}:eof_action=pass:format=auto[b1]`);
    last = 'b1';
  }
  const txt = layers.length ? drawtextChain(layers, textFile, repo) : '';
  g.push(`[${last}]${txt || 'null'},format=yuv420p[v]`);
  const audio = mode === 'clip' ? ['-map', '0:a:0?'] : ['-map', '1:a:0'];
  return [...args, '-t', String(s), '-filter_complex', g.join(';'), '-map', '[v]', ...audio, '-threads', String(threads), '-filter_threads', '1', '-filter_complex_threads', '1',
    '-r', '30', ...encoderArgs, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', out];
}
