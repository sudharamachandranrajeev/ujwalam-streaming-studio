// SPDX-License-Identifier: GPL-3.0-or-later
// D490: the new kill snap style. Seeded random pick with no repeat, element needs and the flash limit, every text
// layer inside the story safe zone, template fill from whitelisted labels only, the style switch, a CPU-only argv,
// and one real CPU ffmpeg render whose flashes are measured (skipped without ffmpeg).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createSnapPicker, ctaLayer, fillTemplate, hookLayers, insideSafe, loadElementLibrary, loadSnapText, recipeFilters, styledSnapArgs, varsFromRow, RECIPES } from '../services/posting/snap-style.mjs';
import { loadKillSnapsConfig, lookFilter, LOOKS_DIR } from '../services/posting/kill-snaps.mjs';
import { createStoryPoster, h264Args, loadStoriesConfig, probeCpuEncoder, runFfmpeg, isSwitch } from '../services/posting/stories.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { analyseVideo } from '../tools/fx-test.mjs';
import { brandValues, recipeText } from '../tools/snap-elements.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const root = () => process.env.UJWALAM_DATA_ROOT || tmpdir();
const dir = () => mkdtempSync(path.join(root(), 'ujw-snapstyle-'));
const cfg = loadKillSnapsConfig();
const st = cfg.style;
const text = loadSnapText();
const recipes = JSON.parse(readFileSync(path.join(REPO, 'data', 'posting', 'snap-elements.json'), 'utf8'));
const el = (id, o = {}) => ({ id, theme: 'game', file: `${id}.webm`, slot: 'centre', place: { x: 0, y: 420, w: 1080, h: 1080 }, needs: [], flash: { peakFlashesPerSecond: 0 }, ...o });
const LIB = [el('a'), el('b'), el('c'), el('d'), el('s', { needs: ['streak'], slot: 'top', place: { x: 0, y: 440, w: 1080, h: 420 } }), el('m', { needs: ['multi'] }),
  el('brand', { theme: 'streamer', brand: true }), el('hot', { flash: { peakFlashesPerSecond: 3.5 } })];
const haveFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;

describe('data', () => {
  test('kill-snaps.json style: on, 3 flashes/s, every filter look exists, recipes known, safe zone set', () => {
    assert.equal(st.enabled, true); assert.equal(st.maxFlashesPerSecond, 3);
    for (const f of st.filters) {
      if (f.look) assert.ok(existsSync(path.join(LOOKS_DIR, `${f.look}.json`)), f.id);
      if (f.recipe) assert.ok(RECIPES.includes(f.recipe), f.id);
      assert.ok(f.look || f.recipe, f.id);
    }
    for (const k of ['top', 'bottom', 'left', 'right']) assert.ok(st.safe[k] > 0, k);
  });
  test('snap-text.json: every style font is shipped; no hook is longer than 40 characters', () => {
    for (const s of text.styles) assert.ok(existsSync(path.join(REPO, s.font)), s.font);
    assert.ok(existsSync(path.join(REPO, text.ctaStyle.font)));
    for (const h of text.hooks) assert.ok(h.text.length <= 40, h.text);
  });
  test('snap-elements.json: committed recipes hold placeholders only for the streamer theme', () => {
    for (const r of recipes.elements) if (r.brand) assert.match(r.text, /^\{(brand|initials)\}$/, r.id);
  });
  test('brand values come from the profile only; no profile gives no brand element', () => {
    assert.deepEqual(brandValues({ brand: { wordmark: 'Alpha Bravo' } }), { brand: 'ALPHA BRAVO', initials: 'AB' });
    assert.deepEqual(brandValues({ brand: { wordmark: 'Zed' } }), { brand: 'ZED', initials: 'ZE' });
    assert.equal(brandValues({}), null);
    const r = recipes.elements.find((x) => x.id === 'brand-emblem');
    assert.equal(recipeText(r, null), null); assert.equal(recipeText(r, brandValues({ brand: { wordmark: 'Alpha Bravo' } })), 'AB');
  });
});

