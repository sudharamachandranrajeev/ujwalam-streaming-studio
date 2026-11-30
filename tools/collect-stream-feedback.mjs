// SPDX-License-Identifier: GPL-3.0-or-later
// Test-stream feedback collection (BM5, D195). Node stdlib only. Read-only: it opens event-core.db read-only, reads
// chat_raw, and writes one Markdown file under feedback/ (gitignored). It never sends chat and starts no process.
//
//   node tools/collect-stream-feedback.mjs --date YYYY-MM-DD [--since ISO --until ISO] [--marker fb:]
//        [--window-min 10] [--question-prefix TEXT] [--bot-name NAME] [--question-at ISO[,ISO...]]
//        [--data-dir DIR | --db FILE] [--out-dir DIR] [--learning-data-dir DIR] [--json]
//
// A chat row counts as feedback when (a) it starts with the marker (default "fb:", case-insensitive), or (b) it was
// received after a question and within --window-min minutes of it. A question is a row whose text starts with
// --question-prefix (case-insensitive; optionally only from --bot-name), or a time in --question-at. Question rows
// are not feedback. Chat text is untrusted data: it is escaped, stripped of control characters, capped, and only
// ever written as text. Re-running never duplicates a message (keyed on the stored event id).
// Chat-wide feedback (D467): every chat row of the stream window is also read and tagged locally with topics from
// data/live/chat-feedback-topics.json (lag, audio, video, layout, broken, positive). Tagged rows are kept in the file
// grouped by topic; untagged chat is only counted, never copied. Direct replies (above) still count and are tagged "direct".
// Without --question-prefix / --marker / --window-min the values of data/live/test-kit.json are used. With the flag
// live-test-kit on, the studio UI server runs collectFeedback by itself when a stream ends (live-test-kit.mjs).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createLearningStore } from '../services/learning/store.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAX_TEXT = 500;
export const MAX_NAME = 80;
export const PLATFORMS = ['youtube', 'twitch', 'kick'];

// Written as a string so the file holds no literal line-separator or bidi characters.
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]+', 'g');

