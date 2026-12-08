// SPDX-License-Identifier: GPL-3.0-or-later
// D498: re-make the post copies (packages) that the storage tidy removed while an Instagram or YouTube job still waited
// for them (docs/evidence/2026-12-06-instagram-packages-missing.md). Node stdlib only.
//   findMissingPackages({ dataDir })  -> reads only: every queue job not done whose ledger entry is known but whose package
//                                         is gone, with the clip's surviving copy (same SHA-256) or the reason none is usable
//   repackageMissing({ dataDir, apply, requeue, ... }) -> with apply: true, re-makes each found package with the normal
//                                         packager (packageUploads) into the folder the ledger names; nothing else changes
// CLI: node services/posting/cli.mjs repackage-missing [--apply] [--requeue] [--data-dir DIR]  (check only without --apply)
// Rules:
//   - Where a copy is found: the clips-folder file of the uploads.json row (when still there), else the clip maker's run
//     folder copy the footage ledger records (<dataDir>\clips\runs\...; a path from an older data folder is read at the
//     same place under this data folder). A copy counts only when its SHA-256 is the ledger's.
//   - The run's published.json (clipper.publish) names the clips-folder file each run copy was published as; its
//     uploads.json row (or the published entry itself) gives the kind, length, facts and choices, so the packager makes
//     the same target and the same folder. The run copy is staged under that name in a scratch folder (its change time
//     kept, for the music rule) and packaged with a throwaway ledger: the real ledger entry (uploaded, video id, publish
//     time) is never rewritten. The new post.json names the original clips-folder file as its source (not the stage).
//   - Music (user 2026-12-06): only a post whose clip has its own music record and does not carry the made-here synth
//     bed is made again; the rest are skipped with a plain reason (musicSkip).
//   - Nothing is posted. --requeue only puts the Instagram jobs that failed for a missing package back to waiting.
//   - Run it with the studio closed: the studio writes the same ledger and queues.
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MUSIC_SIDECAR, trustedRow } from './clips-source.mjs';
import { LEDGER_NAME, createPostStore, packageUploads, postId, sha256File } from './index.mjs';
import { legacyContext, legacyFor, legacyMadeHere, musicCredit, musicOf, readProvenanceSince, renderMusic } from './post-text.mjs';
import { IG_QUEUE_NAME, queueInstagramNow } from './instagram-queue.mjs';
import { queueEntries } from './queue-entries.mjs';
import { postPackagesFolder } from '../studio-ui/user-settings.mjs';

const UP_QUEUE = 'upload-queue.json';
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const norm = (p) => path.resolve(p).toLowerCase();
const realFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const items = (f) => queueEntries(readJson(f)) ?? [];
const RUNS_TAIL = /[\\/]clips[\\/]runs[\\/](.+)$/i;

/** A footage-ledger path at the same place under this data folder (the folder moved in D481). */
export function underRuns(dataDir, p) {
  const m = RUNS_TAIL.exec(String(p ?? ''));
  if (!m || m[1].split(/[\\/]/).includes('..')) return null;
  return path.join(dataDir, 'clips', 'runs', m[1]);
}

/** The footage ledger's file paths for one SHA-256 (read-only). */
function footagePaths(dataDir, sha) {
  const f = path.join(dataDir, 'clips', 'footage-ledger.sqlite');
  if (!existsSync(f)) return [];
  let db;
  try { db = new DatabaseSync(f, { readOnly: true }); return db.prepare('SELECT path FROM file WHERE sha256 = ?').all(sha).map((r) => r.path); } catch { return []; } finally { try { db?.close(); } catch { /* read only */ } }
}

/** The published.json entry a run copy (<scope>\clips\<id>\<layout>.mp4) was published as, or null. */
function publishedEntry(runFile) {
  const layout = path.basename(runFile, path.extname(runFile));
  const id = path.basename(path.dirname(runFile));
  const scope = path.dirname(path.dirname(path.dirname(runFile)));
  const pub = readJson(path.join(scope, 'published.json'));
  return Array.isArray(pub?.files) ? pub.files.find((x) => isPlain(x) && x.id === id && x.layout === layout && typeof x.file === 'string') ?? null : null;
}

/**
 * The row the packager gets: the row's music fields as the normal packaging run trusts them (clips-source.mjs
 * trustedRow). A run copy with no sidecar reads as unknown there (the D481 move gave it a new creation time): the run's
 * own render.json record of that clip decides then, as packageRun trusts it (what clipper.publish wrote the sidecar
 * from). No record: the packager holds it (music-unknown), never guessed.
 */
