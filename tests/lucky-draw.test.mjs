// SPDX-License-Identifier: GPL-3.0-or-later
// CODM lucky draw director (D526): points from chat, predictions resolved by live game events, supply drops, rate
// limits, platform switches, guards and brake. Fake clock, seeded draws, in-memory points (no files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLuckyDraw, killsLine, parseCommand, rollItem } from '../services/overlay-server/lucky-draw.mjs';
import { createPointsStore } from '../services/overlay-server/lucky-draw-points.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';

const CFG = JSON.parse(readFileSync(new URL('../data/effects/lucky-draw.json', import.meta.url), 'utf8'));
const PACK = JSON.parse(readFileSync(new URL('../data/games/codm/lucky-draw.json', import.meta.url), 'utf8'));
const GUARDS = JSON.parse(readFileSync(new URL('../data/effects/guards.json', import.meta.url), 'utf8'));
const hex = (i) => i.toString(16).padStart(32, '0');

function rig(over = {}) {
  let t = 5_000_000;
  const timers = [];
  const frames = [];
  const flags = { 'lucky-draw': true, 'lucky-draw-youtube': true, 'lucky-draw-twitch': false, 'lucky-draw-kick': false, ...(over.flags ?? {}) };
  const st = { live: over.live === undefined ? ['youtube'] : over.live, gate: over.gate ?? (() => ({ allow: true })) };
  const setTimer = (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; };
  const clearTimer = (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); };
  const now = () => t;
  const store = createPointsStore({ now, setTimer, clearTimer });
  const r = mulberry32(over.seed ?? 7);
  const ld = createLuckyDraw({
    config: structuredClone(CFG), pack: structuredClone(PACK), guardsConfig: GUARDS,
    flagOn: (id) => flags[id] === true, gate: (q) => st.gate(q), publish: (f) => frames.push(f),
    store, livePlatforms: () => st.live, blocklist: { dropUser: ['nightbot'], dropMessage: ['badword'], rejectReply: [] },
    now, setTimer, clearTimer, rng: over.rng ?? ((n) => Math.floor(r() * n)),
  });
  // fake clock: runs due timers in time order (each at most once; a timer set by a timer runs if it is due)
  const advance = (ms) => {
    const end = t + ms;
    let due = timers.filter((h) => h.at <= end).sort((a, b) => a.at - b.at)[0];
    while (due) {
      timers.splice(timers.indexOf(due), 1);
      t = due.at;
      due.fn();
      due = timers.filter((h) => h.at <= end).sort((a, b) => a.at - b.at)[0];
    }
    t = end;
  };
  let id = 0;
  const chat = (i, text, extra = {}) => ld.onChat({ kind: 'chat.message', id: `m${++id}`, platform: extra.platform ?? 'youtube', user: { pseudoId: hex(i), displayName: extra.name ?? `Viewer${i}`, roles: [] }, text });
  const key = (i, p = 'youtube') => `${p}:${hex(i)}`;
  return { ld, frames, flags, st, advance, chat, key, store, timers, now: () => t };
}
const ops = (frames, op) => frames.filter((f) => f.op === op);

test('parseCommand: only the exact commands, anything else is ignored', () => {
  const c = CFG.commands;
  assert.deepEqual(parseCommand('!predict win', c), { cmd: 'predict', pick: 'win', stake: null });
  assert.deepEqual(parseCommand('  !PREDICT over 120 ', c), { cmd: 'predict', pick: 'over', stake: 120 });
  assert.deepEqual(parseCommand('!draw', c), { cmd: 'draw' });
  assert.deepEqual(parseCommand('!points', c), { cmd: 'points' });
  for (const s of ['!predict', '!predict maybe', '!predict win lots', '!predict win 10 more', '!draw now', 'hello !draw', '!pointsx', '', null, 'x'.repeat(300)]) assert.equal(parseCommand(s, c), null, String(s));
});

test('killsLine: median of the last matches plus 0.5, held to the pack range; default without history', () => {
  assert.equal(killsLine([], PACK), PACK.killsLine.default);
  assert.equal(killsLine([4, 12, 8], PACK), 8.5);
  assert.equal(killsLine([3, 9], PACK), 3.5);
  assert.equal(killsLine([500], PACK), PACK.killsLine.max);
});

