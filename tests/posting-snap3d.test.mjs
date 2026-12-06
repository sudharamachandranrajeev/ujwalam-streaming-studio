// SPDX-License-Identifier: GPL-3.0-or-later
// D492: kill snaps in 3D after the stream. The style pick (seeded, no repeat, unticked styles left out), the words
// (snap-text.json only, never "live" after the stream), the kill anchor, the regions (H gameplay, the bigger face, no other
// layer), finding Blender, the after-stream queue (queued while live, rendered only off air after the quiet time and a
// live-check, stopped and kept when an output starts), the calm re-render on a flash check over the limit. No Blender
// and no GPU in these tests: every child process is a seam.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createKillSnaps, loadKillSnapsConfig } from '../services/posting/kill-snaps.mjs';
import { createStoryPoster, loadStoriesConfig } from '../services/posting/stories.mjs';
import { loadSnapText } from '../services/posting/snap-style.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { curves, findBlender, killAnchorSec, pickStyle, queueFile, readQueue, regionsFromProject, renderSnap3d, snapTexts, STYLE_IDS, styleSwitch, timing } from '../services/posting/snap3d/snap3d.mjs';

const root = () => process.env.UJWALAM_DATA_ROOT || tmpdir();
const dir = () => mkdtempSync(path.join(root(), 'ujw-snap3d-'));
const cfg = loadKillSnapsConfig();
const text = loadSnapText();
const T0 = Date.parse('2026-12-06T18:00:00Z');
const LIVE = { sinks: [{ id: 'yt', kind: 'stream', active: true, state: 'live' }] };
const OFF = { sinks: [{ id: 'yt', kind: 'stream', active: false, state: 'stopped' }] };
const REC = { sinks: [{ id: 'yt', kind: 'stream', active: false, state: 'stopped' }, { id: 'rec', kind: 'record', active: true, state: 'live' }] };
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// A project shaped like the studio's (placeholder names): H gameplay + face, a blurred backdrop duplicate, V duplicates
// (a bigger face) and a chroma-keyed media layer on V that must never be used.
const PROJECT = {
  activeScene: 's1', canvases: [{ id: 'h', width: 1920, height: 1080 }, { id: 'v', width: 1080, height: 1920 }],
  devices: [{ id: 'card', kind: 'capture-card' }, { id: 'cam', kind: 'camera' }],
  scenes: [{ id: 's0', layers: [] }, { id: 's1', layers: [
    { id: 'bg', type: 'duplicate', source: { layer: 'game' }, placements: { h: { visible: true, x: -214, y: -17, width: 2373, height: 1080 } }, effects: [{ type: 'blur', strength: 23 }] },
    { id: 'game', type: 'capture', source: { device: 'card' }, placements: { h: { visible: true, x: 453, y: 41, width: 1418, height: 978 } } },
    { id: 'face', type: 'capture', source: { device: 'cam' }, placements: { h: { visible: true, x: 32, y: 617, width: 387, height: 373 } } },
    { id: 'vgame', type: 'duplicate', source: { layer: 'game' }, placements: { v: { visible: true, x: 0, y: 458, width: 1080, height: 935 } } },
    { id: 'vface', type: 'duplicate', source: { layer: 'face' }, placements: { v: { visible: true, x: 451, y: 19, width: 521, height: 445 } } },
    { id: 'mark', type: 'media', source: { file: { base: 'profile', rel: 'x.mp4' } }, placements: { v: { visible: true, x: 675, y: 1412, width: 404, height: 295 } }, effects: [{ type: 'chromaKey', color: '#00ff00' }] },
  ] }],
};

describe('timing', () => {
  test('every style puts the kill at source 0 at its killAt; calm is gentler', () => {
    for (const id of STYLE_IDS) for (const calm of [false, true]) {
      const tm = timing(id, calm); const c = curves(tm, 6);
      assert.ok(Math.abs(c.srcOf(tm.killAt)) < 0.01, `${id} ${calm}`);
    }
    const speeds = (tm) => { const c = curves(tm, 6); return Array.from({ length: 359 }, (_, i) => (c.srcOf((i + 1) / 60) - c.srcOf(i / 60)) * 60); };
    assert.ok(Math.min(...speeds(timing('A', true))) > Math.min(...speeds(timing('A', false))) + 0.05, 'calm A brakes less hard');
    assert.ok(Math.max(...speeds(timing('A', true))) < Math.max(...speeds(timing('A', false))), 'calm A runs in slower');
    assert.equal(timing('C', true).punches.length, 1); assert.equal(timing('D', true).stutter.reps, 2);
    const c = curves(timing('C'), 6); assert.equal(c.srcOf(2.5), c.srcOf(3.0)); assert.notEqual(c.camOf(2.5), c.camOf(3.0)); // the game freezes, the face plays
    const d = curves(timing('D'), 6); assert.ok(Math.abs(d.srcOf(2.01) - d.srcOf(2.15)) < 1e-9); // the stutter repeats
  });
});

