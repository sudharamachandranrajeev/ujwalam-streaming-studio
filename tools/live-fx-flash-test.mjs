// SPDX-License-Identifier: GPL-3.0-or-later
// Live FX flash test (D493): each live game effect is drawn by the real page ujwalam-live-fx in headless Chrome on its
// own manual clock (clock=manual: the test steps the page's clock, its animations and its particles, so timing is exact
// and the machine speed does not matter), each frame is captured small and fed to the flash detector
// (services/overlay-server/flash-detect.mjs, the WCAG 2.3.1 method `fx test` uses). The effects with a flash (takeover,
// hype level-up) run in every look. Fails when any run goes over 3 flashes per second. --save writes the worst run per
// effect and canvas into data/effects/flash-measurements.json (method "frames"), which the guards read.
//
//   node tools/live-fx-flash-test.mjs [--only REGEX] [--fps 30] [--json OUT] [--save] [--control] [--shots DIR]
//
// --control adds a known 5 Hz full-frame flash to each run: every run must then FAIL (proves the capture path sees a flash).
// Heavy-ish (one headless Chrome, a few minutes): run tools/live-check.mjs first, never while live.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer } from '../services/overlay-server/index.mjs';
import { loadLiveFx } from '../services/overlay-server/livefx.mjs';
import { createFlashAnalyser, DEFINITION } from '../services/overlay-server/flash-detect.mjs';
import { saveFlashMeasurement } from '../services/overlay-server/guards.mjs';
import { decodePng } from './element-flash-test.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEASUREMENTS = path.join(ROOT, 'data', 'effects', 'flash-measurements.json');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const ONLY = arg('only') ? new RegExp(arg('only')) : null;
const FPS = Number(arg('fps', 30));
const JSON_OUT = arg('json');
const SAVE = process.argv.includes('--save');
const CONTROL = process.argv.includes('--control');
const SHOTS = arg('shots'); // a folder: half-size screenshots at about 0.3 s, 0.7 s and 1.5 s of each run (look check)
const SHOT_AT = [0.3, 0.7, 1.5].map((s) => Math.round(s * FPS));
const CONTROL_JS = "(()=>{const s=document.createElement('style');s.textContent='@keyframes ctl{0%,49%{opacity:0}50%,100%{opacity:1}} .ctl{position:fixed;inset:0;background:#fff;animation:ctl 200ms infinite}';document.head.appendChild(s);const d=document.createElement('div');d.className='ctl';document.body.appendChild(d);})()";
const CHROME = process.env.UJWALAM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCRATCH = process.env.UJWALAM_SCRATCH ?? os.tmpdir();

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let n = 0;
  const wait = new Map();
  ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id && wait.has(j.id)) { const [ok, no] = wait.get(j.id); wait.delete(j.id); j.error ? no(new Error(j.error.message)) : ok(j.result); } };
  return { send: (method, params = {}) => new Promise((ok, no) => { const id = ++n; wait.set(id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); }), close: () => ws.close() };
}

