// SPDX-License-Identifier: GPL-3.0-or-later
// Live game effects (D493, gameplay live-fx plan 2026-12-06, wave 1): the config and registry presets, the big-moment
// rule, the saves.jsonl reader, the director (moments, looks, the guards' queue, hype meter, voice word), the replay
// file route, the Live FX layers and the page's safety rules (safe DOM, no CDN, entrance and exit times).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { bigMoment, createLiveFx, loadLiveFx, MAX_PREDICT_VOTERS, readSaveRows, replayPath, REPLAY_PATH, validateLiveFxConfig } from '../services/overlay-server/livefx.mjs';
import { gameBusEvent } from '../services/overlay-server/bridge.mjs';
import { createEffectGuards, loadFlashMeasurements, loadGuardConfig } from '../services/overlay-server/guards.mjs';
import { byteRange, createStaticServer } from '../services/overlay-server/static.mjs';
import { ensurePageLayers } from '../services/elements/index.mjs';
import { LIVEFX_PAGE, liveFxLayers } from '../services/studio-ui/livefx-routes.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-livefx-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const bundle = loadLiveFx();
const FLAGS = JSON.parse(readFileSync(path.join(REPO, 'data', 'flags.json'), 'utf8')).flags;

/** A director with fake flags, gate and clock. rows: what readSaveRows returns (mutable). */
const GUARDS = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
function rig({ flags = {}, gate = () => ({ allow: true }), rows = [], camera, replayDir } = {}) {
  let t = Date.parse('2026-12-06T20:00:00Z');
  const timers = [];
  const out = [];
  const on = (id) => (id in flags ? flags[id] : FLAGS.find((f) => f.id === id)?.default === true);
  const fx = createLiveFx({ bundle, flagOn: on, gate, publish: (f) => out.push(f), now: () => t, readRows: () => rows, camera, replayDir,
    guardMs: (name) => GUARDS.effects[name]?.durationMs ?? null,
    setTimer: (fn, ms) => { const x = { at: t + ms, fn }; timers.push(x); return x; }, clearTimer: (x) => { const i = timers.indexOf(x); if (i >= 0) timers.splice(i, 1); } });
  const advance = (ms) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > end) break;
      const x = timers.shift(); t = x.at; x.fn();
    }
    t = end;
  };
  return { fx, out, advance, rows, now: () => t, iso: (dms = 0) => new Date(t + dms).toISOString() };
}
const effects = (out) => out.map((f) => f.effect).filter((e) => e !== 'hype-state');

describe('config and registry', () => {
  test('every effect has a preset with checked params; the looks name a token for every colour role; the moment pool holds bursts only', () => {
    assert.equal(bundle.presets.get('lfx-takeover').params.showMs, 1950);
    assert.equal(bundle.presets.get('lfx-replay').params.rate, 0.5);
    assert.deepEqual(bundle.looks.items.map((i) => i.id), ['lfx-look-esports', 'lfx-look-neon', 'lfx-look-fire']);
    for (const i of bundle.looks.items) for (const v of Object.values(bundle.presets.get(i.id).params.palette)) assert.match(v, /^--[a-z0-9-]+$/);
    assert.deepEqual(bundle.moment.items.map((i) => i.id).sort(), ['lfx-edge-arcs', 'lfx-emote-fountain']);
    assert.throws(() => validateLiveFxConfig({ ...bundle.config, saves: { pollMs: 1, waitMs: 4000 } }), /pollMs/);
  });

  test('switches: every live-fx flag is a Settings feature on the Game effects page, ON (onBy D493/D504/D506) except per-moment look and clutch', () => {
    const ids = FLAGS.filter((f) => f.id === 'live-fx' || f.id.startsWith('live-fx-'));
    assert.equal(ids.length, 32);
    const defaultOff = new Set(['live-fx-look-per-moment', 'live-fx-clutch']);
    for (const f of ids) {
      assert.equal(f.page, 'livefx'); assert.equal(f.setting, true);
      assert.equal(f.default, !defaultOff.has(f.id), f.id);
      if (f.default) assert.ok(['D493', 'D504', 'D506'].includes(f.onBy), `${f.id} onBy ${f.onBy}`);
      else assert.equal(f.onBy, undefined, `${f.id} must not have onBy`);
    }
  });

  test('guards: the live effects and their regions load, avoid the built-in camera boxes and every one has a flash measurement on H and V', () => {
    const cfg = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
    const m = loadFlashMeasurements(path.join(REPO, 'data', 'effects', 'flash-measurements.json'));
    const cam = { h: [0.0104, 0.5639, 0.2052, 0.3463], v: [0.4, 0.01, 0.48, 0.23] };
    const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    for (const k of Object.keys(bundle.config.effects)) {
      const g = bundle.config.effects[k].guard;
      const e = cfg.effects[g];
      assert.ok(e, g);
      for (const cv of ['h', 'v']) {
        assert.ok(m.measurements[g]?.[cv]?.flashesPerSecond <= 3, `${g} ${cv} measured`);
        assert.equal(m.measurements[g][cv].method, 'frames');
      }
      if (e.region === 'edge') continue; // the arcs: refused (drop) while the camera pop holds the camera box
      const r = cfg.regions[e.region];
      for (const q of r.rects) assert.ok(!hit(q, cam.h), `${g} clear of the H camera`);
      for (const q of r.rectsV ?? r.rects) assert.ok(!hit(q, cam.v), `${g} clear of the V camera`);
    }
    assert.equal(cfg.effects['lfx-arcs'].onOverlap, 'drop');
    assert.equal(cfg.effects['lfx-fountain'].onOverlap, 'drop');
  });

  test('stream brake (D494): at level 2 the heavy live effects are refused; light DOM effects still play', () => {
    const cfg = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
    const heavy = Object.keys(cfg.effects).filter((id) => id.startsWith('lfx-') && cfg.effects[id].heavy === true).sort();
    assert.deepEqual(heavy, [
      'lfx-arcs', 'lfx-clutch', 'lfx-death-scrim', 'lfx-ember-atmo', 'lfx-fountain', 'lfx-heat-glow',
      'lfx-hype-level', 'lfx-kill-stinger', 'lfx-lock-victory', 'lfx-match-wipe', 'lfx-reactive-border',
      'lfx-replay', 'lfx-spark-hit', 'lfx-takeover',
    ]);
    for (const id of heavy) assert.match(cfg.effects[id].heavySource, /^D494 brake: /, id);
    let nowMs = 0;
    const g = createEffectGuards({ config: cfg, now: () => nowMs });
    g.setBrake({ level: 2 });
    for (const id of heavy) assert.equal(g.gate({ name: id, source: 'test' }).reason, 'brake', id);
    for (const light of ['lfx-voice', 'lfx-kill-slam', 'lfx-stats-chip', 'lfx-mvp-crown']) {
      assert.equal(g.gate({ name: light, source: 'test' }).allow, true, light);
      nowMs += 5000;
    }
    g.setBrake({ level: 0 });
    g.stop();
  });

  test('regions: rectsV gives the vertical canvas its own rects', () => {
    const cfg = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
    const g = createEffectGuards({ config: cfg, now: () => 0 });
    assert.deepEqual(g.regionRects('lfx-pip').h, cfg.regions['lfx-pip'].rects);
    assert.deepEqual(g.regionRects('lfx-pip').v, cfg.regions['lfx-pip'].rectsV);
    assert.deepEqual(g.regionRects('center').v, cfg.regions.center.rects);
    g.stop();
  });
});

