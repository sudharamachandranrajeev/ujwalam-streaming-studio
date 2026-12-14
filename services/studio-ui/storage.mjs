// SPDX-License-Identifier: GPL-3.0-or-later
// Storage manager (ST1-ST4, D469; plan docs/plan/2026-11-30-storage-and-socials-plan.md "Storage manager"). Node stdlib
// only. Settings > Storage shows how much room each kind of Ujwalam data takes, what it is in plain words and what is
// safe to remove; one click clears a category (D332: no typed phrase, no "are you sure"). The automatic tidy (flag
// storage-auto-tidy, ON by default: user-requested) clears the safe kinds after each clip job and at start-up.
//
//   GET  /ui/api/storage[?fresh=1]   { on, live, scanning, at, categories: [{ id, name, what, safe, bytes, files,
//                                      removable: { bytes, count }, clearable, kept: { reason: count } }], last }
//   POST /ui/api/storage/clear { category }  200 { freedBytes, removed, kept, message } | 409 { error, message } | 400
//
// Categories (the measured layout of 2026-11-30; dataDir = <data root>\core):
//   runs           <dataDir>\clips\runs\<run>: clip run folders. Offered only when every reel of the run (clips\uploads.json
//                  rows of that run) is posted, superseded or deleted from the clips folder, no post of it is waiting
//                  (posting ledger not uploaded/rejected, upload or Instagram queue not done), it is not on the Keep for
//                  labelling list and nothing in it changed for runs.minAgeDays. A run with no known reels is kept.
//   intermediates  attempt-* and tmp* folders and *.part files inside the run folders, older than minAgeHours.
//   packages       <dataDir>\posting\packages: post copies already uploaded to YouTube (ledger status uploaded) more
//                  than afterDays ago (0: at once, user 2026-12-04; a scheduled upload counts), nothing queued for
//                  them, and posted on Instagram when the Instagram queue is in use.
//   versions       <install root>\<X.Y.Z> or <X.Y.Z-alpha.N>: app versions other than the running one, current.txt's and
//                  previous.txt's (the rollback one), with a version-folder install (1.0.2/1.0.3: current.txt beside
//                  the running version). A one-folder install (1.0.4 on, D481: ujwalam-install.json, the program in
//                  <install root>\program, replaced in place by each setup) uses no version folder: what the change to
//                  one folder left is offered (D482): a folder with a version name directly in the install root that
//                  holds release.json or is empty, and .setup-old-<version> (a version folder the installer moved aside
//                  and did not finish deleting). Never anything else, never program\ or data\.
//   setup          <install root>\.setup-* and .staging-*: installer unpack folders older than minAgeHours (also the
//                  old program folder .setup-old-program that a stopped one-folder setup left; .setup-old-<version> is
//                  under versions in a one-folder install).
//   logs           *.log, *.txt and rotated *.log.N / *.jsonl.N files in <dataDir>\logs, <data root>\host\logs and the
//                  run-*.log files in <dataDir>\clips, older than olderThanDays. Live .jsonl files are never touched.
//   caches         the browser layer's caches under <data root>\host (rebuilt by themselves); a folder in use is kept.
//   models         <data root>\models: shown, NEVER offered for removal.
// Storage optimiser (D497, plan docs/plan/2026-12-06-storage-optimiser.md) adds, on the same page and code:
//   recordings     the recordings folder's top-level video files. Offered only what Delete clipped recordings (D403,
//                  recording-cleanup.mjs cleanupPlan) proves processed; never one named by <dataDir>\clips\pending-
//                  recording.json (D494), a clip job, the Keep for labelling list, or while a clip job exists. The clear
//                  runs recording-cleanup's own runRecordingCleanup (same gates, same deleted-recordings.jsonl).
//   replays        <recordings>\replay\replay-<H|V>-<stamp>.mkv saves older than the keep days (and never newer than 6 hours);
//                  never while a clip job or the live clipper is on, nor one a live-clips saves.jsonl still names.
//   clips          posted reels in the clips folder, older than the keep days: the uploads row says posted or the posting
//                  ledger has the same bytes uploaded with a video id; never one with a waiting post or a queue entry.
//   snapwork       <dataDir>\posting\snap3d-work\j-* kill-snap render folders older than snapWork.minAgeHours.
//   backups        <data root>\backup: shown, NEVER offered. The learning store, settings, profile and models are in no
//                  category at all.
// The user's limits (Settings > Storage) are <dataDir>\storage\limits.json: keepDays (posted clips and replays), maxGB
// (0 = no cap: when the page's total is over it, the automatic tidy also clears clips and replays inside the keep days,
// down to a 6 hour floor, until it is under).
// Rules (D405, the same as services/studio-ui/recording-cleanup.mjs and services/posting/delete-uploaded.mjs):
//   - never while live or recording (outputs.status read first; unknown = refused), and checked again right before
//     each item (a synchronous gate, no await between it and the move);
//   - run folders and their intermediates never while a clip job runs, waits or is queued;
//   - only inside the category's own folder (by real path; a junction or link that leads out is refused). versions
//     and setup are the one exception to "inside the data dir": only folders named by the installer's own patterns,
//     directly inside the install root that current.txt or ujwalam-install.json marks;
//   - unchanged since the scan the page showed (newest change time and size; a changed item is kept);
//   - a folder is moved by one rename into <root>\.ujwalam-deleting first (Windows refuses the rename while a program
//     has a file in it open: kept as in use), then removed; a file goes through services/common/safe-delete.mjs;
//   - the footage ledger (<dataDir>\clips\footage-ledger.sqlite) and every other database, queue, schedule, ledger
//     and label file are never in any category (ST4: removing a video never removes its ledger rows).
// Each clear: one line in <dataDir>\storage\cleared.jsonl ({ category, removed, freedBytes, kept, auto, at }) and one
// task bar line "Freed X GB".
import { appendFileSync, createReadStream, existsSync, unlinkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROGRAM_DIR, layoutOf } from '../common/install-root.mjs';
import { holdingDir, safeDeleteFile } from '../common/safe-delete.mjs';
import { KEPT_WORDS, cleanupPlan, gNameOf, keptWords, pendingMarker, readKeepList, recordingSpans, runRecordingCleanup, statusActive } from './recording-cleanup.mjs';
import { postPackagesFolder, readSettings, replaysFolder } from './user-settings.mjs';

export const STORAGE_FLAG = 'storage-auto-tidy';
export const ROUTE = '/ui/api/storage';
export const CLEAR_ROUTE = '/ui/api/storage/clear';
export const LIMITS_ROUTE = '/ui/api/storage/limits';
export const USER_LIMITS = 'limits.json';
const VIDEO_RE = /\.(mp4|mov|mkv|webm|m4v|flv|ts)$/i;
const FLOOR_MS = 6 * 3_600_000; // nothing newer than this is ever removed, whatever the keep days
export const CLEARED_LOG = 'cleared.jsonl';
const LOCK_FILE = 'clearing.lock';
const LOCK_STALE_MS = 30 * 60_000;
export const TIDY_STATE = 'tidy-state.json';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LIMITS_FILE = path.join(REPO, 'data', 'studio', 'storage.json');
const HERE_INSTALL = REPO; // the running build's folder (<install root>\program, or <install root>\<version>) when installed
/** The installer's own version folder names (tools/package/Install-Ujwalam.ps1 $verRe). */
export const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-alpha\.[0-9]+)?(\.replaced-[0-9]{8}-[0-9]{6})?$/; // "X.Y.Z" from 1.0.0 on
// .setup-old-<version> too (a version folder the installer moved aside, D481): dots and + allowed.
const SETUP_RE = /^\.(setup|staging)-[A-Za-z0-9_.+-]{1,80}$/;
/** Prefix of a folder the installer moved aside before deleting it (tools/package/inno-post.mjs ASIDE_PREFIX). */
const ASIDE_PREFIX = '.setup-old-';
const ATTEMPT_RE = /^(attempt-[A-Za-z0-9_]{1,40}|tmp[A-Za-z0-9_]{4,40})$/;
const LOG_RE = /(\.(log|txt)|\.log\.\d{1,3}|\.jsonl\.\d{1,3})$/i;
const HOLD = '.ujwalam-deleting';
const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const DAY = 86_400_000; const HOUR = 3_600_000;

