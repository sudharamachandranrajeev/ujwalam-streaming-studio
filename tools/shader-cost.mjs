#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// One-time shader cost check (D488 e, user-approved 2026-12-05). Run by hand, never while live or recording.
//   node tools/shader-cost.mjs                          a built-in demo scene (game + blurred H/V backdrops + a look)
//   node tools/shader-cost.mjs --project <file.json>    the STRUCTURE of a project: its scenes, layer sizes and effects
//   options: --scene <id> (default: the project's active scene), --seconds <n> sample time per run (default 4),
//            --max <n> at most n effect types measured one by one (default 12)
// It refuses to start when tools/live-check.mjs does not say "off air", and checks again before every run: a
// stream or recording that starts meanwhile stops it (its host is shut down, nothing is printed but the reason).
//
// What it does: starts its own headless host (no window, no output, no device, no browser, Below Normal priority,
// a temporary data folder under out/), loads a copy of the scene in which every picture layer (capture, media,
// browser, image, screen, window) is a plain grey colour layer of the same size and place. So the user's footage,
// cameras and overlays are never opened; only the layout and the look and blur filters are kept. Effects that need a
// file other than the built-in looks (data/luts), or a worker (person mask, auto frame, face sticker), are left out
// and listed. Then it measures:
//   - all effects on, all effects off, all effects on again (the spread between the two "on" runs = noise);
//   - each effect type switched off on its own (how much that one type costs).
// Numbers: the host's average frame time (render thread, CPU side; the GPU works asynchronously, so this is an
// approximation) and NVML GPU % (coarse), like app/host/tests/host-fx-bench.test.mjs. A 60 fps frame is 16.7 ms.
// Nothing is changed in the project or the studio; the report goes to the console only.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PICTURE = new Set(['capture', 'media', 'browser', 'image', 'screen', 'window']);
const NEEDS_WORKER = new Set(['personMask', 'autoFrame', 'faceSticker']);
const GREY = '#7f7f7f';

/** An effect that can run without the user's files or a worker (pure). */
function keepEffect(e) {
  if (!e || typeof e.type !== 'string' || NEEDS_WORKER.has(e.type)) return false;
  if (e.file !== undefined) return e.type === 'lut' && e.file?.base === 'luts';
  return true;
}

/**
 * The structure of one scene of a project (pure): picture layers become grey colour layers of the same placements;
 * text, colour and duplicate layers stay; effects that need files or workers are dropped (listed in `dropped`).
 * -> { doc, dropped: [{ layer, type }], types: [effect types kept, most used first] }
 */
export function structureOf(project, { scene: sceneId } = {}) {
  const scenes = Array.isArray(project?.scenes) ? project.scenes : [];
  const sc = scenes.find((s) => s.id === (sceneId ?? project.activeScene)) ?? scenes[0];
  if (!sc) throw new Error('the project has no scene');
  const canvases = (project.canvases ?? []).map((c) => ({ id: c.id, width: c.width, height: c.height, fps: c.fps }));
  const dropped = []; const uses = new Map();
  const layers = (sc.layers ?? []).map((l) => {
    const effects = [];
    for (const e of Array.isArray(l.effects) ? l.effects : []) {
      if (keepEffect(e)) { effects.push(structuredClone(e)); uses.set(e.type, (uses.get(e.type) ?? 0) + 1); } else dropped.push({ layer: l.id, type: e?.type ?? '?' });
    }
    const base = { id: l.id, name: l.name ?? l.id, placements: structuredClone(l.placements ?? {}) };
    if (effects.length) base.effects = effects;
    if (PICTURE.has(l.type)) return { ...base, type: 'color', source: { color: GREY } };
    if (l.type === 'text') return { ...base, type: 'text', source: { text: String(l.source?.text ?? 'Text').slice(0, 2000), ...(l.source?.size ? { size: l.source.size } : {}), ...(l.source?.color ? { color: l.source.color } : {}) } };
    if (l.type === 'duplicate' || l.type === 'color') return { ...base, type: l.type, source: structuredClone(l.source) };
    return { ...base, type: 'color', source: { color: GREY } };
  });
  const doc = {
    version: 1, id: 'shader-cost', name: 'Shader cost', activeScene: sc.id, canvases, devices: [], overlays: [], outputs: [],
    scenes: [{ id: sc.id, name: sc.name ?? sc.id, layers }], audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
  };
  const types = [...uses.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  return { doc, dropped, types };
}

/** The same doc with the effects of `types` removed ('*' = all) (pure). */
export function without(doc, types) {
  const d = structuredClone(doc);
  for (const l of d.scenes[0].layers) {
    if (!l.effects) continue;
    l.effects = types === '*' ? [] : l.effects.filter((e) => !types.includes(e.type));
    if (!l.effects.length) delete l.effects;
  }
  return d;
}

/** The built-in demo: the alpha scene shape (game + blurred H and V backdrops) with a look on the game layers. */
export function demoProject() {
  const px = (c, o) => ({ [c]: { visible: true, ...o } });
  return {
    activeScene: 'main',
    canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }, { id: 'v', width: 1080, height: 1920, fps: 60 }],
    scenes: [{ id: 'main', name: 'Main', layers: [
      { id: 'bd-h', type: 'duplicate', name: 'Backdrop H', source: { layer: 'game' }, effects: [{ type: 'blur', strength: 71 }], placements: px('h', { x: 0, y: 0, width: 1920, height: 1080 }) },
      { id: 'bd-v', type: 'duplicate', name: 'Backdrop V', source: { layer: 'game' }, effects: [{ type: 'blur', strength: 40 }], placements: px('v', { x: 0, y: 0, width: 1080, height: 1920, crop: { left: 656, right: 656 } }) },
      { id: 'game', type: 'capture', name: 'Game', source: {}, effects: [{ type: 'bloom', amount: 0.45, threshold: 0.6, size: 5 }, { type: 'clarity', amount: 0.45, size: 2.5 }, { type: 'vignette', amount: 0.4, size: 0.5, softness: 0.5, color: '#000000' }], placements: px('h', { x: 468, y: 31, width: 1418, height: 978, crop: { left: 177, right: 177 } }) },
      { id: 'game-v', type: 'duplicate', name: 'Game V', source: { layer: 'game' }, effects: [{ type: 'clarity', amount: 0.45, size: 2.5 }], placements: px('v', { x: 0, y: 458, width: 1080, height: 935, crop: { left: 336, right: 336 } }) },
    ] }],
  };
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