describe('big moment', () => {
  const rule = bundle.config.bigMoment;
  const w = bundle.weights;
  test('a medal weighing at least Fury Kill is big; the strongest names the word, without "KILL"', () => {
    assert.equal(bigMoment({ labels: ['Triple Kill'] }, w, rule), null);
    assert.deepEqual(bigMoment({ labels: ['Triple Kill', 'Fury Kill'] }, w, rule), { label: 'Fury Kill', weight: 4, word: 'FURY' });
    assert.equal(bigMoment({ labels: ['Fury Kill', 'Mega Kill'] }, w, rule).word, 'MEGA');
    assert.equal(bigMoment({ labels: ['Merciless'] }, w, rule).word, 'MERCILESS');
    assert.equal(bigMoment({ labels: 'Fury Kill' }, w, rule), null);
    assert.equal(bigMoment({ labels: ['Fury Kill'] }, {}, rule), null, 'no ranking weights: no big moment');
  });
});

describe('saves.jsonl and replay files', () => {
  test('reads the newest session folder only, skips bad lines; replayPath takes only an existing replay-* file, H first', () => {
    const d = tmp();
    const s1 = path.join(d, 'live-clips', 'a'), s2 = path.join(d, 'live-clips', 'b');
    mkdirSync(s1, { recursive: true }); mkdirSync(s2, { recursive: true });
    writeFileSync(path.join(s1, 'saves.jsonl'), '{"at":"2026-12-01T00:00:00Z"}\n');
    const rec = path.join(d, 'replay'); mkdirSync(rec);
    const fh = path.join(rec, 'replay-H-20261206-200000.mkv'), fv = path.join(rec, 'replay-V-20261206-200000.mkv');
    writeFileSync(fh, 'x'); writeFileSync(fv, 'y');
    writeFileSync(path.join(s2, 'saves.jsonl'), `not json\n${JSON.stringify({ at: '2026-12-06T20:00:01Z', labels: ['Fury Kill'], files: [{ canvas: 'V', path: fv }, { canvas: 'H', path: fh }] })}\n`);
    utimesSync(path.join(s1, 'saves.jsonl'), new Date('2026-12-01'), new Date('2026-12-01'));
    const rows = readSaveRows(d);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].at, '2026-12-06T20:00:01Z');
    const pat = bundle.config.replayFile.pattern;
    assert.equal(path.basename(replayPath(rows[0], pat, rec)), 'replay-H-20261206-200000.mkv');
    assert.equal(path.basename(replayPath({ files: [{ canvas: 'V', path: fv }] }, pat, rec)), 'replay-V-20261206-200000.mkv');
    const other = path.join(rec, 'secret.mkv'); writeFileSync(other, 'z');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: other }] }, pat, rec), null, 'not a replay name');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: 'replay-H-1.mkv' }] }, pat, rec), null, 'not absolute');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: path.join(rec, 'replay-H-gone.mkv') }] }, pat, rec), null, 'missing');
    // review L5: only a file directly in the host's replay folder (real paths); no folder given: nothing
    assert.equal(replayPath(rows[0], pat), null, 'no replay folder');
    assert.equal(replayPath(rows[0], pat, 'replay'), null, 'a relative replay folder');
    const elsewhere = path.join(d, 'elsewhere'); mkdirSync(elsewhere);
    const fo = path.join(elsewhere, 'replay-H-20261206-200001.mkv'); writeFileSync(fo, 'o');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: fo }] }, pat, rec), null, 'outside the replay folder');
    const sub = path.join(rec, 'sub'); mkdirSync(sub);
    const fs2 = path.join(sub, 'replay-H-20261206-200002.mkv'); writeFileSync(fs2, 's');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: fs2 }] }, pat, rec), null, 'a sub-folder is not the replay folder');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: path.join(rec, '..', 'elsewhere', 'replay-H-20261206-200001.mkv') }] }, pat, rec), null, 'a .. path out');
    let linked = false;
    try { symlinkSync(fo, path.join(rec, 'replay-H-20261206-200003.mkv'), 'file'); linked = true; } catch { /* no symlink right on this PC */ }
    if (linked) assert.equal(replayPath({ files: [{ canvas: 'H', path: path.join(rec, 'replay-H-20261206-200003.mkv') }] }, pat, rec), null, 'a link out of the folder');
    assert.deepEqual(readSaveRows(path.join(d, 'nothing')), []);
  });
});

