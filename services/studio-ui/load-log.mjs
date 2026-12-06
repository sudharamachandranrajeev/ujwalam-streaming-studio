// SPDX-License-Identifier: GPL-3.0-or-later
// Per-stream load log (D488 e, user-approved 2026-12-05; part of the stream quality report, flag stream-quality, ON).
// While a stream or a recording runs, one row every cfg.sampleSec (5 s) with:
//   - CPU % (of the whole machine, like Task Manager) and private memory per process group: the video engine (host),
//     the studio window, the studio's Node services, the browser layers (obs-browser-page, summed and counted), the
//     clip and AI workers (Python), Streamer.bot and Speaker.bot (groups in data/outputs/guard/load-log.json);
//   - GPU %, NVENC (video encode) %, VRAM used and NVENC sessions (NVML in the host);
//   - render-lagged, encoder-skipped and network-dropped frames (outputs.status deltas, the D468 math reused).
// Cheap: one host RPC per sample (host.processes: one Toolhelp snapshot, then GetProcessTimes / GetProcessMemoryInfo
// on the matches, plus NVML), no process started per sample, nothing on the host's render or encode threads. The
// launcher never awaits it; one sample at a time, a 2 s timeout, every error dropped (the stream always wins).
// Each row carries its own cost (host scan time, RPC round trip, Node time), so the log measures itself.
// Files next to the D468 timeline, same folder and retention (<dataDir>/live/quality, local only; older than the
// stream-quality keepDays are deleted when a new log starts, pruneQuality): <stamp>.load.jsonl (rows), and at the end <stamp>.load.json (summary) and <stamp>.load.txt.
// The plain summary ("Top load: ...; frames dropped by: ...") also goes into the D468 report (stream-quality.mjs
// loadSummary) and the launcher's log line.
//
// Pure parts (tested): oursOf, groupUsage, frameTotals, summarize, summaryText.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { counters } from './lag-pause.mjs';
import { deltaRow, loadStreamQuality, pruneQuality, sampleOf } from './stream-quality.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LOAD_LOG_FILE = path.join(REPO, 'data', 'outputs', 'guard', 'load-log.json');
const ACTIVE = new Set(['starting', 'live', 'retrying']);
const MAX_ROWS = 20_000; // about 28 hours at 5 s

export function loadLoadLog(file = LOAD_LOG_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const num = (v, k, min, max) => { if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`load-log: ${k} must be ${min}..${max}`); return v; };
  if (!Array.isArray(j.groups) || !j.groups.length) throw new Error('load-log: groups missing');
  const groups = j.groups.map((g) => {
    if (typeof g?.id !== 'string' || !/^[a-z]{1,20}$/.test(g.id) || typeof g.label !== 'string' || !Array.isArray(g.exe) || !g.exe.length) throw new Error('load-log: bad group');
    for (const e of g.exe) if (typeof e !== 'string' || !/^[a-z0-9._-]{1,60}\.exe$/.test(e)) throw new Error(`load-log: bad exe name in ${g.id}`);
    return Object.freeze({ id: g.id, label: g.label, exe: Object.freeze([...g.exe]), ours: g.ours === true });
  });
  return Object.freeze({
    sampleSec: num(j.sampleSec, 'sampleSec', 1, 300), endGraceSec: num(j.endGraceSec, 'endGraceSec', 0, 3600),
    rpcTimeoutMs: num(j.rpcTimeoutMs, 'rpcTimeoutMs', 100, 30_000), top: num(j.top, 'top', 1, 10), groups: Object.freeze(groups),
  });
}

/** Stream (not a speed test) or recording running (pure). */
export function onAirOf(st) {
  if (counters(st).live) return true;
  return (Array.isArray(st?.sinks) ? st.sinks : []).some((s) => s?.kind === 'record' && ACTIVE.has(s.state));
}

/** The pids of `procs` that belong to the studio: rootPid and every process whose parent chain (within procs) reaches it (pure). */
export function oursOf(procs, rootPid) {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  const ours = new Set([rootPid]);
  for (const p of procs) {
    const chain = []; let cur = p.pid; let hit = false;
    for (let i = 0; i < 16 && cur !== undefined; i++) { // bounded: a pid reused as its own ancestor cannot loop
      if (ours.has(cur)) { hit = true; break; }
      chain.push(cur); cur = parent.get(cur);
    }
    if (hit) for (const c of chain) ours.add(c);
  }
  return ours;
}

