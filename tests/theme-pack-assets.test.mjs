// SPDX-License-Identifier: GPL-3.0-or-later
// Theme pack clips (D523 TP3 clips): the committed bindings, the resolver that joins them with the local pack (missing
// parts fall back to the shared look with a plain note, never a throw), the trims, the live pack state, the overlay
// routes, the element and ambient pages' checks, the stinger hand-off to the studio and the converter's pure helpers.
// Fake packs in temp folders (a few bytes per "clip"); fake clocks; no media, no ffmpeg, no wall-clock asserts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { BINDINGS_DIR, ELEMENT_KINDS, ENTER_MAX_MS, EXIT_MAX_MS, SCENE_TEMPLATES_DIR, bindingProblems, createPackState, listBindings, loadBinding,
  packRootFor, resolvePack, sceneShowsPicture, trimOf } from '../services/themes/theme-pack-assets.mjs';
import { THEME_PACK_CLIP_PATH, THEME_PACK_JSON_PATH, createStaticServer } from '../services/overlay-server/static.mjs';
import { RETRY_MS, createPackStinger, placeStinger } from '../services/studio-ui/theme-pack-stinger.mjs';
import { createAutoTheme } from '../services/studio-ui/auto-theme.mjs';
import { pickTransition } from '../services/studio-ui/transition-pick.mjs';
import { loadAutoThemeConfig } from '../services/overlay-server/overlay-themes.mjs';
import { alphaStats, marksOf, opaqueSpan, stingerArgs, alphaArgs } from '../tools/theme-pack-convert.mjs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer, TRANSITIONS_FLAG } from '../services/studio-ui/server.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ujw-tp-'));
const load = (rel, name) => { const ctx = { URLSearchParams }; vm.createContext(ctx); vm.runInContext(readFileSync(rel, 'utf8'), ctx); return ctx[name]; };

