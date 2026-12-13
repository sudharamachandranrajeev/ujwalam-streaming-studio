// SPDX-License-Identifier: GPL-3.0-or-later
// Element library E0/E1 (D463): schemas, registry entries, presets, params resolution and clamps, counter binding with
// missing values, profile handles, the shared page (vm + a tiny fake DOM: no browser, no window), the overlay route,
// the project layers and the studio routes. Nothing here opens a window or starts a child process.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { validateRegistry } from '../tools/registry-validate.mjs';
import {
  NOW_PLAYING_FILE, RENDERABLE, catalogueView, checkValue, createInstanceStore, createMtimeCache, elementPixelBox, elementPixelBoxes, elementsDoc, ensureElementsLayers, instancesProblems, loadCatalogue,
  placementFromPixelBox, profileHandles, readNowPlaying, resolveParams, scheduleEntries, writeNowPlaying,
} from '../services/elements/index.mjs';
import { createElementEvents } from '../services/elements/events.mjs';
import { createLiveStateSync } from '../services/studio-ui/launch.mjs';
import { createMusicRoutes } from '../services/studio-ui/music-routes.mjs';
import { OWN_OVERLAYS_DIR, createCounterCache, createEffectGuards, elementsJsonFn, loadGuardConfig } from '../services/overlay-server/index.mjs';
import { approxRect, createElementScheduler } from '../services/elements/scheduler.mjs';
import { createStaticServer } from '../services/overlay-server/static.mjs';
import { createProject, newId, validateProject } from '../services/project/index.mjs';
import { createElementsRoutes, projectLayerOps } from '../services/studio-ui/elements-routes.mjs';
import { loadDefinitions } from '../services/flags/index.mjs';

const cat = loadCatalogue();
const profile = JSON.parse(readFileSync('tests/fixtures/project/profile.fixture.json', 'utf8'));
const PAGE_DIR = path.join(OWN_OVERLAYS_DIR, 'ujwalam-elements');
const pageSrc = readFileSync(path.join(PAGE_DIR, 'elements.js'), 'utf8');
const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');

function ajv() {
  const a = new Ajv2020({ allErrors: true, strict: true });
  for (const f of readdirSync('registry/schema')) a.addSchema(JSON.parse(readFileSync(path.join('registry/schema', f), 'utf8')));
  return a;
}
const inst = (over = {}) => ({ id: 'el-abcd1234', function: 'element-counter-row', preset: 'element-counter-bold-outline', canvases: ['H', 'V'],
  placements: { H: { x: 0.5, y: 0, anchor: 'tc' }, V: { x: 0.5, y: 0.1, anchor: 'tc', scale: 1.2 } }, ...over });
const COUNTS = { on: true, counters: { twitch: { followers: 339 }, youtube: { subscribers: 1200 } } };

// ---- E0: schemas and registry ----

test('registry validates; 13 element functions, the 6 E1/E2 ones in progress with html format, flash 0', () => {
  assert.deepEqual(validateRegistry('registry', process.cwd()), []);
  assert.equal(cat.functions.size, 13);
  for (const fn of cat.functions.values()) {
    assert.equal(fn.flashesPerSec, 0, fn.id);
    assert.equal(fn.family, 'elements');
    assert.equal(fn.status === 'in-progress', Object.hasOwn(RENDERABLE, fn.id), fn.id);
  }
  for (const id of Object.keys(RENDERABLE)) assert.equal(cat.functions.get(id).format, 'html');
});

test('style schema: entrance < 600 ms, exit < 400 ms, loops slow; safeRanges equal the schema bounds', () => {
  const s = cat.style.properties;
  assert.ok(s.enterMs.maximum < 600 && s.exitMs.maximum < 400);
  assert.ok(s.loopMs.minimum >= 1500, 'a loop is at most 0.67 cycles per second');
  assert.ok(!('color' in s) && !Object.keys(s).some((k) => /colou?r$/i.test(k) && k !== 'colourMode'), 'no colour values: tokens only');
  for (const id of Object.keys(RENDERABLE)) {
    const fn = cat.functions.get(id);
    for (const [k, [lo, hi]] of Object.entries(fn.params.safeRanges)) {
      const prop = k.startsWith('style.') ? s[k.slice(6)] : fn.params.schema.properties[k];
      assert.deepEqual([prop.minimum, prop.maximum], [lo, hi], `${id} ${k}`);
    }
  }
});

test('presets: >= 3 per E1 function, every one checks against its function schema (ajv and the runtime checker agree)', () => {
  const a = ajv();
  for (const id of Object.keys(RENDERABLE)) {
    const fn = cat.functions.get(id);
    const ps = [...cat.presets.values()].filter((p) => p.function === id);
    assert.ok(ps.length >= 3, `${id} has ${ps.length} presets`);
    const validate = a.compile({ $id: `https://ujwalam.local/schema/params-${id}.json`, ...fn.params.schema });
    for (const p of ps) {
      const r = resolveParams(cat, inst({ function: id, preset: p.id }));
      assert.ok(r.params, `${p.id}: ${JSON.stringify(r)}`);
      assert.ok(validate(r.params), `${p.id}: ${JSON.stringify(validate.errors)}`);
      assert.deepEqual(checkValue(fn.params.schema, r.params, cat), []);
      assert.equal(p.tags.flashes, 'none');
      assert.ok(r.params.style.enterMs < 600 && r.params.style.exitMs < 400);
    }
  }
  const brand = cat.presets.get('element-counter-bold-outline').params.style;
  assert.equal(brand.colourMode, 'platform', 'user example 1: platform colours');
  assert.ok(brand.outlinePx >= 2 && brand.weight >= 800, 'user example 1: bold outlined text');
  assert.ok([...cat.presets.values()].filter((p) => p.function === 'element-social-bar').length >= 5, 'several social bar styles');
});

test('committed presets carry no handles or names: social bars list platforms only', () => {
  for (const p of cat.presets.values()) {
    assert.ok(!JSON.stringify(p.params).includes('fixture-'), p.id);
    if (p.function === 'element-social-bar') assert.ok(p.params.platforms.every((x) => typeof x === 'string' && x.length < 12));
  }
});

test('instance schema (ajv) and instancesProblems agree on good and bad documents', () => {
  const v = ajv().getSchema('https://ujwalam.local/schema/element-instance.schema.json');
  const good = { version: 1, elements: [inst()] };
  assert.ok(v(good), JSON.stringify(v.errors));
  assert.deepEqual(instancesProblems(good), []);
  const bads = [
    { version: 2, elements: [] },
    { version: 1, elements: [inst({ id: 'bad' })] },
    { version: 1, elements: [inst({ canvases: ['X'] })] },
    { version: 1, elements: [inst({ placements: { H: { x: 2, y: 0 } } })] },
    { version: 1, elements: [inst({ placements: { H: { x: 0, y: 0, anchor: 'zz' } } })] },
    { version: 1, elements: [inst({ extra: 1 })] },
    { version: 1, elements: [inst(), inst()] },
  ];
  for (const b of bads) {
    assert.ok(instancesProblems(b).length > 0, JSON.stringify(b).slice(0, 80));
    if (new Set(b.elements?.map((e) => e.id)).size === b.elements?.length) assert.equal(v(b), false, JSON.stringify(b).slice(0, 80));
  }
});

// ---- params ----

test('resolveParams: overrides merge over the preset, numbers are clamped to safe ranges, bad values refused', () => {
  const r = resolveParams(cat, inst({ overrides: { style: { enterMs: 5000, exitMs: 2000, loopMs: 10, sizePx: 999, glowPx: -4 } } }));
  assert.equal(r.params.style.enterMs, 550);
  assert.equal(r.params.style.exitMs, 350);
  assert.equal(r.params.style.loopMs, 1500);
  assert.equal(r.params.style.sizePx, 160);
  assert.equal(r.params.style.glowPx, 0);
  assert.equal(r.params.style.outlinePx, 3, 'preset value kept');
  assert.equal(resolveParams(cat, inst({ overrides: { style: { shape: 'star' } } })).error, 'bad-params');
  assert.equal(resolveParams(cat, inst({ overrides: { items: [] } })).error, 'bad-params');
  assert.equal(resolveParams(cat, inst({ preset: 'element-social-rotate' })).error, 'unknown-preset');
  assert.equal(resolveParams({ functions: new Map([['element-later', { id: 'element-later' }]]), presets: new Map() }, inst({ function: 'element-later', preset: 'x' })).error, 'not-ready');
  assert.equal(resolveParams(cat, inst({ function: 'element-nope' })).error, 'unknown-function');
});

// ---- the page document: counters, handles, flag ----

test('counter binding: values from counters.json; missing platform, flag live-counters off or no read -> value null', () => {
  const instances = { version: 1, elements: [inst()] };
  const d = elementsDoc({ catalogue: cat, instances, canvas: 'h', counters: COUNTS });
  assert.equal(d.on, true);
  assert.equal(d.canvas, 'H');
  assert.deepEqual(d.elements[0].items.map((i) => i.value), [339, 1200, null], 'kick has no count');
  assert.equal(d.elements[0].noteText, 'count not available');
  assert.equal(d.elements[0].missing, 'hide', 'bold preset: a missing count is hidden on air');
  for (const c of [{ on: false }, null, { on: true, counters: { twitch: { followers: -1 }, youtube: { subscribers: 1.5 } } }]) {
    assert.deepEqual(elementsDoc({ catalogue: cat, instances, canvas: 'V', counters: c }).elements[0].items.map((i) => i.value), [null, null, null]);
  }
  assert.equal(elementsDoc({ catalogue: cat, instances, canvas: 'V' }).elements[0].scale, 1.2);
});