/** null when off air, else what tools/live-check.mjs said (live, recording or unknown). */
function onAir() {
  const live = spawnSync(process.execPath, [path.join(REPO, 'tools', 'live-check.mjs')], { encoding: 'utf8', windowsHide: true });
  return live.status === 0 ? null : String(live.stdout || live.stderr).trim() || 'live check failed';
}

async function main() {
  const why = onAir();
  if (why) {
    console.error(`shader-cost: not started: ${why} (run it when the studio is off air)`);
    process.exit(2);
  }
  const seconds = Math.min(30, Math.max(1, Number(arg('--seconds', 4)) || 4));
  const max = Math.min(32, Math.max(0, Number(arg('--max', 12)) || 0));
  const file = arg('--project', null);
  const project = file ? JSON.parse(readFileSync(path.resolve(file), 'utf8')) : demoProject();
  const { doc, dropped, types } = structureOf(project, { scene: arg('--scene', undefined) });
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }

  const { launchHost, stopHost } = await import('../app/host/lib/launch.mjs');
  const { loadIntoHost } = await import('../app/host/lib/project.mjs');
  const out = path.join(REPO, 'out', 'shader-cost');
  mkdirSync(out, { recursive: true });
  const dataDir = mkdtempSync(path.join(out, 'data-'));
  const h = await launchHost({ dataDir, project: path.join(REPO, 'app', 'host', 'projects', 'test-card.project.json') });
  try { os.setPriority(h.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
  const c = h.client;
  const measure = async () => {
    await new Promise((r) => setTimeout(r, 2000));
    const ft = []; const gpu = [];
    for (let t = 0; t < seconds * 1000; t += 250) {
      const s = await c.call('host.status');
      if (Number.isFinite(s?.render?.avgFrameTimeMs)) ft.push(s.render.avgFrameTimeMs);
      if (Number.isFinite(s?.gpuPct)) gpu.push(s.gpuPct);
      await new Promise((r) => setTimeout(r, 250));
    }
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    return { frameMs: avg(ft), gpuPct: avg(gpu) };
  };
  const runs = [];
  let stopped = null;
  const run = async (name, d) => {
    if (stopped) return;
    const live = onAir(); // checked again before every run: a stream that starts meanwhile stops the tool
    if (live) { stopped = live; return; }
    const r = await loadIntoHost(c, d, { bases: { luts: path.join(REPO, 'data', 'luts') }, skipUnavailable: true });
    runs.push({ name, unavailable: r?.unavailable ?? [], ...(await measure()) });
    process.stderr.write(`shader-cost: ${name} done\n`);
  };
  try {
    await run('all effects on', doc);
    await run('all effects off', without(doc, '*'));
    for (const t of types.slice(0, max)) await run(`without ${t}`, without(doc, [t]));
    await run('all effects on (again)', doc);
  } finally {
    await stopHost(h);
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* left under out/ */ }
  }
  if (stopped) {
    console.error(`shader-cost: stopped after ${runs.length} run(s): ${stopped} (the studio went on air)`);
    process.exit(2);
  }
  const f = (v, d = 2) => (v == null ? 'n/a' : v.toFixed(d));
  const on = (runs[0].frameMs + runs.at(-1).frameMs) / 2;
  console.log(`Scene "${doc.scenes[0].name}": ${doc.scenes[0].layers.length} layers, effect types ${types.join(', ') || 'none'}; ${seconds} s per run.`);
  if (dropped.length) console.log(`Left out (need your files or a worker): ${dropped.map((x) => `${x.type} on ${x.layer}`).join(', ')}.`);
  console.log('| run | frame ms | saved vs all on (ms) | GPU % |');
  console.log('|---|---|---|---|');
  for (const r of runs) console.log(`| ${r.name} | ${f(r.frameMs, 3)} | ${r.name.startsWith('all effects on') ? '-' : f(on - r.frameMs, 3)} | ${f(r.gpuPct, 0)} |`);
  console.log(`Noise: the two "all on" runs differ by ${f(Math.abs(runs[0].frameMs - runs.at(-1).frameMs), 3)} ms. A 60 fps frame has 16.7 ms.`);
  const miss = runs.flatMap((r) => r.unavailable);
  if (miss.length) console.log(`Not loaded by the host: ${JSON.stringify(miss).slice(0, 300)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`shader-cost: ${e?.message ?? e}`); process.exit(1); });
}