export const CATEGORIES = Object.freeze([
  { id: 'recordings', name: 'Raw recordings', what: 'The full stream recordings (one file for the wide video and one for the tall video).', safe: 'Recordings whose clips, reels and montages are all made. One whose long video, reels or clip job did not work waits 3 days first (a failed clip job is tried again twice by itself); one never clipped gets its clips made first. Recordings in use, waiting for a clip job or kept for labelling stay. Deleted by themselves too, off air.' },
  { id: 'replays', name: 'Replay files', what: 'Short instant-replay saves the replay buffer wrote while you streamed.', safe: 'Saves older than your keep days, and saves a finished clip job already used. Saves a clip may still need stay.' },
  { id: 'clips', name: 'Posted clips', what: 'Finished reels in your clips folder.', safe: 'Reels already posted and older than your keep days. Reels not posted yet, waiting or held stay.' },
  { id: 'runs', name: 'Clip work folders', what: 'The clip maker\'s working folders: its own copy of every reel it made, with notes about the stream.', safe: 'Folders whose reels are all posted or deleted. Folders with a reel still waiting, kept for labelling or not posted yet stay. Cleared by themselves too.' },
  { id: 'intermediates', name: 'Unfinished render files', what: 'Half-made videos and failed attempts the clip maker left behind.', safe: 'All of them, once no clip job is running. Nothing finished is in here.' },
  { id: 'packages', name: 'Uploaded post copies', what: 'The copy of each video made for posting. Once it is on YouTube the copy is not needed.', safe: 'Copies already on YouTube (scheduled ones too) that are not waiting for Instagram or any other post. Cleared by themselves too.' },
  { id: 'versions', name: 'Old app versions', what: 'Earlier versions of Ujwalam kept after updates.', safe: 'Every version Ujwalam no longer uses. Before 1.0.4, the version before the running one is kept so you can go back.' },
  { id: 'setup', name: 'Setup leftovers', what: 'Folders the installer unpacked and did not clean up.', safe: 'All of them that are older than a day.' },
  { id: 'logs', name: 'Old logs', what: 'Diary files Ujwalam writes while it runs, used to find problems.', safe: 'Logs older than two weeks.' },
  { id: 'snapwork', name: 'Kill-snap render leftovers', what: 'Working folders of the 3D kill-snap renders.', safe: 'Folders older than a day. The finished post copies are counted under Uploaded post copies.' },
  { id: 'caches', name: 'Caches', what: 'Temporary files of the browser layers and old cache folders. They are made again when needed.', safe: 'The browser caches, and cache files not used for a month. Files in use right now are kept.' },
  { id: 'backups', name: 'Backups', what: 'Backup copies of your data.', safe: 'Nothing: backups are never removed here.' },
  { id: 'models', name: 'AI models', what: 'The speech, face and clip models Ujwalam uses, and Blender for the 3D snaps.', safe: 'Nothing: Ujwalam needs them. Remove a model in Settings > Downloads if you want.' },
]);
/** Kinds the size limit never counts (the program itself). */
const CAP_SKIP = new Set(['versions', 'setup']);
const CLEARABLE = new Set(['recordings', 'replays', 'clips', 'snapwork', 'runs', 'intermediates', 'packages', 'versions', 'setup', 'logs', 'caches']);
/** Plain words for why an item is kept (shown as counts on the page). */
export const KEEP_WORDS = Object.freeze({
  'kept-for-labelling': 'kept for labelling', 'post-waiting': 'a post is waiting', 'reels-unknown': 'its reels are not known',
  'reels-not-posted': 'reels not posted yet', recent: 'changed recently', 'not-uploaded': 'not uploaded yet', 'not-published-yet': 'not published yet',
  'instagram-not-posted': 'not on Instagram yet', 'queued': 'queued to post', 'running-version': 'the version running', 'current-version': 'the version that starts next',
  'previous-version': 'kept to go back', 'in-use': 'in use', 'changed-since-scan': 'changed since it was measured', 'outside-folder': 'outside its folder', link: 'a link',
  'not-clipped-yet': 'not clipped yet: Ujwalam makes its clips by itself when nothing else runs, then deletes it', 'not-posted': 'not posted yet', 'job-pending': 'a clip job needs it', 'live-clipper': 'the live clipper is on', 'live-save': 'a live clip still needs it', 'not-in-plan': 'not in the list shown', 'kept-for-labelling-rec': 'kept for labelling',
  'job-failed': 'its clip job did not finish well', 'reels-not-made': 'its reels are not made', 'long-video-not-made': 'its long video is not made', 'file-changed-since-clipped': 'changed since it was clipped',
  'live': 'live or recording', 'clip-job': 'a clip job is running', 'last-good-program': 'the last working copy of the program',
  // D503: every recording reason (recording-cleanup.mjs), the safe-delete refusals, and replay saves not proven processed
  ...KEPT_WORDS,
  'file-changed': 'changed while it was checked', 'file-unreadable': 'could not be read', 'held-in-holding-folder': 'held back to be safe', 'no-source-file': 'the file is gone',
  'not-a-file': 'not a plain file', 'not-in-folder': 'outside its folder', 'unc-path': 'on a network path',
  'replay-not-proven': 'not proven used by a finished clip job yet',
});

export const KEPT_DETAILS_MAX = 12;
/** "<file name>: <why>" for the kept items that carry a detail; the rest as "and N more". */
function keptDetails(items) {
  const all = items.filter((i) => i.reason && typeof i.detail === 'string').map((i) => `${path.basename(i.path)}: ${i.detail}`);
  return all.length > KEPT_DETAILS_MAX ? [...all.slice(0, KEPT_DETAILS_MAX), `and ${all.length - KEPT_DETAILS_MAX} more`] : all;
}
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const lower = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (child, parent) => { const rel = path.relative(parent, child); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
const uncLike = (p) => /^[\\/]{2}/.test(p);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
/** Entries of a folder, links left out: [{ name, dir }]. */
const namesIn = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => !e.isSymbolicLink()).map((e) => ({ name: e.name, dir: e.isDirectory() })); } catch { return []; } };
const tick = () => new Promise((r) => setImmediate(r));