test('elementsDoc: flag off, unknown canvas, disabled, other canvas and broken params draw nothing', () => {
  const instances = { version: 1, elements: [inst(), inst({ id: 'el-dddd0000', enabled: false }), inst({ id: 'el-hhhh0000', canvases: ['H'], placements: { H: { x: 0, y: 0 } } }),
    inst({ id: 'el-bbbb0000', overrides: { style: { shape: 'star' } } })] };
  assert.deepEqual(elementsDoc({ catalogue: cat, instances, canvas: 'H', on: false }), { on: false, canvas: 'H', elements: [] });
  assert.equal(elementsDoc({ catalogue: cat, instances, canvas: 'Q' }).on, false);
  const v = elementsDoc({ catalogue: cat, instances, canvas: 'V' });
  assert.deepEqual(v.elements.map((e) => e.id), ['el-abcd1234']);
  assert.equal(v.skipped, 1);
  assert.deepEqual(elementsDoc({ catalogue: cat, instances, canvas: 'H' }).elements.map((e) => e.id), ['el-abcd1234', 'el-hhhh0000']);
});

test('handles: from the local profile at render time (handles, else links); placeholders and empty values left out', () => {
  const h = profileHandles(profile);
  assert.deepEqual(Object.keys(h).sort(), ['kick', 'twitch', 'youtube'], 'links.discord is a URL: never on air');
  assert.deepEqual(profileHandles({ handles: { twitch: 'https://x.invalid/a', kick: 'www.x.invalid' }, links: { youtube: 'y' } }), {});
  assert.deepEqual(profileHandles({ handles: { twitch: '<handle>', kick: '  ' } }), {});
  assert.deepEqual(profileHandles(null), {});
  const instances = { version: 1, elements: [inst({ function: 'element-social-bar', preset: 'element-social-brand-chips', overrides: { prefix: '@' } })] };
  const d = elementsDoc({ catalogue: cat, instances, canvas: 'H', handles: { twitch: 'fixture-twitch' } });
  assert.deepEqual(d.elements[0].items, [{ platform: 'twitch', handle: '@fixture-twitch' }]);
  const none = elementsDoc({ catalogue: cat, instances, canvas: 'H', handles: {} });
  assert.equal(none.elements.length, 0, 'no handle at all: the bar is left out');
  assert.equal(none.skipped, 1);
});

// ---- the page (vm + fake DOM) ----

function fakeDom() {
  let now = 0;
  const timers = [];
  function el(tag) {
    const cls = new Set();
    const n = {
      tagName: tag, children: [], parentNode: null, attrs: {}, offsetWidth: 10, _text: '',
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) cls.add(c); },
      get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; },
      set textContent(v) { this.children = []; this._text = String(v); },
      get lastChild() { return this.children.at(-1) ?? null; },
      get previousSibling() { const s = this.parentNode?.children; return s ? s[s.indexOf(this) - 1] ?? null : null; },
      get nextSibling() { const s = this.parentNode?.children; return s ? s[s.indexOf(this) + 1] ?? null : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; },
      querySelectorAll(sel) { const want = sel.replace('.', ''); const out = []; const walk = (x) => { for (const c of x.children) { if (c.classList.contains(want)) out.push(c); walk(c); } }; walk(this); return out; },
    };
    return n;
  }
  const doc = { createElement: el, createElementNS: (_ns, tag) => el(tag) };
  const win = {
    setTimeout: (f, ms) => { const t = { at: now + ms, f, on: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.on = false; },
    setInterval: (f, ms) => { const t = { at: now + ms, f, on: true, every: ms }; timers.push(t); return t; },
    clearInterval: (t) => { if (t) t.on = false; },
  };
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.on && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      if (next.every) next.at += next.every; else next.on = false;
      next.f();
    }
    now = end;
  };
  return { doc, win, el, advance };
}
function loadPage() {
  const ctx = { URLSearchParams, JSON, Math, String, isFinite, Array, Object };
  vm.createContext(ctx);
  vm.runInContext(pageSrc, ctx);
  return ctx.UjwElements;
}
const UE = loadPage();
const docFor = (canvas, counters = COUNTS, handles = { twitch: 'fixture-twitch', youtube: 'fixture-youtube' }, elements = [inst()]) =>
  JSON.parse(JSON.stringify(elementsDoc({ catalogue: cat, instances: { version: 1, elements }, canvas, counters, handles })));

test('page ranges equal the style schema; cleanStyle clamps and falls back to defaults', () => {
  for (const [k, [lo, hi]] of Object.entries(UE.RANGES)) {
    assert.deepEqual([cat.style.properties[k].minimum, cat.style.properties[k].maximum], [lo, hi], k);
  }
  for (const [k, list] of Object.entries(UE.ENUMS)) assert.deepEqual([...list].sort(), [...cat.style.properties[k].enum].sort(), k);
  const s = UE.cleanStyle({ enterMs: 9000, exitMs: 9000, loopMs: 1, sizePx: 'big', shape: 'star', enter: 'explode', weight: 750 });
  assert.equal(s.enterMs, 550);
  assert.equal(s.exitMs, 350);
  assert.equal(s.loopMs, 1500);
  assert.equal(s.sizePx, 36);
  assert.equal(s.shape, 'none');
  assert.equal(s.enter, 'fade');
  assert.equal(s.weight % 100, 0);
});

test('counterText: "<label> <count> <noun>"; missing on air -> hidden or a dash; the note only in the studio preview', () => {
  const el = { missing: 'note', noteText: 'count not available' };
  assert.equal(UE.counterText(el, { label: 'Twitch', noun: 'Followers', value: 339 }), 'Twitch 339 Followers');
  assert.equal(UE.counterText(el, { label: 'Kick', noun: 'Followers', value: null }), null, 'note on air: hidden');
  assert.equal(UE.counterText(el, { label: 'Kick', noun: 'Followers', value: null }, true), 'Kick count not available', 'preview');
  assert.equal(UE.counterText({ ...el, missing: 'dash' }, { label: 'Kick', noun: '', value: null }), 'Kick \u2014');
  assert.equal(UE.counterText({ ...el, missing: 'hide' }, { label: 'Kick', noun: '', value: null }), null);
  assert.equal(UE.parsePreview('?canvas=h&preview=1'), true);
  assert.equal(UE.parsePreview('?canvas=h'), false);
  assert.equal(cat.functions.get('element-counter-row').params.defaults.missing, 'hide');
  assert.equal(UE.counterText(el, { label: '', noun: '', value: 0 }), '0');
});

test('renderer: draws from the document, text as text, tokens as variables, count change updates in place and pulses', () => {
  const d = fakeDom();
  const stage = d.el('div');
  const r = UE.createRenderer(stage, d.doc, d.win);
  assert.equal(r.apply(docFor('H')), 1);
  const node = stage.children[0];
  assert.ok(node.classList.contains('is-in') && node.classList.contains('colour-platform') && node.classList.contains('is-italic'));
  assert.equal(node.style.props['--el-enter'], '400ms');
  assert.equal(node.style.props['--el-outline'], '3px');
  assert.equal(node.style.left, '50%');
  const items = node.querySelectorAll('item');
  assert.deepEqual(items.map((i) => i.lastChild.textContent), ['Twitch 339 Followers', 'YouTube 1200 Sub', ''], 'kick hidden on air');
  assert.ok(items[2].classList.contains('is-hidden'));
  const seps = stage.querySelectorAll('sep');
  assert.equal(seps.length, 2, 'dot separators between items');
  assert.ok(seps[1].classList.contains('is-hidden') && !seps[0].classList.contains('is-hidden'), 'no dangling dot');
  r.apply(docFor('H', { on: true, counters: { twitch: { followers: 340 }, youtube: { subscribers: 1200 }, kick: { followers: 5 } } }));
  assert.equal(stage.children[0], node, 'same element node: updated in place');
  assert.equal(items[0].lastChild.textContent, 'Twitch 340 Followers');
  assert.ok(items[0].classList.contains('is-bump'));
  assert.ok(!items[2].classList.contains('is-missing'));
  // a hostile label stays text
  const evil = docFor('H', COUNTS, {}, [inst({ overrides: { items: [{ platform: 'twitch', counter: 'followers', label: '<img src=x onerror=alert(1)>' }] } })]);
  r.apply(evil);
  d.advance(1000);
  const shown = stage.children.filter((c) => !c.classList.contains('is-leaving'));
  assert.equal(shown.length, 1);
  assert.equal(shown[0].querySelectorAll('item')[0].lastChild.textContent, '<img src=x onerror=alert(1)> 339');
});

