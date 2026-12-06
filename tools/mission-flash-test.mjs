// SPDX-License-Identifier: GPL-3.0-or-later
// Mission flash test (D495): every mission effect (mil-*) and every mission scene (D1-D6) is drawn by the real page
// ujwalam-mission in headless Chrome on a manual clock, each frame is captured small and fed to the flash detector
// (services/overlay-server/flash-detect.mjs, the WCAG 2.3.1 method `fx test` uses). Fails when any run goes over 3
// flashes per second. --save writes each effect's run per canvas into data/effects/flash-measurements.json (method
// "frames"), which the guards read.
//
//   node tools/mission-flash-test.mjs [--only REGEX] [--fps 30] [--looks all|one] [--tone arcade] [--palette olive]
//                                     [--workers 1-4] [--json OUT] [--save] [--control] [--shots DIR]
//
// --looks all (the default) runs every tone x palette look (3 x 3) and saves, per effect and canvas, the worst look's
// result; --looks one runs only --tone/--palette (a quick check; --save then records that one look in the input).
//
// The manual clock: a script loaded before the page replaces its timers, requestAnimationFrame, performance.now and
// Date.now with a clock the test steps, and steps every Web Animation and CSS transition with it, so timing is exact
// whatever the machine speed. --control adds a known 5 Hz full-frame flash to each run: every run must then FAIL.
// Heavy (one headless Chrome per worker, about 40 minutes per look per worker): run tools/live-check.mjs first, never
// while live.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer } from '../services/overlay-server/index.mjs';
import { ALL_MISSION_FLAGS, MISSION_EFFECTS, paletteFlag, toneFlag, TONES, PALETTES } from '../services/overlay-server/mission.mjs';
import { createFlashAnalyser, DEFINITION } from '../services/overlay-server/flash-detect.mjs';
import { saveFlashMeasurement } from '../services/overlay-server/guards.mjs';
import { decodePng } from './element-flash-test.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEASUREMENTS = path.join(ROOT, 'data', 'effects', 'flash-measurements.json');
const GUARDS = JSON.parse(readFileSync(path.join(ROOT, 'data', 'effects', 'guards.json'), 'utf8'));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const ONLY = arg('only') ? new RegExp(arg('only')) : null;
const FPS = Number(arg('fps', 30));
// --looks all (default): every tone x palette (9 looks); --looks one: only --tone and --palette
const ALL_LOOKS = arg('looks', 'all') === 'all';
// --workers N: N headless Chromes, each takes the next look (all 9 looks take about 6 h with one)
const WORKERS = Math.max(1, Math.min(4, Number(arg('workers', 1)) || 1));
const TONE = arg('tone', 'arcade');
const PALETTE = arg('palette', 'olive');
const JSON_OUT = arg('json');
const SAVE = process.argv.includes('--save');
const CONTROL = process.argv.includes('--control');
const SHOTS = arg('shots'); // a folder: screenshots at 0.6 s and halfway through each run (proof the effect draws)
const CHROME = process.env.UJWALAM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCRATCH = process.env.UJWALAM_SCRATCH ?? os.tmpdir();
const CONTROL_JS = "(()=>{const s=document.createElement('style');s.textContent='.ctl{position:fixed;inset:0;background:#fff;z-index:99}';document.head.appendChild(s);const d=document.createElement('div');d.className='ctl';document.body.appendChild(d);window.__ctl=d;})()";

