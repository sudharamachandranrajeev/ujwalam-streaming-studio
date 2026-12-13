// SPDX-License-Identifier: GPL-3.0-or-later
// CODM lucky draw director (D526, user 2026-12-13: chat games with free stream points only). Node stdlib only.
//
// Chat games on stream, read from chat as untrusted text (only these commands are matched; nothing else of a message
// is kept, logged or shown, and the only viewer text that reaches the page is a moderated display name):
//   !predict win|loss|over|under [points]  a match prediction with free points. A round opens in the lobby (after a
//        match result, at go-live, or on the first !predict when no gameplay event came for predict.quietMs); the first
//        kill, death or medal of the match (or predict.maxOpenMs) locks it; the next live win or loss event resolves it
//        (D494 game events). over/under compare the match's own kills with the round's line (the median of the last
//        matches, else the game pack's default). A correct pick gets its points back plus payoutPct; a round with no
//        result inside maxRoundMs, the end of the stream or the switch going off returns every entry.
//   !draw      a supply drop: costs draw.cost points, at most one per viewer per perViewerGapMs; the item is rolled
//        (rarity weights in data/games/<game>/lucky-draw.json), its points are given at once and the page plays the
//        crate opening with the item card. Epic and legendary items add a shout-out of the viewer's name.
//   !points    a short toast with the viewer's balance (moderated name; rate limited).
// Every chat message of an allowed platform earns free points (points store). There is no purchase, no cash-out and
// no prize with value anywhere; every card carries the free-entry note.
// Safety: flag `lucky-draw` (read on every event, so it switches live; off: rounds return their points and the page
// clears); a switch per platform (`lucky-draw-youtube|twitch|kick`): chat from a platform that is off is not read, and
// because Twitch and Kick get the same H picture as YouTube, the games pause while a platform that is off streams
// (live-platforms.mjs; an unknown list counts as streaming everywhere). Each viewer: one command per rate.commandGapMs.
// Every card asks the shared effect guards (own effects and region on the side of the canvas, low priority, own budget
// lane); a refused card waits and is tried again until queue.ttlMs. Stream brake level 2 holds the cards back.
//
// Frames (bridge 'luckydraw', effects scope), drawn by pages/ujwalam-lucky-draw:
//   { op: 'panel', seq, state: open|update|locked|result|void, line, counts, result?, text, rects, holdMs, enterMs, exitMs }
//   { op: 'crate', seq, rarity, rarityLabel, token, item, points, shoutout, name, text, rects, holdMs, enterMs, exitMs }
//   { op: 'toast', seq, name, points, text, rects, holdMs, enterMs, exitMs }
//   { op: 'off', seq } one card down now (preempted) | { op: 'clear' } all cards down (flag off, brake, live end)
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileBlocklist, loadBlocklistJson } from '../event-core/moderation/index.mjs';
import { loadGuardConfig } from './guards.mjs';
import { filterViewerName } from './mascots.mjs';
import { createPointsStore, viewerKey } from './lucky-draw-points.mjs';
import { readLivePlatforms } from './live-platforms.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_LUCKY_DRAW_FILE = path.join(REPO, 'data', 'effects', 'lucky-draw.json');
export const gamePackFile = (game) => path.join(REPO, 'data', 'games', game, 'lucky-draw.json');
const DEFAULT_GUARDS = path.join(REPO, 'data', 'effects', 'guards.json');
export const RARITIES = Object.freeze(['common', 'rare', 'epic', 'legendary']);
/** Words viewer-facing text never uses (UK Gambling Commission-safe wording: "predict", "draw", "points" instead). */
export const BANNED_VIEWER_WORDS = /\b(?:bet(?:s|ting|tor)?|gambl\w*|wager\w*|odds|jackpot\w*|casino\w*|roulette\w*|slots?|dice)\b/i;
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TOKEN = /^--[a-z0-9-]{1,40}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