test('renderer: removed element leaves with its exit time; flag off clears everything; junk elements dropped', () => {
  const d = fakeDom();
  const stage = d.el('div');
  const r = UE.createRenderer(stage, d.doc, d.win);
  r.apply(docFor('H'));
  r.apply({ on: false });
  assert.equal(r.count(), 0);
  assert.ok(stage.children[0].classList.contains('is-leaving'));
  d.advance(349); assert.equal(stage.children.length, 1);
  d.advance(10); assert.equal(stage.children.length, 0, 'gone after exit (300 ms) + 50 ms');
  assert.equal(r.apply({ on: true, elements: [{ id: 'el-zzzz9999', kind: 'script' }, { id: 'nope', kind: 'text-label', text: 'x' }, null, 5] }), 0);
  assert.equal(r.apply({ on: true, elements: [{ id: 'el-zzzz9999', kind: 'text-label', text: 'Type !confetti in chat', style: {} }] }), 1);
  assert.equal(stage.children[0].textContent, 'Type !confetti in chat');
});

test('renderer: social bar rotate shows the item the server names (rotateIndex); the page keeps no rotate timer', () => {
  const d = fakeDom();
  const stage = d.el('div');
  const r = UE.createRenderer(stage, d.doc, d.win);
  const doc = docFor('H', COUNTS, { twitch: 'fixture-twitch', youtube: 'fixture-youtube', kick: 'fixture-kick' }, [inst({ function: 'element-social-bar', preset: 'element-social-rotate' })]);
  assert.equal(doc.elements[0].rotateIndex, 0);
  r.apply(doc);
  const node = stage.children[0];
  const items = node.querySelectorAll('item');
  assert.deepEqual(items.map((i) => i.lastChild.textContent), ['fixture-twitch', 'fixture-youtube', 'fixture-kick']);
  const active = () => items.findIndex((i) => i.classList.contains('is-active'));
  assert.equal(active(), 0);
  d.advance(60000); assert.equal(active(), 0, 'no page timer');
  r.apply({ ...doc, elements: [{ ...doc.elements[0], rotateIndex: 2 }] });
  assert.equal(active(), 2);
  assert.equal(items.filter((i) => i.classList.contains('is-active')).length, 1);
  assert.equal(stage.children[0], node, 'same node: no rebuild for a rotation step');
});

test('parseCanvas and run: polls the canvas document; a failed read keeps what is shown', async () => {
  assert.equal(UE.parseCanvas('?canvas=H'), 'h');
  assert.equal(UE.parseCanvas('?canvas=x'), null);
  assert.equal(UE.parseCanvas(''), null);
  const d = fakeDom();
  const seen = [];
  const answers = [{ ok: true, json: () => Promise.resolve(docFor('V')) }, new Error('down')];
  d.win.fetch = (url, o) => { seen.push([url, o.cache]); const a = answers.shift(); return a instanceof Error ? Promise.reject(a) : Promise.resolve(a); };
  const stage = d.el('div');
  const h = UE.run('v', stage, d.doc, d.win, UE.POLL_MS);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(h.renderer.count(), 1);
  d.advance(500);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(h.renderer.count(), 1, 'kept after a failed read');
  assert.deepEqual(seen[0], ['/_ujwalam/elements.json?canvas=v', 'no-store']);
  assert.ok(UE.POLL_MS <= 500, 'a change shows within 500 ms');
});

test('page source rules: plain script, no CDN, no innerHTML, tokens only, slow loops without opacity, clamps', () => {
  const all = `${html}\n${pageSrc}`;
  assert.doesNotMatch(all, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.doesNotMatch(all.replace("'http://www.w3.org/2000/svg'", ''), /https?:\/\//, 'only the SVG namespace name, never a load');
  assert.doesNotMatch(all, /type="module"/);
  assert.doesNotMatch(all, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'colours come from tokens');
  assert.doesNotMatch(all, /\\uD83D/, 'icons are bundled SVG, not emoji');
  assert.match(html, /\.\.\/\.\.\/brand\/tokens\.css/);
  for (const m of html.matchAll(/@keyframes\s+([a-z-]+)\s*\{([^@]*?)\}\s*\}/g)) {
    assert.doesNotMatch(m[2], /opacity|filter|brightness|background|color/, `keyframes ${m[1]} move only (no flash)`);
  }
  assert.match(html, /var\(--el-enter, 400ms\)/);
  assert.match(html, /var\(--el-exit, 300ms\)/);
  assert.match(html, /var\(--platform-twitch/);
});

// ---- overlay server route ----

function get(port, p) {
  return new Promise((ok, fail) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', fail);
  });
}

test('route /_ujwalam/elements.json?canvas=: per canvas, flag elements gates it live, failures read as off, page served', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'elements-route-'));
  mkdirSync(path.join(tmp, 'overlays'), { recursive: true });
  const state = { elements: true, 'live-counters': true };
  const flags = { isOn: (id) => state[id] === true };
  const counters = createCounterCache();
  counters.onEvent({ kind: 'system.counter', platform: 'twitch', counter: 'followers', value: 7 });
  const source = { catalogue: cat, instances: () => ({ version: 1, elements: [inst()] }), handles: () => ({}) };
  const s = createStaticServer({ root: tmp, port: 0, ownOverlays: OWN_OVERLAYS_DIR, elementsJson: elementsJsonFn(source, flags, counters) });
  const bad = createStaticServer({ root: tmp, port: 0, elementsJson: elementsJsonFn({ instances: () => { throw new Error('x'); } }, flags, counters) });
  const none = createStaticServer({ root: tmp, port: 0 });
  const [port, port2, port3] = [await s.listen(), await bad.listen(), await none.listen()];
  try {
    const read = async (p, q) => JSON.parse((await get(p, `/_ujwalam/elements.json${q}`)).body);
    let j = await read(port, '?canvas=h');
    assert.equal(j.on, true);
    assert.equal(j.canvas, 'H');
    assert.deepEqual(j.elements[0].items.map((i) => i.value), [7, null, null]);
    assert.equal((await read(port, '?canvas=v')).canvas, 'V');
    assert.equal((await read(port, '')).on, false);
    state['live-counters'] = false;
    assert.deepEqual((await read(port, '?canvas=h')).elements[0].items.map((i) => i.value), [null, null, null], 'counters off: count not available');
    state.elements = false;
    j = await read(port, '?canvas=h');
    assert.deepEqual(j, { on: false, canvas: null, elements: [] }, 'flag off: nothing, seen without a restart');
    state.elements = true;
    assert.equal((await read(port2, '?canvas=h')).on, false, 'a failed read is off');
    assert.equal((await get(port3, '/_ujwalam/elements.json?canvas=h')).status, 404, 'no source: no route');
    const page = await get(port, '/overlays/ujwalam-elements/index.html?canvas=h');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
    assert.equal((await get(port, '/overlays/ujwalam-elements/elements.js')).status, 200);
    assert.equal(elementsJsonFn(null, flags, counters)('h').on, false);
  } finally {
    await s.close(); await bad.close(); await none.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('flag elements: defined, on by default by decision D463, page stream', () => {
  const def = loadDefinitions().find((d) => d.id === 'elements');
  assert.ok(def);
  assert.equal(def.default, true);
  assert.equal(def.onBy, 'D463');
});

// ---- project layers ----

test('ensureElementsLayers: one overlay entry, one browser layer per canvas on its own canvas only, valid, no repeats', () => {
  const p = createProject({ name: 'T' });
  const scene = p.scenes[0].id;
  const r = ensureElementsLayers(p, scene, ['H', 'V'], newId);
  assert.equal(validateProject(r.project).ok, true, JSON.stringify(validateProject(r.project).errors));
  assert.equal(r.added.length, 2);
  assert.deepEqual(r.added.map((l) => [l.name, l.source.query, Object.keys(l.placements)]), [['Elements H', 'canvas=h', ['h']], ['Elements V', 'canvas=v', ['v']]]);
  assert.deepEqual(r.added[1].source, { overlay: r.project.overlays[0].id, query: 'canvas=v', width: 1080, height: 1920 });
  assert.deepEqual(r.project.overlays[0].file, { base: 'overlays', rel: 'ujwalam-elements/index.html' });
  assert.equal(p.overlays.length, 0, 'input not changed');
  const again = ensureElementsLayers(r.project, scene, ['H', 'V'], newId);
  assert.equal(again.added.length, 0);
  assert.equal(again.project.overlays.length, 1);
  assert.equal(ensureElementsLayers(p, 'scene-nope', ['H'], newId).error, 'unknown-scene');
});

// ---- studio routes ----

test('studio routes: add (H, V or both), list, enable, remove; bad input refused; handles listed by platform only', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-routes-'));
  const asked = [];
  const routes = createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({ twitch: 'fixture-twitch' }), ensureLayers: async (c) => { asked.push(c); return { added: c.length }; } });
  const call = async (method, route, body) => {
    let out = null;
    const handled = await routes.handle(method, route, body, {}, (_res, status, j) => { out = { status, j }; });
    return handled ? out : null;
  };
  try {
    assert.equal(await call('GET', '/ui/api/other', {}), null, 'other routes pass through');
    let r = await call('POST', '/ui/api/elements/add', { function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H', 'V'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.j.layers, { added: 2 });
    assert.deepEqual(asked, [['H', 'V']]);
    const id = r.j.element.id;
    r = await call('POST', '/ui/api/elements/add', { function: 'element-social-bar', preset: 'element-social-mono-line', canvases: ['V'] });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.j.element.placements), ['V']);
    for (const b of [{ function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: [] },
      { function: 'element-counter-row', preset: 'element-social-mono-line', canvases: ['H'] },
      { function: 'element-goal-bar', preset: 'x', canvases: ['H'] },
      { function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H'], overrides: { style: { shape: 'star' } } }]) {
      assert.equal((await call('POST', '/ui/api/elements/add', b)).status, 409, JSON.stringify(b));
    }
    assert.equal((await call('POST', '/ui/api/elements/add', { function: 'x', preset: 'y', canvases: ['H'], evil: 1 })).status, 400);
    r = await call('GET', '/ui/api/elements', {});
    assert.equal(r.j.elements.length, 2);
    assert.deepEqual(r.j.handles, ['twitch']);
    assert.ok(!JSON.stringify(r.j).includes('fixture-twitch'), 'handles never in the answer');
    assert.equal(catalogueView(cat).filter((f) => f.ready).length, 13);
    r = await call('POST', '/ui/api/elements/enable', { id, on: false });
    assert.equal(r.j.element.enabled, false);
    assert.equal((await call('POST', '/ui/api/elements/remove', { id })).status, 200);
    assert.equal((await call('POST', '/ui/api/elements/remove', { id })).status, 404);
    assert.equal((await call('POST', '/ui/api/elements/remove', { id: '../x' })).status, 400);
    const store = createInstanceStore({ dataDir, catalogue: cat });
    assert.equal(store.read().elements.length, 1);
    assert.deepEqual(instancesProblems(JSON.parse(readFileSync(store.file, 'utf8'))), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('instance store: a broken file reads as empty, never throws', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-store-'));
  try {
    const store = createInstanceStore({ dataDir, catalogue: cat });
    assert.deepEqual(store.read(), { version: 1, elements: [] });
    mkdirSync(path.dirname(store.file), { recursive: true });
    writeFileSync(store.file, '{ not json');
    assert.deepEqual(store.read(), { version: 1, elements: [] });
    assert.deepEqual(createInstanceStore({}).read(), { version: 1, elements: [] });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('checkValue: an unknown $ref is a problem (parity with ajv), the style ref is followed', () => {
  assert.equal(checkValue({ $ref: 'other.schema.json' }, {}, cat).length, 1);
  assert.deepEqual(checkValue({ $ref: 'element-style.schema.json' }, { sizePx: 20 }, cat), []);
  assert.equal(checkValue({ $ref: 'element-style.schema.json' }, { sizePx: 2 }, cat).length, 1);
});

function routeCall(routes) {
  return async (method, route, body) => {
    let out = null;
    const handled = await routes.handle(method, route, body, {}, (_res, status, j) => { out = { status, j }; });
    return handled ? out : null;
  };
}

test('flag elements off: every POST answers 404 elements-off; the list still answers with on: false', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-off-'));
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, flags: { isOn: () => false }, handles: () => ({}) }));
    for (const r of ['/ui/api/elements/add', '/ui/api/elements/remove', '/ui/api/elements/enable']) {
      assert.deepEqual(await call('POST', r, { function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H'], id: 'el-abcd1234' }), { status: 404, j: { error: 'elements-off' } }, r);
    }
    assert.equal((await call('GET', '/ui/api/elements', {})).j.on, false);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('queue: parallel adds are written one at a time, none is lost', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-queue-'));
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}) }));
    const rs = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/ui/api/elements/add', { function: 'element-text-label', preset: 'element-label-glow', canvases: ['H'] })));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(createInstanceStore({ dataDir, catalogue: cat }).read().elements.length, 12);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('remove: the last element on a canvas leaves the empty layer unless the click asks removeLayers', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-rm-'));
  const asked = [];
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ensureLayers: async () => ({ added: 0 }), removeLayers: async (c) => { asked.push(c); return { removed: c.length, note: 'Removed' }; } }));
    const a = (await call('POST', '/ui/api/elements/add', { function: 'element-text-label', preset: 'element-label-glow', canvases: ['H', 'V'] })).j.element.id;
    const b = (await call('POST', '/ui/api/elements/add', { function: 'element-text-label', preset: 'element-label-glow', canvases: ['V'] })).j.element.id;
    let r = await call('POST', '/ui/api/elements/remove', { id: a });
    assert.deepEqual(r.j.emptyCanvases, ['H']);
    assert.match(r.j.layers.note, /click Remove layer/);
    assert.deepEqual(asked, [], 'nothing removed without the click');
    r = await call('POST', '/ui/api/elements/remove', { id: b, removeLayers: true });
    assert.deepEqual(r.j.emptyCanvases, ['V']);
    assert.deepEqual(asked, [['V']]);
    assert.equal((await call('POST', '/ui/api/elements/remove', { id: b, removeLayers: 'yes' })).status, 400);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('project layer ops: live re-checked right before the save; the note names the layer and scene', async () => {
  const base = createProject({ name: 'T' });
  base.scenes[0].name = 'Main';
  let saved = null;
  const mk = (lives) => {
    const host = { calls: [], async call(m, p) { this.calls.push(m); if (m === 'host.status') return { live: lives.shift() }; return {}; } };
    return { host, ops: projectLayerOps({ projectSync: { status: () => ({ file: 'f' }), reload() {} }, host, loadProject: () => ({ project: structuredClone(saved ?? base) }),
      saveProject: (_f, p) => { saved = p; }, validateProject, addLayerParams: async (_h, p) => p, newId }) };
  };
  let { ops } = mk([false, true]);
  let r = await ops.ensureLayers(['H']);
  assert.equal(r.added, 0);
  assert.match(r.note, /after the stream/);
  assert.equal(saved, null, 'went live between the checks: nothing saved');
  ({ ops } = mk([false, false]));
  r = await ops.ensureLayers(['H', 'V']);
  assert.equal(r.added, 2);
  assert.equal(r.note, 'Added layer Elements H and Elements V to scene Main.');
  assert.equal(saved.scenes[0].layers.length, 2);
  ({ ops } = mk([true]));
  assert.match((await ops.removeLayers(['H'])).note, /while live/);
  const m = mk([false]);
  r = await m.ops.removeLayers(['H']);
  assert.equal(r.note, 'Removed layer Elements H from scene Main.');
  assert.deepEqual(saved.scenes[0].layers.map((l) => l.name), ['Elements V']);
  assert.ok(m.host.calls.includes('layers.remove'));
});
// ---- E2: CTA pill, stickers, image badge ----