test('rollItem: rarity follows the weights exactly over every roll value; items match their rarity', () => {
  const total = PACK.rarities.reduce((a, x) => a + Math.round(x.weight * 1000), 0);
  const seen = {};
  // step through the whole roll range (every 50th value): the share of each rarity equals its weight
  for (let x = 0; x < total; x += 50) {
    let calls = 0;
    const { rarity, item } = rollItem(PACK, (n) => (calls++ === 0 ? x : n - 1));
    assert.equal(item.rarity, rarity.id);
    seen[rarity.id] = (seen[rarity.id] ?? 0) + 1;
  }
  const n = total / 50;
  for (const r of PACK.rarities) assert.equal(seen[r.id] / n, r.weight / 100, r.id);
  // a draw gives back a little less than its cost on average (about 94 of 100): draws never farm points
  const wsum = PACK.rarities.reduce((a, x) => a + x.weight, 0);
  const ev = PACK.rarities.reduce((a, x) => { const its = PACK.items.filter((it) => it.rarity === x.id); return a + (x.weight / wsum) * its.reduce((s, it) => s + it.points, 0) / its.length; }, 0);
  assert.ok(ev < CFG.draw.cost && ev >= CFG.draw.cost * 0.7, `expected value ${ev}`);
});

test('chat earns free points: welcome on the first message, perChat once a minute', () => {
  const g = rig();
  assert.equal(g.chat(1, 'hello'), null);
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome);
  g.chat(1, 'again');
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome);
  g.advance(CFG.points.chatEveryMs);
  g.chat(1, 'later');
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome + CFG.points.perChat);
  assert.equal(g.ld.stats().earned, CFG.points.welcome + CFG.points.perChat);
});

test('prediction round: go-live opens, entries take points, first kill locks, win pays correct picks', () => {
  const g = rig();
  g.ld.onLiveState(true);
  assert.equal(g.ld.state().round.state, 'open');
  assert.equal(g.ld.state().round.line, PACK.killsLine.default);
  assert.equal(ops(g.frames, 'panel')[0].state, 'open');
  assert.equal(g.chat(1, '!predict win').ok, true);                 // 50 (default) taken
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!predict over 30').ok, true);             // 30 taken
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!predict loss').reason, 'already', 'one win/loss pick per round');
  assert.equal(g.chat(2, '!predict loss 9999').stake, CFG.points.welcome, 'stake held to stakeMax and balance');
  assert.equal(g.ld.balance(g.key(1)), 20);
  assert.deepEqual(g.ld.state().round.counts, { win: 1, loss: 1, over: 1, under: 0 });
  g.ld.onGame({ event: 'kill', count: 1 });
  assert.equal(g.ld.state().round.state, 'locked');
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(3, '!predict win').reason, 'locked');
  for (let k = 2; k <= 12; k++) g.ld.onGame({ event: 'kill', count: k });
  g.ld.onGame({ event: 'win' });
  assert.equal(g.ld.state().round, null);
  // viewer 1: win correct (50 -> 100), over correct (12 > 9.5: 30 -> 60); viewer 2 loss wrong
  assert.equal(g.ld.balance(g.key(1)), 20 + 100 + 60);
  assert.equal(g.ld.balance(g.key(2)), 0);
  const res = ops(g.frames, 'panel').find((f) => f.state === 'result');
  assert.deepEqual(res.result, { outcome: 'win', kills: 12, overUnder: 'over', winners: 1, entries: 2, paid: 160 });
  assert.match(res.text.note, /Free entry/);
  // the next round opens after the result card and reopenMs, with the line from that match
  g.advance(CFG.predict.reopenMs + CFG.timing.panel.holdMs);
  assert.equal(g.ld.state().round.state, 'open');
  assert.equal(g.ld.state().round.line, 12.5);
});

test('a kill count that carries the game counter is used as is; events without one count one each', () => {
  const g = rig();
  g.ld.onLiveState(true);
  g.chat(1, '!predict under');
  g.ld.onGame({ event: 'kill' });
  g.ld.onGame({ event: 'kill' });
  g.ld.onGame({ event: 'death' });
  g.ld.onGame({ event: 'loss' });
  assert.equal(ops(g.frames, 'panel').find((f) => f.state === 'result').result.kills, 2);
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome - 50 + 100, 'under 9.5 paid');
});