/** The runs: { effect (guard name), key, look, sec, cues: [frame] } from the live-fx config and registry presets. */
export function plan(bundle) {
  const { config, presets, looks } = bundle;
  const lookOf = (id) => ({ id: id.replace(/^lfx-look-/, ''), palette: presets.get(id).params.palette });
  const params = (k) => structuredClone(presets.get(config.effects[k].preset).params);
  const runs = [];
  const add = (key, sec, cues, withLooks) => {
    for (const l of withLooks ? looks.items.map((i) => i.id) : [looks.items[0].id]) {
      runs.push({ effect: config.effects[key].guard, key, look: l, sec, cues: cues.map((c) => ({ ...c, look: lookOf(l) })) });
    }
  };
  // with the camera boxes of the built-in scenes (data/effects/guards.json camera region; V: top centre), so the hole shows
  const camera = { h: [[0.0104, 0.5639, 0.2052, 0.3463]], v: [[0.4, 0.01, 0.48, 0.23]] };
  add('takeover', 3, [{ effect: 'takeover', word: 'FRENZY', caption: params('takeover').caption, camera, params: params('takeover') }], true);
  add('replay', 5.5, [{ effect: 'replay', src: '/_ujwalam/livefx-replay/0000000000000000', backSec: 0, test: true, params: params('replay') }], false);
  add('voice', 3, [{ effect: 'voice', word: 'DOMINATION', params: params('voice') }], false);
  add('hype', 3, [{ effect: 'hype-state', value: 85, level: 1, params: params('hype') }, { effect: 'hype-level', level: 2, params: params('hype') }], true);
  add('fountain', 3.5, [{ effect: 'fountain', params: params('fountain') }], false);
  add('arcs', 1.5, [{ effect: 'arcs', params: params('arcs') }], false);
  // Wave 3a (D504)
  add('kill-slam', 2.2, [{ effect: 'kill-slam', word: 'DOUBLE KILL', points: 200, params: params('kill-slam') }], false);
  add('spark-hit', 1.4, [{ effect: 'spark-hit', points: 100, params: params('spark-hit') }], false);
  add('medal-mirror', 2.6, [{ effect: 'medal-mirror', medal: 'HEADSHOT', params: params('medal-mirror') }], false);
  add('flame-meter', 2.1, [{ effect: 'flame-meter', streak: 5, shatter: false, params: params('flame-meter') }], false);
  add('streak-ring', 2.7, [{ effect: 'streak-ring', streak: 10, params: params('streak-ring') }], false);
  add('heat-glow', 2.3, [{ effect: 'heat-glow', streak: 6, level: 0.6, params: params('heat-glow') }], false);
  add('stats-chip', 1.9, [{ effect: 'stats-chip', kills: 12, deaths: 3, bestStreak: 6, params: params('stats-chip') }], false);
  add('death-scrim', 2.9, [{ effect: 'death-scrim', word: 'ELIMINATED', params: params('death-scrim') }], false);
  add('revenge-plate', 2.6, [{ effect: 'revenge-plate', label: 'REVENGE', params: params('revenge-plate') }], false);
  add('death-counter', 3.1, [{ effect: 'death-counter', deaths: 3, fCount: 2, params: params('death-counter') }, { effect: 'death-f', deaths: 3, fCount: 3 }], false);
  add('match-wipe', 3.1, [{ effect: 'match-wipe', outcome: 'win', word: 'VICTORY', params: params('match-wipe') }], false);
  add('match-summary', 5.3, [{ effect: 'match-summary', outcome: 'win', kills: 18, deaths: 4, bestStreak: 7, wins: 3, losses: 1, params: params('match-summary') }], false);
  add('mvp-crown', 3.7, [{ effect: 'mvp-crown', camera, params: params('mvp-crown') }], false);
  add('win-ribbon', 4.1, [{ effect: 'win-ribbon', wins: 3, losses: 1, results: ['W', 'L', 'W', 'W'], params: params('win-ribbon') }], false);
  add('reactive-border', 2.0, [{ effect: 'reactive-border', state: 'kill', params: params('reactive-border') }], false);
  add('ember-atmo', 2.9, [{ effect: 'ember-atmo', streak: 5, intensity: 0.5, params: params('ember-atmo') }], false);
  add('lock-victory', 2.7, [{ effect: 'lock-victory', mode: 'victory', params: params('lock-victory') }], false);
  // Waves 3b, 4, 5 (D506)
  add('kill-stinger', 1.6, [{ effect: 'kill-stinger', group: 'kill', name: 'kill-01.ogg', url: '/_ujwalam/kill-sounds/kill-01.ogg', volume: 0.45, params: params('kill-stinger') }], false);
  add('chat-predict', 4.1, [{ effect: 'chat-predict', state: 'resolved', outcome: 'win', winPct: 67, lossPct: 33, total: 12, params: params('chat-predict') }], false);
  add('bounty', 3.7, [{ effect: 'bounty', state: 'complete', kills: 5, target: 5, boosts: 4, params: params('bounty') }], false);
  add('clutch', 6.5, [{ effect: 'clutch', mode: 'snd', alive: 1, enemies: 3, params: params('clutch') }], false);
  return runs;
}