test('E2 presets: CTA pill 4, confetti sticker 3 pointing at !confetti, support sticker 3, image badge 3', () => {
  const by = (fn) => [...cat.presets.values()].filter((p) => p.function === fn);
  // D523 TP3: the theme packs add one CTA pill each (Solar Obsidian, Geiger Bunker); the E2 four stay
  assert.equal(by('element-cta-pill').filter((p) => !/-(solar-obsidian|geiger-bunker)$/.test(p.id)).length, 4);
  assert.equal(by('element-cta-pill').length, 6);
  const st = by('element-sticker');
  assert.equal(st.filter((p) => p.params.text.includes('{command}') && p.params.command === '!confetti').length, 3);
  assert.equal(st.filter((p) => /Subscribe and support/.test(p.params.text)).length, 3);
  assert.equal(by('element-image-badge').length, 3);
  const cta = cat.functions.get('element-cta-pill').params.defaults;
  assert.deepEqual([cta.showEverySec, cta.showForSec], [600, 8], 'every 10 min for 8 s (D463)');
});

test('sticker: {command} replaced; command editable per instance and checked', () => {
  const mk = (over) => elementsDoc({ catalogue: cat, canvas: 'H', instances: { version: 1, elements: [inst({ function: 'element-sticker', preset: 'element-sticker-confetti-burst', ...over })] } });
  assert.equal(mk({}).elements[0].text, 'Type !confetti to pop the confetti');
  assert.equal(mk({ overrides: { command: '!party' } }).elements[0].text, 'Type !party to pop the confetti');
  assert.equal(mk({ overrides: { command: 'party; rm' } }).elements.length, 0, 'not a chat command: left out');
});

test('page: CTA pill shown and hidden as the server says (visible); sticker icons; text stays text', () => {
  const d = fakeDom();
  const stage = d.el('div');
  const r = UE.createRenderer(stage, d.doc, d.win);
  const cdoc = docFor('H', COUNTS, {}, [inst({ function: 'element-cta-pill', preset: 'element-cta-classic-pill', overrides: { showEverySec: 60, showForSec: 8, text: '<b>x</b>' } })]);
  assert.equal(cdoc.elements[0].visible, true, 'no scheduler: on');
  assert.equal(cdoc.elements[0].showEverySec, undefined, 'timing stays on the server');
  r.apply(cdoc);
  const n = stage.children[0];
  assert.ok(n.classList.contains('is-in') && n.classList.contains('loop-wiggle') && n.classList.contains('pf-youtube'));
  assert.match(n.textContent, /<b>x<\/b>Subscribe for more/);
  assert.ok(n.textContent.includes('Subscribed'));
  d.advance(60000); assert.ok(n.classList.contains('is-in'), 'no page timer');
  r.apply({ ...cdoc, elements: [{ ...cdoc.elements[0], visible: false }] });
  assert.ok(!n.classList.contains('is-in') && n.classList.contains('is-leaving'));
  r.apply(cdoc);
  assert.ok(n.classList.contains('is-in') && stage.children[0] === n, 'same node shown again');
  r.apply({ on: true, elements: [] });
  const s = docFor('H', COUNTS, {}, [inst({ id: 'el-ssss1111', function: 'element-sticker', preset: 'element-sticker-support-sparkle', overrides: { showEverySec: 0 } })]);
  r.apply(s);
  const sn = stage.children.find((c) => c.attrs['data-id'] === 'el-ssss1111');
  assert.ok(sn.classList.contains('is-in'), 'showEverySec 0: always on');
  assert.equal(s.elements[0].visible, undefined, 'not timed: no visible field');
  assert.equal(sn.querySelectorAll('spark').length, 2);
  assert.equal(sn.querySelectorAll('arrow').length, 1);
  assert.equal(UE.cleanElement({ id: 'el-iiii1111', kind: 'image-badge', src: 'https://x.invalid/a.png' }), null, 'image only from the element image route');
  assert.equal(UE.cleanElement({ id: 'el-iiii1111', kind: 'image-badge', src: '/_ujwalam/element-images/../x.png' }), null);
  assert.equal(UE.cleanElement({ id: 'el-iiii1111', kind: 'image-badge', src: '/_ujwalam/element-images/logo.png', heightPx: 5000 }).heightPx, 1080);
});