/** Limits from data/studio/storage.json, with safe defaults for anything missing. */
export function loadLimits(file = LIMITS_FILE) {
  const j = readJson(file) ?? {};
  const g = (k, f, d) => num(j?.[k]?.[f], d);
  return {
    runsMinAgeDays: g('runs', 'minAgeDays', 7), intermediatesMinAgeHours: g('intermediates', 'minAgeHours', 6),
    packagesAfterDays: g('packages', 'afterDays', 7), logsOlderThanDays: g('logs', 'olderThanDays', 14),
    setupMinAgeHours: g('setupLeftovers', 'minAgeHours', 24), keepPrevious: Math.max(1, Math.floor(g('versions', 'keepPrevious', 1))),
    caches: Array.isArray(j.caches) ? j.caches.filter((c) => typeof c === 'string' && c && !c.includes('..') && !path.isAbsolute(c)) : [],
    staleMs: g('scan', 'staleMinutes', 30) * 60_000, yieldEvery: Math.max(10, Math.floor(g('scan', 'yieldEvery', 200))),
    clipsMinAgeDays: g('clips', 'minAgeDays', 7), replaysMinAgeDays: g('replays', 'minAgeDays', 2),
    // D503: a replay save its finished clip job used goes after this many hours (never under the 6 hour floor); a save's
    // time may lie this many seconds outside its recording's span (the save is written as the recording ends)
    replaysProcessedMinAgeHours: g('replays', 'processedMinAgeHours', 6), replaysWindowSlackMs: g('replays', 'windowSlackSeconds', 120) * 1000, snapWorkMinAgeHours: g('snapWork', 'minAgeHours', 24),
    cachesMinAgeDays: g('cacheFolders', 'minAgeDays', 30), maxBytes: 0,
    auto: { intermediates: j?.auto?.intermediates !== false, runs: j?.auto?.runs === true, packages: j?.auto?.packages !== false, versions: j?.auto?.versions !== false,
      clips: j?.auto?.clips !== false, replays: j?.auto?.replays !== false, snapwork: j?.auto?.snapwork !== false, caches: j?.auto?.caches === true, recordings: j?.auto?.recordings === true },
  };
}

/** The user's limits (<dataDir>\storage\limits.json: keepDays, maxGB) over the defaults. -> { keepDays|null, maxGB }. */
export function readUserLimits(core) {
  const j = readJson(path.join(core, 'storage', USER_LIMITS)) ?? {};
  const ok = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  return { keepDays: ok(j.keepDays, 3650) ? j.keepDays : null, maxGB: ok(j.maxGB, 100000) ? j.maxGB : 0 };
}
const withUser = (L, u) => ({ ...L, ...(u.keepDays !== null ? { clipsMinAgeDays: u.keepDays, replaysMinAgeDays: u.keepDays } : {}), maxBytes: u.maxGB * 1024 ** 3 });
/** Keep days dropped to the floor: the cap pass only. */
const floored = (L) => ({ ...L, clipsMinAgeDays: 0, replaysMinAgeDays: 0 });

/** The folders: dataDir (<data root>\core), data root, the install root (only for a real install: its marker or
 *  current.txt beside the running build) and single (a one-folder install, D481: no version folders). */
export function storageRoots({ dataDir, dataRoot = null, installRoot, runningDir = HERE_INSTALL }) {
  const core = path.resolve(dataDir);
  const root = dataRoot ? path.resolve(dataRoot) : path.dirname(core);
  let inst = null;
  if (installRoot) inst = path.resolve(installRoot);
  else if (installRoot === undefined) {
    const cand = path.dirname(path.resolve(runningDir));
    if (layoutOf(cand) && existsSync(path.join(path.resolve(runningDir), 'release.json'))) inst = cand;
  }
  return { core, root, install: inst, single: !!inst && layoutOf(inst) === 'single', running: path.basename(path.resolve(runningDir)) };
}

/** Size, file count and newest change of a folder (or one file). Links and junctions are counted as 0 and never
 *  followed. Yields to the event loop every `every` entries, so the server keeps answering. */
export async function measure(p, every = 200) {
  const out = { bytes: 0, files: 0, newestMs: 0 };
  let n = 0;
  const walk = async (q, depth) => {
    let st; try { st = await lstat(q); } catch { return; }
    if (++n % every === 0) await tick();
    out.newestMs = Math.max(out.newestMs, st.mtimeMs);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) { out.bytes += st.size; out.files++; return; }
    if (!st.isDirectory() || depth > 40) return;
    let names; try { names = await readdir(q); } catch { return; }
    for (const name of names) await walk(path.join(q, name), depth + 1);
  };
  await walk(p, 0);
  return out;
}

const fileId = (f) => { try { const s = statSync(f, { bigint: true }); return { size: String(s.size), dev: String(s.dev), ino: String(s.ino), mtimeNs: String(s.mtimeNs) }; } catch { return null; } };
const dirsIn = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); } catch { return []; } };
const qId = (e) => `${String(e.sha256).slice(0, 16)}.${e.target}`;
/** A queue's items; null when the file is there but cannot be read (fail closed). */
const queueItems = (f) => {
  if (!existsSync(f)) return [];
  const j = readJson(f);
  // The real queue files keep `items` as an object keyed by id (auto-chain.mjs, instagram-queue.mjs); an array is also read.
  const it = j?.items;
  if (Array.isArray(it)) return it.filter(isPlain);
  return isPlain(it) ? Object.values(it).filter(isPlain) : null;
};
const REPLAY_RE = /^replay-[HV]-\d{8}-\d{6}(-\d+)?\.mkv$/i;
/** Replay files the live clipper's saves.jsonl rows (<dataDir>\live-clips\<session>\) still name. all = a file could not be read. */
function savesNamed(core) {
  // D503: each named path with the times of the rows naming it ("at", ms; null when a row has none)
  const out = { all: false, paths: new Map() };
  const root = path.join(core, 'live-clips');
  for (const d of dirsIn(root)) {
    const f = path.join(root, d, 'saves.jsonl');
    if (!existsSync(f)) continue;
    let text; try { text = readFileSync(f, 'utf8'); } catch { out.all = true; continue; }
    for (const line of text.split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      const at = typeof r?.at === 'string' && Number.isFinite(Date.parse(r.at)) ? Date.parse(r.at) : null;
      for (const x of Array.isArray(r?.files) ? r.files : []) {
        if (typeof x?.path !== 'string' || !x.path) continue;
        const k = lower(path.resolve(x.path));
        if (!out.paths.has(k)) out.paths.set(k, []);
        out.paths.get(k).push(at);
      }
    }
  }
  return out;
}
const isShorts = (e) => /shorts/i.test(String(e?.target ?? ''));
const shaCache = new Map(); // path -> { size, mtimeMs, sha }
/** sha256 of a reel file (streamed, cached by path, size and change time); null when unreadable. */
async function reelSha(file) {
  let st; try { st = statSync(file); } catch { return null; }
  const c = shaCache.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.sha;
  const sha = await new Promise((resolve) => {
    const h = createHash('sha256'); const s = createReadStream(file);
    s.on('data', (d) => h.update(d)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', () => resolve(null));
  });
  if (sha) shaCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha });
  return sha;
}

