// SPDX-License-Identifier: GPL-3.0-or-later
// Element flash test (E3, D463): every element preset is drawn by the real element page in headless Chrome, its
// animations are stepped frame by frame (Web Animations API seek, so timing is exact and the machine speed does not
// matter), each frame is captured small and fed to the flash detector (services/overlay-server/flash-detect.mjs, the
// WCAG 2.3.1 method the effects `fx test` uses). Fails when any preset goes over 3 flashes per second.
//
//   node tools/element-flash-test.mjs [--only REGEX] [--sec 4] [--fps 30] [--json OUT] [--control]
//
// --control adds a known 5 Hz full-frame white flash to each page: every run must then FAIL (proves the detector sees
// a flash through this capture path).
//
// Heavy-ish (one headless Chrome, about two minutes): run tools/live-check.mjs first, never while live. Fixture handles
// and counts only. Chrome runs headless with a hidden console and a temporary profile under the scratch folder.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { inflateSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer } from '../services/overlay-server/index.mjs';
import { DEFAULT_PLACEMENT, loadCatalogue } from '../services/elements/index.mjs';
import { createFlashAnalyser, DEFINITION } from '../services/overlay-server/flash-detect.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const ONLY = arg('only') ? new RegExp(arg('only')) : null;
const SEC = Number(arg('sec', 4));
const FPS = Number(arg('fps', 30));
const JSON_OUT = arg('json');
const CONTROL = process.argv.includes('--control');
const CONTROL_JS = "(()=>{const s=document.createElement('style');s.textContent='@keyframes ctl{0%,49%{opacity:0}50%,100%{opacity:1}} .ctl{position:fixed;inset:0;background:#fff;animation:ctl 200ms infinite}';document.head.appendChild(s);const d=document.createElement('div');d.className='ctl';document.body.appendChild(d);})()";
const CHROME = process.env.UJWALAM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCRATCH = process.env.UJWALAM_SCRATCH ?? os.tmpdir();

/** Minimal PNG decoder (8-bit RGB or RGBA, no interlace: what Chrome's screenshots are) -> RGB bytes. */
export function decodePng(buf) {
  let p = 8, w = 0, h = 0, type = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), name = buf.toString('latin1', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (name === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); type = data[9]; if (data[8] !== 8 || data[12] !== 0) throw new Error('png: unsupported'); }
    else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') break;
    p += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!bpp) throw new Error('png: colour type');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp, out = Buffer.alloc(w * h * 3), prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    raw.copy(cur, 0, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = cur[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) for (let k = 0; k < 3; k++) out[(y * w + x) * 3 + k] = cur[x * bpp + k];
    cur.copy(prev);
  }
  return { w, h, rgb: out };
}

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let n = 0;
  const wait = new Map();
  ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id && wait.has(j.id)) { const [ok, no] = wait.get(j.id); wait.delete(j.id); j.error ? no(new Error(j.error.message)) : ok(j.result); } };
  return { send: (method, params = {}) => new Promise((ok, no) => { const id = ++n; wait.set(id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); }), close: () => ws.close() };
}

