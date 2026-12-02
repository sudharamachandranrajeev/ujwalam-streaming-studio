#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Smooth-stream check (release 1.0 phase 1, D454). Measures what a real scene and a real stream setup cost the laptop,
// with loopback outputs only (no real platform can be reached: the host runs without --allow-live, every stream target
// is a 127.0.0.1 RTMP listener, the recordings go to local files).
//
//   node tools/soak/smooth-check.mjs --setup <stream-setup.json> --project <project.json> [--minutes 10] [--label x]
//        [--merge-looks] [--devices] [--multipass disabled|qres] [--preset p1..p7] [--work-dir DIR] [--out result.json] [--wait]
//
// --setup: a Settings > Stream file (its plan is made with toPlan, as at Go live). --project: a copy of a real project
// (keep it in a scratch folder: it holds private names; it is never written by this tool, the run uses its own copy).
// --devices: the host opens the project's real devices (capture card, facecam, mic); only on the user's go, outputs
// stay loopback.
// --merge-looks: the project copy gets "Merge look copies into one scene" (services/project/look-merge.mjs) first.
// Nothing scripted happens during the run (no chat, effects or scene switches): it measures the steady cost.
// Result (JSON, no paths): render-lagged and encode-skipped frames as counts and % (host.status render totals and each
// sink's encoder totals from outputs.status), overlay browser processes and their memory, GPU load, and ffprobe of
// every received stream and recording (size, fps). Exit 0 when lagged < 1 % and every encoder skipped < 1 %.
// Every process runs BelowNormal; refuses to start while Meld Studio, an installed Ujwalam or a clip job runs.
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { probe } from '../../app/host/lib/ffprobe.mjs';
import { toPlan } from '../../services/studio-ui/stream-setup.mjs';
import { loadProject } from '../../services/project/store.mjs';
import { mergeLookCopies } from '../../services/project/look-merge.mjs';
import { busyProcesses } from './live-soak.mjs';
import { filesUnder, gpu, preflight, setBelow, startStack, summariseProbe, treeOf } from './stack.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[smooth +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (['merge-looks', 'wait', 'devices'].includes(k)) o[k] = true; else o[k] = argv[++i];
  }
  if (!o.setup || !o.project) throw new Error('--setup and --project are needed');
  const minutes = Number(o.minutes ?? 10);
  if (!(minutes >= 0.5 && minutes <= 600)) throw new Error('--minutes must be 0.5..600');
  if (o.multipass !== undefined && !['disabled', 'qres', 'fullres'].includes(o.multipass)) throw new Error('--multipass must be disabled, qres or fullres');
  if (o.preset !== undefined && !/^p[1-7]$/.test(o.preset)) throw new Error('--preset must be p1..p7');
  return { multipass: o.multipass ?? null, preset: o.preset ?? null, setup: path.resolve(o.setup), project: path.resolve(o.project), minutes, label: o.label ?? 'run', mergeLooks: !!o['merge-looks'], wait: !!o.wait, devices: !!o.devices,
    workDir: o['work-dir'] ? path.resolve(o['work-dir']) : null, out: o.out ? path.resolve(o.out) : null };
}

/** Percent with 2 decimals; null without a total. */
export const pct = (n, total) => (total > 0 ? Math.round((n / total) * 10000) / 100 : null);

/** The live plan for a setup file (as Go live makes it), stream targets kept for loopbackPlan to replace. */
export function livePlanOf(setupFile) {
  const { $comment, ...setup } = JSON.parse(readFileSync(setupFile, 'utf8'));
  const { config, targets } = toPlan(setup, { upscale: true, recordName: 'alpha.mkv' });
  return { config, targets, policy: { retryBaseMs: 2000, retryCapMs: 30000, retryMax: 0, retryResetLiveMs: 30000 } };
}

