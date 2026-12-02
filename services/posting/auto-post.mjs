// SPDX-License-Identifier: GPL-3.0-or-later
// F7 auto-post-approved-rules (opt-in; review-first stays the default). Node stdlib only.
//   loadRules(file)                  -> { autoUpload, rules } (validated; any problem throws AutoPostError)
//   planAuto({ posts, rules, autoUpload, log, now }) -> [{ id, ruleId, action: 'approve'|'upload'|'skip', reason }]  (pure)
//   runAuto({ store, rules, outputsStatus, upload, logFile, now }) -> { refused, done: [...] }
// Safety: private only (uploadVideo hardcodes it; the chain adds a publish time, D375, so YouTube shows it as Scheduled); refuses everything while any output is active/starting or the output
// state cannot be read (fail closed); a post is auto-approved/auto-uploaded at most once; per-rule max per UTC day and,
// when the rules set maxUploadsPerDay (D375), one cap per UTC day across all rules; oldest clip first (madeAt);
// only posts that AUTO approved are ever auto-uploaded (a post you approved by hand stays yours to upload);
// every auto action is appended to <dataDir>/posting/auto-log.json with its reason (ids and rule ids only, no text).
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDataSource, parseJsonText } from '../common/data-reload.mjs';
import { IG_DB_NAME, dailyWinners, openIgStore } from '../analytics/instagram.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const AUTO_FLAG = 'auto-post';
export const DEFAULT_RULES = path.join(REPO, 'data', 'posting', 'auto-post-rules.json');
export const DEFAULT_RANKING = path.join(REPO, 'data', 'clip', 'ranking.json');
export const RULES_NAME = 'auto-post-rules.json';
export const AUTO_LOG_NAME = 'auto-log.json';
export const UPLOAD_TARGET = 'youtube-shorts';
/** Targets the auto chain may upload (private YouTube). youtube-video is for finished videos that are not Shorts (D301). */
export const UPLOAD_TARGETS = Object.freeze(['youtube-shorts', 'youtube-video']);
export const RULE_KINDS = Object.freeze(['short', 'montage', 'won-reel', 'impact-play', 'long-highlights']); // D406: the long highlights video
/** Highest allowed uploads per day (a rule's or the global cap): maxUploadsPerDay in data/posting/quota.json (D434, user
 *  2026-11-22: "YouTube allows me to upload 100 videos/reels a day - that's the max"; YouTube's own videos.insert ceiling).
 *  PT2 (D408) held it at 24 for the 60-minute gap; the grid-tiers placement (15-minute gap) can fill 96 a day and more
 *  with more slot minutes. A missing or bad value falls back to 24 (lower, never higher). */
export const MAX_PER_DAY = (() => {
  try {
    const v = JSON.parse(readFileSync(new URL('../../data/posting/quota.json', import.meta.url), 'utf8'))?.maxUploadsPerDay;
    return Number.isInteger(v) && v >= 1 && v <= 1000 ? v : 24;
  } catch { return 24; }
})();
/** Rules files written before PT2 allowed up to 100 a day; such a value reads as MAX_PER_DAY (lower, never higher). */
const LEGACY_MAX_PER_DAY = 100;
const liftCap = (v) => (Number.isInteger(v) && v > MAX_PER_DAY && v <= LEGACY_MAX_PER_DAY ? MAX_PER_DAY : v);
const ID = /^[a-z][a-z0-9-]{0,31}$/;
const ACTIVE = new Set(['starting', 'live', 'retrying', 'active', 'running']);