// A fake local pack: one file per clip (its id as bytes), a manifest with flash pass, visible spans and variants.
function fakePack(root, theme, { clips, drop = [], badSha = [] }) {
  const dir = path.join(root, theme);
  mkdirSync(dir, { recursive: true });
  const rec = (file) => { const b = Buffer.from(file); if (!drop.includes(file)) writeFileSync(path.join(dir, file), b); return { file, sha256: badSha.includes(file) ? '0'.repeat(64) : sha(b) }; };
  const out = clips.map((c) => {
    // the record's own sha256 is the source video's (as the converter writes it), never the made file's
    const r = { id: c.id, blend: c.blend ?? 'alpha', durationMs: 4000, fps: 24, ...rec(`${c.id}.webm`), sha256: sha(`source ${c.id}`), flash: { peak: 1, pass: c.pass !== false }, visibleMs: { first: 100, last: 3900 } };
    if (c.marks) r.marks = c.marks;
    if (c.box) r.box = c.box;
    r.variants = {};
    if (r.blend === 'screen') r.variants.alpha = rec(`${c.id}.alpha.webm`);
    // a made stinger as the converter writes it: the measured cut point, whether it is fully covered there, its flash check
    const sv = (file, o = {}) => { const x = { ...rec(file), pointMs: c.stinger, opaqueAtPoint: true, flash: { pass: true }, ...o }; if (o.pointMs === null) delete x.pointMs; return x; };
    if (c.stinger) { r.variants.stingerH = sv(`${c.id}.stinger-h.webm`, c.h); if (c.v !== false) r.variants.stingerV = sv(`${c.id}.stinger-v.webm`, c.vOver); }
    return r;
  });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ theme, version: 1, clips: out }));
  return dir;
}
function binding(dir, theme, over = {}) {
  const b = { version: 1, theme, elements: { 'lower-third': { clip: 'plate', role: 'backplate' }, 'mvp-crown': { clip: 'crown', role: 'accent', enterMs: 400 } },
    stingers: [{ clip: 'sting', inMs: 0, outMs: 1000, fadeInMs: 200, fadeOutMs: 300, pointMs: 600, v: 'crop' }],
    ambient: [{ clip: 'embers', opacity: 0.6 }], ambientScenes: ['brb'], sounds: {}, ...over };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${theme}.json`), JSON.stringify(b));
  return b;
}
const CLIPS = [{ id: 'plate', box: [0.1, 0.2, 0.8, 0.5], marks: { fullFromMs: 700, fullToMs: 3000 } }, { id: 'crown', blend: 'screen' }, { id: 'sting', blend: 'screen', stinger: 610 }, { id: 'embers', blend: 'screen' }];

describe('committed bindings', () => {
  test('each pack binding is well formed, names clip ids only and only known element kinds', () => {
    const ids = listBindings();
    assert.deepEqual(ids, ['geiger-bunker', 'solar-obsidian']);
    for (const id of ids) {
      const raw = JSON.parse(readFileSync(path.join(BINDINGS_DIR, `${id}.json`), 'utf8'));
      assert.deepEqual(bindingProblems(raw), [], id);
      assert.ok(loadBinding(id).binding, id);
      for (const k of Object.keys(raw.elements)) assert.ok(ELEMENT_KINDS.includes(k), k);
      assert.doesNotMatch(JSON.stringify([raw.elements, raw.stingers, raw.ambient, Object.keys(raw.notUsed ?? {})]), /\.(webm|mp4|png)|[\\/]/, `${id}: no media names or paths`);
      assert.deepEqual(raw.sounds, {}, 'no pack has sound files: shared sounds');
      // ambient never over the game: every listed scene is a real template with no game or shared screen slot
      for (const sc of raw.ambientScenes) {
        assert.ok(existsSync(path.join(SCENE_TEMPLATES_DIR, `${sc}.json`)), `${id}: ${sc} is a scene template`);
        assert.equal(sceneShowsPicture(sc), false, `${id}: ${sc} shows no game`);
      }
    }
    const solar = loadBinding('solar-obsidian').binding;
    assert.deepEqual(solar.stingers.map((x) => x.clip), ['obsidian-panels-closing-transition'], 'only the stinger with nothing written in it');
    for (const c of ['camera-aperture-blades-closing-t', 'broadcast-stinger-transition-sweep', 'transparent-broadcast-stinger-tr']) assert.match(solar.notUsed[c], /colour codes/, c);
    assert.equal(loadBinding('geiger-bunker').binding.stingers.length, 0, 'Geiger has no usable stinger clip: shared');
    assert.deepEqual(loadBinding('ember-dark'), { binding: null, note: null }, 'a colour-only theme has no binding');
  });

  test('bindingProblems names each mistake in plain words', () => {
    const p = bindingProblems({ version: 2, theme: 'X', elements: { banner: { clip: 'a', role: 'backplate' }, 'goal-bar': { clip: 'b', role: 'under', enterMs: 900 } },
      stingers: [{ clip: 's', inMs: 0, outMs: 1000, fadeInMs: 200, fadeOutMs: 300, pointMs: 100, v: 'fit' }], ambient: [{ clip: 'e', opacity: 2 }], sounds: { boom: 'x' } });
    for (const re of [/version/, /theme/, /unknown element kind/, /role/, /enterMs/, /pointMs/, /v must be/, /opacity/, /ambientScenes must name/, /sounds\.boom/]) assert.ok(p.some((x) => re.test(x)), String(re));
    assert.deepEqual(bindingProblems(null), ['the file is not a JSON object']);
  });
});

describe('trims', () => {
  test('entrance and exit are sped up to fit the overlay limits; the hold frame is the measured full frame', () => {
    const t = trimOf({ durationMs: 6000, visibleMs: { first: 100, last: 5900 }, marks: { fullFromMs: 1900, fullToMs: 4900 } });
    assert.deepEqual([t.startMs, t.holdMs, t.exitFromMs, t.endMs], [100, 1900, 4900, 5900]);
    assert.ok(t.enterMs <= ENTER_MAX_MS && t.exitMs <= EXIT_MAX_MS);
    assert.ok((t.holdMs - t.startMs) / t.enterRate <= ENTER_MAX_MS + 1);
    assert.ok((t.endMs - t.exitFromMs) / t.exitRate <= EXIT_MAX_MS + 1);
    const short = trimOf({ durationMs: 1000, visibleMs: { first: 0, last: 600 }, marks: { fullFromMs: 300, fullToMs: 400 } });
    assert.deepEqual([short.enterRate, short.exitRate], [1, 1], 'short parts play at their own speed');
    const none = trimOf({ durationMs: 3000 });
    assert.ok(none.holdMs >= none.startMs && none.exitFromMs >= none.holdMs && none.endMs <= 3000, 'no marks: still ordered');
    // a part too long even at the top rate starts later (entrance) or ends sooner (exit): never over the limit on screen
    const long = trimOf({ durationMs: 60000, visibleMs: { first: 0, last: 60000 }, marks: { fullFromMs: 30000, fullToMs: 31000 } });
    assert.deepEqual([long.enterRate, long.startMs, long.exitRate, long.endMs], [16, 30000 - ENTER_MAX_MS * 16, 16, 31000 + EXIT_MAX_MS * 16]);
    assert.ok((long.holdMs - long.startMs) / long.enterRate <= ENTER_MAX_MS && long.enterMs <= ENTER_MAX_MS);
    assert.ok((long.endMs - long.exitFromMs) / long.exitRate <= EXIT_MAX_MS && long.exitMs <= EXIT_MAX_MS);
  });
});

describe('resolvePack', () => {
  test('a full pack: element clips with urls and trims, the stinger with both canvases, the ambient loop', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: CLIPS });
      const r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir });
      assert.equal(r.pack, true);
      assert.deepEqual(r.notes, []);
      assert.equal(r.elements['lower-third'].url, '/_ujwalam/theme-pack-clip/demo-pack/plate.webm');
      assert.deepEqual(r.elements['lower-third'].box, [0.1, 0.2, 0.8, 0.5]);
      assert.equal(r.elements['lower-third'].holdMs, 700);
      assert.equal(r.elements['mvp-crown'].url, '/_ujwalam/theme-pack-clip/demo-pack/crown.alpha.webm', 'black-backed: the alpha version');
      assert.ok(r.elements['mvp-crown'].enterMs <= 400);
      assert.equal(r.stinger.pointMs, 610, 'the measured cut point wins');
      assert.ok(r.stinger.h.file.endsWith('sting.stinger-h.webm') && r.stinger.v.file.endsWith('sting.stinger-v.webm'));
      assert.deepEqual(r.ambient, [{ clip: 'embers', url: '/_ujwalam/theme-pack-clip/demo-pack/embers.alpha.webm', opacity: 0.6 }]);
      assert.deepEqual(r.ambientScenes, ['brb']);
      assert.doesNotMatch(JSON.stringify({ e: r.elements, a: r.ambient }), /ujw-tp-/, 'page parts carry no folder');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('ambient scenes: a scene with the game or a shared screen, or an unknown one, is dropped with a note', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      const tdir = path.join(root, 'templates');
      mkdirSync(tdir, { recursive: true });
      writeFileSync(path.join(tdir, 'calm.json'), JSON.stringify({ slots: { h: [{ role: 'graphics' }], v: [{ role: 'chat' }] } }));
      writeFileSync(path.join(tdir, 'play.json'), JSON.stringify({ slots: { h: [{ role: 'camera' }], v: [{ role: 'game' }] } }));
      writeFileSync(path.join(tdir, 'share.json'), JSON.stringify({ slots: { h: [{ role: 'screen' }] } }));
      binding(bdir, 'demo-pack', { ambientScenes: ['calm', 'play', 'share', 'gone'] });
      fakePack(root, 'demo-pack', { clips: CLIPS });
      const r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir, templatesDir: tdir });
      assert.deepEqual(r.ambientScenes, ['calm']);
      assert.ok(r.notes.some((n) => /ambient loops stay off in play, share, gone/.test(n)), r.notes.join(' | '));
      assert.equal(sceneShowsPicture('../x', tdir), true, 'a bad id counts as showing a picture');
      assert.equal(sceneShowsPicture('gameplay'), true);
      assert.equal(sceneShowsPicture('brb'), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('missing parts fall back to the shared look with a plain note, never a throw', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      // no pack root at all
      let r = resolvePack('demo-pack', { packRoot: null, bindingsDir: bdir });
      assert.deepEqual([r.pack, Object.keys(r.elements).length, r.stinger], [true, 0, null]);
      assert.match(r.notes[0], /No theme pack folder is set/);
      // pack folder missing
      r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir });
      assert.match(r.notes[0], /missing on this PC/);
      // a file gone, a changed file, a clip over the flash limit, no portrait stinger
      fakePack(root, 'demo-pack', { clips: [CLIPS[0], { id: 'crown', blend: 'screen', pass: false }, { id: 'sting', blend: 'screen', stinger: 610, v: false }, CLIPS[3]], drop: ['plate.webm'], badSha: ['embers.alpha.webm'] });
      r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir });
      assert.deepEqual(Object.keys(r.elements), []);
      assert.deepEqual(r.ambient, []);
      assert.equal(r.stinger.v, null);
      assert.ok(r.notes.some((n) => /portrait stinger is not made/.test(n)));
      assert.ok(r.notes.some((n) => /3 demo-pack clips are not ready on this PC \(plate, crown, embers\)/.test(n)), r.notes.join(' | '));
      // a broken binding file
      writeFileSync(path.join(bdir, 'broken-pack.json'), '{ not json');
      r = resolvePack('broken-pack', { packRoot: root, bindingsDir: bdir });
      assert.equal(r.pack, false);
      assert.match(r.notes[0], /does not read/);
      // a colour-only theme: nothing to say
      assert.deepEqual(resolvePack('ember-dark', { packRoot: root, bindingsDir: bdir }).notes, []);
      assert.equal(resolvePack('../x', { packRoot: root, bindingsDir: bdir }).theme, null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a stinger the converter did not pass is never used: per canvas, with a plain note; the list pointMs is never a stand-in', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack'); // the list says pointMs 600; the made files say 610
      const sting = (over) => [CLIPS[0], CLIPS[1], { id: 'sting', blend: 'screen', stinger: 610, ...over }, CLIPS[3]];
      // landscape cut not under the covered frames, portrait fine
      fakePack(root, 'demo-pack', { clips: sting({ h: { opaqueAtPoint: false } }) });
      let r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir });
      assert.equal(r.stinger.h, null);
      assert.equal(r.stinger.v.pointMs, 610);
      assert.equal(r.stinger.pointMs, 610, 'never the list value');
      assert.ok(r.notes.some((n) => /landscape stinger did not pass its check/.test(n)), r.notes.join(' | '));
      // the converter took the cut point away (not under the full clip) and portrait flashes too much: no stinger at all
      fakePack(root, 'demo-pack', { clips: sting({ h: { pointMs: null }, vOver: { flash: { pass: false } } }) });
      r = resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir });
      assert.equal(r.stinger, null);
      assert.ok(r.notes.some((n) => /portrait stinger did not pass/.test(n)));
      assert.ok(r.notes.some((n) => /No demo-pack stinger is ready/.test(n)));
      // no flash record at all counts as not passed
      fakePack(root, 'demo-pack', { clips: sting({ h: { flash: undefined }, vOver: { opaqueAtPoint: undefined } }) });
      assert.equal(resolvePack('demo-pack', { packRoot: root, bindingsDir: bdir }).stinger, null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('pack folder from config: profile path, then the data root, then the data folder', () => {
    const root = tmp();
    try {
      const prof = path.join(root, 'profile.local.json');
      writeFileSync(prof, JSON.stringify({ paths: { theme_packs: path.join(root, 'packs') } }));
      assert.equal(packRootFor({ profileFile: prof, env: {} }), path.join(root, 'packs'));
      writeFileSync(prof, JSON.stringify({ paths: { theme_packs: 'relative/packs' } }));
      assert.equal(packRootFor({ profileFile: prof, env: { UJWALAM_DATA_ROOT: root } }), path.join(root, 'theme-packs'), 'a relative path is not used');
      assert.equal(packRootFor({ profileFile: path.join(root, 'none.json'), env: {}, dataDir: path.join(root, 'data') }), path.join(root, 'data', 'theme-packs'));
      assert.equal(packRootFor({ profileFile: path.join(root, 'none.json'), env: {} }), null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('live pack state and overlay routes', () => {
  test('off, or a colour-only theme: on false; on: page json, cached on a fake clock, re-read on a theme change', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: CLIPS });
      let theme = 'demo-pack', on = false, t = 0;
      const st = createPackState({ theme: () => theme, on: () => on, packRoot: root, bindingsDir: bdir, now: () => t, ttlMs: 10_000 });
      assert.equal(st.json().on, false);
      assert.equal(st.clipFile('demo-pack', 'plate.webm'), null, 'switch off: no file');
      on = true;
      const j = st.json();
      assert.equal(j.on, true);
      assert.equal(j.elements['lower-third'].url, '/_ujwalam/theme-pack-clip/demo-pack/plate.webm');
      assert.equal(st.clipFile('demo-pack', 'plate.webm'), path.join(root, 'demo-pack', 'plate.webm'));
      assert.equal(st.clipFile('demo-pack', 'sting.stinger-h.webm'), null, 'only a url it handed out');
      assert.equal(st.clipFile('other', 'plate.webm'), null);
      rmSync(path.join(root, 'demo-pack', 'plate.webm'));
      t = 9_999;
      assert.ok(st.json().elements['lower-third'], 'cached inside the ttl');
      t = 10_000;
      assert.equal(st.json().elements['lower-third'], undefined, 're-read after the ttl: the gone file is dropped');
      theme = 'ember-dark';
      const c = st.json();
      assert.deepEqual([c.on, c.theme, Object.keys(c.elements).length], [false, 'ember-dark', 0]);
      assert.ok(c.rev > j.rev, 'rev moves with every change');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the static server serves the pack json and only handed-out clips, with byte ranges', async () => {
    const root = tmp();
    const s = createStaticServer({ root, themePackJson: () => ({ on: true, theme: 'demo-pack' }),
      themePackClip: (t, n) => (t === 'demo-pack' && n === 'plate.webm' ? path.join(root, 'plate.webm') : null) });
    writeFileSync(path.join(root, 'plate.webm'), '0123456789');
    const port = await s.listen();
    try {
      const base = `http://127.0.0.1:${port}`;
      assert.deepEqual(await (await fetch(`${base}${THEME_PACK_JSON_PATH}`)).json(), { on: true, theme: 'demo-pack' });
      const r = await fetch(`${base}${THEME_PACK_CLIP_PATH}demo-pack/plate.webm`, { headers: { Range: 'bytes=2-4' } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-type'), 'video/webm');
      assert.equal(await r.text(), '234');
      for (const bad of ['demo-pack/other.webm', 'demo-pack/plate.mp4', 'Demo/plate.webm', 'demo-pack/sub/plate.webm', 'demo-pack/%2e%2e%2fx.webm'])
        assert.equal((await fetch(`${base}${THEME_PACK_CLIP_PATH}${bad}`)).status === 200, false, bad);
    } finally { await s.close(); rmSync(root, { recursive: true, force: true }); }
  });
});

