// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L3 (D517): Settings > Chat effect looks and Overlay and alert looks. The models (controls from the data and the
// registry, flash and brightness only calmer, clamps), the routes (save, refuse, reset, choices, graphic pick, previews on a
// click only, strict input), and the proof that the places where the effects run read the store: the Chat Spotlight
// runtime (next card), the elements doc (next poll) and the storm, charge and alert ports (/_ujwalam/looks.json, next play,\n// L3b), also on air.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHAT_CATEGORY, createChatLooks as createRuntimeChat, legacyQuery, loadChatEffects, resolveChat } from '../services/looks/chat.mjs';
import { OVERLAY_CATEGORY, alertsQuery, applyOverlayLooks, choiceKeyOf, createOverlayLooks, graphicKeyOf, loadOverlayLooks } from '../services/looks/overlays.mjs';
import { loadGuards, paramProblems, readLooks, writeLooks } from '../services/looks/overrides.mjs';
import { createChatLooks } from '../services/studio-ui/looks-chat-routes.mjs';
import { createChatSpotlight } from '../services/overlay-server/chat-spotlight.mjs';
import { createStaticServer } from '../services/overlay-server/static.mjs';
import { elementsJsonFn } from '../services/overlay-server/index.mjs';
import { IMAGES_DIR, importImage, loadCatalogue } from '../services/elements/index.mjs';
import { readdirSync } from 'node:fs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-l3-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const guards = loadGuards();
const cm = loadChatEffects();
const om = loadOverlayLooks();

function fakeRes() {
  const r = { code: 0, body: null, writeHead(c) { r.code = c; }, end(s) { r.body = s ? JSON.parse(s) : null; } };
  return r;
}
function rig() {
  const dataDir = tmp();
  const asked = [];
  const previews = { request: (j) => { asked.push(j); return { state: 'waiting' }; }, status: () => ({ state: 'none' }) };
  const routes = createChatLooks({ dataDir, previews });
  const call = async (method, route, body = null, q = null) => {
    const res = fakeRes();
    const handled = await routes.handle(method, route, body, res, q ? new URLSearchParams(q) : null);
    return { handled, ...res };
  };
  return { dataDir, asked, call };
}

describe('the models', () => {
  test('chat: 6 spotlight styles, the 8 storms plus the shared storm item, the charge; every shipped value is inside its control', () => {
    assert.equal(cm.spotlight.length, 6);
    assert.equal(cm.storms.length, 9);
    assert.equal(cm.charge.id, 'chat-charge');
    for (const it of [...cm.spotlight, ...cm.storms, cm.charge]) {
      const r = resolveChat(it, {}, guards);
      assert.deepEqual(paramProblems(r.controls, Object.fromEntries(r.controls.map((c) => [c.key, it.base[c.key]])), guards), [], it.id);
    }
    const shard = resolveChat(cm.spotlight[0], {}, guards).controls;
    assert.equal(shard.find((c) => c.key === 'exitMs').max, 360, 'exits stay under 400 ms');
    assert.ok(shard.find((c) => c.key === 'enterMs').max < 600, 'entrances stay under 600 ms');
  });

  test('a storm flash can only go calmer; a hand-written value past it is clamped in the page options', () => {
    const all = cm.storms.find((s) => s.id === 'chat-storm-pool');
    const flash = resolveChat(all, {}, guards).controls.find((c) => c.key === 'flash');
    assert.equal(flash.max, all.base.flash);
    assert.match(paramProblems([flash], { flash: all.base.flash + 0.1 }, guards).join(), /between/);
    const q = legacyQuery('ujwalam-chat-storm', { [CHAT_CATEGORY]: { 'chat-storm-pool': { params: { flash: 0.9 } } } }, cm, guards);
    assert.equal(Number(q.flash), all.base.flash);
  });

  test('overlays: 13 element types, each with its styles; the alert item', () => {
    assert.equal(om.types.length, 13);
    assert.ok(om.types.every((t) => t.presets.length > 0));
    assert.equal(om.alerts.id, 'alert-box');
  });
});