export class AutoPostError extends Error {
  constructor(code, message) { super(message ?? code); this.name = 'AutoPostError'; this.code = code; }
}
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateRules(j0) {
  if (!isPlain(j0) || !Array.isArray(j0.rules)) throw new AutoPostError('bad-rules', 'rules file: missing rules list');
  const j = { ...j0, ...(j0.maxUploadsPerDay !== undefined ? { maxUploadsPerDay: liftCap(j0.maxUploadsPerDay) } : {}), rules: j0.rules.map((r) => (isPlain(r) ? { ...r, maxPerDay: liftCap(r.maxPerDay) } : r)) };
  if (j.autoUpload !== undefined && typeof j.autoUpload !== 'boolean') throw new AutoPostError('bad-rules', 'rules file: autoUpload must be true or false');
  if (j.youtubeSource !== undefined && !YOUTUBE_SOURCES.includes(j.youtubeSource)) throw new AutoPostError('bad-rules', `rules file: youtubeSource must be one of ${YOUTUBE_SOURCES.join(', ')}`);
  if (j.maxUploadsPerDay !== undefined && !(Number.isInteger(j.maxUploadsPerDay) && j.maxUploadsPerDay >= 1 && j.maxUploadsPerDay <= MAX_PER_DAY)) throw new AutoPostError('bad-rules', `rules file: maxUploadsPerDay must be an integer 1..${MAX_PER_DAY}`);
  if (j.youtubeWinnersPerWeek !== undefined && !(Number.isInteger(j.youtubeWinnersPerWeek) && j.youtubeWinnersPerWeek >= 1 && j.youtubeWinnersPerWeek <= 7 * MAX_PER_DAY)) throw new AutoPostError('bad-rules', `rules file: youtubeWinnersPerWeek must be an integer 1..${7 * MAX_PER_DAY}`);
  // S1 (D475): Instagram winners sent to YouTube per local day (default DEFAULT_WINNERS_PER_DAY = 2)
  if (j.youtubeWinnersPerDay !== undefined && !(Number.isInteger(j.youtubeWinnersPerDay) && j.youtubeWinnersPerDay >= 1 && j.youtubeWinnersPerDay <= MAX_PER_DAY)) throw new AutoPostError('bad-rules', `rules file: youtubeWinnersPerDay must be an integer 1..${MAX_PER_DAY}`);
  const seen = new Set();
  const rules = j.rules.map((r, i) => {
    if (!isPlain(r) || !ID.test(String(r.id)) || seen.has(r.id)) throw new AutoPostError('bad-rules', `rule ${i}: bad or duplicate id`);
    seen.add(r.id);
    if (!ID.test(String(r.target))) throw new AutoPostError('bad-rules', `rule ${r.id}: bad target`);
    if (!Number.isFinite(r.minScore)) throw new AutoPostError('bad-rules', `rule ${r.id}: minScore must be a number`);
    if (!Number.isInteger(r.maxPerDay) || r.maxPerDay < 1 || r.maxPerDay > MAX_PER_DAY) throw new AutoPostError('bad-rules', `rule ${r.id}: maxPerDay must be an integer 1..${MAX_PER_DAY}`);
    if (r.layouts !== undefined && !(Array.isArray(r.layouts) && r.layouts.every((l) => typeof l === 'string'))) throw new AutoPostError('bad-rules', `rule ${r.id}: layouts must be a list of names`);
    if (r.kinds !== undefined && !(Array.isArray(r.kinds) && r.kinds.length && r.kinds.every((k) => RULE_KINDS.includes(k)))) throw new AutoPostError('bad-rules', `rule ${r.id}: kinds must be a non-empty list of ${RULE_KINDS.join(', ')}`);
    return { id: r.id, target: r.target, minScore: r.minScore, layouts: r.layouts ?? null, kinds: r.kinds ?? ['short'], maxPerDay: r.maxPerDay };
  });
  return { autoUpload: j.autoUpload === true, rules, ...(j.maxUploadsPerDay !== undefined ? { maxUploadsPerDay: j.maxUploadsPerDay } : {}), ...(j.youtubeSource !== undefined ? { youtubeSource: j.youtubeSource } : {}), ...(j.youtubeWinnersPerWeek !== undefined ? { youtubeWinnersPerWeek: j.youtubeWinnersPerWeek } : {}), ...(j.youtubeWinnersPerDay !== undefined ? { youtubeWinnersPerDay: j.youtubeWinnersPerDay } : {}) };
}

/** 2026-11-26 (user: "Hold all for Instagram test"): where automatic YouTube uploads come from. 'clips' (the default, the
 *  old behaviour): approved clips go straight to the YouTube queue. 'instagram-winners': clips are still approved (so
 *  Instagram gets them), but YouTube only gets what instagramWinnerCandidates returns. */
