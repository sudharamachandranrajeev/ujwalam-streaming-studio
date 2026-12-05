// SPDX-License-Identifier: GPL-3.0-or-later
// Stream preset test encode (D486): a short local encode of the exact stream plan (the same rungs, encoder settings and
// audio as Start stream would use), checked with ffprobe: size, frame rate, bitrate within 15 %, keyframe interval and
// audio (AAC, 48 kHz, stereo). It runs a second, headless libobs host (app/host/lib/launch.mjs) with the generated test
// card (app/host/projects/test-card.project.json: test patterns and a tone; no device, no file, no network) at below-normal
// priority, and records each rung to a file in <dataDir>/preset-check (deleted after the check). Nothing is sent to any
// platform and the studio's own host is not touched. Run only while nothing streams or records (the routes check that).
// D486 review: it re-checks at every stage (opts.busy: a stream or recording on the studio's host) and stops when Go live
// is clicked (opts.signal): the second host is killed at once, so its encoders are free before the stream starts.
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { launchHost, stopHost } from '../../app/host/lib/launch.mjs';
import { probe } from '../../app/host/lib/ffprobe.mjs';
import { HOST_DIR, resolveConfig } from '../../app/host/lib/config.mjs';
import { plan } from '../../app/host/lib/outputs-plan.mjs';
import { toPlan } from './stream-setup.mjs';

