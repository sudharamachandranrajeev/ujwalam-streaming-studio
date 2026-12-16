// SPDX-License-Identifier: GPL-3.0-or-later
// D521 element pops: the director (services/overlay-server/element-pops.mjs), the page helpers
// (pages/ujwalam-element-pops/pops.js) and the guard entries. Generic test file names only.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import vm from 'node:vm';
import { createElementPops, USE_EFFECTS, ALERT_KIND_MAP } from '../services/overlay-server/element-pops.mjs';
import { validateGuardConfig } from '../services/overlay-server/guards.mjs';
import { ALERT_KINDS, loadUses, withBurst, withSwitch, useSettings } from '../services/looks/element-uses.mjs';

const ctx = { URLSearchParams, isFinite, Number, Math, String, Array };
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL('../services/overlay-server/pages/ujwalam-element-pops/pops.js', import.meta.url), 'utf8'), ctx);
const pops = ctx.ElementPops;
const guards = JSON.parse(readFileSync(new URL('../data/effects/guards.json', import.meta.url), 'utf8'));
const uses = loadUses();
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ujw-pops-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function library(dir, items, looks) {
  const lib = path.join(dir, 'looks', 'elements');
  mkdirSync(path.join(lib, 'items'), { recursive: true });
  for (const it of items) writeFileSync(path.join(lib, it.file), 'webm');
  writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ items }));
  if (looks) writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ looks }));
}
const item = (n, name, source, extra = {}) => ({ id: `imp-00000000000${n}-1`, name, kind: 'video', file: `items/c${n}.webm`, source, flashPerSec: 0, durationSec: 4, ...extra });

function rig(items, { looks, flags = {}, publish } = {}) {
  const dir = mkdtempSync(path.join(tmp, 'd-'));
  library(dir, items, looks);
  let t = 1_000_000;
  const sent = [];
  const p = createElementPops({ dataDir: dir, now: () => t, seed: 1, flagOn: (id) => flags[id] ?? true,
    publish: publish ?? ((name, meta) => { sent.push({ name, meta }); return { ok: true }; }) });
  return { p, sent, dir, tick: (ms) => { t += ms; } };
}

describe('guards entries', () => {
  test('every use has a guard effect, inside the shared config, never full screen except the mode title', () => {
    validateGuardConfig(guards);
    for (const [use, name] of Object.entries(USE_EFFECTS)) {
      assert.ok(uses.uses[use], use);
      const e = guards.effects[name];
      assert.ok(e, name);
      assert.equal(e.region === 'full', use === 'mode-title', `${name} region`);
      assert.ok(e.durationMs <= uses.uses[use].maxMs);
    }
    assert.ok(guards.effects['el-face'].cooldownMs >= 45000);
  });
  test('alert kinds follow the alert box kinds; event-core names map onto them', () => {
    assert.deepEqual([...ALERT_KINDS], ['follow', 'sub', 'gift', 'raid', 'member', 'donation']);
    for (const k of Object.values(ALERT_KIND_MAP)) assert.ok(ALERT_KINDS.includes(k));
    assert.equal(ALERT_KIND_MAP['alert.resub'], 'sub');
    assert.equal(ALERT_KIND_MAP['alert.giftsub'], 'gift');
    assert.equal(ALERT_KIND_MAP['alert.membership'], 'member');
    assert.equal(ALERT_KIND_MAP['alert.bits'], 'donation');
    assert.equal(ALERT_KIND_MAP['alert.superchat'], 'donation');
  });
});

