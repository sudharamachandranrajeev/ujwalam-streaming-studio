// SPDX-License-Identifier: GPL-3.0-or-later
// Settings previews while the studio runs (D527): GET /ui/api/overlay-preview gives the browser address of one overlay
// page that plays a look with the user's saved values. The page links come from the looks' own preview jobs; the
// address keeps to the rules the studio bridge checks again (app/studio/src/qml_bridge.cpp openOverlayPreview).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { loadChatEffects } from '../services/looks/chat.mjs';
import { loadMissionLooks } from '../services/looks/mission.mjs';
import { loadOverlayLooks } from '../services/looks/overlays.mjs';
import { loadRegistry } from '../services/looks/overrides.mjs';
import { createChatLooks } from '../services/studio-ui/looks-chat-routes.mjs';
import { createEffectLooks } from '../services/studio-ui/looks-effect-routes.mjs';
import { createMissionLooks } from '../services/studio-ui/looks-mission-routes.mjs';
import { PREVIEW_PATH_RE, PREVIEW_QUERY_MAX, PREVIEW_QUERY_RE, createOverlayPreviewRoutes, onCanvas, overlayPreviewUrl } from '../services/studio-ui/overlay-preview-routes.mjs';

const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-opv-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const previews = { request: () => ({ state: 'waiting' }), status: () => ({ state: 'none' }) };
const reg = loadRegistry();

function rig({ ports = { staticPort: 4455 } } = {}) {
  const dataDir = tmp();
  const fx = createEffectLooks({ dataDir, previews });
  const chat = createChatLooks({ dataDir, previews });
  const mission = createMissionLooks({ dataDir, previews, registry: reg, grades: () => [] });
  const routes = createOverlayPreviewRoutes({ ports: async () => ports,
    links: { 'game-effects': fx.pageLink, 'chat-effects': chat.pageLink, overlays: chat.pageLink, mission: mission.pageLink }, themeIds: () => ['tactical', 'solar-obsidian'] });
  const get = async (q) => {
    const res = { code: 0, body: null, writeHead(c) { this.code = c; }, end(s) { this.body = JSON.parse(s); } };
    const handled = await routes.handle('GET', '/ui/api/overlay-preview', new URLSearchParams(q), res);
    return { handled, code: res.code, body: res.body };
  };
  return { get, routes };
}
// the bridge's checks, the same as openOverlayPreview
function bridgeOk(url) {
  const u = new URL(url);
  const q = u.search.slice(1);
  return u.protocol === 'http:' && u.hostname === '127.0.0.1' && Number(u.port) >= 1 && !u.username && !u.password && !u.hash
    && PREVIEW_PATH_RE.test(u.pathname) && q.length <= PREVIEW_QUERY_MAX && PREVIEW_QUERY_RE.test(q);
}

describe('the address', () => {
  test('the canvas is swapped in the query, or added', () => {
    assert.equal(onCanvas('canvas=h&preview=x', 'v'), 'canvas=v&preview=x');
    assert.equal(onCanvas('canvas=horizontal&sb=0&test=1', 'v'), 'canvas=vertical&sb=0&test=1');
    assert.equal(onCanvas('demo=1&types=a%2Cb', 'v'), 'demo=1&types=a%2Cb&canvas=v');
    assert.equal(onCanvas('', 'h'), 'canvas=h');
    assert.equal(onCanvas('xcanvas=h', 'v'), 'xcanvas=h&canvas=v', 'only the canvas key itself');
  });
  test('only loopback, only an ujwalam page folder, only the safe query characters; no overlay server = null', () => {
    const u = overlayPreviewUrl({ staticPort: 4455 }, { rel: 'ujwalam-live-fx/index.html', query: 'canvas=h&preview=abc_-' }, 'v');
    assert.equal(u, 'http://127.0.0.1:4455/overlays/ujwalam-live-fx/index.html?canvas=v&preview=abc_-');
    assert.ok(bridgeOk(u));
    assert.equal(overlayPreviewUrl(null, { rel: 'ujwalam-live-fx/index.html', query: '' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 0 }, { rel: 'ujwalam-live-fx/index.html', query: '' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 4455 }, { rel: '../secret/index.html', query: '' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 4455 }, { rel: 'ujwalam-panel/other.html', query: '' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 4455 }, { rel: 'ujwalam-panel/index.html', query: 'a=<b>' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 4455 }, { rel: 'ujwalam-panel/index.html', query: 'a=%zz' }), null);
    assert.equal(overlayPreviewUrl({ staticPort: 4455 }, { rel: 'ujwalam-panel/index.html', query: `a=${'x'.repeat(PREVIEW_QUERY_MAX)}` }), null);
  });
});