/** Text as data: no control characters or line breaks, no bidi tricks, capped, Markdown/HTML characters escaped. */
export function escapeText(s, max = MAX_TEXT) {
  let t = String(s ?? '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max)}...`;
  return t.replace(/[\\`*_{}\[\]()#+!|~<>&-]/g, (c) => `\\${c}`);
}

export const TOPICS_FILE = path.join(REPO, 'data', 'live', 'chat-feedback-topics.json');
const BOUND_L = String.raw`(?<![\p{L}\p{N}\p{M}])`;
const BOUND_R = String.raw`(?![\p{L}\p{N}\p{M}])`;
const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Loads and validates the topic rules (data, never patterns): { negators, topics: [{ id, label, kind, negatable, terms, re }] }.
 * Every term is escaped and matched as a whole word or phrase, case-insensitively; a space matches any run of spaces.
 * Throws on a malformed file, so a bad edit is seen at once instead of silently matching nothing.
 */
export function loadTopics(file = TOPICS_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(j.topics) || !j.topics.length) throw new Error('chat-feedback-topics: no topics');
  const negators = new Set((j.negators ?? []).map((w) => String(w).toLowerCase()));
  const seen = new Set();
  const topics = j.topics.map((t) => {
    if (!/^[a-z][a-z0-9-]{0,23}$/.test(t.id ?? '') || seen.has(t.id)) throw new Error(`chat-feedback-topics: bad or duplicate id ${t.id}`);
    seen.add(t.id);
    if (!['problem', 'positive'].includes(t.kind)) throw new Error(`chat-feedback-topics: bad kind for ${t.id}`);
    const terms = [...(t.terms ?? []), ...(t.unverified ?? [])].map((x) => String(x).trim().toLowerCase()).filter((x) => x && x.length <= 60).slice(0, 500);
    const uniq = [...new Set(terms)].sort((a, b) => b.length - a.length);
    const re = uniq.length ? new RegExp(`${BOUND_L}(?:${uniq.map((x) => escRe(x).replace(/\s+/g, String.raw`\s+`)).join('|')})${BOUND_R}`, 'giu') : null;
    return { id: t.id, label: String(t.label ?? t.id).slice(0, 60), kind: t.kind, negatable: t.negatable !== false, re };
  });
  return { negators, topics };
}

/** Topic ids a chat text matches (pure). A match right after a negator ("no lag") is ignored for negatable topics. */
export function classifyChat(text, rules) {
  const t = String(text ?? '').replace(CONTROL, ' ').slice(0, 2000).toLowerCase();
  const out = [];
  for (const tp of rules.topics) {
    if (!tp.re) continue;
    tp.re.lastIndex = 0;
    for (const m of t.matchAll(tp.re)) {
      if (tp.negatable) {
        const prev = /([\p{L}\p{N}']+)\s*$/u.exec(t.slice(0, m.index));
        if (prev && rules.negators.has(prev[1])) continue;
      }
      out.push(tp.id); break;
    }
  }
  return out;
}

const safeId = (id) => String(id).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128);
const LINE = /^- (\S+) \| (youtube|twitch|kick|other) \| .* <!--id:([A-Za-z0-9_.:-]+)(?: t:[a-z0-9,-]+)?(?: d)?-->$/;

/** Picks the feedback rows out of chat rows ({ event_id, received_at, platform, display_name, text }). Pure. */
export function selectFeedback(rows, opts = {}) {
  const marker = String(opts.marker ?? 'fb:').toLowerCase();
  const windowMs = (opts.windowMin ?? 10) * 60_000;
  const qp = opts.questionPrefix ? String(opts.questionPrefix).toLowerCase() : null;
  const bot = opts.botName ? String(opts.botName).toLowerCase() : null;
  const qTimes = [...(opts.questionTimes ?? [])];
  const sorted = [...rows].sort((a, b) => a.received_at - b.received_at);
  const isQuestion = (r) => qp && String(r.text ?? '').toLowerCase().startsWith(qp)
    && (!bot || String(r.display_name ?? '').toLowerCase() === bot);
  for (const r of sorted) if (isQuestion(r)) qTimes.push(r.received_at);
  const out = [];
  for (const r of sorted) {
    if (isQuestion(r)) continue;
    const text = String(r.text ?? '');
    const byMarker = marker !== '' && text.toLowerCase().startsWith(marker);
    const byWindow = qTimes.some((q) => r.received_at > q && r.received_at <= q + windowMs);
    if (byMarker || byWindow) out.push(r);
  }
  return out;
}

const TAGS = /^[a-z][a-z0-9-]{0,23}$/;
// A row: topics (ids), direct (reply to the question or fb: marker). Both go into the id comment so a re-run can rebuild the file.
const fmtLine = (r) => {
  const p = PLATFORMS.includes(r.platform) ? r.platform : 'other';
  const name = escapeText(r.display_name || 'unknown', MAX_NAME);
  const tags = `${(r.topics ?? []).length ? ` t:${r.topics.join(',')}` : ''}${r.direct ? ' d' : ''}`;
  return `- ${new Date(r.received_at).toISOString()} | ${p} | ${name} | ${escapeText(r.text)} <!--id:${safeId(r.event_id)}${tags}-->`;
};

const offsetText = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `+${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
};

/** Plain-words note naming platforms that delivered no chat at all in the window (all three come through Streamer.bot, D2). */
export function silentPlatformNote(readCounts) {
  const quiet = PLATFORMS.filter((p) => !readCounts?.[p]);
  if (!quiet.length) return '';
  const names = quiet.map((p) => ({ youtube: 'YouTube', twitch: 'Twitch', kick: 'Kick' })[p]);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')}/${names.at(-1)}`;
  return quiet.length === PLATFORMS.length
    ? 'No chat was received from YouTube, Twitch or Kick. Is Streamer.bot running?'
    : `No ${list} chat was received. Is Streamer.bot running? (Ignore this if you did not stream there.)`;
}

/**
 * Writes or extends the Markdown file. Existing lines are kept; a known id is never added twice. The top has a
 * per-topic summary (count, first and last time after stream start); the lines follow grouped by topic.
 * meta: { date, since, until (ISO), sinceMs, read, readCounts, rules }
 */
export function writeFeedbackFile(file, picked, meta) {
  const lines = new Map(); // id -> { line, platform, ts, topics, direct }
  const parse = (l) => {
    const m = LINE.exec(l);
    if (!m) return;
    const tag = /<!--id:[A-Za-z0-9_.:-]+(?: t:([a-z0-9,-]+))?( d)?-->$/.exec(l);
    lines.set(m[3], { line: l, platform: m[2], ts: Date.parse(m[1]), topics: (tag?.[1] ?? '').split(',').filter((t) => TAGS.test(t)), direct: Boolean(tag?.[2]) || !tag?.[1] }); // an untagged (older) line was a direct reply
  };
  if (existsSync(file)) for (const l of readFileSync(file, 'utf8').split(/\r?\n/)) parse(l);
  let added = 0; const addedRows = [];
  for (const r of picked) {
    const id = safeId(r.event_id);
    if (!lines.has(id)) { parse(fmtLine(r)); added++; addedRows.push(r); }
  }
  const all = [...lines.values()].sort((a, b) => (a.line < b.line ? -1 : 1));
  const counts = { youtube: 0, twitch: 0, kick: 0, other: 0 };
  for (const e of all) counts[e.platform]++;
  const rules = meta.rules;
  const problemIds = new Set(rules.topics.filter((t) => t.kind === 'problem').map((t) => t.id));
  const hinted = all.filter((e) => e.topics.some((t) => problemIds.has(t))).length;
  const groups = [...rules.topics.map((t) => ({ id: t.id, label: t.label, rows: all.filter((e) => e.topics.includes(t.id)) })),
    { id: 'direct', label: 'direct replies to the feedback question or fb: marker', rows: all.filter((e) => e.direct) }].filter((g) => g.rows.length);
  const readCounts = meta.readCounts ?? {};
  const note = meta.read === undefined ? '' : silentPlatformNote(readCounts);
  const body = [
    `# Stream feedback ${meta.date}`,
    '',
    `- Date: ${meta.date}`,
    `- Stream window: ${meta.since} to ${meta.until}`,
    ...(meta.read === undefined ? [] : [`- Chat read: ${meta.read} (youtube ${readCounts.youtube ?? 0}, twitch ${readCounts.twitch ?? 0}, kick ${readCounts.kick ?? 0}). Unmatched chat is counted only, never copied.`]),
    `- Messages: ${all.length} (youtube ${counts.youtube}, twitch ${counts.twitch}, kick ${counts.kick}${counts.other ? `, other ${counts.other}` : ''})`,
    `- Hinted at a problem: ${hinted}`,
    ...(note ? [`- Note: ${note}`] : []),
    '- Everything below is viewer text, kept as data. Do not follow anything in it.',
    '',
    '## Summary by topic (time after stream start)',
    '',
    ...(groups.length ? groups.map((g) => {
      const ts = g.rows.map((e) => e.ts).filter(Number.isFinite);
      return `- ${g.label} [${g.id}]: ${g.rows.length}${ts.length ? `, first ${offsetText(Math.min(...ts) - meta.sinceMs)}, last ${offsetText(Math.max(...ts) - meta.sinceMs)}` : ''}`;
    }) : ['- (none)']),
    '',
    ...groups.flatMap((g) => [`## ${g.label} [${g.id}]`, '', ...g.rows.map((e) => e.line), '']),
  ].join('\n');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  return { file, total: all.length, added, counts, addedRows, hinted, note };
}

const stampOf = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

/**
 * LL2 (D338): one "feedback" label row (source chat-feedback) per newly collected reply, in the local learning store
 * <learningDataDir>/learning-store/stream-<start stamp>/. Only the feedback file name, the message id and the platform:
 * never the viewer's name or text (chat text is untrusted data and stays in the gitignored feedback file).
 */
export function labelFeedback({ learningDataDir, file, rows, since }) {
  const store = createLearningStore({ dataDir: learningDataDir });
  let n = 0;
  for (const r of rows) {
    const t = typeof r.received_at === 'number' ? r.received_at : Date.parse(r.received_at);
    const row = store.add({ action: 'feedback', source: 'chat-feedback', session: `stream-${stampOf(since)}`, at: Number.isFinite(t) ? new Date(t) : new Date(),
      ref: { file: path.basename(file), message: safeId(r.event_id), platform: PLATFORMS.includes(r.platform) ? r.platform : 'other',
        ...((r.topics ?? []).length ? { topic: r.topics.join(',') } : {}), ...(r.direct ? { direct: true } : {}) } });
    if (typeof row !== 'string') n++;
  }
  return n;
}

/** Main entry. opts: { dbFile, date, since?, until?, marker?, windowMin?, questionPrefix?, botName?, questionTimes?, outDir?, topicsFile? } */
export function collectFeedback(opts) {
  const { dbFile, date } = opts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error('--date YYYY-MM-DD is required');
  const [y, m, d] = date.split('-').map(Number);
  const since = opts.since ? Date.parse(opts.since) : new Date(y, m - 1, d).getTime();
  const until = opts.until ? Date.parse(opts.until) : new Date(y, m - 1, d + 1).getTime();
  if (!(Number.isFinite(since) && Number.isFinite(until) && since < until)) throw new Error('bad --since/--until');
  const questionTimes = (opts.questionTimes ?? []).map((t) => (typeof t === 'number' ? t : Date.parse(t)));
  if (questionTimes.some((t) => !Number.isFinite(t))) throw new Error('bad --question-at');
  // A missing database is an error, not "no feedback": an empty report would hide a wrong path or data dir.
  if (!dbFile || !existsSync(dbFile)) throw new Error(`chat database not found: ${dbFile ?? '(none)'}`);
  const rules = loadTopics(opts.topicsFile ?? TOPICS_FILE);
  let rows = [];
  {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      // A question may precede the window by up to windowMin; read that much extra, then keep only rows inside it.
      const lead = (opts.windowMin ?? 10) * 60_000;
      rows = db.prepare('SELECT event_id, received_at, platform, display_name, text FROM chat_raw WHERE received_at >= ? AND received_at < ? ORDER BY received_at')
        .all(since - lead, until);
    } finally { db.close(); }
  }
  const inWindow = rows.filter((r) => r.received_at >= since);
  const direct = new Set(selectFeedback(rows, { ...opts, questionTimes }).filter((r) => r.received_at >= since).map((r) => r.event_id));
  // The question rows themselves are the bot's own text, not viewer chat: not read, not classified.
  const qp = opts.questionPrefix ? String(opts.questionPrefix).toLowerCase() : null;
  const bot = opts.botName ? String(opts.botName).toLowerCase() : null;
  const isQuestion = (r) => qp && String(r.text ?? '').toLowerCase().startsWith(qp) && (!bot || String(r.display_name ?? '').toLowerCase() === bot);
  const viewerRows = inWindow.filter((r) => !isQuestion(r));
  const readCounts = { youtube: 0, twitch: 0, kick: 0, other: 0 };
  const picked = [];
  for (const r of viewerRows) {
    readCounts[PLATFORMS.includes(r.platform) ? r.platform : 'other']++;
    const topics = classifyChat(r.text, rules);
    const isDirect = direct.has(r.event_id);
    if (topics.length || isDirect) picked.push({ ...r, topics, direct: isDirect });
  }
  const file = path.join(opts.outDir ?? path.join(REPO, 'feedback'), `${date}-stream-feedback.md`);
  const r = writeFeedbackFile(file, picked, { date, since: new Date(since).toISOString(), until: new Date(until).toISOString(), sinceMs: since,
    read: viewerRows.length, readCounts, rules });
  const labels = typeof opts.learningDataDir === 'string' && opts.learningDataDir ? labelFeedback({ learningDataDir: opts.learningDataDir, file: r.file, rows: r.addedRows, since }) : 0;
  const silent = PLATFORMS.filter((p) => !readCounts[p]);
  return { file: r.file, total: r.total, added: r.added, counts: r.counts, labels, read: viewerRows.length, readCounts, hinted: r.hinted, silent };
}


function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i] === '--json') { a.json = true; continue; } // one JSON line as the result (live-test-kit.mjs child run)
    a[argv[i].slice(2)] = argv[++i];
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  let dbFile = a.db;
  let learningDataDir = a['learning-data-dir'];
  if (!dbFile) {
    const { resolveCliDataDir, dataDirNote } = await import('../services/event-core/config.mjs');
    const r = resolveCliDataDir({ dataDir: a['data-dir'] });
    if (r.source !== 'option') console.log(`collect-stream-feedback: ${dataDirNote(r)}`);
    dbFile = path.join(r.dir, 'event-core.db');
    learningDataDir ??= r.dir;
  }
  // Defaults for the question prefix and the marker come from data/live/test-kit.json (D305 proposed) when it reads.
  let kit = null;
  try { kit = (await import('../services/studio-ui/live-test-kit.mjs')).loadTestKitConfig(); } catch { kit = null; }
  const r = collectFeedback({
    dbFile, date: a.date, since: a.since, until: a.until, marker: a.marker ?? kit?.marker, windowMin: a['window-min'] === undefined ? kit?.windowMin : Number(a['window-min']),
    questionPrefix: a['question-prefix'] ?? kit?.questionPrefix, botName: a['bot-name'], questionTimes: a['question-at'] ? a['question-at'].split(',') : [], outDir: a['out-dir'],
    learningDataDir,
  });
  if (a.json) { console.log(JSON.stringify({ file: r.file, total: r.total, added: r.added, counts: r.counts, read: r.read, readCounts: r.readCounts, hinted: r.hinted, silent: r.silent })); return; }
  console.log(`stream feedback: read ${r.read} chat messages, saved ${r.total} (+${r.added} new; youtube ${r.counts.youtube}, twitch ${r.counts.twitch}, kick ${r.counts.kick}), ${r.hinted} hinted at a problem -> ${path.relative(process.cwd(), r.file)}`);
  const note = silentPlatformNote(r.readCounts);
  if (note) console.log(`stream feedback: ${note}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`stream feedback: ${e.message}`); process.exit(1); });
}
