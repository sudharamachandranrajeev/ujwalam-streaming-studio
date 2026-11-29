// SPDX-License-Identifier: GPL-3.0-or-later
// Character voice DSP (R1 phase 6c, D458): builds app/host/tools/voice_bench.cpp with cl (VS Build Tools, found like
// app/host/tools/build.mjs; skipped when absent) and checks latency, CPU, level, pitch and switch clicks on a synthetic
// voice. No recordings. UJWALAM_VOICE_WAV_DIR=<dir> also writes 3 s WAV demos there (never committed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(REPO, 'app', 'host', 'tools', 'voice_bench.cpp');
const JSONCPP = path.join(REPO, 'app', 'host', 'src', 'json.cpp');
const VOICES = path.join(REPO, 'data', 'games', 'codm', 'voices.json');

function vcvars() {
  const pf86 = process.env['ProgramFiles(x86)'];
  const vswhere = pf86 && path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!vswhere || !existsSync(vswhere)) return null;
  const r = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true });
  const dir = r.stdout?.trim().split(/\r?\n/)[0];
  const bat = dir && path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  return bat && existsSync(bat) ? bat : null;
}

function build() {
  const bat = process.platform === 'win32' ? vcvars() : null;
  if (!bat) return null;
  const out = path.join(os.tmpdir(), 'ujwalam-voice-bench');
  mkdirSync(out, { recursive: true });
  const exe = path.join(out, 'voice_bench.exe');
  const cmd = `call "${bat}" >nul && cl /nologo /O2 /EHsc /std:c++17 /fp:fast /Fo"${out}\\\\" /Fe"${exe}" "${SRC}" "${JSONCPP}" >"${path.join(out, 'cl.log')}"`;
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { windowsHide: true, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 180_000 });
  if (r.status !== 0) throw new Error('voice_bench build failed: ' + readFileSync(path.join(out, 'cl.log'), 'utf8').slice(-2000));
  return exe;
}

const exe = build();
const skip = exe ? false : 'cl (VS Build Tools) not found';
let res = null;
function run() {
  if (res) return res;
  const wav = process.env.UJWALAM_VOICE_WAV_DIR;
  if (wav) mkdirSync(wav, { recursive: true });
  const r = spawnSync(exe, wav ? [VOICES, wav] : [VOICES], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  res = JSON.parse(r.stdout);
  return res;
}

test('every character: latency under 30 ms (mean and most), measured onset delay too', { skip }, () => {
  for (const c of run().characters) {
    assert.ok(c.latencyMsMax <= 30, `${c.id} max ${c.latencyMsMax}`);
    assert.ok(c.latencyMsMean <= 15, `${c.id} mean ${c.latencyMsMean}`);
    assert.ok(c.onsetDelayMs >= 0 && c.onsetDelayMs <= 30, `${c.id} onset ${c.onsetDelayMs}`);
  }
});

test('every character: CPU per 10 ms block is small (under 5 % of one core)', { skip }, () => {
  for (const c of run().characters) assert.ok(c.cpuPercentOneCore < 5, `${c.id} ${c.cpuPercentOneCore}%`);
});

test('every character: output stays under its ceiling, no NaN', { skip }, () => {
  for (const c of run().characters) {
    assert.equal(c.finite, true, c.id);
    assert.ok(c.peakDbfs <= c.ceilingDbfs + 0.01, `${c.id} peak ${c.peakDbfs}`);
    assert.ok(c.peakDbfs > -30, `${c.id} is nearly silent (${c.peakDbfs})`);
  }
});

test('pitch shift lands within 25 cents of the asked pitch', { skip }, () => {
  for (const p of run().pitch) assert.ok(Math.abs(p.errorCents) <= 25, `${p.semitones} st: ${p.gotHz} Hz vs ${p.wantHz} (${p.errorCents} c)`);
});

test('filter order: the voice lands after suppression/gate/EQ and before compressor/duck/limiter; nothing else moves', { skip }, () => {
  const o = run().order;
  assert.equal(o.ok, o.cases);
});

test('stereo mic: each channel keeps its own chain; after Off the audio passes untouched', { skip }, () => {
  const st = run().stereo;
  assert.equal(st.idleAfterOff, true);
  assert.equal(st.untouchedErr, 0);
  assert.ok(st.lrDiffWhileOn > 0.05);
});

test('NaN or infinity in: silence for that sample, state cleared, finite after', { skip }, () => {
  const n = run().nonFinite;
  assert.equal(n.badOut, 0);
  assert.equal(n.finiteAfter, n.characters);
});

test('silence after speech costs no more than speech (denormals flushed)', { skip }, () => {
  const s = run().silence;
  assert.ok(s.silenceUsAvg <= Math.max(3 * s.speechUsAvg, 20), JSON.stringify(s));
  assert.ok(s.silenceUsMax < 2000, JSON.stringify(s));
});

test('switching characters every 250 ms makes no click (crossfade)', { skip }, () => {
  const s = run().switch;
  assert.ok(s.switches >= 6);
  assert.ok(s.ratio <= 1.5, `worst step ${s.worstStep} vs steady ${s.steadyStep}`);
});