test('image badge: import COPIES an assets-listed image (original kept), drawn only when the file exists; route serves it flat', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'elements-img-'));
  const assetsDir = path.join(tmp, 'assets');
  const dataDir = path.join(tmp, 'data');
  mkdirSync(path.join(assetsDir, 'logos'), { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(path.join(assetsDir, 'logos', 'My Logo.PNG'), png);
  writeFileSync(path.join(assetsDir, 'clip.mp4'), 'x');
  try {
    const call = routeCall(createElementsRoutes({ dataDir, assetsDir, catalogue: cat, handles: () => ({}) }));
    assert.equal((await call('POST', '/ui/api/elements/import-image', { rel: '../outside.png' })).status, 409);
    assert.equal((await call('POST', '/ui/api/elements/import-image', { rel: 'clip.mp4' })).status, 409, 'video is not an image badge');
    const r = await call('POST', '/ui/api/elements/import-image', { rel: 'logos/My Logo.PNG' });
    assert.equal(r.status, 200);
    assert.match(r.j.image, /^my-logo-[0-9a-f]{8}\.png$/, 'short content hash in the name');
    const img = r.j.image;
    assert.equal((await call('POST', '/ui/api/elements/import-image', { rel: 'logos/My Logo.PNG' })).j.image, img, 'same picture: same file');
    writeFileSync(path.join(assetsDir, 'logos', 'my-logo.png'), Buffer.from('89504e470d0a1a0a00', 'hex'));
    const r2 = await call('POST', '/ui/api/elements/import-image', { rel: 'logos/my-logo.png' });
    assert.notEqual(r2.j.image, img, 'a different picture never overwrites');
    assert.deepEqual(readFileSync(path.join(dataDir, 'elements', 'images', img)), png);
    assert.ok(existsSync(path.join(assetsDir, 'logos', 'My Logo.PNG')), 'original never moved');
    assert.ok((await call('GET', '/ui/api/elements', {})).j.images.includes(img));
    const el = inst({ function: 'element-image-badge', preset: 'element-image-glow', overrides: { image: img } });
    assert.equal(elementsDoc({ catalogue: cat, canvas: 'H', instances: { version: 1, elements: [el] } }).elements.length, 0, 'file not listed: left out');
    const d = elementsDoc({ catalogue: cat, canvas: 'H', instances: { version: 1, elements: [el] }, images: new Set([img]) });
    assert.equal(d.elements[0].src, `/_ujwalam/element-images/${img}`);
    const s = createStaticServer({ root: tmp, port: 0, elementImagesDir: path.join(dataDir, 'elements', 'images') });
    const port = await s.listen();
    try {
      const ok = await get(port, `/_ujwalam/element-images/${img}`);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers['content-type'], 'image/png');
      for (const bad of ['/_ujwalam/element-images/..%2fx.png', '/_ujwalam/element-images/a/b.png', '/_ujwalam/element-images/x.html', '/_ujwalam/element-images/none.png']) {
        assert.ok([400, 403, 404].includes((await get(port, bad)).status), bad);
      }
    } finally { await s.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
// ---- E3: one scheduler for H and V, rotation groups, shared budget and regions ----------------------------------------

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}
const cta = (over = {}) => inst({ id: 'el-cta00001', function: 'element-cta-pill', preset: 'element-cta-classic-pill', overrides: { showEverySec: 60, showForSec: 8 }, ...over });
const stick = (over = {}) => inst({ id: 'el-stk00001', function: 'element-sticker', preset: 'element-sticker-confetti-burst', overrides: { showEverySec: 60, showForSec: 8 },
  placements: { H: { x: 0.98, y: 0.3, anchor: 'tr' }, V: { x: 0.5, y: 0.7, anchor: 'bc' } }, ...over });
const ctaPl = { placements: { H: { x: 0.6, y: 0.1, anchor: 'tc' }, V: { x: 0.5, y: 0.16, anchor: 'tc' } } };

function serve(elements, c, guards = null) {
  const sch = createElementScheduler({ now: c.now, guards });
  sch.tick([]); // started earlier: these elements are added later and show at once
  const fn = elementsJsonFn({ catalogue: cat, instances: () => ({ version: 1, elements }), handles: () => ({ twitch: 'fixture-twitch', youtube: 'fixture-youtube', kick: 'fixture-kick' }) }, { isOn: () => true }, { json: () => COUNTS }, sch);
  const vis = (cv, id) => fn(cv).elements.find((e) => e.id === id)?.visible;
  return { sch, fn, vis };
}

test('E3 scheduler: a timed element shows at once for showForSec, then every showEverySec; H and V always agree', () => {
  const c = clock();
  const { vis } = serve([cta(ctaPl)], c);
  const both = () => { const h = vis('h', 'el-cta00001'); const v = vis('v', 'el-cta00001'); assert.equal(h, v, 'H and V in step'); return h; };
  assert.equal(both(), true);
  c.advance(7999); assert.equal(both(), true);
  c.advance(2); assert.equal(both(), false);
  c.advance(51000); assert.equal(both(), false);
  c.advance(1000); assert.equal(both(), true, 'back 60 s after it was shown');
  for (let i = 0; i < 200; i++) { c.advance(997); both(); }
});

test('E3 scheduler: item rotation index is shared by H and V and steps every rotateSec', () => {
  const c = clock();
  const bar = inst({ function: 'element-social-bar', preset: 'element-social-rotate' });
  const { fn } = serve([bar], c);
  const idx = (cv) => fn(cv).elements[0].rotateIndex;
  assert.deepEqual([idx('h'), idx('v')], [0, 0]);
  c.advance(6000); assert.deepEqual([idx('h'), idx('v')], [1, 1]);
  c.advance(12000); assert.deepEqual([idx('h'), idx('v')], [0, 0], 'three handles wrap');
});

test('E3 rotation groups: members take turns one at a time, in id order, sharing one slot', () => {
  const c = clock();
  const a = cta({ id: 'el-grpa0001', group: 'promo', ...ctaPl });
  const b = cta({ id: 'el-grpb0001', group: 'promo', ...ctaPl, preset: 'element-cta-dark-glass' });
  assert.deepEqual(instancesProblems({ version: 1, elements: [a, b] }), []);
  assert.ok(instancesProblems({ version: 1, elements: [{ ...a, group: 'Bad Group!' }] }).length);
  const { vis } = serve([a, b], c);
  const state = () => ['el-grpa0001', 'el-grpb0001'].map((id) => { const h = vis('h', id); assert.equal(h, vis('v', id)); return h; });
  assert.deepEqual(state(), [true, false], 'same spot: no overlap problem, one at a time');
  c.advance(8001); assert.deepEqual(state(), [false, false]);
  c.advance(52000); assert.deepEqual(state(), [false, true], 'next member on the next cycle');
  c.advance(8001); c.advance(52000); assert.deepEqual(state(), [true, false]);
});

test('E3 rotation group of static elements: back-to-back turns of GROUP_TURN_SEC', () => {
  const c = clock();
  const a = inst({ id: 'el-lbla0001', function: 'element-text-label', preset: 'element-label-keycap', group: 'labels' });
  const b = inst({ id: 'el-lblb0001', function: 'element-text-label', preset: 'element-label-glow', group: 'labels' });
  const { vis } = serve([a, b], c);
  assert.deepEqual([vis('h', 'el-lbla0001'), vis('h', 'el-lblb0001')], [true, false]);
  c.advance(10001); assert.deepEqual([vis('h', 'el-lbla0001'), vis('h', 'el-lblb0001')], [false, true]);
});

test('E3 regions: a timed show never overlaps a static element or another show; it waits, then gives up the turn', () => {
  const c = clock();
  // the CTA placed over the counter row (static): it may not show
  const counter = inst();
  const over = cta({ placements: { H: { x: 0.5, y: 0, anchor: 'tc' }, V: { x: 0.5, y: 0.1, anchor: 'tc' } } });
  const { sch, vis } = serve([counter, over], c);
  assert.equal(vis('h', 'el-cta00001'), false, 'blocked by the static counter row');
  c.advance(30001); vis('h', 'el-cta00001');
  assert.equal(sch.stats().skipped, 1, 'gave up after half a cycle');
  assert.ok(sch.stats().byReason['static-element'] >= 1);
  // two timed elements on the same spot: the second waits until the first is gone
  const c2 = clock();
  const x = cta({ id: 'el-ctax0001', ...ctaPl });
  const y = cta({ id: 'el-ctay0001', ...ctaPl, overrides: { showEverySec: 120, showForSec: 8 } });
  const s2 = serve([x, y], c2);
  assert.deepEqual([s2.vis('h', 'el-ctax0001'), s2.vis('h', 'el-ctay0001')], [true, false]);
  c2.advance(8001); s2.vis('h', 'el-ctax0001');
  assert.deepEqual([s2.vis('h', 'el-ctax0001'), s2.vis('h', 'el-ctay0001')], [false, true], 'queued, then shown; never stacked');
});

test('E3 shared budget and regions with the effect guards: shows take a budget stamp and block effects in their area', () => {
  const c = clock();
  const config = loadGuardConfig('data/effects/guards.json');
  const guards = createEffectGuards({ config, now: c.now });
  // the CTA sits in the top edge strip, where the chat-charge effect plays
  const { vis } = serve([cta(ctaPl)], c, guards);
  assert.equal(vis('h', 'el-cta00001'), true);
  assert.equal(guards.stats().budgetUsed, 0, 'element shows take no effects-budget stamp');
  assert.equal(guards.elementHolds(), 1);
  const charge = guards.gate({ name: 'charge', source: 'rule' });
  assert.equal(charge.allow, false, 'an effect never stacks on a showing element');
  c.advance(9000); guards.tick();
  assert.equal(guards.gate({ name: 'charge', source: 'rule' }).allow, true, 'free again after the show (and exit)');
  // and an effect running in the area holds the next show back
  const c3 = clock();
  const g3 = createEffectGuards({ config, now: c3.now });
  assert.equal(g3.gate({ name: 'charge', source: 'rule' }).allow, true);
  const s3 = serve([cta(ctaPl)], c3, g3);
  assert.equal(s3.vis('h', 'el-cta00001'), false, 'waits for the effect');
  c3.advance(700); assert.equal(s3.vis('h', 'el-cta00001'), true, 'shows once the effect is over');
  assert.ok(approxRect('cta-pill', 'H', ctaPl.placements.H)[1] < 0.204, 'test premise: the CTA is inside the edge strip');
});

test('E3 schedule entries: only enabled, drawable instances; rects per canvas', () => {
  const e = scheduleEntries({ catalogue: cat, instances: { version: 1, elements: [inst(), cta({ enabled: false }), inst({ id: 'el-soc00001', function: 'element-social-bar', preset: 'element-social-rotate' })] }, handles: {} });
  assert.deepEqual(e.map((x) => x.id), ['el-abcd1234'], 'disabled and handle-less left out');
  assert.deepEqual(e[0].rects.map((r) => r.canvas), ['H', 'V']);
  for (const r of e[0].rects) assert.ok(r.r.every((n) => n >= 0 && n <= 1));
});

test('E3 review: element budget is separate; full element budget refuses reserve() while effects still run', () => {
  const c = clock();
  const config = loadGuardConfig('data/effects/guards.json');
  const g = createEffectGuards({ config, now: c.now, elementBudget: { maxPerMinute: 2 } });
  const far = [{ canvas: 'H', r: [0.4, 0.4, 0.05, 0.05] }];
  const a = g.reserve({ name: 'el-a', rects: far, durationMs: 100 });
  const b = g.reserve({ name: 'el-b', rects: far, durationMs: 100 });
  assert.ok(a.ok && b.ok && typeof a.id === 'number' && a.id !== b.id);
  assert.deepEqual(g.reserve({ name: 'el-c', rects: far, durationMs: 100 }), { ok: false, reason: 'element-budget' });
  assert.equal(g.gate({ name: 'charge', source: 'rule' }).allow, true, 'effects keep their own budget');
  assert.equal(g.stats().budgetUsed, 1, 'only the effect counted');
});

test('E3 review: release(id) frees the area at once; the scheduler releases on removal and flag off', () => {
  const c = clock();
  const config = loadGuardConfig('data/effects/guards.json');
  const g = createEffectGuards({ config, now: c.now });
  const top = [{ canvas: 'H', r: [0.3, 0.05, 0.3, 0.05] }];
  const h = g.reserve({ name: 'el-a', rects: top, durationMs: 60000 });
  assert.equal(g.gate({ name: 'charge', source: 'rule' }).allow, false);
  assert.equal(g.release(h.id), true);
  assert.equal(g.release(h.id), false, 'unknown id: no-op');
  assert.equal(g.gate({ name: 'charge', source: 'rule' }).allow, true);
  // scheduler: element removed -> hold freed; flag off -> all freed
  const c2 = clock();
  const g2 = createEffectGuards({ config, now: c2.now });
  let list = [cta(ctaPl)];
  let on = true;
  const sch = createElementScheduler({ now: c2.now, guards: g2 });
  sch.tick([]);
  const fn = elementsJsonFn({ catalogue: cat, instances: () => ({ version: 1, elements: list }), handles: () => ({}) }, { isOn: () => on }, { json: () => COUNTS }, sch);
  fn('h'); assert.equal(g2.elementHolds(), 1);
  list = []; fn('h'); assert.equal(g2.elementHolds(), 0, 'removed: released');
  list = [cta(ctaPl)]; fn('h'); assert.equal(g2.elementHolds(), 1);
  on = false; fn('h'); assert.equal(g2.elementHolds(), 0, 'flag off: released');
});

test('E3 review: rects keep their canvas: an H effect only checks H rects, a V effect only V', () => {
  const c = clock();
  const g = createEffectGuards({ config: loadGuardConfig('data/effects/guards.json'), now: c.now });
  assert.ok(g.reserve({ name: 'el-v', rects: [{ canvas: 'V', r: [0.3, 0.05, 0.3, 0.05] }], durationMs: 60000 }).ok);
  assert.equal(g.gate({ name: 'charge', source: 'rule', canvas: 'h' }).allow, true, 'H effect ignores a V-only hold');
  c.advance(2000);
  assert.equal(g.gate({ name: 'charge', source: 'rule', canvas: 'v' }).allow, false, 'V effect meets it');
});

test('E3 review: a timed element shows once right away on first add, then repeats every showEverySec; the clock moves only while a page polls', () => {
  const c = clock();
  const sch = createElementScheduler({ now: c.now });
  const fn = elementsJsonFn({ catalogue: cat, instances: () => ({ version: 1, elements: [cta(ctaPl)] }), handles: () => ({}) }, { isOn: () => true }, { json: () => COUNTS }, sch);
  const vis = () => fn('h').elements[0].visible;
  assert.equal(vis(), true, 'first add: shows once right away');
  assert.equal(sch.stats().shown, 1);
  c.advance(8001); assert.equal(vis(), false, 'hides after showForSec');
  c.advance(51998); assert.equal(vis(), false);
  c.advance(2); assert.equal(vis(), true, 'second show one cycle after first');
  assert.equal(sch.stats().shown, 2);
  c.advance(3_600_000); assert.equal(sch.stats().shown, 2, 'no poll, no shows');
});

// ---- E4: studio panel routes ------------------------------------------------------------------------------------------

test('E4 routes: update (preset, overrides, group, canvases) saves only what resolves; a new canvas gets its layer', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-e4-'));
  const ensured = [];
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({ twitch: 'x' }), ensureLayers: async (c) => { ensured.push(c); return { added: c.length, note: `Added layer Elements ${c.join(' and ')} to scene Main.` }; } }));
    const a = await call('POST', '/ui/api/elements/add', { function: 'element-cta-pill', preset: 'element-cta-classic-pill', canvases: ['H'], group: 'promo' });
    assert.equal(a.status, 200);
    assert.equal(a.j.element.group, 'promo');
    const id = a.j.element.id;
    const u = await call('POST', '/ui/api/elements/update', { id, preset: 'element-cta-dark-glass', overrides: { text: 'Join in', showEverySec: 300 }, canvases: ['H', 'V'], group: '' });
    assert.equal(u.status, 200, JSON.stringify(u.j));
    assert.equal(u.j.element.preset, 'element-cta-dark-glass');
    assert.equal(u.j.element.group, undefined, "'' clears the group");
    assert.deepEqual(u.j.element.canvases, ['H', 'V']);
    assert.ok(u.j.element.placements.V, 'new canvas: default spot');
    assert.deepEqual(ensured.at(-1), ['V'], 'only the new canvas gets a layer');
    assert.equal(u.j.layers.note, 'Added layer Elements V to scene Main.');
    assert.equal((await call('POST', '/ui/api/elements/update', { id, preset: 'element-nope' })).status, 409);
    assert.equal((await call('POST', '/ui/api/elements/update', { id, group: 'Bad Group' })).status, 409);
    assert.equal((await call('POST', '/ui/api/elements/update', { id, evil: 1 })).status, 400);
    assert.equal((await call('POST', '/ui/api/elements/update', { id: 'el-none0000' })).status, 404);
    const g = await call('GET', '/ui/api/elements', {});
    assert.equal(g.j.elements[0].preset, 'element-cta-dark-glass');
    assert.equal(g.j.elements[0].overrides.text, 'Join in');
    const fn = g.j.catalogue.find((f) => f.id === 'element-cta-pill');
    assert.ok(fn.editable.includes('text') && fn.editable.includes('showEverySec'));
    assert.ok(fn.presets[0].params.style.weight >= 400, 'presets carry resolved params for the style preview');
    assert.equal(g.j.previewUrls, null, 'no overlay server: no preview');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('E4 routes: remove-layers only for canvases with no element left; previewUrls are 127.0.0.1 with preview=1', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-e4b-'));
  const removed = [];
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), overlayPorts: async () => ({ staticPort: 4321, feedPort: 4322 }),
      removeLayers: async (c) => { removed.push(c); return { removed: c.length, note: `Removed layer Elements ${c.join(' and ')} from scene Main.` }; } }));
    const a = await call('POST', '/ui/api/elements/add', { function: 'element-text-label', preset: 'element-label-keycap', canvases: ['H', 'V'] });
    assert.equal((await call('POST', '/ui/api/elements/remove-layers', { canvases: ['H'] })).status, 409, 'H still has an element');
    await call('POST', '/ui/api/elements/update', { id: a.j.element.id, canvases: ['V'] });
    const r = await call('POST', '/ui/api/elements/remove-layers', { canvases: ['H', 'V'] });
    assert.equal(r.status, 200);
    assert.deepEqual(removed, [['H']], 'only the empty canvas');
    assert.equal(r.j.layers.note, 'Removed layer Elements H from scene Main.');
    assert.equal((await call('POST', '/ui/api/elements/remove-layers', { canvases: ['X'] })).status, 400);
    const g = await call('GET', '/ui/api/elements', {});
    assert.deepEqual(g.j.previewUrls, { H: 'http://127.0.0.1:4321/overlays/ujwalam-elements/index.html?canvas=h&preview=1', V: 'http://127.0.0.1:4321/overlays/ujwalam-elements/index.html?canvas=v&preview=1' });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