function rowFor(f, file, since) {
  const row = { ...trustedRow(f.row, file, since), file, run: f.run, posted: [] };
  delete row.supersededBy;
  if (f.from === 'run-folder' && row.montageMusic === undefined && (row.music === undefined || row.music?.source === 'unknown')) {
    const rm = renderMusic(readJson(path.join(path.dirname(path.dirname(path.dirname(f.source))), 'render.json')), path.basename(path.dirname(f.source)));
    if (rm) row.music = rm;
  }
  return row;
}

/**
 * Reads only. -> [{ id, queues: ['instagram'|'youtube'], igState, igReason, sha256, target, dir, run, ok, reason?, source?,
 * row?, music? }]. music: what the packager's music rule (D414) would say: 'credit' | 'none' | 'refuse' (held).
 */
export async function findMissingPackages({ dataDir }) {
  const store = createPostStore({ ledgerFile: path.join(dataDir, 'posting', LEDGER_NAME), dataDir });
  const ig = items(path.join(dataDir, 'posting', IG_QUEUE_NAME)).filter((i) => i.state !== 'done' && i.state !== 'dropped');
  const yt = items(path.join(dataDir, 'posting', UP_QUEUE)).filter((i) => i.state !== 'done');
  const want = new Map();
  for (const i of ig) want.set(i.id, { queues: ['instagram'], igState: i.state, igReason: i.reason ?? null });
  for (const i of yt) { const w = want.get(i.id); if (w) w.queues.push('youtube'); else want.set(i.id, { queues: ['youtube'], igState: null, igReason: null }); }
  const entries = store.ledger.list().filter((e) => isPlain(e) && typeof e.sha256 === 'string' && typeof e.target === 'string');
  const uploads = readJson(path.join(dataDir, 'clips', 'uploads.json'));
  const rows = Array.isArray(uploads?.files) ? uploads.files.filter((r) => isPlain(r) && typeof r.file === 'string') : [];
  const ctx = { pass: legacyMadeHere(dataDir), since: readProvenanceSince(dataDir) }; // reads only (never makes the start)
  const out = [];
  for (const [id, w] of want) {
    if (!store.missing(id)) continue; // its package is there, or the ledger does not know it
    const e = entries.find((x) => postId(x) === id);
    const pkgRel = path.relative(postPackagesFolder(dataDir), path.resolve(e.dir)).split(path.sep);
    const run = pkgRel.length >= 3 && pkgRel[0] !== '..' ? pkgRel[0] : null;
    const kind = run ? pkgRel[1].replace(/-[0-9a-f]{16}$/, '') : null;
    const item = { id, ...w, sha256: e.sha256, target: e.target, dir: e.dir, status: e.status, run, ok: false };
    out.push(item);
    if (!run) { item.reason = 'package-outside-data-folder'; continue; }
    // 1. the clips-folder file of a row of the same run and kind, when it is still there
    for (const r of rows.filter((x) => x.run === run && x.kind === kind && realFile(x.file))) {
      if (await sha256File(r.file) === e.sha256) { Object.assign(item, { ok: true, source: path.resolve(r.file), from: 'clips-folder', row: r }); break; }
    }
    if (item.ok) continue;
    // 2. the clip maker's own copy in the run folder (footage ledger), published under a clips-folder name
    let why = 'no-copy';
    for (const fp of footagePaths(dataDir, e.sha256)) {
      const f = underRuns(dataDir, fp);
      if (!f || !realFile(f)) continue;
      if (await sha256File(f) !== e.sha256) { why = 'copy-changed'; continue; }
      const pub = publishedEntry(f);
      if (!pub) { why = 'no-publish-record'; continue; }
      const row = rows.find((r) => norm(r.file) === norm(pub.file)) ?? { file: pub.file, kind: pub.kind, label: pub.label, seconds: pub.seconds, run, posted: [], ...(isPlain(pub.choices) ? { choices: pub.choices } : {}), ...(pub.thumbnail === true ? { thumbnail: true } : {}) };
      Object.assign(item, { ok: true, source: f, from: 'run-folder', row });
      break;
    }
    if (!item.ok) { item.reason = why; continue; }
    const row = rowFor(item, item.source, ctx.since);
    const mm = musicOf(row, { legacyMadeHere: legacyFor(ctx, item.source) });
    item.music = musicCredit(mm).use;
    item.musicSource = isPlain(row.music) && typeof row.music.source === 'string' ? row.music.source : null;
    // a record of its own (render, sidecar or montage pick); the legacy rule alone is not a record
    item.musicRecord = row.montageMusic !== undefined || (item.musicSource !== null && item.musicSource !== 'unknown');
  }
  return out;
}

