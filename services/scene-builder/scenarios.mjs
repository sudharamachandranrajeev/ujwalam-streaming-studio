// SPDX-License-Identifier: GPL-3.0-or-later
// Scenario scenes (D390): "gameplay, lobby, screen share, starting soon, BRB, ending" as data
// (data/scene-templates/<id>.json, schema data/schemas/scene-template.schema.json). A template gives the slot boxes of
// the H scene and of the V scene explicitly; this adapter turns each canvas into the scene builder's reference-read
// shape (confidence 1: the user chose the scenario) and lets buildPackage (SB3) link the slots to the user's own
// sources, with placeholders where nothing matches. The result is one scene package with an H and a V preset, applied
// by the existing importer: a NEW scene, existing scenes, layers, devices and settings unchanged.
//
//   listTemplates(dir?)                         -> templates, in card order
//   templatePreview(template)                   -> { id, label, description, needsScreen, preview: { h: [{ role, box }], v: [...] } }
//   buildScenario(template, project, { rules, bind, text, now }) -> scene package
//     bind.screen: see sources.mjs (a layer id, or { create: { type, source, content? } } for a picked window / screen).
//     text: replaces the message on a holding screen (graphics slot), up to 80 characters.
// A graphics slot may name one of Ujwalam's own overlay pages instead of the message panel (page: {overlay, query},
// D495 Mission scenes): a backdrop that may cover the whole canvas and sits under the other slots; over: true draws it
// above the game slot (a look over the gameplay), still under the camera and chat.
// MV2 (D516): role brand shows the project's own wordmark layer (a duplicate, its own shape). park: left|right|top|bottom
// puts a slot's layer just outside that canvas edge (the Move plugin slides it in or out). Scene packs
// (data/scene-templates/packs/<id>/: pack.json + one template per scene with pack: <id>) are added together by one
// button: listPacks, packPreview, buildPack (here) and planScenePack (services/project/scene-package.mjs). Pack
// templates are never listed as single cards (listTemplates reads only the top folder).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPackage, loadBuildRules } from './build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TEMPLATES_DIR = path.join(REPO, 'data', 'scene-templates');
const ROLES = ['game', 'camera', 'chat', 'alerts', 'screen', 'graphics', 'brand'];
const PARKS = ['left', 'right', 'top', 'bottom'];
const SHARE_RE = /^[a-z][a-z0-9-]{0,23}$/;
const ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const PAGE_RE = /^ujwalam-[a-z0-9-]{1,40}\/[a-z0-9-]{1,40}\.html$/;
const PAGE_QUERY_RE = /^[a-z0-9]{1,16}=[a-z0-9-]{1,24}(&[a-z0-9]{1,16}=[a-z0-9-]{1,24}){0,3}$/;
const DEFAULT_SIZE = { h: { width: 1920, height: 1080 }, v: { width: 1080, height: 1920 } };

