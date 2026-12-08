// SPDX-License-Identifier: GPL-3.0-or-later
// Makes the bundled live kill-stinger sounds (data/audio/kill-sounds/) on this PC: soft, short, modern UI-style
// tones (sine bells, marimba plucks, airy noise, warm pads) with gentle attacks, quiet peaks and a light room tail.
// No samples, no download. Deterministic: same script -> same PCM. Encoded to Ogg Vorbis by ffmpeg (bit-exact flags).
//   node tools/sounds/make-kill-sounds.mjs <outDir> [ffmpegPath]
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SR = 48000;
const PEAK = 10 ** (-10 / 20); // every file peaks at -10 dBFS: quiet next to the game mix even at full stinger volume

// ---------- seeded noise ----------
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1; };
}

const buf = (sec) => new Float64Array(Math.round(sec * SR));
function mixAt(dst, src, atSec, gain = 1) {
  const o = Math.round(atSec * SR);
  for (let i = 0; i < src.length && o + i < dst.length; i++) if (o + i >= 0) dst[o + i] += src[i] * gain;
  return dst;
}

// Soft attack (sine-shaped) then exponential decay with time constant tau.
function env(n, attack, tau) {
  const e = new Float64Array(n);
  const na = Math.max(1, Math.round(attack * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const a = i < na ? Math.sin((0.5 * Math.PI * i) / na) ** 2 : 1;
    e[i] = a * Math.exp(-Math.max(0, t - attack) / tau);
  }
  return e;
}

// A pitched voice: partials [[ratio, amp, tauScale]] under one envelope; optional pitch glide (multiplier at end).
function voice(freq, sec, { attack = 0.004, tau = 0.15, partials = [[1, 1, 1]], glide = 1, detune = 0 } = {}) {
  const n = Math.round(sec * SR);
  const out = new Float64Array(n);
  for (const [ratio, amp, ts] of partials) {
    const e = env(n, attack, tau * ts);
    for (const d of detune ? [-detune, detune] : [0]) {
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const g = glide === 1 ? 1 : glide ** (i / n);
        ph += (2 * Math.PI * freq * ratio * g * (1 + d)) / SR;
        out[i] += Math.sin(ph) * amp * e[i] * (detune ? 0.5 : 1);
      }
    }
  }
  return out;
}

const bell = (f, sec, tau = 0.22) => voice(f, sec, { attack: 0.005, tau, partials: [[1, 1, 1], [2.0, 0.18, 0.5], [3.01, 0.06, 0.3]] });
const marimba = (f, sec, tau = 0.12) => voice(f, sec, { attack: 0.003, tau, partials: [[1, 1, 1], [4.0, 0.12, 0.25]] });
const pad = (f, sec, attack = 0.09, tau = 0.5) => voice(f, sec, { attack, tau, partials: [[1, 1, 1], [2, 0.12, 0.7]], detune: 0.0025 });

function lowpass(x, fc) {
  const a = 1 - Math.exp((-2 * Math.PI * fc) / SR);
  let acc = 0;
  for (let i = 0; i < x.length; i++) { acc += a * (x[i] - acc); x[i] = acc; }
  return x;
}
function highpass(x, fc) {
  const lp = lowpass(Float64Array.from(x), fc);
  for (let i = 0; i < x.length; i++) x[i] -= lp[i];
  return x;
}

// Filtered noise with a soft envelope; sweep moves the low-pass cut-off from f0 to f1.
function air(seed, sec, { attack = 0.01, tau = 0.08, f0 = 4000, f1 = 4000, hp = 1200 } = {}) {
  const r = rng(seed);
  const n = Math.round(sec * SR);
  const x = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const fc = f0 * (f1 / f0) ** (i / n);
    const a = 1 - Math.exp((-2 * Math.PI * fc) / SR);
    acc += a * (r() - acc);
    x[i] = acc;
  }
  highpass(x, hp);
  const e = env(n, attack, tau);
  for (let i = 0; i < n; i++) x[i] *= e[i];
  return x;
}

// Small room: four damped combs and two all-passes (Schroeder), mixed in low.
function room(x, wet = 0.16, tailSec = 0.5) {
  const n = x.length + Math.round(tailSec * SR);
  const dry = new Float64Array(n); dry.set(x);
  const wetBuf = new Float64Array(n);
  for (const [ms, fb] of [[29.7, 0.78], [37.1, 0.76], [41.1, 0.74], [43.7, 0.72]]) {
    const d = Math.round((ms / 1000) * SR);
    const line = new Float64Array(n);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const fbk = i >= d ? line[i - d] : 0;
      lp += 0.35 * (fbk - lp); // damping: the tail darkens
      line[i] = dry[i] + lp * fb;
      wetBuf[i] += line[i] * 0.25;
    }
  }
  let y = wetBuf;
  for (const [ms, g] of [[5.0, 0.7], [1.7, 0.7]]) {
    const d = Math.round((ms / 1000) * SR);
    const o = new Float64Array(n);
    for (let i = 0; i < n; i++) { const xd = i >= d ? y[i - d] : 0; const od = i >= d ? o[i - d] : 0; o[i] = -g * y[i] + xd + g * od; }
    y = o;
  }
  for (let i = 0; i < n; i++) dry[i] += y[i] * wet;
  return dry;
}