describe('director', () => {
  const ko = item(1, 'skull ko', 'pack/skull ko.mp4');
  const title = item(2, 'control', 'game modes/control.mp4');
  const face = item(3, 'fist pump', 'streamer face/fist pump.mp4');
  const laugh = item(4, 'laughing', 'streamer face/laughing.mp4');

  test('a game event plays a ticked clip through the guards and the page gets its box', () => {
    const r = rig([ko]);
    assert.equal(r.p.onGame({ event: 'multikill' }).ok, true);
    assert.equal(r.sent[0].name, 'el-ko-pop');
    const j = r.p.json('h');
    assert.equal(j.plays.length, 1);
    assert.match(j.plays[0].url, /^\/_ujwalam\/element-pop\/[a-f0-9]{16}$/);
    assert.ok(j.plays[0].rect[2] < 0.5 && j.plays[0].rect[3] < 0.5, 'not full screen');
    const token = j.plays[0].url.split('/').pop();
    assert.ok(r.p.file(token).endsWith('c1.webm'));
    assert.equal(r.p.file('0123456789abcdef'), null);
    r.tick(5000);
    assert.equal(r.p.json('h').plays.length, 0);
  });
  test('a refused guard publish plays nothing; the master switch off plays nothing', () => {
    const r = rig([ko], { publish: () => ({ ok: false, reason: 'budget' }) });
    assert.equal(r.p.onGame({ event: 'multikill' }).ok, false);
    assert.equal(r.p.json('h').plays.length, 0);
    const off = rig([ko], { flags: { 'element-pops': false } });
    assert.equal(off.p.onGame({ event: 'multikill' }).reason, 'flag-off');
    assert.equal(off.sent.length, 0);
  });
  test('an unticked clip never plays', () => {
    const r = rig([ko], { looks: withSwitch({}, ko.id, false) });
    assert.equal(r.p.onGame({ event: 'multikill' }).ok, false);
    assert.equal(r.sent.length, 0);
  });
  test('the Mode title button plays the mode title full screen', () => {
    const r = rig([title]);
    assert.equal(r.p.modeTitle('control').ok, true);
    assert.equal(r.sent[0].name, 'el-mode-title');
    assert.deepEqual(r.p.json('v').plays[0].rect, [0, 0, 1, 1]);
  });
  test('match_mode live game event plays the matching mode title full screen (D521)', () => {
    const r = rig([title]);
    assert.equal(r.p.onGame({ event: 'match_mode', label: 'control' }).ok, true);
    assert.equal(r.sent[0].name, 'el-mode-title');
    assert.deepEqual(r.p.json('h').plays[0].rect, [0, 0, 1, 1]);
  });
  test('face reactions: one per 45 s, their own switch', () => {
    const r = rig([face]);
    assert.equal(r.p.onGame({ event: 'multikill' }).face.ok, true);
    r.tick(10_000);
    assert.equal(r.p.onGame({ event: 'multikill' }).face.ok, false);
    r.tick(40_000);
    assert.equal(r.p.onGame({ event: 'multikill' }).face.ok, true);
    const off = rig([face], { flags: { 'element-face-reactions': false } });
    assert.equal(off.p.onGame({ event: 'multikill' }).face.ok, false);
  });
  test('a chat burst plays the matching reaction; the text is never in the snapshot; a trigger can be switched off', () => {
    const r = rig([laugh]);
    const res = r.p.onChat({ kind: 'chat.message', platform: 'twitch', user: { platformUserId: 'u1' }, text: 'lol secret words' });
    assert.equal(res.trigger, 'chat-laugh');
    assert.equal(res.ok, true);
    assert.ok(!JSON.stringify(r.p.json('h')).includes('secret'));
    const off = rig([laugh], { looks: withSwitch({}, 'chat-laugh', false) });
    assert.equal(off.p.onChat({ kind: 'chat.message', platform: 'twitch', user: { platformUserId: 'u1' }, text: 'lol' }), null);
  });
  test('a use effect by name (hand fire, fx test) plays one ticked clip of that use; unknown names are refused', () => {
    const r = rig([ko]);
    assert.equal(r.p.fire('el-ko-pop').ok, true);
    assert.equal(r.sent[0].name, 'el-ko-pop');
    assert.equal(r.p.fire('el-sweep').reason, 'none');
    assert.equal(r.p.fire('gg').reason, 'unknown-effect');
  });
  test('alerts map onto the alert kinds', () => {
    const banner = item(5, 'banner', 'pack/banner.mp4');
    const r = rig([banner]);
    assert.equal(r.p.onAlert({ kind: 'alert.giftsub' }).ok, true);
    assert.equal(r.sent[0].name, 'el-alert-banner');
    assert.equal(r.p.onAlert({ kind: 'alert.redemption' }), null);
  });
});

describe('settings', () => {
  test('burst size 1..5, default removed; switches store only the off ones', () => {
    assert.equal(withBurst({}, uses, 0), null);
    assert.equal(withBurst({}, uses, 6), null);
    const l = withBurst({}, uses, 3);
    assert.equal(useSettings(l, uses).minViewers, 3);
    assert.deepEqual(withBurst(l, uses, 1), {});
    assert.deepEqual(withSwitch(withSwitch({}, 'x', false), 'x', true), {});
  });
});

