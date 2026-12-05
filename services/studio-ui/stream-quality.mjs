// SPDX-License-Identifier: GPL-3.0-or-later
// Stream quality timeline (D468, flag stream-quality, ON by default): the 28-30 Nov streams ended with 7-15 % late
// frames and 9-33 % encoder skips, but only as end-of-stream totals, so nobody could tell WHEN it lagged or WHY. While any
// stream output is live, this records one row every cfg.sampleSec with the counter DELTAS (render lag, encoder skips per
// encoded video, network drops per stream output) and the load (GPU %, NVENC %, encoder sessions, VRAM, host CPU, fps)
// from the host's existing RPCs, plus events on the same clock (scene switches, clip saves, audio source restarts,
// graphics stalls and device losses, effects fired, clip jobs, the lag pause). At the end it writes a report next to it:
// per-minute shares, the worst minutes with the events and load around them, and a plain one-line verdict.
//
// Files: <dataDir>/live/quality/<stamp>.jsonl (rows + events), <stamp>.report.json, <stamp>.report.txt (local only).
// Kept cfg.keepDays (D488 review; pruneQuality at each new timeline, also for the load log's files).
// Read-only towards the host: it never calls anything that changes an output, and every error is swallowed (the stream
// always wins). Counter resets (host restart, a retried output) count from zero again instead of going negative.
// Values: data/outputs/guard/stream-quality.json (with source and status), never in this file.
//
// Pure parts (tested): sampleOf, deltaRow, parseHostLogLine, buildReport, reportText. createStreamQuality wires them to
// files; the launcher feeds it (services/studio-ui/launch.mjs, the 5 s clip tick).
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { counters } from './lag-pause.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STREAM_QUALITY_FILE = path.join(REPO, 'data', 'outputs', 'guard', 'stream-quality.json');
export const STREAM_QUALITY_FLAG = 'stream-quality';
const METRICS = ['renderLagPct', 'encoderSkipPct', 'networkDropPct'];
const LIVE = new Set(['live', 'starting', 'retrying']);

export function loadStreamQuality(file = STREAM_QUALITY_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const num = (v, k, min, max) => { if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`stream-quality: ${k} must be ${min}..${max}`); return v; };
  const thresholds = {};
  for (const m of METRICS) {
    const t = j.thresholds?.[m] ?? {};
    thresholds[m] = Object.freeze({ badMinutePct: num(t.badMinutePct, `${m}.badMinutePct`, 0, 100), smoothPct: num(t.smoothPct, `${m}.smoothPct`, 0, 100), poorPct: num(t.poorPct, `${m}.poorPct`, 0, 100) });
  }
  return Object.freeze({
    sampleSec: num(j.sampleSec, 'sampleSec', 2, 300), endGraceSec: num(j.endGraceSec, 'endGraceSec', 0, 3600),
    minFrames: num(j.minFrames, 'minFrames', 1, 1e6), worstMinutes: num(j.worstMinutes, 'worstMinutes', 1, 60),
    eventWindowSec: num(j.eventWindowSec, 'eventWindowSec', 0, 3600), thresholds: Object.freeze(thresholds),
    keepDays: num(j.keepDays ?? 60, 'keepDays', 1, 3650),
  });
}

// The files this folder holds: the quality timeline (D468) and the load log (D488 e), named by their start stamp.
const QUALITY_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.(jsonl|report\.json|report\.txt|load\.jsonl|load\.json|load\.txt)$/;

/**
 * Retention (D488 review): deletes the quality and load-log files in `dir` older than keepDays (by modified time).
 * Only files with the names above; anything else in the folder is left alone. Never throws. -> files deleted.
 */
export function pruneQuality(dir, keepDays, now = Date.now(), fs = { readdir: readdirSync, stat: statSync, rm: rmSync }) {
  let n = 0;
  let names = [];
  try { names = fs.readdir(dir); } catch { return 0; }
  const cut = now - keepDays * 86_400_000;
  for (const f of names) {
    if (!QUALITY_FILE.test(f)) continue;
    try {
      const p = path.join(dir, f);
      if (fs.stat(p).mtimeMs < cut) { fs.rm(p, { force: true }); n++; }
    } catch { /* next file */ }
  }
  return n;
}

const fin = (v) => (Number.isFinite(v) ? v : null);