export const YOUTUBE_SOURCES = Object.freeze(['clips', 'instagram-winners']);
export const youtubeFromWinners = (rules) => rules?.youtubeSource === 'instagram-winners';

/** The Instagram-winner promoter's hook (services/analytics/instagram.mjs dailyWinners): today's winners, the post ids
 *  that may go to YouTube now (S1, D475: at most perDay a day, never a clip or footage already on YouTube). The first
 *  call of a day ranks and records them (never twice); later calls return the same list, and the YouTube queue ignores an
 *  id it already knows. Without a data folder, or on any error: none. */
export function instagramWinnerCandidates({ dataDir, store, nowMs = Date.now(), perDay, perWeek } = {}) {
  if (typeof dataDir !== 'string' || !dataDir || !store) return [];
  try {
    return dailyWinners({ dataDir, posts: store.list(), nowMs, perDay, perWeek }).winners.map((w) => w.postId);
  } catch { return []; }
}

/** Every post id ever promoted to YouTube (a winner of an earlier day may still wait in the YouTube queue). Empty on any
 *  error or without the Instagram store. */
export function instagramPromotedIds(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir || !existsSync(path.join(dataDir, IG_DB_NAME))) return new Set();
  let s = null;
  try { s = openIgStore(path.join(dataDir, IG_DB_NAME)); return new Set(s.promotions().map((p) => p.postId)); } catch { return new Set(); } finally { s?.close(); }
}

/** Never silent (user 2026-11-20): what the Auto-post card and the task bar say when auto-post is on but nothing can
 *  upload. Plain words; one id on the task bar (NOTICE_TASK) so a new notice replaces the old one. */
export const NOTICE_TASK = 'auto-post-notice';
export const NOTICE_TEXT = Object.freeze({
  'no-rules': 'Auto-post is on but no rule says what to post: nothing uploads',
  'unfilled-placeholders': 'Some clips wait: their text has a placeholder your profile does not fill',
  'bad-rules': 'Auto-post is on but the posting rules have a mistake: nothing uploads',
  'not-signed-in': 'Auto-post is on but YouTube is not signed in: nothing uploads',
  'no-oauth-client': 'Auto-post is on but the YouTube app key is missing: nothing uploads',
  'schedule-scope-missing': 'Auto-post is on but YouTube needs a new sign-in to read scheduled posts: nothing uploads',
  'sender-stuck': 'Auto-post is on but a posting lock was left behind by a closed copy of Ujwalam: nothing uploads until you clear it',
  'sender-elsewhere':'Auto-post is on but another copy of Ujwalam holds the posting lock: nothing uploads from here',
  'quota-fallback':'YouTube said the upload quota is used up: uploads wait until tomorrow and are counted the old way (1,650 units each) until then',
});

/** Where the user's own rules live: <dataDir>/posting/auto-post-rules.json (survives app updates). */
export function userRulesFile(dataDir) { return path.join(dataDir, 'posting', RULES_NAME); }

/** The rules file to read: an explicit file wins; else the user's file in the data dir when it exists; else the shipped
 *  template (empty rules). A user file that exists is always the one used, so a bad one fails closed in loadRules. */
export function rulesFileFor(dataDir, explicit) {
  if (typeof explicit === 'string' && explicit) return explicit;
  if (typeof dataDir === 'string' && dataDir) { const u = userRulesFile(dataDir); if (existsSync(u)) return u; }
  return DEFAULT_RULES;
}

/** Copy the shipped template to the user path unless a file is already there. -> { path, created }. Never overwrites. */
export function initUserRules(dataDir) {
  const dest = userRulesFile(dataDir);
  if (existsSync(dest)) return { path: dest, created: false };
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(DEFAULT_RULES, dest, constants.COPYFILE_EXCL);
  return { path: dest, created: true };
}

