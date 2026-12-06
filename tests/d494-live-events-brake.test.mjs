// SPDX-License-Identifier: GPL-3.0-or-later
// D494 live gameplay events and the stream brake in the overlay server: gameBusEvent checks, the 'game' and 'brake'
// feed frames (real feed, real WebSocket client), the guards' brake (level 2: fewer effects at once, no heavy ones,
// smaller budget), and the overlay child's ops "game" and "brake" (spawned as the host does; counts in its stats).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEffectGuards, createOverlayServer, gameBusEvent, validateBrake } from '../services/overlay-server/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARDS = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'guards.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function tmpRoot() {
  const r = mkdtempSync(path.join(os.tmpdir(), 'ujw-d494-'));
  mkdirSync(path.join(r, 'overlays'));
  roots.push(r);
  return r;
}
const EV = { event: 'kill', detector: 'M5', status: 'unverified', atMs: 1_000, seq: 1 };

test('gameBusEvent: the event as checked data, null for anything off-pattern', () => {
  assert.deepEqual(gameBusEvent({ ...EV, label: 'Double Kill', mode: 'mp', tier: 2 }),
    { type: 'game', data: { event: 'kill', detector: 'M5', label: 'Double Kill', status: 'unverified', mode: 'mp', tier: 2, atMs: 1000, seq: 1 } });
  assert.deepEqual(gameBusEvent(EV).data, { ...EV, label: null, mode: null, tier: null });
  for (const bad of [{ event: 'Kill' }, { event: '<x>' }, { detector: 'm5' }, { status: 'sure' }, { label: '<img src=x>' },
    { label: 'x'.repeat(41) }, { mode: 'zombies' }, { tier: 1.5 }, { tier: 1001 }, { atMs: -1 }, { seq: 'a' }]) {
    assert.equal(gameBusEvent({ ...EV, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(gameBusEvent(null), null);
});

test('feed: a game event reaches both scopes as frame type game; the brake as frame type brake, also for a page that connects later', async () => {
  const s = createOverlayServer({ root: tmpRoot(), guards: GUARDS, flashMeasurements: false, log: () => {} });
  await s.start();
  const open = (p) => new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.feedPort}${p}`, { headers: { Origin: `http://127.0.0.1:${s.staticPort}` } });
    const inbox = [];
    ws.onmessage = (m) => inbox.push(JSON.parse(m.data));
    ws.onerror = () => fail(new Error('feed did not open'));
    ws.onopen = () => ok({ ws, inbox });
  });
  const next = async (c, type, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(2)) {
      const i = c.inbox.findIndex((f) => f.type === type);
      if (i >= 0) return c.inbox.splice(i, 1)[0];
    }
    assert.fail(`no ${type} frame`);
  };
  try {
    const eff = await open('/');
    const dis = await open('/display');
    await sleep(50);
    const t0 = Date.now();
    const sent = s.gameEvent({ ...EV, atMs: t0, label: 'Double Kill', mode: 'mp' });
    assert.equal(sent.event, 'kill');
    for (const c of [eff, dis]) {
      const f = await next(c, 'game');
      assert.equal(f.rp, 'event');
      assert.deepEqual(f.data, { event: 'kill', detector: 'M5', label: 'Double Kill', status: 'unverified', mode: 'mp', tier: null, atMs: t0, seq: 1 });
    }
    assert.equal(s.gameEvent({ ...EV, label: '<b>' }), null, 'refused, nothing sent');
    assert.equal(s.bridge.stats().gameEvents, 1);
    assert.equal(s.bridge.stats().gameRefused, 1);
    assert.deepEqual(s.setBrake({ level: 2 }), { level: 2, maxActive: 1, budgetFactor: 0.5 });
    assert.deepEqual((await next(eff, 'brake')).data, { level: 2 });
    const late = await open('/');
    assert.deepEqual((await next(late, 'brake')).data, { level: 2 }, 'a page loaded mid-brake learns the level');
    assert.throws(() => s.setBrake({ level: 3 }), RangeError);
    s.setBrake({ level: 0 });
    for (const c of [eff, dis, late]) c.ws.close();
  } finally {
    await s.stop();
  }
});

