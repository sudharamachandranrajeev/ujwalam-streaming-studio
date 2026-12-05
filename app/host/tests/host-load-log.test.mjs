// SPDX-License-Identifier: GPL-3.0-or-later
// D488 e, f against a real host process (headless, no output, no device):
//   - host.processes {names}: the matching processes from one snapshot, with CPU time, start time, parent and memory,
//     plus the NVML numbers; the host itself is found with its own pid; bad names are refused;
//   - its own cost (tookUs, measured in the host) and the RPC round trip over 50 calls (the load log's cost per sample);
//   - host.info hags: the Windows GPU scheduling state, read only.
// Needs the built host and the OBS runtime.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
let h;

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'data-')), extraArgs: ['--headless'] });
});
after(async () => { if (h) await stopHost(h); });

async function rpcErr(method, params) {
  try { await h.client.call(method, params); } catch (e) { return e; }
  assert.fail(`${method} should have been refused`);
}

test('host.processes: finds the host itself and this Node process, with times, parents, memory and the GPU numbers', async () => {
  const node = path.basename(process.execPath).toLowerCase();
  const r = await h.client.call('host.processes', { names: ['ujwalam-host.exe', node, 'no-such-program.exe'] });
  assert.ok(Number.isInteger(r.cpus) && r.cpus >= 1);
  assert.ok(Number.isFinite(r.tookUs) && r.tookUs >= 0);
  const me = r.processes.find((p) => p.pid === h.child.pid);
  assert.ok(me, 'the host is listed');
  assert.equal(me.name, 'ujwalam-host.exe');
  assert.equal(me.ppid, process.pid, 'its parent is this test');
  assert.ok(me.cpuMs >= 0 && me.startMs > 0 && me.wsMB > 0 && me.privateMB > 0, JSON.stringify(me));
  const self = r.processes.find((p) => p.pid === process.pid);
  assert.ok(self && self.name === node, 'this Node process is listed too');
  assert.ok(r.processes.every((p) => p.name !== 'no-such-program.exe'));
  assert.ok(r.processes.every((p) => ['ujwalam-host.exe', node].includes(p.name)), 'only the names asked for');
  assert.equal(typeof r.gpu, 'object');
  if (r.gpu.available !== false && Number.isFinite(r.gpu.gpuPct)) assert.ok(r.gpu.gpuPct >= 0 && r.gpu.gpuPct <= 100);
  // CPU time grows
  const t0 = me.cpuMs;
  await new Promise((res) => setTimeout(res, 1500));
  const me2 = (await h.client.call('host.processes', { names: ['ujwalam-host.exe'] })).processes.find((p) => p.pid === h.child.pid);
  assert.ok(me2.cpuMs >= t0 && me2.startMs === me.startMs);
});

test('host.processes refuses bad names', async () => {
  for (const names of [[], ['UPPER.EXE'], ['x'.repeat(65)], [42], Array.from({ length: 33 }, (_, i) => `p${i}.exe`), ['tab\there.exe']]) {
    assert.equal((await rpcErr('host.processes', { names })).code, -32602, JSON.stringify(names).slice(0, 80));
  }
  assert.equal((await rpcErr('host.processes', {})).code, -32602);
  assert.equal((await rpcErr('host.processes', { names: ['a.exe'], extra: 1 })).code, -32602);
});

test('the load log\'s cost: 50 samples with the full list of names', async () => {
  const names = ['ujwalam-host.exe', 'ujwalam-studio.exe', 'node.exe', 'obs-browser-page.exe', 'python.exe', 'pythonw.exe', 'streamer.bot.exe', 'speaker.bot.exe'];
  const took = []; const rtt = [];
  for (let i = 0; i < 50; i++) {
    const t = performance.now();
    const r = await h.client.call('host.processes', { names });
    rtt.push(performance.now() - t);
    took.push(r.tookUs);
  }
  const s = (a) => { const v = [...a].sort((x, y) => x - y); return { avg: v.reduce((x, y) => x + y, 0) / v.length, p95: v[Math.floor(v.length * 0.95)], max: v.at(-1) }; };
  const T = s(took); const R = s(rtt);
  console.log(`# host.processes cost: in the host avg ${(T.avg / 1000).toFixed(2)} ms, p95 ${(T.p95 / 1000).toFixed(2)} ms, max ${(T.max / 1000).toFixed(2)} ms; round trip avg ${R.avg.toFixed(2)} ms, p95 ${R.p95.toFixed(2)} ms, max ${R.max.toFixed(2)} ms`);
  assert.ok(T.p95 < 100_000, 'under 100 ms in the host at p95 (once every 5 s, on the RPC thread)');
});

test('host.info reports the GPU scheduling state, read only', async () => {
  const i = await h.client.call('host.info');
  assert.ok(['on', 'off', 'unset', 'unknown'].includes(i.hags?.state), JSON.stringify(i.hags));
  if (i.hags.state === 'on') assert.equal(i.hags.value, 2);
  if (i.hags.state === 'off') assert.equal(i.hags.value, 1);
  console.log(`# HAGS on this PC: ${i.hags.state} (HwSchMode ${i.hags.value ?? 'not set'})`);
});