/**
 * LU2 (D324): the rules as a live source. get() re-reads the rules file when it changes (the user's file may appear
 * or be edited while the app runs, also while live): a valid version applies at once; an invalid one keeps the last
 * good version (the user's own rules, read earlier) and is reported through report(). With no good version yet (a
 * broken file at start) get() throws AutoPostError 'bad-rules' as loadRules does, so a broken file still fails closed.
 * opts: { dataDir, explicit?, report? }.
 */
export function createRulesSource({ dataDir, explicit, report } = {}) {
  let src = null;
  const parse = (text) => {
    let j;
    try { j = parseJsonText(text); } catch { throw new AutoPostError('bad-rules', 'rules file: not valid JSON'); }
    return validateRules(j);
  };
  const current = () => {
    const f = rulesFileFor(dataDir, explicit);
    if (!src || src.file !== f) src = createDataSource({ kind: 'posting-rules', file: f, parse, report });
    return src;
  };
  return {
    get() {
      try { return current().get(); } catch (e) { throw e instanceof AutoPostError ? e : new AutoPostError('bad-rules', e?.message ?? 'rules file: missing or not valid JSON'); }
    },
    file: () => current().file,
    status: () => current().status(),
    watch: (o) => current().watch(o),
  };
}

export function loadRules(file = DEFAULT_RULES) {
  let j;
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new AutoPostError('bad-rules', 'rules file: missing or not valid JSON'); }
  return validateRules(j);
}

// ---------------------------------------------------------------- log (the auto ledger)

export function createAutoLog(file) {
  const read = () => { try { const j = JSON.parse(readFileSync(file, 'utf8')); return isPlain(j) && Array.isArray(j.entries) ? j : { version: 1, entries: [] }; } catch { return { version: 1, entries: [] }; } };
  return {
    file,
    list: () => read().entries,
    append(entry) {
      const j = read(); j.entries.push(entry);
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(j, null, 2)); renameSync(tmp, file);
    },
  };
}

// ---------------------------------------------------------------- fail-closed live check

/** -> null when safe, else a reason. Any sink (stream or not) active/starting blocks; unreadable state blocks. */
export async function liveBlock(outputsStatus) {
  let st;
  try { st = await outputsStatus(); } catch { return 'output-state-unreadable'; }
  if (!isPlain(st) || !Array.isArray(st.sinks)) return 'output-state-unreadable';
  if (st.sinks.some((s) => !isPlain(s) || s.active === true || ACTIVE.has(s.state))) return 'output-live';
  return null;
}

// ---------------------------------------------------------------- planning

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

/**
 * RP5 (D373, flag self-learning): posts in the learned kind shares. Each next post is from the kind furthest below its
 * share of the posts taken so far (score order inside a kind; a tie goes to the higher score). Only the ORDER changes,
 * so inside a rule's daily cap the kinds come out in about these shares; the count per day and the targets do not change.
 */
export function mixOrder(posts, kindShares) {
  const queues = new Map();
  for (const p of posts) { const k = p.kind ?? 'short'; if (!queues.has(k)) queues.set(k, []); queues.get(k).push(p); }
  const taken = new Map([...queues.keys()].map((k) => [k, 0]));
  const out = [];
  while (out.length < posts.length) {
    let best = null; let bestGap = -Infinity;
    for (const [k, q] of queues) {
      if (!q.length) continue;
      const share = Number.isFinite(kindShares[k]) ? kindShares[k] : 0;
      const gap = share * (out.length + 1) - taken.get(k);
      if (gap > bestGap + 1e-12 || (Math.abs(gap - bestGap) <= 1e-12 && (q[0].score ?? -Infinity) > (queues.get(best)[0].score ?? -Infinity))) { best = k; bestGap = gap; }
    }
    out.push(queues.get(best).shift());
    taken.set(best, taken.get(best) + 1);
  }
  return out;
}

/** The smallest score the clip ranker keeps (data/clip/ranking.json minScore: a Triple Kill streak, user 2026-11-07).
 *  The clipper publishes only clips at or above it, so a short in the clips folder without its own score has at least it. */
export function rankerMinScore(file = DEFAULT_RANKING) {
  try { const v = JSON.parse(readFileSync(file, 'utf8'))?.minScore; return Number.isFinite(v) ? v : null; } catch { return null; }
}