const keyOf = (p) => `${p.pid}:${p.startMs ?? ''}`;
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/**
 * Group usage between two host.processes answers (pure). prevCpu: Map key -> cpuMs from the previous answer (or null);
 * -> { cpu: { group: % of the machine | null }, memMB: { group }, count: { group }, cpuMap: Map for the next call }.
 * A process seen for the first time adds its memory and count, not CPU (no time span yet); a group with no CPU span
 * at all is null, never 0.
 */
export function groupUsage(answer, prevCpu, dtMs, cfg, { rootPid, extraExe = {} } = {}) {
  const procs = Array.isArray(answer?.processes) ? answer.processes.filter((p) => Number.isInteger(p?.pid) && typeof p.name === 'string') : [];
  const cpus = Number.isFinite(answer?.cpus) && answer.cpus > 0 ? answer.cpus : 1;
  const ours = oursOf(procs, rootPid);
  const cpu = {}; const memMB = {}; const count = {}; const cpuMap = new Map();
  for (const g of cfg.groups) {
    const exe = new Set([...g.exe, ...(extraExe[g.id] ?? [])]);
    let c = 0; let m = 0; let n = 0; let cpuKnown = false;
    for (const p of procs) {
      if (!exe.has(p.name) || (g.ours && !ours.has(p.pid))) continue;
      n++;
      if (Number.isFinite(p.privateMB)) m += p.privateMB;
      if (!Number.isFinite(p.cpuMs)) continue;
      cpuMap.set(keyOf(p), p.cpuMs);
      const before = prevCpu?.get(keyOf(p));
      if (Number.isFinite(before) && dtMs > 0) { c += Math.max(0, p.cpuMs - before); cpuKnown = true; }
    }
    cpu[g.id] = cpuKnown ? r1((c / (dtMs * cpus)) * 100) : null;
    memMB[g.id] = n ? Math.round(m) : null;
    count[g.id] = n;
  }
  return { cpu, memMB, count, cpuMap };
}

function sumPairs(target, src) { for (const [k, [a, b]] of Object.entries(src ?? {})) { const t = (target[k] ??= [0, 0]); t[0] += a; t[1] += b; } }
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 10000) / 100 : null);
function worst(map) {
  let w = null;
  for (const [k, [a, b]] of Object.entries(map)) { const p = pct(a, b); if (p !== null && (w === null || p > w.pct)) w = { key: k, pct: p, frames: a }; }
  return w;
}

/** Frame totals of the rows: render lag, the worst encoder and the worst network output (pure). */
export function frameTotals(rows) {
  const render = [0, 0]; const skip = {}; const drop = {};
  for (const r of rows) {
    if (!r.frames) continue;
    render[0] += r.frames.render?.[0] ?? 0; render[1] += r.frames.render?.[1] ?? 0;
    sumPairs(skip, r.frames.skip); sumPairs(drop, r.frames.drop);
  }
  return { render: { pct: pct(render[0], render[1]), frames: render[0] }, skip: worst(skip), drop: worst(drop) };
}

const stat = (vals) => {
  const v = vals.filter(Number.isFinite);
  return v.length ? { avg: r1(v.reduce((a, b) => a + b, 0) / v.length), max: r1(Math.max(...v)) } : null;
};

/** The summary of one session's rows (pure). */
export function summarize(rows, cfg, { startAt = null, endAt = null } = {}) {
  const groups = cfg.groups.map((g) => ({
    id: g.id, label: g.label,
    cpu: stat(rows.map((r) => r.cpu?.[g.id])), memMB: stat(rows.map((r) => r.memMB?.[g.id])),
    countMax: Math.max(0, ...rows.map((r) => r.count?.[g.id] ?? 0)),
  }));
  const top = groups.filter((g) => g.cpu && g.countMax > 0).sort((a, b) => b.cpu.avg - a.cpu.avg || b.cpu.max - a.cpu.max).slice(0, cfg.top);
  const gpu = {
    gpuPct: stat(rows.map((r) => r.gpu?.gpuPct)), encoderPct: stat(rows.map((r) => r.gpu?.encoderPct)),
    vramMB: stat(rows.map((r) => r.gpu?.vramMB)), encoderSessions: stat(rows.map((r) => r.gpu?.encoderSessions)),
  };
  const cost = { hostUs: stat(rows.map((r) => r.cost?.hostUs)), rpcMs: stat(rows.map((r) => r.cost?.rpcMs)), nodeMs: stat(rows.map((r) => r.cost?.nodeMs)) };
  const s = { startAt: startAt === null ? null : new Date(startAt).toISOString(), endAt: endAt === null ? null : new Date(endAt).toISOString(), samples: rows.length, groups, top: top.map((g) => g.id), gpu, frames: frameTotals(rows), cost };
  s.text = summaryText(s);
  return s;
}