/** Problems with a template's shape (plain words; [] when usable). The JSON schema is the full check (tests). */
export function templateProblems(t) {
  const p = [];
  if (!t || typeof t !== 'object') return ['template must be an object'];
  if (typeof t.id !== 'string' || !ID_RE.test(t.id)) p.push('id must be a short lowercase id');
  for (const k of ['label', 'description', 'sceneName']) if (typeof t[k] !== 'string' || !t[k].trim()) p.push(`${k} must be text`);
  for (const c of ['h', 'v']) {
    const slots = t.slots?.[c];
    if (!Array.isArray(slots) || !slots.length) { p.push(`slots.${c} must list at least one slot`); continue; }
    const seen = new Set();
    for (const s of slots) {
      const b = s?.box;
      if (!ROLES.includes(s?.role)) { p.push(`${c}: unknown role "${s?.role}"`); continue; }
      if (!b || ['x', 'y', 'w', 'h'].some((k) => typeof b[k] !== 'number' || b[k] < 0 || b[k] > 1) || b.x + b.w > 1 + 1e-9 || b.y + b.h > 1 + 1e-9) p.push(`${c}: the ${s.role} box must sit inside the canvas`);
      if (s.text !== undefined && (s.role !== 'graphics' || typeof s.text !== 'string' || !s.text || s.text.length > 80)) p.push(`${c}: text is for a graphics slot, 1 to 80 characters`);
      if (s.page !== undefined && (s.role !== 'graphics' || !PAGE_RE.test(s.page?.overlay ?? '') || (s.page.query !== undefined && !PAGE_QUERY_RE.test(s.page.query)) || (s.page.over !== undefined && typeof s.page.over !== 'boolean'))) p.push(`${c}: page is for a graphics slot: an own overlay page (ujwalam-*/name.html) and a short query`);
      if (s.park !== undefined && !PARKS.includes(s.park)) p.push(`${c}: park must be left, right, top or bottom`);
      if (s.share !== undefined && (s.role !== 'graphics' || typeof s.share !== 'string' || !SHARE_RE.test(s.share))) p.push(`${c}: share is for a graphics slot: a short lowercase name`);
      if (s.role !== 'graphics') { if (seen.has(s.role)) p.push(`${c}: more than one ${s.role} slot`); seen.add(s.role); }
      else if (s.share !== undefined) { if (seen.has(`share:${s.share}`)) p.push(`${c}: more than one graphics slot shares "${s.share}"`); seen.add(`share:${s.share}`); }
    }
  }
  if (t.pack !== undefined && (typeof t.pack !== 'string' || !ID_RE.test(t.pack))) p.push('pack must be a short lowercase id');
  return p;
}

export function listTemplates(dir = TEMPLATES_DIR) {
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const t = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
    const bad = templateProblems(t);
    if (bad.length) throw new Error(`scene template ${f}: ${bad[0]}`);
    out.push(t);
  }
  return out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function templatePreview(t) {
  const pick = (slots) => slots.map((s) => ({ role: s.role, box: { ...s.box } }));
  return { id: t.id, label: t.label, description: t.description, needsScreen: t.needsScreen === true, preview: { h: pick(t.slots.h), v: pick(t.slots.v) } };
}

/** The reference-read shape for one canvas of a template (what buildPackage reads). */
export function templateRead(t, canvas, size = DEFAULT_SIZE[canvas], text = null) {
  return {
    schemaVersion: 1,
    tool: 'scene-builder/reference-read',
    reference: { name: t.id, kind: 'image', width: size.width, height: size.height, rotation: 0, durationS: null, frameTimesS: [0], analysisWidth: size.width, analysisHeight: size.height },
    canvas: canvas.toUpperCase(),
    detector: { rulesVersion: t.version, model: null },
    style: { cornerRadius: { class: 'medium' }, glow: { used: false } },
    slots: t.slots[canvas].map((s) => ({
      role: s.role, box: { ...s.box }, confidence: 1, evidence: [`scenario template ${t.id}`], source: 'rules',
      ...(s.role === 'graphics' && (text ?? s.text) ? { text: String(text ?? s.text).slice(0, 80) } : {}),
      ...(s.role === 'graphics' && s.page ? { page: { ...s.page } } : {}),
    })),
    notes: [],
  };
}

