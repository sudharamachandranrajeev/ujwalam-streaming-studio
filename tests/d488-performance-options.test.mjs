// SPDX-License-Identifier: GPL-3.0-or-later
// D488 d, e, f (performance options, user-approved 2026-12-05). Pure or with a temp folder: no host exe, no GPU.
//   d: the host at Above Normal while live or recording (host-priority.mjs), the setting and its switch;
//   e: the per-stream load log (load-log.mjs): process groups, CPU % math, frames, summary line, files, the D468 report;
//   f: Psycho Visual Tuning off on every NVENC rung unless the plan names it (outputs-plan.mjs); the HAGS line.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHostPriority, HOST_PRIORITY_FLAG, OFF_AIR_PRIORITY, ON_AIR_PRIORITY, wantedPriority } from '../services/studio-ui/host-priority.mjs';
import { createLoadLog, groupUsage, loadLoadLog, onAirOf, oursOf, summarize, summaryText } from '../services/studio-ui/load-log.mjs';
import { createStreamQuality, loadStreamQuality } from '../services/studio-ui/stream-quality.mjs';
import { hagsLine } from '../services/studio-ui/hags.mjs';
import { NVENC_DEFAULT_OPTIONS, planFile, plan } from '../app/host/lib/outputs-plan.mjs';
import { HOST_DIR } from '../app/host/lib/config.mjs';
import { readOptions, seedSetup, toPlan } from '../services/studio-ui/stream-setup.mjs';

const P = os.constants.priority;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'd488-'));

// ---- d: host priority ----

function fakeSys(start = P.PRIORITY_NORMAL, { failSet = null } = {}) {
  const calls = []; const cur = new Map();
  return {
    calls,
    getPriority: (pid) => (cur.has(pid) ? cur.get(pid) : start),
    setPriority: (pid, v) => { calls.push([pid, v]); if (failSet) throw Object.assign(new Error('denied'), { code: failSet }); cur.set(pid, v); },
  };
}

test('d: wanted priority is Above Normal only while on air with the setting on; never High', () => {
  assert.equal(ON_AIR_PRIORITY, P.PRIORITY_ABOVE_NORMAL);
  assert.equal(OFF_AIR_PRIORITY, P.PRIORITY_NORMAL);
  assert.equal(wantedPriority({ flagOn: true, onAir: true }), P.PRIORITY_ABOVE_NORMAL);
  assert.equal(wantedPriority({ flagOn: true, onAir: false }), P.PRIORITY_NORMAL);
  assert.equal(wantedPriority({ flagOn: false, onAir: true }), P.PRIORITY_NORMAL);
  assert.equal(wantedPriority({ flagOn: 'yes', onAir: true }), P.PRIORITY_NORMAL, 'only a real true turns it on');
});