describe('picks', () => {
  test('pickStyle: seeded, never one of the last 2, unticked styles never, one style always, none -> null', () => {
    const seq = (seed) => { const h = []; const rng = mulberry32(seed); return Array.from({ length: 40 }, () => pickStyle(STYLE_IDS, h, 2, rng)); };
    const a = seq(492);
    assert.deepEqual(a, seq(492));
    for (let i = 2; i < a.length; i++) assert.ok(a[i] !== a[i - 1] && a[i] !== a[i - 2], `repeat at ${i}`);
    assert.deepEqual(new Set(a), new Set(STYLE_IDS));
    const h = []; const rng = mulberry32(1);
    const two = Array.from({ length: 20 }, () => pickStyle(['B', 'D'], h, 2, rng));
    assert.ok(two.every((s) => s === 'B' || s === 'D')); for (let i = 1; i < two.length; i++) assert.notEqual(two[i], two[i - 1]);
    assert.deepEqual(Array.from({ length: 3 }, () => pickStyle(['C'], [], 2, rng)), ['C', 'C', 'C']);
    assert.equal(pickStyle([], [], 2, rng), null);
    assert.deepEqual(STYLE_IDS.map(styleSwitch), ['snap-style-a', 'snap-style-b', 'snap-style-c', 'snap-style-d']);
  });
  test('snapTexts: words only from snap-text.json, varied per snap, an after-stream call to action, multi-kill labels only', () => {
    const row = { labels: ['8X MULTI-KILL', 'Ultra Kill', 'somebody typed this'] };
    const allowedHooks = new Set(); // every fillable hook for this row
    for (const h of text.hooks) { const s = h.text.replace('{killWord}', '8X MULTI-KILL').replace('{kills}', '8').replace('{medal}', 'ULTRA KILL'); if (!/[{}]/.test(s)) allowedHooks.add(s); }
    const history = { hooks: [], cta: [] }; const rng = mulberry32(7); const labels = [];
    for (let i = 0; i < 12; i++) {
      const t = snapTexts({ row, profile: {}, text, history, rng });
      assert.ok(allowedHooks.has(t.label), t.label); assert.ok(!t.label2 || allowedHooks.has(t.label2)); assert.notEqual(t.label, t.label2);
      assert.ok(text.ctaAfter.includes(t.cta)); assert.doesNotMatch(t.cta, /\blive\b/i);
      assert.deepEqual(t.labels, ['8X MULTI-KILL']);
      labels.push(t.label);
    }
    for (let i = 3; i < labels.length; i++) assert.ok(!labels.slice(i - 3, i).includes(labels[i]), `hook repeated within 3 at ${i}`);
    assert.ok(text.ctaAfter.every((c) => !/\blive\b/i.test(c)));
    assert.ok(!labels.some((l) => /\{brand\}|DIFF$/.test(l) && l.startsWith('{')), 'no brand hook without a brand value');
  });
});

