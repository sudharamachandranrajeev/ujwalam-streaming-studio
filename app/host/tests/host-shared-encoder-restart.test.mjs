// SPDX-License-Identifier: GPL-3.0-or-later
// D485: a record start right after a stop, while another output that shares an encoder with it is still ending.
// libobs sends an output's "stop" before its end-capture thread lets go of the encoders (the video encoders first, an
// NVENC teardown of 0.1-0.4 s, then the shared AAC encoder). A start of a sibling output in that window found the shared
// encoder still active (obs_encoder_initialize did nothing), the ending output then shut it down, and the start read it:
// ujwalam-host crashed with 0xC0000005 in obs-ffmpeg build_command_line -> enc_initial_padding (full CI 2026-12-05,
// docs/evidence/2026-12-05-host-crash-ci.md), or (a later shutdown) the new recording got no audio and wrote nothing.
// Here H and V record together (one shared AAC encoder); H stops and ends wholly, then V stops, and H starts again 0-190
// ms (10 ms steps) after V's sink reads "stopped", while V's end-capture thread still holds the AAC encoder, CYCLES
// times. Before the fix the first cycle (0 ms) already lost the restarted H recording and hung the host at exit (under
// background CPU load, 2026-12-05). The host must stay up and exit 0, every restarted H file must hold video and audio,
// and (the invariant, whatever the machine's speed) the AAC encoder is set up anew before each H start that follows
// V's stop. Whether a start met the window (waited for V) is logged, not required: a fast machine may never meet it.
// Second test (D485 review): a stream sets up its encoders at its start but connects to them only once connected; the
// recording that shares them stops during that connect (a loopback proxy holds the connect 2.5 s), so the stream starts
// without them. It must be restarted and then send video and audio.
// Needs the built host, the OBS runtime, NVENC, ffmpeg/ffprobe on PATH and Windows. Headless; no device, no platform.
//   node --test app/host/tests/host-shared-encoder-restart.test.mjs   (UJW_RESTART_CYCLES=n to change the count)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { probe } from '../lib/ffprobe.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const CYCLES = Number(process.env.UJW_RESTART_CYCLES || 20);
const W = 1280; const H = 720; const FPS = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const full = (w, h) => ({ visible: true, x: 0, y: 0, width: w, height: h });
const DOC = {
  version: 1, id: 'shared-encoder-restart', name: 'Shared encoder restart test', activeScene: 'main',
  canvases: [{ id: 'h', width: W, height: H, fps: FPS }, { id: 'v', width: H, height: W, fps: FPS }],
  devices: [], overlays: [], outputs: [],
  scenes: [{ id: 'main', name: 'Main', layers: [
    { id: 'bg', type: 'color', name: 'Background', source: { color: '#203040' }, placements: { h: full(W, H), v: full(H, W) } },
    { id: 'band', type: 'color', name: 'Band', source: { color: '#ff00ff' }, placements: { h: { visible: true, x: 0, y: 0, width: W, height: 200 }, v: full(H, 300) } },
  ] }],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};
const PLAN = {
  rungs: [
    { id: 'rh', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: W, h: H, fps: FPS, bitrate: 4000, gopSec: 2 },
    { id: 'rv', canvas: 'V', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: H, h: W, fps: FPS, bitrate: 2500, gopSec: 2 },
  ],
  audio: { bitrate: 160, sampleRate: 48000 },
  sinks: [
    { id: 'rec-h', rung: 'rh', platform: 'local', proto: 'file', priority: 5, target: { transport: 'file', name: 'se-h.mkv' } },
    { id: 'rec-v', rung: 'rv', platform: 'local', proto: 'file', priority: 6, target: { transport: 'file', name: 'se-v.mkv' } },
  ],
};