/** What the posting side still needs: ledger entries, queue states, the run names a waiting post belongs to. */
function postingView(core) {
  const ledger = readJson(path.join(core, 'posting', 'ledger.json'));
  const entries = isPlain(ledger?.entries) ? Object.values(ledger.entries).filter(isPlain) : [];
  let up = queueItems(path.join(core, 'posting', 'upload-queue.json'));
  let ig = queueItems(path.join(core, 'posting', 'instagram-queue.json'));
  const queuesOk = up !== null && ig !== null;
  up ??= []; ig ??= [];
  // Instagram (instagram-queue.mjs holdsFile): a job is held until done or dropped (a story too); done and dropped are released.
  const igReleased = (i) => i.state === 'done' || i.state === 'dropped';
  const pendingIds = new Set([...up.filter((i) => i.state !== 'done'), ...ig.filter((i) => !igReleased(i))].filter((i) => typeof i.id === 'string').map((i) => i.id));
  const igDone = new Set(ig.filter((i) => igReleased(i) && typeof i.id === 'string').map((i) => i.id));
  const igHasJob = new Set(ig.filter((i) => typeof i.id === 'string').map((i) => i.id));
  const pkgRoot = postPackagesFolder(core);
  const runOf = (e) => { if (typeof e.dir !== 'string') return null; const rel = path.relative(pkgRoot, path.resolve(e.dir)); return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep)[0].toLowerCase() : null; };
  const waitingRuns = new Set();
  for (const e of entries) if ((e.status !== 'uploaded' && e.status !== 'rejected') || pendingIds.has(qId(e))) { const r = runOf(e); if (r) waitingRuns.add(r); }
  const waitingShas = new Set(entries.filter((e) => e.status !== 'uploaded' && e.status !== 'rejected' && typeof e.sha256 === 'string').map((e) => e.sha256));
  const ledgerOk = queuesOk && (ledger !== null ? isPlain(ledger.entries) : !existsSync(path.join(core, 'posting', 'ledger.json')));
  // D469 follow-up: a reel counts as posted when the ledger has it uploaded with a video id (what delete-uploaded.mjs
  // trusts) and, when the Instagram queue is in use, Instagram has it done too (the packages rule).
  const igUsed = ig.length > 0;
  const uploadedSha = new Set(entries.filter((e) => e.status === 'uploaded' && typeof e.videoId === 'string' && e.videoId && typeof e.sha256 === 'string')
    .filter((e) => !igUsed || igDone.has(qId(e)) || (!igHasJob.has(qId(e)) && !isShorts(e))).map((e) => e.sha256));
  return { entries, pendingIds, waitingShas, igDone, igUsed, igHasJob, waitingRuns, pkgRoot, ledgerOk, uploadedSha };
}

/**
 * The items of one category with their verdict. ctx: { roots, limits, nowMs }. -> { items: [{ path, root, kind: 'dir'|
 * 'file', bytes, files, newestMs, id?, reason }], bytes, files }. reason null = safe to remove now.
 */