/** One sample from outputs.status (+ host.status, overlay.stats when given) (pure). */
export function sampleOf(outputs, host = null, overlay = null) {
  const c = counters(outputs); // the lag pause's counter handling (render lag max over sinks, skips per encoded video)
  const drop = {};
  for (const s of Array.isArray(outputs?.sinks) ? outputs.sinks : []) {
    if (s.kind === 'stream' && LIVE.has(s.state) && s.bandwidthTest !== true && Number.isFinite(s.droppedFrames) && Number.isFinite(s.totalFrames)) drop[String(s.id)] = [s.droppedFrames, s.totalFrames];
  }
  const g = host?.gpu ?? {}; const gw = host?.graphics ?? {};
  return {
    live: c.live, render: [c.lag, c.rtot], skip: c.skip, drop,
    load: { gpuPct: fin(g.gpuPct ?? host?.gpuPct), encoderPct: fin(g.encoderPct), encoderSessions: fin(g.encoderSessions), vramMB: fin(g.memUsedMB), cpuPct: fin(host?.cpuPct), fps: fin(host?.fps) },
    gfx: { stalls: fin(gw.stalls), deviceLosses: fin(gw.deviceLosses), deviceRebuilds: fin(gw.deviceRebuilds) },
    effects: fin(overlay?.effects),
  };
}

// [a, b] counter pair delta; a pair that went down was reset (host restart, retried output): count it from zero.
function pairDelta(p, c) {
  if (!p) return { d: [0, 0], reset: false, fresh: true };
  if (c[0] < p[0] || c[1] < p[1]) return { d: [c[0], c[1]], reset: true, fresh: false };
  return { d: [c[0] - p[0], c[1] - p[1]], reset: false, fresh: false };
}
function mapDelta(pm, cm) {
  const out = {}; let reset = false;
  for (const [k, v] of Object.entries(cm)) { const r = pairDelta(pm?.[k], v); if (!r.fresh) out[k] = r.d; reset ||= r.reset; }
  return { out, reset };
}

/** The row between two samples (pure). Counters that went down count as reset; load is the newer sample's. */
export function deltaRow(prev, cur, at, dtMs) {
  const r = pairDelta(prev.render, cur.render);
  const sk = mapDelta(prev.skip, cur.skip);
  const dr = mapDelta(prev.drop, cur.drop);
  return { type: 'row', at, dtMs, reset: r.reset || sk.reset || dr.reset, render: r.d, skip: sk.out, drop: dr.out, load: cur.load };
}