async function browsers(hostPid) {
  const tree = await treeOf(hostPid);
  if (!tree) return null;
  const b = tree.filter((p) => /^obs-browser-page/i.test(p.name));
  return { count: b.length, privMB: Math.round(b.reduce((s, p) => s + p.privMB, 0)), wsMB: Math.round(b.reduce((s, p) => s + p.wsMB, 0)) };
}

export async function main(argv = process.argv.slice(2)) {
  let a;
  try { a = parseArgs(argv); } catch (e) { console.log(`smooth-check: ${e.message}`); return 2; }
  setBelow(process.pid);
  let busy = busyProcesses();
  if (busy.length && a.wait) {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', `Wait-Process -Id ${busy.map((b) => b.pid).join(',')} -ErrorAction SilentlyContinue`], { windowsHide: true });
    busy = busyProcesses();
  }
  if (busy.length) { log(`not starting: ${[...new Set(busy.map((b) => b.what))].join(', ')} running`); return 4; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const workDir = a.workDir ?? path.join(os.tmpdir(), 'ujwalam-smooth', `${a.label}-${stamp}`);
  const runDir = path.join(workDir, 'run');
  const coreDir = path.join(runDir, 'core');
  const hostData = path.join(runDir, 'host');
  const recvDir = path.join(workDir, 'media', 'recv');
  const recordingsDir = path.join(workDir, 'media', 'recordings');
  const feedbackDir = path.join(workDir, 'media', 'feedback');
  for (const d of [coreDir, hostData, recvDir, recordingsDir, feedbackDir]) mkdirSync(d, { recursive: true });
  const result = { label: a.label, minutes: a.minutes, devices: a.devices === true, startedAt: new Date().toISOString(), checks: [] };
  const check = (name, pass, detail) => { result.checks.push({ name, pass: !!pass, ...(detail === undefined ? {} : { detail }) }); log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); };
  if (!preflight({ log, check })) return 4;

  // the project copy of this run (merged when asked)
  const projectFile = path.join(runDir, 'project-copy.json');
  const doc = loadProject(a.project).project;
  let project = doc;
  if (a.mergeLooks) {
    const m = mergeLookCopies(doc);
    if (m.error) { log(`merge refused: ${m.error}`); return 1; }
    project = m.project;
    result.merged = { removed: m.removed.length };
  }
  writeFileSync(projectFile, JSON.stringify(project, null, 2));
  result.project = { scenes: project.scenes.length, layers: project.scenes.reduce((s, x) => s + x.layers.length, 0), browserLayers: project.scenes.reduce((s, x) => s + x.layers.filter((l) => l.type === 'browser').length, 0) };

  const live = livePlanOf(a.setup);
  // --multipass / --preset: the encoder settings of every NVENC rung for this run (the before/after measurements)
  for (const e of live.config.encoders) if (e.encoder === 'nvenc') e.encoderOptions = { ...e.encoderOptions, ...(a.multipass ? { multipass: a.multipass } : {}), ...(a.preset ? { preset: a.preset } : {}) };
  result.encoders = live.config.encoders.map((e) => ({ id: e.id, w: e.w, h: e.h, fps: e.fps, kbps: e.bitrate, options: e.encoderOptions ?? null }));
  const st = await startStack({ runDir, coreDir, hostData, recvDir, recordingsDir, feedbackDir, log, check, profile: path.join(process.cwd(), 'data', 'profile.local.json'), segmentSec: 600, segmentWrap: 0, live, projectFile, devices: a.devices === true });
  if (!st) { result.notes = ['the stack did not start']; return finish(1); }
  const { c } = st;
  result.planEncoders = st.params.encoders?.map((e) => e.id) ?? null;
  await sleep(20000); // overlays load
  result.browsersIdle = await browsers(st.host.pid);
  check('stream start accepted', await c.call('stream.start').then(() => true, (e) => { log(e.message); return false; }));
  check('recording start accepted', await c.call('record.start').then(() => true, (e) => { log(e.message); return false; }));
  await sleep(15000); // warm-up: the first seconds of a start are not the steady cost
  const s0 = await c.call('host.status'); const o0 = await c.call('outputs.status');
  const samples = [];
  const endAt = Date.now() + a.minutes * 60000;
  while (Date.now() < endAt && st.hostExit === null) {
    await sleep(10000);
    const hs = await c.call('host.status').catch(() => null);
    const g = await gpu();
    if (hs) samples.push({ t: Math.round((Date.now() - t0) / 1000), fps: hs.fps, lagged: (hs.render?.renderLagged ?? 0) - (s0.render?.renderLagged ?? 0), gpuPct: g?.gpuPct ?? null, encPct: g?.encPct ?? null, vramMB: g?.memMB ?? null, sessions: g?.sessions ?? null });
  }
  const s1 = await c.call('host.status'); const o1 = await c.call('outputs.status');
  result.browsersLive = await browsers(st.host.pid);
  const dl = (s1.render?.renderLagged ?? 0) - (s0.render?.renderLagged ?? 0);
  const dt = (s1.render?.renderTotal ?? 0) - (s0.render?.renderTotal ?? 0);
  result.render = { lagged: dl, total: dt, laggedPct: pct(dl, dt), avgFrameTimeMs: s1.render?.avgFrameTimeMs ?? null };
  result.sinks = o1.sinks.map((s) => {
    const b = o0.sinks.find((x) => x.id === s.id) ?? {};
    const sk = (s.encoderSkippedFrames ?? 0) - (b.encoderSkippedFrames ?? 0);
    const tt = (s.encoderTotalFrames ?? 0) - (b.encoderTotalFrames ?? 0);
    const dr = (s.droppedFrames ?? 0) - (b.droppedFrames ?? 0);
    return { id: s.id, state: s.state, skipped: sk, total: tt, skippedPct: pct(sk, tt), dropped: dr };
  });
  result.gpu = { gpuPctMax: Math.max(0, ...samples.map((x) => x.gpuPct ?? 0)), gpuPctAvg: Math.round(samples.reduce((s, x) => s + (x.gpuPct ?? 0), 0) / Math.max(1, samples.length)), encPctAvg: Math.round(samples.reduce((s, x) => s + (x.encPct ?? 0), 0) / Math.max(1, samples.length)), vramMBMax: Math.max(0, ...samples.map((x) => x.vramMB ?? 0)), sessionsMax: Math.max(0, ...samples.map((x) => x.sessions ?? 0)) };
  result.samples = samples;
  await c.call('stream.stop').catch(() => {});
  await c.call('record.stop').catch(() => {});
  await sleep(4000);
  await st.teardown();
  result.hostExit = st.hostExit;

  // ffprobe: every received stream and the recordings (size, fps)
  result.probes = {};
  for (const f of [...filesUnder(recvDir, /\.mkv$/), ...filesUnder(recordingsDir, /\.mkv$/)]) {
    try { result.probes[path.basename(f)] = { sizeMB: Math.round(statSync(f).size / 1048576), ...summariseProbe(probe(f)) }; } catch (e) { result.probes[path.basename(f)] = { error: String(e.message).slice(0, 80) }; }
  }
  check('render-lagged frames under 1 %', result.render.laggedPct !== null && result.render.laggedPct < 1, result.render);
  check('encode-skipped frames under 1 % on every sink', result.sinks.every((s) => s.skippedPct !== null && s.skippedPct < 1), result.sinks.map((s) => `${s.id}:${s.skippedPct}`));
  check('every probe 60 fps', Object.values(result.probes).every((p) => p.video && Math.abs(p.video.fps - 60) < 0.5), Object.fromEntries(Object.entries(result.probes).map(([k, p]) => [k, p.video ? `${p.video.w}x${p.video.h}@${p.video.fps}` : p.error])));
  return finish(result.checks.every((x) => x.pass) ? 0 : 1);

  function finish(code) {
    result.exit = code;
    const out = a.out ?? path.join(workDir, 'result.json');
    writeFileSync(out, JSON.stringify(result, null, 2));
    log(`result: ${out}`);
    return code;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
