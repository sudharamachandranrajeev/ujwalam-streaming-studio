// SPDX-License-Identifier: GPL-3.0-or-later
// CODM lucky draw overlay page (D526): static safety checks, and the page script run in node:vm on a tiny fake DOM with
// the manual clock (card timeline, entrance and exit limits, V safe area, preview cues, brake), plus the bridge scope,
// the studio route and the wiring. No browser, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createOverlayBridge } from '../services/overlay-server/bridge.mjs';
import { createLuckyDrawRoutes, LUCKY_DRAW_PAGE, luckyDrawLayers } from '../services/studio-ui/lucky-draw-routes.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_DIR = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-lucky-draw');
const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
const js = readFileSync(path.join(PAGE_DIR, 'luckydraw.js'), 'utf8');
const NOTE = 'Free entry · stream points only · no purchase · no prize value';

class El {
  constructor(tag, rootRef) {
    this.tag = tag; this.children = []; this.parent = null; this.className = ''; this._text = ''; this.anims = []; this.rootRef = rootRef;
    const style = {}; style.setProperty = (k, v) => { style[k] = v; }; this.style = style;
    this.classList = { add: (c) => { this.className = `${this.className} ${c}`.trim(); } };
    this.clientWidth = 0; this.clientHeight = 0;
  }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n === this.rootRef.root; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  animate(kf, opt) { const a = { effect: { target: this }, kf, opt, currentTime: 0, pause() {} }; this.anims.push(a); this.rootRef.anims.push(a); return a; }
  find(cls) { const out = []; const walk = (n) => { if (` ${n.className} `.includes(` ${cls} `)) out.push(n); n.children.forEach(walk); }; walk(this); return out; }
}

function load(query) {
  const ref = { root: null, anims: [], sockets: 0 };
  const root = new El('div', ref);
  root.clientWidth = query.includes('canvas=v') ? 1080 : 1920;
  root.clientHeight = query.includes('canvas=v') ? 1920 : 1080;
  ref.root = root;
  const ctx = {
    document: { getElementById: () => root, createElement: (t) => new El(t, ref) },
    location: { search: `?${query}` },
    URLSearchParams, TextDecoder, atob, console,
    performance: { now: () => 0 }, requestAnimationFrame: () => 0, setTimeout: () => 0,
    WebSocket: function WebSocket() { ref.sockets += 1; throw new Error('no network in tests'); },
    innerWidth: root.clientWidth, innerHeight: root.clientHeight,
  };
  vm.createContext(ctx);
  ctx.window = ctx;
  vm.runInContext(js, ctx, { filename: 'luckydraw.js' });
  return { t: ctx.__luckyDrawTest, root, ref };
}
const b64url = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// Array.from: keyframe lists come from the vm realm; copy them into this realm before deepEqual
const opacities = (kf) => Array.from(kf, (k) => k.opacity).filter((o) => o !== undefined);

