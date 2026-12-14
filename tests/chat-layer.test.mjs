// SPDX-License-Identifier: GPL-3.0-or-later
// The chat layer (D535, user request 2026-12-14): the chat list page (safe DOM, caps, filters, timing and flash limits),
// the model and the Settings routes (save, reset, persistence across a restart, the add-layers flow, the preview
// address), the page's looks answer through the overlay server, and the default places (clear of the aiming middle,
// above the tickers, inside the V safe zone left and right).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createProject, newId, validateProject } from '../services/project/index.mjs';
import { projectLayerOps } from '../services/studio-ui/elements-routes.mjs';
import { createChatLayerRoutes, chatPreviewUrl } from '../services/studio-ui/chat-layer-routes.mjs';
import { chatLayerOptions, chatLayerPage, loadChatLayer, withChatLayer } from '../services/looks/chat-layer.mjs';
import { createOverlayLooks, LOOK_PAGES } from '../services/looks/overlays.mjs';
import { createStaticServer, LOOK_PAGE_NAMES } from '../services/overlay-server/static.mjs';
import { OVERLAY_FLAGS, OWN_OVERLAYS_DIR } from '../services/overlay-server/index.mjs';
import { overlayUrls } from '../app/host/lib/project.mjs';
import { loadBuildRules } from '../services/scene-builder/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_DIR = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-chat-list');
const JS = readFileSync(path.join(PAGE_DIR, 'chat.js'), 'utf8');
const HTML = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
const FN = JSON.parse(readFileSync(path.join(REPO, 'registry', 'functions', 'chat-list-rail.json'), 'utf8'));
const MODEL = loadChatLayer();