describe('where things are', () => {
  test('killAnchorSec: the file length minus anchorBack (else endBack, else 1), never outside the file', () => {
    assert.equal(killAnchorSec(30, { anchorBack: 2 }), 28);
    assert.equal(killAnchorSec(30, { endBack: 4 }), 26);
    assert.equal(killAnchorSec(30, {}), 29);
    assert.equal(killAnchorSec(3, { anchorBack: 9 }), 0);
  });
  test('regionsFromProject: H gameplay, the faces biggest first (V here), never the blurred backdrop or the keyed media', () => {
    const r = regionsFromProject(PROJECT);
    assert.deepEqual(r.game, { canvas: 'h', canvasSize: { width: 1920, height: 1080 }, rect: [453, 41, 1871, 1019] });
    assert.deepEqual(r.faces.map((f) => f.canvas), ['v', 'h']);
    assert.ok(r.faces[0].area > r.faces[1].area);
    const [x0, y0, x1, y1] = r.faces[1].rect; assert.ok(x0 > 32 && y0 > 617 && x1 < 419 && y1 < 990, 'the face is inset');
    assert.deepEqual(regionsFromProject({ scenes: [] }), { game: null, faces: [] });
  });
  test('findBlender: UJWALAM_BLENDER first, then the newest 5.x+ in .vendor, then Program Files; never 4.x', () => {
    const fs = (have, dirs) => ({ exists: (p) => have.includes(p), list: (d) => { if (!dirs[d]) throw new Error('none'); return dirs[d]; } });
    const repo = 'R'; const vendor = path.join(repo, '.vendor'); const pf = path.join('P', 'Blender Foundation');
    const b53 = path.join(vendor, 'blender-5.3.0-windows-x64', 'blender.exe'); const b510 = path.join(vendor, 'blender-5.10.0-windows-x64', 'blender.exe');
    const p44 = path.join(pf, 'Blender 4.4', 'blender.exe'); const p51 = path.join(pf, 'Blender 5.1', 'blender.exe');
    const dirs = { [vendor]: ['blender-5.3.0-windows-x64', 'blender-5.10.0-windows-x64', 'other'], [pf]: ['Blender 4.4', 'Blender 5.1'] };
    const x = path.resolve('X', 'blender.exe'); // D499: only an absolute path to a blender.exe counts
    assert.equal(findBlender({ env: { UJWALAM_BLENDER: x }, repo, ...fs([x, b53], dirs) }), x);
    assert.equal(findBlender({ env: { UJWALAM_BLENDER: 'X' }, repo, ...fs(['X', b53], dirs) }), b53);
    assert.equal(findBlender({ env: {}, repo, ...fs([b53, b510], dirs) }), b510);
    assert.equal(findBlender({ env: { ProgramFiles: 'P' }, repo, ...fs([p44, p51], dirs) }), p51);
    assert.equal(findBlender({ env: { ProgramFiles: 'P' }, repo, ...fs([p44], dirs) }), null);
  });
  test('config: snap3d is on, at most 3 flashes/s, a quiet time; snap-text ctaAfter loads', () => {
    assert.equal(cfg.snap3d.enabled, true); assert.ok(cfg.snap3d.maxFlashesPerSecond <= 3); assert.ok(cfg.snap3d.quietSeconds >= 60);
    assert.ok(Array.isArray(text.ctaAfter) && text.ctaAfter.length);
    assert.throws(() => loadKillSnapsConfig(writeTmpJson({ ...cfg, snap3d: { ...cfg.snap3d, maxFlashesPerSecond: 4 } })), /snap3d/);
  });
});
function writeTmpJson(obj) { const f = path.join(dir(), 'k.json'); writeFileSync(f, JSON.stringify(obj)); return f; }

// ---------------------------------------------------------------- the after-stream queue
function rig({ render3d, liveCheck = async () => 0, c = cfg, blender = 'C:/fake/blender.exe', run, allowed = true } = {}) {
  const d = dir(); let now = T0;
  const sess = path.join(d, 'live-clips', 'sess1'); mkdirSync(sess, { recursive: true });
  const h = path.join(sess, 'h.mkv'); const v = path.join(sess, 'v.mkv'); writeFileSync(h, 'x'); writeFileSync(v, 'x');
  writeFileSync(path.join(sess, 'saves.jsonl'), '');
  const poster = createStoryPoster({ dataDir: d, nowMs: () => now, storiesCfg: loadStoriesConfig() });
  if (allowed) poster.allow('kill-snap');
  const passes = []; const story = { ...poster, pass: async (s, o) => { passes.push(o); return { skipped: 'test' }; } };
  const jobs = []; const checks = [];
  const r3 = render3d ?? (async (o) => { jobs.push(o); writeFileSync(o.out, 'mp4'); return { ok: true, style: o.style, calm: false, flash: { peakFlashesPerSecond: 2 } }; });
  const renders = [];
  const ks = createKillSnaps({ dataDir: d, story, nowMs: () => now, cfg: c, lag: { feed() {}, paused: () => false }, profile: () => ({}), vp9: false, library: { dir: null, elements: [] },
    encoder: 'libx264', run: run ?? (async (exe, args) => { renders.push(args); writeFileSync(args[args.length - 1], 'mp4'); return true; }),
    blender, render3d: r3, liveCheck: async () => { checks.push(now); return liveCheck(); }, project: () => PROJECT });
  const kill = () => { now += 1000; appendFileSync(path.join(sess, 'saves.jsonl'), `${JSON.stringify({ v: 1, at: new Date(now).toISOString(), labels: ['5X MULTI-KILL'], anchorBack: 2, endBack: 1, files: [{ canvas: 'H', path: h }, { canvas: 'V', path: v }] })}\n`); };
  return { d, h, v, poster, ks, kill, jobs, checks, renders, passes, advance: (ms) => { now += ms; }, queued: () => readQueue(queueFile(d)).items.length };
}
const QUIET = cfg.snap3d.quietSeconds * 1000;