/** Checks data/effects/lucky-draw.json. Returns it; throws RangeError listing every problem. */
export function resolveLuckyDrawConfig(c) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(c)) throw new RangeError('lucky-draw: not an object');
  if (c.version !== 1) bad('version must be 1');
  if (typeof c.game !== 'string' || !ID.test(c.game)) bad('game must be a game id');
  if (!isObj(c.flags) || !ID.test(c.flags.master ?? '') || !isObj(c.flags.platforms) || !Object.keys(c.flags.platforms).length) bad('flags.master and flags.platforms');
  else for (const [p, f] of Object.entries(c.flags.platforms)) if (!ID.test(p) || !ID.test(f)) bad(`flags.platforms.${p}`);
  if (!isObj(c.effects) || !['crate', 'panel', 'toast'].every((k) => ID.test(c.effects[k] ?? ''))) bad('effects.crate, panel and toast');
  if (!isObj(c.commands) || !['predict', 'draw', 'points'].every((k) => /^![a-z]{2,16}$/.test(c.commands[k] ?? ''))) bad('commands');
  const p = c.points ?? {};
  if (!int(p.welcome, 0, 10_000) || !int(p.perChat, 0, 1000) || !int(p.chatEveryMs, 1000, 3_600_000) || !int(p.max, 100, 10_000_000) || !int(p.maxViewers, 10, 1_000_000) || !int(p.flushMs, 100, 60_000)) bad('points');
  if (!isObj(c.rate) || !int(c.rate.commandGapMs, 0, 60_000)) bad('rate.commandGapMs');
  const q = c.predict ?? {};
  if (!int(q.stakeMin, 1, 10_000) || !int(q.stakeMax, q.stakeMin ?? 1, 100_000) || !int(q.stakeDefault, q.stakeMin ?? 1, q.stakeMax ?? 1) || !int(q.payoutPct, 1, 400)) bad('predict stakes and payoutPct');
  if (!int(q.maxOpenMs, 10_000, 3_600_000) || !int(q.maxRoundMs, 60_000, 14_400_000) || !int(q.reopenMs, 0, 600_000) || !int(q.quietMs, 0, 3_600_000) || !int(q.panelGapMs, 1000, 600_000) || !int(q.killsHistory, 1, 50) || !int(q.maxEntries, 10, 100_000)) bad('predict timings');
  if (!isObj(c.draw) || !int(c.draw.cost, 1, 100_000) || !int(c.draw.perViewerGapMs, 0, 86_400_000) || !int(c.draw.queueMax, 1, 50)) bad('draw');
  if (!isObj(c.toast) || !int(c.toast.globalGapMs, 0, 600_000) || !int(c.toast.perViewerGapMs, 0, 3_600_000)) bad('toast');
  if (!isObj(c.queue) || !int(c.queue.retryMs, 100, 60_000) || !int(c.queue.ttlMs, 1000, 600_000)) bad('queue');
  if (!isObj(c.livePlatforms) || !int(c.livePlatforms.staleMs, 1000, 600_000)) bad('livePlatforms.staleMs');
  for (const k of ['crate', 'panel', 'toast']) {
    const t = c.timing?.[k];
    if (!isObj(t) || !int(t.holdMs, 1000, 15_000) || !int(t.enterMs, 0, 599) || !int(t.exitMs, 0, 399) || t.enterMs + t.exitMs >= t.holdMs) bad(`timing.${k}: entrance < 600 ms, exit < 400 ms, both inside holdMs`);
  }
  if (!isObj(c.text)) bad('text');
  else for (const [k, v] of Object.entries(c.text)) {
    if (typeof v !== 'string' || !v.trim() || v.length > 80) bad(`text.${k} must be 1..80 characters`);
    else if (BANNED_VIEWER_WORDS.test(v)) bad(`text.${k} uses a banned word (use predict, draw, points)`);
  }
  if (isObj(c.text) && !/free entry/i.test(c.text.note ?? '') && !/no purchase/i.test(c.text.note ?? '')) bad('text.note must say free entry and no purchase');
  if (errs.length) throw new RangeError(`lucky-draw: ${errs.join('; ')}`);
  return c;
}

