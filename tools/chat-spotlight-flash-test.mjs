// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Spotlight flash test (D507): renders all 6 presets on both H and V canvases in headless Chrome
// on a manual clock (clock=manual), captures frames at 30 fps, and feeds them to services/overlay-server/flash-detect.mjs
// (WCAG 2.3.1 general + red flash thresholds, <= 3 flashes/s).
//
//   node tools/chat-spotlight-flash-test.mjs [--only REGEX] [--fps 30] [--root DIR] [--save] [--json OUT]
//
// --save writes the worst run per canvas into data/effects/flash-measurements.json under "chat-spotlight".
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer, loadChatSpotlightConfig } from '../services/overlay-server/index.mjs';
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
const CHROME = process.env.UJWALAM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCRATCH = process.env.UJWALAM_SCRATCH ?? os.tmpdir();

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let n = 0;
  const wait = new Map();
  ws.onmessage = (m) => {
    const j = JSON.parse(m.data);
    if (j.id && wait.has(j.id)) {
      const [ok, no] = wait.get(j.id);
      wait.delete(j.id);
      j.error ? no(new Error(j.error.message)) : ok(j.result);
    }
  };
  return {
    send: (method, params = {}) => new Promise((ok, no) => {
      const id = ++n;
      wait.set(id, [ok, no]);
      ws.send(JSON.stringify({ id, method, params }));
    }),
    close: () => ws.close(),
  };
}

export function plan(cfg = loadChatSpotlightConfig()) {
  const samples = {
    'cs-neural-shard': { platform: 'twitch', user: 'ViewerOne', role: 'subscriber', text: 'What loadout and attachments are you running on that rifle?', keyword: 'LOADOUT', rarity: 'epic' },
    'cs-tactical-comms': { platform: 'youtube', user: 'ViewerTwo', role: 'moderator', text: 'Clean rotation on B site! What sensitivity do you use?', keyword: 'CLEAN', rarity: 'legendary' },
    'cs-esports-vector': { platform: 'kick', user: 'ViewerThree', role: 'vip', text: 'That triple kill clutch was insane, gg!', keyword: 'CLUTCH', rarity: 'epic' },
    'cs-kinetic-comic': { platform: 'twitch', user: 'ViewerFour', role: 'follower', text: 'Hype play right there, let us go!', keyword: 'HYPE', rarity: 'rare' },
    'cs-rarity-ping': { platform: 'youtube', user: 'ViewerFive', role: 'superchat', text: 'Legendary streak! Keep pushing the objective.', keyword: 'STREAK', rarity: 'legendary', pinned: true },
    'cs-spark-legacy': { platform: 'twitch', user: 'ViewerSix', role: 'viewer', text: 'That shot was pure fire, gg!', keyword: 'FIRE', rarity: 'common' },
  };
  return cfg.styles.map((s) => ({
    effect: cfg.guard,
    style: s.id,
    sec: 3.0,
    cue: {
      seq: 1,
      effect: cfg.guard,
      style: s.id,
      holdMs: 2200,
      maxMs: 2600,
      ...(samples[s.id] ?? samples['cs-neural-shard']),
    },
  }));
}