/** Posting order (D375, user 2026-11-13: oldest first): by madeAt (from the clip's file name), then the higher score,
 *  then the id (stable). A post without madeAt goes last. Pure. */
export function oldestFirst(posts) {
  const key = (p) => (typeof p.madeAt === 'string' ? p.madeAt : '￿');
  return [...posts].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) || ((b.score ?? -Infinity) - (a.score ?? -Infinity)) || String(a.id).localeCompare(String(b.id)));
}

/** Pure. posts = store.list() views. Returns what a run would do, oldest first (D375), caps applied.
 *  kindShares (RP5, only while the flag self-learning is on and a learned mix is in use): the order follows mixOrder.
 *  maxUploadsPerDay (D375, optional): one daily cap for approvals and for uploads across all rules.
 *  order (D403, optional): (posts) -> posts in posting order, replacing oldest first (the chain passes the backlog order).
 *  unscoredFloor (D375, optional; the chain passes rankerMinScore()): a short from the clips folder has no score of its
 *  own, but the clipper only publishes clips at or above that floor; such a short passes a rule whose minScore is not
 *  above the floor, and is skipped ('no-score') by a stricter rule. Without it, a short with no score is always skipped. */
export function planAuto({ posts, rules, autoUpload, log, now, kindShares = null, maxUploadsPerDay = null, unscoredFloor = null, order = null, youtubeSource = null }) {
  const today = dayOf(now);
  const plan = [];
  const count = (ruleId, action) => log.filter((e) => e.ruleId === ruleId && e.action === action && String(e.at).slice(0, 10) === today).length;
  const autoApproved = new Set(log.filter((e) => e.action === 'approve').map((e) => e.id));
  const autoUploaded = new Set(log.filter((e) => e.action === 'upload' || e.action === 'upload-failed').map((e) => e.id));
  const used = new Map();
  const countAll = (action) => log.filter((e) => e.action === action && String(e.at).slice(0, 10) === today).length;
  const take = (ruleId, action, cap) => {
    const k = `${ruleId}:${action}`; const n = used.get(k) ?? count(ruleId, action);
    if (n >= cap) return false;
    if (Number.isInteger(maxUploadsPerDay)) {
      const g = `*:${action}`; const m = used.get(g) ?? countAll(action);
      if (m >= maxUploadsPerDay) return false;
      used.set(g, m + 1);
    }
    used.set(k, n + 1); return true;
  };
  const claimed = new Set();
  // D403: the random-daily backlog order (backlog-order.mjs) when the chain passes one; else oldest first (D375).
  const ordered = typeof order === 'function' ? order(posts) : oldestFirst(posts);
  const sorted = kindShares ? mixOrder(ordered, kindShares) : ordered;
  for (const rule of rules) {
    // youtubeSource 'instagram-winners': approvals only; YouTube gets the Instagram winners (instagramWinnerCandidates)
    const canUpload = autoUpload && youtubeSource !== 'instagram-winners' && UPLOAD_TARGETS.includes(rule.target);
    for (const p of sorted) {
      if (p.target !== rule.target || claimed.has(p.id)) continue;
      const kind = p.kind ?? 'short';
      if (!(rule.kinds ?? ['short']).includes(kind)) continue;
      if (rule.layouts && !rule.layouts.includes(p.layout)) continue;
      if (p.status === 'draft') {
        const skip = (reason) => plan.push({ id: p.id, ruleId: rule.id, action: 'skip', reason });
        if (autoApproved.has(p.id)) { skip('already-auto-approved'); continue; }
        // minScore ranks clips only; a montage or won reel has no clip score, so listing its kind in a rule is the opt-in.
        if (kind === 'short') {
          if (!Number.isFinite(p.score)) {
            if (!(Number.isFinite(unscoredFloor) && rule.minScore <= unscoredFloor)) { skip('no-score'); continue; }
          } else if (p.score < rule.minScore) continue;
        }
        if (p.limits && p.limits.ok === false) { skip('over-limit'); continue; }
        if (p.unresolved && p.unresolved.length) { skip('unresolved-placeholders'); continue; }
        if (!take(rule.id, 'approve', rule.maxPerDay)) { skip('max-per-day'); continue; }
        claimed.add(p.id);
        plan.push({ id: p.id, ruleId: rule.id, action: 'approve', reason: Number.isFinite(p.score) ? `score ${p.score} >= ${rule.minScore}` : `published by the clipper (score >= ${unscoredFloor})` });
        if (canUpload && take(rule.id, 'upload', rule.maxPerDay)) plan.push({ id: p.id, ruleId: rule.id, action: 'upload', reason: 'autoUpload on, scheduled' });
      } else if (p.status === 'approved' && canUpload && autoApproved.has(p.id) && !autoUploaded.has(p.id)) {
        claimed.add(p.id);
        if (!take(rule.id, 'upload', rule.maxPerDay)) { plan.push({ id: p.id, ruleId: rule.id, action: 'skip', reason: 'max-per-day' }); continue; }
        plan.push({ id: p.id, ruleId: rule.id, action: 'upload', reason: 'auto-approved earlier, autoUpload on, scheduled' });
      }
    }
  }
  return plan;
}