async function main() {
  if (!existsSync(CHROME)) { console.error(`live-fx-flash-test: Chrome not found (${CHROME}); set UJWALAM_CHROME`); process.exit(2); }
  mkdirSync(SCRATCH, { recursive: true });
  const tmp = mkdtempSync(path.join(SCRATCH, 'lfx-flash-'));
  const runs = plan(loadLiveFx()).filter((r) => !ONLY || ONLY.test(r.effect));
  const rootDir = arg('root') || path.join(ROOT, 'legacy');
  const server = createOverlayServer({ root: rootDir });
  const { staticPort } = await server.start();
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'prof')}`, '--window-size=1920,1920', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const results = [];
  try {
    const portFile = path.join(tmp, 'prof', 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = await cdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    // dark grey behind the transparent page, like a dark game scene: bright parts give the largest luminance change
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 48, g: 48, b: 48, a: 1 } });
    for (const run of runs) {
      for (const cv of ['h', 'v']) {
        const [w, h] = cv === 'h' ? [1920, 1080] : [1080, 1920];
        await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await page.send('Page.navigate', { url: `http://127.0.0.1:${staticPort}/overlays/ujwalam-live-fx/index.html?canvas=${cv}&clock=manual` });
        let ready = false;
        for (let i = 0; i < 60 && !ready; i++) { await sleep(100); ready = (await page.send('Runtime.evaluate', { expression: '!!window.__lfxTest && document.fonts.status === "loaded"', returnByValue: true })).result.value === true; }
        if (!ready) throw new Error('page not ready');
        if (CONTROL) await page.send('Runtime.evaluate', { expression: CONTROL_JS });
        for (const c of run.cues) await page.send('Runtime.evaluate', { expression: `window.__lfxTest.cue(${JSON.stringify(c)})` });
        const scale = 0.1;
        const an = createFlashAnalyser({ width: Math.round(w * scale), height: Math.round(h * scale), fps: FPS, def: DEFINITION });
        const frames = Math.round(run.sec * FPS);
        for (let k = 0; k < frames; k++) {
          if (k) await page.send('Runtime.evaluate', { expression: `window.__lfxTest.step(${1000 / FPS})` });
          if (CONTROL) await page.send('Runtime.evaluate', { expression: `document.getAnimations().forEach((a)=>{if(a.animationName==='ctl'){a.pause();a.currentTime=${(k * 1000) / FPS};}})` });
          const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale } });
          an.push(decodePng(Buffer.from(shot.data, 'base64')).rgb);
          if (SHOTS && SHOT_AT.includes(k)) {
            const big = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 0.5 } });
            writeFileSync(path.join(SHOTS, `${run.effect}-${run.look.replace(/^lfx-look-/, '')}-${cv}-${Math.round((k * 1000) / FPS)}ms.png`), Buffer.from(big.data, 'base64'));
          }
        }
        const busy = (await page.send('Runtime.evaluate', { expression: 'window.__lfxTest.busy()', returnByValue: true })).result.value;
        const r = an.result();
        const fps = r.peakFlashesPerSecond ?? 0;
        const res = { effect: run.effect, look: run.look, canvas: cv, flashesPerSec: fps, pass: fps <= DEFINITION.maxFlashesPerSecond, endedInRun: busy === false, record: r };
        results.push(res);
        console.log(`${res.pass ? 'PASS' : 'FAIL'}  ${run.effect} ${run.look} ${cv.toUpperCase()}  ${fps} flashes/s  general ${r.generalPeak} red ${r.redPeak}${busy ? '  (still drawing at the end)' : ''}`);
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
  const worst = Math.max(0, ...results.map((r) => r.flashesPerSec));
  if (SAVE && !CONTROL && !fail.length) {
    const date = new Date().toISOString().slice(0, 10);
    for (const effect of [...new Set(results.map((r) => r.effect))]) {
      for (const cv of ['h', 'v']) {
        const mine = results.filter((r) => r.effect === effect && r.canvas === cv);
        if (!mine.length) continue;
        const top = mine.reduce((a, b) => (b.flashesPerSec > a.flashesPerSec || (b.flashesPerSec === a.flashesPerSec && b.record.generalPeak > a.record.generalPeak) ? b : a));
        const r = top.record;
        saveFlashMeasurement(MEASUREMENTS, { effect, canvas: cv, definition: DEFINITION.id, record: {
          flashesPerSecond: r.peakFlashesPerSecond ?? 0, pass: r.pass, limit: r.limit, maxTransitionsInWindow: r.maxTransitionsInWindow,
          worstWindowStartSec: r.worstWindowStartSec ?? null, worstRegion: r.worstRegion, worstKind: r.worstKind ?? null,
          generalPeak: r.generalPeak, redPeak: r.redPeak, frames: r.frames, fps: r.fps, durationSec: r.durationSec, regions: r.regions,
          method: 'frames', input: `ujwalam-live-fx?canvas=${cv}&clock=manual look=${top.look} (worst of ${mine.length})`, date,
          definition: DEFINITION.id, tool: 'tools/live-fx-flash-test.mjs', status: 'measured' } });
      }
    }
    console.log(`live-fx-flash-test: saved to ${path.relative(ROOT, MEASUREMENTS)}`);
  }
  if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify({ definition: DEFINITION.id, fps: FPS, runs: results.length, worstFlashesPerSec: worst, failed: fail.length,
    results: results.map(({ record, ...x }) => ({ ...x, generalPeak: record.generalPeak, redPeak: record.redPeak, frames: record.frames })) }, null, 2)}\n`);
  console.log(`live-fx-flash-test: ${results.length} runs, worst ${worst} flashes/s, ${fail.length} over the limit`);
  process.exit(fail.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
