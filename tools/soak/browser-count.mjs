#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Browser-process count of a studio start (element library E6, D463). Starts the real host headless with a copy of a
// project (no stream, no recording: nothing is encoded or sent), waits for the overlays to load, and counts the
// obs-browser-page processes under the host and their memory. Every stream target is a loopback listener that is never
// fed. The project copy can first get "Merge look copies" (D454) and/or "Move to Elements" (E6); the input file is never
// written.
//
//   node tools/soak/browser-count.mjs --project <project.json> [--merge-looks] [--move-elements] [--label x]
//        [--work-dir DIR] [--out result.json] [--settle-sec 25]
//
// --static prints only the browser-layer counts of the project (no host start; safe next to a running studio).
// Like the other soak tools it refuses to start while Meld Studio, an installed Ujwalam or a clip job runs.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProject } from '../../services/project/store.mjs';
import { mergeLookCopies } from '../../services/project/look-merge.mjs';
import { moveLegacyLayers } from '../../services/elements/migrate.mjs';
import { createInstanceStore } from '../../services/elements/index.mjs';
import { newId } from '../../services/project/index.mjs';
import { busyProcesses } from './live-soak.mjs';
import { preflight, setBelow, startStack, treeOf } from './stack.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[browsers +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (['merge-looks', 'move-elements', 'static'].includes(k)) o[k] = true; else o[k] = argv[++i];
  }
  if (!o.project) throw new Error('--project is needed');
  const settle = Number(o['settle-sec'] ?? 25);
  if (!(settle >= 5 && settle <= 300)) throw new Error('--settle-sec must be 5..300');
  return { project: path.resolve(o.project), mergeLooks: !!o['merge-looks'], moveElements: !!o['move-elements'], static: !!o.static, label: o.label ?? 'run', settle,
    workDir: o['work-dir'] ? path.resolve(o['work-dir']) : null, out: o.out ? path.resolve(o.out) : null };
}

/** Browser layers per scene and in total; pages = distinct overlay page + query pairs. */
export function browserLayers(doc) {
  const scenes = doc.scenes.map((s) => ({ scene: s.id, browser: s.layers.filter((l) => l.type === 'browser').length }));
  return { scenes: doc.scenes.length, total: scenes.reduce((t, s) => t + s.browser, 0), perScene: scenes };
}

/** The project copy after the asked steps -> { project, elements, steps }. */
export function prepare(doc, { mergeLooks, moveElements }) {
  let project = doc; let elements = []; const steps = [];
  if (mergeLooks) {
    const m = mergeLookCopies(project);
    if (m.error && m.error !== 'no-look-copies') throw new Error(`merge refused: ${m.error}`);
    if (!m.error) { project = m.project; steps.push({ step: 'merge-looks', removedScenes: m.removed.length }); }
  }
  if (moveElements) {
    const r = moveLegacyLayers(project, newId);
    if (r.error && r.error !== 'nothing-to-move') throw new Error(`move refused: ${r.error}`);
    if (!r.error) { project = r.project; elements = r.elements; steps.push({ step: 'move-elements', removedLayers: r.removed.length, addedLayers: r.added.length, elements: r.elements.length }); }
  }
  return { project, elements, steps };
}

export async function main(argv = process.argv.slice(2)) {
  let a;
  try { a = parseArgs(argv); } catch (e) { console.log(`browser-count: ${e.message}`); return 2; }
  const doc = loadProject(a.project).project;
  const prep = prepare(doc, a);
  const result = { label: a.label, steps: prep.steps, layers: browserLayers(prep.project), checks: [] };
  if (a.static) { console.log(JSON.stringify(result, null, 2)); return 0; }
  setBelow(process.pid);
  const busy = busyProcesses();
  if (busy.length) { log(`not starting: ${[...new Set(busy.map((b) => b.what))].join(', ')} running`); return 4; }
  const check = (name, pass, detail) => { result.checks.push({ name, pass: !!pass, ...(detail === undefined ? {} : { detail }) }); log(pass ? 'PASS' : 'FAIL', name); };
  if (!preflight({ log, check })) return 4;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // never the system Temp folder (wiped regularly): the scratch folder under C:\AI, or UJWALAM_SCRATCH
  const workDir = a.workDir ?? path.join(process.env.UJWALAM_SCRATCH || 'C:\\AI\\Claude\\_data\\Ujwalam\\scratch', 'browser-count', `${a.label}-${stamp}`);
  const runDir = path.join(workDir, 'run'); const coreDir = path.join(runDir, 'core'); const hostData = path.join(runDir, 'host');
  const recvDir = path.join(workDir, 'media', 'recv'); const recordingsDir = path.join(workDir, 'media', 'recordings'); const feedbackDir = path.join(workDir, 'media', 'feedback');
  for (const d of [coreDir, hostData, recvDir, recordingsDir, feedbackDir]) mkdirSync(d, { recursive: true });
  const projectFile = path.join(runDir, 'project-copy.json');
  writeFileSync(projectFile, JSON.stringify(prep.project, null, 2));
  if (prep.elements.length) createInstanceStore({ dataDir: coreDir }).addPlaced(prep.elements);
  const st = await startStack({ runDir, coreDir, hostData, recvDir, recordingsDir, feedbackDir, log, check, profile: path.join(process.cwd(), 'data', 'profile.local.json'), projectFile });
  if (!st) { result.notes = ['the stack did not start']; return finish(1); }
  try {
    await sleep(a.settle * 1000);
    const tree = (await treeOf(st.host.pid)) ?? [];
    const b = tree.filter((p) => /^obs-browser-page/i.test(p.name));
    result.browsers = { count: b.length, privMB: Math.round(b.reduce((s, p) => s + p.privMB, 0)), wsMB: Math.round(b.reduce((s, p) => s + p.wsMB, 0)) };
    log(`browser processes: ${b.length} (${result.browsers.privMB} MB private)`);
  } finally {
    await st.teardown();
  }
  return finish(0);

  function finish(code) {
    result.exit = code;
    const out = a.out ?? path.join(workDir, 'result.json');
    writeFileSync(out, JSON.stringify(result, null, 2));
    log(`result: ${out}`);
    return code;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