export function buildScenario(t, project, { rules = loadBuildRules(), bind = {}, text = null, now = new Date() } = {}) {
  const bad = templateProblems(t);
  if (bad.length) throw new Error(`not a usable scene template: ${bad[0]}`);
  if (text !== null && (typeof text !== 'string' || !text.trim() || text.length > 80)) throw new Error('the message must be 1 to 80 characters');
  const sizes = Object.fromEntries(project.canvases.map((c) => [c.id, { width: c.width, height: c.height }]));
  const presets = [], placeholders = [], notCarried = [], warnings = new Set();
  const bindings = { links: {}, roles: {} };
  let first = null;
  for (const canvas of ['h', 'v']) {
    if (!sizes[canvas]) { warnings.add(`the project has no ${canvas.toUpperCase()} canvas; no ${canvas.toUpperCase()} scene is built`); continue; }
    // each canvas is built from its own read, so its boxes are the template's, never derived by the H <-> V rule;
    // only the preset of that canvas is kept (the other one the builder derives is dropped)
    const pkg = buildPackage(templateRead(t, canvas, sizes[canvas], text), project, { rules, bind, now });
    first ??= pkg;
    presets.push(pkg.presets.find((p) => p.params.canvas === canvas));
    placeholders.push(...pkg.placeholders.filter((p) => p.canvas === canvas));
    notCarried.push(...pkg.notCarried.filter((n) => n.canvas === canvas));
    Object.assign(bindings.links, pkg.bindings.links);
    Object.assign(bindings.roles, pkg.bindings.roles);
    for (const w of pkg.warnings) if (!/has no game slot/.test(w)) warnings.add(w);
  }
  if (!first) throw new Error('the project has no H or V canvas');
  // MV2 (D516): a parked slot waits just outside its canvas edge (its box gives the size and the lane)
  for (const p of presets) {
    const keys = slotKeys(t, p.params.canvas, rules);
    for (const l of p.params.layers) {
      const park = keys.get(l.key)?.park;
      if (park) l.rect = parkedRect(l.rect, park, rules.park?.gap ?? 0.01);
    }
  }
  const digest = createHash('sha256').update(JSON.stringify({ t, presets, bind, text })).digest('hex').slice(0, 10);
  const id = `sc-${t.id}-${digest}`;
  const name = t.sceneName;
  return {
    ...first,
    id,
    name,
    created: now.toISOString(),
    builder: { tool: 'scene-builder/scenario', version: first.builder.version, rulesVersion: rules.version, template: t.id, templateVersion: t.version },
    reference: { name: t.id, kind: 'image', canvas: 'H', width: DEFAULT_SIZE.h.width, height: DEFAULT_SIZE.h.height },
    bindings,
    presets: presets.map((p) => ({ ...p, id: `${id}-${p.params.canvas}`, name: `${name} (${p.params.canvas.toUpperCase()})`, params: { ...p.params, sceneName: name } })),
    placeholders,
    notCarried,
    warnings: [...warnings],
  };
}

const r4 = (v) => Math.round(v * 1e4) / 1e4;

/** The template slot behind each layer key the builder makes on one canvas: a role's own key (game, camera, chat,
 *  alerts, screen, brand), graphics-<n> in the builder's order (largest first, the template order between equals). */
export function slotKeys(t, canvas, rules = loadBuildRules()) {
  const out = new Map();
  const slots = t.slots[canvas] ?? [];
  for (const s of slots) if (s.role !== 'graphics') out.set(s.role, s);
  const area = (s) => s.box.w * s.box.h;
  slots.filter((s) => s.role === 'graphics').sort((a, b) => area(b) - area(a)).slice(0, rules.maxGraphics).forEach((s, i) => out.set(`graphics-${i + 1}`, s));
  return out;
}
/** The share name of a slot in a pack: its role, or a graphics slot's share name (null without one). */
export const shareOf = (s) => (s.role === 'graphics' ? s.share ?? null : s.role);

/** A rect (canvas fractions) moved just outside the canvas on one side; its size stays. */
export function parkedRect(r, side, gap = 0.01) {
  const out = { ...r };
  if (side === 'right') out.x = r4(1 + gap);
  if (side === 'left') out.x = r4(-r.w - gap);
  if (side === 'bottom') out.y = r4(1 + gap);
  if (side === 'top') out.y = r4(-r.h - gap);
  return out;
}

// ---- MV2 (D516): scene packs (data/scene-templates/packs/<id>/pack.json + one template per scene, pack: <id>) ----
export const PACKS_DIR = path.join(TEMPLATES_DIR, 'packs');