describe('director', () => {
  test('a kill-chain save with a big medal: hype, then the takeover (with the camera box), then the replay by token', () => {
    const d = tmp();
    const f = path.join(d, 'replay-H-20261206-200000.mkv'); writeFileSync(f, 'video');
    const r = rig({ camera: () => ({ h: [[0.01, 0.56, 0.2, 0.35]] }), replayDir: d });
    assert.equal(r.fx.onHype('kill'), true);
    assert.deepEqual(effects(r.out), [], 'waits for the saves.jsonl row');
    r.rows.push({ at: r.iso(500), labels: ['Triple Kill', 'Fury Kill'], anchorBack: 6.5, endBack: 3, files: [{ canvas: 'H', path: f }] });
    r.advance(300);
    assert.deepEqual(effects(r.out), ['takeover', 'replay']);
    const to = r.out.find((x) => x.effect === 'takeover');
    assert.equal(to.word, 'FURY');
    assert.deepEqual(to.camera, { h: [[0.01, 0.56, 0.2, 0.35]] });
    assert.match(to.look.id, /^(esports|neon|fire)$/);
    const rp = r.out.find((x) => x.effect === 'replay');
    assert.match(rp.src, new RegExp(`^${REPLAY_PATH}[a-f0-9]{16}$`));
    assert.equal(rp.backSec, 6.5);
    assert.equal(r.fx.replayFile(rp.src.slice(REPLAY_PATH.length)), path.resolve(f));
    assert.equal(r.fx.replayFile('0123456789abcdef'), null);
    assert.equal(r.fx.replayFile('../x'), null);
    const hs = r.out.find((x) => x.effect === 'hype-state');
    assert.equal(hs.kill, true);
    assert.equal(hs.value, 25);
    // review M1/L4: every cue carries its guard's duration; the page fits its timeline into it
    assert.equal(to.maxMs, GUARDS.effects['lfx-takeover'].durationMs);
    assert.equal(rp.maxMs, GUARDS.effects['lfx-replay'].durationMs);
    // review L6: a token lives tokenMs after its cue, and stop() drops every token
    const tok = rp.src.slice(REPLAY_PATH.length);
    r.advance(bundle.config.replayFile.tokenMs + 1);
    assert.equal(r.fx.replayFile(tok), null, 'expired');
    const r2 = rig({ replayDir: d });
    r2.fx.onHype('kill');
    r2.rows.push({ at: r2.iso(500), labels: ['Double Kill'], files: [{ canvas: 'H', path: f }] });
    r2.advance(300);
    const tok2 = r2.out.find((x) => x.effect === 'replay').src.slice(REPLAY_PATH.length);
    assert.equal(r2.fx.replayFile(tok2), path.resolve(f));
    r2.fx.stop();
    assert.equal(r2.fx.replayFile(tok2), null, 'stop clears the tokens');
  });

  test('D494 game events first: a medal plays the moment at once, once per chain; a later big medal still gets its takeover; the save then adds only the replay', () => {
    const d = tmp();
    const f = path.join(d, 'replay-H-20261206-200000.mkv'); writeFileSync(f, 'video');
    const r = rig({ replayDir: d });
    const g = (event, label, seq) => ({ event, detector: event === 'kill' ? 'M5' : 'M3', label: label ?? null, status: 'unverified', mode: null, tier: null, atMs: r.now(), seq });
    const w1 = (xs) => xs.filter((e) => ['fountain', 'arcs', 'takeover', 'replay'].includes(e));
    assert.equal(r.fx.onGame(g('kill', null, 1)), true);
    assert.ok(r.out.some((x) => x.effect === 'hype-state'), 'a kill fills the meter');
    const r1 = r.fx.onGame(g('medal', 'Double Kill', 2));
    assert.equal(r1, 'shown');
    assert.equal(w1(effects(r.out)).length, 1);
    assert.ok(['fountain', 'arcs'].includes(w1(effects(r.out))[0]), 'a small medal: one burst');
    r.advance(2000);
    assert.equal(r.fx.onGame(g('medal', 'Triple Kill', 3)), 'none', 'the same chain: no second burst');
    r.advance(2000);
    assert.equal(r.fx.onGame(g('medal', 'Fury Kill', 4)), 'shown');
    assert.deepEqual(w1(effects(r.out)).slice(1), ['takeover'], 'the chain grew big: the takeover, once');
    assert.equal(r.out.find((x) => x.effect === 'takeover').word, 'FURY');
    r.advance(2000);
    assert.equal(r.fx.onGame(g('medal', 'Mega Kill', 5)), 'none', 'one takeover per chain');
    const looks = new Set(r.out.filter((x) => x.effect !== 'hype-state').map((x) => x.look.id));
    assert.equal(looks.size, 1, 'one look for the chain');
    const hype = r.fx.hype().value;
    r.advance(12_000);
    r.fx.onHype('kill');
    r.rows.push({ at: r.iso(100), labels: ['Fury Kill', 'Mega Kill'], files: [{ canvas: 'H', path: f }] });
    r.advance(300);
    assert.deepEqual(w1(effects(r.out)).slice(2), ['replay'], 'the save adds only its replay');
    assert.ok(r.fx.hype().value <= hype, 'the kills were already counted');
    assert.equal(r.fx.stats().replayOnly, 1);
    // a new chain after chainMs: a moment again; without game events the save plays the whole moment (fallback)
    r.advance(bundle.config.game.coverMs + 1000);
    assert.equal(r.fx.onGame(g('medal', 'Double Kill', 6)), 'shown');
    r.advance(bundle.config.game.coverMs + 1000);
    const n = w1(effects(r.out)).length;
    r.fx.onHype('kill');
    r.rows.push({ at: r.iso(100), labels: ['Frenzy Kill'], files: [] });
    r.advance(300);
    assert.deepEqual(w1(effects(r.out)).slice(n), ['takeover'], 'fallback: the save plays the moment');
    assert.equal(r.fx.onGame({ event: 'medal' }), false, 'no label');
    assert.equal(r.fx.onGame(null), false);
  });

  test('D510: a BR kill counter (count) sets the match kills; a fall is a new match, never a streak', () => {
    const r = rig();
    const k = (count) => { r.advance(2600); return r.fx.onGame({ event: 'kill', detector: 'H1', status: 'unverified', mode: 'br', count, atMs: r.now(), seq: 1 }); };
    k(1); k(2);
    assert.equal(r.fx.session().streak, 2);
    assert.equal(r.fx.session().matchKills, 2);
    k(1); // the next match
    assert.deepEqual([r.fx.session().streak, r.fx.session().matchKills, r.fx.session().kills], [1, 1, 3]);
    k(3); // two kills read at once
    assert.deepEqual([r.fx.session().streak, r.fx.session().matchKills, r.fx.session().kills], [3, 3, 5]);
    assert.equal(k(0), false, 'count 0 is never a kill');
    assert.equal(gameBusEvent({ event: 'kill', detector: 'H1', status: 'unverified', count: 4, atMs: 1, seq: 1 }).data.count, 4);
    assert.equal(gameBusEvent({ event: 'kill', detector: 'H1', status: 'unverified', count: -1, atMs: 1, seq: 1 }), null);
    assert.equal(gameBusEvent({ event: 'kill', detector: 'H1', status: 'unverified', count: 1.5, atMs: 1, seq: 1 }), null);
  });

  test('D504 wave 3a: kill, streak milestones, multikill, medal mirror, death + chat F, revenge, win/loss, mvp and session reset', () => {
    const cam = { h: [[0.01, 0.56, 0.2, 0.35]], v: [[0.4, 0.01, 0.48, 0.23]] };
    const r = rig({ camera: () => cam });
    const ev = (event, extra = {}) => ({ event, detector: 'M5', status: 'unverified', atMs: r.now(), seq: 1, ...extra });

    // 3 kills spaced past dedup & frame pacing -> kill accent (kill-slam/spark-hit), flame-meter, stats-chip, streak-ring at 3
    r.fx.onGame(ev('kill'));
    assert.ok(effects(r.out).some((e) => e === 'kill-slam' || e === 'spark-hit'));
    assert.ok(effects(r.out).includes('flame-meter'));
    assert.ok(effects(r.out).includes('stats-chip'));
    assert.equal(r.fx.session().kills, 1);
    assert.equal(r.fx.session().streak, 1);
    // duplicate kill within 400 ms is coalesced
    assert.equal(r.fx.onGame(ev('kill')), 'dedup');
    assert.equal(r.fx.session().kills, 1);

    r.advance(2600);
    r.out.length = 0;
    r.fx.onGame(ev('kill'));
    assert.equal(r.fx.session().streak, 2);

    r.advance(2600);
    r.out.length = 0;
    r.fx.onGame(ev('kill'));
    assert.ok(effects(r.out).includes('streak-ring'), 'streak-ring fires on milestone 3');
    assert.equal(r.fx.session().bestStreak, 3);

    // multikill right after kill -> upgrades kill-slam or fires without double-counting hype
    const hypeBeforeMk = r.fx.hype().value;
    r.out.length = 0;
    r.fx.onGame(ev('multikill', { tier: 3, label: 'Triple Kill' }));
    const mk = r.out.find((x) => x.effect === 'kill-slam');
    assert.equal(mk.word, 'TRIPLE KILL');
    assert.equal(mk.points, 300);
    assert.ok(r.fx.hype().value <= hypeBeforeMk, 'no double hype on multikill within 2 s of kill');

    // small medal -> medal-mirror
    r.out.length = 0;
    r.fx.onGame(ev('medal', { detector: 'M3', label: 'Headshot' }));
    assert.equal(r.out.find((x) => x.effect === 'medal-mirror')?.medal, 'HEADSHOT');

    // death -> death-scrim, flame-meter shatter, heat-glow off, death-counter, stats-chip, reactive-border death
    r.out.length = 0;
    r.fx.onGame(ev('death', { detector: 'N1' }));
    assert.ok(effects(r.out).includes('death-scrim'));
    assert.equal(r.out.find((x) => x.effect === 'flame-meter')?.shatter, true);
    assert.equal(r.out.find((x) => x.effect === 'heat-glow')?.off, true);
    assert.equal(r.out.find((x) => x.effect === 'death-counter')?.deaths, 1);
    assert.equal(r.out.find((x) => x.effect === 'reactive-border')?.state, 'death');
    assert.equal(r.fx.session().streak, 0);
    assert.equal(r.fx.session().deaths, 1);

    // chat "F" reaction within window after death (throttled to <= 1 frame per 250 ms, batches count; non-F ignored)
    r.out.length = 0;
    r.fx.onEvent({ kind: 'chat.message', text: 'F' });
    r.fx.onEvent({ kind: 'chat.message', text: 'fff' });
    r.fx.onEvent({ kind: 'chat.message', text: 'nice try' });
    assert.equal(r.out.filter((x) => x.effect === 'death-f').length, 1, 'throttled during burst');
    r.advance(300);
    const fs = r.out.filter((x) => x.effect === 'death-f');
    assert.equal(fs.length, 2);
    assert.equal(fs[1].fCount, 2);
    r.advance(bundle.config.game.deathFWindowMs + 100);
    r.out.length = 0;
    r.fx.onEvent({ kind: 'chat.message', text: 'F' });
    assert.equal(r.out.filter((x) => x.effect === 'death-f').length, 0, 'window expired');

    // revenge event
    r.out.length = 0;
    r.fx.onGame(ev('revenge', { detector: 'M3', label: 'Revenge' }));
    assert.equal(r.out.find((x) => x.effect === 'revenge-plate')?.label, 'REVENGE');

    // win -> match-wipe, match-summary, win-ribbon, lock-victory victory mode
    r.out.length = 0;
    r.fx.onGame(ev('win', { detector: 'W1' }));
    assert.equal(r.out.find((x) => x.effect === 'match-wipe')?.word, 'VICTORY');
    const sum = r.out.find((x) => x.effect === 'match-summary');
    assert.equal(sum.kills, 3);
    assert.equal(sum.deaths, 1);
    assert.equal(sum.wins, 1);
    assert.deepEqual(r.out.find((x) => x.effect === 'win-ribbon')?.results, ['W']);
    assert.equal(r.out.find((x) => x.effect === 'lock-victory')?.mode, 'victory');

    // loss -> match-wipe DEFEAT, no victory lock-victory
    r.out.length = 0;
    r.fx.onGame(ev('loss', { detector: 'W1' }));
    assert.equal(r.out.find((x) => x.effect === 'match-wipe')?.word, 'DEFEAT');
    assert.equal(r.out.find((x) => x.effect === 'lock-victory'), undefined);
    assert.deepEqual(r.out.find((x) => x.effect === 'win-ribbon')?.results, ['W', 'L']);

    // mvp -> mvp-crown with camera rect
    r.out.length = 0;
    r.fx.onGame(ev('mvp', { detector: 'M1' }));
    assert.deepEqual(r.out.find((x) => x.effect === 'mvp-crown')?.camera, cam);

    // onLiveState resets session stats
    r.fx.onLiveState(true);
    const s = r.fx.session();
    assert.equal(s.kills, 0); assert.equal(s.deaths, 0); assert.equal(s.wins, 0); assert.equal(s.losses, 0);
    assert.equal(s.streak, 0); assert.equal(s.bestStreak, 0); assert.deepEqual(s.results, []);
  });

  test('D504 review simulation: frame effects admit plays, preemption sends off:true, 10-kill burst stays in budget, kill+multikill, kill+death, medal(Revenge)+revenge, death-f burst, brake L2 cleanup', () => {
    let t = Date.parse('2026-12-06T20:00:00Z');
    const timers = [];
    const out = [];
    let fx;
    const g = createEffectGuards({
      config: GUARDS,
      now: () => t,
      onPreempt: (p) => fx?.onPreempt(p),
      onDecision: (row) => { if (row.verdict === 'drop') fx?.dropped(row.effect); },
    });
    fx = createLiveFx({
      bundle,
      flagOn: (id) => FLAGS.find((f) => f.id === id)?.default === true,
      gate: (e) => g.gate(e),
      publish: (f) => out.push(f),
      now: () => t,
      guardMs: (name) => GUARDS.effects[name]?.durationMs ?? null,
      setTimer: (fn, ms) => { const x = { at: t + ms, fn }; timers.push(x); return x; },
      clearTimer: (x) => { const i = timers.indexOf(x); if (i >= 0) timers.splice(i, 1); },
    });
    g.setDeliver((e) => fx.deliver(e.name));
    const advance = (ms) => {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > end) break;
        const x = timers.shift(); t = x.at; x.fn();
      }
      t = end;
    };

    // (a) + (c) 10-kill gameplay sequence across 45 s: stays inside 30/min budget AND admits all 4 lfx-frame effects
    const frameSeen = new Set();
    for (let i = 1; i <= 10; i++) {
      fx.onGame({ event: 'kill', detector: 'M5', status: 'unverified', atMs: t, seq: i });
      for (const f of out) if (['reactive-border', 'lock-victory', 'ember-atmo', 'heat-glow'].includes(f.effect) && !f.off) frameSeen.add(f.effect);
      advance(4500);
    }
    assert.equal(fx.stats().refused.budget ?? 0, 0, '10-kill burst stays within shared 30/min budget');
    assert.equal(frameSeen.size, 4, `all 4 frame effects admitted plays, got: ${[...frameSeen].join(',')}`);

    // (d1) kill + multikill within 500 ms: upgrades active kill-slam in place without busy refusal or double hype
    advance(65_000); // fresh budget window
    out.length = 0;
    fx.onGame({ event: 'kill', detector: 'M5', status: 'unverified', atMs: t, seq: 20 });
    const hypeAfterKill = fx.hype().value;
    advance(500);
    fx.onGame({ event: 'multikill', detector: 'M3', tier: 3, label: 'Triple Kill', status: 'unverified', atMs: t, seq: 21 });
    assert.ok(out.some((x) => x.effect === 'kill-slam' && x.word === 'TRIPLE KILL'), 'multikill shown/upgraded cleanly');
    assert.ok(fx.hype().value <= hypeAfterKill, 'no double hype add');

    // (d2) kill + death within 1.0 s: flame-meter shatter & stats-chip are NEVER dropped as busy
    advance(500);
    out.length = 0;
    fx.onGame({ event: 'death', detector: 'N1', status: 'unverified', atMs: t, seq: 22 });
    assert.ok(out.some((x) => x.effect === 'flame-meter' && x.shatter === true), 'flame-meter shatter not dropped');
    assert.ok(out.some((x) => x.effect === 'stats-chip' && x.deaths === 1), 'stats-chip death update not dropped');

    // (d4) 20 chat "F" messages in a tight burst: throttled to <= 2 frames, final fCount === 20
    out.length = 0;
    for (let i = 0; i < 20; i++) fx.onEvent({ kind: 'chat.message', text: 'F' });
    assert.equal(out.filter((x) => x.effect === 'death-f').length, 1, '1 immediate frame on burst');
    advance(300);
    const dfs = out.filter((x) => x.effect === 'death-f');
    assert.equal(dfs.length, 2, '1 coalesced trailing frame');
    assert.equal(dfs[1].fCount, 20);

    // (d3) medal(Revenge) followed by revenge within 500 ms: routes directly to revenge-plate (no fountain), dedups trailing revenge
    advance(3000);
    out.length = 0;
    assert.equal(fx.onGame({ event: 'medal', detector: 'M3', label: 'Revenge', status: 'unverified', atMs: t, seq: 23 }), 'shown');
    assert.ok(out.some((x) => x.effect === 'revenge-plate'), 'revenge-plate shown directly');
    assert.ok(!out.some((x) => x.effect === 'fountain'), 'fountain not fired in front of revenge-plate');
    advance(500);
    assert.equal(fx.onGame({ event: 'revenge', detector: 'M3', label: 'Revenge', status: 'unverified', atMs: t, seq: 24 }), 'dedup');

    // (b) preemption emits { effect, off: true }: spark-hit (lfx-center, prio 35, interruptible) preempted by death-scrim (prio 62)
    advance(3000);
    out.length = 0;
    g.gate({ name: 'lfx-spark-hit', source: 'livefx' });
    g.gate({ name: 'lfx-death-scrim', source: 'livefx' });
    assert.ok(out.some((x) => x.effect === 'spark-hit' && x.off === true), 'preempted overlay told to stop drawing');

    // (e) brake level 2 hides shown hype meter & heat-glow; onLiveState clears pending and still emits off:true under brake L2
    advance(3000);
    fx.onChat();
    out.length = 0;
    fx.onBrake(2);
    assert.ok(out.some((x) => x.effect === 'hype-state' && x.off === true), 'brake L2 hides shown hype meter');
    assert.ok(out.some((x) => x.effect === 'heat-glow' && x.off === true), 'brake L2 clears heat-glow');
    out.length = 0;
    fx.onLiveState(false);
    assert.ok(out.some((x) => x.effect === 'stats-chip' && x.off === true), 'onLiveState emits off:true even under brake L2');
    assert.ok(out.some((x) => x.effect === 'flame-meter' && x.off === true), 'onLiveState clears flame-meter under brake L2');

    g.stop();
    fx.stop();
  });

  test('stream brake (D494): at level 2 the meter sends no frames; back below 2 it shows the state again', () => {
    const r = rig();
    r.fx.onChat();
    const n = r.out.length;
    assert.equal(r.fx.onBrake(2), true);
    for (let i = 0; i < 5; i++) r.fx.onChat();
    r.advance(5000);
    r.fx.onHype('kill');
    r.advance(bundle.config.saves.waitMs + 200);
    assert.equal(r.out.slice(n).filter((x) => x.effect === 'hype-state' && !x.off).length, 0, 'no meter frames under the brake');
    assert.ok(r.out.slice(n).some((x) => x.effect === 'hype-state' && x.off === true), 'entering brake L2 hides an already-shown meter');
    assert.equal(r.fx.onBrake(0), true);
    assert.equal(r.out.at(-1).effect, 'hype-state');
    assert.equal(r.fx.onBrake(5), false);
  });

  test('a normal save plays one burst from the pool, the other when the guards refuse it; no row in time: the burst only', () => {
    const refused = new Set();
    const r = rig({ gate: (e) => (refused.has(e.name) ? { allow: false, reason: 'region-busy' } : { allow: true }) });
    r.fx.onHype('kill');
    r.rows.push({ at: r.iso(100), labels: ['Triple Kill'], files: [] });
    r.advance(200);
    const first = effects(r.out);
    assert.equal(first.length, 1);
    assert.ok(['fountain', 'arcs'].includes(first[0]));
    r.out.length = 0;
    refused.add(first[0] === 'fountain' ? 'lfx-fountain' : 'lfx-arcs');
    r.fx.onHype('kill');
    r.rows.push({ at: r.iso(100), labels: ['Double Kill'], files: [] });
    r.advance(200);
    assert.deepEqual(effects(r.out), [first[0] === 'fountain' ? 'arcs' : 'fountain'], 'the other burst');
    r.out.length = 0;
    refused.clear();
    r.fx.onHype('kill');
    r.advance(bundle.config.saves.waitMs + 200);
    assert.equal(effects(r.out).length, 1, 'no row: one burst, no replay, no takeover');
    assert.equal(r.fx.stats().noRow, 1);
  });

  test('a queued effect waits for the guards: deliver() sends it; others are refused', () => {
    const r = rig({ gate: (e) => (e.name === 'lfx-voice' ? { allow: false, reason: 'queued' } : { allow: true }) });
    assert.equal(r.fx.onVoice('domination'), 'queued');
    assert.deepEqual(effects(r.out), []);
    assert.equal(r.fx.owns('lfx-voice'), true);
    assert.equal(r.fx.owns('gg'), false);
    assert.equal(r.fx.deliver('lfx-voice'), true);
    assert.deepEqual(r.out.map((x) => [x.effect, x.word]), [['voice', 'DOMINATION']]);
    assert.equal(r.fx.deliver('lfx-voice'), false, 'sent once');
    assert.equal(r.fx.onVoice('<script>'), false, 'only a plain word');
  });

  test('the switches: master off plays nothing; an effect switched off is skipped', () => {
    const off = rig({ flags: { 'live-fx': false } });
    assert.equal(off.fx.onHype('kill'), false);
    assert.equal(off.fx.onVoice('PUSH'), false);
    off.fx.onChat();
    assert.deepEqual(off.out, []);
    const r = rig({ flags: { 'live-fx-fountain': false, 'live-fx-arcs': false, 'live-fx-hype': false } });
    r.fx.onHype('kill');
    r.rows.push({ at: r.iso(100), labels: ['Triple Kill'], files: [] });
    r.advance(200);
    assert.deepEqual(r.out, []);
  });

  test('looks: one look per stream; per moment never the same twice in a row; one switched on: always that one; all off: Esports', () => {
    const r = rig();
    const seen = new Set();
    for (let i = 0; i < 6; i++) { r.fx.onVoice('PUSH'); seen.add(r.out.at(-1).look.id); }
    assert.equal(seen.size, 1, 'per stream');
    r.fx.onLiveState(true);
    const pm = rig({ flags: { 'live-fx-look-per-moment': true } });
    const ids = [];
    for (let i = 0; i < 12; i++) { pm.fx.onVoice('PUSH'); ids.push(pm.out.at(-1).look.id); }
    for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1]);
    assert.ok(new Set(ids).size >= 2);
    const one = rig({ flags: { 'live-fx-look-per-moment': true, 'live-fx-look-esports': false, 'live-fx-look-neon': false } });
    for (let i = 0; i < 4; i++) one.fx.onVoice('PUSH');
    assert.deepEqual([...new Set(one.out.map((x) => x.look.id))], ['fire']);
    const none = rig({ flags: { 'live-fx-look-esports': false, 'live-fx-look-neon': false, 'live-fx-look-fire': false } });
    none.fx.onVoice('PUSH');
    assert.equal(none.out[0].look.id, 'esports');
    assert.equal(none.out[0].look.palette.a, '--flare');
  });

  test('hype meter: chat fills it (paced frames), it cools down, full = a gated level-up; off hides it', () => {
    const r = rig();
    const p = bundle.presets.get('lfx-hype-meter').params;
    for (let i = 0; i < 10; i++) r.fx.onChat();
    assert.equal(r.fx.hype().value, 10 * p.chatAdd);
    assert.equal(r.out.length, 1, 'a chat flood sends one paced frame, not one per message');
    assert.equal(r.out[0].effect, 'hype-state');
    r.advance(bundle.config.hypeStateMs);
    assert.equal(r.out.at(-1).value <= 10 * p.chatAdd, true);
    r.advance(10_000);
    assert.ok(r.fx.hype().value < 20 - 4, 'cools down');
    for (let i = 0; i < 4; i++) r.fx.onHype('kill');
    assert.ok(r.out.some((x) => x.effect === 'hype-level' && x.level === 2), 'level-up');
    assert.equal(r.fx.hype().level, 2);
    r.advance(200_000);
    const last = r.out.filter((x) => x.effect === 'hype-state').at(-1);
    assert.equal(last.value, 0, 'empty again: the page hides it');
  });

  test('event-core bus: chat counts, voice.callout words, a new stream resets', () => {
    const r = rig();
    r.fx.onEvent({ kind: 'chat.message', text: 'anything' });
    r.fx.onEvent({ kind: 'voice.callout', word: 'Hardpoint' });
    assert.equal(r.out.at(-1).word, 'HARDPOINT');
    r.fx.onEvent({ kind: 'system.livestate', live: false });
    assert.equal(r.fx.hype().value, 0);
    r.fx.onEvent(null);
  });
});

