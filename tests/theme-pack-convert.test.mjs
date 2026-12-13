// SPDX-License-Identifier: GPL-3.0-or-later
// Theme pack converter (TP1): border classification, measured key, single-thread arguments, clean names. Pure parts
// only; no converter process is started.
import assert from 'node:assert/strict';
import test from 'node:test';
import { borderPixels, checkArgs, classifyBorder, cleanName, convertArgs, drawnShare, visibleSpan } from '../tools/theme-pack-convert.mjs';

test('border classification and the measured key colour', () => {
  assert.deepEqual(classifyBorder(Array(9).fill([17, 184, 30])), { kind: 'green', key: '0x11B81E' });
  assert.equal(classifyBorder(Array(9).fill([250, 10, 245])).kind, 'magenta');
  assert.equal(classifyBorder(Array(9).fill([4, 5, 6])).kind, 'black');
  assert.equal(classifyBorder(Array(9).fill([120, 120, 120])).kind, 'other');
  assert.equal(classifyBorder([]).kind, 'other');
  // a few bright pixels on the border do not move the median
  assert.equal(classifyBorder([...Array(8).fill([17, 184, 30]), [255, 255, 255], [255, 160, 30]]).kind, 'green');
});

test('borderPixels reads the outer ring only', () => {
  const w = 4, h = 3, buf = Buffer.alloc(w * h * 3, 9);
  buf.fill(200, (1 * w + 1) * 3, (1 * w + 3) * 3); // the two inner pixels
  const ring = borderPixels(buf, w, h);
  assert.equal(ring.length, 2 * w + 2 * (h - 2));
  assert.ok(ring.every((p) => p[0] === 9));
});

test('converter arguments: single thread everywhere, alpha for keyed clips, opaque for black', () => {
  const keyed = convertArgs({ input: 'a.mp4', output: 'a.webm', kind: 'green', key: '0x11B81E' });
  assert.equal(keyed[0], '-threads');
  assert.equal(keyed[1], '1');
  assert.equal(keyed.filter((a) => a === '-threads').length, 2);
  assert.equal(keyed[keyed.indexOf('-row-mt') + 1], '0');
  assert.match(keyed[keyed.indexOf('-vf') + 1], /^chromakey=0x11B81E:0\.12:0\.06,despill=type=green.*yuva420p$/);
  const mag = convertArgs({ input: 'a.mp4', output: 'a.webm', kind: 'magenta', key: '0xFF00FF' });
  assert.match(mag[mag.indexOf('-vf') + 1], /despill=type=blue/);
  const black = convertArgs({ input: 'a.mp4', output: 'a.webm', kind: 'black' });
  assert.equal(black[black.indexOf('-vf') + 1], 'format=yuv420p');
});

test('clean names drop the generator hash, size tag and copy number', () => {
  assert.equal(cleanName('Obsidian_panels_closing_transition_01202577_1080p.mp4'), 'obsidian-panels-closing-transition');
  assert.equal(cleanName('Pill_waveform_speaking_slides_left_1c29f515 (1).mp4'), 'pill-waveform-speaking-slides-left');
  assert.equal(cleanName('Animated_amber_header_unfolding_…_e2c4ac9f.mp4'), 'animated-amber-header-unfolding');
  assert.equal(cleanName('___.mp4'), 'clip');
});

test('TP3 check: decoder arguments are single-threaded, keyed clips keep alpha and land on black', () => {
  const k = checkArgs({ file: 'a.webm', blend: 'alpha' });
  assert.equal(k[0], '-threads');
  assert.equal(k[1], '1');
  assert.ok(k.includes('libvpx-vp9'), 'the libvpx decoder keeps the alpha plane');
  assert.match(k[k.indexOf('-vf') + 1], /^format=rgba,premultiply=inplace=1,scale=192:108/);
  const b = checkArgs({ file: 'b.webm', blend: 'screen' });
  assert.ok(!b.includes('libvpx-vp9'));
  assert.match(b[b.indexOf('-vf') + 1], /^scale=192:108:flags=area,format=rgb24$/);
  assert.equal(b.at(-1), 'pipe:1');
});

test('TP3 check: drawn share and the visible span (trim hints)', () => {
  const frame = (lit, n = 10) => Buffer.from(Array.from({ length: n }, (_, i) => (i < lit ? [200, 40, 10] : [5, 5, 5])).flat());
  assert.equal(drawnShare(frame(0)), 0);
  assert.equal(drawnShare(frame(3)), 0.3);
  assert.deepEqual(visibleSpan([0, 0, 0.2, 0.5, 0.1, 0, 0], 10), { first: 200, last: 500 });
  assert.equal(visibleSpan([0, 0.001, 0], 30), null, 'below 1 % counts as nothing drawn');
  assert.deepEqual(visibleSpan([0.5], 30), { first: 0, last: 33 });
});