// ---------- a tiny fake DOM: enough for the list (children, classList, textContent, style) ----------
class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.className = ''; this.textContent = ''; this.parentNode = null; this.props = {}; this.style = { setProperty: (k, v) => { this.props[k] = v; } }; }
  get classList() {
    const el = this;
    const list = () => el.className.split(/\s+/).filter(Boolean);
    return { add: (c) => { if (!list().includes(c)) el.className = [...list(), c].join(' '); }, remove: (c) => { el.className = list().filter((x) => x !== c).join(' '); }, contains: (c) => list().includes(c) };
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  get text() { return this.textContent + this.children.map((c) => c.text).join(''); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}
const doc = { createElement: (t) => new El(t) };
const api = (() => { const ctx = vm.createContext({ URLSearchParams }); vm.runInContext(JS, ctx); return ctx.UjwChatList; })();
function harness(opts = {}) {
  let clock = 10_000;
  const timers = [];
  const list = new El('ol');
  const chat = api.createChatList(list, { doc, now: () => clock,
    setTimeout: (fn, ms) => { timers.push({ fn, at: clock + ms }); return timers.length; }, clearTimeout: (i) => { if (timers[i - 1]) timers[i - 1].fn = null; } });
  chat.apply(api.resolveOptions(new URLSearchParams(opts.query ?? ''), opts.look ?? null));
  const tick = (ms) => { clock += ms; for (const t of timers) if (t.fn && t.at <= clock) { const f = t.fn; t.fn = null; f(); } };
  return { list, chat, tick };
}
const msg = (o = {}) => ({ platform: 'twitch', name: 'ViewerOne', text: 'hello', roles: [], ...o });

describe('chat list page', () => {
  test('styles: the page, the registry function, the presets and the Settings data list the same 8 styles', () => {
    assert.deepEqual([...api.STYLES], FN.params.schema.properties.style.enum);
    assert.deepEqual(MODEL.styles.map((s) => s.id), [...api.STYLES]);
    assert.equal(api.STYLES.length, 8);
    for (const s of api.STYLES) {
      const id = s === 'classic-rail' ? 'chat-list' : `chat-list-${s}`;
      const p = JSON.parse(readFileSync(path.join(REPO, 'registry', 'presets', `${id}.json`), 'utf8'));
      assert.equal(p.params.style, s, id);
      assert.equal(p.function, 'chat-list-rail');
      assert.match(HTML, new RegExp(`\\.s-${s} \\.msg`), `the page has CSS for ${s}`);
    }
    // the Settings page's small preview needs a hint for every style (a bad hint is dropped, never passed on)
    assert.ok(MODEL.styles.every((s) => s.preview && /^#[0-9a-f]{6,8}$/i.test(s.preview.plate) && s.preview.enter), 'each style has a preview hint');
    assert.equal(new Set(MODEL.styles.map((s) => s.preview.enter)).size, 8, 'each style moves its own way in the preview');
    assert.deepEqual({ ...api.DEFAULTS }, FN.params.defaults, 'the page ships the function defaults');
  });

  test('timing: every entrance under 600 ms, every exit under 400 ms, also every ms in the page CSS', () => {
    for (const [s, t] of Object.entries(api.TIMING)) {
      assert.ok(t.enter > 0 && t.enter < 600, `${s} enter ${t.enter}`);
      assert.ok(t.exit > 0 && t.exit < 400, `${s} exit ${t.exit}`);
    }
    const style = HTML.slice(HTML.indexOf('<style>'), HTML.indexOf('</style>'));
    const ms = [...style.matchAll(/(\d+)ms/g)].map((m) => Number(m[1]));
    assert.ok(ms.length > 10);
    assert.ok(ms.every((x) => x < 600), `CSS durations ${ms.join(',')}`);
    // tactical-hud: delay 180 + wipe 320 is its whole entrance
    assert.ok(180 + 320 <= api.TIMING['tactical-hud'].enter);
  });

  test('flash rule: the neon flicker has 2 dips and starts at most once a second (at most 2 flashes a second)', () => {
    const kf = /@keyframes nf-flicker \{([^\n]+)\}/.exec(HTML)[1];
    const ops = [...kf.matchAll(/opacity: ([\d.]+)/g)].map((m) => Number(m[1]));
    let dips = 0;
    for (let i = 1; i < ops.length; i++) if (ops[i] < ops[i - 1] - 0.1) dips += 1;
    assert.equal(dips, api.FLASHES_PER_FLICKER);
    assert.ok(api.FLASHES_PER_FLICKER * (1000 / api.FLICKER_GAP_MS) <= 3);
    assert.ok(FN.flashesPerSec >= api.FLASHES_PER_FLICKER * (1000 / api.FLICKER_GAP_MS) && FN.flashesPerSec <= 3);
    const { chat, list, tick } = harness({ query: 'style=neon-flicker&lines=12' });
    for (let i = 0; i < 30; i++) { chat.add(msg({ text: `m${i}` })); tick(120); }
    const starts = chat.flickers();
    for (const t of starts) assert.ok(starts.filter((x) => x >= t && x < t + 1000).length <= 1, 'one flicker per second at most');
    assert.ok(list.children.some((c) => c.classList.contains('fx-soft')), 'the others fade in softly');
  });

  test('safe page: no markup sinks, no links, no remote loads, colours from tokens only', () => {
    for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', "createElement('a')", "createElement('img')", 'href']) assert.ok(!JS.includes(bad), bad);
    assert.ok(!/https?:\/\//.test(HTML.replace(/<!--[\s\S]*?-->/g, '')), 'no remote address in the page');
    assert.ok(!/(ws|http):\/\/(?!' \+ host)/.test(JS.replace(/^\s*\/\/.*$/gm, '')), 'the only socket is the loopback feed');
    const style = HTML.slice(HTML.indexOf('<style>'), HTML.indexOf('</style>'));
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(style) && !/rgba?\(/.test(style) && !/hsla?\(/.test(style), 'no colour literals: theme tokens only');
  });

  test('text: controls and direction marks removed, white space collapsed, name 24 and message 180 characters', () => {
    assert.equal(api.clean('a‮b\u0007c​d  \n e', 50), 'abcd e');
    const long = api.clean('x'.repeat(400), api.TEXT_MAX);
    assert.equal(Array.from(long).length, 180);
    assert.ok(long.endsWith('…'));
    assert.equal(Array.from(api.clean('\u{1F525}'.repeat(30), api.NAME_MAX)).length, 24, 'emoji count as one character, never split');
    const { chat, list } = harness();
    chat.add(msg({ name: '<img src=x onerror=alert(1)>'.repeat(3), text: '<b>bold</b> https://example.invalid/x' }));
    const li = list.children[0];
    assert.ok(li.all().every((n) => ['LI', 'SPAN'].includes(n.tagName)), 'spans only: no img, no a');
    assert.equal(li.all().find((n) => n.className === 'msg__name').textContent, `${'<img src=x onerror=alert(1)>'.slice(0, 23)}…`);
    assert.equal(li.all().find((n) => n.className === 'msg__text').textContent, '<b>bold</b> https://example.invalid/x', 'shown as text, never as markup or a link');
  });

  test('feed: Twitch, YouTube and Kick envelopes are read; roles from badges; anything else is ignored', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(api.parseEnvelope({ event: { source: 'Twitch', type: 'ChatMessage' }, data: { text: 'hi', user: { name: 'A', badges: [{ name: 'moderator' }] } } }))), // the page runs in its own vm realm
      { platform: 'twitch', name: 'A', text: 'hi', roles: ['moderator'] });
    assert.equal(api.parseEnvelope({ event: { source: 'YouTube', type: 'Message' }, data: { message: 'yo', user: { name: 'B' } } }).text, 'yo');
    assert.equal(api.parseEnvelope({ event: { source: 'Kick', type: 'ChatMessage' }, data: { text: 'k', user: { name: 'C' } } }).platform, 'kick');
    assert.equal(api.parseEnvelope({ event: { source: 'Twitch', type: 'Follow' }, data: { text: 'x' } }), null);
    assert.equal(api.parseEnvelope({ event: { source: 'Other', type: 'ChatMessage' }, data: { text: 'x' } }), null);
    assert.equal(api.parseEnvelope({ event: { source: 'Twitch', type: 'ChatMessage' }, data: { user: {} } }), null);
    assert.equal(api.parseEnvelope(null), null);
    assert.match(JS, /request: 'Subscribe'.*Twitch: \['ChatMessage'\], YouTube: \['Message'\], Kick: \['ChatMessage'\]/, 'the page subscribes to the three chat events');
  });

  test('filters: ! commands and bot names are hidden (on by default), roles get a tag and a highlight', () => {
    const o = api.resolveOptions(new URLSearchParams(''), null);
    assert.equal(api.hiddenWhy(msg({ text: '  !uptime' }), o), 'command');
    assert.equal(api.hiddenWhy(msg({ name: 'NightBot' }), o), 'bot', 'case-insensitive');
    assert.equal(api.hiddenWhy(msg({ text: ' \u0007 ' }), o), 'empty');
    assert.equal(api.hiddenWhy(msg(), o), '');
    const off = api.resolveOptions(new URLSearchParams('hideCommands=false&hideBots=someone'), null);
    assert.equal(api.hiddenWhy(msg({ text: '!uptime' }), off), '');
    assert.equal(api.hiddenWhy(msg({ name: 'nightbot' }), off), '');
    assert.equal(api.hiddenWhy(msg({ name: 'Someone' }), off), 'bot');
    assert.deepEqual({ ...api.roleOf(['subscriber', 'moderator']) }, { tag: 'MOD', cls: 'is-mod' });
    assert.equal(api.roleOf(['follower']), null);
    const { chat, list } = harness();
    chat.add(msg({ roles: ['vip'] }));
    assert.ok(list.children[0].classList.contains('is-vip'));
    assert.equal(list.children[0].all().find((n) => n.className === 'msg__role').textContent, 'VIP');
    assert.ok(list.className.includes('hl'));
  });

  test('options: the address wins over the saved look, the saved look over the defaults, every value clamped', () => {
    const look = { page: 'chat', options: { style: 'comic-pop', lines: '4', sizePx: '30' } };
    let o = api.resolveOptions(new URLSearchParams(''), look);
    assert.deepEqual([o.style, o.lines, o.sizePx], ['comic-pop', 4, 30]);
    o = api.resolveOptions(new URLSearchParams('style=holo-scan&lines=2'), look);
    assert.deepEqual([o.style, o.lines, o.sizePx], ['holo-scan', 2, 30]);
    o = api.resolveOptions(new URLSearchParams('style=evil&lines=999&sizePx=-5&holdSec=Infinity&widthPct=x&align=up&showPlatform=maybe&hideBots=%3Cb%3E'), null);
    assert.deepEqual([o.style, o.lines, o.sizePx, o.holdSec, o.widthPct, o.align, o.showPlatform, o.hideBots],
      ['classic-rail', 12, 14, 0, 100, 'left', true, api.DEFAULTS.hideBots]);
    assert.equal(api.resolveOptions(new URLSearchParams(''), { page: 'chat', options: ['x'] }).style, 'classic-rail', 'a bad answer is ignored');
  });

  test('list: most `lines` shown, a message leaves after holdSec and is gone after its exit, the switch hides it', () => {
    const { chat, list, tick } = harness({ query: 'lines=3&holdSec=2&style=glass-drift' });
    for (let i = 0; i < 5; i++) chat.add(msg({ text: `m${i}` }));
    assert.equal(chat.count(), 3);
    tick(api.TIMING['glass-drift'].exit + 50);
    assert.equal(list.children.length, 3, 'the pushed-out lines are removed after their exit');
    assert.deepEqual(list.children.map((c) => c.text.slice(-2)), ['m2', 'm3', 'm4']);
    tick(2000);
    assert.ok(list.children.every((c) => c.classList.contains('is-leaving')));
    tick(400);
    assert.equal(list.children.length, 0);
    assert.equal(list.props['--in'], `${api.TIMING['glass-drift'].enter}ms`);
    assert.equal(list.props['--sz'], '22px');
    chat.setOn(false);
    assert.equal(chat.add(msg()), '');
    assert.ok(list.className.includes('is-off'));
    chat.setOn(true);
    assert.equal(chat.add(msg()), 'shown');
    const h2 = harness({ query: 'showPlatform=false&align=right&highlightRoles=false' });
    assert.ok(h2.list.className.includes('no-plat') && h2.list.className.includes('align-right') && !h2.list.className.includes('hl'));
  });

  test('demo chat uses placeholder names only', () => {
    for (const d of api.DEMO) assert.match(d.name, /^(Viewer|Moderator|Member|Vip)[A-Za-z]*$/);
  });
});

// ---------- the model, the routes, persistence ----------
const routeCall = (routes) => async (method, route, body = null, query = '') => {
  let out = null;
  const res = { writeHead: (status) => { out = { status }; }, end: (s) => { out.j = JSON.parse(s); } };
  const handled = await routes.handle(method, route, body, res, new URLSearchParams(query));
  return handled ? out : null;
};
function project() {
  const p = createProject({ name: 'T' });
  p.scenes[0].name = 'Main';
  for (const n of ['Cinematic', 'Neon', 'Just chatting']) {
    const s = structuredClone(p.scenes[0]);
    s.id = newId('scene'); s.name = n; s.layers = [];
    p.scenes.push(s);
  }
  return p;
}
function layerOps(lives = []) {
  const st = { saved: null, base: project() };
  const host = { calls: [], async call(m, p) { this.calls.push([m, p]); if (m === 'host.status') return { live: lives.length ? lives.shift() : false }; return {}; } };
  const projectSync = { status: () => ({ file: 'f.json' }), reload() {} };
  const loadProject = () => ({ project: structuredClone(st.saved ?? st.base) });
  const ops = projectLayerOps({ projectSync, host, loadProject, saveProject: (_f, p) => { st.saved = p; }, validateProject, addLayerParams: async (_h, p) => p, newId });
  return { st, host, projectSync, loadProject, ensureLayers: ops.ensureLayers };
}

describe('chat layer settings', () => {
  test('save, refuse, reset; the values survive a restart (a new route instance) and other settings are kept', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-chatlayer-'));
    try {
      writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ other: 1, looks: { 'chat-effects': { 'cs-neural-shard': { params: { holdMs: 5000 } } } } }));
      let call = routeCall(createChatLayerRoutes({ dataDir }));
      const v0 = await call('GET', '/ui/api/chat-layer');
      assert.equal(v0.status, 200);
      assert.deepEqual(v0.j.values, FN.params.defaults);
      assert.deepEqual(v0.j.scenes, [], 'no project open');
      assert.equal(v0.j.controls.find((c) => c.key === 'style').labels.length, 8);
      assert.equal(v0.j.controls.find((c) => c.key === 'hideBots').kind, 'string');
      const bad = await call('POST', '/ui/api/chat-layer/save', { params: { lines: 99 } });
      assert.equal(bad.status, 400);
      assert.ok(bad.j.problems.length);
      assert.equal((await call('POST', '/ui/api/chat-layer/save', { params: { hideBots: '<script>' } })).status, 400);
      assert.equal((await call('POST', '/ui/api/chat-layer/save', { params: { evil: 1 } })).status, 400);
      const ok = await call('POST', '/ui/api/chat-layer/save', { params: { style: 'neon-flicker', lines: 4, hideCommands: false } });
      assert.equal(ok.status, 200);
      assert.deepEqual([ok.j.values.style, ok.j.values.lines, ok.j.values.hideCommands], ['neon-flicker', 4, false]);
      assert.deepEqual(ok.j.overridden.sort(), ['hideCommands', 'lines', 'style']);
      // restart: a fresh route instance reads the same file
      call = routeCall(createChatLayerRoutes({ dataDir }));
      const v1 = await call('GET', '/ui/api/chat-layer');
      assert.deepEqual([v1.j.values.style, v1.j.values.lines, v1.j.values.hideCommands], ['neon-flicker', 4, false]);
      const disk = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      assert.equal(disk.other, 1);
      assert.equal(disk.looks['chat-effects']['cs-neural-shard'].params.holdMs, 5000, 'other looks kept');
      assert.deepEqual(disk.looks['chat-layer']['chat-list'].params, { style: 'neon-flicker', lines: 4, hideCommands: false });
      // a value saved back to the default is not stored
      await call('POST', '/ui/api/chat-layer/save', { params: { lines: FN.params.defaults.lines } });
      assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).looks['chat-layer']['chat-list'].params.lines, undefined);
      const r = await call('POST', '/ui/api/chat-layer/reset', {});
      assert.deepEqual(r.j.values, FN.params.defaults);
      assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).looks['chat-layer'], undefined);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test('the page reads the saved values through /_ujwalam/looks.json?page=chat (and nothing else)', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-chatlayer-'));
    const root = mkdtempSync(path.join(os.tmpdir(), 'ujw-chatlayer-root-'));
    const looks = createOverlayLooks({ dataDir });
    const s = createStaticServer({ root, port: 0, ownOverlays: OWN_OVERLAYS_DIR, looksJson: (page) => looks.pageLooks(page) });
    const port = await s.listen();
    const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject));
    try {
      assert.ok(LOOK_PAGE_NAMES.includes('chat'));
      assert.equal(LOOK_PAGES.chat, 'ujwalam-chat-list');
      assert.ok(OVERLAY_FLAGS.includes('chat-layer'));
      let r = await get('/_ujwalam/looks.json?page=chat');
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).options.style, 'classic-rail');
      writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ looks: withChatLayer({}, MODEL, { style: 'card-stack', sizePx: 28 }) }));
      r = await get('/_ujwalam/looks.json?page=chat');
      assert.deepEqual([JSON.parse(r.body).options.style, JSON.parse(r.body).options.sizePx], ['card-stack', '28']);
      assert.equal((await get('/_ujwalam/looks.json?page=chat&x=1')).status, 404);
      const page = await get('/overlays/ujwalam-chat-list/index.html');
      assert.equal(page.status, 200);
      assert.match(page.body, /chat\.js/);
      assert.equal((await get('/overlays/ujwalam-chat-list/chat.js')).status, 200);
      assert.deepEqual(chatLayerOptions({ 'chat-layer': { 'chat-list': { params: { lines: 999, style: 'nope' } } } }, MODEL).lines, '12', 'a hand-edited value is clamped');
    } finally { await s.close?.(); rmSync(dataDir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });

  test('add-layers: Chat H and Chat V at the default places on each ticked scene; once only; never while live', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-chatlayer-'));
    try {
      const h = layerOps();
      const call = routeCall(createChatLayerRoutes({ dataDir, ...h }));
      const v = await call('GET', '/ui/api/chat-layer');
      assert.deepEqual(v.j.scenes.map((s) => [s.name, s.suggested]), [['Main', true], ['Cinematic', true], ['Neon', true], ['Just chatting', false]]);
      assert.equal((await call('POST', '/ui/api/chat-layer/add-layers', { scenes: [] })).status, 400);
      assert.equal((await call('POST', '/ui/api/chat-layer/add-layers', { scenes: ['no-such-scene'] })).status, 400);
      const ids = v.j.scenes.filter((s) => s.suggested).map((s) => s.id);
      const r = await call('POST', '/ui/api/chat-layer/add-layers', { scenes: ids });
      assert.equal(r.status, 200, JSON.stringify(r.j));
      assert.equal(r.j.added, 6, r.j.notes.join(' | '));
      const doc = h.st.saved;
      const ov = doc.overlays.find((o) => o.file.rel === 'ujwalam-chat-list/index.html');
      assert.ok(ov);
      for (const id of ids) {
        const sc = doc.scenes.find((s) => s.id === id);
        for (const c of ['h', 'v']) {
          const l = sc.layers.find((x) => x.name === `Chat ${c.toUpperCase()}`);
          assert.ok(l, `${sc.name} ${c}`);
          const cv = doc.canvases.find((x) => x.id === c);
          const f = MODEL.places[c];
          assert.deepEqual(l.placements[c], { visible: true, x: Math.round(f.x * cv.width), y: Math.round(f.y * cv.height), width: Math.round(f.width * cv.width), height: Math.round(f.height * cv.height) });
          assert.deepEqual([l.source.width, l.source.height], [l.placements[c].width, l.placements[c].height], 'the page is the size of its box');
          assert.equal(l.source.query, `canvas=${c}`);
          assert.equal(Object.keys(l.placements).length, 1, 'one canvas per layer');
        }
      }
      assert.equal(doc.scenes.find((s) => s.name === 'Just chatting').layers.length, 0, 'an unticked scene is left alone');
      assert.ok(validateProject(doc).ok);
      assert.equal(h.host.calls.filter(([m]) => m === 'layers.addFromProject').length, 6);
      assert.ok(h.host.calls.filter(([m]) => m === 'layers.addFromProject').every(([, p]) => ids.includes(p.scene)), 'each layer goes to its own scene');
      const again = await call('POST', '/ui/api/chat-layer/add-layers', { scenes: ids });
      assert.equal(again.j.added, 0);
      assert.ok(again.j.scenes.filter((s) => s.suggested).every((s) => s.has.H && s.has.V));
      // the feed scope: the chat page gets the display feed (full text and roles)
      const urls = overlayUrls(doc, { staticPort: 4100, feedPort: 4101 }).browserUrls;
      const chatUrl = urls[doc.scenes[0].layers.find((x) => x.name === 'Chat H').id];
      assert.match(chatUrl, /^http:\/\/127\.0\.0\.1:4100\/overlays\/ujwalam-chat-list\/index\.html\?canvas=h&/);
      assert.equal(new URL(chatUrl).searchParams.get('sbPath'), '/display');
      // live: nothing changes
      const live = layerOps([true]);
      const callLive = routeCall(createChatLayerRoutes({ dataDir, ...live }));
      const lr = await callLive('POST', '/ui/api/chat-layer/add-layers', { scenes: [live.st.base.scenes[0].id] });
      assert.equal(lr.j.added, 0);
      assert.match(lr.j.notes[0], /after the stream/);
      assert.equal(live.st.saved, null);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test('preview: the page address with placeholder chat on the running overlay server, else a plain refusal', async () => {
    const call = routeCall(createChatLayerRoutes({ dataDir: os.tmpdir(), ports: async () => ({ staticPort: 4100 }) }));
    const r = await call('GET', '/ui/api/chat-layer/preview', null, 'canvas=v&style=holo-scan');
    assert.deepEqual(r.j, { url: 'http://127.0.0.1:4100/overlays/ujwalam-chat-list/index.html?canvas=v&style=holo-scan&demo=1' });
    assert.equal((await call('GET', '/ui/api/chat-layer/preview', null, 'canvas=x')).status, 400);
    assert.equal((await call('GET', '/ui/api/chat-layer/preview', null, 'style=evil')).status, 400);
    const none = routeCall(createChatLayerRoutes({ dataDir: os.tmpdir(), ports: async () => null }));
    assert.equal((await none('GET', '/ui/api/chat-layer/preview', null, 'canvas=h')).status, 409);
    assert.equal(chatPreviewUrl({ staticPort: 0 }, MODEL, 'h', null), null);
  });
});