async function main() {
  if (!existsSync(CHROME)) { console.error(`element-flash-test: Chrome not found (${CHROME}); set UJWALAM_CHROME`); process.exit(2); }
  mkdirSync(SCRATCH, { recursive: true });
  const tmp = mkdtempSync(path.join(SCRATCH, 'el-flash-'));
  const imgDir = path.join(tmp, 'images');
  mkdirSync(imgDir);
  writeFileSync(path.join(imgDir, 'fixture.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const cat = loadCatalogue();
  let current = [];
  const server = createOverlayServer({ root: path.join(ROOT, 'legacy'), flags: { isOn: () => true }, elements: { catalogue: cat, instances: () => ({ version: 1, elements: current }), handles: () => ({ twitch: 'fixture_twitch', youtube: '@fixture-youtube', kick: 'fixture_kick', discord: 'fixture' }), images: () => new Set(['fixture.png']), imagesDir: imgDir, nowPlaying: () => 'Fixture Song' } });
  const { staticPort } = await server.start();
  for (const [platform, counter, value] of [['twitch', 'followers', 339], ['youtube', 'subscribers', 1200], ['kick', 'followers', 42]]) server.counters.onEvent({ kind: 'system.counter', platform, counter, value });
  server.elementEvents.onEvent({ kind: 'system.livestate', live: true });
  server.elementEvents.onEvent({ kind: 'alert.follow', platform: 'twitch', user: { displayName: 'ViewerOne' } });
  server.elementEvents.onEvent({ kind: 'alert.sub', platform: 'youtube', tier: '1000', user: { displayName: 'ViewerTwo' } });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'prof')}`, '--window-size=1920,1920', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const results = [];
  let worst = 0;
  try {
    const portFile = path.join(tmp, 'prof', 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = await cdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    // dark grey behind the transparent page, like a dark game scene: bright element parts give the largest luminance change
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 48, g: 48, b: 48, a: 1 } });
    for (const p of cat.presets.values()) {
      if (ONLY && !ONLY.test(p.id)) continue;
      const fn = cat.functions.get(p.function);
      for (const cv of ['H', 'V']) {
        if (!DEFAULT_PLACEMENT[p.function]) continue;
        const [w, h] = cv === 'H' ? [1920, 1080] : [1080, 1920];
        const overrides = p.function === 'element-image-badge' ? { image: 'fixture.png' } : ('showEverySec' in (fn?.params?.defaults ?? {}) ? { showEverySec: 0 } : {});
        current = [{ id: 'el-flash001', function: p.function, preset: p.id, canvases: [cv], placements: { [cv]: { ...DEFAULT_PLACEMENT[p.function][cv], x: 0.5, y: 0.5, anchor: 'c' } }, overrides }];
        await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await page.send('Page.navigate', { url: `http://127.0.0.1:${staticPort}/overlays/ujwalam-elements/index.html?canvas=${cv.toLowerCase()}` });
        // wait for the element and its entrance to finish (entrance < 600 ms)
        let ready = false;
        for (let i = 0; i < 60 && !ready; i++) { await sleep(100); ready = (await page.send('Runtime.evaluate', { expression: "!!document.querySelector('.is-in')", returnByValue: true })).result.value === true; }
        await sleep(800);
        if (CONTROL) await page.send('Runtime.evaluate', { expression: CONTROL_JS });
        const scale = 0.1;
        const an = createFlashAnalyser({ width: Math.round(w * scale), height: Math.round(h * scale), fps: FPS, def: DEFINITION });
        const frames = Math.round(SEC * FPS);
        for (let k = 0; k < frames; k++) {
          const t = (k * 1000) / FPS;
          await page.send('Runtime.evaluate', { expression: `document.getAnimations().forEach((a)=>{a.pause();a.currentTime=${t};})` });
          const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale } });
          const img = decodePng(Buffer.from(shot.data, 'base64'));
          if (img.w !== an.frameBytes / 3 / Math.round(h * scale)) throw new Error(`frame size ${img.w}x${img.h}`);
          an.push(img.rgb);
          if (process.env.EL_FLASH_DEBUG && k < 8) { let s = 0; for (const v of img.rgb) s += v; console.log('frame', k, img.w, img.h, (s / img.rgb.length).toFixed(1)); }
        }
        const r = an.result();
        const fps = r.peakFlashesPerSecond ?? 0;
        worst = Math.max(worst, fps);
        const anims = (await page.send('Runtime.evaluate', { expression: 'document.getAnimations().length', returnByValue: true })).result.value;
        results.push({ preset: p.id, canvas: cv, flashesPerSec: fps, animations: anims, pass: fps <= DEFINITION.maxFlashesPerSecond });
        console.log(`${fps <= DEFINITION.maxFlashesPerSecond ? 'PASS' : 'FAIL'}  ${p.id} ${cv}  ${fps} flashes/s  (${anims} animations)`);
      }
    }
    page.close();
  } finally {
    chrome.kill();
    await server.stop();
    await sleep(500);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* Chrome may hold the profile a moment longer */ }
  }
  const fail = results.filter((r) => !r.pass);
  const summary = { definition: DEFINITION.id, sec: SEC, fps: FPS, presets: results.length, worstFlashesPerSec: worst, failed: fail.length, results };
  if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`element-flash-test: ${results.length} runs, worst ${worst} flashes/s, ${fail.length} over the limit`);
  process.exit(fail.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