test('d: the host goes Above Normal at the start, back to Normal at the end, once per change, again for a restarted host', () => {
  const sys = fakeSys(); const logs = [];
  const hp = createHostPriority({ sys, log: (l) => logs.push(l) });
  assert.equal(hp.tick({ pid: 4321, flagOn: true, onAir: false }).after, 'normal');
  assert.equal(hp.tick({ pid: 4321, flagOn: true, onAir: false }), null, 'no second call for the same level');
  assert.equal(hp.tick({ pid: 4321, flagOn: true, onAir: true }).after, 'above-normal');
  assert.equal(hp.tick({ pid: 4321, flagOn: true, onAir: true }), null);
  assert.deepEqual(hp.view(), { pid: 4321, priority: 'above-normal' });
  // the host crashed and was restarted mid-stream: the new process is raised too
  assert.equal(hp.tick({ pid: 9876, flagOn: true, onAir: true }).after, 'above-normal');
  // the setting switched off while live: Normal at once
  assert.equal(hp.tick({ pid: 9876, flagOn: false, onAir: true }).after, 'normal');
  assert.equal(hp.tick({ pid: 9876, flagOn: true, onAir: false }), null, 'already Normal');
  assert.deepEqual(sys.calls, [[4321, P.PRIORITY_NORMAL], [4321, P.PRIORITY_ABOVE_NORMAL], [9876, P.PRIORITY_ABOVE_NORMAL], [9876, P.PRIORITY_NORMAL]]);
  assert.ok(sys.calls.every(([, v]) => v === P.PRIORITY_NORMAL || v === P.PRIORITY_ABOVE_NORMAL), 'never High or Realtime');
  assert.ok(logs.some((l) => /video engine above-normal \(on air/.test(l)));
  // no host yet: nothing happens
  assert.equal(hp.tick({ pid: undefined, flagOn: true, onAir: true }), null);
});

test('d: a refused priority is logged once and tried again on the next tick; never throws', () => {
  const sys = fakeSys(P.PRIORITY_NORMAL, { failSet: 'EPERM' }); const logs = [];
  const hp = createHostPriority({ sys, log: (l) => logs.push(l) });
  for (let i = 0; i < 3; i++) assert.equal(hp.tick({ pid: 50, flagOn: true, onAir: true }).ok, false);
  assert.equal(sys.calls.length, 3, 'tried on every tick');
  assert.equal(logs.length, 1, 'logged once');
  assert.match(logs[0], /could not set the video engine to above-normal \(EPERM\)/);
});

test('d: the setting is on by default, a Settings > Stream switch with plain text, and the launcher feeds it', () => {
  const flags = JSON.parse(readFileSync(path.join(REPO, 'data', 'flags.json'), 'utf8')).flags;
  const f = flags.find((x) => x.id === HOST_PRIORITY_FLAG);
  assert.ok(f, 'flag defined');
  assert.equal(f.default, true); assert.equal(f.onBy, 'D488'); assert.equal(f.setting, true); assert.equal(f.page, 'stream');
  assert.equal(f.label, 'Priority while on air');
  const qml = readFileSync(path.join(REPO, 'app', 'studio', 'qml', 'SettingsStream.qml'), 'utf8');
  assert.match(qml, /FeatureSwitch \{\s*box: sp\.box; fid: "host-priority-live"\s*text: "Give the studio priority while live or recording"/);
  const launch = readFileSync(path.join(REPO, 'services', 'studio-ui', 'launch.mjs'), 'utf8');
  assert.match(launch, /hostPriority\.tick\(\{ pid: hostChild && hostChild\.exitCode === null && hostChild\.signalCode === null \? hostChild\.pid : undefined, flagOn: flagIsOn\(HOST_PRIORITY_FLAG\), onAir: isLive\(st\) \|\| isRecording\(st\) \}\)/, 'an exited host is never touched (D488 review)');
  // the clip and AI workers keep lowering themselves to Below Normal
  assert.match(readFileSync(path.join(REPO, 'services', 'clip', 'live_worker.py'), 'utf8'), /cc\.lower_own_priority\(\)/);
  assert.match(readFileSync(path.join(REPO, 'services', 'face', 'face_worker.py'), 'utf8'), /SetPriorityClass\(k\.GetCurrentProcess\(\), 0x4000\)/);
});

// ---- e: load log ----

const cfg = loadLoadLog();
const LAUNCHER = 1000;
const proc = (name, pid, ppid, cpuMs, privateMB = 100) => ({ name, pid, ppid, startMs: pid * 7, cpuMs, wsMB: privateMB, privateMB });

test('e: config loads with source and status; groups cover every program the user named', () => {
  const j = JSON.parse(readFileSync(path.join(REPO, 'data', 'outputs', 'guard', 'load-log.json'), 'utf8'));
  assert.equal(j.status, 'proposed'); assert.ok(j.source.length > 20);
  assert.equal(cfg.sampleSec, 5);
  assert.deepEqual(cfg.groups.map((g) => g.id), ['host', 'studio', 'node', 'browser', 'python', 'streamerbot', 'speakerbot']);
  assert.ok(cfg.groups.find((g) => g.id === 'browser').exe.includes('obs-browser-page.exe'));
  assert.deepEqual(cfg.groups.filter((g) => g.ours).map((g) => g.id), ['node', 'python']);
});

test('e: only the studio\'s own Node and Python processes are counted (launcher descendants)', () => {
  const procs = [
    proc('ujwalam-host.exe', 2000, LAUNCHER, 0), proc('node.exe', 2100, 2000, 0), // overlay child of the host
    proc('node.exe', LAUNCHER, 1, 0), proc('node.exe', 3000, LAUNCHER, 0), // launcher, event core
    proc('python.exe', 4000, LAUNCHER, 0), proc('python.exe', 4001, 4000, 0), // venv launcher + real python
    proc('node.exe', 7000, 6999, 0), proc('python.exe', 8000, 1, 0), // someone else's programs
  ];
  const ours = oursOf(procs, LAUNCHER);
  for (const pid of [LAUNCHER, 2000, 2100, 3000, 4000, 4001]) assert.ok(ours.has(pid), `${pid} is ours`);
  for (const pid of [7000, 8000]) assert.ok(!ours.has(pid), `${pid} is not ours`);
  // a parent loop (pid reuse) ends
  assert.ok(!oursOf([proc('node.exe', 5, 6, 0), proc('node.exe', 6, 5, 0)], LAUNCHER).has(5));
});

test('e: CPU % of the whole machine per group, browser pages summed and counted, new processes add no CPU', () => {
  const a = { cpus: 8, processes: [proc('ujwalam-host.exe', 2000, LAUNCHER, 10_000, 900), proc('obs-browser-page.exe', 2200, 2000, 1000, 50), proc('obs-browser-page.exe', 2201, 2000, 2000, 60), proc('node.exe', 7000, 6999, 500)] };
  const first = groupUsage(a, null, 0, cfg, { rootPid: LAUNCHER });
  assert.equal(first.cpu.host, null, 'no span yet');
  assert.equal(first.count.browser, 2); assert.equal(first.memMB.browser, 110);
  const b = { cpus: 8, processes: [proc('ujwalam-host.exe', 2000, LAUNCHER, 14_000, 910), proc('obs-browser-page.exe', 2200, 2000, 1400, 50), proc('obs-browser-page.exe', 2201, 2000, 2400, 60), proc('obs-browser-page.exe', 2202, 2000, 9999, 70), proc('node.exe', 7000, 6999, 4500)] };
  const u = groupUsage(b, first.cpuMap, 5000, cfg, { rootPid: LAUNCHER });
  assert.equal(u.cpu.host, 10, '4000 ms CPU over 5 s on 8 threads = 10 %');
  assert.equal(u.cpu.browser, 2, '800 ms over 40 000 ms = 2 %; the new page adds no CPU yet');
  assert.equal(u.count.browser, 3); assert.equal(u.memMB.browser, 180);
  assert.equal(u.cpu.node, null, 'another program\'s node.exe is not counted');
  assert.equal(u.count.node, 0);
  assert.equal(u.count.streamerbot, 0); assert.equal(u.cpu.streamerbot, null);
  // a restarted process with the same pid (new start time) starts a new span
  const c = { cpus: 8, processes: [{ ...proc('ujwalam-host.exe', 2000, LAUNCHER, 100, 900), startMs: 1 }] };
  assert.equal(groupUsage(c, u.cpuMap, 5000, cfg, { rootPid: LAUNCHER }).cpu.host, null);
  // the launcher's own exe name counts as node too (an installed build may run another node exe name)
  const d = groupUsage({ cpus: 1, processes: [proc('ujwalam-node.exe', LAUNCHER, 1, 50)] }, new Map([[`${LAUNCHER}:${LAUNCHER * 7}`, 0]]), 1000, cfg, { rootPid: LAUNCHER, extraExe: { node: ['ujwalam-node.exe'] } });
  assert.equal(d.cpu.node, 5);
});

test('e: onAir: a stream (not a speed test) or a recording', () => {
  assert.equal(onAirOf({ sinks: [{ id: 'twitch', kind: 'stream', state: 'live' }] }), true);
  assert.equal(onAirOf({ sinks: [{ id: 'twitch', kind: 'stream', state: 'live', bandwidthTest: true }] }), false);
  assert.equal(onAirOf({ sinks: [{ id: 'record', kind: 'record', state: 'live' }] }), true);
  assert.equal(onAirOf({ sinks: [{ id: 'record', kind: 'record', state: 'stopped' }] }), false);
  assert.equal(onAirOf(null), false);
});

const T0 = Date.parse('2026-12-05T20:00:00.000Z');
function outputs(i, { lagEvery = 0, skipEvery = 0, state = 'live' } = {}) {
  const rt = i * 300; // 60 fps, 5 s
  return { sinks: [
    { id: 'youtube-h', kind: 'stream', state, renderLaggedFrames: lagEvery ? Math.floor(i / lagEvery) * 3 : 0, renderTotalFrames: rt, encoderSkippedFrames: skipEvery ? Math.floor(i / skipEvery) * 2 : 0, encoderTotalFrames: rt, droppedFrames: 0, totalFrames: rt },
    { id: 'record', kind: 'record', state, renderLaggedFrames: 0, renderTotalFrames: rt, encoderSkippedFrames: 0, encoderTotalFrames: rt },
  ] };
}
function fakeHost() {
  let n = 0;
  return {
    calls: [],
    call(method, params) {
      this.calls.push([method, params]); n++;
      return Promise.resolve({ cpus: 8, tookUs: 900, gpu: { gpuPct: 30 + (n % 3), encoderPct: 80, encoderSessions: 3, memUsedMB: 2300.4 },
        processes: [proc('ujwalam-host.exe', 2000, LAUNCHER, n * 4000, 900), proc('obs-browser-page.exe', 2200, 2000, n * 800, 450), proc('node.exe', LAUNCHER, 1, n * 200, 80), proc('streamer.bot.exe', 9000, 1, n * 100, 300)] });
    },
  };
}

test('e: a stream writes rows every 5 s, one RPC per sample, a summary at the end, and the D468 report carries it', async () => {
  const dataDir = tmp(); const host = fakeHost(); const logs = [];
  const ll = createLoadLog({ dataDir, call: (m, p) => host.call(m, p), rootPid: LAUNCHER, now: () => T0, log: (l) => logs.push(l) });
  const q = createStreamQuality({ dataDir, cfg: loadStreamQuality(), now: () => T0, log: (l) => logs.push(l), loadSummary: () => ll.summary()?.text ?? null });
  assert.equal(await ll.tick({ sinks: [] }, T0 - 5000), null);
  assert.equal(ll.active(), false, 'off air: nothing');
  assert.equal(host.calls.length, 0, 'off air: no RPC');
  const nodeMs = [];
  for (let i = 0; i <= 24; i++) { // 2 minutes
    const at = T0 + i * 5000;
    const t = performance.now();
    await ll.tick(outputs(i, { lagEvery: 6, skipEvery: 12 }), at);
    nodeMs.push(performance.now() - t);
    if (i % 2 === 0) q.tick({ outputs: outputs(i, { lagEvery: 6, skipEvery: 12 }), host: { gpu: {} } }, at);
  }
  assert.equal(host.calls.length, 25, 'one host.processes call per sample');
  assert.equal(host.calls[0][0], 'host.processes');
  assert.ok(host.calls[0][1].names.includes('obs-browser-page.exe') && host.calls[0][1].names.length <= 32);
  // too soon: no extra RPC
  await ll.tick(outputs(24), T0 + 24 * 5000 + 1000);
  assert.equal(host.calls.length, 25);
  const rows = readFileSync(ll.file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].type, 'start');
  const load = rows.filter((r) => r.type === 'load');
  assert.equal(load.length, 24);
  assert.equal(load[0].cpu.host, 10, '4000 ms over 5 s on 8 threads');
  assert.equal(load[0].cpu.browser, 2); assert.equal(load[0].count.browser, 1);
  assert.equal(load[0].gpu.encoderPct, 80); assert.equal(load[0].gpu.vramMB, 2300); assert.equal(load[0].gpu.encoderSessions, 3);
  assert.deepEqual(load[0].frames.render, [0, 300]);
  assert.equal(load[0].cost.hostUs, 900); assert.ok(load[0].cost.nodeMs < 50);
  // the stream ends: after the grace the load log and then the quality report finish
  const end = T0 + 24 * 5000;
  await ll.tick(outputs(25, { state: 'stopped' }), end + 31_000);
  assert.equal(ll.active(), false);
  const files = readdirSync(path.join(dataDir, 'live', 'quality'));
  const txt = files.find((f) => f.endsWith('.load.txt'));
  assert.ok(txt && files.some((f) => f.endsWith('.load.json')), files.join(','));
  const sum = readFileSync(path.join(dataDir, 'live', 'quality', txt), 'utf8');
  assert.match(sum, /^Top load: video engine 10 % CPU \(max 10 %, 900 MB\), browser layers 2 % CPU \(max 2 %, 450 MB\), studio services 0\.5 % CPU \(max 0\.5 %, 80 MB\), GPU/, 'top 3 by CPU: Streamer.bot (0.25 %) is fourth');
  assert.match(sum, /GPU 31 % \(max 32 %\), NVENC 80 % \(max 80 %\), VRAM max 2300 MB, 3 NVENC sessions/);
  assert.match(sum, /frames dropped by: render lag 0\.17 % \(12 frames: the GPU or the scene was too slow\), encoder 0\.06 % on youtube-h \(4 frames: NVENC was too busy\)\./);
  q.tick({ outputs: outputs(25, { state: 'stopped' }) }, end + 31_000);
  const rep = readdirSync(path.join(dataDir, 'live', 'quality')).find((f) => f.endsWith('.report.txt'));
  assert.ok(rep, 'quality report written');
  const report = readFileSync(path.join(dataDir, 'live', 'quality', rep), 'utf8').split('\n');
  assert.match(report[2], /^Top load: video engine 10 % CPU/, 'the load line sits under the verdict');
  assert.ok(logs.some((l) => /^stream quality: .* Top load: video engine/.test(l)), 'and in the launcher log line');
  const avg = nodeMs.reduce((a, b) => a + b, 0) / nodeMs.length;
  console.log(`# load log Node cost per sample (fake host): avg ${avg.toFixed(3)} ms, max ${Math.max(...nodeMs).toFixed(3)} ms`);
});

test('e: the host not answering keeps the frames, the RPC never blocks past its timeout, and errors never throw', async () => {
  const dataDir = tmp();
  const c = { ...cfg, rpcTimeoutMs: 100 };
  let n = 0;
  const ll = createLoadLog({ dataDir, cfg: c, call: () => { n++; return new Promise(() => {}); }, rootPid: LAUNCHER });
  await ll.tick(outputs(0), T0);
  const t = performance.now();
  await ll.tick(outputs(1, { lagEvery: 1 }), T0 + 5000);
  assert.ok(performance.now() - t < 1000, 'bounded by the timeout');
  // a tick while one runs returns at once
  const slow = createLoadLog({ dataDir: tmp(), call: () => new Promise((r) => setTimeout(() => r(null), 200)), rootPid: LAUNCHER });
  const p1 = slow.tick(outputs(0), T0);
  assert.equal(await slow.tick(outputs(0), T0), null);
  await p1;
  const rows = readFileSync(ll.file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'load');
  assert.equal(rows.length, 1); assert.equal(rows[0].cpu, null);
  assert.deepEqual(rows[0].frames.render, [3, 300]);
  assert.equal(n, 1, 'the first call never answered: no second call is sent (calls never stack, D488 review)');
  assert.equal(rows[0].cost.skipped, true);
  const bad = createLoadLog({ dataDir: tmp(), call: () => { throw new Error('boom'); }, rootPid: LAUNCHER, write: { append: () => { throw new Error('disk full'); }, write: () => { throw new Error('disk full'); }, mkdir: () => {} } });
  await bad.tick(outputs(0), T0); await bad.tick(outputs(1), T0 + 5000);
  assert.equal(bad.end(T0 + 6000).samples, 1, 'the summary is still made in memory');
});

test('e: summary text: nothing dropped, unknown frames, and no samples', () => {
  const s = summarize([{ cpu: { host: 5 }, memMB: { host: 2048 }, count: { host: 1 }, gpu: {}, frames: { render: [0, 300], skip: { 'h-main': [0, 300] }, drop: {} }, cost: {} }], cfg);
  assert.equal(s.text, 'Top load: video engine 5 % CPU (max 5 %, 2 GB); frames dropped by: nothing (no frame was dropped).');
  assert.match(summaryText(summarize([], cfg)), /no load samples/);
  const n = summarize([{ cpu: null, memMB: null, count: null, gpu: { gpuPct: 10 }, frames: null, cost: {} }], cfg);
  assert.equal(n.text, 'Top load: GPU 10 % (max 10 %); frames dropped by: unknown.');
});

// ---- f: Psycho Visual Tuning off on every NVENC rung; HAGS line ----

test('f: every NVENC rung gets psychoVisual false unless its plan names it; x264 rungs get nothing', () => {
  assert.deepEqual(NVENC_DEFAULT_OPTIONS, { psychoVisual: false });
  const { params } = planFile(path.join(HOST_DIR, 'outputs', 'o1-loopback.json'));
  for (const r of params.rungs) assert.equal(r.options?.psychoVisual, false, `${r.id}: ${JSON.stringify(r.options)}`);
  const { config, wrapper } = planFile(path.join(HOST_DIR, 'outputs', 'o1-loopback.json'));
  const c = structuredClone(config);
  c.encoders[0].encoderOptions = { preset: 'p7', psychoVisual: true };
  const p2 = plan(c, wrapper.targets).params;
  assert.deepEqual(p2.rungs.find((r) => r.id === c.encoders[0].id).options, { psychoVisual: true, preset: 'p7' }, 'a plan that sets it keeps it');
  const x = structuredClone(config);
  for (const e of x.encoders) e.encoder = 'x264';
  for (const r of plan(x, wrapper.targets).params.rungs) assert.equal(r.options, undefined, 'x264 has no Psycho Visual Tuning');
});

test('f: the Settings > Stream plan with the old quality presets also sends Psycho Visual Tuning off', () => {
  const options = readOptions();
  for (const quality of ['quality', 'balanced', 'performance']) {
    const s = seedSetup({ options });
    s.video.quality = quality;
    const { config, targets } = toPlan(s, { options, recordName: 'rec.mkv', upscale: true });
    const lb = Object.fromEntries(Object.keys(targets).map((id) => [id, id === 'record' ? targets[id] : { transport: 'rtmp', port: 19352, app: 'live', stream: id }]));
    const { params } = plan(config, lb);
    for (const r of params.rungs) assert.equal(r.options.psychoVisual, false, `${quality} ${r.id}`);
  }
});

test('f: the host turns it off on the clean gameplay rung too, and reads HAGS without writing it', () => {
  const out = readFileSync(path.join(REPO, 'app', 'host', 'src', 'outputs.cpp'), 'utf8');
  assert.match(out, /obs_data_set_bool\(es, "adaptive_quantization", false\); \/\/ D488 f/);
  const stats = readFileSync(path.join(REPO, 'app', 'host', 'src', 'stats.cpp'), 'utf8');
  assert.match(stats, /RegGetValueW\(HKEY_LOCAL_MACHINE, L"SYSTEM\\\\CurrentControlSet\\\\Control\\\\GraphicsDrivers",\s*L"HwSchMode"/);
  assert.doesNotMatch(stats, /RegSetValue|RegSetKeyValue|RegCreateKey/, 'nothing in the stats module writes the registry');
});

test('f: the HAGS line says the state, that turning it off may help (untested here) and where to change it', () => {
  const on = hagsLine({ state: 'on', value: 2 });
  assert.equal(on.state, 'on');
  assert.match(on.text, /is on\. On some laptops, turning it off reduces stutter with the NVIDIA encoder; this is not yet tested on this PC\./);
  assert.match(on.text, /Windows Settings > System > Display > Graphics/);
  assert.match(on.text, /restart the PC/);
  assert.match(hagsLine({ state: 'off', value: 1 }).text, /is off/);
  assert.match(hagsLine({ state: 'unset', value: null }).text, /Windows uses its own default/);
  assert.equal(hagsLine(null).state, 'unknown');
  assert.equal(hagsLine({ state: 'weird' }).state, 'unknown');
});

test('f: the preset checks show the GPU scheduling row (always OK) and the readiness GPU item carries the line', async () => {
  const { runPresetChecks } = await import('../services/studio-ui/preset-checks.mjs');
  const { loadPlatforms } = await import('../services/outputs/validate.mjs');
  const options = readOptions();
  const s = seedSetup({ options });
  const r = await runPresetChecks(s, { options, platforms: loadPlatforms(path.join(REPO, 'data', 'platforms')), deps: { store: () => ({ get: async () => null }), reach: async () => false, tcp: async () => false, botPorts: {}, hags: async () => ({ state: 'on', value: 2 }) } });
  const row = r.computer.find((x) => x.id === 'hags');
  assert.equal(row.status, 'ok'); assert.equal(row.label, 'GPU scheduling');
  assert.match(row.text, /is on\. On some laptops/);
  const r2 = await runPresetChecks(s, { options, platforms: loadPlatforms(path.join(REPO, 'data', 'platforms')), deps: { store: () => ({ get: async () => null }), reach: async () => false, tcp: async () => false, botPorts: {} } });
  assert.match(r2.computer.find((x) => x.id === 'hags').text, /could not be read/);
  const { runReadiness, loadReadinessConfig } = await import('../services/studio-ui/readiness.mjs');
  const host = { describe: () => ({ kind: 'host' }), call: async (m) => (m === 'host.info' ? { adapter: 'NVIDIA GeForce RTX 4050 Laptop GPU', gpuPreference: { set: true, gpuPreference: 2 }, hags: { state: 'on', value: 2 } } : m === 'host.status' ? {} : m === 'outputs.status' ? { sinks: [] } : {}) };
  const rr = await runReadiness({ host, config: loadReadinessConfig(), flagOn: () => false, store: () => ({ get: async () => null }), listProcesses: async () => [], diskFree: () => 500 * 1024 ** 3, tcp: async () => false, ciPass: async () => null, clipTools: () => ({ py: 'python.exe' }), planTargets: [] });
  const gpu = rr.items.find((i) => i.id === 'gpu');
  assert.equal(gpu.status, 'pass', 'the HAGS state never changes the status');
  assert.match(gpu.message, /Running on NVIDIA .* Hardware-accelerated GPU scheduling is on\./);
});

// ---- e: shader cost tool (structure only, never the user's footage) ----

test('e: shader-cost keeps the layout and look filters, never the user\'s pictures, files or workers', async () => {
  const { structureOf, without, demoProject } = await import('../tools/shader-cost.mjs');
  const project = {
    activeScene: 's2', canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60, extra: 1 }],
    scenes: [{ id: 's1', name: 'One', layers: [] }, { id: 's2', name: 'Two', layers: [
      { id: 'cam', type: 'capture', name: 'Cam', source: { device: 'cam-1' }, placements: { h: { visible: true, x: 10, y: 20, width: 640, height: 360 } }, effects: [{ type: 'personMask' }, { type: 'blur', strength: 8 }] },
      { id: 'ov', type: 'browser', name: 'Overlay', source: { overlay: 'alerts' }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } } },
      { id: 'pic', type: 'image', name: 'Pic', source: { file: { base: 'profile', rel: 'face.png' } }, placements: { h: { visible: true, x: 0, y: 0, width: 100, height: 100 } }, effects: [{ type: 'imageMask', file: { base: 'media', rel: 'm.png' } }, { type: 'lut', file: { base: 'luts', rel: 'warm.cube' }, amount: 1 }, { type: 'lut', file: { base: 'userluts', rel: 'mine.cube' }, amount: 1 }] },
      { id: 'dup', type: 'duplicate', name: 'Dup', source: { layer: 'cam' }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } }, effects: [{ type: 'blur', strength: 70 }] },
      { id: 'txt', type: 'text', name: 'T', source: { text: 'Hi', size: 40 }, placements: { h: { visible: true, x: 0, y: 0, width: 200, height: 50 } } },
    ] }],
  };
  const { doc, dropped, types } = structureOf(project);
  const L = Object.fromEntries(doc.scenes[0].layers.map((l) => [l.id, l]));
  assert.equal(doc.activeScene, 's2');
  assert.deepEqual(doc.canvases, [{ id: 'h', width: 1920, height: 1080, fps: 60 }]);
  for (const id of ['cam', 'ov', 'pic']) { assert.equal(L[id].type, 'color'); assert.deepEqual(L[id].source, { color: '#7f7f7f' }); }
  assert.deepEqual(L.cam.placements, project.scenes[1].layers[0].placements);
  assert.deepEqual(L.dup.source, { layer: 'cam' });
  assert.deepEqual(L.pic.effects, [{ type: 'lut', file: { base: 'luts', rel: 'warm.cube' }, amount: 1 }]);
  assert.deepEqual(dropped.map((d) => `${d.layer}:${d.type}`), ['cam:personMask', 'pic:imageMask', 'pic:lut']);
  assert.deepEqual(types, ['blur', 'lut']);
  assert.deepEqual([doc.devices, doc.overlays, doc.outputs, doc.audio.sources], [[], [], [], []]);
  assert.doesNotMatch(JSON.stringify(doc), /profile|face\.png|cam-1|alerts|userluts/);
  const off = without(doc, '*');
  assert.ok(off.scenes[0].layers.every((l) => !l.effects));
  assert.deepEqual(without(doc, ['blur']).scenes[0].layers.find((l) => l.id === 'pic').effects.length, 1);
  assert.equal(without(doc, ['blur']).scenes[0].layers.find((l) => l.id === 'dup').effects, undefined);
  assert.ok(doc.scenes[0].layers.find((l) => l.id === 'dup').effects, 'the original doc is not changed');
  // the demo is valid for the project schema
  const { validateOrThrow } = await import('../app/host/lib/project.mjs');
  validateOrThrow(structureOf(demoProject()).doc);
  validateOrThrow(doc);
});