// The manual clock (runs before the page's own scripts). __mt.step(ms) runs the due timers in order, one animation
// frame, and moves every animation and transition on by ms.
export const CLOCK_JS = `(() => {
  let t = 0, id = 1, q = [], rafs = [];
  const D0 = Date.now();
  performance.now = () => t;
  Date.now = () => D0 + Math.round(t);
  window.setTimeout = (fn, ms, ...a) => { const i = id++; q.push({ i, at: t + Math.max(0, Number(ms) || 0), fn, a }); return i; };
  window.setInterval = (fn, ms, ...a) => { const e = Math.max(1, Number(ms) || 0); const i = id++; q.push({ i, at: t + e, fn, a, every: e }); return i; };
  window.clearTimeout = window.clearInterval = (i) => { q = q.filter((x) => x.i !== i); };
  window.requestAnimationFrame = (fn) => { const i = id++; rafs.push({ i, fn }); return i; };
  window.cancelAnimationFrame = (i) => { rafs = rafs.filter((r) => r.i !== i); };
  const run = (fn, a) => { try { if (typeof fn === 'function') fn(...a); } catch (e) { console.error(e); } };
  window.__mt = {
    step(ms) {
      const end = t + ms;
      for (let n = 0; n < 10000; n++) {
        q.sort((x, y) => x.at - y.at || x.i - y.i);
        const x = q[0];
        if (!x || x.at > end) break;
        t = Math.max(t, x.at);
        if (x.every) x.at += x.every; else q.shift();
        run(x.fn, x.a);
      }
      t = end;
      const r = rafs; rafs = [];
      for (const f of r) run(f.fn, [t]);
      for (const an of document.getAnimations()) {
        if (an.playState === 'finished') continue;
        if (!an.__mt) { an.__mt = true; an.pause(); an.currentTime = 0; continue; }
        const ct = (Number(an.currentTime) || 0) + ms;
        const endT = an.effect ? an.effect.getComputedTiming().endTime : Infinity;
        if (Number.isFinite(endT) && ct >= endT) { try { an.finish(); } catch (e) { an.currentTime = endT; } }
        else an.currentTime = ct;
      }
    },
    now: () => t,
  };
})();`;

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let n = 0;
  const wait = new Map();
  ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id && wait.has(j.id)) { const [ok, no] = wait.get(j.id); wait.delete(j.id); j.error ? no(new Error(j.error.message)) : ok(j.result); } };
  return { send: (method, params = {}) => new Promise((ok, no) => { const i = ++n; wait.set(i, [ok, no]); ws.send(JSON.stringify({ id: i, method, params })); }), close: () => ws.close() };
}