describe('random pick', () => {
  const vars = { kills: '3', killWord: 'TRIPLE KILL', medal: 'TRIPLE KILL' };
  test('same seed, same picks; never a repeat of the last N filters, elements and text styles', () => {
    const mk = () => createSnapPicker({ style: st, text, rng: mulberry32(st.seed) });
    const a = mk(); const b = mk();
    const seqA = Array.from({ length: 40 }, () => a.pick({ vars, elements: LIB }));
    const seqB = Array.from({ length: 40 }, () => b.pick({ vars, elements: LIB }));
    const ids = (s) => s.map((p) => [p.filter.id, p.element?.id, p.textStyle.id, p.hook, p.cta].join('|'));
    assert.deepEqual(ids(seqA), ids(seqB));
    const noRep = (list, n) => { for (let i = 0; i < list.length; i++) for (let k = 1; k <= n && i - k >= 0; k++) assert.notEqual(list[i], list[i - k], `${list[i]} at ${i}`); };
    noRep(seqA.map((p) => p.filter.id), st.noRepeatLast.filters);
    noRep(seqA.map((p) => p.element.id), st.noRepeatLast.elements);
    noRep(seqA.map((p) => p.textStyle.id), st.noRepeatLast.text);
    assert.ok(new Set(seqA.map((p) => p.filter.id)).size >= 8, 'filters vary');
  });
  test('element needs, the brand and the flash limit: an element over 3 flashes/s is never picked', () => {
    const p = createSnapPicker({ style: st, text, rng: mulberry32(7) });
    const seen = new Set();
    for (let i = 0; i < 200; i++) seen.add(p.pick({ vars, elements: LIB }).element.id);
    assert.ok(!seen.has('hot')); assert.ok(!seen.has('s'), 'streak element without a streak'); assert.ok(!seen.has('brand'), 'brand element without a brand');
    assert.ok(seen.has('m'));
    const q = createSnapPicker({ style: st, text, rng: mulberry32(7) });
    const seen2 = new Set();
    for (let i = 0; i < 200; i++) seen2.add(q.pick({ vars: { streak: '5', brand: 'XX' }, elements: LIB }).element.id);
    assert.ok(seen2.has('s') && seen2.has('brand') && !seen2.has('m') && !seen2.has('hot'));
  });
  test('the light-only switch keeps only small elements; no library gives no element', () => {
    const p = createSnapPicker({ style: { ...st, lightOnly: true }, text, rng: mulberry32(3) });
    for (let i = 0; i < 30; i++) assert.ok(p.pick({ vars: { streak: '5' }, elements: LIB }).element.place.h <= 480);
    assert.equal(createSnapPicker({ style: st, text, rng: mulberry32(1) }).pick({ vars, elements: [] }).element, null);
  });
  test('loadElementLibrary leaves out elements over the flash limit and missing files', () => {
    const d = dir();
    writeFileSync(path.join(d, 'ok.webm'), 'x'); writeFileSync(path.join(d, 'hot.webm'), 'x');
    writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ elements: [el('ok'), el('hot', { flash: { peakFlashesPerSecond: 4 } }), el('gone'), el('../x')] }));
    const lib = loadElementLibrary([path.join(d, 'none'), d]);
    assert.equal(lib.dir, d); assert.deepEqual(lib.elements.map((e) => e.id), ['ok']);
    assert.deepEqual(loadElementLibrary([path.join(d, 'none')]), { dir: null, elements: [] });
  });
});

describe('text', () => {
  test('fillTemplate fills known values and gives null when one is missing', () => {
    assert.equal(fillTemplate('{kills} DOWN', { kills: '3' }), '3 DOWN');
    assert.equal(fillTemplate('{streak} STREAK', { kills: '3' }), null);
    assert.equal(fillTemplate('{weapon} DIFF', {}), null);
    assert.equal(fillTemplate('TOO CLEAN', {}), 'TOO CLEAN');
  });
  test('varsFromRow reads only whitelisted labels and patterns, never free text', () => {
    const v = varsFromRow({ labels: ['SomePlayer99', 'Triple Kill', 'On a 5 killstreak', 'gg ez {brand}', 'x'.repeat(60)] }, { brand: { wordmark: 'Brandx' } }, text);
    assert.deepEqual(v, { killWord: 'TRIPLE KILL', medal: 'TRIPLE KILL', kills: '3', streak: '5', brand: 'BRANDX' });
    assert.deepEqual(varsFromRow({ labels: ['5+ MULTI-KILL'] }, {}, text), { kills: '5+', killWord: '5+ MULTI-KILL' });
    assert.deepEqual(varsFromRow({ labels: ['Merciless'], weapon: 'bad;weapon' }, {}, text), { medal: 'MERCILESS' });
    assert.deepEqual(varsFromRow({}, {}, text), {});
  });
  test('the picked hook never holds an unfilled placeholder or chat text', () => {
    const p = createSnapPicker({ style: st, text, rng: mulberry32(11) });
    for (let i = 0; i < 60; i++) { const h = p.pick({ vars: {}, elements: [] }).hook; assert.ok(h && !/[{}]/.test(h), h); }
  });
  test('every style x band x hook (longest values) and every call-to-action line stays inside the story safe zone', () => {
    const worst = { kills: '5+', killWord: '5+ MULTI-KILL', medal: 'ULTIMATE TERMINATOR', streak: '25', weapon: 'XXXXXXXXXXXXXXXX', brand: 'WWWWWWWWWWWWWWWWWWWWWWWW' };
    let n = 0;
    for (const s of text.styles) for (const band of ['top', 'lower']) for (const h of text.hooks) {
      const hook = fillTemplate(h.text, worst);
      if (!hook || hook.length > 24) continue; // the picker drops hooks over 24 characters
      for (const L of hookLayers(s, hook, band, text.bands, st.safe)) { assert.ok(insideSafe(L, st.safe), `${s.id} ${band} "${hook}" ${JSON.stringify([L.x, L.y, L.w, L.h])}`); n++; }
    }
    for (const c of text.cta) assert.ok(insideSafe(ctaLayer(c, text.ctaStyle), st.safe), c);
    assert.ok(n > 100);
  });
  test('every element recipe sits inside the safe top and bottom bands', () => {
    for (const r of recipes.elements) assert.ok(r.place.y >= st.safe.top && r.place.y + r.height <= 1920 - st.safe.bottom, r.id);
  });
});

