// SPDX-License-Identifier: GPL-3.0-or-later
// Draws one transition preview loop off the UI server's main thread (D517 L1; services/looks/transition-render.mjs), so
// the studio's requests never wait on it. workerData: { spec, canvas, lumaFile|null, outDir }. Writes frame-NN.png.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { decodePng, renderLoop } from './transition-render.mjs';

const { spec, canvas, lumaFile, outDir } = workerData;
try {
  const luma = lumaFile ? decodePng(readFileSync(lumaFile)) : null;
  renderLoop(spec, { canvas, luma }).forEach((png, i) => writeFileSync(path.join(outDir, `frame-${String(i + 1).padStart(2, '0')}.png`), png));
  parentPort.postMessage({ ok: true });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message ?? e).slice(0, 200) });
}