/** The runs: each mission effect for its guards duration plus 1 s (its exit), and each scene for 8 s. */
export function plan() {
  const runs = [];
  for (const name of [...new Set(Object.values(MISSION_EFFECTS))]) {
    const ms = GUARDS.effects[name]?.durationMs;
    if (!Number.isFinite(ms)) throw new Error(`${name}: no guards duration`);
    runs.push({ effect: name, page: 'index.html', query: `fire=${name}`, sec: ms / 1000 + 1 });
  }
  for (const d of ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']) runs.push({ effect: `mission-scene-${d}`, page: 'scene.html', query: `id=${d}`, sec: 8 });
  return runs;
}

async function main() {
  if (!existsSync(CHROME)) { console.error(`mission-flash-test: Chrome not found (${CHROME}); set UJWALAM_CHROME`); process.exit(2); }
  if (!TONES.includes(TONE) || !PALETTES.includes(PALETTE)) { console.error('mission-flash-test: unknown --tone or --palette'); process.exit(2); }
  mkdirSync(SCRATCH, { recursive: true });
  const tmp = mkdtempSync(path.join(SCRATCH, 'mil-flash-'));
  mkdirSync(path.join(tmp, 'overlays'));
  const runs = plan().filter((r) => !ONLY || ONLY.test(r.effect));
  const lookList = ALL_LOOKS ? TONES.flatMap((tone) => PALETTES.map((palette) => ({ tone, palette }))) : [{ tone: TONE, palette: PALETTE }];
  const lookFlags = new Set([...TONES.map(toneFlag), ...PALETTES.map(paletteFlag)]);
  // one look's overlay server: every mission switch on, only that tone and palette among the looks, and the session
  // the effects draw from (a won match, chat on the roster), set up 8 s back so the page does not replay it
  async function serve({ tone, palette }) {
    const on = new Set(ALL_MISSION_FLAGS.filter((f) => f !== 'mission-keep-callsigns' && (!lookFlags.has(f) || f === toneFlag(tone) || f === paletteFlag(palette))));
    let clock = Date.now() - 8000;
    const server = createOverlayServer({ root: tmp, flags: { isOn: (f) => on.has(f) }, now: () => clock ?? Date.now(), log: () => {} });
    const { staticPort } = await server.start();
    const m = server.mission;
    // the effects page's heartbeat (the server fires mission effects only while one reads mission.json with fx=1)
    const beat = () => fetch(`http://127.0.0.1:${staticPort}/_ujwalam/mission.json?canvas=h&fx=1`).then((r) => r.arrayBuffer());
    await beat();
    const chat = (name, text) => m.onChat({ kind: 'chat.message', platform: 'yt', user: { displayName: name, pseudoId: name }, text });
    for (const n of ['Recruit One', 'Recruit Two', 'Recruit Three']) chat(n, '!enlist');
    chat('Recruit Two', '!intel two on the roof, push left');
    for (const ev of ['kill', 'kill', 'death', 'kill', 'kill', 'kill', 'win']) m.onGame({ event: ev, detector: 'M5', status: 'unverified', atMs: 1, seq: 1, mode: 'mp' });
    clock = null;
    if (m.look.tone !== tone || m.look.palette !== palette) throw new Error(`look ${tone}/${palette} not picked (${m.look.tone}/${m.look.palette})`);
    return { server, staticPort, m, chat, beat };
  }
  // one headless Chrome per worker (--workers N, default 1): the looks are shared out between them
  async function openChrome(i) {
    const prof = path.join(tmp, `prof-${i}`);
    const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${prof}`, '--window-size=1920,1920', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const portFile = path.join(prof, 'DevToolsActivePort');
    for (let k = 0; k < 100 && !existsSync(portFile); k++) await sleep(100);
    const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = await cdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CLOCK_JS });
    // dark grey behind the transparent page, like a dark game scene: bright parts give the largest luminance change
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 48, g: 48, b: 48, a: 1 } });
    return { chrome, page };
  }
  async function runLook(page, look, li) {
    const { server, staticPort, m, chat, beat } = await serve(look);
    try {
      for (const [ri, run] of runs.entries()) {
        for (const cv of ['h', 'v']) {
          const [w, h] = cv === 'h' ? [1920, 1080] : [1080, 1920];
          await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
          // a vote or prediction closes after a minute: open a fresh one, with chat votes, right before its run
          if (run.effect === 'mil-opvote' || run.effect === 'mil-predict') {
            await beat();
            const fr = m.fire(run.effect);
            // busy: the one from the H run is still open (a prediction stays open until a match result), so V draws it
            if (!fr?.ok && fr?.reason !== 'busy') throw new Error(`${run.effect}: not opened (${fr?.reason})`);
            for (const [n, c] of [['Recruit One', 1], ['Recruit Two', 1], ['Recruit Three', 2]]) chat(n, run.effect === 'mil-opvote' ? `!op ${c}` : c === 1 ? '!yes' : '!no');
          }
          await page.send('Page.navigate', { url: `http://127.0.0.1:${staticPort}/overlays/ujwalam-mission/${run.page}?canvas=${cv}&${run.query}` });
          const isScene = run.page === 'scene.html';
          let ready = false;
          for (let i = 0; i < 100 && !ready; i++) {
            await sleep(100);
            const probe = isScene ? 'document.fonts.status === "loaded" && !!window.__mt && document.body.children.length > 0'
              : 'document.fonts.status === "loaded" && !!window.__mt && !!window.LAB && LAB.ctxs.length > 0';
            ready = (await page.send('Runtime.evaluate', { expression: probe, returnByValue: true })).result.value === true;
          }
          if (!ready) throw new Error(`${run.effect} ${cv}: page not ready`);
          if (CONTROL) await page.send('Runtime.evaluate', { expression: CONTROL_JS });
          const scale = 0.1;
          const an = createFlashAnalyser({ width: Math.round(w * scale), height: Math.round(h * scale), fps: FPS, def: DEFINITION });
          const frames = Math.round(run.sec * FPS);
          for (let k = 0; k < frames; k++) {
            await page.send('Runtime.evaluate', { expression: `window.__mt.step(${k ? 1000 / FPS : 0})` });
            if (CONTROL) await page.send('Runtime.evaluate', { expression: `window.__ctl.style.opacity = ${Math.floor((k * 1000) / FPS / 100) % 2}` });
            const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale } });
            an.push(decodePng(Buffer.from(shot.data, 'base64')).rgb);
            if (SHOTS && [Math.round(0.6 * FPS), Math.round(frames / 2)].includes(k)) {
              const big = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 0.4 } });
              writeFileSync(path.join(SHOTS, `${run.effect}-${cv}-${look.tone}-${look.palette}-${Math.round((k * 1000) / FPS)}ms.png`), Buffer.from(big.data, 'base64'));
            }
          }
          const r = an.result();
          const fps = r.peakFlashesPerSecond ?? 0;
          const res = { effect: run.effect, canvas: cv, look: `${look.tone}/${look.palette}`, order: li * 1000 + ri * 2 + (cv === 'v' ? 1 : 0), flashesPerSec: fps, pass: fps <= DEFINITION.maxFlashesPerSecond, record: r };
          results.push(res);
          console.log(`${res.pass ? 'PASS' : 'FAIL'}  ${run.effect} ${cv.toUpperCase()}  ${res.look}  ${fps} flashes/s  general ${r.generalPeak} red ${r.redPeak}  (${frames} frames)`);
        }
      }
    } finally { await server.stop(); }
  }
  const results = [];
  const workers = [];
  try {
    const queue = lookList.map((look, li) => ({ look, li }));
    for (let i = 0; i < Math.min(WORKERS, queue.length); i++) workers.push(await openChrome(i));
    await Promise.all(workers.map(async ({ page }) => {
      for (let job = queue.shift(); job; job = queue.shift()) await runLook(page, job.look, job.li);
      page.close();
    }));
  } finally {
    for (const { chrome } of workers) chrome.kill();
    await sleep(500);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* Chrome may hold the profile a moment longer */ }
  }
  results.sort((a, b) => a.order - b.order);
  const fail = results.filter((r) => !r.pass);
  const worst = Math.max(0, ...results.map((r) => r.flashesPerSec));
  // per effect and canvas: the worst look's run (the first one on a tie)
  const worstRuns = new Map();
  for (const res of results) {
    const k = `${res.effect}:${res.canvas}`;
    if (!worstRuns.has(k) || res.flashesPerSec > worstRuns.get(k).flashesPerSec) worstRuns.set(k, res);
  }
  const lookText = ALL_LOOKS ? `all ${lookList.length} looks (${TONES.join('/')} x ${PALETTES.join('/')})` : `look ${TONE}/${PALETTE}`;
  if (SAVE && !CONTROL && !fail.length) {
    const date = new Date().toISOString().slice(0, 10);
    for (const res of worstRuns.values()) {
      if (!GUARDS.effects[res.effect]) continue; // scenes are layers, not guarded effects
      const r = res.record;
      saveFlashMeasurement(MEASUREMENTS, { effect: res.effect, canvas: res.canvas, definition: DEFINITION.id, record: {
        flashesPerSecond: r.peakFlashesPerSecond ?? 0, pass: r.pass, limit: r.limit, maxTransitionsInWindow: r.maxTransitionsInWindow,
        worstWindowStartSec: r.worstWindowStartSec ?? null, worstRegion: r.worstRegion, worstKind: r.worstKind ?? null,
        generalPeak: r.generalPeak, redPeak: r.redPeak, frames: r.frames, fps: r.fps, durationSec: r.durationSec, regions: r.regions,
        method: 'frames', input: `ujwalam-mission?canvas=${res.canvas}&fire=${res.effect} manual clock, ${lookText}, worst look ${res.look}`, date,
        definition: DEFINITION.id, tool: 'tools/mission-flash-test.mjs', status: 'measured' } });
    }
    console.log(`mission-flash-test: saved to ${path.relative(ROOT, MEASUREMENTS)}`);
  }
  const slim = ({ record, ...x }) => ({ ...x, generalPeak: record.generalPeak, redPeak: record.redPeak, frames: record.frames });
  if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify({ definition: DEFINITION.id, fps: FPS, look: lookText, looks: lookList.length, runs: results.length, worstFlashesPerSec: worst, failed: fail.length,
    results: [...worstRuns.values()].map(slim), all: results.map(slim) }, null, 2)}\n`);
  console.log(`mission-flash-test: ${results.length} runs (${lookText}), worst ${worst} flashes/s, ${fail.length} over the limit`);
  process.exit(fail.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