/** Checks a game's lucky draw pack (data/games/<game>/lucky-draw.json). Returns it; throws RangeError. */
export function validateLuckyDrawPack(g) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(g)) throw new RangeError('lucky-draw pack: not an object');
  const kl = g.killsLine;
  if (!isObj(kl) || ![kl.default, kl.min, kl.max].every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n % 1) === 0.5) || !(kl.min <= kl.default && kl.default <= kl.max)) bad('killsLine default/min/max must be x.5 numbers with min <= default <= max');
  if (!Array.isArray(g.rarities) || g.rarities.map((r) => r?.id).join(',') !== RARITIES.join(',')) bad(`rarities must be ${RARITIES.join(', ')} in that order`);
  else for (const r of g.rarities) {
    if (!(typeof r.weight === 'number' && r.weight > 0 && r.weight <= 1000)) bad(`rarity ${r.id}: weight`);
    if (!TOKEN.test(r.token ?? '')) bad(`rarity ${r.id}: token must be a theme token name`);
    if (typeof r.label !== 'string' || !/^[A-Z][A-Z -]{1,19}$/.test(r.label)) bad(`rarity ${r.id}: label`);
  }
  if (!Array.isArray(g.items) || !g.items.length) bad('items');
  else {
    for (const it of g.items) {
      if (!ID.test(it?.id ?? '') || !RARITIES.includes(it?.rarity)) bad(`item ${it?.id}: id and rarity`);
      if (typeof it?.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 '-]{1,27}$/.test(it.name) || BANNED_VIEWER_WORDS.test(it.name)) bad(`item ${it?.id}: name`);
      if (!int(it?.points, 1, 100_000)) bad(`item ${it?.id}: points`);
      if (it?.shoutout !== undefined && typeof it.shoutout !== 'boolean') bad(`item ${it?.id}: shoutout`);
    }
    for (const r of RARITIES) if (!g.items.some((it) => it.rarity === r)) bad(`no item of rarity ${r}`);
    if (new Set(g.items.map((it) => it.id)).size !== g.items.length) bad('two items share an id');
  }
  if (errs.length) throw new RangeError(`lucky-draw pack: ${errs.join('; ')}`);
  return g;
}

export function loadLuckyDrawConfig(file = DEFAULT_LUCKY_DRAW_FILE) { return resolveLuckyDrawConfig(JSON.parse(readFileSync(file, 'utf8'))); }
export function loadLuckyDrawPack(game) { return validateLuckyDrawPack(JSON.parse(readFileSync(gamePackFile(game), 'utf8'))); }

/** The command of a chat text, or null: { cmd: 'predict', pick, stake|null } | { cmd: 'draw' } | { cmd: 'points' }. */
export function parseCommand(text, commands) {
  if (typeof text !== 'string' || text.length > 200) return null;
  const s = text.trim().toLowerCase();
  if (s.length > 64) return null;
  const parts = s.split(/\s+/);
  if (parts[0] === commands.draw && parts.length === 1) return { cmd: 'draw' };
  if (parts[0] === commands.points && parts.length === 1) return { cmd: 'points' };
  if (parts[0] === commands.predict && (parts.length === 2 || parts.length === 3) && ['win', 'loss', 'over', 'under'].includes(parts[1])) {
    if (parts.length === 3 && !/^\d{1,6}$/.test(parts[2])) return null;
    return { cmd: 'predict', pick: parts[1], stake: parts.length === 3 ? Number(parts[2]) : null };
  }
  return null;
}

/** The kills line for the next round: the median of the last kill counts plus 0.5, held to the pack's range. */
export function killsLine(history, pack) {
  const kl = pack.killsLine;
  if (!history.length) return kl.default;
  const xs = history.slice().sort((a, b) => a - b);
  const mid = xs[Math.floor((xs.length - 1) / 2)];
  return Math.max(kl.min, Math.min(kl.max, Math.floor(mid) + 0.5));
}