describe('routes', () => {
  test('page and item views; save, refuse past a limit, reset', async () => {
    const r = rig();
    const page = await r.call('GET', '/ui/api/look-settings/chat', null, 'page=chat-effects');
    assert.equal(page.code, 200);
    assert.equal(page.body.spotlight.length, 6);
    assert.equal(r.asked.length, 0, 'no preview renders without a click');
    const ok = await r.call('POST', '/ui/api/look-settings/chat/item', { op: 'save', page: 'chat-effects', id: 'cs-neural-shard', params: { holdMs: 4000 } });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body.overridden, ['holdMs']);
    const bad = await r.call('POST', '/ui/api/look-settings/chat/item', { op: 'save', page: 'chat-effects', id: 'cs-neural-shard', params: { exitMs: 900 } });
    assert.equal(bad.code, 400);
    assert.equal(readLooks(r.dataDir)[CHAT_CATEGORY]['cs-neural-shard'].params.exitMs, undefined, 'nothing saved');
    const reset = await r.call('POST', '/ui/api/look-settings/chat/item', { op: 'reset', page: 'chat-effects', id: 'cs-neural-shard' });
    assert.deepEqual(reset.body.overridden, []);
    const ov = await r.call('GET', '/ui/api/look-settings/chat', null, 'page=overlays');
    assert.equal(ov.body.types.length, 13);
  });

  test('strict input: unknown keys, pages, ids and modes are refused', async () => {
    const r = rig();
    for (const body of [
      { op: 'save', page: 'chat-effects', id: 'cs-neural-shard', params: { holdMs: 4000 }, extra: 1 },
      { op: 'save', page: 'nope', id: 'cs-neural-shard', params: {} },
      { op: 'save', page: 'chat-effects', id: '../x', params: { holdMs: 4000 } },
      { op: 'save', page: 'chat-effects', id: 'cs-neural-shard', params: { path: 'C:/x' } },
    ]) assert.ok([400, 404].includes((await r.call('POST', '/ui/api/look-settings/chat/item', body)).code), JSON.stringify(body));
    assert.equal((await r.call('POST', '/ui/api/look-settings/chat/choice', { page: 'chat-effects', group: 'spotlight', mode: 'fixed', ticked: ['a', 'b'] })).code, 400);
    assert.equal((await r.call('POST', '/ui/api/look-settings/chat/graphic', { page: 'overlays', kind: 'lower-third', item: 'C:/x.png' })).code, 400);
  });

  test('a preview renders only on a click, as a host page loop with the user values', async () => {
    const r = rig();
    const p = await r.call('POST', '/ui/api/look-settings/chat/preview', { page: 'chat-effects', id: 'chat-storm-red-lightning' });
    assert.equal(p.code, 200);
    assert.equal(r.asked.length, 1);
    assert.equal(r.asked[0].kind, 'host-page');
    assert.match(r.asked[0].query, /test=1/);
    assert.match(r.asked[0].query, /color=red/);
  });
});

