// SPDX-License-Identifier: GPL-3.0-or-later
// Transition previews (D517 L1): a short A -> B loop of two plain test cards, drawn on the CPU with the same formulas the
// engine uses, so no engine (libobs, GPU) is needed and a preview never competes with the studio's host:
//   fade                 A to B by the easing curve (app/host/src/transition_ease.cpp, Penner curves)
//   slide, swipe         obs-transitions slide/swipe shaders, cubic ease in-out (OBS easings.h)
//   wipe                 obs-transitions luma wipe shader with the real luma picture (progress, softness, invert)
//   fadeColor            obs-transitions fade-to-colour (smoothstep to the colour and back, switch point)
//   blurZoom, lightLeak, motionSwipe, glitch, heartbeat, pop: app/host/data/effects/ujw_tr_*.effect, line by line
//   cut                  A, then B
//   move                 drawn as a fade (Move glides the layers that are in both scenes; test cards have none)
// Mixing happens in linear light, as the host does (sRGB textures, linear blending). Not pixel-checked against the host:
// GPU sampling and rounding differ a little; the evidence file says so.
// Node stdlib only (zlib for PNG). Pure: renderFrames() returns RGB frames; encodePng()/decodePng() move pictures.
import { crc32, deflateSync, inflateSync } from 'node:zlib';

export const PREVIEW_FPS = 10;
export const HOLD_FRAMES = 4;
export const MAX_MOVE_FRAMES = 14;
export const SIZES = Object.freeze({ h: [240, 135], v: [108, 192] });