/** User 2026-12-06: only posts with a music record of their own and without the made-here synth bed are made again. */
export const MUSIC_SKIP_TEXT = {
  'no-music-record': 'no record of the clip\'s music survives, so it is left out',
  'made-here-synth-bed': 'the clip carries the made-here synth bed (banned 2026-12-03), so it is left out',
};
/** -> null (make it) | 'no-music-record' | 'made-here-synth-bed'. Only for items with a usable copy. */
export function musicSkip(f) {
  if (f.musicSource === 'generated') return 'made-here-synth-bed';
  if (!f.musicRecord) return 'no-music-record';
  return null;
}

/**
 * opts: { dataDir, apply = false, requeue = false, profile?, ffmpeg?, stageRoot?, log? } -> { found, made: [{ id, dir }],
 * skipped: [{ id, reason }], requeued: [id] }. Without apply it only reads (the same as findMissingPackages).
 */
export async function repackageMissing(opts) {
  const { dataDir, apply = false, requeue = false } = opts;
  const log = opts.log ?? (() => {});
  const found = await findMissingPackages({ dataDir });
  const made = []; const skipped = [];
  for (const f of found) {
    if (!f.ok) { skipped.push({ id: f.id, reason: f.reason }); continue; }
    const why = musicSkip(f);
    if (why) { f.keep = false; f.skipReason = why; skipped.push({ id: f.id, reason: why }); } else f.keep = true;
  }
  const requeued = [];
  if (!apply) return { found, made, skipped, requeued };
  const stageRoot = opts.stageRoot ?? path.join(dataDir, 'posting', '.repackage');
  mkdirSync(stageRoot, { recursive: true });
  const since = legacyContext(dataDir).since;
  for (const f of found.filter((x) => x.ok && x.keep)) {
    const stage = mkdtempSync(path.join(stageRoot, 'r-'));
    try {
      let staged = f.source;
      if (f.from === 'run-folder') {
        // A hard link under the published name, as clipper.publish made it ("how": "link"): the same file, so its times
        // (the music rule's legacy check) are the clip's own. Another volume: a copy, and the music rule decides.
        staged = path.join(stage, path.basename(f.row.file));
        try { linkSync(f.source, staged); } catch { copyFileSync(f.source, staged); }
        const side = `${f.source}${MUSIC_SIDECAR}`;
        if (realFile(side)) copyFileSync(side, `${staged}${MUSIC_SIDECAR}`);
      }
      if (await sha256File(staged) !== f.sha256) { skipped.push({ id: f.id, reason: 'copy-mismatch' }); continue; }
      if (existsSync(f.dir)) { skipped.push({ id: f.id, reason: 'folder-exists' }); continue; }
      const row = rowFor(f, staged, since);
      const r = await packageUploads({ dataDir, ledgerFile: path.join(stage, 'ledger.json'), rows: [row], profile: opts.profile ?? {}, ffmpeg: opts.ffmpeg, flags: { isOn: () => true } });
      const p = r.packaged[0];
      if (!p) { skipped.push({ id: f.id, reason: `packager:${r.skipped[0]?.reason ?? 'none'}` }); continue; }
      if (norm(p.dir) !== norm(f.dir) || p.target !== f.target) {
        // not where the ledger looks: removed again, nothing half-made stays
        rmSync(p.dir, { recursive: true, force: true });
        skipped.push({ id: f.id, reason: p.target !== f.target ? 'target-differs' : 'folder-differs' });
        continue;
      }
      const pj = path.join(p.dir, 'post.json');
      const doc = JSON.parse(readFileSync(pj, 'utf8'));
      doc.source = { ...doc.source, file: path.resolve(f.row.file) }; // the original clips-folder name, never the stage
      doc.repackaged = { at: new Date().toISOString(), from: f.from, why: 'D498' };
      writeFileSync(`${pj}.tmp`, JSON.stringify(doc, null, 2)); renameSync(`${pj}.tmp`, pj);
      made.push({ id: f.id, dir: p.dir });
      log(`repackage: ${f.id} made again from the ${f.from === 'run-folder' ? 'run folder copy' : 'clips folder file'}`);
      if (requeue && f.queues.includes('instagram') && f.igState === 'failed' && ['unknown-post', 'package-missing'].includes(f.igReason)) {
        queueInstagramNow(dataDir, f.id); requeued.push(f.id);
      }
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  try { rmdirSync(stageRoot); } catch { /* not empty or gone */ }
  return { found, made, skipped, requeued };
}