let h; let c; let work;
const status = () => c.call('outputs.status');
const sink = async (id) => (await status()).sinks.find((s) => s.id === id);
async function until(fn, what, ms = 15_000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
const idle = () => until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping', 'retrying'].includes(s.state)), 'everything stopped');
const hostLog = () => { const d = path.join(work, 'host-data', 'logs'); return readdirSync(d).filter((f) => f.endsWith('.log')).map((f) => readFileSync(path.join(d, f), 'utf8')).join(''); };

before(async () => {
  mkdirSync(OUT, { recursive: true });
  work = mkdtempSync(path.join(OUT, 'shared-encoder-'));
  h = await launchHost({ dataDir: path.join(work, 'host-data'), extraArgs: ['--headless'], env: { UJWALAM_HEADLESS: '1' }, timeoutMs: 60000 });
  c = h.client;
  await loadIntoHost(c, DOC);
  await c.call('outputs.configure', PLAN);
});

after(async () => {
  if (!h) return;
  try { await c.call('outputs.stop', {}); } catch { /* not running */ }
  const r = await stopHost(h);
  assert.equal(r.code, 0, `host exits 0${r.crashReport ? `\n${r.crashReport}` : ''}`);
});

test('D485: H starts again the moment its sink reads "stopped" while V still ends on the shared AAC encoder', { timeout: CYCLES * 8000 + 60_000 }, async () => {
  const files = []; const stopToStart = [];
  for (let i = 0; i < CYCLES; i++) {
    await c.call('record.start', {});
    await until(async () => (await status()).sinks.every((s) => s.state === 'live'), `both live (cycle ${i})`, 15_000, 20);
    await sleep(400);
    // H ends first and wholly (inactive), so V is the AAC encoder's last user ...
    await c.call('record.stop', { sinks: ['rec-h'] });
    await until(async () => { const s = await sink('rec-h'); return s.state === 'stopped' && !s.active; }, `H ended (cycle ${i})`, 15_000, 10);
    // ... then V stops, and H starts again while V's end-capture thread tears its NVENC session down and then lets go
    // of the AAC encoder; the delay after V reads "stopped" sweeps that window (0-190 ms in 10 ms steps; on 2026-12-05
    // under load the starts at 0-40 ms met it)
    await c.call('record.stop', { sinks: ['rec-v'] });
    await until(async () => (await sink('rec-v')).state === 'stopped', `V stopped (cycle ${i})`, 15_000, 2);
    const delay = (i * 10) % 200;
    if (delay) await sleep(delay);
    const t0 = Date.now();
    await c.call('record.start', { sinks: ['rec-h'] });
    stopToStart.push(`${delay}:${Date.now() - t0}`);
    await until(async () => (await sink('rec-h')).state === 'live', `H live again (cycle ${i})`, 15_000, 20);
    await sleep(1200);
    files.push((await sink('rec-h')).path);
    await c.call('record.stop', {});
    await idle();
  }
  console.log(`H record.start after V read stopped (delay:call ms): ${stopToStart.join(', ')}`);
  // the H start's own encoder still torn down by its own end thread shows as "encoder ujw:enc:rh" (libobs waits for
  // that too); the window this test is about is V still holding the shared AAC encoder: "sink rec-v"
  const log = hostLog();
  const waited = (log.match(/sink rec-h start waited \d+ ms for sink rec-v to let go of a shared encoder/g) ?? []);
  console.log(`H starts that waited for V to let go of the shared AAC encoder: ${waited.length} of ${CYCLES}${waited.length ? ` (${waited.slice(0, 5).join('; ')})` : ''}`);
  // the invariant: the shared AAC encoder is set up anew for each start after its last user ended (both sinks at the
  // cycle's start, H alone after V's stop): never read while V's end thread shuts it down
  const aacInits = (log.match(/\[FFmpeg aac encoder: 'ujw:enc:audio'\] bitrate/g) ?? []).length;
  const lost = (log.match(/sink rec-[hv] started without encoder/g) ?? []).length;
  console.log(`AAC encoder set-ups: ${aacInits} (2 per cycle expected); starts that found an encoder gone: ${lost}`);
  assert.ok(aacInits >= 2 * CYCLES, `the AAC encoder is set up anew before each H restart (${aacInits} set-ups, ${CYCLES} cycles)`);
  const bad = [];
  for (const f of files) {
    let p;
    try { p = probe(f); } catch (e) { bad.push(`${path.basename(f)}: unreadable (${String(e.message).slice(0, 120)})`); continue; }
    const kinds = p.streams.map((s) => s.type).sort().join(',');
    if (kinds !== 'audio,video' || !(p.durationSec > 0.5)) bad.push(`${path.basename(f)}: ${kinds || 'no streams'} ${p.durationSec ?? '?'} s`);
  }
  assert.deepEqual(bad, [], 'every quick H recording holds video and audio');
  assert.ok(Array.isArray((await status()).sinks), 'the host is alive');
});

// A loopback RTMP endpoint that holds each new connection DELAY ms before it passes it on (the RTMP handshake waits
// that long: a slow connect), each connection to its own ffmpeg listener on 127.0.0.1 writing its own .mkv.
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
function slowEndpoint(delayMs) {
  const conns = [];
  const base = 19900 + Math.floor(Math.random() * 80);
  const server = net.createServer((sock) => {
    const n = conns.length;
    const port = base + 1 + n;
    const file = path.join(work, `st-${n}.mkv`);
    const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/x`, '-c', 'copy', '-f', 'matroska', '-y', file],
      { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    ff.stderr.resume();
    const conn = { file, ff, exit: new Promise((r) => ff.on('exit', r)), at: Date.now(), passedAt: 0 };
    conns.push(conn);
    sock.pause();
    sock.on('error', () => {});
    setTimeout(() => {
      const up = net.connect(port, '127.0.0.1');
      up.on('error', () => sock.destroy());
      up.on('connect', () => { conn.passedAt = Date.now(); sock.pipe(up); up.pipe(sock); });
      up.on('close', () => sock.destroy());
      sock.on('close', () => up.destroy());
    }, delayMs);
  });
  return new Promise((resolve) => server.listen(base, '127.0.0.1', () => resolve({ port: base, conns, server })));
}

test('D485 review: a recording that stops while a stream sharing its encoders connects; the stream restarts with them', { timeout: 120_000 }, async () => {
  const DELAY = 2500;
  const ep = await slowEndpoint(DELAY);
  try {
    await c.call('outputs.configure', { ...PLAN, sinks: [PLAN.sinks[0], { id: 'st', rung: 'rh', platform: 'twitch', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: ep.port, app: 'live', stream: 'x' } }] });
    await c.call('record.start', { sinks: ['rec-h'] });
    await until(async () => (await sink('rec-h')).state === 'live', 'H recording live');
    await sleep(500);
    // the stream sets up its encoders (rh, the AAC encoder: both running for rec-h) and starts connecting ...
    await c.call('stream.start', { sinks: ['st'] });
    await until(async () => ep.conns.length >= 1, 'the stream connecting', 10_000, 10);
    // ... and rec-h, their only other user, stops and ends wholly during the connect: it shuts both encoders down
    const t0 = Date.now(); const seen = [];
    const snap = async () => { const st = await status(); const k = `rh=${st.rungs?.find((r) => r.id === 'rh')?.active} aac=${st.audio?.active} rec-h=${st.sinks.find((s) => s.id === 'rec-h')?.active} st=${st.sinks.find((s) => s.id === 'st')?.state}`; if (seen.at(-1)?.k !== k) seen.push({ ms: Date.now() - t0, k }); return st; };
    await c.call('record.stop', { sinks: ['rec-h'] });
    await until(async () => { const s = (await snap()).sinks.find((x) => x.id === 'rec-h'); return s.state === 'stopped' && !s.active; }, 'H recording ended', 10_000, 10);
    const endedAt = Date.now();
    for (let i = 0; i < 80; i++) { await snap(); await sleep(50); }
    console.log(`encoder states after the recording's stop: ${seen.map((x) => `${x.ms} ms ${x.k}`).join(' | ')}`);
    assert.ok(!ep.conns[0].passedAt || ep.conns[0].passedAt > endedAt, 'the recording ended before the stream finished connecting (else the window was not met)');
    await until(async () => /sink st started without encoder/.test(hostLog()), 'the host seeing the stream start without its encoders', 15_000);
    // restarted through the retry path: a second connection, which receives video and audio
    await until(async () => ep.conns.length >= 2 && (await sink('st')).state === 'live', 'the stream live again', 30_000);
    const second = ep.conns[ep.conns.length - 1];
    await until(async () => { try { return statSync(second.file).size > 100_000; } catch { return false; } }, 'the restarted stream reaching its listener', 20_000);
    await sleep(1500);
    await c.call('stream.stop', {});
    await idle();
    await Promise.race([second.exit, sleep(8000)]);
    const p = probe(second.file);
    const kinds = p.streams.map((s) => s.type).sort().join(',');
    assert.equal(kinds, 'audio,video', `the restarted stream carries video and audio (${kinds})`);
    console.log(`connections: ${ep.conns.length}; the first held ${DELAY} ms, the recording ended ${endedAt - ep.conns[0].at} ms into it`);
  } finally {
    for (const k of ep.conns) { try { k.ff.stdin.write('q'); } catch { /* gone */ } }
    await Promise.race([Promise.all(ep.conns.map((k) => k.exit)), sleep(8000)]);
    for (const k of ep.conns) { try { k.ff.kill(); } catch { /* gone */ } }
    ep.server.close();
  }
  assert.ok(Array.isArray((await status()).sinks), 'the host is alive');
});