// ---- Phase 1 & Phase 2: reliability, host reconciliation, mtime cache, off-air placeholder, placements ----

test('ensureLayers: reconciles missing host layer after transient addFromProject failure and surfaces refusals honestly', async () => {
  const base = createProject({ name: 'T' });
  base.scenes[0].name = 'Main';
  let saved = null;
  let hostLayers = [];
  let failAdd = true;
  const host = {
    calls: [],
    async call(m, p) {
      this.calls.push(m);
      if (m === 'host.status') return { live: false };
      if (m === 'layers.list') return { layers: hostLayers };
      if (m === 'layers.addFromProject') {
        if (failAdd) throw new Error('overlay-busy');
        hostLayers.push({ id: p.layer });
        return { ok: true };
      }
      return {};
    },
  };
  const ops = projectLayerOps({
    projectSync: { status: () => ({ file: 'f' }), reload() {} },
    host,
    loadProject: () => ({ project: structuredClone(saved ?? base) }),
    saveProject: (_f, p) => { saved = p; },
    validateProject,
    addLayerParams: async (_h, p) => p,
    newId,
  });
  // First add: saved to project, but host.addFromProject fails transiently
  const r1 = await ops.ensureLayers(['H']);
  assert.equal(r1.added, 1);
  assert.match(r1.note, /overlay-busy/);
  assert.equal(saved.scenes[0].layers.length, 1);
  assert.equal(hostLayers.length, 0);
  // Second add while still failing: surfaces honest refusal instead of silently returning { added: 0 }
  const r2 = await ops.ensureLayers(['H']);
  assert.equal(r2.added, 0);
  assert.match(r2.note, /overlay-busy/);
  // Third add once host recovers: reconciles the existing project layer into the running host!
  failAdd = false;
  const r3 = await ops.ensureLayers(['H']);
  assert.equal(r3.added, 1);
  assert.equal(r3.note, 'Added layer Elements H to scene Main.');
  assert.equal(hostLayers.length, 1);
  // Fourth add: already in both project and host -> no-op
  const r4 = await ops.ensureLayers(['H']);
  assert.equal(r4.added, 0);
  assert.equal(r4.note, undefined);
});

