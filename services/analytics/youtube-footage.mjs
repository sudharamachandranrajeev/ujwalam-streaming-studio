// SPDX-License-Identifier: GPL-3.0-or-later
// Phase 6i S1 (D475): is a clip, or its footage, already on YouTube? The Instagram-winner promoter asks this before a
// Reel goes to YouTube: YouTube gets only winners that were never on the channel. Node stdlib only; reads only.
//
//   youtubeCheck({ dataDir, flagOn?, promotedIds?, configFile? }) -> { why(postId) -> null | code }  (the ledger is read once, at the call)
//
// Codes:
//   'on-youtube'         the same video (same sha256) is on YouTube: the post ledger has it uploaded to a YouTube target
//                        (scheduled uploads count: they will be public), or it waits in the YouTube upload queue (not
//                        failed), or it was promoted to YouTube before.
//   'footage-on-youtube' the used-footage ledger (D466, <data>/clips/footage-ledger.sqlite, owned by the clip worker; read
//                        here read-only) says the clip shares more than limits.postedToleranceSec of source seconds with a
//                        short-form video that is on YouTube (or going there, as above). Another layout of the same clip
//                        counts too (same ledger output). Unlike the render-time rule there is no 30-day window: a repeat
//                        on the same channel is a repeat whenever it was posted. Long videos are left out, as at render
//                        time (a long highlights video holds its session's best moments by design).
//   'footage-unknown'    the footage ledger exists but cannot be read: not promoted (fail closed; checked again next day).
// Only while the flag no-repeated-footage is on (flagOn); off: only the same-video check. A clip the footage ledger does
// not know (made before the ledger and not backfilled) passes the footage check: UNVERIFIED for such clips.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FOOTAGE_CONFIG = path.join(REPO, 'data', 'clip', 'footage-ledger.json');
export const FOOTAGE_DB = path.join('clips', 'footage-ledger.sqlite');
export const FOOTAGE_FLAG = 'no-repeated-footage';
/** Post-ledger states that mean "on the channel" (approved alone is not: under instagram-winners it waits for Instagram). */
const ON_CHANNEL = new Set(['uploaded', 'scheduled', 'posted']);
const SHA = /^[0-9a-f]{64}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const sha16Of = (postId) => String(postId ?? '').split('.')[0].toLowerCase();

/** Seconds two pieces share (the same rule as footage_ledger.py overlap): source clock for the same recording, else the
 *  wall clock when both know it, else 0. */
export function overlapSec(a, b) {
  if (a.rec != null && a.rec === b.rec) return Math.max(0, Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0));
  if (a.w0 != null && b.w0 != null) return Math.max(0, Math.min(a.w1, b.w1) - Math.max(a.w0, b.w0));
  return 0;
}

/** The pieces of one output with overlaps inside it joined per recording (footage_ledger.py merged). */
function merged(spans) {
  const out = [];
  for (const s of [...spans].sort((x, y) => String(x.rec).localeCompare(String(y.rec)) || x.t0 - y.t0)) {
    const p = out[out.length - 1];
    if (p && p.rec === s.rec && s.t0 <= p.t1) {
      if (s.t1 > p.t1) { if (p.w0 != null && s.w1 != null) p.w1 = s.w1; p.t1 = s.t1; }
    } else out.push({ ...s });
  }
  return out;
}

export function sharedSec(a, b) {
  const x = merged(a); const y = merged(b);
  let n = 0; for (const s of x) for (const u of y) n += overlapSec(s, u);
  return n;
}