/** Rolls one item: rarity by weight, then an item of that rarity (equal chance). rng(n) -> integer 0..n-1. */
export function rollItem(pack, rng) {
  const total = pack.rarities.reduce((a, r) => a + Math.round(r.weight * 1000), 0);
  let x = rng(total);
  let rarity = pack.rarities[pack.rarities.length - 1];
  for (const r of pack.rarities) { const w = Math.round(r.weight * 1000); if (x < w) { rarity = r; break; } x -= w; }
  const items = pack.items.filter((it) => it.rarity === rarity.id);
  return { rarity, item: items[rng(items.length)] };
}

/**
 * opts: { config?, configFile?, pack?, guardsConfig?, flagOn(id), gate({ name, source }) -> { allow, reason },
 *         publish(frame), dataDir?, store? (createPointsStore), livePlatforms?() -> string[] | null, blocklist? (raw json),
 *         now?, setTimer?, clearTimer?, rng?(n) -> 0..n-1, log? }
 */
export function createLuckyDraw(opts = {}) {
  const cfg = opts.config ? resolveLuckyDrawConfig(opts.config) : loadLuckyDrawConfig(opts.configFile);
  const pack = opts.pack ? validateLuckyDrawPack(opts.pack) : loadLuckyDrawPack(cfg.game);
  const guardsCfg = opts.guardsConfig ?? loadGuardConfig(DEFAULT_GUARDS);
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  const rng = opts.rng ?? ((n) => randomInt(n));
  const bl = (() => { try { return compileBlocklist(opts.blocklist ?? loadBlocklistJson().json); } catch { return { dropUser: new Set(), dropMessage: [], rejectReply: [] }; } })();
  const flagOn = (id) => { try { return opts.flagOn?.(id) === true; } catch { return false; } };
  const publish = (f) => { try { opts.publish?.(f); } catch (e) { opts.log?.(`lucky-draw: publish (${e?.message ?? e})`); } };
  const store = opts.store ?? createPointsStore({ dataDir: opts.dataDir, now, max: cfg.points.max, maxViewers: cfg.points.maxViewers, flushMs: cfg.points.flushMs, setTimer, clearTimer, log: opts.log });
  const livePlatforms = opts.livePlatforms ?? (() => readLivePlatforms(opts.dataDir, { now, staleMs: cfg.livePlatforms.staleMs }));

  const rects = {};
  for (const [kind, name] of Object.entries(cfg.effects)) {
    const def = guardsCfg.effects?.[name];
    const reg = def ? guardsCfg.regions?.[def.region] : null;
    if (!reg?.rects?.[0]) throw new RangeError(`lucky-draw: guards effect ${name} or its region is missing`);
    rects[kind] = { h: reg.rects[0].slice(), v: (reg.rectsV ?? reg.rects)[0].slice() };
  }
  const effectKind = new Map(Object.entries(cfg.effects).map(([k, n]) => [n, k]));

  const stats = { chat: 0, earned: 0, commands: {}, refused: {}, shown: {}, dropped: {}, preempted: 0, rounds: 0, resolved: 0, voided: 0, draws: 0, rarity: {} };
  const count = (o, k) => { o[k] = (o[k] ?? 0) + 1; };
  const lastCmd = new Map();      // viewer key -> time of their last accepted command
  const lastDraw = new Map();     // viewer key -> time of their last draw
  const lastToast = new Map();    // viewer key -> time of their last points toast
  let lastToastAt = -Infinity;
  const queue = [];               // cards waiting for the guards: { kind, frame, at }
  const active = new Map();       // effect name -> { seq, until }
  const killsSeen = [];           // kill counts of the last finished matches
  let round = null;               // { id, state: open|locked, openedAt, lockedAt, line, kills, entries: Map, counts, lastPanelAt }
  let roundSeq = 0;
  let lastPlayAt = -Infinity;     // last kill, death or medal game event
  let matchKills = 0;             // own kills of the match now running
  let reopenTimer = null;
  let lockTimer = null;
  let voidTimer = null;
  let panelTimer = null;
  let drainTimer = null;
  let brake = 0;
  let wasOn = null;
  let seq = 0;
  let stopped = false;

  const master = () => flagOn(cfg.flags.master);
  const platformOn = (p) => typeof cfg.flags.platforms[p] === 'string' && flagOn(cfg.flags.platforms[p]);
  /** true while a platform whose switch is off is streaming (or the list is unknown and some switch is off). Platforms
   *  without a switch (a custom server, Facebook, Instagram) do not pause the games. */
  function heldByPlatform() {
    const off = Object.keys(cfg.flags.platforms).filter((p) => !platformOn(p));
    if (!off.length) return false;
    let live;
    try { live = livePlatforms(); } catch { live = null; }
    if (!Array.isArray(live)) return true;
    return live.some((p) => off.includes(p));
  }
  const later = (fn, ms) => setTimer(() => { if (!stopped) fn(); }, Math.max(1, ms));
  const cancel = (h) => { if (h) clearTimer(h); return null; };

  /** Flag watch: switched off -> rounds return their points, queue and screen clear. Returns whether it is on. */
  function checkOn() {
    const on = master();
    if (wasOn === true && !on) { voidRound('flag-off'); clearScreen('flag-off'); }
    wasOn = on;
    return on;
  }
  function clearScreen(reason) {
    for (let i = 0; i < queue.length; i++) count(stats.dropped, reason);
    queue.length = 0;
    drainTimer = cancel(drainTimer);
    if (active.size) { active.clear(); publish({ op: 'clear' }); }
  }

  // ---- cards and the guards ----
  function frameBase(kind) {
    const t = cfg.timing[kind];
    seq += 1;
    return { seq, rects: { h: rects[kind].h.slice(), v: rects[kind].v.slice() }, holdMs: t.holdMs, enterMs: t.enterMs, exitMs: t.exitMs };
  }
  function enqueue(kind, frame) {
    if (kind === 'panel') { // only the newest panel state waits
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === 'panel') { queue.splice(i, 1); count(stats.dropped, 'panel-replaced'); }
    }
    queue.push({ kind, frame, at: now() });
    drain();
  }
  function schedule(ms) {
    if (stopped || drainTimer) return;
    drainTimer = later(() => { drainTimer = null; drain(); }, ms);
  }
  function drain() {
    if (stopped) return;
    const t = now();
    for (const [n, a] of active) if (t >= a.until) active.delete(n);
    while (queue.length && t - queue[0].at > cfg.queue.ttlMs) { const q = queue.shift(); count(stats.dropped, `${q.kind}-stale`); }
    if (!queue.length) return;
    if (!master()) { clearScreen('flag-off'); return; }
    if (brake >= 2 || heldByPlatform()) { schedule(cfg.queue.retryMs); return; }
    const head = queue[0];
    const name = cfg.effects[head.kind];
    let v;
    try { v = opts.gate ? opts.gate({ name, source: 'chat' }) : { allow: true }; } catch { v = { allow: false, reason: 'gate-error' }; }
    if (!v?.allow) {
      count(stats.refused, `guard-${v?.reason ?? 'refused'}`);
      const busy = [...active.values()].map((a) => a.until - t).filter((ms) => ms > 0);
      schedule(busy.length ? Math.min(cfg.queue.retryMs, ...busy) : cfg.queue.retryMs);
      return;
    }
    queue.shift();
    active.set(name, { seq: head.frame.seq, until: t + head.frame.holdMs + 1 });
    count(stats.shown, head.kind);
    publish(head.frame);
    if (queue.length) schedule(Math.min(cfg.queue.retryMs, head.frame.holdMs + 1));
  }

  // ---- prediction rounds ----
  function panel(state, extra = {}) {
    if (!round && state !== 'result' && state !== 'void') return;
    const r = round;
    const f = {
      op: 'panel', ...frameBase('panel'), state,
      line: r ? r.line : extra.line ?? null,
      counts: r ? { ...r.counts } : extra.counts ?? { win: 0, loss: 0, over: 0, under: 0 },
      text: { title: state === 'result' ? cfg.text.panelResult : cfg.text.panelTitle, how: state === 'locked' ? cfg.text.panelLocked : state === 'void' ? cfg.text.panelVoid : cfg.text.panelHow, note: cfg.text.note },
      ...(extra.result ? { result: extra.result } : {}),
    };
    if (r) r.lastPanelAt = now();
    enqueue('panel', f);
  }
  /** An entry changed: the panel shows the new counts at most once per panelGapMs. */
  function panelSoon() {
    if (!round || panelTimer) return;
    const wait = round.lastPanelAt + cfg.predict.panelGapMs - now();
    if (wait <= 0) { panel('update'); return; }
    panelTimer = later(() => { panelTimer = null; if (round?.state === 'open') panel('update'); }, wait);
  }
  function openRound(why) {
    if (round || stopped || !master()) return false;
    reopenTimer = cancel(reopenTimer);
    roundSeq += 1;
    round = { id: roundSeq, state: 'open', openedAt: now(), lockedAt: null, line: killsLine(killsSeen, pack), kills: 0, entries: new Map(), counts: { win: 0, loss: 0, over: 0, under: 0 }, lastPanelAt: -Infinity, why };
    stats.rounds += 1;
    lockTimer = cancel(lockTimer);
    lockTimer = later(() => { lockTimer = null; lockRound('timer'); }, cfg.predict.maxOpenMs);
    voidTimer = cancel(voidTimer);
    voidTimer = later(() => { voidTimer = null; voidRound('timeout'); }, cfg.predict.maxRoundMs);
    panel('open');
    return true;
  }
  function lockRound(why) {
    if (!round || round.state !== 'open') return false;
    round.state = 'locked';
    round.lockedAt = now();
    round.lockWhy = why;
    lockTimer = cancel(lockTimer);
    panelTimer = cancel(panelTimer);
    if (round.entries.size) panel('locked');
    return true;
  }
  function endRound() {
    lockTimer = cancel(lockTimer); voidTimer = cancel(voidTimer); panelTimer = cancel(panelTimer);
    round = null;
  }
  /** No result: every entry gets its points back. */
  function voidRound(why) {
    if (!round) return false;
    let refunded = 0;
    for (const [k, e] of round.entries) for (const x of [e.result, e.kills]) if (x) { store.credit(k, x.stake); refunded += x.stake; }
    const had = round.entries.size > 0;
    const counts = { ...round.counts };
    const line = round.line;
    stats.voided += 1;
    endRound();
    if (had && why !== 'flag-off' && master()) panel('void', { line, counts, result: { refunded } });
    return true;
  }
  function resolveRound(outcome) {
    if (!round) return false;
    const r = round;
    const ou = r.kills > r.line ? 'over' : 'under';
    let winners = 0; let paid = 0;
    const back = (stake) => stake + Math.floor((stake * cfg.predict.payoutPct) / 100);
    for (const [k, e] of r.entries) {
      let won = false;
      if (e.result?.pick === outcome) { const n = back(e.result.stake); store.credit(k, n); paid += n; won = true; }
      if (e.kills?.pick === ou) { const n = back(e.kills.stake); store.credit(k, n); paid += n; won = true; }
      if (won) winners += 1;
    }
    killsSeen.push(r.kills);
    while (killsSeen.length > cfg.predict.killsHistory) killsSeen.shift();
    stats.resolved += 1;
    const had = r.entries.size > 0;
    const counts = { ...r.counts };
    endRound();
    if (had) panel('result', { line: r.line, counts, result: { outcome, kills: r.kills, overUnder: ou, winners, entries: r.entries.size, paid } });
    scheduleReopen(had);
    return true;
  }
  /** The next round opens in the lobby after a match result (after the result card when there was one). */
  function scheduleReopen(afterCard) {
    reopenTimer = cancel(reopenTimer);
    reopenTimer = later(() => { reopenTimer = null; if (master()) openRound('after-match'); }, cfg.predict.reopenMs + (afterCard ? cfg.timing.panel.holdMs : 0));
  }

  // ---- chat ----
  function refuse(reason) { count(stats.refused, reason); return { ok: false, reason }; }
  function shownName(ev) {
    const f = filterViewerName(ev?.user?.displayName, bl);
    return f.ok ? f.name.toUpperCase() : cfg.text.anon;
  }
  function doPredict(k, c) {
    if (!round) {
      if (now() - lastPlayAt < cfg.predict.quietMs) return refuse('match-running');
      openRound('chat');
    }
    if (!round || round.state !== 'open') return refuse('locked');
    const kind = c.pick === 'win' || c.pick === 'loss' ? 'result' : 'kills';
    const e = round.entries.get(k) ?? {};
    if (e[kind]) return refuse('already');
    if (!round.entries.has(k) && round.entries.size >= cfg.predict.maxEntries) return refuse('round-full');
    const bal = store.balance(k);
    if (bal < cfg.predict.stakeMin) return refuse('no-points');
    const want = c.stake ?? cfg.predict.stakeDefault;
    const stake = Math.min(bal, Math.max(cfg.predict.stakeMin, Math.min(cfg.predict.stakeMax, want)));
    if (!store.spend(k, stake)) return refuse('no-points');
    e[kind] = { pick: c.pick, stake };
    round.entries.set(k, e);
    round.counts[c.pick] += 1;
    panelSoon();
    return { ok: true, stake };
  }
  function doDraw(k, ev) {
    const t = now();
    if (t - (lastDraw.get(k) ?? -Infinity) < cfg.draw.perViewerGapMs) return refuse('draw-gap');
    if (queue.filter((q) => q.kind === 'crate').length >= cfg.draw.queueMax) return refuse('queue-full');
    if (!store.spend(k, cfg.draw.cost)) return refuse('no-points');
    lastDraw.set(k, t);
    const { rarity, item } = rollItem(pack, rng);
    const balance = store.credit(k, item.points);
    stats.draws += 1;
    count(stats.rarity, rarity.id);
    enqueue('crate', {
      op: 'crate', ...frameBase('crate'), rarity: rarity.id, rarityLabel: rarity.label, token: rarity.token,
      item: item.name, points: item.points, shoutout: item.shoutout === true, name: shownName(ev),
      text: { title: cfg.text.drawTitle, how: cfg.text.drawHow, shoutout: cfg.text.shoutout, note: cfg.text.note },
    });
    return { ok: true, rarity: rarity.id, item: item.id, points: item.points, balance };
  }
  function doPoints(k, ev) {
    const t = now();
    if (t - lastToastAt < cfg.toast.globalGapMs) return refuse('toast-busy');
    if (t - (lastToast.get(k) ?? -Infinity) < cfg.toast.perViewerGapMs) return refuse('toast-gap');
    const f = filterViewerName(ev?.user?.displayName, bl);
    if (!f.ok) return refuse('name');
    lastToast.set(k, t); lastToastAt = t;
    enqueue('toast', { op: 'toast', ...frameBase('toast'), name: f.name.toUpperCase(), points: store.balance(k), text: { title: cfg.text.pointsTitle, note: cfg.text.note } });
    return { ok: true };
  }
  function prune(t) {
    const drop = (m, ms) => { if (m.size > 5000) for (const [k, at] of m) if (t - at >= ms) m.delete(k); };
    drop(lastCmd, cfg.rate.commandGapMs); drop(lastDraw, cfg.draw.perViewerGapMs); drop(lastToast, cfg.toast.perViewerGapMs);
  }

  function onChat(ev) {
    if (stopped || ev?.kind !== 'chat.message') return null;
    stats.chat += 1;
    if (!checkOn()) return refuse('flag-off');
    if (!platformOn(ev.platform)) return refuse('platform-off');
    const k = viewerKey(ev);
    if (!k) return refuse('no-viewer');
    const t = now();
    prune(t);
    const e = store.earn(k, { welcome: cfg.points.welcome, perChat: cfg.points.perChat, everyMs: cfg.points.chatEveryMs });
    if (e.added > 0) stats.earned += e.added;
    const c = parseCommand(ev.text, cfg.commands);
    if (!c) return null;
    if (t - (lastCmd.get(k) ?? -Infinity) < cfg.rate.commandGapMs) return refuse('rate');
    lastCmd.set(k, t);
    count(stats.commands, c.cmd);
    if (heldByPlatform()) return refuse('platform-live');
    if (c.cmd === 'predict') return doPredict(k, c);
    if (c.cmd === 'draw') return doDraw(k, ev);
    return doPoints(k, ev);
  }

  /** D494 live game events (the bridge's checked 'game' frame data). */
  function onGame(d) {
    if (stopped || !isObj(d) || typeof d.event !== 'string') return false;
    if (!checkOn()) return false;
    const t = now();
    if (['kill', 'death', 'medal', 'multikill', 'revenge'].includes(d.event)) {
      lastPlayAt = t;
      // the match's own kills: the game's counter when the event carries one (D510), else one per kill event
      if (d.event === 'kill') matchKills = Number.isInteger(d.count) && d.count >= 0 ? d.count : matchKills + 1;
      if (round) round.kills = matchKills;
      if (round?.state === 'open') lockRound(d.event);
      return true;
    }
    if (d.event === 'win' || d.event === 'loss') {
      if (round) round.kills = matchKills;
      else { killsSeen.push(matchKills); while (killsSeen.length > cfg.predict.killsHistory) killsSeen.shift(); scheduleReopen(false); }
      resolveRound(d.event);
      matchKills = 0;
      lastPlayAt = -Infinity; // the match is over: the lobby is quiet
      return true;
    }
    return false;
  }

  function onLiveState(live) {
    if (typeof live !== 'boolean') return;
    if (live) {
      killsSeen.length = 0;
      lastPlayAt = -Infinity;
      matchKills = 0;
      if (!round && checkOn()) openRound('go-live');
    } else {
      voidRound('live-end');
      reopenTimer = cancel(reopenTimer);
      clearScreen('live-end');
    }
  }

  function onBrake(level) {
    brake = Number.isInteger(level) ? level : 0;
    if (brake >= 2 && active.size) { active.clear(); publish({ op: 'clear' }); }
    if (brake < 2) drain();
  }

  /** Guards onPreempt: a card taken by a higher-priority effect comes down now. */
  function onPreempt(p) {
    const name = typeof p === 'string' ? p : p?.name;
    const a = active.get(name);
    if (!a) return false;
    active.delete(name);
    stats.preempted += 1;
    publish({ op: 'off', seq: a.seq });
    return true;
  }

  function stop() {
    stopped = true;
    for (const h of [reopenTimer, lockTimer, voidTimer, panelTimer, drainTimer]) cancel(h);
    reopenTimer = lockTimer = voidTimer = panelTimer = drainTimer = null;
    if (round) { for (const [k, e] of round.entries) for (const x of [e.result, e.kills]) if (x) store.credit(k, x.stake); round = null; }
    queue.length = 0;
    active.clear();
    store.stop();
  }

  return {
    onChat, onGame, onLiveState, onBrake, onPreempt, stop, drain,
    owns: (name) => effectKind.has(name),
    /** Opens a prediction round now (tests, a later studio button). */
    openRound: () => (checkOn() ? openRound('manual') : false),
    balance: (k) => store.balance(k),
    state: () => ({
      on: master(), held: heldByPlatform(), brake, queued: queue.map((q) => q.kind), active: [...active.keys()],
      round: round ? { id: round.id, state: round.state, line: round.line, kills: round.kills, entries: round.entries.size, counts: { ...round.counts } } : null,
      killsSeen: killsSeen.slice(),
    }),
    stats: () => JSON.parse(JSON.stringify(stats)),
  };
}