describe('render', () => {
  test('styledSnapArgs: CPU only, the VP9 decoder named for the element, text from files, 3-5 s', () => {
    const layers = hookLayers(text.styles[0], 'TOO CLEAN', 'top', text.bands, st.safe);
    const a = styledSnapArgs({ video: 'in.mp4', out: 'o.mp4', mode: 'still', seconds: 9, back: 2, look: 'unsharp', recipe: recipeFilters('punch-zoom'),
      element: { file: 'e.webm', place: { x: 0, y: 420 }, hold: false }, layers, textFile: (i) => `t${i}.txt`, threads: 2, encoderArgs: h264Args('libopenh264') });
    const s = a.join(' ');
    assert.doesNotMatch(s, /nvenc|cuda|qsv|amf|opencl|vulkan|hwupload|d3d11/i);
    assert.deepEqual(a.slice(a.indexOf('e.webm') - 3, a.indexOf('e.webm')), ['-c:v', 'libvpx-vp9', '-i']);
    assert.equal(a[a.indexOf('-t') + 1], '5');
    assert.match(s, /textfile='t0\.txt'/); assert.doesNotMatch(s, /text='/);
  });
  test('recipes: CPU filters only, no time-varying brightness', () => {
    for (const id of RECIPES) {
      const r = recipeFilters(id, st.recipes?.[id]);
      const f = `${r.still},${r.motion}`;
      assert.doesNotMatch(f, /cuda|opencl|vulkan|hwupload|eq=|curves|fade|lutyuv/i, id);
    }
  });
  test('the style switch is a real switch, on by default, and listed in the summary', () => {
    assert.ok(isSwitch('kill-snap-style')); assert.ok(!isSwitch('kill-snap-styles'));
    const p = createStoryPoster({ dataDir: dir(), storiesCfg: loadStoriesConfig() });
    assert.equal(p.gate.switchOn('kill-snap-style'), true);
    assert.equal(p.summary().kinds['kill-snap-style'], true);
    assert.equal(p.gate.setSwitch('kill-snap-style', false), true);
    assert.equal(p.summary().kinds['kill-snap-style'], false);
  });
  test('a real styled snap (glow + bevel text + CTA): renders on the CPU, 1080x1920, at most 3 flashes/s', { skip: !haveFfmpeg && 'no ffmpeg' }, async () => {
    const d = dir(); const src = path.join(d, 'in.mp4'); const out = path.join(d, 'out.mp4');
    const encoder = await probeCpuEncoder('ffmpeg', cfg.cpuEncoders);
    assert.ok(encoder);
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', encoder, '-threads', '2', '-shortest', src], { windowsHide: true }).status, 0);
    const look = lookFilter(JSON.parse(readFileSync(path.join(LOOKS_DIR, 'night-neon.json'), 'utf8')));
    const style = text.styles.find((s) => s.id === 'bevel-3d');
    const layers = [...hookLayers(style, '3 IN SECONDS', 'top', text.bands, st.safe), ctaLayer(text.cta[0], text.ctaStyle)];
    mkdirSync(d, { recursive: true });
    layers.forEach((L, i) => writeFileSync(path.join(d, `t${i}.txt`), L.text));
    const args = styledSnapArgs({ video: src, out, mode: 'still', seconds: 4, back: 2, look, recipe: recipeFilters('glow', st.recipes?.glow), layers, textFile: (i) => path.join(d, `t${i}.txt`), threads: 2, encoderArgs: h264Args(encoder) });
    assert.equal(await runFfmpeg('ffmpeg', args, 90000), true);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out], { windowsHide: true, encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), '1080,1920');
    const fl = await analyseVideo(out, { sample: { width: 108, height: 192 }, fps: 30 });
    assert.ok(fl.peakFlashesPerSecond <= 3, String(fl.peakFlashesPerSecond));
  });
});