export async function planCategory(id, ctx) {
  const { roots, limits: L, nowMs } = ctx;
  const items = [];
  const floorMs = (days) => Math.max(FLOOR_MS, days * DAY);
  const add = async (p, root, kind, reason) => { const m = await measure(p, L.yieldEvery); items.push({ path: p, root, kind, ...m, ...(kind === 'file' ? { id: fileId(p) } : {}), reason }); return items[items.length - 1]; };
  const age = (it, ms, why = 'recent') => { if (ms > 0 && !it.reason && nowMs - it.newestMs < ms) it.reason = why; }; // 0 = no wait
  const runsDir = path.join(roots.core, 'clips', 'runs');
  if (id === 'runs') {
    const pv = postingView(roots.core);
    const keep = readKeepList(roots.core);
    const up = readJson(path.join(roots.core, 'clips', 'uploads.json'));
    const rows = Array.isArray(up?.files) ? up.files.filter(isPlain) : null;
    for (const name of dirsIn(runsDir)) {
      const ln = name.toLowerCase();
      const mine = (rows ?? []).filter((r) => typeof r.run === 'string' && r.run.toLowerCase() === ln);
      const posted = async (r) => {
        if (ctx.live?.()) return false; // a stream started: no more hashing, nothing is offered
        if ((Array.isArray(r.posted) && r.posted.length > 0) || r.supersededBy !== undefined) return true;
        if (!(typeof r.file === 'string' && path.isAbsolute(r.file) && existsSync(r.file))) return true; // deleted from the clips folder
        const h = pv.ledgerOk ? await reelSha(r.file) : null;
        return !!h && pv.uploadedSha.has(h);
      };
      let reason = keep.all || keep.names.has(ln) ? 'kept-for-labelling'
        : !pv.ledgerOk || pv.waitingRuns.has(ln) ? 'post-waiting'
          : !rows || mine.length === 0 ? 'reels-unknown' : null;
      if (!reason) for (const r of mine) if (!(await posted(r))) { reason = 'reels-not-posted'; break; }
      age(await add(path.join(runsDir, name), runsDir, 'dir', reason), L.runsMinAgeDays * DAY);
    }
  } else if (id === 'intermediates') {
    const found = [];
    const walk = (d, depth) => {
      let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory() && ATTEMPT_RE.test(e.name)) found.push([p, 'dir']);
        else if (e.isDirectory() && depth < 5) walk(p, depth + 1);
        else if (e.isFile() && /\.part$/i.test(e.name)) found.push([p, 'file']);
      }
    };
    for (const name of dirsIn(runsDir)) walk(path.join(runsDir, name), 1);
    for (const [p, kind] of found) age(await add(p, runsDir, kind, null), L.intermediatesMinAgeHours * HOUR);
  } else if (id === 'packages') {
    const pv = postingView(roots.core);
    const seen = new Set();
    for (const e of pv.entries) {
      if (typeof e.dir !== 'string' || !path.isAbsolute(e.dir)) continue;
      const dir = path.resolve(e.dir);
      if (!inside(lower(dir), lower(pv.pkgRoot)) || seen.has(lower(dir)) || !existsSync(dir)) continue;
      seen.add(lower(dir));
      const upAt = Date.parse(e.updatedAt ?? '');
      const reason = !pv.ledgerOk ? 'post-waiting' // a queue or the ledger that cannot be read deletes nothing
        : e.status !== 'uploaded' || typeof e.videoId !== 'string' ? 'not-uploaded'
        : pv.pendingIds.has(qId(e)) ? 'queued'
          // a scheduled (not yet public) upload is on YouTube already: its copy goes too (user 2026-12-04)
          : pv.igUsed && !pv.igDone.has(qId(e)) && (pv.igHasJob.has(qId(e)) || isShorts(e)) ? 'instagram-not-posted'
            : !(nowMs - upAt >= L.packagesAfterDays * DAY) ? 'recent' : null;
      await add(dir, pv.pkgRoot, 'dir', reason);
    }
  } else if (id === 'versions' || id === 'setup') {
    const inst = roots.install;
    if (!inst) return { items, bytes: 0, files: 0, unavailable: true };
    let names = []; try { names = readdirSync(inst, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { names = []; }
    if (id === 'versions') {
      if (roots.single) {
        // One folder (D481): only what the change from version folders left (D482). program\ and data\ never match.
        const emptyDir = (p) => { try { return readdirSync(p).length === 0; } catch { return false; } };
        for (const n of names) {
          const p = path.join(inst, n);
          const leftover = VERSION_RE.test(n) ? existsSync(path.join(p, 'release.json')) || emptyDir(p)
            : n.startsWith(ASIDE_PREFIX) && VERSION_RE.test(n.slice(ASIDE_PREFIX.length));
          if (leftover && ![PROGRAM_DIR, 'data'].includes(lower(n))) await add(p, inst, 'dir', lower(n) === lower(roots.running) ? 'running-version' : null);
        }
        return { items, bytes: items.reduce((s, i) => s + i.bytes, 0), files: items.reduce((s, i) => s + i.files, 0) };
      }
      const txt = (f) => { try { return readFileSync(path.join(inst, f), 'utf8').trim(); } catch { return null; } };
      const current = txt('current.txt'); const previous = txt('previous.txt');
      if (!current || !VERSION_RE.test(current)) return { items, bytes: 0, files: 0, unavailable: true }; // fail closed
      for (const n of names.filter((x) => VERSION_RE.test(x))) {
        const reason = lower(n) === lower(roots.running) ? 'running-version' : n === current ? 'current-version' : n === previous ? 'previous-version' : null;
        await add(path.join(inst, n), inst, 'dir', reason);
      }
    } else {
      // The age is the newest change inside: Setup writes a stamp file into a folder it moves aside (a renamed folder
      // keeps its old times). The program folder moved aside is never offered while program\ has no release.json: it
      // is then the last good program (a restore after a failed install did not finish; D481 review).
      const noProgram = roots.single && !existsSync(path.join(inst, PROGRAM_DIR, 'release.json'));
      // .setup-old-<version> is an old version (versions) in a one-folder install, never counted twice.
      const oldVersion = (n) => roots.single && n.startsWith(ASIDE_PREFIX) && VERSION_RE.test(n.slice(ASIDE_PREFIX.length));
      for (const n of names.filter((x) => SETUP_RE.test(x) && !oldVersion(x))) {
        const reason = noProgram && lower(n) === '.setup-old-program' ? 'last-good-program' : null;
        age(await add(path.join(inst, n), inst, 'dir', reason), L.setupMinAgeHours * HOUR);
      }
    }
  } else if (id === 'logs') {
    const spots = [[path.join(roots.core, 'logs'), 2, () => true], [path.join(roots.root, 'host', 'logs'), 2, () => true], [path.join(roots.core, 'clips'), 0, (n) => /^run-.+\.log(\.1)?$/i.test(n)]]; // D503: and the rotated step log
    for (const [dir, maxDepth, ok] of spots) {
      const walk = async (d, depth) => {
        let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
          const p = path.join(d, e.name);
          if (e.isDirectory() && depth < maxDepth) await walk(p, depth + 1);
          else if (e.isFile() && LOG_RE.test(e.name) && ok(e.name)) age(await add(p, dir, 'file', null), L.logsOlderThanDays * DAY);
        }
      };
      await walk(dir, 0);
    }
  } else if (id === 'caches') {
    for (const rel of L.caches) { const p = path.join(roots.root, ...rel.split('/')); if (existsSync(p)) await add(p, path.dirname(p), 'dir', null); }
    for (const dir of [path.join(roots.core, 'cache'), path.join(roots.core, 'clips', 'cache')]) {
      for (const e of namesIn(dir)) age(await add(path.join(dir, e.name), dir, e.dir ? 'dir' : 'file', null), L.cachesMinAgeDays * DAY);
    }
  } else if (id === 'recordings') {
    const folder = roots.recordings;
    if (!folder || !existsSync(folder)) return { items, bytes: 0, files: 0, unavailable: true };
    const verdict = new Map();
    // D530: the folder lets a job record from before the recordings folder moved find its file (by its identity)
    for (const sess of cleanupPlan({ dataDir: roots.core, state: ctx.clipState ?? {}, folder, longOn: ctx.longOn === true })) {
      verdict.set(lower(path.resolve(sess.h)), { reason: sess.reason, detail: sess.detail ?? null, note: sess.note ?? null });
      // D530: the clean gameplay file (D413) goes with its H recording, so it shows the H's verdict
      const g = gNameOf(path.basename(sess.h));
      if (g) verdict.set(lower(path.resolve(path.join(path.dirname(sess.h), g))), { reason: sess.reason, detail: sess.detail ?? null, note: sess.note ?? null });
      // D503: the V file has a verdict of its own (the session's reason, else its V reason); it was "not clipped yet" before
      if (sess.vFile) verdict.set(lower(path.resolve(sess.vFile)), sess.reason ? { reason: sess.reason, detail: sess.detail ?? null } : { reason: sess.vReason ?? null, detail: null });
    }
    for (const e of namesIn(folder)) {
      if (e.dir || !VIDEO_RE.test(e.name)) continue;
      const p = path.join(folder, e.name);
      const v = verdict.get(lower(path.resolve(p)));
      const it = await add(p, folder, 'file', ctx.clipBusy === true ? 'clip-job' : v === undefined ? 'not-clipped-yet' : v.reason === 'kept-for-labelling' ? 'kept-for-labelling-rec' : v.reason);
      // D503: per recording, on the page; D530: with the day it goes ("Long video not made: deleted on ...")
      if (v?.reason && it.reason === v.reason) it.detail = v.note ?? keptWords(v.reason, v.detail);
    }
  } else if (id === 'replays') {
    const dir = roots.replays ?? (roots.recordings ? path.join(roots.recordings, 'replay') : null);
    if (!dir || !existsSync(dir)) return { items, bytes: 0, files: 0, unavailable: !dir };
    // Only the host's own names (clip_publish.py REPLAY_RE). Live-clipper saves are clip sources until edited: kept while
    // a clip job or the live clipper runs, and while a live-clips saves.jsonl still names the file (unreadable = all kept).
    const named = savesNamed(roots.core);
    // D503 (2026-12-06: 20.7 GB of saves kept for ever): a named save is a clip source of the recording it was made in.
    // Once every deciding clip job of that recording finished well (recordingSpans), the save goes like any other
    // (after replays.processedMinAgeHours, never under the 6 hour floor). Fail closed: a save whose rows have no time, or
    // fall in no such recording, stays ("not proven"); so do the saves of a recording kept for labelling or still
    // waiting to be clipped (pending-recording.json; unreadable = all).
    // D503 review 1: a save is tied to a recording only when exactly one known recording covers its time (slack after
    // the end only: the save is written as the recording stops); two, none, or one not clipped yet = not proven
    const marker = pendingMarker(roots.core);
    const spans = recordingSpans({ dataDir: roots.core, folder: roots.recordings, marker });
    const keep = readKeepList(roots.core);
    const slack = L.replaysWindowSlackMs;
    const savedVerdict = (ats) => {
      if (marker.all) return 'job-pending';
      if (!ats.length || ats.some((a) => a === null)) return 'replay-not-proven';
      let why = null;
      for (const a of ats) {
        const hits = spans.filter((x) => a >= x.startMs && a <= x.endMs + slack);
        if (hits.length !== 1) return 'replay-not-proven';
        if (hits[0].pending) return 'job-pending';
        if (!hits[0].processed) return 'replay-not-proven';
        if (keep.all || keep.names.has(hits[0].name.toLowerCase())) why = 'kept-for-labelling';
      }
      return why;
    };
    for (const e of namesIn(dir)) {
      if (e.dir || !REPLAY_RE.test(e.name)) continue;
      const p = path.join(dir, e.name);
      const ats = named.paths.get(lower(path.resolve(p)));
      const why = ctx.clipBusy === true ? 'clip-job' : ctx.watching === true ? 'live-clipper' : named.all ? 'replay-not-proven' : ats ? savedVerdict(ats) : null;
      const it = await add(p, dir, 'file', why);
      if (why === 'replay-not-proven' || why === 'kept-for-labelling' || why === 'job-pending') it.detail = KEEP_WORDS[why];
      // a save its finished clip job used: the short wait only; a save no live clip names: the keep days, as before
      age(it, ats && !why ? Math.max(FLOOR_MS, L.replaysProcessedMinAgeHours * 3600_000) : floorMs(L.replaysMinAgeDays));
    }
  } else if (id === 'clips') {
    const dir = roots.clips;
    if (!dir || !existsSync(dir)) return { items, bytes: 0, files: 0, unavailable: !dir };
    const pv = postingView(roots.core);
    const up = readJson(path.join(roots.core, 'clips', 'uploads.json'));
    const rowOf = new Map((Array.isArray(up?.files) ? up.files.filter(isPlain) : []).filter((r) => typeof r.file === 'string').map((r) => [lower(path.resolve(r.file)), r]));
    const files = [];
    const walk = (d, depth) => { for (const e of namesIn(d)) { if (e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.dir) { if (depth < 3) walk(p, depth + 1); } else if (VIDEO_RE.test(e.name)) files.push(p); } };
    walk(dir, 0);
    for (const p of files) {
      const it = await add(p, dir, 'file', null);
      age(it, floorMs(L.clipsMinAgeDays));
      if (it.reason) continue;
      if (ctx.live?.()) { it.reason = 'live'; continue; } // a stream started: stop hashing at once
      const row = rowOf.get(lower(path.resolve(p)));
      const h = pv.ledgerOk ? await reelSha(p) : null;
      if (!pv.ledgerOk) it.reason = 'post-waiting';
      else if (!h) it.reason = 'in-use';
      else if (pv.waitingShas.has(h)) it.reason = 'post-waiting';
      else if ([...pv.pendingIds].some((i) => i.startsWith(h.slice(0, 16)))) it.reason = 'queued';
      else if (!((Array.isArray(row?.posted) && row.posted.length > 0) || pv.uploadedSha.has(h))) it.reason = 'not-posted';
    }
  } else if (id === 'snapwork') {
    const dir = path.join(roots.core, 'posting', 'snap3d-work');
    for (const e of namesIn(dir)) if (e.dir && /^j-[A-Za-z0-9_.-]{1,60}$/.test(e.name)) age(await add(path.join(dir, e.name), dir, 'dir', null), floorMs(L.snapWorkMinAgeHours / 24));
  } else if (id === 'backups') {
    const p = path.join(roots.root, 'backup');
    if (existsSync(p)) await add(p, roots.root, 'dir', 'needed');
  } else if (id === 'models') {
    const p = path.join(roots.root, 'models');
    if (existsSync(p)) await add(p, roots.root, 'dir', 'needed');
  }
  return { items, bytes: items.reduce((s, i) => s + i.bytes, 0), files: items.reduce((s, i) => s + i.files, 0) };
}