/** One plain line: "Top load: ...; frames dropped by: ..." (pure). */
export function summaryText(s) {
  if (!s.samples) return 'Top load: no load samples were taken; frames dropped by: unknown.';
  const byId = new Map(s.groups.map((g) => [g.id, g]));
  const mem = (m) => (m ? (m.max >= 1024 ? `${r1(m.max / 1024)} GB` : `${Math.round(m.max)} MB`) : null);
  const parts = s.top.map((id) => {
    const g = byId.get(id);
    const n = id === 'browser' && g.countMax > 1 ? ` x${g.countMax}` : '';
    const m = mem(g.memMB);
    return `${g.label}${n} ${g.cpu.avg} % CPU (max ${g.cpu.max} %${m ? `, ${m}` : ''})`;
  });
  const gp = s.gpu;
  if (gp.gpuPct) parts.push(`GPU ${gp.gpuPct.avg} % (max ${gp.gpuPct.max} %)`);
  if (gp.encoderPct) parts.push(`NVENC ${gp.encoderPct.avg} % (max ${gp.encoderPct.max} %)`);
  if (gp.vramMB) parts.push(`VRAM max ${Math.round(gp.vramMB.max)} MB`);
  if (gp.encoderSessions) parts.push(`${Math.round(gp.encoderSessions.max)} NVENC sessions`);
  const f = s.frames; const causes = [];
  if (f.render.pct > 0) causes.push({ pct: f.render.pct, text: `render lag ${f.render.pct} % (${f.render.frames} frames: the GPU or the scene was too slow)` });
  if (f.skip?.pct > 0) causes.push({ pct: f.skip.pct, text: `encoder ${f.skip.pct} % on ${f.skip.key} (${f.skip.frames} frames: NVENC was too busy)` });
  if (f.drop?.pct > 0) causes.push({ pct: f.drop.pct, text: `network ${f.drop.pct} % on ${f.drop.key} (${f.drop.frames} frames)` });
  causes.sort((a, b) => b.pct - a.pct);
  const known = f.render.pct !== null || f.skip || f.drop;
  return `Top load: ${parts.join(', ') || 'no process data'}; frames dropped by: ${causes.length ? causes.map((c) => c.text).join(', ') : known ? 'nothing (no frame was dropped)' : 'unknown'}.`;
}

const stampOf = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');
function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/**
 * createLoadLog({ dataDir, call(method, params) -> Promise, cfg?, rootPid?, extraExe?, now?, log?, write? })
 *   -> { tick(outputs, at?) -> Promise<summary | null>, summary(), active(), file(), end(at?) }
 * tick: never throws; a call while one runs returns null at once. summary(): the running session's summary so far, or
 * the last finished one (null before the first).
 */