// ---------------------------------------------------------------- run

/**
 * opts: { store, rules: {autoUpload, rules, maxUploadsPerDay?}, outputsStatus, upload?(id) -> Promise, logFile, now?, kindShares? (RP5), unscoredFloor? (D375) }
 * `upload` is injected (CLI passes uploadPost with real auth; tests pass a fake). Without it: approvals only.
 */
export async function runAuto(opts) {
  const nowFn = opts.now ?? (() => new Date());
  const log = createAutoLog(opts.logFile);
  const blocked = await liveBlock(opts.outputsStatus);
  if (blocked) return { refused: blocked, done: [] };
  const plan = planAuto({ posts: opts.store.list(), rules: opts.rules.rules, autoUpload: opts.rules.autoUpload && typeof opts.upload === 'function', log: log.list(), now: nowFn(), kindShares: opts.kindShares ?? null, maxUploadsPerDay: opts.rules.maxUploadsPerDay ?? null, unscoredFloor: opts.unscoredFloor ?? null, order: opts.order ?? null, youtubeSource: opts.rules.youtubeSource ?? null });
  const done = []; let uploadsStopped = false;
  const record = (e) => { const entry = { at: nowFn().toISOString(), ...e }; log.append(entry); done.push(entry); };
  for (const step of plan) {
    if (step.action === 'skip') continue;
    if (step.action === 'approve') {
      const r = await opts.store.setStatus(step.id, 'approved');
      if (typeof r === 'string') { record({ id: step.id, ruleId: step.ruleId, action: 'approve-refused', reason: r }); continue; }
      record({ id: step.id, ruleId: step.ruleId, action: 'approve', reason: step.reason });
      continue;
    }
    if (step.action === 'upload') {
      if (uploadsStopped) continue;
      // re-check right before each upload: a stream may have started during a long run
      const again = await liveBlock(opts.outputsStatus);
      if (again) { record({ id: step.id, ruleId: step.ruleId, action: 'upload-refused', reason: again }); uploadsStopped = true; continue; }
      const cur = opts.store.get(step.id);
      if (!cur || cur.status !== 'approved') continue; // approval refused above, or changed
      // log the attempt BEFORE the call: a crash mid-upload can never lead to a second automatic attempt
      record({ id: step.id, ruleId: step.ruleId, action: 'upload', reason: step.reason });
      try { await opts.upload(step.id); } catch (e) {
        record({ id: step.id, ruleId: step.ruleId, action: 'upload-failed', reason: String(e?.code ?? 'error').slice(0, 40) });
        uploadsStopped = true; // one failure (sign-in, quota) ends uploads for this run
      }
    }
  }
  return { refused: null, done };
}

export const describeMode = ({ flagOn, rules }) => ({
  enabled: flagOn === true && rules.rules.length > 0,
  flagOn: flagOn === true,
  autoUpload: rules.autoUpload,
  ruleCount: rules.rules.length,
  privacy: 'private',
});