export const TEST_CARD = path.join(HOST_DIR, 'projects', 'test-card.project.json');
export const TOLERANCE = Object.freeze({ kbps: 0.15, fps: 0.5, gopSec: 0.25 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** ffprobe result of one file against its rung and the plan's audio. Pure. -> { ok, problems: [plain text], measured } */
export function judgeFile(p, rung, audio) {
  const problems = [];
  const v = p?.streams?.find((s) => s.type === 'video');
  const a = (p?.streams ?? []).filter((s) => s.type === 'audio');
  if (!v) return { ok: false, problems: ['no video in the test file'], measured: null };
  // Frames actually written over the file's span. The FLV header rate (avgFps) is the canvas rate, so a 30 fps rung
  // on a 60 fps canvas reads 60 there (real test encode, 2026-12-05); it is only the fallback for a one-frame file.
  const fps = v.measuredFps || v.avgFps;
  const measured = { w: v.width, h: v.height, fps: Math.round(fps * 100) / 100, kbps: Math.round(v.measuredKbps), gopSec: v.gopSecMedian ?? null,
    audio: a.map((x) => ({ codec: x.codec, sampleRate: x.sampleRate, channels: x.channels })) };
  if (v.width !== rung.w || v.height !== rung.h) problems.push(`size ${v.width}x${v.height}, planned ${rung.w}x${rung.h}`);
  if (v.codec !== rung.codec) problems.push(`codec ${v.codec}, planned ${rung.codec}`);
  if (Math.abs(fps - rung.fps) > TOLERANCE.fps) problems.push(`frame rate ${measured.fps}, planned ${rung.fps}`);
  if (Math.abs(v.measuredKbps - rung.bitrate) > rung.bitrate * TOLERANCE.kbps) problems.push(`bitrate ${measured.kbps} kbps, planned ${rung.bitrate} (within 15 %)`);
  if (v.gopSecMedian == null || Math.abs(v.gopSecMedian - rung.gopSec) > TOLERANCE.gopSec) problems.push(`keyframe every ${v.gopSecMedian ?? '?'} s, planned ${rung.gopSec} s`);
  if (a.length !== 1) problems.push(`${a.length} audio tracks, planned 1`);
  else if (a[0].codec !== 'aac' || a[0].sampleRate !== audio.sampleRate || a[0].channels !== 2) problems.push(`audio ${a[0].codec} ${a[0].sampleRate} Hz ${a[0].channels} ch, planned aac ${audio.sampleRate} Hz stereo`);
  return { ok: problems.length === 0, problems, measured };
}

/**
 * Encodes every streaming rung of the setup's plan for `seconds` and judges the files.
 * -> { ran: false, why } | { ran: true, ok, rungs: [{ id, size, ok, problems, measured }] }
 * opts: { options, platforms, dataDir, seconds, signal (AbortSignal: Go live), busy () -> Promise<bool> (something
 *         streams or records on the studio's host), onEncoders (held: bool) (the second host may hold encoders),
 *         launch, stop, probeFile, cfg (tests) }
 */
export async function runPresetLoopback(setup, { options, platforms, dataDir, seconds = 10, signal, busy, onEncoders = () => {}, launch = launchHost, stop = stopHost, probeFile = probe, cfg } = {}) {
  if (!existsSync(TEST_CARD)) return { ran: false, why: 'the test card is not in this build' };
  const card = JSON.parse(readFileSync(TEST_CARD, 'utf8'));
  const cv = (id) => card.canvases.find((c) => c.id === id);
  const canvases = { H: { w: cv('H').w, h: cv('H').h }, V: { w: cv('V').w, h: cv('V').h } };
  const { config } = toPlan(setup, { options, platforms, canvases, recordName: null, upscale: true });
  const used = config.encoders.filter((e) => config.sinks.some((s) => s.encoder === e.id && setup.outputs.some((o) => o.id === s.id && o.enabled !== false)));
  if (!used.length) return { ran: false, why: 'no switched-on output to test' };
  const sinks = used.map((e, i) => ({ id: `check-${e.id}`, platform: 'local', encoder: e.id, proto: 'file', priority: i + 1 }));
  const targets = Object.fromEntries(sinks.map((s) => [s.id, { transport: 'file', name: `${s.id}.mkv` }]));
  let params;
  try { ({ params } = plan({ ...config, sinks }, targets, {})); } catch (e) { return { ran: false, why: `the plan was refused: ${String(e.message).split('\n')[0]}` }; }
  const work = path.join(dataDir, 'preset-check');
  const rec = path.join(work, 'recordings');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(rec, { recursive: true });
  let c; let h = null; let cfgUsed;
  try { cfgUsed = cfg ?? resolveConfig({ dataDir: path.join(work, 'host-data') }); } catch { return { ran: false, why: 'no libobs host found' }; }
  const STOPPED = 'stopped: a stream or recording started';
  const kill = () => { try { h?.child?.kill(); } catch { /* gone */ } };
  const onAbort = () => kill(); // Go live: the encoders go with the process, at once
  signal?.addEventListener('abort', onAbort);
  const check = async () => {
    if (signal?.aborted) throw new Error(STOPPED);
    let b = false;
    try { b = busy ? await busy() : false; } catch { b = true; }
    if (b || signal?.aborted) throw new Error(STOPPED);
  };
  try {
    await check();
    h = await launch({ cfg: cfgUsed, dataDir: path.join(work, 'host-data'), project: TEST_CARD, extraArgs: ['--headless', '--recordings', rec], env: { UJWALAM_HEADLESS: '1' }, timeoutMs: 60000 });
    try { os.setPriority(h.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keeps its priority */ }
    c = h.client;
    await check();
    await c.call('outputs.configure', params);
    await check();
    onEncoders(true);
    await c.call('outputs.start', {});
    const ids = sinks.map((s) => s.id);
    const state = async () => new Map((await c.call('outputs.status')).sinks.map((s) => [s.id, s]));
    for (let t = Date.now(); ; await sleep(250)) {
      const st = await state();
      if (ids.every((id) => st.get(id)?.state === 'live')) break;
      if (ids.some((id) => st.get(id)?.state === 'failed') || Date.now() - t > 20000) throw new Error('the test encode did not start');
      await check();
    }
    for (let t = Date.now(); Date.now() - t < seconds * 1000; await sleep(500)) await check();
    await c.call('outputs.stop', {});
    let st;
    for (let t = Date.now(); Date.now() - t < 15000; await sleep(250)) {
      st = await state();
      if (ids.every((id) => st.get(id)?.state === 'stopped')) break;
    }
    const rungs = [];
    for (const s of sinks) {
      const r = params.rungs.find((x) => x.id === params.sinks.find((y) => y.id === s.id).rung);
      const e = used.find((x) => x.id === s.encoder);
      const file = st?.get(s.id)?.path;
      let j;
      try { j = file ? judgeFile(probeFile(file), { w: r.w, h: r.h, fps: r.fps, bitrate: r.bitrate, gopSec: r.gopSec, codec: r.codec }, params.audio) : { ok: false, problems: ['no test file'], measured: null }; } catch (err) { j = { ok: false, problems: [`ffprobe: ${String(err.message).slice(0, 120)}`], measured: null }; }
      rungs.push({ id: e.id, size: `${e.w}x${e.h} at ${e.fps} fps, ${e.bitrate} kbps`, ...j });
    }
    return { ran: true, ok: rungs.every((x) => x.ok), rungs };
  } catch (e) {
    return { ran: false, why: signal?.aborted ? STOPPED : String(e?.message ?? e).split('\n')[0].slice(0, 160) };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (h && signal?.aborted) { kill(); try { await Promise.race([h.exit, sleep(10000)]); } catch { /* gone */ } }
    else if (h) { try { await stop(h); } catch { /* gone */ } }
    onEncoders(false);
    try { rmSync(rec, { recursive: true, force: true }); } catch { /* a killed host may hold a file a moment longer */ } // the media is not kept
  }
}

/** The page row for a loopback answer. */
export function loopbackRow(r) {
  const base = { id: 'loopback', label: 'Test encode on this computer' };
  if (!r?.ran) return { ...base, status: 'warning', word: 'Warning', text: `Not run: ${r?.why ?? 'no answer'}.` };
  if (r.ok) return { ...base, status: 'ok', word: 'OK', text: `A short local test of every stream (${r.rungs.map((x) => x.size).join('; ')}) matched the plan: size, frame rate, bitrate, keyframes and audio.` };
  return { ...base, status: 'problem', word: 'Problem', text: r.rungs.filter((x) => !x.ok).map((x) => `${x.size}: ${x.problems.join(', ')}.`).join(' ') };
}