describe('page helpers', () => {
  test('only new plays with a token url and a valid box start', () => {
    const ok = { seq: 1, use: 'ko-pop', url: '/_ujwalam/element-pop/0123456789abcdef', rect: [0.1, 0.1, 0.2, 0.2], ms: 2000, elapsedMs: 0 };
    assert.equal(pops.newPlays({ on: true, plays: [ok] }, {}).length, 1);
    assert.equal(pops.newPlays({ on: true, plays: [ok] }, { 1: true }).length, 0);
    assert.equal(pops.newPlays({ on: true, plays: [{ ...ok, url: 'http://x/a.webm' }] }, {}).length, 0);
    assert.equal(pops.newPlays({ on: true, plays: [{ ...ok, rect: [0, 0, 2, 1] }] }, {}).length, 0);
    assert.equal(pops.newPlays({ on: false, plays: [ok] }, {}).length, 0);
    assert.ok(pops.ENTER_MS < 600 && pops.EXIT_MS < 400);
  });

  test('poll default 250 ms, range 50..1000 kept', () => {
    assert.equal(pops.parseParams('').poll, 250);
    assert.equal(pops.parseParams('?poll=100').poll, 100);
    assert.equal(pops.parseParams('?poll=5').poll, 250);
  });

  test('a server restart (new start id) clears the seen list so seq 1 plays again; seen keeps only live seqs', () => {
    const ok = (seq) => ({ seq, use: 'ko-pop', url: '/_ujwalam/element-pop/0123456789abcdef', rect: [0.1, 0.1, 0.2, 0.2], ms: 2000, elapsedMs: 0 });
    const st = { seen: {}, start: undefined };
    let snap = { on: true, start: 'aaaa', plays: [ok(1), ok(2)] };
    let fresh = pops.newPlays(snap, pops.syncSeen(snap, st));
    assert.equal(fresh.length, 2);
    fresh.forEach((p) => { st.seen[p.seq] = true; });
    snap = { on: true, start: 'aaaa', plays: [ok(2)] };
    assert.equal(pops.newPlays(snap, pops.syncSeen(snap, st)).length, 0, 'seq 2 already played');
    assert.deepEqual(Object.keys(st.seen), ['2'], 'seq 1 trimmed once it left the reply');
    snap = { on: true, start: 'bbbb', plays: [ok(1)] };
    assert.equal(pops.newPlays(snap, pops.syncSeen(snap, st)).length, 1, 'new process: seq 1 is a new pop');
    assert.equal(st.start, 'bbbb');
    assert.equal(pops.syncSeen(null, st), st.seen, 'a failed fetch keeps the list');
  });
});

describe('server start id', () => {
  test('the snapshot names a per-process start id', () => {
    const a = rig([item(1, 'skull ko', 'pack/skull ko.mp4')]);
    const b = rig([item(1, 'skull ko', 'pack/skull ko.mp4')]);
    assert.match(a.p.json('h').start, /^[a-f0-9]{8}$/);
    assert.equal(a.p.json('h').start, a.p.json('v').start);
    assert.notEqual(a.p.json('h').start, b.p.json('h').start);
  });
});

describe('Looks routes /ui/api/look-settings/uses', () => {
  const fakeRes = () => { const r = { code: 0, body: null, writeHead(c) { r.code = c; }, end(b) { r.body = JSON.parse(b); } }; return r; };
  test('lists entries and triggers, saves a switch, the burst size and the death rule, refuses bad values', async () => {
    const { createLooksRoutes } = await import('../services/studio-ui/looks-routes.mjs');
    const dir = mkdtempSync(path.join(tmp, 'r-'));
    const ko = item(1, 'skull ko', 'pack/skull ko.mp4');
    library(dir, [ko]);
    const r = createLooksRoutes({ dataDir: dir, isOnAir: async () => true, autoScanMs: 0, previews: { request: () => ({}), status: () => ({}) } });
    const call = async (method, body) => { const res = fakeRes(); await r.handle(method, '/ui/api/look-settings/uses', body, res); return res; };
    const g = await call('GET');
    assert.equal(g.body.entries[0].use, 'ko-pop');
    assert.equal(g.body.entries[0].ticked, true);
    assert.equal(g.body.entries[0].file, undefined, 'no file paths');
    assert.ok(g.body.triggers.every((t) => t.on));
    assert.equal(g.body.burst, 1);
    assert.equal((await call('POST', { op: 'switch', id: ko.id, on: false })).body.entries[0].ticked, false);
    assert.equal((await call('POST', { op: 'switch', id: 'chat-laugh', on: false })).body.triggers.find((t) => t.id === 'chat-laugh').on, false);
    assert.equal((await call('POST', { op: 'burst', minViewers: 4 })).body.burst, 4);
    assert.equal((await call('POST', { op: 'death', rule: { streakMin: 5 } })).body.deathRule.streakMin, 5);
    assert.equal((await call('POST', { op: 'burst', minViewers: 9 })).code, 400);
    assert.equal((await call('POST', { op: 'death', rule: { streakMin: 1 } })).code, 400);
    assert.equal((await call('POST', { op: 'switch', id: 'nope', on: false })).code, 400);
    assert.equal((await call('POST', { op: 'switch', id: ko.id, on: false, x: 1 })).code, 400);
  });
});