describe('replay route', () => {
  test('byteRange', () => {
    assert.equal(byteRange(undefined, 100), null);
    assert.deepEqual(byteRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(byteRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(byteRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.equal(byteRange('bytes=100-', 100), false);
    assert.equal(byteRange('bytes=5-1', 100), false);
    assert.equal(byteRange('items=0-1', 100), false);
  });

  test('serves only a token the live effects handed out, with byte ranges; anything else is 404', async () => {
    const d = tmp();
    const f = path.join(d, 'replay-H-1.mkv'); writeFileSync(f, '0123456789');
    const map = new Map([['00112233aabbccdd', f], ['ffffffffffffffff', path.join(d, 'notes.txt')]]);
    writeFileSync(path.join(d, 'notes.txt'), 'x');
    const staticRoot = existsSync(path.join(REPO, 'legacy')) ? path.join(REPO, 'legacy') : d;
    const s = createStaticServer({ root: staticRoot, livefxReplay: (t) => map.get(t) ?? null });
    const port = await s.listen();
    try {
      const u = (t) => `http://127.0.0.1:${port}${REPLAY_PATH}${t}`;
      let r = await fetch(u('00112233aabbccdd'));
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'video/x-matroska');
      assert.equal(await r.text(), '0123456789');
      r = await fetch(u('00112233aabbccdd'), { headers: { Range: 'bytes=2-4' } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 2-4/10');
      assert.equal(await r.text(), '234');
      r = await fetch(u('00112233aabbccdd'), { headers: { Range: 'bytes=50-' } });
      assert.equal(r.status, 416);
      for (const t of ['0011223344556677', 'ffffffffffffffff', 'ABCDEF0123456789']) assert.equal((await fetch(u(t))).status, 404, t);
      assert.ok([400, 404].includes((await fetch(u('..%2F..%2Fx'))).status), 'a path is refused');
    } finally { await s.close(); }
  });
});

describe('Live FX layers (Settings > Game effects: Add game effects to this scene)', () => {
  test('adds "Live FX H" and "Live FX V" on top of the active scene once, each on its own canvas', () => {
    const doc = { activeScene: 's1', canvases: [{ id: 'h', width: 1920, height: 1080 }, { id: 'v', width: 1080, height: 1920 }], overlays: [],
      scenes: [{ id: 's1', name: 'Main', layers: [{ id: 'game', type: 'capture' }] }] };
    let n = 0;
    const newId = (k) => `${k}-${++n}`;
    assert.deepEqual(liveFxLayers(doc), { H: false, V: false });
    const r = ensurePageLayers(doc, 's1', ['H', 'V'], newId, LIVEFX_PAGE);
    assert.deepEqual(r.added.map((l) => l.name), ['Live FX H', 'Live FX V']);
    assert.equal(r.project.overlays[0].file.rel, 'ujwalam-live-fx/index.html');
    assert.deepEqual(r.project.scenes[0].layers.slice(1).map((l) => l.source.query), ['canvas=h', 'canvas=v']);
    assert.deepEqual(r.project.scenes[0].layers[2].placements, { v: { visible: true, x: 0, y: 0, width: 1080, height: 1920 } });
    assert.deepEqual(liveFxLayers(r.project), { H: true, V: true });
    assert.equal(ensurePageLayers(r.project, 's1', ['H', 'V'], newId, LIVEFX_PAGE).added.length, 0, 'not twice');
    assert.equal(doc.scenes[0].layers.length, 1, 'input unchanged');
  });
});

describe('page rules', () => {
  const dir = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-live-fx');
  const js = readFileSync(path.join(dir, 'livefx.js'), 'utf8');
  const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
  test('safe DOM, no CDN or remote URL, loopback feed only, colours only from tokens', () => {
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    assert.doesNotMatch(js + html, /https?:\/\/(?!127\.0\.0\.1)/);
    assert.match(js, /host === '127\.0\.0\.1' \|\| host === 'localhost'/);
    assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ''), /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'no colour literals in the page CSS');
    assert.doesNotMatch(js, /['"]#[0-9a-fA-F]{3,8}['"]/, 'no colour literals in the script');
    assert.match(html, /<script src="livefx\.js"><\/script>/);
    assert.doesNotMatch(html, /<script>/);
  });
  test('the page\'s fallback durations and heavy list match data/effects/guards.json (review M1, M3, L4)', () => {
    const cfg = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
    const m = /const MAX_MS = \{([^}]*)\}/.exec(js);
    const pageMs = Object.fromEntries([...m[1].matchAll(/'?([a-z-]+)'?: (\d+)/g)].map((x) => [x[1], Number(x[2])]));
    const heavyPage = /const HEAVY = \[([^\]]*)\]/.exec(js)[1].match(/[a-z-]+/g).sort();
    const heavyCfg = [];
    for (const [k, e] of Object.entries(bundle.config.effects)) {
      const effect = k === 'hype' ? 'hype-level' : k;
      assert.equal(pageMs[effect], cfg.effects[e.guard].durationMs, effect);
      if (cfg.effects[e.guard].heavy === true) heavyCfg.push(effect);
    }
    assert.deepEqual(heavyPage, heavyCfg.sort());
    assert.match(js, /f\.type === 'brake'/, 'the page reads the brake frame');
  });

  test('Waves 3b, 4, 5 (D506): kill-stinger, chat-predict, bounty and S&D clutch', () => {
    // Wave 3b: kill-stinger picks non-repeating CC0 sounds, enforces cooldown, silences at brake >= 2
    const r = rig();
    r.fx.onGame({ event: 'kill' });
    const s1 = r.out.find((f) => f.effect === 'kill-stinger');
    assert.ok(s1, 'kill plays kill-stinger');
    assert.equal(s1.group, 'kill');
    assert.match(s1.url, /^\/_ujwalam\/kill-sounds\//);
    assert.ok(s1.volume <= 0.55);
    // Rapid kill inside 450 ms cooldown does not stack overlapping audio
    r.advance(420);
    r.fx.onGame({ event: 'kill' });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger').length, 1, 'cooldown prevents rapid stinger overlap');
    // After cooldown, 3rd kill hits streak milestone -> streak group
    r.advance(600);
    r.fx.onGame({ event: 'kill' });
    const s2 = r.out.filter((f) => f.effect === 'kill-stinger').at(-1);
    assert.equal(s2.group, 'streak', 'streak milestone plays streak stinger');
    // Multikill plays multi group
    r.advance(600);
    r.fx.onGame({ event: 'multikill', tier: 3 });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger').at(-1).group, 'multi');
    // Death, win, loss play their own groups
    r.advance(1600);
    r.fx.onGame({ event: 'death' });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger').at(-1).group, 'death');
    r.advance(600);
    r.fx.onGame({ event: 'win' });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger').at(-1).group, 'win');
    r.advance(600);
    r.fx.onGame({ event: 'loss' });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger').at(-1).group, 'loss');
    // Brake >= 2 silences stingers and sends off: true
    const beforeBrake = r.out.filter((f) => f.effect === 'kill-stinger' && !f.off).length;
    r.fx.onBrake(2);
    assert.ok(r.out.some((f) => f.effect === 'kill-stinger' && f.off === true), 'brake 2 sends stinger off');
    r.advance(600);
    r.fx.onGame({ event: 'kill' });
    assert.equal(r.out.filter((f) => f.effect === 'kill-stinger' && !f.off).length, beforeBrake, 'no stinger under brake 2');

    // Wave 4 G1: chat-predict (real event-core user objects, 1 vote per viewer hash per match, zero text/names leaked)
    const p = rig();
    p.fx.onChat({ kind: 'chat.message', platform: 'twitch', text: '!win let us go secret-chat-text', user: { pseudoId: 'p1', platformUserId: 'u1', displayName: 'ViewerAlpha', roles: [] } });
    p.fx.onChat({ kind: 'chat.message', platform: 'twitch', text: '!loss duplicate-same-pseudo', user: { pseudoId: 'p1', platformUserId: 'u1', displayName: 'ViewerAlpha', roles: [] } });
    p.fx.onChat({ kind: 'chat.message', platform: 'youtube', text: '!loss', user: { platformUserId: 'yt-42', displayName: 'ViewerBeta', roles: [] } });
    p.fx.onChat({ kind: 'chat.message', platform: 'youtube', text: '!win dup-same-plat-id', user: { platformUserId: 'yt-42', displayName: 'ViewerBeta', roles: [] } });
    p.fx.onChat({ kind: 'chat.message', platform: 'twitch', text: '!win no-identity-dropped' });
    p.fx.onChat({ text: 'normal chat not a vote', user: { pseudoId: 'p3', displayName: 'ViewerGamma' } });
    p.advance(300);
    const pOpen = p.out.filter((f) => f.effect === 'chat-predict' && f.state === 'open').at(-1);
    assert.ok(pOpen, 'chat-predict state cue emitted');
    assert.equal(pOpen.total, 2, '1 vote per viewer per match; unidentified events dropped');
    assert.equal(pOpen.winPct, 50);
    assert.equal(pOpen.lossPct, 50);
    const serialized = JSON.stringify(p.out);
    assert.doesNotMatch(serialized, /secret-chat-text|ViewerAlpha|ViewerBeta|p1|yt-42/, 'zero chat text or viewer ids/names in frames');
    p.fx.onGame({ event: 'win' });
    const pRes = p.out.find((f) => f.effect === 'chat-predict' && f.state === 'resolved');
    assert.ok(pRes && pRes.outcome === 'win' && pRes.total === 2, 'resolves on win');
    // Next match resets voters so p1 can vote again
    p.advance(300);
    p.fx.onChat({ kind: 'chat.message', platform: 'twitch', text: '!loss', user: { pseudoId: 'p1', displayName: 'ViewerAlpha' } });
    const pNext = p.out.filter((f) => f.effect === 'chat-predict' && f.state === 'open').at(-1);
    assert.equal(pNext.total, 1);
    assert.equal(pNext.lossPct, 100);

    // HIGH 2: predict.voters Set cap at MAX_PREDICT_VOTERS (2000)
    const pCap = rig();
    for (let i = 0; i < MAX_PREDICT_VOTERS + 1000; i++) {
      pCap.fx.onChat({ kind: 'chat.message', platform: 'twitch', text: i % 2 === 0 ? '!win' : '!loss', user: { pseudoId: `v-${i}` } });
    }
    pCap.advance(300);
    const pCapFrame = pCap.out.filter((f) => f.effect === 'chat-predict' && f.state === 'open').at(-1);
    assert.equal(pCapFrame.total, MAX_PREDICT_VOTERS, 'voters Set is strictly bounded at MAX_PREDICT_VOTERS');

    // Wave 4 G4/G5: bounty (!bounty hype boost + guarded completion banner at 5 match kills)
    const b = rig();
    b.fx.onChat({ text: '!bounty hype secret-phrase', user: { pseudoId: 'pb', displayName: 'ViewerB' } });
    const bAct = b.out.find((f) => f.effect === 'bounty' && f.state === 'active');
    assert.ok(bAct && bAct.boosts === 1 && bAct.target === 5);
    assert.doesNotMatch(JSON.stringify(b.out), /secret-phrase|ViewerB/);
    for (let i = 0; i < 5; i++) { b.advance(500); b.fx.onGame({ event: 'kill' }); }
    const bDone = b.out.find((f) => f.effect === 'bounty' && f.state === 'complete');
    assert.ok(bDone && bDone.kills === 5 && bDone.target === 5 && bDone.boosts === 1, 'bounty completes at target kills');

    // Wave 5 C4: clutch (OFF by default, S&D only, mid-clutch 1v3->1v2->1v1 in-place update through real guards, clears on death/brake)
    const cOff = rig();
    assert.equal(cOff.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 3 }), false, 'clutch OFF by default');
    let gt = 1_000_000;
    const realGuards = createEffectGuards({ config: GUARDS, now: () => gt, setTimer: () => 0, clearTimer: () => {} });
    const c = rig({ flags: { 'live-fx-clutch': true }, gate: (e) => realGuards.gate(e) });
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'mp', alive: 1, enemies: 3 }), false, 'non-S&D rejected');
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 2, enemies: 3 }), false, 'alive !== 1 rejected');
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 0 }), false, 'enemies < 1 rejected');
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 3 }), 'shown', 'S&D 1v3 accepted');
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 2 }), 'updated', '1v3 -> 1v2 updates in place instead of busy drop');
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 1 }), 'updated', '1v2 -> 1v1 updates in place');
    const cFrames = c.out.filter((f) => f.effect === 'clutch' && !f.off);
    assert.deepEqual(cFrames.map((f) => [f.enemies, !!f.upgrade]), [[3, false], [2, true], [1, true]]);
    c.fx.onGame({ event: 'death' });
    assert.ok(c.out.some((f) => f.effect === 'clutch' && f.off === true), 'clutch cleared on death');
    gt += 10_000;
    c.advance(2000);
    assert.equal(c.fx.onGame({ event: 'clutch', mode: 'snd', alive: 1, enemies: 2 }), 'shown');
    c.fx.onBrake(2);
    assert.equal(c.out.filter((f) => f.effect === 'clutch' && f.off === true).length, 2, 'clutch cleared on brake 2');
    realGuards.stop();

    // HIGH 3, MEDIUM 4, MEDIUM 5: H-only persistent audio, no .c4edge, H clear of lfx-pip, V clear of lfx-hype/lfx-pip
    assert.match(js, /if \(V \|\| brake >= 2\) return;/, 'kill-stinger plays on H canvas only');
    assert.match(js, /function ensureStingerAudio\(\)/, 'reuses a single persistent Audio element');
    assert.doesNotMatch(js + html, /c4edge/, 'no unguarded full-screen clutch edge overlay');
    const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    for (const rn of ['lfx-predict', 'lfx-bounty', 'lfx-clutch']) {
      for (const q of GUARDS.regions[rn].rects) {
        for (const pRect of GUARDS.regions['lfx-pip'].rects) assert.ok(!hit(q, pRect), `${rn} H clear of lfx-pip`);
      }
      for (const q of GUARDS.regions[rn].rectsV) {
        for (const hRect of GUARDS.regions['lfx-hype'].rectsV) assert.ok(!hit(q, hRect), `${rn} V clear of lfx-hype`);
        for (const pRect of GUARDS.regions['lfx-pip'].rectsV) assert.ok(!hit(q, pRect), `${rn} V clear of lfx-pip`);
      }
    }

    // LOW 7: gameBusEvent() validation for mode: 'snd', alive, enemies
    const validClutch = gameBusEvent({ event: 'clutch', detector: 'C4', status: 'unverified', mode: 'snd', alive: 1, enemies: 3, atMs: 1000, seq: 1 });
    assert.ok(validClutch && validClutch.data.mode === 'snd' && validClutch.data.alive === 1 && validClutch.data.enemies === 3);
    assert.equal(gameBusEvent({ event: 'clutch', detector: 'C4', status: 'unverified', mode: 'invalid', alive: 1, enemies: 3, atMs: 1000, seq: 1 }), null);
    assert.equal(gameBusEvent({ event: 'clutch', detector: 'C4', status: 'unverified', mode: 'snd', alive: -1, enemies: 3, atMs: 1000, seq: 1 }), null);
    assert.equal(gameBusEvent({ event: 'clutch', detector: 'C4', status: 'unverified', mode: 'snd', alive: 1, enemies: 101, atMs: 1000, seq: 1 }), null);
    assert.equal(gameBusEvent({ event: 'clutch', detector: 'C4', status: 'unverified', mode: 'snd', alive: '1', enemies: 2, atMs: 1000, seq: 1 }), null);
  });

  test('exits under 400 ms, entrances end by 600 ms, at most 3 flashes per second', () => {
    assert.match(js, /const EXIT_MAX = 380;/);
    assert.match(js, /const ENTER_MAX = 600;/);
    assert.match(js, /const FLASH_MAX_PER_SEC = 3;/);
    for (const m of js.matchAll(/anim\([^;]*?\], (\d+)(?:, \{[^}]*?delay: (\d+))?/g)) {
      const total = Number(m[1]) + Number(m[2] ?? 0);
      assert.ok(total <= 600 || /width|filter/.test(m[0]), `entrance ${m[0].slice(0, 60)} ends at ${total} ms`);
    }
  });
});
