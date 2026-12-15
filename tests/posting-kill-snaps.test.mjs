// SPDX-License-Identifier: GPL-3.0-or-later
// SM15 (D474): kill snaps while live. Look pick (seeded, no repeat), drops (busy, gap, cap, lag, off), the first-click
// gate, the live exception of the story pass, and a real CPU ffmpeg render of a small generated input. Mocked HTTP only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { createKillSnaps, loadKillSnapsConfig, lookFilter, newSaveRows, probeCpuEncoder, saveFile, snapArgs, LOOKS_DIR, LUTS_DIR } from '../services/posting/kill-snaps.mjs';
import { createStoryPoster, loadStoriesConfig, resolveFont } from '../services/posting/stories.mjs';
import { createPool, mulberry32 } from '../services/overlay-server/guards.mjs';

const root = () => process.env.UJWALAM_DATA_ROOT || tmpdir();
const dir = () => mkdtempSync(path.join(root(), 'ujw-killsnap-'));
const cfg = loadKillSnapsConfig();
const T0 = Date.parse('2026-12-02T18:00:00Z');
const LIVE = { sinks: [{ id: 'yt', active: true, state: 'live' }] };
const OFF = { sinks: [{ id: 'yt', active: false, state: 'stopped' }] };
const tick = () => new Promise((r) => setImmediate(r));

// D490 style seams: no ffmpeg decoder probe and no local element library in tests; D492: no Blender (the CPU path;
// the 3D path after the stream: tests/posting-snap3d.test.mjs)
function rig({ allowed = true, run, lag = null, c = cfg, library = { dir: null, elements: [] } } = {}) {
  const d = dir(); let now = T0;
  const sess = path.join(d, 'live-clips', 'sess1'); mkdirSync(sess, { recursive: true });
  const vfile = path.join(sess, 'v.mp4'); writeFileSync(vfile, 'x');
  writeFileSync(path.join(sess, 'saves.jsonl'), '');
  const poster = createStoryPoster({ dataDir: d, nowMs: () => now, storiesCfg: loadStoriesConfig() });
  if (allowed) poster.allow('kill-snap');
  const passes = [];
  const story = { ...poster, pass: async (s, o) => { passes.push(o); return { skipped: 'test' }; } };
  const renders = [];
  const runFn = run ?? (async (exe, args) => { renders.push(args); writeFileSync(args[args.length - 1], 'mp4'); return true; });
  const ks = createKillSnaps({ dataDir: d, story, nowMs: () => now, run: runFn, encoder: 'libx264', cfg: c, lag: lag ?? { feed() {}, paused: () => false }, profile: () => ({}), vp9: false, library, blender: null });
  const kill = () => { now += 1000; appendFileSync(path.join(sess, 'saves.jsonl'), `${JSON.stringify({ v: 1, at: new Date(now).toISOString(), anchorBack: 2, endBack: 1, files: [{ canvas: 'v', path: vfile }, { canvas: 'h', path: path.join(sess, 'none.mp4') }] })}\n`); };
  return { d, poster, ks, kill, renders, passes, advance: (ms) => { now += ms; } };
}