test('createMtimeCache: caches unchanged file and invalidates immediately on write without TTL lag', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'elements-mtime-'));
  try {
    const store = createInstanceStore({ dataDir: dir, catalogue: cat });
    let reads = 0;
    const readCached = createMtimeCache(store.file, () => { reads += 1; return store.read(); });
    assert.equal(readCached().elements.length, 0);
    assert.equal(readCached().elements.length, 0);
    assert.equal(reads, 1, 'cached while missing');
    store.add({ function: 'element-text-label', preset: 'element-label-glow', canvases: ['H'] });
    assert.equal(readCached().elements.length, 1, 'immediately invalidated on write');
    assert.equal(reads, 2);
    assert.equal(readCached().elements.length, 1);
    assert.equal(reads, 2, 'cached again when unchanged');
    store.add({ function: 'element-cta-pill', preset: 'element-cta-classic-pill', canvases: ['H'] });
    assert.equal(readCached().elements.length, 2, 'immediately invalidated on second write');
    assert.equal(reads, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('renderer: off-air (live: false) shows dashed placeholder chip for missing counter-row and goal-bar; on air (live: true) hides them', () => {
  const d = fakeDom();
  const patchQs = (n) => {
    n.querySelector = (sel) => n.querySelectorAll(sel)[0] ?? null;
    const orig = n.appendChild.bind(n);
    n.appendChild = (c) => { patchQs(c); return orig(c); };
    return n;
  };
  const origCreate = d.doc.createElement;
  d.doc.createElement = (tag) => patchQs(origCreate(tag));
  const stage = patchQs(d.el('div'));
  const r = UE.createRenderer(stage, d.doc, d.win);

  const missingCounters = { on: false };
  const goalInst = inst({ id: 'el-goal0001', function: 'element-goal-bar', preset: 'element-goal-follow-thin', overrides: { goal: 500 } });
  const offAirDoc = JSON.parse(JSON.stringify(elementsDoc({ catalogue: cat, instances: { version: 1, elements: [inst(), goalInst] }, canvas: 'H', counters: missingCounters, live: false })));
  assert.equal(offAirDoc.live, false);
  r.apply(offAirDoc);
  const cNode = stage.children.find((n) => n.attrs['data-id'] === 'el-abcd1234');
  const gNode = stage.children.find((n) => n.attrs['data-id'] === 'el-goal0001');
  assert.ok(cNode.classList.contains('is-preview-placeholder'), 'off-air counter-row shows placeholder chip');
  assert.ok(!cNode.querySelectorAll('item')[0].classList.contains('is-hidden'), 'first item visible in off-air placeholder');
  assert.ok(gNode.classList.contains('is-preview-placeholder'), 'off-air goal-bar shows placeholder chip');
  assert.ok(!gNode.classList.contains('is-unknown'), 'off-air goal-bar is not display:none');

  // Switch to on air (live: true): both hide missing counts immediately!
  const onAirDoc = { ...offAirDoc, live: true };
  r.apply(onAirDoc);
  assert.ok(!cNode.classList.contains('is-preview-placeholder'));
  assert.ok(cNode.querySelectorAll('item').every((it) => it.classList.contains('is-hidden')), 'on-air counter-row hides missing items');
  assert.ok(!gNode.classList.contains('is-preview-placeholder'));
  assert.ok(gNode.classList.contains('is-unknown'), 'on-air goal-bar hidden when count unknown');
});

test('Phase 2 placements: store.update and /ui/api/elements/update validate x/y [0,1], scale [0.25,3.0], anchors and normalize aliases', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'elements-place-'));
  try {
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}) }));
    const a = await call('POST', '/ui/api/elements/add', { function: 'element-text-label', preset: 'element-label-glow', canvases: ['H', 'V'] });
    const id = a.j.element.id;
    // Valid update with lowercase keys and ml/mc/mr anchor alias
    const ok = await call('POST', '/ui/api/elements/update', {
      id,
      placements: { h: { x: 0.25, y: 0.75, anchor: 'ml', scale: 1.5 }, v: { x: 0.5, y: 0.2, anchor: 'mc', scale: 0.5 } },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.j));
    assert.deepEqual(ok.j.element.placements.H, { x: 0.25, y: 0.75, anchor: 'cl', scale: 1.5 });
    assert.deepEqual(ok.j.element.placements.V, { x: 0.5, y: 0.2, anchor: 'c', scale: 0.5 });
    assert.deepEqual(instancesProblems(JSON.parse(readFileSync(path.join(dataDir, 'elements', 'instances.json'), 'utf8'))), []);
    // Invalid placements refused
    for (const bad of [
      { H: { x: -0.1, y: 0.5 } },
      { H: { x: 1.1, y: 0.5 } },
      { H: { x: 0.5, y: 0.5, scale: 0.2 } },
      { H: { x: 0.5, y: 0.5, scale: 3.5 } },
      { H: { x: 0.5, y: 0.5, anchor: 'zz' } },
      { X: { x: 0.5, y: 0.5 } },
      {},
    ]) {
      assert.equal((await call('POST', '/ui/api/elements/update', { id, placements: bad })).status, 409, JSON.stringify(bad));
    }
    assert.equal((await call('POST', '/ui/api/elements/update', { id, placements: 'bad' })).status, 400);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('elementPixelBoxes & placementFromPixelBox: round-trip position, pure move keeps exact scale, disabled skipped', () => {
  const el = inst({
    id: 'el-cta1',
    function: 'element-cta-pill',
    preset: 'element-cta-dark-glass',
    canvases: ['H', 'V'],
    placements: { H: { x: 0.6, y: 0.1, anchor: 'tc', scale: 1.25 }, V: { x: 0.5, y: 0.2, anchor: 'c', scale: 1 } },
  });
  const disabled = inst({ id: 'el-off1', enabled: false, canvases: ['H'] });
  const boxes = elementPixelBoxes({ elements: [el, disabled] }, 'H');
  assert.equal(boxes.length, 1, 'disabled element skipped');
  const box = elementPixelBox(el, 'H');
  assert.deepEqual(boxes[0], box);
  // Pure move keeps exact prior scale without drift.
  const moved = placementFromPixelBox(el, 'H', { x: box.x + 192, y: box.y + 108, width: box.width, height: box.height });
  assert.equal(moved.scale, 1.25);
  assert.equal(moved.anchor, 'tc');
  assert.ok(Math.abs(moved.x - 0.7) < 0.002 && Math.abs(moved.y - 0.2) < 0.002, JSON.stringify(moved));
  // Resize clamps cleanly to [0.25, 3.0].
  const tiny = placementFromPixelBox(el, 'H', { x: 0, y: 0, width: 10, height: 10 });
  assert.equal(tiny.scale, 0.25);
  const huge = placementFromPixelBox(el, 'H', { x: 0, y: 0, width: 5000, height: 2000 });
  assert.equal(huge.scale, 3);
});

