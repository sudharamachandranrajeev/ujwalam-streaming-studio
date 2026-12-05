// SPDX-License-Identifier: GPL-3.0-or-later
// Stream presets (D486): Settings > Stream > Preset. The presets are data (data/stream/stream-presets.json); a preset sets
// the stream setup's video values and, with sharedH, takes the own size and bitrate off every landscape output so they
// all use the one main H rung. The result goes through the normal save path (settings-routes.mjs saveSetup: the setup
// checks and services/outputs/validate.mjs against data/platforms), never around it. Pure, no I/O except the file read.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STREAM_PRESETS_FILE = path.join(REPO, 'data', 'stream', 'stream-presets.json');
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const VIDEO_KEYS = ['fps', 'output', 'hardware', 'bitrateKbps', 'portraitBitrateKbps', 'quality', 'audioKbps', 'portraitOutput'];
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= 400;

/** The presets of the data file. Throws on a bad file (the page then shows no preset list). */
export function loadStreamPresets(file = STREAM_PRESETS_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(j?.presets) ? j.presets : null;
  if (!list) throw new Error('stream presets: "presets" missing');
  const ids = new Set();
  for (const p of list) {
    const ok = isObj(p) && ID.test(p.id ?? '') && !ids.has(p.id) && text(p.label) && text(p.explain) && text(p.cost) && isObj(p.video) &&
      Object.keys(p.video).every((k) => VIDEO_KEYS.includes(k)) && (p.canvasMode === undefined || p.canvasMode === 'main' || p.canvasMode === 'multi') &&
      (p.sharedH === undefined || typeof p.sharedH === 'boolean') && (p.notes === undefined || (Array.isArray(p.notes) && p.notes.every(text)));
    if (!ok) throw new Error(`stream presets: preset ${JSON.stringify(p?.id ?? null)} is not valid`);
    ids.add(p.id);
  }
  return list;
}

/** What the page shows of a preset: name, what it means, what it costs, notes. */
export const presetView = (p) => ({ id: p.id, label: p.label, explain: p.explain, cost: p.cost, notes: [...(p.notes ?? [])] });

/** The setup with the preset's values: its video values (all of them), its canvas mode, and with sharedH no own size or
 *  bitrate on a landscape output (they share the main H rung). Outputs, names, switches and keys stay as they are. */
export function applyPreset(setup, preset) {
  const outputs = (Array.isArray(setup?.outputs) ? setup.outputs : []).map((o) => {
    if (preset.sharedH === true && o.canvas === 'H' && o.video) { const { video: _own, ...rest } = o; return { ...rest }; }
    return { ...o };
  });
  return { ...setup, ...(preset.canvasMode ? { canvasMode: preset.canvasMode } : {}), video: { ...setup?.video, ...preset.video }, outputs };
}

/** The id of the preset the setup matches now (every value it sets), or null. */
export function presetInUse(setup, presets) {
  for (const p of presets) {
    const same = Object.entries(p.video).every(([k, v]) => setup?.video?.[k] === v) && (!p.canvasMode || setup?.canvasMode === p.canvasMode) &&
      (p.sharedH !== true || (setup?.outputs ?? []).every((o) => o.canvas !== 'H' || !o.video));
    if (same) return p.id;
  }
  return null;
}
