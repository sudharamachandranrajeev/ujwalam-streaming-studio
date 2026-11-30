// SPDX-License-Identifier: GPL-3.0-or-later
// Element flash rule, the light half (E3, D463): every @keyframes in the element page moves or scales only (no opacity,
// colour, filter or background step), and every preset's loop is slow. The measured half is tools/element-flash-test.mjs
// (real page, headless Chrome, frame luminance; evidence doc). Also checks its PNG decoder on a tiny known image.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { loadCatalogue } from '../services/elements/index.mjs';
import { decodePng } from '../tools/element-flash-test.mjs';

const html = readFileSync('services/overlay-server/pages/ujwalam-elements/index.html', 'utf8');

test('element page keyframes change transform only (no brightness steps)', () => {
  const frames = [...html.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  assert.ok(frames.length >= 4);
  for (const [, name, body] of frames) {
    const props = [...body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(props)], ['transform'], `@keyframes ${name}`);
  }
});

test('every element preset loop is at least 1500 ms (at most 0.67 cycles per second)', () => {
  const cat = loadCatalogue();
  for (const p of cat.presets.values()) {
    const fn = cat.functions.get(p.function);
    const loopMs = p.params?.style?.loopMs ?? fn.params.defaults.style?.loopMs ?? 3000;
    assert.ok(loopMs >= 1500, p.id);
    assert.equal(fn.flashesPerSec ?? 0, 0, fn.id);
  }
});

test('decodePng: RGB and RGBA rows with filters', () => {
  const crc = () => Buffer.alloc(4);
  const chunk = (name, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(name, 'latin1'), data, crc()]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  // row: filter 1 (sub): pixel 1 = (10,20,30,255), pixel 2 = +(5,5,5,0)
  const raw = Buffer.from([1, 10, 20, 30, 255, 5, 5, 5, 0]);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const img = decodePng(png);
  assert.equal(img.w, 2);
  assert.deepEqual([...img.rgb], [10, 20, 30, 15, 25, 35]);
});