describe('pages', () => {
  const el = load('services/overlay-server/pages/ujwalam-elements/elements.js', 'UjwElements');
  const amb = load('services/overlay-server/pages/ujwalam-ambient/ambient.js', 'UjwAmbient');

  test('element page: only pack clip urls of the overlay server, numbers clamped, kinds it draws', () => {
    const ok = { url: '/_ujwalam/theme-pack-clip/demo-pack/plate.webm', role: 'backplate', box: [0.1, 0.2, 0.8, 0.5], startMs: 100, holdMs: 700, exitFromMs: 3000, endMs: 3900, enterRate: 1.1, exitRate: 99 };
    const c = el.cleanPackClip(ok);
    assert.equal(c.exitRate, 16);
    for (const url of ['https://x.test/a.webm', '/_ujwalam/theme-pack-clip/demo-pack/../a.webm', 'javascript:alert(1)', '/_ujwalam/theme-pack-clip/demo-pack/a.mp4'])
      assert.equal(el.cleanPackClip({ ...ok, url }), null, url);
    assert.equal(el.cleanPackClip({ ...ok, role: 'over' }), null);
    assert.deepEqual(JSON.parse(JSON.stringify(el.cleanPackClip({ ...ok, box: [0, 0, 0, 0] }).box)), [0, 0, 1, 1]);
    const all = el.packClipsOf({ on: true, elements: { 'lower-third': ok, 'mvp-crown': ok } });
    assert.deepEqual(Object.keys(all), ['lower-third'], 'the crown is drawn by another page');
    assert.deepEqual(Object.keys(el.packClipsOf({ on: false, elements: { 'lower-third': ok } })), []);
  });

  test('element page: the clip plays its entrance to the hold frame and stops there; the exit plays its own part', () => {
    const frames = [];
    const win = { requestAnimationFrame: (f) => { frames.push(f); return frames.length; } };
    const v = { currentTime: 0, playbackRate: 1, paused: true, play() { this.paused = false; return { catch() {} }; }, pause() { this.paused = true; } };
    const p = el.packPlayer(v, { startMs: 100, holdMs: 700, exitFromMs: 3000, endMs: 3900, enterRate: 1.2, exitRate: 2.6 }, win);
    p.enter();
    assert.deepEqual([v.currentTime, v.playbackRate, v.paused], [0.1, 1.2, false]);
    v.currentTime = 0.5; frames.shift()();
    assert.equal(v.paused, false, 'not there yet');
    v.currentTime = 0.71; frames.shift()();
    assert.deepEqual([v.paused, v.currentTime, p.stopAt()], [true, 0.7, null], 'held on the full frame');
    p.leave();
    assert.deepEqual([v.currentTime, v.playbackRate], [3, 2.6]);
    v.currentTime = 3.95; frames.shift()();
    assert.equal(v.paused, true);
  });

  test('ambient page: checked loops, at most three, only in a listed scene; nothing while off', () => {
    const u = (n) => `/_ujwalam/theme-pack-clip/demo-pack/${n}.alpha.webm`;
    const doc = { on: true, ambientScenes: ['brb'], ambient: [{ url: u('a'), opacity: 3 }, { url: 'https://x.test/b.webm', opacity: 0.5 }, { url: u('c') }, { url: u('d'), opacity: 0.2 }, { url: u('e'), opacity: 0.2 }] };
    const loops = amb.loopsOf(doc, 'brb');
    assert.deepEqual(JSON.parse(JSON.stringify(loops)), [{ url: u('a'), opacity: 1 }, { url: u('c'), opacity: 0.5 }, { url: u('d'), opacity: 0.2 }]);
    assert.equal(amb.loopsOf(doc, 'gameplay').length, 0, 'a scene the pack does not list: nothing');
    assert.equal(amb.loopsOf(doc, null).length, 0, 'no scene named: nothing');
    assert.equal(amb.loopsOf({ ...doc, ambientScenes: undefined }, 'brb').length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(amb.loopsOf({ ...doc, on: false }, 'brb'))), []);
    assert.equal(amb.parseScene('?scene=BRB'), 'brb');
    assert.equal(amb.parseScene('?scene=../x'), null);
    assert.equal(amb.parseScene(''), null);
  });

  test('ambient page: fades inside the overlay limits (in at most 550 ms, out at most 350 ms) from the page address', () => {
    const fade = (q) => JSON.parse(JSON.stringify(amb.parseFade(q)));
    assert.deepEqual(fade(''), { inMs: 550, outMs: 350 });
    assert.deepEqual(fade('?fadeMs=1200'), { inMs: 550, outMs: 350 }, 'an old long value is held to the limits');
    assert.deepEqual(fade('?fadeMs=300'), { inMs: 300, outMs: 300 });
    assert.deepEqual(fade('?fadeMs=5'), { inMs: 100, outMs: 100 });
    assert.deepEqual(fade('?fadeMs=abc'), { inMs: 550, outMs: 350 });
    // the page sets each set's fade: in on arrival, out on the way out, and removes the old set after the out fade
    const node = () => { const n = { style: { setProperty() {} }, childNodes: [], classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } },
      setAttribute() {}, appendChild(c) { n.childNodes.push(c); c.parentNode = n; }, removeChild(c) { n.childNodes = n.childNodes.filter((x) => x !== c); } }; return n; };
    const stage = node();
    const timers = [];
    const a = amb.createAmbient(stage, { createElement: node }, { setTimeout: (f, ms) => timers.push(ms) }, 'brb', amb.parseFade('?fadeMs=400'));
    const u = '/_ujwalam/theme-pack-clip/demo-pack/a.alpha.webm';
    a.apply({ on: true, ambientScenes: ['brb'], ambient: [{ url: u, opacity: 0.2 }] });
    const first = stage.childNodes[0];
    assert.equal(first.style.transitionDuration, '400ms');
    a.apply({ on: true, ambientScenes: ['brb'], ambient: [] });
    assert.equal(first.style.transitionDuration, '350ms');
    assert.deepEqual(timers, [450]);
    const reg = JSON.parse(readFileSync('registry/functions/theme-pack-ambient.json', 'utf8')).params;
    assert.ok(reg.schema.properties.fadeMs.maximum <= 550 && reg.defaults.fadeMs <= 550 && reg.safeRanges.fadeMs[1] <= 550);
  });

  test('ambient page: a fade handed to createAmbient is held to the same limits', () => {
    const node = () => { const n = { style: { setProperty() {} }, childNodes: [], classList: { add() {}, remove() {} },
      setAttribute() {}, appendChild(c) { n.childNodes.push(c); c.parentNode = n; }, removeChild(c) { n.childNodes = n.childNodes.filter((x) => x !== c); } }; return n; };
    const run = (fade) => {
      const stage = node();
      const timers = [];
      const a = amb.createAmbient(stage, { createElement: node }, { setTimeout: (f, ms) => timers.push(ms) }, 'brb', fade);
      a.apply({ on: true, ambientScenes: ['brb'], ambient: [{ url: '/_ujwalam/theme-pack-clip/demo-pack/a.alpha.webm', opacity: 0.2 }] });
      const first = stage.childNodes[0];
      const inMs = first.style.transitionDuration;
      a.apply({ on: true, ambientScenes: ['brb'], ambient: [] });
      return [inMs, first.style.transitionDuration, timers];
    };
    assert.deepEqual(run({ inMs: 2000, outMs: 900 }), ['550ms', '350ms', [450]], 'too long: held to 550 / 350');
    assert.deepEqual(run({ inMs: 5, outMs: -40 }), ['100ms', '100ms', [200]], 'too short: held to 100');
    assert.deepEqual(run({ inMs: 300.4, outMs: 200 }), ['300ms', '200ms', [300]], 'inside the limits: kept (whole ms)');
    assert.deepEqual(run({ inMs: NaN, outMs: 200 }), ['550ms', '350ms', [450]], 'not a number: the default');
  });

  test('element page: the element keeps its own plate until the clip has a frame; a clip that fails is removed', () => {
    const mk = () => { const set = new Set(); return { classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), has: (c) => set.has(c) } }; };
    const video = (ready = 0) => { const on = {}; return { readyState: ready, on, addEventListener(ev, f) { on[ev] = f; } }; };
    let node = mk(); let v = video();
    const wrap = { parentNode: { removeChild(c) { this.gone = c; } } };
    v.parentNode = wrap;
    el.bindPackLoad(node, v, 'backplate');
    assert.equal(node.classList.has('pack-backplate'), false, 'not yet loaded: the shared plate stays');
    v.on.loadeddata();
    assert.deepEqual([node.classList.has('has-pack-clip'), node.classList.has('pack-backplate')], [true, true]);
    v.on.error();
    assert.deepEqual([node.classList.has('has-pack-clip'), node.classList.has('pack-backplate')], [false, false]);
    assert.equal(wrap.parentNode.gone, wrap, 'the failed clip is taken out');
    node = mk(); v = video();
    el.bindPackLoad(node, v, 'accent');
    v.on.error(); v.on.loadeddata();
    assert.equal(node.classList.has('pack-accent'), false, 'a late loadeddata after an error adds nothing');
    node = mk(); el.bindPackLoad(node, video(4), 'backplate');
    assert.equal(node.classList.has('pack-backplate'), true, 'already loaded: at once');
  });

  test('alert box: a dark plate token takes the light ink; a light or unreadable one keeps the plate ink', () => {
    const al = load('services/overlay-server/pages/ujwalam-alert-box/alerts.js', 'UjwAlerts');
    assert.equal(al.plateIsDark('#1b2029'), true, 'a theme pack plate');
    assert.equal(al.plateIsDark(' #11141b '), true);
    assert.equal(al.plateIsDark('#c9b9ba'), false, 'the shipped bone plate');
    assert.equal(al.plateIsDark('#fff'), false);
    for (const bad of ['', 'red', 'var(--x)', '#12345', null]) assert.equal(al.plateIsDark(bad), false, String(bad));
  });
});