/** What is on YouTube, or going there: full sha256 values. */
function youtubeShas(dataDir, platformOf, promotedIds) {
  const led = readJson(path.join(dataDir, 'posting', 'ledger.json'));
  const entries = isPlain(led?.entries) ? Object.values(led.entries).filter(isPlain) : [];
  const shaBy16 = new Map();
  for (const e of entries) if (typeof e.sha256 === 'string' && SHA.test(e.sha256)) shaBy16.set(e.sha256.slice(0, 16), e.sha256);
  const on = new Set(); const on16 = new Set();
  const add16 = (s16) => { on16.add(s16); const full = shaBy16.get(s16); if (full) on.add(full); };
  for (const e of entries) {
    if (typeof e.sha256 !== 'string' || !SHA.test(e.sha256) || platformOf(e.target) !== 'youtube') continue;
    if (ON_CHANNEL.has(e.status)) { on.add(e.sha256); on16.add(e.sha256.slice(0, 16)); }
  }
  const q = readJson(path.join(dataDir, 'posting', 'upload-queue.json'));
  const items = Array.isArray(q?.items) ? q.items : isPlain(q?.items) ? Object.values(q.items) : [];
  for (const i of items) if (isPlain(i) && typeof i.id === 'string' && i.state !== 'failed' && platformOf(i.id.split('.').slice(1).join('.')) === 'youtube') add16(sha16Of(i.id));
  for (const id of promotedIds ?? []) add16(sha16Of(id));
  return { on, on16, shaBy16 };
}

/** The footage ledger, read-only: { outputsBySha: Map(sha -> Set(outputId)), spans: Map(outputId -> [span]), kind: Map }.
 *  null when there is no ledger file; throws when it cannot be read. */
function readFootage(file) {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const kind = new Map(db.prepare('SELECT id, kind FROM output').all().map((r) => [r.id, r.kind]));
    const outputsBySha = new Map();
    for (const r of db.prepare('SELECT output_id, sha256 FROM file WHERE sha256 IS NOT NULL').all()) {
      const s = String(r.sha256).toLowerCase();
      for (const k of [s, s.slice(0, 16)]) { if (!outputsBySha.has(k)) outputsBySha.set(k, new Set()); outputsBySha.get(k).add(r.output_id); }
    }
    const spans = new Map();
    for (const r of db.prepare('SELECT output_id, rec, t0, t1, w0, w1 FROM segment').all()) {
      if (!spans.has(r.output_id)) spans.set(r.output_id, []);
      spans.get(r.output_id).push({ rec: r.rec, t0: r.t0, t1: r.t1, w0: r.w0, w1: r.w1 });
    }
    return { kind, outputsBySha, spans };
  } finally { db.close(); }
}

export function youtubeCheck({ dataDir, flagOn = true, promotedIds = [], configFile = FOOTAGE_CONFIG } = {}) {
  const cfg = readJson(configFile) ?? {};
  const plat = isPlain(cfg?.posted?.targetPlatform) ? cfg.posted.targetPlatform : { 'youtube-shorts': 'youtube', 'youtube-video': 'youtube' };
  const platformOf = (t) => (typeof t === 'string' ? plat[t] ?? (t.startsWith('youtube') ? 'youtube' : t) : null);
  const tol = Number.isFinite(cfg?.limits?.postedToleranceSec) ? cfg.limits.postedToleranceSec : 1;
  const shortForm = new Set(Array.isArray(cfg?.shortForm) ? cfg.shortForm : ['short', 'live-clip', 'match-reel', 'impact-play', 'montage', 'beatdrop']);
  const yt = youtubeShas(dataDir, platformOf, promotedIds);
  let fl = null; let unreadable = false;
  if (flagOn) { try { fl = readFootage(path.join(dataDir, FOOTAGE_DB)); } catch { unreadable = true; } }
  // The short-form outputs on YouTube, and their pieces.
  const postedOut = new Set();
  if (fl) for (const s of yt.on) for (const o of fl.outputsBySha.get(s) ?? []) if (shortForm.has(fl.kind.get(o))) postedOut.add(o);
  const postedSpans = fl ? merged([...postedOut].flatMap((o) => fl.spans.get(o) ?? [])) : [];
  return {
    why(postId) {
      const s16 = sha16Of(postId);
      if (yt.on16.has(s16)) return 'on-youtube';
      if (!flagOn) return null;
      if (unreadable) return 'footage-unknown';
      if (!fl) return null;
      const mine = [...(fl.outputsBySha.get(yt.shaBy16.get(s16) ?? s16) ?? [])];
      if (!mine.length) return null; // not in the footage ledger (UNVERIFIED: made before it and not backfilled)
      if (mine.some((o) => postedOut.has(o))) return 'footage-on-youtube'; // another layout of the same clip
      const spans = mine.flatMap((o) => fl.spans.get(o) ?? []);
      return sharedSec(spans, postedSpans) > tol ? 'footage-on-youtube' : null;
    },
  };
}