test('no result in time, stream end or switch off: every entry gets its points back', () => {
  for (const end of ['timeout', 'live-end', 'flag-off']) {
    const g = rig();
    g.ld.onLiveState(true);
    g.chat(1, '!predict win 40');
    assert.equal(g.ld.balance(g.key(1)), 60);
    if (end === 'timeout') g.advance(CFG.predict.maxRoundMs);
    if (end === 'live-end') g.ld.onLiveState(false);
    if (end === 'flag-off') { g.flags['lucky-draw'] = false; g.chat(2, 'hi'); }
    assert.equal(g.ld.state().round, null, end);
    assert.equal(g.ld.balance(g.key(1)), 100, end);
    if (end === 'timeout') assert.ok(ops(g.frames, 'panel').some((f) => f.state === 'void'));
  }
});

test('the round locks by itself after maxOpenMs; !predict during a running match is refused', () => {
  const g = rig();
  g.ld.onLiveState(true);
  g.advance(CFG.predict.maxOpenMs);
  assert.equal(g.ld.state().round.state, 'locked');
  const h = rig();
  h.ld.onGame({ event: 'kill' });
  assert.equal(h.chat(1, '!predict win').reason, 'match-running', 'no round opened mid-match');
  h.advance(CFG.predict.quietMs);
  assert.equal(h.chat(1, '!predict win').ok, true, 'a quiet lobby opens one on demand');
});

test('supply drop: costs points, rolls an item, pays at once, card frame with rarity token and the note', () => {
  const g = rig({ rng: () => 0 }); // always the first bucket: common, first item
  g.chat(1, 'hi');
  g.advance(CFG.rate.commandGapMs);
  const r = g.chat(1, '!draw');
  assert.equal(r.ok, true);
  assert.equal(r.rarity, 'common');
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome - CFG.draw.cost + PACK.items[0].points);
  const f = ops(g.frames, 'crate')[0];
  assert.equal(f.rarity, 'common');
  assert.equal(f.token, '--steel');
  assert.equal(f.item, PACK.items[0].name);
  assert.equal(f.name, 'VIEWER1');
  assert.equal(f.text.note, CFG.text.note);
  assert.ok(f.enterMs < 600 && f.exitMs < 400);
  assert.deepEqual(f.rects.h, GUARDS.regions['lucky-draw'].rects[0]);
  assert.deepEqual(f.rects.v, GUARDS.regions['lucky-draw'].rectsV[0]);
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!draw').reason, 'draw-gap', 'one draw per viewer per perViewerGapMs');
  const p = rig();
  p.chat(5, 'hi');
  p.store.spend(p.key(5), CFG.points.welcome);
  p.advance(CFG.rate.commandGapMs);
  assert.equal(p.chat(5, '!draw').reason, 'no-points');
});

test('legendary shout-out uses the moderated name; a blocked or unsafe name shows as A VIEWER', () => {
  const g = rig({ rng: (n) => n - 1 }); // the last bucket: legendary
  g.chat(1, 'hi', { name: 'badword_guy' });
  g.advance(CFG.rate.commandGapMs);
  g.chat(1, '!draw', { name: 'badword_guy' });
  const f = ops(g.frames, 'crate')[0];
  assert.equal(f.rarity, 'legendary');
  assert.equal(f.shoutout, true);
  assert.equal(f.name, CFG.text.anon);
  g.chat(2, 'hi', { name: 'Ok Name' });
  g.advance(CFG.rate.commandGapMs);
  g.chat(2, '!draw', { name: 'Ok Name' });
  assert.equal(ops(g.frames, 'crate').at(-1).name, 'OK NAME');
});

test('per-viewer command rate limit', () => {
  const g = rig();
  g.chat(1, 'hi');
  assert.equal(g.chat(1, '!points').ok, true);
  assert.equal(g.chat(1, '!draw').reason, 'rate');
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!draw').ok, true);
  assert.equal(g.chat(2, '!points').reason, 'toast-busy', 'one points toast per globalGapMs');
});

test('platform switches: chat from a platform that is off is ignored; games pause while it streams', () => {
  const g = rig({ live: ['youtube', 'twitch'] });
  assert.equal(g.chat(1, '!draw', { platform: 'twitch' }).reason, 'platform-off');
  assert.equal(g.ld.balance(g.key(1, 'twitch')), 0, 'no points from a platform that is off');
  g.chat(2, 'hi');
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(2, '!draw').reason, 'platform-live', 'Twitch streams the same picture and is off');
  assert.equal(g.ld.state().held, true);
  g.st.live = null; // unknown list (studio file stale): fail closed
  assert.equal(g.ld.state().held, true);
  g.st.live = ['youtube', 'custom'];
  assert.equal(g.ld.state().held, false, 'a platform without a switch does not pause the games');
  g.st.live = ['kick'];
  assert.equal(g.ld.state().held, true);
  g.st.live = ['youtube'];
  assert.equal(g.ld.state().held, false);
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(2, '!draw').ok, true);
  const all = rig({ live: null, flags: { 'lucky-draw-twitch': true, 'lucky-draw-kick': true } });
  assert.equal(all.ld.state().held, false, 'every switch on: no pause even when the list is unknown');
});