describe('config and looks', () => {
  test('kill-snaps.json: still, 3-5 s, cap 6, gap 8 min, CPU threads, every pool look exists with its LUT', () => {
    assert.equal(cfg.maxPerStream, 6); assert.equal(cfg.minGapMinutes, 8); assert.ok(cfg.seconds >= 3 && cfg.seconds <= 5);
    for (const { id } of cfg.pool.looks) {
      const look = JSON.parse(readFileSync(path.join(LOOKS_DIR, `${id}.json`), 'utf8'));
      const f = lookFilter(look);
      assert.match(f, /lut3d=file=/, id);
      assert.ok(existsSync(path.join(LUTS_DIR, look.effects[0].file.rel)), id);
      assert.doesNotMatch(f, /cuda|nvenc|opencl|vulkan|hwupload/i, id);
    }
  });
  test('lookFilter maps sharpen, grain, vignette and blends a partial LUT; unknown or unsafe effects are left out', () => {
    const f = lookFilter({ effects: [{ type: 'lut', file: { base: 'luts', rel: 'a.cube' }, amount: 0.5 }, { type: 'sharpen', amount: 0.3 }, { type: 'grain', amount: 0.2 }, { type: 'vignette', amount: 0.25 }, { type: 'bloom', amount: 1 }, { type: 'lut', file: { base: 'luts', rel: '../x.cube' } }] }, 'C:/l');
    assert.match(f, /blend=all_mode=normal:all_opacity=0\.500/); assert.match(f, /unsharp=5:5:0\.450/); assert.match(f, /noise=alls=12/); assert.match(f, /vignette=angle=/);
    assert.doesNotMatch(f, /bloom|\.\.\//);
  });
  test('the seeded pool never repeats the last 2 looks and is the same for the same seed', () => {
    const mk = () => createPool({ items: cfg.pool.looks, noRepeatLast: 2, rng: mulberry32(cfg.seed) });
    const a = mk(); const b = mk(); const seq = Array.from({ length: 30 }, () => a.pick());
    assert.deepEqual(seq, Array.from({ length: 30 }, () => b.pick()));
    for (let i = 2; i < seq.length; i++) assert.ok(seq[i] !== seq[i - 1] && seq[i] !== seq[i - 2]);
  });
  test('snapArgs: CPU libx264, below 5 s, 9:16, no hardware encoder', () => {
    const a = snapArgs({ video: 'in.mp4', out: 'o.mp4', mode: 'still', seconds: 5, back: 2, look: 'unsharp=5:5:0.4', textFile: null, fontFile: null, threads: 2 });
    assert.ok(a.includes('libx264')); assert.ok(!a.join(' ').match(/nvenc|cuda|qsv|amf/)); assert.equal(a[a.indexOf('-sseof') + 1], '-2.00');
    assert.match(a[a.indexOf('-vf') + 1], /crop=1080:1920/);
  });
  test('probeCpuEncoder never returns a GPU encoder', async () => {
    const fake = () => { const p = new EventEmitter(); p.stdout = new EventEmitter(); p.kill = () => {}; setImmediate(() => { p.stdout.emit('data', ' V....D h264_nvenc  NVENC\n V....D libopenh264 OpenH264\n'); p.emit('close', 0); }); return p; };
    assert.equal(await probeCpuEncoder('ffmpeg', ['h264_nvenc', 'libx264', 'libopenh264'], fake), 'libopenh264');
    assert.equal(await probeCpuEncoder('ffmpeg', ['h264_nvenc'], fake), null);
  });
  test('saveFile prefers the existing V file', () => {
    const d = dir(); const v = path.join(d, 'v.mp4'); writeFileSync(v, 'x');
    assert.equal(saveFile({ files: [{ canvas: 'h', path: path.join(d, 'gone.mp4') }, { canvas: 'v', path: v }] }), v);
    assert.equal(saveFile({ files: [] }), null);
    // The host writes "H"/"V" (replay.cpp); the 2026-12-05 stream test posted the H file because only 'v' matched.
    const h = path.join(d, 'h.mp4'); writeFileSync(h, 'x');
    assert.equal(saveFile({ files: [{ canvas: 'H', path: h }, { canvas: 'V', path: v }] }), v);
  });
});

describe('snaps while live', () => {
  test('a kill while live makes one snap with a look; not live makes none', async () => {
    const r = rig();
    r.kill(); assert.deepEqual(r.ks.observe(OFF), []);
    r.ks.observe(LIVE); // stream starts; older rows are not this stream
    assert.equal(newSaveRows(r.d, null).length, 1);
    r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['started']);
    await tick(); await tick(); await tick();
    assert.equal(r.renders.length, 1);
    const item = r.poster.queue.items().find((i) => i.kind === 'kill-snap');
    // D490: the new style is on by default: a style filter, a text style, no element without a library
    assert.equal(item.state, 'waiting'); assert.ok(cfg.style.filters.some((f) => f.id === item.payload.look));
    assert.equal(item.payload.element, 'none'); assert.match(item.payload.text, /^[a-z0-9-]+$/);
    assert.ok(r.renders[0].includes('-filter_complex'));
    assert.deepEqual(r.passes, [{ kinds: ['kill-snap'] }]);
  });
  test('D490: the style switch off gives the plain snap with a pool look', async () => {
    const r = rig();
    r.poster.gate.setSwitch('kill-snap-style', false);
    r.ks.observe(LIVE); r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['started']);
    await tick(); await tick(); await tick();
    const item = r.poster.queue.items().find((i) => i.kind === 'kill-snap');
    assert.ok(cfg.pool.looks.some((l) => l.id === item.payload.look)); assert.equal(item.payload.element, undefined);
    assert.ok(r.renders[0].includes('-vf'));
  });
  test('drop, not queue: busy, min gap, per-stream cap', async () => {
    let release; const r = rig({ run: (exe, args) => new Promise((res) => { release = () => { writeFileSync(args[args.length - 1], 'x'); res(true); }; }) });
    r.ks.observe(LIVE);
    r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['started']); await tick(); await tick();
    r.advance(9 * 60e3); r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['busy']);
    release(); await tick(); await tick(); await tick();
    r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['started']); await tick(); await tick(); release(); await tick(); await tick(); await tick();
    r.advance(60e3); r.kill(); assert.deepEqual(r.ks.observe(LIVE), ['min-gap']);
    const capped = rig({ c: { ...cfg, maxPerStream: 2, minGapMinutes: 0 } });
    capped.ks.observe(LIVE); const res = [];
    for (let i = 0; i < 4; i++) { capped.kill(); res.push(...capped.ks.observe(LIVE)); await tick(); await tick(); await tick(); }
    assert.deepEqual(res, ['started', 'started', 'stream-cap', 'stream-cap']);
    // a new stream starts a new count
    capped.ks.observe(OFF); capped.ks.observe(LIVE); capped.kill(); assert.deepEqual(capped.ks.observe(LIVE), ['started']);
  });
  test('two kills in one read: only the newest can become a snap', () => {
    const r = rig(); r.ks.observe(LIVE); r.kill(); r.kill();
    assert.deepEqual(r.ks.observe(LIVE), ['older', 'started']);
  });
  test('no snap while the stream lags, or when the kind is switched off', () => {
    const r = rig({ lag: { feed() {}, paused: () => true } }); r.ks.observe(LIVE); r.kill();
    assert.deepEqual(r.ks.observe(LIVE), ['stream-lag']);
    const o = rig(); o.poster.gate.setSwitch('kill-snap', false); o.ks.observe(LIVE); o.kill();
    assert.deepEqual(o.ks.observe(LIVE), ['switched-off']);
  });
});