describe('pack stinger for the studio', () => {
  test('copied once into the looks folder and played from base userluts; portrait missing: null; off: null', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: [CLIPS[0], CLIPS[1], { id: 'sting', blend: 'screen', stinger: 610, v: false }, CLIPS[3]] });
      const dataDir = path.join(root, 'data');
      mkdirSync(path.join(dataDir, 'live'), { recursive: true });
      writeFileSync(path.join(dataDir, 'live', 'overlay-theme.json'), JSON.stringify({ theme: 'demo-pack', source: 'manual', at: 1, rev: 1 }));
      let on = true;
      const logs = [];
      const ps = createPackStinger({ flags: { isOn: (id) => id === 'theme-pack-clips' && on }, dataDir, looksDir: path.join(dataDir, 'looks'), packRoot: root, bindingsDir: bdir, now: () => 0, log: (m) => logs.push(m) });
      const h = ps.want('h');
      assert.deepEqual(h, { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: 'theme-packs/demo-pack/sting.stinger-h.webm' }, pointMs: 610, audio: false });
      assert.ok(existsSync(path.join(dataDir, 'looks', 'theme-packs', 'demo-pack', 'sting.stinger-h.webm')));
      assert.equal(ps.want('v'), null, 'no portrait file: the canvas keeps its own');
      assert.ok(ps.notes().some((n) => /portrait/.test(n)));
      on = false;
      const off = createPackStinger({ flags: { isOn: () => false }, dataDir, looksDir: path.join(dataDir, 'looks'), packRoot: root, bindingsDir: bdir });
      assert.equal(off.want('h'), null);
      assert.deepEqual(logs, []);
      assert.equal(placeStinger('relative', 'demo-pack', 'x', 'a.webm'), null);
      assert.equal(placeStinger(path.join(dataDir, 'looks'), 'demo-pack', path.join(root, 'none.webm'), 'none.webm'), null, 'a missing source is not placed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('precedence on H and V: pack beats Move, random beats pack, the scene transition beats random; off on the same instance: none', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: CLIPS });
      const dataDir = path.join(root, 'data');
      mkdirSync(path.join(dataDir, 'live'), { recursive: true });
      writeFileSync(path.join(dataDir, 'live', 'overlay-theme.json'), JSON.stringify({ theme: 'demo-pack', source: 'manual', at: 1, rev: 1 }));
      let on = true;
      let t = 0;
      const ps = createPackStinger({ flags: { isOn: () => on }, dataDir, looksDir: path.join(dataDir, 'looks'), packRoot: root, bindingsDir: bdir, now: () => t });
      const own = { type: 'fade', durationMs: 300 };
      const move = { type: 'move', durationMs: 500 };
      const random = { type: 'slide', durationMs: 400 };
      const scene = { type: 'cut', durationMs: 0 };
      for (const cv of ['h', 'v']) {
        const pack = ps.want(cv);
        assert.equal(pack.type, 'stinger', cv);
        assert.equal(pack.file.rel, `theme-packs/demo-pack/sting.stinger-${cv}.webm`);
        assert.equal(pickTransition({ own }), own);
        assert.equal(pickTransition({ own, move }), move);
        assert.equal(pickTransition({ own, move, pack }), pack, `${cv}: pack beats Move`);
        assert.equal(pickTransition({ own, move, pack, random }), random, `${cv}: random beats pack`);
        assert.equal(pickTransition({ own, move, pack, random, scene }), scene, `${cv}: the scene's own beats random`);
        assert.equal(pickTransition({ own, move, pack: null }), move, `${cv}: no pack (or refused): Move as before`);
      }
      on = false;
      t = 10_000; // past the pack state's cache: the switch is read again
      assert.equal(ps.want('h'), null, 'switch off on the same instance: no pack stinger');
      assert.equal(ps.want('v'), null);
      assert.deepEqual(ps.notes(), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the plain notes reach Settings > Show through GET ui/api/theme (packNotes); none while the switch is off', async () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: [CLIPS[0], CLIPS[1], { id: 'sting', blend: 'screen', stinger: 610, v: false }, CLIPS[3]] });
      const dataDir = path.join(root, 'data');
      mkdirSync(path.join(dataDir, 'live'), { recursive: true });
      writeFileSync(path.join(dataDir, 'live', 'overlay-theme.json'), JSON.stringify({ theme: 'demo-pack', source: 'manual', at: 1, rev: 1 }));
      let on = true;
      const flags = { isOn: (id) => id === 'theme-pack-clips' && on };
      const ps = createPackStinger({ flags, dataDir, looksDir: path.join(dataDir, 'looks'), packRoot: root, bindingsDir: bdir, now: () => 0 });
      const at = createAutoTheme({ flags, dataDir, cfg: loadAutoThemeConfig(), now: () => 0, json: (res, code, body) => { res.code = code; res.body = body; },
        themes: () => ({ list: [] }), packNotes: () => ps.notes() });
      const get = async () => { const res = {}; assert.equal(await at.handle('GET', '/ui/api/theme', null, res), true); return res; };
      let res = await get();
      assert.equal(res.code, 200);
      assert.ok(res.body.packNotes.some((n) => /portrait stinger is not made on this PC/.test(n)), JSON.stringify(res.body.packNotes));
      on = false;
      const off = createPackStinger({ flags, dataDir, looksDir: path.join(dataDir, 'looks'), packRoot: root, bindingsDir: bdir, now: () => 0 });
      const at2 = createAutoTheme({ flags, dataDir, cfg: loadAutoThemeConfig(), now: () => 0, json: (r2, code, body) => { r2.code = code; r2.body = body; },
        themes: () => ({ list: [] }), packNotes: () => off.notes() });
      res = {}; await at2.handle('GET', '/ui/api/theme', null, res);
      assert.deepEqual(res.body.packNotes, []);
      const broken = createAutoTheme({ flags, dataDir, cfg: loadAutoThemeConfig(), now: () => 0, json: (r3, code, body) => { r3.code = code; r3.body = body; },
        themes: () => ({ list: [] }), packNotes: () => { throw new Error('x'); } });
      res = {}; await broken.handle('GET', '/ui/api/theme', null, res);
      assert.deepEqual(res.body.packNotes, [], 'a failing source shows no notes, never an error');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a failed copy is tried again after the retry time; a newly made file (new hash) is copied again', () => {
    const root = tmp();
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: CLIPS });
      const dataDir = path.join(root, 'data');
      mkdirSync(path.join(dataDir, 'live'), { recursive: true });
      writeFileSync(path.join(dataDir, 'live', 'overlay-theme.json'), JSON.stringify({ theme: 'demo-pack', source: 'manual', at: 1, rev: 1 }));
      const looks = path.join(dataDir, 'looks');
      mkdirSync(looks, { recursive: true });
      writeFileSync(path.join(looks, 'theme-packs'), 'a file in the way'); // the copy cannot make its folder
      let t = 0;
      const logs = [];
      const ps = createPackStinger({ flags: { isOn: () => true }, dataDir, looksDir: looks, packRoot: root, bindingsDir: bdir, now: () => t, log: (m) => logs.push(m) });
      assert.equal(ps.want('h'), null);
      assert.equal(logs.length, 1);
      rmSync(path.join(looks, 'theme-packs'));
      t = RETRY_MS - 1;
      assert.equal(ps.want('h'), null, 'not tried again inside the retry time');
      assert.equal(logs.length, 1);
      t = RETRY_MS;
      assert.equal(ps.want('h').file.rel, 'theme-packs/demo-pack/sting.stinger-h.webm', 'tried again and copied');
      const dst = path.join(looks, 'theme-packs', 'demo-pack', 'sting.stinger-h.webm');
      assert.equal(readFileSync(dst, 'utf8'), 'sting.stinger-h.webm');
      // a new prepare run: same name and size, new bytes and hash; the copy on disk is made older than the new file
      const src = path.join(root, 'demo-pack', 'sting.stinger-h.webm');
      writeFileSync(src, 'STING.stinger-h.webm');
      const man = JSON.parse(readFileSync(path.join(root, 'demo-pack', 'manifest.json'), 'utf8'));
      man.clips.find((c) => c.id === 'sting').variants.stingerH.sha256 = sha('STING.stinger-h.webm');
      writeFileSync(path.join(root, 'demo-pack', 'manifest.json'), JSON.stringify(man));
      utimesSync(dst, new Date(1000), new Date(1000));
      t = RETRY_MS + 10_000; // past the pack state's own cache
      assert.ok(ps.want('h'));
      assert.equal(readFileSync(dst, 'utf8'), 'STING.stinger-h.webm', 'the new file was copied');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a copy on disk with the same size, not older, but other content is copied again when the hash is known', () => {
    const root = tmp();
    try {
      const looks = path.join(root, 'looks');
      const src = path.join(root, 'made.webm');
      writeFileSync(src, 'NEW-BYTES');
      utimesSync(src, new Date(1000), new Date(1000)); // the made file is older than the copy below
      const dst = path.join(looks, 'theme-packs', 'demo-pack', 'made.webm');
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, 'OLD-BYTES'); // same size, newer, other content
      assert.equal(placeStinger(looks, 'demo-pack', src, 'made.webm'), 'theme-packs/demo-pack/made.webm');
      assert.equal(readFileSync(dst, 'utf8'), 'OLD-BYTES', 'no hash: size and age alone keep the copy');
      assert.equal(placeStinger(looks, 'demo-pack', src, 'made.webm', sha('NEW-BYTES')), 'theme-packs/demo-pack/made.webm');
      assert.equal(readFileSync(dst, 'utf8'), 'NEW-BYTES', 'with the hash: the copy that does not match is copied again');
      writeFileSync(src, 'XXX-BYTES'); // the source changes, but the copy still matches the hash it is asked for
      utimesSync(src, new Date(1000), new Date(1000));
      assert.equal(placeStinger(looks, 'demo-pack', src, 'made.webm', sha('NEW-BYTES')), 'theme-packs/demo-pack/made.webm');
      assert.equal(readFileSync(dst, 'utf8'), 'NEW-BYTES', 'the copy matches its hash: kept');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // transitionSync in the studio server with a fake host, driven by order only: the server's first status read (made at
  // listen) and then one scene click, each awaited; the timed status poll is set far beyond the test, so it never runs.
  test('studio server: Move and the pack both on, the host refuses the pack stinger: the next switch asks for Move', async () => {
    const root = tmp();
    const KEY = 'k'.repeat(48);
    const req = (port, { method = 'GET', url, headers = {}, body }) => new Promise((resolve, reject) => {
      const h = { host: `127.0.0.1:${port}`, ...headers };
      if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
      const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end(body);
    });
    let srv = null;
    try {
      const bdir = path.join(root, 'bind');
      binding(bdir, 'demo-pack');
      fakePack(root, 'demo-pack', { clips: CLIPS });
      const dataDir = path.join(root, 'data');
      mkdirSync(path.join(dataDir, 'live'), { recursive: true });
      writeFileSync(path.join(dataDir, 'live', 'overlay-theme.json'), JSON.stringify({ theme: 'demo-pack', source: 'manual', at: 1, rev: 1 }));
      const tr = { H: { type: 'cut', durationMs: 0, available: true }, V: { type: 'cut', durationMs: 0, available: true } };
      const calls = [];
      let firstRoundDone;
      const firstRound = new Promise((r) => { firstRoundDone = r; });
      const host = {
        describe: () => ({ kind: 'host', available: true }),
        call: async (m, p) => {
          if (m === 'host.status') return { live: false, recording: false, transitions: structuredClone(tr) };
          if (m === 'transitions.types') return { types: [{ type: 'cut', fields: [], available: true }, { type: 'move', fields: ['durationMs'], settings: [], available: true }] };
          if (m === 'transitions.set') {
            calls.push({ canvas: p.canvas, type: p.type });
            if (p.type === 'stinger') {
              if (p.canvas === 'V') firstRoundDone();
              throw new Error('refused'); // the host cannot play the pack stinger
            }
            const { canvas, ...rest } = p;
            tr[canvas] = { ...rest, available: true };
            return tr;
          }
          return {};
        },
      };
      const flags = createFlags({ dataDir });
      flags.set(TRANSITIONS_FLAG, true);
      flags.set('move-layers', true);
      flags.set('theme-pack-clips', true);
      const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
      const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
      srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags, dataDir, watchData: false, voiceSync: false,
        transitions: { h: { type: 'fade', durationMs: 500 }, v: { type: 'fade', durationMs: 500 } },
        packStinger: { packRoot: root, bindingsDir: bdir }, limits: { statusPollMs: 3_600_000 } });
      const { port } = await srv.listen();
      // round 1, the status read at listen: the pack stinger beats Move on both canvases and the host refuses both
      await firstRound;
      assert.deepEqual(calls, [{ canvas: 'H', type: 'stinger' }, { canvas: 'V', type: 'stinger' }]);
      // round 2, a scene click: the refused pack is skipped and Move plays (not the canvas's own fade)
      const login = await req(port, { url: `/login?k=${KEY}` });
      const cookie = login.headers['set-cookie'][0].split(';')[0];
      const csrf = JSON.parse((await req(port, { url: '/ui/api/session', headers: { cookie } })).text).csrf;
      const r = await req(port, { method: 'POST', url: '/ui/api/host', body: JSON.stringify({ method: 'scenes.activate', params: { scene: 'main' } }),
        headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(calls.slice(2), [{ canvas: 'H', type: 'move' }, { canvas: 'V', type: 'move' }]);
      assert.deepEqual([tr.H.type, tr.V.type], ['move', 'move']);
    } finally {
      if (srv) await srv.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('converter helpers', () => {
  test('stinger args: the window, alpha fades, centre crop for portrait', () => {
    const s = { inMs: 375, outMs: 1625, fadeInMs: 250, fadeOutMs: 300 };
    const h = stingerArgs({ input: 'in.webm', output: 'out.webm', s, canvas: 'h' }).join(' ');
    assert.match(h, /trim=start=0\.375:end=1\.625/);
    assert.match(h, /fade=t=in:st=0:d=0\.250:alpha=1,fade=t=out:st=0\.950:d=0\.300:alpha=1/);
    assert.match(h, /scale=1920:1080/);
    assert.match(stingerArgs({ input: 'in.webm', output: 'out.webm', s, canvas: 'v' }).join(' '), /crop=ih\*9\/16:ih,scale=1080:1920/);
    assert.match(alphaArgs({ input: 'a', output: 'b' }).join(' '), /alphamerge/);
  });

  test('alpha stats, marks and the opaque span', () => {
    const w = 8, h = 4;
    const plane = (fill) => { const b = Buffer.alloc(w * h); for (let y = 1; y < 3; y++) for (let x = 2; x < 6; x++) b[y * w + x] = fill; b[0] = 200; return b; };
    const a = alphaStats(plane(255), w, h);
    assert.deepEqual(a.box, [2, 1, 6, 3], 'a lone spark does not stretch the box');
    assert.equal(a.min, 0);
    const frames = [alphaStats(Buffer.alloc(w * h), w, h), alphaStats(plane(255), w, h), alphaStats(plane(255), w, h), alphaStats(Buffer.alloc(w * h), w, h)];
    const m = marksOf(frames, 10, w, h);
    assert.deepEqual(JSON.parse(JSON.stringify(m)), { box: [0.25, 0.25, 0.5, 0.5], fullFromMs: 100, fullToMs: 300 });
    const full = { min: 255, area: 1, box: [0, 0, w, h] };
    assert.deepEqual(opaqueSpan([frames[0], full, full, frames[0]], 10), { fromMs: 100, toMs: 300 });
    assert.equal(opaqueSpan([frames[0]], 10), null);
    assert.equal(marksOf([frames[0]], 10, w, h), null);
  });
});