test('guards brake: level 2 refuses heavy effects and a second play at once, halves the budget; level 0 restores', () => {
  let t = 1_000_000;
  const cfg = structuredClone(GUARDS);
  cfg.effects.storm.heavy = true;
  cfg.budget = { maxPerMinute: 4, windowMs: 60000 };
  for (const e of Object.values(cfg.effects)) { e.cooldownMs = 0; e.flashes = []; }
  const g = createEffectGuards({ config: cfg, now: () => t });
  assert.equal(g.brake.level, 0);
  g.setBrake({ level: 1 });
  assert.equal(g.gate({ name: 'storm' }).allow, true, 'level 1 leaves effects alone');
  t += 5000;
  g.setBrake({ level: 2 });
  assert.deepEqual(g.gate({ name: 'storm' }), { allow: false, reason: 'brake' }, 'heavy effect off');
  assert.equal(g.gate({ name: 'charge' }).allow, true);
  assert.deepEqual(g.gate({ name: 'gg' }), { allow: false, reason: 'brake' }, 'one play at a time');
  t += 5000;
  assert.deepEqual(g.gate({ name: 'gg' }), { allow: false, reason: 'budget' }, 'budget 4 x 0.5 = 2 used');
  g.setBrake({ level: 0 });
  assert.equal(g.gate({ name: 'gg' }).allow, true, 'back to the full budget');
  assert.equal(g.stats().byReason.brake, 2);
  for (const bad of [{ level: -1 }, { level: 2, maxActive: 9 }, { level: 2, budgetFactor: 0 }, null]) assert.throws(() => validateBrake(bad), RangeError);
  cfg.effects.gg.heavy = 'yes';
  assert.throws(() => createEffectGuards({ config: cfg }), /heavy must be boolean/);
});

test('overlay child: op game and op brake are fire-and-forget; stats count them with the delay from the grab', async () => {
  const env = { ...process.env, UJWALAM_HEADLESS: '1' };
  delete env.UJWALAM_EVENT_CORE_API_TOKEN;
  const child = spawn(process.execPath, [path.join(REPO, 'app', 'host', 'overlay', 'child.mjs'), '--root', tmpRoot(), '--port', '0', '--feed-port', '0'],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const lines = [];
  let buf = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  try {
    for (let w = 0; !lines.some((l) => l.type === 'ready'); w += 20) { if (w > 15000) assert.fail(`not ready: ${stderr}`); await sleep(20); }
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ op: 'game', ...EV, atMs: Date.now() - 1000 });
    send({ op: 'game', ...EV, seq: 2, atMs: Date.now(), label: 'nope<' });
    send({ op: 'brake', level: 2, maxActive: 2, reason: 'render lag 1.4%' });
    send({ id: 1, op: 'stats' });
    let r;
    for (let w = 0; !(r = lines.find((l) => l.type === 'reply' && l.id === 1)); w += 20) { if (w > 5000) assert.fail('no stats reply'); await sleep(20); }
    assert.equal(lines.filter((l) => l.type === 'reply').length, 1, 'game and brake never answer');
    assert.equal(r.result.game.received, 2);
    assert.equal(r.result.game.sent, 1);
    assert.equal(r.result.game.refused, 1);
    assert.ok(r.result.game.delayMs.max >= 1000 && r.result.game.delayMs.max < 3000, JSON.stringify(r.result.game));
    assert.deepEqual(r.result.brake, { level: 2, maxActive: 2, budgetFactor: 0.5 });
    assert.match(stderr, /brake level 2 \(render lag 1\.4%\)/);
    // the pipe hop measured: 50 fresh events (atMs = now) reach the feed within a few ms (printed for the evidence)
    for (let i = 0; i < 50; i++) { send({ op: 'game', ...EV, seq: 10 + i, atMs: Date.now() }); await sleep(5); }
    send({ id: 2, op: 'stats' });
    for (let w = 0; !(r = lines.find((l) => l.type === 'reply' && l.id === 2)); w += 20) { if (w > 5000) assert.fail('no stats reply'); await sleep(20); }
    assert.equal(r.result.game.sent, 51);
    console.log(`D494 child hop: ${JSON.stringify(r.result.game.delayMs)} (the first event was sent 1000 ms late on purpose)`);
    assert.ok(r.result.game.delayMs.p50 < 100, JSON.stringify(r.result.game));
  } finally {
    const done = new Promise((ok) => child.once('exit', ok));
    child.stdin.end();
    await done;
  }
});