describe('first-click gate', () => {
  test('before "Allow kill snaps": no render, a draft marker and the button; the click drops old markers', async () => {
    const r = rig({ allowed: false }); r.ks.observe(LIVE); r.kill();
    assert.deepEqual(r.ks.observe(LIVE), ['started']); await tick(); await tick(); await tick();
    assert.equal(r.renders.length, 0);
    const s = r.poster.summary();
    assert.equal(s.draft, 1); assert.deepEqual(s.needsClick, [{ gate: 'kill-snap', text: 'Allow kill snaps' }]);
    r.poster.allow('kill-snap');
    assert.equal(r.poster.queue.items()[0].state, 'dropped'); assert.equal(r.poster.queue.items()[0].reason, 'before-allow');
  });
  test('the story pass sends a kill snap while live (mocked HTTP that fails: nothing is posted)', async () => {
    const d = dir(); const f = path.join(d, 'snap.mp4'); writeFileSync(f, 'x');
    const calls = [];
    const p = createStoryPoster({ dataDir: d, nowMs: () => T0, liveBlock: async () => 'output-live', auth: { token: async () => 't', accountId: async () => '1' },
      fetchImpl: async (u) => { calls.push(String(u)); throw Object.assign(new Error('offline'), { code: 'network-error' }); }, sleep: async () => {} });
    p.allow('kill-snap');
    assert.equal(p.enqueueSnap('s1:a', f), true);
    const res = await p.pass(null, { kinds: ['kill-snap'] });
    assert.notEqual(res.skipped, 'stream-live');
    assert.notEqual(p.queue.items()[0].reason, 'stream-live');
  });
});

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const haveFfmpeg = spawnSync(FFMPEG, ['-version'], { windowsHide: true }).status === 0;
describe('render (real ffmpeg, CPU, small generated input)', () => {
  test('still and clip snaps: 1080x1920, 3-5 s, with a look', { skip: !haveFfmpeg && 'no ffmpeg' }, async () => {
    const d = dir(); const src = path.join(d, 'save.mp4');
    const encoder = await probeCpuEncoder(FFMPEG, cfg.cpuEncoders);
    assert.ok(encoder && cfg.cpuEncoders.includes(encoder), 'a CPU H.264 encoder');
    // A 4 s input: the shortest clip (3 s, the product's floor) seeks 3.5 s from the end (back 2 + 3/2).
    const g = spawnSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-threads', '2', '-f', 'lavfi', '-i', 'testsrc2=s=540x960:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', encoder, '-c:a', 'aac', '-shortest', src], { windowsHide: true });
    assert.equal(g.status, 0);
    const look = lookFilter(JSON.parse(readFileSync(path.join(LOOKS_DIR, 'gritty-war.json'), 'utf8')));
    const tf = path.join(d, 't.txt'); writeFileSync(tf, 'LIVE NOW');
    const seconds = 3;
    const base = { video: src, seconds, back: 2, look, textFile: tf, fontFile: resolveFont(loadStoriesConfig().fontCandidates), threads: 2, encoder };
    // Both modes run one chain, scale+crop, the look, the text: the still around one frame, the clip over every frame.
    const vf = (args) => args[args.indexOf('-vf') + 1];
    const clipVf = vf(snapArgs({ ...base, out: 'x.mp4', mode: 'clip' }));
    assert.ok(clipVf.includes(`,${look},`), 'the clip chain holds the look');
    assert.equal(vf(snapArgs({ ...base, out: 'x.mp4', mode: 'still' })), `trim=end_frame=1,setpts=PTS-STARTPTS,${clipVf},tpad=stop_mode=clone:stop_duration=${seconds}`,
      'the still runs the same chain as the clip, around one frame');
    // Both render with the look (D530 review 2026-12-15). The 241 s seen in full CI (2026-12-09/10) came from 13 test
    // files at once starving this CPU render; tools/run-tests.mjs now runs at most 4 light + 2 heavy files. The 240 s
    // limit only ends a hung ffmpeg. The args are under test, so ffmpeg runs them directly (spawnSync).
    for (const mode of ['still', 'clip']) {
      const out = path.join(d, `${mode}.mp4`);
      const rr = spawnSync(FFMPEG, snapArgs({ ...base, out, mode }), { stdio: 'ignore', windowsHide: true, timeout: 240000 });
      assert.equal(rr.status, 0, mode);
      const pr = spawnSync(FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', out], { windowsHide: true, encoding: 'utf8' });
      const j = JSON.parse(pr.stdout);
      assert.equal(j.streams[0].width, 1080); assert.equal(j.streams[0].height, 1920);
      const dur = Number(j.format.duration); assert.ok(dur >= seconds - 0.5 && dur <= seconds + 0.6, `${mode} ${dur}`);
    }
  });
});