describe('the runtimes read the store (also on air)', () => {
  test('Chat Spotlight: the chosen style and its timing ride on the next card', async () => {
    const r = rig();
    await r.call('POST', '/ui/api/look-settings/chat/choice', { page: 'chat-effects', group: 'spotlight', mode: 'fixed', ticked: ['cs-esports-vector'] });
    await r.call('POST', '/ui/api/look-settings/chat/item', { op: 'save', page: 'chat-effects', id: 'cs-esports-vector', params: { exitMs: 200, keywordSlam: false, showHoldBar: false } });
    const published = [];
    let t = 1_000_000;
    const cs = createChatSpotlight({ now: () => t, setTimer: (fn) => ({ fn }), clearTimer: () => {}, flagOn: () => true, publish: (f) => published.push(f), flushDelayMs: 0,
      looks: createRuntimeChat({ dataDir: r.dataDir }) });
    const res = cs.onChat({ platform: 'twitch', user: { displayName: 'Viewer', roles: ['subscriber'] }, text: 'What loadout and sens are you using right now?' });
    assert.equal(res.ok, true);
    assert.equal(published.length, 1);
    assert.equal(published[0].style, 'cs-esports-vector');
    assert.equal(published[0].exitMs, 200);
    assert.equal(published[0].keyword, '');
    assert.equal(published[0].showHoldBar, false);
  });

  test('a broken store never stops the spotlight runtime: it answers as shipped', () => {
    const rt = createRuntimeChat({ readLooks: () => { throw new Error('disk'); } });
    assert.equal(rt.spotlightStyle(), null);
    assert.equal(rt.spotlightParams('cs-neural-shard'), null);
    assert.deepEqual(rt.legacyQuery('ujwalam-chat-storm'), {});
  });

  test('elements: a picked style and an imported graphic show from the next poll', () => {
    const dataDir = tmp();
    const t = om.types.find((x) => x.kind === 'text-label');
    const [first, other] = t.presets.map((p) => p.id);
    writeLooks(dataDir, { [OVERLAY_CATEGORY]: { [choiceKeyOf('text-label')]: { mode: 'fixed', ticked: [other] },
      [graphicKeyOf('text-label')]: { params: { item: 'imp-0123456789ab-1', image: 'pic-1.png', place: 'beside' } } } });
    const catalogue = loadCatalogue();
    const inst = { id: 'el-a', function: t.fn, preset: first, canvases: ['H'], placements: { H: { x: 0.5, y: 0.5, anchor: 'cc' } } };
    const doc = { version: 1, elements: [inst] };
    const out = applyOverlayLooks({ catalogue, instances: doc, looks: readLooks(dataDir), model: om, guards, images: new Set(['pic-1.png']) });
    assert.equal(out.instances.elements[0].preset, other);
    assert.equal(inst.preset, first, 'the saved instance is never changed');
    assert.equal(out.graphics['el-a'].place, 'beside');
    // the elements doc the page polls carries the graphic; a failing look never blanks the page
    const looks = createOverlayLooks({ dataDir });
    const src = { catalogue, instances: () => doc, handles: () => ({}), images: () => new Set(['pic-1.png']) };
    const fn = elementsJsonFn(src, { isOn: () => true }, { json: () => ({ on: false }) }, undefined, null, Date.now, looks);
    const el = fn('h').elements[0];
    assert.equal(el.graphic, '/_ujwalam/element-images/pic-1.png');
    assert.equal(el.graphicPlace, 'beside');
    const broken = elementsJsonFn(src, { isOn: () => true }, { json: () => ({ on: false }) }, undefined, null, Date.now, { apply: () => { throw new Error('x'); } });
    assert.equal(broken('h').elements[0].preset ?? first, first, 'a throwing look: the elements as shipped');
    assert.equal(broken('h').elements[0].graphic, undefined);
  });

  // L3b: the storm, charge and alert pages are repo ports that read their looks from /_ujwalam/looks.json (no lk= redirect)
  const serve = async (dataDir, extra = {}) => {
    const root = tmp();
    for (const f of ['chat-storm', 'chat-charge', 'alert-box']) {
      mkdirSync(path.join(root, 'overlays', f), { recursive: true });
      writeFileSync(path.join(root, 'overlays', f, 'index.html'), '<!doctype html><title>legacy</title>');
    }
    const looks = createOverlayLooks({ dataDir, ...extra });
    const srv = createStaticServer({ root, port: 0, ownOverlays: path.join(REPO, 'services', 'overlay-server', 'pages'), looksJson: (p) => looks.pageLooks(p) });
    const port = await srv.listen();
    const get = (p) => new Promise((ok, no) => http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; }); res.on('end', () => { res.body = b; ok(res); });
    }).on('error', no));
    return { srv, get };
  };

  test('looks.json: the storm and charge looks, held calmer-only, read again after a save (the next play)', async () => {
    const dataDir = tmp();
    const { srv, get } = await serve(dataDir);
    const all = cm.storms.find((s) => s.id === 'chat-storm-pool');
    try {
      const a = JSON.parse((await get('/_ujwalam/looks.json?page=storm')).body);
      assert.equal(a.page, 'storm');
      assert.equal(Number(a.options.flash), all.base.flash, 'the shipped values are always written');
      writeLooks(dataDir, { [CHAT_CATEGORY]: { 'chat-storm-pool': { params: { cooldown: 3000, flash: 0.9 } }, 'choice-storm': { mode: 'fixed', ticked: ['chat-storm-blue-lightning'] } } });
      const b = JSON.parse((await get('/_ujwalam/looks.json?page=storm')).body);
      assert.equal(b.options.cooldown, '3000');
      assert.equal(Number(b.options.flash), all.base.flash, 'a hand-written flash past the limit is held');
      assert.equal(b.options.color, 'blue');
      const c = JSON.parse((await get('/_ujwalam/looks.json?page=charge')).body);
      assert.ok(Number(c.options.opacity) <= 0.7);
      const g = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'guards.json'), 'utf8')).regions.edge.bandPx;
      assert.deepEqual(c.limits, { band: { h: g.h, v: g.v } }, 'the guard edge strip, read from guards.json');
    } finally { await srv.close(); }
  });

  test('looks.json: strict page validation (unknown page, extra or repeated keys, no query: 404)', async () => {
    const { srv, get } = await serve(tmp());
    try {
      for (const p of ['/_ujwalam/looks.json', '/_ujwalam/looks.json?page=nope', '/_ujwalam/looks.json?page=storm&x=1', '/_ujwalam/looks.json?page=storm&page=charge',
        '/_ujwalam/looks.json?page=../storm', '/_ujwalam/looks.json?page=Storm']) assert.equal((await get(p)).statusCode, 404, p);
      assert.equal((await get('/_ujwalam/looks.json?page=alerts')).statusCode, 200);
    } finally { await srv.close(); }
  });

  test('looks.json: a broken store answers the shipped values (empty options), never an error', async () => {
    const looks = createOverlayLooks({ readLooks: () => { throw new Error('disk'); } });
    const out = looks.pageLooks('storm');
    assert.equal(out.page, 'storm');
    assert.equal(typeof out.options, 'object');
    assert.equal(looks.pageLooks('nope'), null);
    const srv = createStaticServer({ root: tmp(), port: 0, looksJson: () => { throw new Error('x'); } });
    const port = await srv.listen();
    try {
      const body = await new Promise((ok) => http.get({ host: '127.0.0.1', port, path: '/_ujwalam/looks.json?page=charge' }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => ok({ code: res.statusCode, b })); }));
      assert.equal(body.code, 200);
      assert.deepEqual(JSON.parse(body.b), { page: 'charge', options: {} });
    } finally { await srv.close(); }
  });

  test('looks.json alerts: a picked graphic per kind is served only from the element pictures route, and only when the file is there', async () => {
    const dataDir = tmp();
    const imagesDir = path.join(dataDir, IMAGES_DIR);
    mkdirSync(imagesDir, { recursive: true });
    writeFileSync(path.join(imagesDir, 'pic-1.png'), 'x');
    writeLooks(dataDir, { [OVERLAY_CATEGORY]: {
      'graphic-alertfollow': { params: { item: 'imp-0123456789ab-1', image: 'pic-1.png', place: 'beside' } },
      'graphic-alertraid': { params: { item: 'imp-0123456789ab-2', image: 'gone.png' } },
      'graphic-alertsub': { params: { item: 'imp-0123456789ab-3', image: '../../secret.png' } } } });
    const looks = createOverlayLooks({ dataDir, imagesDir });
    const out = looks.pageLooks('alerts');
    assert.deepEqual(out.graphics, { follow: { url: '/_ujwalam/element-images/pic-1.png', place: 'beside' } });
  });

  test('old addresses: a saved legacy page URL is redirected to its port with the same options; the port is served', async () => {
    const { srv, get } = await serve(tmp());
    try {
      for (const [from, to] of [['chat-storm', 'ujwalam-chat-storm'], ['chat-charge', 'ujwalam-chat-charge'], ['alert-box', 'ujwalam-alert-box']]) {
        for (const suffix of ['/', '/index.html']) {
          const a = await get(`/overlays/${from}${suffix}?canvas=horizontal&sbPath=/effects/x&flash=1`);
          assert.equal(a.statusCode, 302, from + suffix);
          const loc = new URL(a.headers.location, 'http://127.0.0.1');
          assert.equal(loc.pathname, `/overlays/${to}/index.html`);
          assert.equal(loc.searchParams.get('canvas'), 'horizontal', 'the options are kept');
          assert.equal(loc.searchParams.get('lk'), null, 'no lk marker any more');
          const b = await get(a.headers.location);
          assert.equal(b.statusCode, 200);
          assert.match(b.body, /SPDX-License-Identifier/);
        }
      }
      for (const p of ['/overlays/Chat-Storm/', '/Overlays/CHAT-CHARGE/INDEX.HTML', '/overlays/Alert-Box/index.html?x=1']) {
        const r = await get(p);
        assert.equal(r.statusCode, 302, p);
        assert.match(r.headers.location, /^\/overlays\/ujwalam-(chat-storm|chat-charge|alert-box)\/index\.html/, p);
      }
      const weird = await get('/overlays/chat-storm/?x=%E2%9C%93%0D%0ASet-Cookie:a');
      assert.equal(weird.statusCode, 302);
      assert.ok(/^[\x20-\x7e]+$/.test(weird.headers.location), 'the Location header stays plain ASCII');
    } finally { await srv.close(); }
  });

  test('routes: an alert graphic per kind (follow, sub, raid) can be picked and cleared; unknown kinds are refused', async () => {
    const r = rig();
    const lib = path.join(r.dataDir, 'looks', 'elements');
    mkdirSync(path.join(lib, 'items'), { recursive: true });
    writeFileSync(path.join(lib, 'items', 'banner.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c00000000049454e44ae426082', 'hex'));
    writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ items: [{ id: 'imp-0123456789ab-1', name: 'Banner', kind: 'image', file: 'items/banner.png', category: 'alerts' }] }));
    const ok = await r.call('POST', '/ui/api/look-settings/chat/graphic', { page: 'overlays', kind: 'alert-follow', item: 'imp-0123456789ab-1', place: 'beside' });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body.picked, { item: 'imp-0123456789ab-1', name: 'Banner', place: 'beside' });
    const saved = readLooks(r.dataDir)[OVERLAY_CATEGORY]['graphic-alertfollow'].params;
    assert.match(saved.image, /^[a-z0-9][a-z0-9._-]*\.png$/);
    const page = await r.call('GET', '/ui/api/look-settings/chat', null, 'page=overlays');
    assert.deepEqual(page.body.alertGraphics.map((g) => g.kind), ['alert-follow', 'alert-sub', 'alert-raid']);
    assert.equal(page.body.alertGraphics[0].picked.name, 'Banner');
    for (const body of [{ page: 'overlays', kind: 'alert-gift', item: 'imp-0123456789ab-1' }, { page: 'overlays', kind: 'alert-follow', item: 'imp-0123456789ab-1', place: 'over' },
      { page: 'overlays', kind: 'alert-follow', item: 'C:/x.png' }, { page: 'overlays', kind: 'alert-follow', item: 'imp-0123456789ab-1', url: 'http://x' },
      { page: 'chat-effects', kind: 'alert-follow', item: 'imp-0123456789ab-1' }]) assert.equal((await r.call('POST', '/ui/api/look-settings/chat/graphic', body)).code, 400, JSON.stringify(body));
    const cleared = await r.call('POST', '/ui/api/look-settings/chat/graphic', { page: 'overlays', kind: 'alert-follow', item: null });
    assert.equal(cleared.code, 200);
    assert.equal(readLooks(r.dataDir)[OVERLAY_CATEGORY]?.['graphic-alertfollow'], undefined);
  });

  test('alerts: no kind ticked writes types=none, so no alert plays', () => {
    const off = Object.fromEntries(Object.entries(om.alerts.schema).filter(([, s]) => typeof s.types === 'string').map(([k]) => [k, false]));
    const q = alertsQuery({ [OVERLAY_CATEGORY]: { 'alert-box': { params: off } } }, om, guards);
    assert.equal(q.types, 'none');
    const one = alertsQuery({ [OVERLAY_CATEGORY]: { 'alert-box': { params: { ...off, raid: true } } } }, om, guards);
    assert.equal(one.types, 'raid');
  });

  test('elements looks: built once while nothing changes, even when the source hands a fresh object each poll', () => {
    const dataDir = tmp();
    const t = om.types.find((x) => x.kind === 'text-label');
    writeLooks(dataDir, { [OVERLAY_CATEGORY]: { [choiceKeyOf('text-label')]: { mode: 'random', ticked: t.presets.slice(0, 2).map((p) => p.id) } } });
    const looks = createOverlayLooks({ dataDir });
    const catalogue = loadCatalogue();
    const fresh = () => ({ version: 1, elements: [{ id: 'el-a', function: t.fn, preset: t.presets[0].id, canvases: ['H'], placements: { H: { x: 0.5, y: 0.5, anchor: 'cc' } } }] });
    const a = looks.apply(catalogue, fresh(), null);
    const b = looks.apply(catalogue, fresh(), null);
    assert.equal(a, b, 'same answer object: no rebuild');
  });

  test('graphic pick: clicking the same picture again reuses its copy (no orphan files)', async () => {
    const r = rig();
    const src = path.join(tmp(), 'banner.png');
    writeFileSync(src, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c00000000049454e44ae426082', 'hex'));
    const one = importImage({ dataDir: r.dataDir, src });
    const two = importImage({ dataDir: r.dataDir, src });
    assert.equal(one.image, two.image);
    assert.deepEqual(readdirSync(path.join(r.dataDir, IMAGES_DIR)), [one.image], 'one file for two clicks');
  });
});