// ---- easing (transition_ease.cpp) ----
const inBase = (fam, t) => {
  switch (fam) {
    case 'sine': return 1 - Math.cos(t * Math.PI / 2);
    case 'quad': return t * t;
    case 'cubic': return t ** 3;
    case 'quart': return t ** 4;
    case 'quint': return t ** 5;
    case 'expo': return t <= 0 ? 0 : 2 ** (10 * t - 10);
    case 'circ': return 1 - Math.sqrt(Math.max(0, 1 - t * t));
    default: return -1;
  }
};
/** The host's ease::value: curve id -> eased t (linear for an unknown id, as a fade without a curve). */
export function ease(curve, t) {
  t = Math.min(1, Math.max(0, t));
  if (!curve || curve === 'linear') return t;
  const m = /^(in-out|in|out)-([a-z]+)$/.exec(curve);
  if (!m || inBase(m[2], 0.5) < 0) return t;
  if (t >= 1) return 1;
  const f = m[2];
  const v = m[1] === 'in' ? inBase(f, t) : m[1] === 'out' ? 1 - inBase(f, 1 - t) : t < 0.5 ? inBase(f, 2 * t) / 2 : 1 - inBase(f, 2 - 2 * t) / 2;
  return Math.min(1, Math.max(0, v));
}
/** OBS easings.h cubic_ease_in_out (slide, swipe). */
export const cubicInOut = (t) => (t < 0.5 ? 4 * t * t * t : (t - 1) * (2 * t - 2) * (2 * t - 2) + 1);
const sat = (x) => Math.min(1, Math.max(0, x));
const smoothstep = (a, b, x) => { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const bump = (x) => Math.sin(Math.PI * sat(x));
const fract = (x) => x - Math.floor(x);
const hash = (x, y) => fract(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453);

// ---- colour ----
const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const hexLin = (hex) => [1, 3, 5].map((i) => toLin(parseInt(String(hex).slice(i, i + 2), 16) / 255));

/** A picture: { w, h, px: Float32Array rgb in linear light }. */
const blank = (w, h) => ({ w, h, px: new Float32Array(w * h * 3) });
/** Bilinear sample, clamped at the edges (the shaders' linearClamp). out: a 3-float array. */
function sample(img, u, v, out) {
  const x = Math.min(img.w - 1, Math.max(0, u * img.w - 0.5)), y = Math.min(img.h - 1, Math.max(0, v * img.h - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(img.w - 1, x0 + 1), y1 = Math.min(img.h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0, p = img.px;
  const i00 = (y0 * img.w + x0) * 3, i10 = (y0 * img.w + x1) * 3, i01 = (y1 * img.w + x0) * 3, i11 = (y1 * img.w + x1) * 3;
  for (let c = 0; c < 3; c += 1) {
    const top = p[i00 + c] + (p[i10 + c] - p[i00 + c]) * fx, bot = p[i01 + c] + (p[i11 + c] - p[i01 + c]) * fx;
    out[c] = top + (bot - top) * fy;
  }
  return out;
}

// ---- the two test cards: plain shapes and a big A / B, neutral colours ----
const GLYPHS = { A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'], B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'] };
export function testCard(which, w, h) {
  const img = blank(w, h);
  const bg = hexLin(which === 'A' ? '#2b3440' : '#d9dee5'), fg = hexLin(which === 'A' ? '#e8ecf1' : '#1f2630'), mark = hexLin(which === 'A' ? '#4f6d8f' : '#9aa8b8');
  const cell = Math.max(2, Math.floor(Math.min(w, h) * 0.5 / 7)), gw = cell * 5, gh = cell * 7;
  const gx = Math.floor((w - gw) / 2), gy = Math.floor((h - gh) / 2), g = GLYPHS[which];
  const r = Math.min(w, h) * 0.32;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let c = bg;
      // A: a ring behind the letter; B: diagonal stripes
      if (which === 'A') { const d = Math.hypot(x - w / 2, y - h / 2); if (d < r && d > r * 0.8) c = mark; }
      else if (Math.floor((x + y) / Math.max(4, cell * 1.5)) % 2 === 0 && (x < w * 0.2 || x > w * 0.8)) c = mark;
      const cx = Math.floor((x - gx) / cell), cy = Math.floor((y - gy) / cell);
      if (x >= gx && y >= gy && cx < 5 && cy < 7 && g[cy][cx] === '#') c = fg;
      img.px.set(c, (y * w + x) * 3);
    }
  }
  return img;
}

// ---- PNG ----
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
/** An 8-bit RGB PNG of a linear-light picture. */
export function encodePng(img) {
  const { w, h, px } = img;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    for (let i = 0; i < w * 3; i += 1) raw[y * (w * 3 + 1) + 1 + i] = Math.round(sat(toSrgb(sat(px[y * w * 3 + i]))) * 255);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
export const MAX_LUMA_PIXELS = 4096 * 4096;
/** The first channel (0..1) of an 8-bit, non-interlaced PNG (grey, grey+alpha, RGB or RGBA): { w, h, v: Float32Array }.
 *  Throws on anything else. Only the app's own luma pictures are read with it (obs-transitions luma_wipes). */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let pos = 8, w = 0, h = 0, ct = -1;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9];
      if (data[8] !== 8 || data[12] !== 0 || ![0, 2, 4, 6].includes(ct)) throw new Error('PNG form not supported');
      if (!w || !h || w * h > MAX_LUMA_PIXELS) throw new Error('PNG too large');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  if (!bpp) throw new Error('PNG without a header');
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (w * bpp + 1) * h + 16 });
  const stride = w * bpp, out = new Float32Array(w * h);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y += 1) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let pr = 0;
      if (f === 1) pr = a; else if (f === 2) pr = b; else if (f === 3) pr = (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = (line[i] + pr) & 255;
    }
    for (let x = 0; x < w; x += 1) out[y * w + x] = cur[x * bpp] / 255;
    [prev, cur] = [cur, prev];
  }
  return { w, h, v: out };
}
function lumaAt(l, u, v) { // bilinear, clamped
  const x = Math.min(l.w - 1, Math.max(0, u * l.w - 0.5)), y = Math.min(l.h - 1, Math.max(0, v * l.h - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(l.w - 1, x0 + 1), y1 = Math.min(l.h - 1, y0 + 1), fx = x - x0, fy = y - y0;
  const top = l.v[y0 * l.w + x0] * (1 - fx) + l.v[y0 * l.w + x1] * fx, bot = l.v[y1 * l.w + x0] * (1 - fx) + l.v[y1 * l.w + x1] * fx;
  return top * (1 - fy) + bot * fy;
}

// ---- one transition frame at t (0..1, before easing) ----
const DIRS = { left: [1, 0], right: [-1, 0], up: [0, 1], down: [0, -1] }; // obs-transitions slide/swipe uv offsets
const SHADER_DIRS = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }; // studio.cpp dir_x/dir_y (where the old scene goes)
export const KINDS = Object.freeze(['cut', 'fade', 'slide', 'swipe', 'wipe', 'fadeColor', 'move', 'blurZoom', 'lightLeak', 'motionSwipe', 'glitch', 'heartbeat', 'pop']);

/** Draws one frame. spec: { type, easing?, direction?, swipeIn?, softness?, invert?, color?, pointPct? }; luma for a wipe. */
export function drawFrame(spec, A, B, t, luma = null) {
  const { w, h } = A, out = blank(w, h), o = out.px;
  const ca = [0, 0, 0], cb = [0, 0, 0], tmp = [0, 0, 0];
  const put = (i, c) => { o[i] = c[0]; o[i + 1] = c[1]; o[i + 2] = c[2]; };
  const mix = (a, b, m, dst) => { for (let c = 0; c < 3; c += 1) dst[c] = a[c] + (b[c] - a[c]) * m; return dst; };
  const type = spec.type;
  const te = ['fade', 'move', 'blurZoom', 'lightLeak', 'motionSwipe', 'glitch', 'heartbeat', 'pop'].includes(type) ? ease(spec.easing, t) : t;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const u = (x + 0.5) / w, v = (y + 0.5) / h, i = (y * w + x) * 3;
      switch (type) {
        case 'cut': put(i, sample(t < 0.5 ? A : B, u, v, ca)); break;
        case 'fade': case 'move': put(i, mix(sample(A, u, v, ca), sample(B, u, v, cb), te, tmp)); break;
        case 'slide': {
          const d = DIRS[spec.direction] ?? DIRS.left, tt = cubicInOut(t);
          const au = u + d[0] * tt, av = v + d[1] * tt, bu = u - d[0] * (1 - tt), bv = v - d[1] * (1 - tt);
          put(i, au !== sat(au) || av !== sat(av) ? sample(B, bu, bv, cb) : sample(A, au, av, ca));
          break;
        }
        case 'swipe': {
          const d = DIRS[spec.direction] ?? DIRS.left, sIn = spec.swipeIn === true, tt = cubicInOut(t);
          const k = sIn ? 1 - tt : tt, sx = (sIn ? -d[0] : d[0]) * k, sy = (sIn ? -d[1] : d[1]) * k;
          const texA = sIn ? B : A, texB = sIn ? A : B, su = u + sx, sv = v + sy;
          put(i, su !== sat(su) || sv !== sat(sv) ? sample(texB, u, v, cb) : sample(texA, su, sv, ca));
          break;
        }
        case 'wipe': {
          const soft = Math.min(1, Math.max(0, spec.softness ?? 0.03));
          let l = luma ? lumaAt(luma, u, v) : u;
          if (spec.invert === true) l = 1 - l;
          const time = (1 + soft) * t;
          sample(A, u, v, ca); sample(B, u, v, cb);
          if (l <= time - soft) put(i, cb); else if (l >= time) put(i, ca); else put(i, mix(ca, cb, (time - l) / soft, tmp));
          break;
        }
        case 'fadeColor': {
          const sp = Math.min(0.99, Math.max(0.01, (spec.pointPct ?? 50) / 100)), col = hexLin(spec.color ?? '#000000');
          const swp = t < sp ? smoothstep(0, sp, t) : 1 - smoothstep(sp, 1, t);
          put(i, mix(sample(t < sp ? A : B, u, v, ca), col, swp, tmp));
          break;
        }
        case 'blurZoom': {
          const k = bump(te) * 0.08, acc = [0, 0, 0], accB = [0, 0, 0];
          for (const [img, sc, sum] of [[A, 1 + 0.06 * te, acc], [B, 0.95 + 0.05 * te, accB]]) {
            const cx = (u - 0.5) / sc + 0.5, cy = (v - 0.5) / sc + 0.5, tx = (0.5 - cx) * k, ty = (0.5 - cy) * k;
            for (let s = 0; s < 12; s += 1) { sample(img, cx + tx * (s / 11), cy + ty * (s / 11), tmp); sum[0] += tmp[0]; sum[1] += tmp[1]; sum[2] += tmp[2]; }
          }
          put(i, mix(acc.map((c) => c / 12), accB.map((c) => c / 12), smoothstep(0.35, 0.65, te), tmp));
          break;
        }
        case 'lightLeak': {
          mix(sample(A, u, v, ca), sample(B, u, v, cb), smoothstep(0.3, 0.7, te), tmp);
          const px = u * (w / Math.max(h, 1)), along = px * 0.8 + v * 0.6, centre = -0.4 + 2.4 * te, d = (along - centre) * 2.2;
          const g = bump(te), band = Math.exp(-d * d) * g * g * 0.28, leak = [1.0 * band, 0.62 * band, 0.32 * band];
          put(i, tmp.map((c, n) => 1 - (1 - c) * (1 - leak[n])));
          break;
        }
        case 'motionSwipe': {
          const d = SHADER_DIRS[spec.direction] ?? SHADER_DIRS.left, k = bump(te) * 0.05, acc = [0, 0, 0];
          for (let s = 0; s < 10; s += 1) {
            const off = k * (s / 9 - 0.5), uu = u + d[0] * off, vv = v + d[1] * off;
            const ua = uu - d[0] * te, va = vv - d[1] * te, ub = ua + d[0], vb = va + d[1];
            const inA = ua >= 0 && ua <= 1 && va >= 0 && va <= 1;
            sample(inA ? A : B, inA ? ua : ub, inA ? va : vb, tmp);
            acc[0] += tmp[0]; acc[1] += tmp[1]; acc[2] += tmp[2];
          }
          put(i, acc.map((c) => c / 10));
          break;
        }
        case 'glitch': {
          const s = bump(te), m = smoothstep(0.45, 0.55, te), slice = Math.floor(v * 24), phase = Math.floor(sat(te) * 3.999), hh = hash(slice, phase);
          const shift = (hh > 0.7 ? (hh - 0.85) * 0.25 : 0) * s * s, uu = u + shift, split = 0.012 * s;
          const at = (q) => mix(sample(A, q, v, ca), sample(B, q, v, cb), m, [0, 0, 0]);
          const c = at(uu); c[0] = at(uu - split)[0]; c[2] = at(uu + split)[2];
          put(i, c);
          break;
        }
        case 'heartbeat': {
          const beat = (xx, a, ww) => { const dd = (xx - a) / ww; return Math.exp(-dd * dd); };
          const p = beat(te, 0.25, 0.09) + 0.7 * beat(te, 0.55, 0.09), sc = 1 + 0.035 * p;
          const cx = (u - 0.5) / sc + 0.5, cy = (v - 0.5) / sc + 0.5, tx = (0.5 - cx) * 0.03 * p, ty = (0.5 - cy) * 0.03 * p, m = smoothstep(0.4, 0.6, te);
          const acc = [0, 0, 0];
          for (let s = 0; s < 8; s += 1) { const q = mix(sample(A, cx + tx * (s / 7), cy + ty * (s / 7), ca), sample(B, cx + tx * (s / 7), cy + ty * (s / 7), cb), m, tmp); acc[0] += q[0]; acc[1] += q[1]; acc[2] += q[2]; }
          put(i, acc.map((c) => c / 8));
          break;
        }
        case 'pop': {
          const backOut = (xx) => { const c1 = 1.70158, c3 = c1 + 1, yy = xx - 1; return 1 + c3 * yy ** 3 + c1 * yy * yy; };
          const sa = 1 - 0.03 * te; sample(A, (u - 0.5) / sa + 0.5, (v - 0.5) / sa + 0.5, ca);
          const sb = 0.88 + 0.12 * backOut(sat(te)), ub = (u - 0.5) / sb + 0.5, vb = (v - 0.5) / sb + 0.5;
          const inside = ub >= 0 && ub <= 1 && vb >= 0 && vb <= 1 ? 1 : 0;
          put(i, mix(ca, sample(B, ub, vb, cb), inside * smoothstep(0, 0.35, te), tmp));
          break;
        }
        default: throw new Error(`unknown transition ${String(type).slice(0, 20)}`);
      }
    }
  }
  return out;
}

/** The loop's frame times: A held, the transition, B held. -1 = card A, 2 = card B, else t in (0, 1). */
export function timeline(type, durationMs) {
  const n = type === 'cut' ? 0 : Math.min(MAX_MOVE_FRAMES, Math.max(3, Math.round((Number(durationMs) || 500) / 1000 * PREVIEW_FPS)));
  return [...Array(HOLD_FRAMES).fill(-1), ...Array.from({ length: n }, (_, i) => (i + 1) / (n + 1)), ...Array(HOLD_FRAMES).fill(2)];
}

/** Every frame of a preview loop as PNG buffers. spec as drawFrame plus durationMs; canvas 'h' | 'v'; luma: decodePng(...) for a wipe. */
export function renderLoop(spec, { canvas = 'h', luma = null } = {}) {
  if (!KINDS.includes(spec?.type)) throw new Error('unknown transition');
  const [w, h] = SIZES[canvas] ?? SIZES.h;
  const A = testCard('A', w, h), B = testCard('B', w, h);
  return timeline(spec.type, spec.durationMs).map((t) => encodePng(t < 0 ? A : t > 1 ? B : drawFrame(spec, A, B, t, luma)));
}