/** Problems with a pack and its templates (plain words; [] when usable). The JSON schemas are the full check (tests). */
export function packProblems(pk, templates) {
  const p = [];
  if (!pk || typeof pk !== 'object') return ['pack must be an object'];
  if (typeof pk.id !== 'string' || !ID_RE.test(pk.id)) p.push('id must be a short lowercase id');
  for (const k of ['label', 'description']) if (typeof pk[k] !== 'string' || !pk[k].trim()) p.push(`${k} must be text`);
  if (!Array.isArray(pk.scenes) || pk.scenes.length < 2 || new Set(pk.scenes).size !== pk.scenes.length) p.push('scenes must list two or more different templates');
  if (!Array.isArray(pk.shared) || !pk.shared.length || pk.shared.some((s) => typeof s !== 'string' || !SHARE_RE.test(s))) p.push('shared must list the shared slots');
  if (p.length) return p;
  for (const id of pk.scenes) {
    const t = templates.find((x) => x.id === id);
    if (!t) { p.push(`scene ${id}: no template file`); continue; }
    const bad = templateProblems(t);
    if (bad.length) { p.push(`scene ${id}: ${bad[0]}`); continue; }
    if (t.pack !== pk.id) p.push(`scene ${id}: pack must be "${pk.id}"`);
    for (const c of ['h', 'v']) {
      const names = t.slots[c].map(shareOf);
      for (const s of pk.shared) if (!names.includes(s)) p.push(`scene ${id} ${c}: no ${s} slot (every scene holds every shared slot)`);
      for (const n of names) if (!pk.shared.includes(n)) p.push(`scene ${id} ${c}: the slot ${n ?? 'graphics without a share name'} is not shared`);
    }
  }
  return p;
}

/** Every pack under dir: [{ ...pack, templates: [template, in scene order] }], sorted by id. A bad pack throws. */
export function listPacks(dir = PACKS_DIR) {
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
  const out = [];
  for (const name of names) {
    const folder = path.join(dir, name);
    const pk = JSON.parse(readFileSync(path.join(folder, 'pack.json'), 'utf8'));
    const templates = readdirSync(folder).filter((f) => f.endsWith('.json') && f !== 'pack.json').sort().map((f) => JSON.parse(readFileSync(path.join(folder, f), 'utf8')));
    const bad = packProblems(pk, templates);
    if (!bad.length && pk.id !== name) bad.push(`id must be the folder name "${name}"`);
    if (bad.length) throw new Error(`scene pack ${name}: ${bad[0]}`);
    out.push({ ...pk, templates: pk.scenes.map((id) => templates.find((t) => t.id === id)) });
  }
  return out;
}

export function packPreview(pk) {
  return { id: pk.id, label: pk.label, description: pk.description, plugin: pk.plugin ?? null, scenes: pk.templates.map((t) => ({ ...templatePreview(t), sceneName: t.sceneName })) };
}

/** The pack's scenes as scene packages (one per template, built like a scenario) plus, per package, the share name of
 *  each layer key ({ 'h:game': 'game', 'h:graphics-1': 'bar-top', ... }). services/project/scene-package.mjs
 *  planScenePack adds them and makes the other scenes show the first scene's layers. */
export function buildPack(pk, project, { rules = loadBuildRules(), now = new Date() } = {}) {
  const bad = packProblems(pk, pk.templates ?? []);
  if (bad.length) throw new Error(`not a usable scene pack: ${bad[0]}`);
  return {
    id: pk.id,
    version: pk.version,
    scenes: pk.templates.map((t) => {
      const pkg = buildScenario(t, project, { rules, now });
      const share = {};
      for (const c of ['h', 'v']) for (const [key, s] of slotKeys(t, c, rules)) share[`${c}:${key}`] = shareOf(s);
      // a shared graphics layer is named after its share name ("Bar top"), not "Look 1": the layer list reads plainly
      for (const p of pkg.presets) {
        for (const l of p.params.layers) {
          const sh = share[`${p.params.canvas}:${l.key}`];
          if (l.slot?.role === 'graphics' && sh) l.name = `${sh[0].toUpperCase()}${sh.slice(1).replace(/-/g, ' ')}`;
        }
      }
      return { template: t.id, pkg, share };
    }),
  };
}
