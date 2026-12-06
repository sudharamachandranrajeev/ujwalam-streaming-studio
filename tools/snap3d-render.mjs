#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// D492: render 3D kill snaps from one save through the product code (services/posting/snap3d/snap3d.mjs), for evidence
// and tuning. Off air only: run `node tools/live-check.mjs` first (Blender uses the GPU). Writes <out>/<style>.mp4 and
// <style>.json (times, flashes, encoder, calm). Read-only on the save and the project.
//   node tools/snap3d-render.mjs --h <H save> [--v <V save>] --anchor-back <s before the file end> --project <project.json>
//        --out <folder> [--styles A,B,C,D] [--labels "4X MULTI-KILL|..."] [--hook "LINE 1|LINE 2"] [--seed 492]
//        [--ffmpeg <path>] [--blender <path>] [--data-dir <studio data folder>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKillSnapsConfig } from '../services/posting/kill-snaps.mjs';
import { loadSnapText } from '../services/posting/snap-style.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { findBlender, modelsDirFor, regionsFromProject, renderSnap3d, snapTexts, STYLE_IDS } from '../services/posting/snap3d/snap3d.mjs';

async function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i > -1 ? argv[i + 1] : d; };
  const h = arg('h'); const v = arg('v', null); const project = arg('project'); const out = arg('out');
  const back = Number(arg('anchor-back'));
  if (!h || !project || !out || !Number.isFinite(back)) { console.error('usage: snap3d-render --h <file> [--v <file>] --anchor-back <s> --project <project.json> --out <folder> [--styles A,B,C,D]'); return 2; }
  // D499: the downloaded copy sits next to the studio's data folder: --data-dir, else UJWALAM_DATA_ROOT
  const blender = arg('blender', null) ?? findBlender({ modelsDir: modelsDirFor({ dataDir: arg('data-dir', process.env.UJWALAM_DATA_ROOT ?? null) }) });
  if (!blender) { console.error('snap3d-render: no Blender 5+ found'); return 2; }
  const cfg = loadKillSnapsConfig().snap3d; const text = loadSnapText();
  const reg = regionsFromProject(JSON.parse(readFileSync(project, 'utf8')));
  const face = reg.faces.find((f) => (f.canvas === 'v' ? !!v : true));
  if (!reg.game || !face) { console.error('snap3d-render: the project has no gameplay or camera layer'); return 2; }
  const row = { anchorBack: back, labels: String(arg('labels', '')).split('|').filter(Boolean) };
  const seed = Number(arg('seed', cfg.seed));
  const history = { hooks: [], cta: [] }; const rng = mulberry32(seed);
  mkdirSync(out, { recursive: true });
  let code = 0;
  for (const style of String(arg('styles', STYLE_IDS.join(','))).split(',').map((s) => s.trim().toUpperCase())) {
    const texts = snapTexts({ row, profile: {}, text, history, rng });
    if (arg('hook', null)) { const [a, b] = arg('hook').split('|'); texts.label = a; texts.label2 = b || null; } // --hook "LINE 1|LINE 2": the same words again when tuning
    const file = path.join(out, `${style}.mp4`);
    const r = await renderSnap3d({ blender, ffmpeg: arg('ffmpeg', 'ffmpeg'), row, style, seed, texts, work: path.join(out, `work-${style}`), out: file,
      game: { file: h, rect: reg.game.rect, canvasSize: reg.game.canvasSize }, face: { file: face.canvas === 'v' ? v : h, rect: face.rect, canvasSize: face.canvasSize },
      encoders: cfg.encoders, maxFlashesPerSecond: cfg.maxFlashesPerSecond, samples: cfg.samples, log: (l) => console.log(l) });
    const res = { ...r, face: face.canvas, label: texts.label, label2: texts.label2, cta: texts.cta };
    writeFileSync(path.join(out, `${style}.json`), `${JSON.stringify(res, null, 1)}\n`);
    console.log(JSON.stringify({ style, ok: r.ok, calm: r.calm, flashes: r.flash?.peakFlashesPerSecond, encoder: r.encoder, totalMs: r.ms?.total }));
    if (!r.ok) code = 1;
  }
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