test('Track A: profileHandles discord fallback, editable platform/counter, Kick goal preset', () => {
  assert.deepEqual(profileHandles({ handles: { twitch: 'tw' }, links: { discord: 'discord.gg/fixture' } }), { twitch: 'tw', discord: 'discord.gg/fixture' });
  assert.deepEqual(profileHandles({ handles: { discord: 'direct-discord' }, links: { discord: 'discord.gg/fallback' } }), { discord: 'direct-discord' });
  assert.deepEqual(profileHandles({ links: { discord: 'https://discord.gg/url-rejected', youtube: 'ignored' } }), {});
  const view = catalogueView(cat);
  const goalFn = view.find((f) => f.id === 'element-goal-bar');
  const ctaFn = view.find((f) => f.id === 'element-cta-pill');
  assert.ok(goalFn.editable.includes('platform') && goalFn.editable.includes('counter'));
  assert.ok(ctaFn.editable.includes('platform'));
  const kickGoal = resolveParams(cat, { function: 'element-goal-bar', preset: 'element-goal-kick-thin' });
  assert.equal(kickGoal.params.platform, 'kick');
  assert.equal(kickGoal.params.counter, 'followers');
});

test('Track A: event-list detail formatting (superchat, resub, membership, redemption)', () => {
  const ev = createElementEvents();
  ev.onEvent({ kind: 'alert.superchat', platform: 'youtube', amount: 5, currency: 'USD', user: { displayName: 'ViewerOne' } });
  ev.onEvent({ kind: 'alert.superchat', platform: 'youtube', amount: 500, currency: 'JPY', user: { displayName: 'ViewerTwo' } });
  ev.onEvent({ kind: 'alert.resub', platform: 'twitch', tier: '1000', months: 3, user: { displayName: 'ViewerThree' } });
  ev.onEvent({ kind: 'alert.membership', platform: 'youtube', months: 1, user: { displayName: 'ViewerFour' } });
  ev.onEvent({ kind: 'alert.redemption', platform: 'twitch', reward: 'Hydrate!', user: { displayName: 'ViewerFive' } });
  const list = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [inst({ function: 'element-event-list', preset: 'element-events-stack' })] }, canvas: 'H', events: ev }).elements[0];
  assert.deepEqual(list.items.map((i) => [i.verb, i.detail]), [
    ['redeemed', 'Hydrate!'],
    ['became a member', '1 month'],
    ['subscribed', '3 months'],
    ['sent a tip', '\u00a5500'],
    ['sent a tip', '$5.00'],
  ]);
});

test('Track A: text-label platform accent, ticker platform items & social fallback, CSS tokens', () => {
  const handles = { twitch: 'fixture-tw', youtube: 'fixture-yt', kick: 'fixture-kick', discord: 'discord.gg/fixture' };
  const socialWithHandles = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [inst({ function: 'element-ticker', preset: 'element-ticker-social' })] }, canvas: 'H', handles }).elements[0];
  assert.deepEqual(socialWithHandles.items, [
    { text: 'fixture-tw', platform: 'twitch' },
    { text: 'fixture-yt', platform: 'youtube' },
    { text: 'fixture-kick', platform: 'kick' },
    { text: 'discord.gg/fixture', platform: 'discord' },
  ]);
  const socialFallback = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [inst({ function: 'element-ticker', preset: 'element-ticker-social' })] }, canvas: 'H', handles: {} }).elements[0];
  assert.equal(socialFallback.items.length, 3, 'falls back to preset messages when handles are empty');
  assert.equal(socialFallback.items[0].text, 'Welcome to the stream');

  // elements.js preserves platform on text-label and ticker items
  const cleanLabel = UE.cleanElement({ id: 'el-abcd1234', kind: 'text-label', text: 'Latest: ViewerOne', platform: 'kick' });
  assert.equal(cleanLabel.platform, 'kick');
  const cleanTicker = UE.cleanElement({ id: 'el-abcd1234', kind: 'ticker', mode: 'scroll', items: [{ text: 'fixture-tw', platform: 'twitch' }] });
  assert.equal(cleanTicker.items[0].platform, 'twitch');

  const d = fakeDom();
  const labelNode = UE.build(d.doc, cleanLabel);
  assert.ok(labelNode.classList.contains('pf-kick'));
  const tickerNode = UE.build(d.doc, cleanTicker);
  assert.ok(tickerNode.querySelectorAll('pf-twitch').length >= 1);

  for (const p of ['instagram', 'tiktok', 'x', 'twitch', 'youtube', 'kick', 'discord']) {
    assert.ok(html.includes(`--platform-${p}`), `CSS token for ${p}`);
  }
});

test('Track A: now-playing file bridge (writeNowPlaying / readNowPlaying / elementsDoc / musicRoutes)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'elements-np-'));
  try {
    assert.equal(readNowPlaying(dir), null);
    assert.equal(writeNowPlaying(dir, { playing: true, title: 'Lobby Chill', artist: 'Scene music' }), true);
    assert.deepEqual(readNowPlaying(dir), { title: 'Lobby Chill', artist: 'Scene music' });
    assert.ok(existsSync(path.join(dir, NOW_PLAYING_FILE)));

    const npInst = inst({ function: 'element-now-playing', preset: 'element-now-playing-vinyl' });
    const playingDoc = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [npInst] }, canvas: 'H', nowPlaying: () => readNowPlaying(dir) });
    assert.equal(playingDoc.elements.length, 1);
    assert.equal(playingDoc.elements[0].title, 'Lobby Chill');
    assert.equal(playingDoc.elements[0].artist, 'Scene music');

    const cleanNp = UE.cleanElement(playingDoc.elements[0]);
    assert.equal(cleanNp.artist, 'Scene music');

    writeNowPlaying(dir, { playing: false });
    assert.equal(readNowPlaying(dir), null);
    const stoppedDoc = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [npInst] }, canvas: 'H', nowPlaying: () => readNowPlaying(dir) });
    assert.equal(stoppedDoc.elements.length, 0, 'hides cleanly when stopped');

    // musicRoutes.syncNowPlaying bridges host music.status into now-playing.json
    let hostMusic = { playing: true, mood: 'lobby' };
    const mr = createMusicRoutes({ host: { call: async () => hostMusic }, json: () => {}, dataDir: dir });
    await mr.syncNowPlaying();
    const np1 = readNowPlaying(dir);
    assert.ok(np1 && np1.title.length > 0 && np1.artist === 'Scene music');
    hostMusic = { playing: false, mood: '' };
    await mr.syncNowPlaying();
    assert.equal(readNowPlaying(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Track A: createLiveStateSync transitions, refreshes before stale, and fails safely offline', async () => {
  let t = 1000;
  const calls = [];
  let fail = false;
  const sync = createLiveStateSync({
    now: () => t,
    refreshMs: 5000,
    setState: async (state) => {
      calls.push(state);
      if (fail) throw new Error('event-core-offline');
    },
  });
  const offOutputs = { sinks: [{ id: 'youtube-h', kind: 'stream', state: 'idle' }] };
  const liveOutputs = { sinks: [{ id: 'youtube-h', kind: 'stream', state: 'live' }] };

  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline']);
  assert.equal(sync.state().lastState, 'offline');

  // Unchanged within refreshMs: no extra call
  t += 2000;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline']);

  // Transition to live: sent immediately
  t += 500;
  sync.observe(liveOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live']);

  // Unchanged after refreshMs: refreshed to keep action gate from going stale
  t += 5000;
  sync.observe(liveOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live']);

  // Offline / failing event-core: never throws, retries on next tick
  fail = true;
  t += 1000;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live', 'offline']);
  assert.equal(sync.state().lastState, 'live', 'failed call does not overwrite lastState');

  fail = false;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live', 'offline', 'offline']);
  assert.equal(sync.state().lastState, 'offline');
});