/** Is dir a real folder (no link) inside root by its real path, with no junction in between? -> null or the reason. */
export function checkDirIn(dir, root) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof root !== 'string') return 'outside-folder';
  if (uncLike(dir) || uncLike(root)) return 'outside-folder';
  const lex = path.resolve(dir);
  if (!inside(lower(lex), lower(path.resolve(root)))) return 'outside-folder';
  let st; try { st = lstatSync(lex); } catch (e) { return e?.code === 'ENOENT' ? 'gone' : 'unreadable'; }
  if (st.isSymbolicLink()) return 'link';
  if (!st.isDirectory()) return 'unreadable';
  let rd; let rr; try { rd = realpathSync.native(lex); rr = realpathSync.native(path.resolve(root)); } catch { return 'unreadable'; }
  if (!inside(lower(rd), lower(rr))) return 'outside-folder';
  if (lower(path.relative(rr, rd)) !== lower(path.relative(path.resolve(root), lex))) return 'link';
  return null;
}

/** Removes one folder: checks, one rename into <root>\.ujwalam-deleting (refused by Windows while in use), the gate
 *  right before that rename, then the removal of the held copy. -> { removed, reason? }. */
export async function removeDir(item, gate) {
  const why = checkDirIn(item.path, item.root);
  if (why) return { removed: false, reason: why };
  let hold; try { hold = holdingDir(item.root); } catch { return { removed: false, reason: 'unreadable' }; }
  const held = path.join(hold, `${process.pid}-${randomBytes(6).toString('hex')}-${path.basename(item.path)}`);
  const g = gate ? gate() : null;
  if (g) return { removed: false, reason: g };
  try { renameSync(item.path, held); } catch (e) { return { removed: false, reason: e?.code === 'ENOENT' ? 'gone' : IN_USE.has(e?.code) ? 'in-use' : 'unreadable' }; }
  try { await rm(held, { recursive: true, force: true, maxRetries: 2 }); } catch { /* what is left stays in the holding folder and goes next time */ }
  try { rmdirSync(hold); } catch { /* not empty: something else is held */ }
  return { removed: true };
}

