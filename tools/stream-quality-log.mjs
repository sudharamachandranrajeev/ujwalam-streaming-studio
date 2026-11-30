#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// One-off reader (D468): the timing a finished host log already has. Prints the timeline events (same parser as the
// live stream quality timeline, services/studio-ui/stream-quality.mjs) relative to the first stream connect, the
// end-of-stream libobs totals, and counts per kind and per source. Read-only; reads the file named on the command line.
//   node tools/stream-quality-log.mjs <host-*.log>
import { readFileSync } from 'node:fs';
import { parseHostLogLine } from '../services/studio-ui/stream-quality.mjs';

const file = process.argv[2];
if (!file) { console.log('usage: node tools/stream-quality-log.mjs <host-*.log>'); process.exit(2); }
const lines = readFileSync(file, 'utf8').split(/\r?\n/);
let start = null; let stop = null;
const events = []; const totals = [];
for (const l of lines) {
  const ts = /^(\S+Z) /.exec(l)?.[1];
  if (ts && start === null && /Connecting to RTMP URL/.test(l)) start = Date.parse(ts);
  if (ts && /User stopped the stream/.test(l)) stop = Date.parse(ts);
  if (/lagged frames due to rendering|skipped frames due to encoding/.test(l)) totals.push(l.replace(/^(\S+Z) \w+: /, '$1 '));
  const e = parseHostLogLine(l);
  if (e) events.push(e);
}
const rel = (at) => (start === null ? '' : `${at < start ? '-' : '+'}${(Math.abs(at - start) / 60000).toFixed(2)} min`);
console.log(`stream start ${start ? new Date(start).toISOString() : 'none'}, stop ${stop ? new Date(stop).toISOString() : 'none'}`);
console.log('\nEvents:');
for (const e of events) console.log(`  ${new Date(e.at).toISOString()} ${rel(e.at).padStart(12)}  ${e.kind}  ${e.detail ?? ''}`);
const by = {}; const src = {};
for (const e of events) {
  by[e.kind] = (by[e.kind] ?? 0) + 1;
  if (e.kind === 'audio-restart') { const k = e.detail.split(' ')[0].replace(/-copy(-\d+)?$/, ''); src[k] = (src[k] ?? 0) + 1; }
}
const during = events.filter((e) => start !== null && e.at >= start && (stop === null || e.at <= stop));
console.log('\nCounts (whole log):', JSON.stringify(by));
console.log('Counts (while live):', JSON.stringify(during.reduce((a, e) => ({ ...a, [e.kind]: (a[e.kind] ?? 0) + 1 }), {})));
console.log('Audio restarts per layer (copies folded):', JSON.stringify(src));
console.log('\nEnd-of-output totals:');
for (const t of totals) console.log(`  ${t}`);