const LOG_RE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \w+: (.*)$/;
/** One host log line as a timeline event, or null (pure). Formats: libobs and app/host/src log lines. */
export function parseHostLogLine(line) {
  const m = LOG_RE.exec(line);
  if (!m) return null;
  const at = Date.parse(m[1]); const t = m[2];
  let x;
  if ((x = /^\[host\] scene activated: (\S+) on (H|V)$/.exec(t))) return x[2] === 'H' ? { at, kind: 'scene', detail: x[1] } : null; // H and V switch together
  if ((x = /^\[host\] replay (H|V) saved/.exec(t))) return x[1] === 'H' ? { at, kind: 'clip-save', detail: 'replay buffer saved' } : null;
  if ((x = /^\[host\] marker \((\w+)\)/.exec(t))) return { at, kind: 'marker', detail: x[1] };
  if ((x = /^Source (\S+) audio is lagging \(over by ([\d.]+) ms\)/.exec(t))) return { at, kind: 'audio-restart', detail: `${x[1]} +${x[2]} ms` };
  if (/^\[host\] graphics watchdog: (?!on\b)/.test(t) || /device (lost|removed)|DXGI_ERROR_DEVICE/i.test(t)) return { at, kind: 'graphics', detail: t.slice(0, 160) };
  if ((x = /^\[host\] preview thread: a message held the window thread (\d+) ms/.exec(t))) return { at, kind: 'ui-stall', detail: `${x[1]} ms` };
  if ((x = /^\[rtmp stream: '([^']+)'\] (Disconnected|Reconnect|Connection to .* failed)/i.exec(t))) return { at, kind: 'network', detail: `${x[1]} ${x[2]}` };
  return null;
}

const pct = (a, b) => (b > 0 ? (a / b) * 100 : null);
const r2 = (v) => (v === null ? null : Math.round(v * 100) / 100);
function sumPairs(target, src) { for (const [k, [a, b]] of Object.entries(src ?? {})) { const t = (target[k] ??= [0, 0]); t[0] += a; t[1] += b; } }
function worstOf(map, minFrames) {
  let w = null;
  for (const [k, [a, b]] of Object.entries(map)) { if (b < minFrames) continue; const p = pct(a, b); if (w === null || p > w.pct) w = { key: k, pct: p }; }
  return w;
}

/** The report from the rows and events of one stream (pure). */
export function buildReport({ startAt, endAt, rows, events, cfg }) {
  const mins = new Map();
  const total = { render: [0, 0], skip: {}, drop: {} };
  let resets = 0;
  for (const row of rows) {
    const i = Math.max(0, Math.floor((row.at - (row.dtMs ?? 0) / 2 - startAt) / 60000)); // the minute its span's middle is in
    const b = mins.get(i) ?? { minute: i, render: [0, 0], skip: {}, drop: {}, load: [] };
    b.render[0] += row.render[0]; b.render[1] += row.render[1];
    sumPairs(b.skip, row.skip); sumPairs(b.drop, row.drop);
    if (row.load) b.load.push(row.load);
    mins.set(i, b);
    total.render[0] += row.render[0]; total.render[1] += row.render[1];
    sumPairs(total.skip, row.skip); sumPairs(total.drop, row.drop);
    if (row.reset) resets++;
  }
  const loadOf = (list) => {
    const o = {};
    for (const k of ['gpuPct', 'encoderPct', 'encoderSessions', 'vramMB', 'cpuPct', 'fps']) {
      const v = list.map((l) => l[k]).filter(Number.isFinite);
      o[k] = v.length ? { avg: r2(v.reduce((a, b) => a + b, 0) / v.length), max: r2(Math.max(...v)), min: r2(Math.min(...v)) } : null;
    }
    return o;
  };
  const shares = (b) => {
    const s = worstOf(b.skip, cfg.minFrames); const d = worstOf(b.drop, cfg.minFrames);
    return {
      renderLagPct: b.render[1] >= cfg.minFrames ? r2(pct(b.render[0], b.render[1])) : null,
      encoderSkipPct: s ? r2(s.pct) : null, encoderSkipWorst: s?.key ?? null,
      networkDropPct: d ? r2(d.pct) : null, networkDropWorst: d?.key ?? null,
    };
  };
  const minutes = [...mins.values()].sort((a, b) => a.minute - b.minute).map((b) => {
    const s = shares(b);
    const bad = METRICS.filter((m) => s[m] !== null && s[m] > cfg.thresholds[m].badMinutePct);
    return { minute: b.minute, from: new Date(startAt + b.minute * 60000).toISOString(), ...s, bad, load: loadOf(b.load) };
  });
  const score = (m) => Math.max(...METRICS.map((k) => m[k] ?? 0));
  const win = cfg.eventWindowSec * 1000;
  const worst = minutes.filter((m) => score(m) > 0).sort((a, b) => score(b) - score(a) || a.minute - b.minute).slice(0, cfg.worstMinutes).map((m) => {
    const from = startAt + m.minute * 60000;
    return { ...m, events: events.filter((e) => e.at >= from - win && e.at < from + 60000 + win).map((e) => ({ at: new Date(e.at).toISOString(), kind: e.kind, detail: e.detail })) };
  });
  const overall = shares(total);
  const counts = {};
  for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  const badMinutes = minutes.filter((m) => m.bad.length).length;
  let level = 'smooth';
  if (METRICS.some((m) => overall[m] !== null && overall[m] > cfg.thresholds[m].poorPct)) level = 'poor';
  else if (badMinutes || METRICS.some((m) => overall[m] !== null && overall[m] > cfg.thresholds[m].smoothPct)) level = 'some-stutter';
  if (!rows.length) level = 'no-data';
  const report = {
    startAt: new Date(startAt).toISOString(), endAt: new Date(endAt).toISOString(), minutesLive: r2((endAt - startAt) / 60000),
    samples: rows.length, counterResets: resets, overall, level, badMinutes, eventCounts: counts, worst, minutes,
    thresholds: cfg.thresholds,
  };
  report.verdict = verdictOf(report);
  return report;
}

function verdictOf(r) {
  if (r.level === 'no-data') return 'No quality samples were taken for this stream.';
  const o = r.overall; const f = (v) => (v === null ? 'n/a' : `${v} %`);
  const nums = `late frames ${f(o.renderLagPct)}, encoder skips ${f(o.encoderSkipPct)}, network drops ${f(o.networkDropPct)}`;
  const worst = r.worst[0] ? `; worst at minute ${r.worst[0].minute}` : '';
  if (r.level === 'smooth') return `Smooth stream: ${nums}.`;
  if (r.level === 'some-stutter') return `Some stutter in ${r.badMinutes} of ${r.minutes.length} minutes: ${nums}${worst}.`;
  return `Poor stream, viewers likely saw stutter: ${nums}, ${r.badMinutes} of ${r.minutes.length} minutes bad${worst}.`;
}

/** Plain text version of the report (pure). */
export function reportText(r) {
  const L = [`Stream quality ${r.startAt} to ${r.endAt} (${r.minutesLive} min, ${r.samples} samples)`, r.verdict, ''];
  if (r.load) L.splice(2, 0, r.load); // D488 e: the load log's plain summary ("Top load: ...; frames dropped by: ...")
  L.push('Events: ' + (Object.entries(r.eventCounts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'));
  if (r.counterResets) L.push(`Counter resets (host restart or retried output): ${r.counterResets}`);
  L.push('', 'Worst minutes:');
  for (const m of r.worst) {
    const ld = m.load; const a = (x) => (x ? `${x.avg} (max ${x.max})` : 'n/a');
    L.push(`  minute ${m.minute} (${m.from}): late ${m.renderLagPct ?? 'n/a'} %, skip ${m.encoderSkipPct ?? 'n/a'} %${m.encoderSkipWorst ? ` (${m.encoderSkipWorst})` : ''}, drop ${m.networkDropPct ?? 'n/a'} %; GPU ${a(ld.gpuPct)} %, NVENC ${a(ld.encoderPct)} %, CPU ${a(ld.cpuPct)} %`);
    for (const e of m.events) L.push(`    ${e.at} ${e.kind} ${e.detail ?? ''}`);
  }
  L.push('', 'Per minute (late % / skip % / drop %):');
  for (const m of r.minutes) L.push(`  ${String(m.minute).padStart(3)}  ${m.renderLagPct ?? '-'} / ${m.encoderSkipPct ?? '-'} / ${m.networkDropPct ?? '-'}${m.bad.length ? '  BAD' : ''}`);
  return L.join('\n') + '\n';
}

const stampOf = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');

/** Reads the new lines of a growing log file (async, bounded per call); a new file starts at its end. */
export function createLogTail({ maxBytes = 1 << 20 } = {}) {
  let file = null; let off = 0; let rest = '';
  return {
    async read(f, { fromEnd = false } = {}) {
      if (!f) return [];
      if (f !== file) { file = f; rest = ''; off = fromEnd ? (await stat(f).catch(() => ({ size: 0 }))).size : 0; }
      const h = await open(f, 'r').catch(() => null);
      if (!h) return [];
      try {
        const { size } = await h.stat();
        if (size < off) off = 0;
        if (size <= off) return [];
        const n = Math.min(maxBytes, size - off);
        const buf = Buffer.alloc(n);
        const { bytesRead } = await h.read(buf, 0, n, off);
        off += bytesRead;
        const parts = (rest + buf.toString('utf8', 0, bytesRead)).split('\n');
        rest = parts.pop() ?? '';
        return parts.map((l) => l.replace(/\r$/, ''));
      } finally { await h.close().catch(() => {}); }
    },
    /** Forget the file: the next read starts where the file then ends (with fromEnd). */
    reset() { file = null; rest = ''; off = 0; },
  };
}

/**
 * createStreamQuality({ dataDir, cfg?, now?, log?, loadSummary? }) -> { tick({ outputs, host?, overlay?, state?, logLines? }, at?), event(kind, detail, at?), active(), due(at?), file() }
 * tick: one sample (host/overlay optional). state: { liveClipper, lagPaused, clipJob } from the launcher; a change is an event.
 * loadSummary() (D488 e, load-log.mjs): the load log's plain summary line, put into the report and its log line.
 */
export function createStreamQuality({ dataDir, cfg = loadStreamQuality(), now = Date.now, log = () => {}, loadSummary = null, prune = null, write = { append: appendFileSync, write: writeFileSync, mkdir: mkdirSync } } = {}) {
  const dir = path.join(dataDir, 'live', 'quality');
  let s = null; // { stamp, file, startAt, prev, prevAt, rows, events, lastLiveAt, lastState, lastGfx, lastFx }
  const line = (o) => { try { write.append(s.file, JSON.stringify(o) + '\n'); } catch { /* the stream wins */ } };
  const addEvent = (kind, detail, at) => { if (!s) return; const e = { at, kind, detail: detail ?? null }; s.events.push(e); line({ type: 'event', ...e }); };
  const finish = (at) => {
    if (!s) return null;
    line({ type: 'end', at });
    let report = null;
    try {
      report = buildReport({ startAt: s.startAt, endAt: s.lastLiveAt, rows: s.rows, events: s.events, cfg });
      let load = null;
      try { load = typeof loadSummary === 'function' ? loadSummary() : null; } catch { load = null; }
      if (typeof load === 'string' && load) report.load = load.slice(0, 1000);
      const base = path.join(dir, s.stamp);
      write.write(`${base}.report.json`, JSON.stringify(report, null, 2));
      write.write(`${base}.report.txt`, reportText(report));
      log(`stream quality: ${report.verdict}${report.load ? ` ${report.load}` : ''} (report ${s.stamp}.report.txt)`);
    } catch (e) { log(`stream quality: report not written (${String(e?.message ?? e).slice(0, 120)})`); }
    s = null;
    return report;
  };
  return {
    active: () => s !== null,
    file: () => s?.file ?? null,
    due: (at = now()) => !s || at - s.prevAt >= cfg.sampleSec * 1000 * 0.95,
    event(kind, detail, at = now()) { addEvent(kind, detail, at); },
    tick({ outputs, host = null, overlay = null, state = null, logLines = [] } = {}, at = now()) {
      try {
        const cur = sampleOf(outputs, host, overlay);
        if (!cur.live) {
          if (s && at - s.lastLiveAt >= cfg.endGraceSec * 1000) return { ended: finish(at) };
          return null;
        }
        if (!s) {
          try { write.mkdir(dir, { recursive: true }); } catch { /* reported by the append */ }
          const gone = pruneQuality(dir, cfg.keepDays, at, prune ?? undefined);
          if (gone) log(`stream quality: removed ${gone} file(s) older than ${cfg.keepDays} days`);
          const stamp = stampOf(at);
          s = { stamp, file: path.join(dir, `${stamp}.jsonl`), startAt: at, prev: cur, prevAt: at, rows: [], events: [], lastLiveAt: at, lastState: null, lastGfx: cur.gfx, lastFx: cur.effects };
          line({ type: 'start', at, sinks: (outputs?.sinks ?? []).filter((x) => x.kind === 'stream' && LIVE.has(x.state) && x.bandwidthTest !== true).map((x) => String(x.id)) });
          log(`stream quality: recording the timeline (${path.basename(s.file)})`);
        }
        s.lastLiveAt = at;
        for (const l of logLines) { const e = parseHostLogLine(l); if (e && e.at >= s.startAt - 60000) addEvent(e.kind, e.detail, e.at); }
        if (state) {
          for (const [k, v] of Object.entries(state)) if (s.lastState && s.lastState[k] !== v) addEvent(k, v === null ? 'none' : String(v), at);
          s.lastState = { ...state };
        }
        for (const k of ['stalls', 'deviceLosses', 'deviceRebuilds']) {
          const a = s.lastGfx?.[k]; const b = cur.gfx[k];
          if (Number.isFinite(a) && Number.isFinite(b) && b > a) addEvent('graphics', `${k} +${b - a}`, at);
        }
        if (cur.gfx.stalls !== null) s.lastGfx = cur.gfx;
        if (Number.isFinite(s.lastFx) && Number.isFinite(cur.effects) && cur.effects > s.lastFx) addEvent('effects', `+${cur.effects - s.lastFx}`, at);
        if (cur.effects !== null) s.lastFx = cur.effects;
        if (at - s.prevAt >= cfg.sampleSec * 1000 * 0.95) {
          const row = deltaRow(s.prev, cur, at, at - s.prevAt);
          s.rows.push(row); line(row);
          s.prev = cur; s.prevAt = at;
        }
        return null;
      } catch (e) { log(`stream quality: sample skipped (${String(e?.message ?? e).slice(0, 120)})`); return null; }
    },
    /** Ends a running timeline now (studio closing). */
    end(at = now()) { return finish(at); },
  };
}