export function createLoadLog({ dataDir, call, cfg = loadLoadLog(), keepDays = loadStreamQuality().keepDays, rootPid = process.pid, extraExe = {}, now = Date.now, log = () => {}, prune = null, write = { append: appendFileSync, write: writeFileSync, mkdir: mkdirSync } } = {}) {
  const dir = path.join(dataDir, 'live', 'quality');
  const names = [...new Set(cfg.groups.flatMap((g) => [...g.exe, ...(extraExe[g.id] ?? [])]))].slice(0, 32);
  let s = null; // { stamp, file, startAt, lastOnAt, prevAt, prevCpu, prevFrames, rows }
  let last = null; let busy = false;
  // D488 review: one host.processes call at a time. The tick gives up waiting after cfg.rpcTimeoutMs, but the call
  // itself stays in flight until the host answers (or the client's own longer timeout); until then no new call is
  // sent, so calls never stack on the host's RPC workers. A sample without it keeps the frames only.
  let inflight = false;
  const line = (o) => { try { write.append(s.file, JSON.stringify(o) + '\n'); } catch { /* the stream wins */ } };
  const finish = (at) => {
    if (!s) return null;
    line({ type: 'end', at });
    let sum = null;
    try {
      sum = summarize(s.rows, cfg, { startAt: s.startAt, endAt: s.lastOnAt });
      const base = path.join(dir, s.stamp);
      write.write(`${base}.load.json`, JSON.stringify(sum, null, 2));
      write.write(`${base}.load.txt`, sum.text + '\n');
      log(`stream load: ${sum.text} (${s.stamp}.load.txt)`);
    } catch (e) { log(`stream load: summary not written (${String(e?.message ?? e).slice(0, 120)})`); }
    last = sum; s = null;
    return sum;
  };
  return {
    active: () => s !== null,
    file: () => s?.file ?? null,
    summary() {
      if (s) { try { return summarize(s.rows, cfg, { startAt: s.startAt, endAt: s.lastOnAt }); } catch { return last; } }
      return last;
    },
    end(at = now()) { return finish(at); },
    /** D494: one action line (the stream brake: { type: 'brake', from, to, why, ... }) in the open log; false when no
     *  log is open (off air, or before the first sample). Numbers and plain words only. */
    note(o, at = now()) { if (!s) return false; line({ ...o, at }); return true; },
    async tick(outputs, at = now()) {
      if (busy) return null;
      let on;
      try { on = onAirOf(outputs); } catch { return null; }
      if (!on) {
        if (s && at - s.lastOnAt >= cfg.endGraceSec * 1000) return finish(at);
        return null;
      }
      if (s && at - s.prevAt < cfg.sampleSec * 1000 * 0.95) { s.lastOnAt = at; return null; }
      busy = true;
      try {
        const t0 = performance.now();
        let ans = null;
        let skipped = false;
        if (inflight) skipped = true;
        else {
          inflight = true;
          const pr = Promise.resolve().then(() => call('host.processes', { names }));
          pr.then(() => { inflight = false; }, () => { inflight = false; });
          try { ans = await withTimeout(pr, cfg.rpcTimeoutMs); } catch { /* host busy or restarting: frames only */ }
        }
        const t1 = performance.now();
        const frames = sampleOf(outputs);
        if (!s) {
          try { write.mkdir(dir, { recursive: true }); } catch { /* reported by the append */ }
          const gone = pruneQuality(dir, keepDays, at, prune ?? undefined);
          if (gone) log(`stream load: removed ${gone} file(s) older than ${keepDays} days`);
          const stamp = stampOf(at);
          s = { stamp, file: path.join(dir, `${stamp}.load.jsonl`), startAt: at, lastOnAt: at, prevAt: at, prevCpu: null, prevFrames: frames, rows: [] };
          line({ type: 'start', at, sampleSec: cfg.sampleSec, groups: cfg.groups.map((g) => g.id), cpus: ans?.cpus ?? null });
          log(`stream load: recording the load log (${path.basename(s.file)})`);
          if (ans) s.prevCpu = groupUsage(ans, null, 0, cfg, { rootPid, extraExe }).cpuMap;
          return null;
        }
        const dtMs = at - s.prevAt;
        const u = ans ? groupUsage(ans, s.prevCpu, dtMs, cfg, { rootPid, extraExe }) : null;
        const d = deltaRow(s.prevFrames, frames, at, dtMs);
        const g = ans?.gpu ?? {};
        const fin = (v) => (Number.isFinite(v) ? v : null);
        const row = {
          type: 'load', at, dtMs,
          cpu: u?.cpu ?? null, memMB: u?.memMB ?? null, count: u?.count ?? null,
          gpu: { gpuPct: fin(g.gpuPct), encoderPct: fin(g.encoderPct), vramMB: fin(g.memUsedMB) === null ? null : Math.round(g.memUsedMB), encoderSessions: fin(g.encoderSessions) },
          frames: { render: d.render, skip: d.skip, drop: d.drop, reset: d.reset },
          cost: { hostUs: fin(ans?.tookUs), rpcMs: skipped ? null : r1(t1 - t0), nodeMs: null, ...(skipped ? { skipped: true } : {}) },
        };
        row.cost.nodeMs = Math.round((performance.now() - t1) * 1000) / 1000;
        if (s.rows.length < MAX_ROWS) s.rows.push(row);
        line(row);
        s.prevAt = at; s.lastOnAt = at; s.prevFrames = frames;
        if (u) s.prevCpu = u.cpuMap;
        return null;
      } catch (e) {
        log(`stream load: sample skipped (${String(e?.message ?? e).slice(0, 120)})`);
        return null;
      } finally { busy = false; }
    },
  };
}