test('safe DOM, no CDN, tokens only, loopback feed only, motion limits in the code', () => {
  const bare = html.replace(/<!--[\s\S]*?-->/g, '');
  const code = js.replace(/^\s*\/\/.*$/gm, '') + bare;
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
  assert.ok(!/https?:\/\//.test(js + bare), 'no remote URLs');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(bare), 'colours come from tokens');
  assert.match(bare, /\.\.\/\.\.\/brand\/tokens\.css/);
  assert.match(bare, /\/_ujwalam\/overlay-themes\.css/);
  assert.match(bare, /\/_ujwalam\/theme-follow\.js/);
  assert.match(js, /host === '127\.0\.0\.1' \|\| host === 'localhost'/);
  assert.match(js, /f\.type === 'luckydraw'/);
  assert.match(js, /ENTER_MAX = 580/);
  assert.match(js, /EXIT_MAX = 380/);
  assert.match(js, /top: 220 \/ 1920, bottom: 1 - 420 \/ 1920, right: 1 - 140 \/ 1080/);
});

test('no gambling words or casino visuals anywhere on the page (predict, draw, points only)', () => {
  const code = js.replace(/^\s*\/\/.*$/gm, '') + html.replace(/<!--[\s\S]*?-->/g, '');
  assert.doesNotMatch(code, /\b(bet|bets|betting|gambl\w*|wager\w*|odds|slots?|reels?|roulette|wheel|dice|jackpot|casino)\b/i);
  assert.ok(js.includes(NOTE), 'the free-entry note is the page default');
});

test('supply drop timeline: lands inside the entrance, opens, beams rise, item card, shout-out, exit, gone', () => {
  const { t, root, ref } = load('canvas=h&clock=manual');
  assert.equal(ref.sockets, 0, 'manual clock: no feed');
  assert.equal(t.cue('crate'), true);
  assert.equal(t.kind(), 'crate');
  const area = root.children[0];
  assert.equal(area.style.left, '1%');
  assert.equal(area.style.top, '12%');
  const txt = area.textContent;
  for (const s of ['SUPPLY DROP', 'LEGENDARY', 'Legend crate', '+600 points', 'SHOUT-OUT · A VIEWER', NOTE]) assert.ok(txt.includes(s), s);
  const [box] = area.find('ld-card');
  assert.ok(box.anims[0].opt.duration < 600, 'card entrance < 600 ms');
  const [crate] = area.find('ld-crate');
  assert.ok(crate.anims[0].opt.duration < 600, 'crate lands inside the entrance');
  const beams = area.find('ld-beam');
  const [item] = area.find('ld-item');
  assert.equal(beams.length, 3);
  t.step(1000);
  assert.ok(beams.every((b) => b.anims.length === 0), 'beams wait for the lid');
  assert.equal(item.anims.length, 0);
  t.step(800);
  assert.ok(beams.every((b) => b.anims.length === 1), 'beams rise after the lid opens');
  assert.equal(item.anims.length, 1, 'item card comes up');
  assert.equal(area.find('ld-crate-lid')[0].anims.length, 1);
  t.step(4100); // 5900 ms: past holdMs - exitMs (5840)
  const exit = box.anims.at(-1);
  assert.deepEqual(opacities(exit.kf), [1, 0]);
  assert.ok(exit.opt.duration < 400, 'exit < 400 ms');
  t.step(500);
  assert.equal(root.children.length, 0, 'card removed after holdMs');
  assert.equal(t.busy(), false);
  // no flash: every opacity track only rises or only falls (never blinks back), and beams take >= 250 ms to rise
  for (const a of ref.anims) {
    const o = opacities(a.kf);
    const up = o.every((v, i) => i === 0 || v >= o[i - 1]);
    const down = o.every((v, i) => i === 0 || v <= o[i - 1]);
    assert.ok(up || down, `monotonic opacity ${JSON.stringify(o)}`);
  }
  for (const b of beams) assert.ok(b.anims[0].opt.duration >= 250);
});

test('V canvas: the card stays inside the vertical safe area whatever the server sends', () => {
  const { t, root } = load('canvas=v&clock=manual');
  t.frame({ op: 'crate', seq: 4, rarity: 'rare', token: '--hud-cyan', item: 'Med kit', points: 120, rects: { h: [0, 0, 1, 1], v: [0, 0, 1, 1] } });
  const a = root.children[0];
  assert.ok(Math.abs(parseFloat(a.style.top) - (220 / 1920) * 100) < 1e-9);
  assert.ok(parseFloat(a.style.top) + parseFloat(a.style.height) <= (1 - 420 / 1920) * 100 + 1e-9);
  assert.ok(parseFloat(a.style.left) + parseFloat(a.style.width) <= (1 - 140 / 1080) * 100 + 1e-9);
  assert.match(root.className, /\bv\b/);
});

test('prediction panel: counts, the line, the result chips; points toast', () => {
  const { t, root } = load('canvas=h&clock=manual');
  t.cue('panel');
  const txt = root.textContent;
  for (const s of ['PREDICT THE MATCH', 'OPEN', 'WIN12', 'LOSS7', 'OVER 9.59', 'UNDER 9.54', NOTE]) assert.ok(txt.includes(s), s);
  t.frame({ op: 'panel', seq: 9, state: 'result', line: 9.5, counts: { win: 3, loss: 1, over: 2, under: 2 }, result: { outcome: 'win', kills: 12, overUnder: 'over', winners: 2, entries: 4, paid: 300 }, text: { title: 'MATCH RESULT', note: NOTE }, rects: { h: [0.01, 0.12, 0.245, 0.25], v: [0.02, 0.115, 0.38, 0.123] } });
  assert.equal(root.children.length, 1, 'a new card replaces the old one');
  const r = root.textContent;
  assert.ok(r.includes('WIN · 12 KILLS · OVER 9.5'));
  assert.ok(r.includes('2 of 4 predicted right · 300 points back'));
  assert.deepEqual(root.find('hit').map((c) => c.textContent), ['WIN3', 'OVER 9.52']);
  t.cue('toast');
  assert.ok(root.textContent.includes('A VIEWER · 1,250 points'));
});

test('off by seq, clear, brake 2 and bad frames', () => {
  const { t, root } = load('canvas=h&clock=manual');
  t.cue('crate');
  assert.equal(t.frame({ op: 'off', seq: 99 }), false, 'other card: ignored');
  assert.equal(t.frame({ op: 'off', seq: 1 }), true);
  t.step(200);
  assert.equal(root.children.length, 0);
  t.cue('panel');
  t.frame({ op: 'clear' });
  assert.equal(root.children.length, 0);
  t.brake(2);
  assert.equal(t.cue('crate'), false, 'nothing under brake 2');
  t.brake(0);
  assert.equal(t.frame({ op: 'crate', rects: { h: 'x' } }), false);
  assert.equal(t.frame({ op: 'nope' }), false);
  assert.equal(t.frame(null), false);
});

test('preview cues replay without opening the feed; bad preview is ignored', () => {
  const cue = { op: 'crate', rarity: 'epic', rarityLabel: 'EPIC', token: '--ember', item: 'Squad banner', points: 270, shoutout: true, name: 'A VIEWER', rects: { h: [0.01, 0.12, 0.245, 0.25], v: [0.02, 0.115, 0.38, 0.123] } };
  const p = load(`canvas=h&clock=manual&previewEvery=7000&preview=${b64url([cue, { ...cue, op: 'toast', points: 5 }])}`);
  assert.equal(p.ref.sockets, 0);
  p.t.step(50);
  assert.equal(p.t.kind(), 'crate');
  assert.ok(p.root.textContent.includes('Squad banner'));
  p.t.step(7000);
  assert.equal(p.t.kind(), 'toast');
  p.t.step(7000);
  assert.equal(p.t.kind(), 'crate', 'loops');
  const bad = load('canvas=h&clock=manual&preview=***');
  bad.t.step(100);
  assert.equal(bad.t.kind(), null);
});

test('bridge: luckydraw frames go to the effects scope only', () => {
  const bridge = createOverlayBridge();
  const eff = []; const disp = [];
  const conn = (b) => ({ closed: false, socket: { writableLength: 0 }, send: (s) => b.push(JSON.parse(s)), close() {}, onClose() {}, onText() {} });
  bridge.addClient(conn(eff), 'effects');
  bridge.addClient(conn(disp), 'display');
  bridge.publishLuckyDraw({ op: 'toast', seq: 1, name: 'A VIEWER', points: 5 });
  assert.ok(eff.some((f) => f.type === 'luckydraw'));
  assert.ok(!disp.some((f) => f.type === 'luckydraw'));
});

test('studio route adds the H and V layers through ensureLayers and reports presence', async () => {
  const calls = [];
  const routes = createLuckyDrawRoutes({ ensureLayers: async (c, p) => { calls.push([c, p]); return { added: 2 }; } });
  let code = 0; let body = '';
  const res = { writeHead: (c) => { code = c; }, end: (b) => { body = b; } };
  assert.equal(await routes.handle('POST', '/ui/api/lucky-draw/add-layers', {}, res), true);
  assert.deepEqual(calls, [[['H', 'V'], LUCKY_DRAW_PAGE]]);
  assert.deepEqual([code, JSON.parse(body)], [200, { ok: true, added: 2 }]);
  assert.equal(await routes.handle('GET', '/ui/api/lucky-draw', null, res), true);
  assert.deepEqual(JSON.parse(body), { canvases: { H: false, V: false } });
  assert.equal(await routes.handle('GET', '/ui/api/other', null, res), false);
  const doc = { activeScene: 's', overlays: [{ id: 'o', file: { base: 'overlays', rel: LUCKY_DRAW_PAGE.rel } }], scenes: [{ id: 's', layers: [{ type: 'browser', source: { overlay: 'o', query: 'canvas=v' } }] }] };
  assert.deepEqual(luckyDrawLayers(doc), { H: false, V: true });
});

test('overlay server, studio and Settings wire it like Chat Word Slam', () => {
  const idx = readFileSync(path.join(REPO, 'services', 'overlay-server', 'index.mjs'), 'utf8');
  assert.match(idx, /luckyDraw\?\.onPreempt\(p\)/);
  assert.match(idx, /luckyDraw\?\.onBrake\(v\.level\)/);
  assert.match(idx, /luckyDraw\.onGame\(d\)/);
  assert.match(idx, /name: 'lucky-draw', kinds: \['chat\.message', 'system\.livestate'\]/);
  const srv = readFileSync(path.join(REPO, 'services', 'studio-ui', 'server.mjs'), 'utf8');
  assert.match(srv, /luckyDrawRoutes\.handle\('GET'/);
  assert.match(srv, /luckyDrawRoutes\.handle\('POST'/);
  assert.match(srv, /livePlatformsWriter\.observe\(/);
  const qml = readFileSync(path.join(REPO, 'app', 'studio', 'qml', 'SettingsChat.qml'), 'utf8');
  assert.match(qml, /Api\.post\("ui\/api\/lucky-draw\/add-layers"/);
  for (const f of ['lucky-draw', 'lucky-draw-youtube', 'lucky-draw-twitch', 'lucky-draw-kick']) assert.match(qml, new RegExp(`fid: "${f}"`));
  assert.ok(qml.includes(NOTE), 'Settings shows the free-entry note');
  const dlg = readFileSync(path.join(REPO, 'app', 'studio', 'qml', 'SettingsDialog.qml'), 'utf8');
  assert.match(dlg, /chatPg\.loadLuckyDraw\(\)/);
});