async function main() {
  if (!existsSync(CHROME)) {
    console.error(`chat-spotlight-flash-test: Chrome not found (${CHROME}); set UJWALAM_CHROME`);
    process.exit(2);
  }
  mkdirSync(SCRATCH, { recursive: true });
  const tmp = mkdtempSync(path.join(SCRATCH, 'cs-flash-'));
  const runs = plan().filter((r) => !ONLY || ONLY.test(r.style));
  const rootDir = arg('root') || path.join(ROOT, 'legacy');
  const server = createOverlayServer({ root: rootDir });
  const { staticPort } = await server.start();
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'prof')}`,
    '--window-size=1920,1920', 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  const results = [];
  try {
    const portFile = path.join(tmp, 'prof', 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = await cdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 1 } });

    for (const run of runs) {
      for (const cv of ['h', 'v']) {
        const [w, h] = cv === 'h' ? [1920, 1080] : [1080, 1920];
        await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await page.send('Page.navigate', { url: `http://127.0.0.1:${staticPort}/overlays/ujwalam-chat-spotlight/index.html?canvas=${cv}&clock=manual` });
        let ready = false;
        for (let i = 0; i < 60 && !ready; i++) {
          await sleep(100);
          ready = (await page.send('Runtime.evaluate', { expression: '!!window.__csTest && document.fonts.status === "loaded"', returnByValue: true })).result.value === true;
        }
        if (!ready) throw new Error('page not ready');
        await page.send('Runtime.evaluate', { expression: `window.__csTest.cue(${JSON.stringify(run.cue)})` });
        const scale = 0.1;
        const an = createFlashAnalyser({ width: Math.round(w * scale), height: Math.round(h * scale), fps: FPS, def: DEFINITION });
        const frames = Math.round(run.sec * FPS);
        for (let k = 0; k < frames; k++) {
          if (k) await page.send('Runtime.evaluate', { expression: `window.__csTest.step(${1000 / FPS})` });
          const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale } });
          an.push(decodePng(Buffer.from(shot.data, 'base64')).rgb);
        }
        const busy = (await page.send('Runtime.evaluate', { expression: 'window.__csTest.busy()', returnByValue: true })).result.value;
        const r = an.result();
        const peak = r.peakFlashesPerSecond ?? 0;
        const res = {
          effect: run.effect,
          style: run.style,
          canvas: cv,
          flashesPerSec: peak,
          pass: peak <= DEFINITION.maxFlashesPerSecond,
          endedInRun: busy === false,
          record: r,
        };
        results.push(res);
        console.log(`${res.pass ? 'PASS' : 'FAIL'}  ${run.style} ${cv.toUpperCase()}  ${peak} flashes/s  general ${r.generalPeak} red ${r.redPeak}${busy ? '  (still drawing at the end)' : ''}`);
      }
    }
    page.close();
  } finally {
    chrome.kill();
    await server.stop();
    await sleep(500);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* Chrome may hold profile briefly */ }
  }

  const fail = results.filter((r) => !r.pass);
  const worst = Math.max(0, ...results.map((r) => r.flashesPerSec));
  if (SAVE && !fail.length) {
    const date = new Date().toISOString().slice(0, 10);
    for (const cv of ['h', 'v']) {
      const mine = results.filter((r) => r.canvas === cv);
      if (!mine.length) continue;
      const top = mine.reduce((a, b) => (b.flashesPerSec > a.flashesPerSec || (b.flashesPerSec === a.flashesPerSec && b.record.generalPeak > a.record.generalPeak) ? b : a));
      const r = top.record;
      for (const effName of ['chat-spotlight', 'chat-spotlight-pin']) {
        saveFlashMeasurement(MEASUREMENTS, {
          effect: effName,
          canvas: cv,
          definition: DEFINITION.id,
          record: {
            flashesPerSecond: r.peakFlashesPerSecond ?? 0,
            pass: r.pass,
            limit: r.limit,
            maxTransitionsInWindow: r.maxTransitionsInWindow,
            worstWindowStartSec: r.worstWindowStartSec ?? null,
            worstRegion: r.worstRegion,
            worstKind: r.worstKind ?? null,
            generalPeak: r.generalPeak,
            redPeak: r.redPeak,
            frames: r.frames,
            fps: r.fps,
            durationSec: r.durationSec,
            regions: r.regions,
            method: 'frames',
            input: `ujwalam-chat-spotlight?canvas=${cv}&clock=manual style=${top.style} (worst of ${mine.length})`,
            date,
            definition: DEFINITION.id,
            tool: 'tools/chat-spotlight-flash-test.mjs',
            status: 'measured',
          },
        });
      }
    }
    console.log(`chat-spotlight-flash-test: saved to ${path.relative(ROOT, MEASUREMENTS)}`);
  }
  if (JSON_OUT) {
    writeFileSync(JSON_OUT, `${JSON.stringify({
      definition: DEFINITION.id,
      fps: FPS,
      runs: results.length,
      worstFlashesPerSec: worst,
      failed: fail.length,
      results: results.map(({ record, ...x }) => ({ ...x, generalPeak: record.generalPeak, redPeak: record.redPeak, frames: record.frames })),
    }, null, 2)}\n`);
  }
  console.log(`chat-spotlight-flash-test: ${results.length} runs, worst ${worst} flashes/s, ${fail.length} over the limit`);
  process.exit(fail.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