describe('after the stream', () => {
  test('a live kill is queued, never rendered while live; off air it waits the quiet time, then renders once from H', async () => {
    const r = rig();
    r.ks.observe(LIVE); r.kill();
    assert.deepEqual(r.ks.observe(LIVE), ['queued']);
    await tick(); assert.equal(r.jobs.length, 0); assert.equal(r.queued(), 1);
    assert.equal(r.renders.length, 0, 'no CPU snap either');
    r.ks.observe(OFF); await tick(); assert.equal(r.jobs.length, 0, 'not inside the quiet time');
    r.advance(QUIET + 1000); r.ks.observe(OFF); await tick();
    assert.equal(r.checks.length, 1, 'live-check ran first');
    assert.equal(r.jobs.length, 1);
    const o = r.jobs[0];
    assert.ok(STYLE_IDS.includes(o.style)); assert.equal(o.game.file, r.h); assert.equal(o.face.file, r.v, 'the bigger face (V here)');
    assert.deepEqual(o.game.rect, [453, 41, 1871, 1019]); assert.ok(o.texts.label && text.ctaAfter.includes(o.texts.cta));
    assert.equal(r.queued(), 0);
    const item = r.poster.queue.items().find((i) => i.kind === 'kill-snap');
    assert.equal(item.state, 'waiting'); assert.equal(item.payload.style, o.style);
    assert.deepEqual(r.passes, [{ kinds: ['kill-snap'] }]);
    r.advance(QUIET); r.ks.observe(OFF); await tick(); assert.equal(r.jobs.length, 1, 'one job per kill');
  });
  test('a recording on (no stream) still counts as on air: no render', async () => {
    const r = rig(); r.ks.observe(LIVE); r.kill(); r.ks.observe(LIVE);
    r.ks.observe(OFF, REC); r.advance(QUIET * 3); r.ks.observe(OFF, REC); await tick();
    assert.equal(r.jobs.length, 0); assert.equal(r.checks.length, 0);
  });
  test('live-check not off air: no render, the kill stays queued, retried a minute later', async () => {
    let code = 1; const r = rig({ liveCheck: async () => code });
    r.ks.observe(LIVE); r.kill(); r.ks.observe(LIVE);
    r.advance(QUIET + 1000); r.ks.observe(OFF); await tick();
    assert.equal(r.jobs.length, 0); assert.equal(r.queued(), 1); assert.equal(r.checks.length, 1);
    r.advance(30e3); r.ks.observe(OFF); await tick(); assert.equal(r.checks.length, 1, 'waits a minute');
    code = 0; r.advance(31e3); r.ks.observe(OFF); await tick(); assert.equal(r.jobs.length, 1);
  });
  test('an output that starts stops the render; the kill stays queued and renders after the next quiet time', async () => {
    let calls = 0;
    const r = rig({ render3d: (o) => { calls++; if (calls === 1) return new Promise((res, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { code: 'aborted' })))); writeFileSync(o.out, 'x'); return Promise.resolve({ ok: true, calm: false, flash: { peakFlashesPerSecond: 1 } }); } });
    r.ks.observe(LIVE); r.kill(); r.ks.observe(LIVE);
    r.advance(QUIET + 1000); r.ks.observe(OFF); await tick();
    assert.equal(calls, 1);
    r.ks.observe(LIVE); await tick();
    assert.equal(r.queued(), 1, 'kept'); assert.equal(r.poster.queue.items().filter((i) => i.kind === 'kill-snap').length, 0);
    r.ks.observe(OFF); await tick(); assert.equal(calls, 1, 'waits the quiet time again');
    r.advance(QUIET + 1000); r.ks.observe(OFF); await tick();
    assert.equal(calls, 2); assert.equal(r.queued(), 0);
  });
  test('the flash check still over the limit after the calm try: dropped, no story', async () => {
    const r = rig({ render3d: async () => ({ ok: false, reason: 'flash', calm: true }) });
    r.ks.observe(LIVE); r.kill(); r.ks.observe(LIVE); r.advance(QUIET + 1000); r.ks.observe(OFF); await tick();
    assert.equal(r.queued(), 0); assert.equal(r.ks.state().dropped.flash, 1);
    assert.equal(r.poster.queue.items().filter((i) => i.kind === 'kill-snap').length, 0);
  });
  test('every style unticked, or no Blender: the CPU snap while live', async () => {
    const r = rig(); for (const id of STYLE_IDS) r.poster.gate.setSwitch(styleSwitch(id), false);
    r.ks.observe(LIVE); r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['started']); await tick();
    assert.equal(r.renders.length, 1); assert.equal(r.queued(), 0);
    const n = rig({ blender: null }); n.ks.observe(LIVE); n.kill(); assert.deepEqual(n.ks.observe(LIVE), ['started']);
  });
  test('only ticked styles are picked; the pick history survives in the queue file', async () => {
    const s = rig({ c: { ...cfg, minGapMinutes: 0 } }); s.poster.gate.setSwitch(styleSwitch('A'), false); s.poster.gate.setSwitch(styleSwitch('C'), false);
    s.ks.observe(LIVE); for (let i = 0; i < 4; i++) { s.kill(); s.ks.observe(LIVE); }
    for (let i = 0; i < 4; i++) { s.advance(QUIET + 1000); s.ks.observe(OFF); await tick(); }
    assert.deepEqual(new Set(s.jobs.map((j) => j.style)), new Set(['B', 'D']));
    for (let i = 1; i < s.jobs.length; i++) assert.notEqual(s.jobs[i].style, s.jobs[i - 1].style);
    assert.equal(readQueue(queueFile(s.d)).hist.styles.length, 4);
  });
  test('before "Allow kill snaps": nothing queued, only the draft marker for the button', async () => {
    const r = rig({ allowed: false });
    r.ks.observe(LIVE); r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['queued']);
    assert.equal(r.queued(), 0);
    assert.equal(r.poster.summary().draft, 1);
    r.advance(QUIET + 1000); r.ks.observe(OFF); await tick(); assert.equal(r.jobs.length, 0);
  });
});