// ---- D488 review fixes ----

test('review: a call that answers late is waited for before the next one; then sampling goes on', async () => {
  let n = 0; let release;
  const ll = createLoadLog({ dataDir: tmp(), cfg: { ...cfg, rpcTimeoutMs: 50 }, rootPid: LAUNCHER,
    call: () => { n++; if (n === 2) return new Promise((r) => { release = () => r({ cpus: 1, processes: [] }); }); return Promise.resolve({ cpus: 1, processes: [] }); } });
  await ll.tick(outputs(0), T0); // call 1
  await ll.tick(outputs(1), T0 + 5000); // call 2 hangs past the 50 ms wait
  await ll.tick(outputs(2), T0 + 10_000); // skipped
  assert.equal(n, 2);
  release(); await new Promise((r) => setImmediate(r));
  await ll.tick(outputs(3), T0 + 15_000); // call 3
  assert.equal(n, 3);
});

test('review: quality and load files older than keepDays are removed when a new timeline or load log starts', async () => {
  const { pruneQuality } = await import('../services/studio-ui/stream-quality.mjs');
  assert.equal(loadStreamQuality().keepDays, 60);
  const { writeFileSync, utimesSync, mkdirSync } = await import('node:fs');
  const dataDir = tmp(); const dir = path.join(dataDir, 'live', 'quality'); mkdirSync(dir, { recursive: true });
  const old = ['2026-01-01T10-00-00-000Z.jsonl', '2026-01-01T10-00-00-000Z.report.txt', '2026-01-01T10-00-05-000Z.load.jsonl', '2026-01-01T10-00-05-000Z.load.txt'];
  const keep = ['2026-12-01T10-00-00-000Z.jsonl', '2026-12-01T10-00-05-000Z.load.json', 'notes.txt'];
  for (const f of [...old, ...keep]) writeFileSync(path.join(dir, f), 'x');
  const oldT = new Date(T0 - 61 * 86_400_000);
  for (const f of [...old, 'notes.txt']) utimesSync(path.join(dir, f), oldT, oldT);
  assert.equal(pruneQuality(path.join(dataDir, 'nope'), 60, T0), 0, 'a missing folder is fine');
  const logs = [];
  const ll = createLoadLog({ dataDir, call: () => Promise.resolve({ cpus: 1, processes: [] }), rootPid: LAUNCHER, log: (l) => logs.push(l) });
  await ll.tick(outputs(0), T0);
  const left = readdirSync(dir);
  for (const f of old) assert.ok(!left.includes(f), `${f} removed`);
  for (const f of keep) assert.ok(left.includes(f), `${f} kept (new, or not a quality file)`);
  assert.ok(logs.some((l) => /removed 4 file\(s\) older than 60 days/.test(l)));
  // the quality timeline prunes too
  writeFileSync(path.join(dir, old[0]), 'x'); utimesSync(path.join(dir, old[0]), oldT, oldT);
  const q = createStreamQuality({ dataDir, cfg: loadStreamQuality(), now: () => T0 });
  q.tick({ outputs: outputs(0) }, T0);
  assert.ok(!readdirSync(dir).includes(old[0]));
});

test('review: the x264 fallback drops NVENC-only options in the host instead of refusing the plan', () => {
  const out = readFileSync(path.join(REPO, 'app', 'host', 'src', 'outputs.cpp'), 'utf8');
  assert.match(out, /bool nv = is_nvenc\(r->encoder_id\) \|\| fell_back;/);
  assert.match(out, /x264 fallback ignores the NVENC options/);
  const stats = readFileSync(path.join(REPO, 'app', 'host', 'src', 'stats.cpp'), 'utf8');
  const gpuFn = stats.slice(stats.indexOf('json::Value gpu()'), stats.indexOf('int encoder_sessions()'));
  assert.doesNotMatch(gpuFn, /g_nvml\.|GetUtilization|g_nvml_m/, 'gpu() reads the cache only');
  const shader = readFileSync(path.join(REPO, 'tools', 'shader-cost.mjs'), 'utf8');
  assert.match(shader, /const live = onAir\(\); \/\/ checked again before every run/);
});