const gb = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.max(0, b / 1024 ** 2).toFixed(b < 10 * 1024 ** 2 ? 1 : 0)} MB`);
export const freedText = (b) => `Freed ${gb(b)}`;

/**
 * The storage manager. opts: { dataDir, dataRoot?, installRoot?, runningDir?, limits?, json?, log?, now?, liveNow: () =>
 * bool (sync), status: async () => outputs.status, clipBusy: () => bool, flagOn: () => bool, writeTask?: (dataDir, task) }.
 * -> { handle, scan, clear, autoTidy, view }.
 */
export function createStorage(opts) {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const baseLimits = opts.limits ?? loadLimits();
  const roots0 = storageRoots(opts);
  const dirOf = (f) => { try { const v = typeof f === 'function' ? f() : f; return typeof v === 'string' && v && path.isAbsolute(v) ? path.resolve(v) : null; } catch { return null; } };
  /** The folders and limits as they are now (Settings can change the recordings, replays, and clips folders, the keep days). */
  const rootsNow = () => {
    const recordings = dirOf(opts.recordingsFolder);
    const explicitReplays = dirOf(opts.replaysFolder);
    const replays = explicitReplays ?? (recordings ? replaysFolder(roots0.core, readSettings(roots0.core), recordings) : null);
    return { ...roots0, recordings, replays, clips: dirOf(opts.clipsFolder) };
  };
  const limitsNow = () => withUser(baseLimits, readUserLimits(roots0.core));
  const limits = baseLimits; const roots = roots0; // the stable bits (staleMs, yieldEvery, auto) never change
  const liveNow = () => { try { return opts.liveNow?.() === true; } catch { return true; } };
  const clipBusy = () => { try { return opts.clipBusy?.() === true; } catch { return true; } };
  const watching = () => { try { return opts.clipperWatching?.() === true; } catch { return true; } };
  /** The clip queue as the launcher holds it (running, queued, asks); null = unreadable (fail closed). */
  const clipState = () => { if (typeof opts.clipState !== 'function') return {}; try { const s = opts.clipState(); return isPlain(s) ? s : null; } catch { return null; } };
  const ctxNow = (limits) => ({ roots: rootsNow(), limits, nowMs: now(), clipBusy: clipBusy(), watching: watching(), clipState: clipState() ?? {}, longOn: opts.longOn?.() === true, live: liveNow });
  // One clear at a time across every instance (the studio server and the launcher each have one): a lock file in the data root.
  const lockFile = path.join(roots0.core, 'storage', LOCK_FILE);
  const takeLock = () => {
    for (let n = 0; n < 2; n++) {
      try { mkdirSync(path.dirname(lockFile), { recursive: true }); writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: now() }), { flag: 'wx' }); return true; } catch (e) { if (e?.code !== 'EEXIST') return false; }
      const j = readJson(lockFile);
      let alive = true; try { process.kill(Number(j?.pid), 0); } catch (e) { alive = e?.code === 'EPERM'; }
      if (alive && Number.isFinite(j?.at) && now() - j.at < LOCK_STALE_MS) return false;
      try { unlinkSync(lockFile); } catch { return false; }
    }
    return false;
  };
  const dropLock = () => { try { unlinkSync(lockFile); } catch { /* gone */ } };
  let last = null; let scanning = null; let clearing = false; let lastClear = null;
  const plans = new Map(); // category -> Map(path -> item) of the scan the page showed

  async function onAir() {
    if (liveNow()) return 'live';
    let st; try { st = await opts.status?.(); } catch { st = null; }
    if (!isPlain(st)) return 'state-unknown';
    return statusActive(st) ? 'live' : null;
  }

  /** Measures every category in the background (off air only). -> the view, or { paused: 'live' }. */
  function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const cats = [];
      for (const c of CATEGORIES) {
        if (liveNow()) { log('storage: measuring paused (live)'); return { paused: 'live' }; }
        const ctx = ctxNow(limitsNow());
        let p; try { p = await planCategory(c.id, ctx); } catch (e) { p = { items: [], bytes: 0, files: 0, error: String(e?.code ?? 'error') }; }
        plans.set(c.id, new Map(p.items.map((i) => [lower(i.path), i])));
        const ok = p.items.filter((i) => !i.reason);
        const kept = {};
        for (const i of p.items) if (i.reason) kept[i.reason] = (kept[i.reason] ?? 0) + 1;
        cats.push({ ...c, bytes: p.bytes, files: p.files, count: p.items.length, removable: { bytes: ok.reduce((s, i) => s + i.bytes, 0), count: ok.length },
          clearable: CLEARABLE.has(c.id) && !p.unavailable, unavailable: !!p.unavailable, kept, keptText: Object.entries(kept).map(([r, n]) => `${n} ${KEEP_WORDS[r] ?? r}`),
          // D503: why each kept file is kept, one line per file (recordings and replay saves), at most KEPT_DETAILS_MAX
          keptDetails: keptDetails(p.items) });
      }
      last = { at: now(), categories: cats };
      try { mkdirSync(path.join(roots.core, 'storage'), { recursive: true }); writeFileSync(path.join(roots.core, 'storage', 'last-scan.json'), `${JSON.stringify({ at: last.at, total: cats.reduce((n, c) => n + c.bytes, 0) })}\n`); } catch { /* the page has it */ }
      return last;
    })().finally(() => { scanning = null; });
    return scanning;
  }

  function view() {
    return { on: opts.flagOn ? opts.flagOn() === true : true, live: liveNow(), scanning: !!scanning, clearing, at: last?.at ?? null,
      total: last ? last.categories.reduce((s, c) => s + c.bytes, 0) : null,
      removable: last ? last.categories.filter((c) => c.clearable).reduce((s, c) => s + c.removable.bytes, 0) : null,
      categories: last?.categories ?? [], last: lastClear, settings: readUserLimits(roots.core) };
  }

  /** One category cleared (a click, or the automatic tidy with auto: true). -> [code, body]. */
  async function clear(id, { auto = false, force = false } = {}) {
    if (!CLEARABLE.has(id)) return [400, { error: 'bad-category', message: 'That kind of data cannot be cleared here.' }];
    if (clearing || !takeLock()) return [409, { error: 'busy', message: 'Another clear is running; try again in a moment.' }];
    clearing = true;
    try {
      const air = await onAir();
      if (air) return [409, { error: air, message: air === 'live' ? 'Not while you are live or recording. Nothing was removed.' : 'Could not tell whether you are live; nothing was removed.' }];
      const runSide = id === 'runs' || id === 'intermediates' || id === 'recordings' || id === 'replays';
      if (runSide && clipBusy()) return [409, { error: 'clip-job', message: 'A clip job is running or waiting; try again when it is done. Nothing was removed.' }];
      const seen = auto ? null : plans.get(id) ?? null;
      const lim = force ? floored(limitsNow()) : limitsNow();
      const fresh = await planCategory(id, ctxNow(lim));
      const gate = () => (liveNow() ? 'live' : runSide && (clipBusy() || (id === 'replays' && watching())) ? 'clip-job' : null);
      let freed = 0; let removed = 0; const kept = {};
      const keep = (r) => { kept[r] = (kept[r] ?? 0) + 1; };
      if (id === 'recordings') {
        // Recordings go through recording-cleanup's own pass (D403: its proofs, gates, deleted-recordings.jsonl). Only what
        // the plan above proved (and, for a click, what the page showed unchanged) is offered to it: "Free X" never
        // deletes more than it said. A file the pass keeps is counted by its reason.
        const st0 = clipState();
        if (!st0) return [409, { error: 'clip-job', message: 'Could not read the clip queue; nothing was removed.' }];
        const only = new Set();
        for (const it of fresh.items) {
          if (it.reason) { keep(it.reason); continue; }
          const was = seen?.get(lower(it.path));
          if (seen && (!was || was.reason || was.newestMs !== it.newestMs || was.bytes !== it.bytes)) { keep('changed-since-scan'); continue; }
          only.add(lower(path.resolve(it.path)));
        }
        const folder = rootsNow().recordings;
        const live = { sinks: [{ kind: 'record', state: 'live' }] };
        const res = await runRecordingCleanup({ dataDir: roots.core, folder, flagOn: true, clearedLog: false, status: await opts.status?.().catch(() => null), state: st0, nowMs: now(), log, only,
          recheck: () => { const st = clipState(); return { status: liveNow() || clipBusy() || watching() || !st ? live : { sinks: [] }, state: st ?? {} }; },
          clipperBusy: watching(), longOn: opts.longOn?.() === true });
        if (res.refused) return [409, { error: res.refused, message: 'Nothing was removed: ' + res.refused + '.' }];
        for (const d of res.deleted) { removed++; freed += Number(d.size) || 0; }
        for (const k of res.kept) if (!fresh.items.some((i) => lower(i.path) === lower(k.file) && i.reason) && k.reason !== 'not-in-plan') keep(k.reason);
        fresh.items.length = 0;
      }
      for (const it of fresh.items) {
        if (it.reason) { keep(it.reason); continue; }
        const was = seen?.get(lower(it.path));
        if (seen && (!was || was.reason || was.newestMs !== it.newestMs || was.bytes !== it.bytes)) { keep('changed-since-scan'); continue; }
        let r;
        if (it.kind === 'dir') r = await removeDir(it, gate);
        else {
          const d = await safeDeleteFile({ file: it.path, folder: it.root, hash: false, expectId: it.id, requireId: true, gate });
          r = d.deleted ? { removed: true } : { removed: false, reason: d.reason === 'file-in-use' ? 'in-use' : d.reason === 'file-changed-since-clipped' ? 'changed-since-scan' : d.reason };
          try { rmdirSync(path.join(it.root, HOLD)); } catch { /* not there or not empty */ }
        }
        if (r.removed) { removed++; freed += it.bytes; } else { keep(r.reason); if (r.reason === 'live' || r.reason === 'clip-job') break; }
      }
      // empty package folders left behind (<packages>\<run>\<kind-sha>) go too
      const pkgBase = postPackagesFolder(roots.core);
      if (id === 'packages') for (const run of dirsIn(pkgBase)) {
        const rd = path.join(pkgBase, run);
        for (const k of dirsIn(rd)) { try { rmdirSync(path.join(rd, k)); } catch { /* not empty */ } }
        try { rmdirSync(rd); } catch { /* not empty */ }
      }
      const at = new Date(now()).toISOString();
      const message = removed ? `${freedText(freed)} (${CATEGORIES.find((c) => c.id === id).name.toLowerCase()})` : 'Nothing to remove right now.';
      lastClear = { category: id, removed, freedBytes: freed, kept, auto, at, message };
      if (removed || !auto) {
        try { mkdirSync(path.join(roots.core, 'storage'), { recursive: true }); appendFileSync(path.join(roots.core, 'storage', CLEARED_LOG), `${JSON.stringify(lastClear)}\n`); } catch { /* the task line still says so */ }
      }
      if (removed && typeof opts.writeTask === 'function') {
        const ms = now();
        try { opts.writeTask(roots.core, { id: `storage-${id}-${ms}`, kind: 'clips', category: 'maintenance', title: message, state: 'done', startedAt: ms, updatedAt: ms, note: auto ? 'Automatic tidy (Settings > Storage)' : 'Cleared in Settings > Storage' }); } catch { /* logged */ }
      }
      if (removed) log(`storage: ${auto ? 'automatic tidy: ' : ''}${message}, ${removed} item(s)`);
      plans.delete(id);
      if (last) { const c = last.categories.find((x) => x.id === id); if (c) { c.bytes = Math.max(0, c.bytes - freed); c.removable = { bytes: Math.max(0, c.removable.bytes - freed), count: Math.max(0, c.removable.count - removed) }; } }
      return [200, { freedBytes: freed, removed, kept, keptText: Object.entries(kept).map(([r, n]) => `${n} ${KEEP_WORDS[r] ?? r}`), message }];
    } finally { clearing = false; dropLock(); }
  }

  /** ST3: the automatic tidy (flag storage-auto-tidy). After a clip job, at start-up and on the studio's timer, off
   *  air: intermediates, run folders whose posts are all out (auto.runs, no clip job), uploaded packages past afterDays, and old versions once an update has started (current.txt changed since the last
   *  tidy and the running version is it; in a one-folder install the leftover version folders at every run, D482). -> { ran, results }. */
  async function autoTidy(why = 'start-up') {
    if (opts.flagOn && opts.flagOn() !== true) return { ran: false, why: 'flag-off' };
    if (await onAir()) return { ran: false, why: 'live' };
    const results = {};
    if (limits.auto.intermediates && !clipBusy()) results.intermediates = (await clear('intermediates', { auto: true }))[1];
    if (limits.auto.runs && !clipBusy()) results.runs = (await clear('runs', { auto: true }))[1];
    if (limits.auto.packages) results.packages = (await clear('packages', { auto: true }))[1];
    // One folder (D482): leftover old version folders go whenever the tidy runs (nothing of them is used any more).
    for (const k of ['clips', 'replays', 'snapwork', 'caches']) if (limits.auto[k]) results[k] = (await clear(k, { auto: true }))[1];
    if (limits.auto.recordings && !clipBusy()) results.recordings = (await clear('recordings', { auto: true }))[1];
    // The cap: still over the user's maximum, so clips and replays inside the keep days go too (6 hour floor).
    const cap = limitsNow().maxBytes;
    if (cap > 0) {
      // The limit counts only what Ujwalam can remove here: models, backups and app versions are not in the total.
      const total = async () => { const v = await scan(); return v.paused ? null : v.categories.filter((c) => c.clearable && !CAP_SKIP.has(c.id)).reduce((n, c) => n + c.bytes, 0); };
      let t = await total();
      for (const k of ['replays', 'clips', 'recordings', 'caches']) {
        if (t === null || t <= cap) break;
        if (!limits.auto[k] || liveNow()) continue; // a kind whose automatic switch is off is never cleared by the cap
        results[`cap-${k}`] = (await clear(k, { auto: true, force: true }))[1];
        t = await total();
      }
      if (t !== null && t > cap) log(`storage: still over the ${Math.round(cap / 1024 ** 3)} GB limit after the automatic tidy`);
    }
    if (limits.auto.versions && roots.install && roots.single) results.versions = (await clear('versions', { auto: true }))[1];
    if (limits.auto.versions && roots.install && !roots.single) {
      const sf = path.join(roots.core, 'storage', TIDY_STATE);
      let cur = null; try { cur = readFileSync(path.join(roots.install, 'current.txt'), 'utf8').trim(); } catch { cur = null; }
      const st = readJson(sf);
      if (cur && cur === roots.running && st?.version && st.version !== cur) results.versions = (await clear('versions', { auto: true }))[1];
      if (cur) { try { mkdirSync(path.dirname(sf), { recursive: true }); writeFileSync(sf, `${JSON.stringify({ version: cur, at: new Date(now()).toISOString() })}\n`); } catch { /* next time */ } }
    }
    log(`storage: automatic tidy after ${why}`);
    return { ran: true, results };
  }

  async function handle(method, route, res, body, url = null) {
    if (route === ROUTE && method === 'GET') {
      const stale = !last || now() - last.at > limits.staleMs || url?.searchParams?.get('fresh') === '1';
      if (stale && !scanning && !clearing && !liveNow()) scan().catch(() => {}); // in the background; the page asks again
      opts.json(res, 200, view());
      return true;
    }
    if (route === LIMITS_ROUTE && method === 'POST') {
      const okInt = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'keepDays' && k !== 'maxGB') || Object.keys(body).length === 0
        || (body.keepDays !== undefined && !okInt(body.keepDays, 3650)) || (body.maxGB !== undefined && !okInt(body.maxGB, 100000))) { opts.json(res, 400, { error: 'bad-params' }); return true; }
      const next = { ...readUserLimits(roots.core), ...body };
      try { mkdirSync(path.join(roots.core, 'storage'), { recursive: true }); writeFileSync(path.join(roots.core, 'storage', USER_LIMITS), `${JSON.stringify(next)}\n`); } catch { opts.json(res, 500, { error: 'not-saved' }); return true; }
      log(`storage: limits saved (keep ${next.keepDays ?? 'default'} days, cap ${next.maxGB || 'none'} GB)`);
      opts.json(res, 200, { settings: readUserLimits(roots.core) });
      return true;
    }
    if (route === CLEAR_ROUTE && method === 'POST') {
      if (!isPlain(body) || typeof body.category !== 'string' || Object.keys(body).some((k) => k !== 'category')) { opts.json(res, 400, { error: 'bad-params' }); return true; }
      const [code, out] = await clear(body.category);
      opts.json(res, code, out);
      return true;
    }
    return false;
  }

  return { handle, scan, clear, autoTidy, view, roots };
}
