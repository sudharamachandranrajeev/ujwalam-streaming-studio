// SPDX-License-Identifier: GPL-3.0-or-later
// Live game effects (D493, gameplay live-fx plan 2026-12-06, wave 1): the config and registry presets, the big-moment
// rule, the saves.jsonl reader, the director (moments, looks, the guards' queue, hype meter, voice word), the replay
// file route, the Live FX layers and the page's safety rules (safe DOM, no CDN, entrance and exit times).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { bigMoment, createLiveFx, loadLiveFx, readSaveRows, replayPath, REPLAY_PATH, validateLiveFxConfig } from '../services/overlay-server/livefx.mjs';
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
function rig({ flags = {}, gate = () => ({ allow: true }), rows = [], camera } = {}) {
  let t = Date.parse('2026-12-06T20:00:00Z');
  const timers = [];
  const out = [];
  const on = (id) => (id in flags ? flags[id] : FLAGS.find((f) => f.id === id)?.default === true);
  const fx = createLiveFx({ bundle, flagOn: on, gate, publish: (f) => out.push(f), now: () => t, readRows: () => rows, camera,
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

  test('switches: every live-fx flag is a Settings feature on the Game effects page, ON (onBy D493) except the per-moment look', () => {
    const ids = FLAGS.filter((f) => f.id === 'live-fx' || f.id.startsWith('live-fx-'));
    assert.equal(ids.length, 11);
    for (const f of ids) {
      assert.equal(f.page, 'livefx'); assert.equal(f.setting, true);
      assert.equal(f.default, f.id !== 'live-fx-look-per-moment', f.id);
      if (f.default) assert.equal(f.onBy, 'D493');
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

  test('stream brake (D494): at level 2 the heavy live effects are refused; the voice word (plain letters) still plays', () => {
    const cfg = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
    const heavy = Object.keys(cfg.effects).filter((id) => id.startsWith('lfx-') && cfg.effects[id].heavy === true).sort();
    assert.deepEqual(heavy, ['lfx-arcs', 'lfx-fountain', 'lfx-hype-level', 'lfx-replay', 'lfx-takeover']);
    for (const id of heavy) assert.match(cfg.effects[id].heavySource, /^D494 brake: /, id);
    const g = createEffectGuards({ config: cfg, now: () => 0 });
    g.setBrake({ level: 2 });
    for (const id of heavy) assert.equal(g.gate({ name: id, source: 'test' }).reason, 'brake', id);
    assert.equal(g.gate({ name: 'lfx-voice', source: 'test' }).allow, true);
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
    assert.equal(path.basename(replayPath(rows[0], pat)), 'replay-H-20261206-200000.mkv');
    assert.equal(path.basename(replayPath({ files: [{ canvas: 'V', path: fv }] }, pat)), 'replay-V-20261206-200000.mkv');
    const other = path.join(rec, 'secret.mkv'); writeFileSync(other, 'z');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: other }] }, pat), null, 'not a replay name');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: 'replay-H-1.mkv' }] }, pat), null, 'not absolute');
    assert.equal(replayPath({ files: [{ canvas: 'H', path: path.join(rec, 'replay-H-gone.mkv') }] }, pat), null, 'missing');
    assert.deepEqual(readSaveRows(path.join(d, 'nothing')), []);
  });
});

describe('director', () => {
  test('a kill-chain save with a big medal: hype, then the takeover (with the camera box), then the replay by token', () => {
    const d = tmp();
    const f = path.join(d, 'replay-H-20261206-200000.mkv'); writeFileSync(f, 'video');
    const r = rig({ camera: () => ({ h: [[0.01, 0.56, 0.2, 0.35]] }) });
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
    const s = createStaticServer({ root: path.join(REPO, 'legacy'), livefxReplay: (t) => map.get(t) ?? null });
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