function finish(x) {
  // trim trailing near-silence, 25 ms fade-out, normalise the peak
  let end = x.length;
  while (end > 1 && Math.abs(x[end - 1]) < 1e-4 * 50) end--;
  const y = x.slice(0, Math.min(x.length, end + Math.round(0.02 * SR)));
  const nf = Math.min(y.length, Math.round(0.025 * SR));
  for (let i = 0; i < nf; i++) y[y.length - 1 - i] *= i / nf;
  let peak = 0;
  for (const v of y) peak = Math.max(peak, Math.abs(v));
  if (peak > 0) for (let i = 0; i < y.length; i++) y[i] *= PEAK / peak;
  return y;
}

const N = (semi) => 440 * 2 ** (semi / 12); // semitones from A4

// ---------- the 17 sounds ----------
const SOUNDS = {
  // hit: a tiny, dry tap
  'hit-01': () => lowpass(voice(1760, 0.12, { attack: 0.002, tau: 0.025, partials: [[1, 1, 1], [2.0, 0.15, 0.5]] }), 6000),
  'hit-02': () => lowpass(marimba(N(3), 0.16, 0.04), 5000),
  'hit-03': () => mixAt(voice(2349, 0.14, { attack: 0.002, tau: 0.03 }), air(3, 0.05, { attack: 0.001, tau: 0.01, f0: 9000, f1: 9000, hp: 4000 }), 0, 0.25),
  // kill: soft confirm tones
  'kill-01': () => room(mixAt(bell(N(15), 0.4, 0.14), bell(N(22), 0.4, 0.12), 0, 0.5), 0.14, 0.35),
  'kill-02': () => room(mixAt(marimba(N(19), 0.3, 0.09), marimba(N(26), 0.3, 0.1), 0.045), 0.14, 0.35),
  'kill-03': () => room(mixAt(lowpass(voice(N(14), 0.3, { attack: 0.004, tau: 0.08, glide: 1.06 }), 4000), air(7, 0.12, { attack: 0.004, tau: 0.03, f0: 7000, f1: 5000, hp: 2500 }), 0, 0.35), 0.12, 0.3),
  // multi: 2, 3, 4 rising notes (pentatonic)
  'multi-2': () => room(arp([N(12), N(19)], 0.07, 0.1), 0.16, 0.45),
  'multi-3': () => room(arp([N(12), N(16), N(19)], 0.065, 0.1), 0.16, 0.45),
  'multi-4': () => room(arp([N(12), N(16), N(19), N(24)], 0.06, 0.11), 0.18, 0.55),
  // streak: a shimmer that blooms into a soft chord
  'streak-01': () => room(mixAt(air(11, 0.5, { attack: 0.22, tau: 0.12, f0: 3000, f1: 9000, hp: 2500 }), chord([N(3), N(7), N(10), N(14)], 0.9, bell, 0.3), 0.18, 0.6), 0.2, 0.6),
  'streak-02': () => room(arp([N(7), N(10), N(14), N(17), N(22)], 0.05, 0.14), 0.2, 0.6),
  'streak-03': () => lowpass(room(chord([N(5), N(9), N(12), N(16)], 1.0, (f, s) => pad(f, s, 0.08, 0.35)), 0.2, 0.6), 7000),
  // death: low, muted and short; never a buzzer
  'death-01': () => lowpass(voice(150, 0.35, { attack: 0.006, tau: 0.09, glide: 0.55 }), 900),
  'death-02': () => lowpass(room(mixAt(marimba(N(-5), 0.4, 0.12), marimba(N(-9), 0.4, 0.14), 0.11), 0.12, 0.4), 2200),
  'death-03': () => mixAt(air(19, 0.5, { attack: 0.03, tau: 0.13, f0: 2200, f1: 350, hp: 150 }), voice(110, 0.4, { attack: 0.01, tau: 0.1, glide: 0.7 }), 0, 0.6),
  // match result
  'win-01': () => room(mixAt(arp([N(3), N(7), N(10), N(14)], 0.055, 0.25), chord([N(3), N(10), N(14)], 1.2, (f, s) => pad(f, s, 0.12, 0.45)), 0.2, 0.35), 0.22, 0.8),
  'loss-01': () => lowpass(room(mixAt(pad(N(0), 0.8, 0.05, 0.3), pad(N(-4), 0.9, 0.05, 0.35), 0.22), 0.18, 0.6), 2500),
};

function arp(freqs, step, tau) {
  const out = buf(step * freqs.length + 0.5);
  freqs.forEach((f, i) => mixAt(out, marimba(f, 0.5, tau), i * step, 1 - i * 0.06));
  return out;
}
function chord(freqs, sec, gen, tau) {
  const out = buf(sec);
  for (const f of freqs) mixAt(out, gen(f, sec, tau), 0, 1 / freqs.length);
  return out;
}

function wav(samples) {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(SR, 24);
  h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const [outDir, ffmpeg = 'ffmpeg'] = process.argv.slice(2);
if (!outDir) { console.error('usage: node tools/sounds/make-kill-sounds.mjs <outDir> [ffmpegPath]'); process.exit(2); }
mkdirSync(outDir, { recursive: true });
for (const [name, make] of Object.entries(SOUNDS)) {
  const y = finish(make());
  const w = path.join(outDir, `${name}.wav`);
  writeFileSync(w, wav(y));
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', w, '-c:a', 'libvorbis', '-q:a', '5',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', path.join(outDir, `${name}.ogg`)], { windowsHide: true });
  rmSync(w);
  console.log(`${name}.ogg ${(y.length / SR).toFixed(2)} s`);
}