describe('review fixes (D521)', () => {
  test('HIGH 1: a clip flash rate counts toward the canvas limit, so two 3/s clips in different regions never stack', async () => {
    const { createEffectGuards } = await import('../services/overlay-server/guards.mjs');
    let t = 1_000_000;
    const g = createEffectGuards({ config: guards, now: () => t });
    assert.equal(g.gate({ name: 'el-kill-pop', flashesPerSec: 3 }).allow, true);
    const r = g.gate({ name: 'el-streak-badge', flashesPerSec: 3 });
    assert.deepEqual([r.allow, r.reason], [false, 'flash-limit']);
    t += 10_000;
    assert.equal(g.gate({ name: 'el-streak-badge', flashesPerSec: 1 }).allow, true);
    assert.equal(g.gate({ name: 'el-sweep', flashesPerSec: 1 }).allow, true, '1 + 1 per second stays under 3');
    g.stop?.();
  });
  test('HIGH 1: the director sends the clip flash rate; an unmeasured clip never plays', () => {
    const r = rig([item(1, 'skull ko', 'pack/skull ko.mp4', { flashPerSec: 2 })]);
    r.p.onGame({ event: 'multikill' });
    assert.equal(r.sent[0].meta.flashesPerSec, 2);
    const u = rig([item(1, 'skull ko', 'pack/skull ko.mp4', { flashPerSec: null })]);
    u.p.onGame({ event: 'multikill' });
    assert.equal(u.sent.length, 0);
  });
  test('HIGH 2: the control page binds the Mode title click once, at start only', () => {
    const src = readFileSync(new URL('../ui/js/app.js', import.meta.url), 'utf8');
    assert.equal(src.match(/btn-mode-title'\)\.addEventListener/g)?.length, 1);
    const at = src.indexOf('function renderChatSpotlight');
    assert.ok(!src.slice(at, at + 3000).includes('btn-mode-title'));
  });
  test('LOW 11: deaths are counted with the pops off, so the second quick death after turning them on reacts', () => {
    const flags = { 'element-pops': false };
    const r = rig([item(5, 'facepalm', 'streamer face/facepalm.mp4')], { flags });
    r.p.onGame({ event: 'death' });
    flags['element-pops'] = true;
    r.tick(10_000);
    assert.equal(r.p.onGame({ event: 'death' }).face?.ok, true);
  });
  test('LOW 9: the burst keeps no viewer past the repeat window', async () => {
    const { createChatBurst } = await import('../services/looks/element-uses.mjs');
    const b = createChatBurst({ id: 't', words: ['lol'] }, { minViewers: 1, windowSec: 10, viewerRepeatSec: 300 });
    for (let i = 0; i < 50; i++) b.hit(`v${i}`, 'lol', i * 1000);
    assert.equal(b.firedCount(), 50);
    b.hit('late', 'lol', 400_000);
    assert.equal(b.firedCount(), 1);
  });
  test('LOW 8: the studio server stops the drop folder watch when it closes', () => {
    const src = readFileSync(new URL('../services/studio-ui/server.mjs', import.meta.url), 'utf8');
    const close = src.slice(src.indexOf('async close() {'), src.indexOf('async close() {') + 1500);
    assert.ok(close.includes('looksRoutes?.watch?.stop()'));
  });
  test('MED 4: no element pop waits in the queue (a released queued effect would hold its region with nothing shown)', () => {
    for (const name of Object.values(USE_EFFECTS)) assert.equal(guards.effects[name].onOverlap, 'drop', name);
  });
});