describe('the route', () => {
  test('game effects: the live effects page with the cues; a live effect key works too; the kill stinger is heard', async () => {
    const s = rig();
    const r = await s.get('page=game-effects&id=kill-slam&canvas=h');
    assert.equal(r.code, 200);
    assert.match(r.body.url, /^http:\/\/127\.0\.0\.1:4455\/overlays\/ujwalam-live-fx\/index\.html\?canvas=h&preview=[A-Za-z0-9_-]+&previewEvery=\d+$/);
    assert.ok(bridgeOk(r.body.url));
    const st = await s.get('page=game-effects&id=kill-stinger&canvas=h');
    assert.equal(st.code, 200);
    const b64 = new URL(st.body.url).searchParams.get('preview');
    const cues = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    assert.equal(cues[0].effect, 'kill-stinger');
    assert.equal(cues[0].volume, undefined, 'the preview cue is not muted here: the page plays the user volume');
    const v = await s.get('page=game-effects&id=kill-slam&canvas=v');
    assert.match(v.body.url, /\?canvas=v&preview=/);
  });
  test('chat effects and alerts: the spotlight test card, the storm with test=1, the alert box demo', async () => {
    const s = rig();
    const cm = loadChatEffects();
    const sp = await s.get(`page=chat-effects&id=${cm.spotlight[0].id}&canvas=v`);
    assert.equal(sp.code, 200);
    assert.match(sp.body.url, /\/overlays\/ujwalam-chat-spotlight\/index\.html\?canvas=v&preview=/);
    const storm = await s.get(`page=chat-effects&id=${cm.storms[1].id}&canvas=v`);
    assert.equal(storm.code, 200);
    assert.match(storm.body.url, /\/overlays\/ujwalam-chat-storm\/index\.html\?canvas=vertical&sb=0&test=1/);
    assert.ok(bridgeOk(storm.body.url));
    const om = loadOverlayLooks();
    if (om.alerts) {
      const al = await s.get(`page=overlays&id=${om.alerts.id}&canvas=h`);
      assert.equal(al.code, 200);
      assert.match(al.body.url, /\/overlays\/ujwalam-alert-box\/index\.html\?demo=1/);
      assert.ok(bridgeOk(al.body.url));
    }
    const el = om.types[0]?.presets[0];
    if (el) assert.equal((await s.get(`page=overlays&id=${el.id}&canvas=h`)).code, 404, 'an element shows in the Elements panel preview');
  });
  test('mission: the Mission page plays a card; a mascot opens the Mascot page', async () => {
    const s = rig();
    const mm = loadMissionLooks({ registry: reg });
    const t = await s.get(`page=mission&id=${mm.tones[0].id}&canvas=h`);
    assert.equal(t.code, 200);
    assert.match(t.body.url, /\/overlays\/ujwalam-mission\/index\.html\?canvas=h&fire=mil-briefing$/);
    const sr = await s.get(`page=mission&id=${mm.sitrep[0].id}&canvas=v`);
    assert.match(sr.body.url, /\?canvas=v&fire=mil-sitrep$/);
    if (mm.mascots[0]) assert.match((await s.get(`page=mission&id=${mm.mascots[0].id}&canvas=v`)).body.url, /\/overlays\/ujwalam-mascot\/index\.html\?canvas=v$/);
  });
  test('theme: the info panel in that theme; only a theme the user can pick', async () => {
    const s = rig();
    const r = await s.get('page=theme&id=solar-obsidian&canvas=v');
    assert.equal(r.body.url, 'http://127.0.0.1:4455/overlays/ujwalam-panel/index.html?canvas=v&theme=solar-obsidian');
    assert.equal((await s.get('page=theme&id=geiger-bunker')).code, 404);
  });
  test('refused: bad words, unknown items, no overlay server; other routes are not handled', async () => {
    const s = rig();
    assert.equal((await s.get('page=game-effects&id=../x')).code, 400);
    assert.equal((await s.get('page=game-effects&id=kill-slam&canvas=x')).code, 400);
    assert.equal((await s.get('page=game-effects&id=no-such-effect')).code, 404);
    assert.equal((await s.get('page=camera-pops&id=grow')).code, 404);
    const off = rig({ ports: null });
    const r = await off.get('page=game-effects&id=kill-slam');
    assert.equal(r.code, 409);
    assert.equal(r.body.error, 'no-overlay');
    const res = { writeHead() { throw new Error('not handled'); }, end() {} };
    assert.equal(await s.routes.handle('POST', '/ui/api/overlay-preview', new URLSearchParams(), res), false);
    assert.equal(await s.routes.handle('GET', '/ui/api/other', new URLSearchParams(), res), false);
  });
});

describe('the studio server', () => {
  const get = (port, route, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: route, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let json = null; try { json = raw ? JSON.parse(raw) : null; } catch { json = null; } resolve({ status: res.statusCode, headers: res.headers, json }); });
    });
    r.on('error', reject);
    r.end();
  });
  test('GET /ui/api/overlay-preview answers a signed-in client from the overlay server ports; refused without a session', async () => {
    const dataDir = tmp();
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: async (m, p) => (m === 'overlay.status' ? { staticPort: 4455 } : fake.call(m, p)) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'o'.repeat(40);
    const srv = createStudioServer({ uiRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui'), core, host, launchKey: key, dataDir,
      flags: createFlags({ dataDir }), limits: { statusPollMs: 5000 }, log: () => {} });
    const { port } = await srv.listen();
    try {
      const anon = await get(port, '/ui/api/overlay-preview?page=game-effects&id=kill-slam&canvas=v');
      assert.notEqual(anon.status, 200, 'no session: refused');
      const login = await get(port, `/login?k=${key}`);
      const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0];
      const h = { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' };
      const fx = await get(port, '/ui/api/overlay-preview?page=game-effects&id=kill-slam&canvas=v', h);
      assert.equal(fx.status, 200, JSON.stringify(fx.json));
      assert.match(fx.json.url, /^http:\/\/127\.0\.0\.1:4455\/overlays\/ujwalam-live-fx\/index\.html\?canvas=v&preview=/);
      const th = await get(port, '/ui/api/overlay-preview?page=theme&id=solar-obsidian&canvas=h', h);
      assert.equal(th.status, 200, JSON.stringify(th.json));
      assert.equal(th.json.url, 'http://127.0.0.1:4455/overlays/ujwalam-panel/index.html?canvas=h&theme=solar-obsidian');
    } finally { await srv.close(); }
  });
});