test('master flag off: nothing is read and nothing shows; it switches live', () => {
  const g = rig({ flags: { 'lucky-draw': false } });
  assert.equal(g.chat(1, '!draw').reason, 'flag-off');
  assert.equal(g.ld.balance(g.key(1)), 0);
  g.ld.onLiveState(true);
  assert.equal(g.ld.state().round, null);
  g.flags['lucky-draw'] = true;
  g.chat(1, 'hi');
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!draw').ok, true);
  assert.equal(g.frames.length, 1);
});

test('guards refuse: the card waits and is tried again until ttl; points stay given', () => {
  let allow = false;
  const g = rig({ gate: () => (allow ? { allow: true } : { allow: false, reason: 'region-busy' }) });
  g.chat(1, 'hi');
  g.advance(CFG.rate.commandGapMs);
  assert.equal(g.chat(1, '!draw').ok, true);
  assert.equal(ops(g.frames, 'crate').length, 0);
  g.advance(CFG.queue.retryMs * 2);
  allow = true;
  g.advance(CFG.queue.retryMs);
  assert.equal(ops(g.frames, 'crate').length, 1);
  g.advance(CFG.timing.crate.holdMs);
  allow = false;
  g.chat(2, 'hi');
  g.advance(CFG.rate.commandGapMs);
  g.chat(2, '!draw');
  g.advance(CFG.queue.ttlMs + CFG.queue.retryMs * 2);
  allow = true;
  g.advance(CFG.queue.retryMs * 2);
  assert.equal(ops(g.frames, 'crate').length, 1, 'stale card dropped');
  assert.ok(g.ld.stats().dropped['crate-stale'] >= 1);
  assert.ok(g.ld.balance(g.key(2)) >= CFG.points.welcome - CFG.draw.cost, 'item points were given at the draw');
});

test('brake level 2 holds the cards and clears the screen; preempt takes one card down', () => {
  const g = rig();
  g.chat(1, 'hi');
  g.advance(CFG.rate.commandGapMs);
  g.chat(1, '!draw');
  const crate = ops(g.frames, 'crate')[0];
  assert.equal(g.ld.onPreempt({ name: CFG.effects.crate }), true);
  assert.deepEqual(g.frames.at(-1), { op: 'off', seq: crate.seq });
  g.ld.onBrake(2);
  g.chat(2, 'hi');
  g.advance(CFG.rate.commandGapMs);
  g.chat(2, '!draw');
  assert.equal(ops(g.frames, 'crate').length, 1, 'held under brake');
  g.ld.onBrake(0);
  assert.equal(ops(g.frames, 'crate').length, 2);
});

test('the panel updates its counts at most once per panelGapMs', () => {
  const g = rig();
  g.ld.onLiveState(true);
  for (let i = 1; i <= 6; i++) g.chat(i, '!predict win');
  assert.equal(ops(g.frames, 'panel').length, 1, 'only the open card so far');
  g.advance(CFG.predict.panelGapMs);
  const p = ops(g.frames, 'panel');
  assert.equal(p.length, 2);
  assert.equal(p[1].state, 'update');
  assert.equal(p[1].counts.win, 6);
});

test('stats and frames never carry chat text or viewer ids', () => {
  const g = rig();
  g.ld.onLiveState(true);
  g.chat(1, 'secret words here');
  g.advance(CFG.rate.commandGapMs);
  g.chat(1, '!draw');
  const all = JSON.stringify([g.frames, g.ld.stats(), g.ld.state()]);
  assert.doesNotMatch(all, /secret words/);
  assert.doesNotMatch(all, new RegExp(hex(1)));
});

test('stop returns open entries and cancels every timer', () => {
  const g = rig();
  g.ld.onLiveState(true);
  g.chat(1, '!predict win');
  g.ld.stop();
  assert.equal(g.ld.balance(g.key(1)), CFG.points.welcome);
  assert.equal(g.timers.length, 0);
});