describe('renderSnap3d (child processes faked)', () => {
  test('over the flash limit: one calm re-render, then ok; still over: no file', async () => {
    const d = dir(); const out = path.join(d, 'o.mp4');
    const calls = [];
    const run = async (exe, args) => {
      calls.push(exe);
      if (/ffprobe/.test(exe)) return { out: JSON.stringify({ streams: [{ width: 1920, height: 1080 }], format: { duration: '30' } }), err: '' };
      if (/blender/.test(exe)) { const job = JSON.parse(readFileSync(args[args.length - 1], 'utf8')); writeFileSync(path.join(job.out, 'f_00001.png'), 'p'); calls.push(job.calm ? 'calm' : 'main'); return { out: '', err: '' }; }
      for (const a of args) if (/%05d\.jpg$/.test(a)) { mkdirSync(path.dirname(a), { recursive: true }); for (let i = 1; i <= 3; i++) writeFileSync(a.replace('%05d', String(i).padStart(5, '0')), 'j'); }
      if (args.includes('-map') && args[args.length - 1] === out) writeFileSync(out, 'mp4');
      return { out: '', err: '' };
    };
    const base = { blender: 'C:/b/blender.exe', ffmpeg: 'C:/f/ffmpeg.exe', row: { anchorBack: 2 }, style: 'A', seed: 1, texts: { label: 'TOO CLEAN', label2: null, cta: text.ctaAfter[0], labels: [] },
      game: { file: 'h.mkv', rect: [453, 41, 1871, 1019], canvasSize: { width: 1920, height: 1080 } }, face: { file: 'h.mkv', rect: [51, 636, 400, 971], canvasSize: { width: 1920, height: 1080 } },
      out, run, encoders: ['h264_nvenc'], maxFlashesPerSecond: 3, log: () => {} };
    let f = [4, 2.5];
    const ok = await renderSnap3d({ ...base, work: path.join(d, 'w1'), flash: async () => ({ peakFlashesPerSecond: f.shift() }) });
    assert.equal(ok.ok, true); assert.equal(ok.calm, true); assert.ok(calls.includes('main') && calls.includes('calm'));
    assert.ok(existsSync(out));
    f = [4, 3.5];
    const bad = await renderSnap3d({ ...base, work: path.join(d, 'w2'), flash: async () => ({ peakFlashesPerSecond: f.shift() }) });
    assert.equal(bad.ok, false); assert.equal(bad.reason, 'flash'); assert.ok(!existsSync(out));
    assert.ok(calls.some((c) => /ffprobe\.exe$/.test(c)), 'ffprobe next to ffmpeg');
  });
});