// ---------- the default places ----------
describe('chat layer default places', () => {
  const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const contains = (r, [x, y]) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
  const rectOf = (file, key) => { const l = JSON.parse(readFileSync(path.join(REPO, 'registry', 'presets', file), 'utf8')).params.layers.find((x) => x.key === key); return l.rect; };

  test('H: holds the user mark, clear of the aiming middle, above the ticker, a left column that only touches the game edge', () => {
    const h = MODEL.places.h;
    assert.ok(contains(h, [0.19, 0.72]), 'the user mark of 2026-12-14');
    // the aiming middle (user rule 2026-12-13 for pop-ups): x 0.34, y 0.3, 0.32 wide, 0.4 high
    assert.ok(!overlap(h, { x: 0.34, y: 0.3, width: 0.32, height: 0.4 }));
    assert.ok(h.y + h.height <= rectOf('scene-default-h.json', 'social-ticker').y, 'above the bottom ticker');
    const game = rectOf('scene-default-h.json', 'game');
    assert.ok(h.x + h.width - game.x <= 0.01, 'overlaps the game at most slightly, from the side');
    assert.ok(h.x >= 0 && h.y >= 0.5, 'lower-left, below the top-left logo');
  });

  test('V: holds the user mark, above the ticker, inside the Shorts safe zone left and right', () => {
    const v = MODEL.places.v;
    const safe = loadBuildRules().v.safeBox;
    assert.ok(contains(v, [0.20, 0.88]), 'the user mark of 2026-12-14');
    assert.ok(v.x >= safe.x - 1e-6 && v.x + v.width <= safe.x + safe.w + 1e-6, 'inside the safe zone left and right');
    assert.ok(v.y >= safe.y);
    assert.ok(v.y + v.height <= rectOf('scene-default-v.json', 'social-ticker').y, 'above the bottom ticker');
    // the user's mark sits below the Shorts safe bottom (D535 records this): the box goes no lower than the ticker
    assert.ok(v.y + v.height > safe.y + safe.h);
  });

  test('the layer page entry names the box-sized places', () => {
    const p = chatLayerPage(MODEL);
    assert.deepEqual([p.rel, p.layer, p.kind], ['ujwalam-chat-list/index.html', 'Chat', 'chat']);
    assert.deepEqual(p.place, MODEL.places);
  });
});
