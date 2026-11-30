// SPDX-License-Identifier: GPL-3.0-or-later
// D467 chat-wide feedback: synthetic chat rows only (placeholder names), headless, read-only database.
process.env.UJWALAM_HEADLESS = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectFeedback, classifyChat, loadTopics, silentPlatformNote } from '../tools/collect-stream-feedback.mjs';
import { feedbackSavedText } from '../services/studio-ui/live-test-kit.mjs';

const rules = loadTopics();
const T0 = Date.parse('2026-11-30T18:00:00Z');
const min = (n) => T0 + n * 60_000;
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ujw-cwf-'));
function mkDb(dir, rows) {
  const file = path.join(dir, 'event-core.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE chat_raw (event_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, platform TEXT NOT NULL, display_name TEXT, text TEXT)');
  const ins = db.prepare('INSERT INTO chat_raw VALUES (?, ?, ?, ?, ?)');
  for (const r of rows) ins.run(...r);
  db.close();
  return file;
}
const opts = (dir, extra = {}) => ({ dbFile: path.join(dir, 'event-core.db'), date: '2026-11-30', since: new Date(T0).toISOString(), until: new Date(min(80)).toISOString(), outDir: path.join(dir, 'out'), ...extra });

test('topic matching: English, whole words, case-insensitive', () => {
  assert.deepEqual(classifyChat('the stream is LAGGING a lot', rules), ['lag']);
  assert.deepEqual(classifyChat('Frame   drops again', rules), ['lag']);
  assert.deepEqual(classifyChat('cant hear you, also blurry', rules).sort(), ['audio', 'video']);
  assert.deepEqual(classifyChat('face cam is covering the game', rules), ['layout']);
  assert.deepEqual(classifyChat('overlay not working', rules).sort(), ['broken', 'layout']);
  assert.deepEqual(classifyChat('so smooth, good quality', rules), ['positive']);
  assert.deepEqual(classifyChat('hello everyone', rules), []);
  assert.deepEqual(classifyChat('flagged the lagoon', rules), [], 'whole words only');
});

test('negation: "no lag" is praise, not a lag report', () => {
  assert.deepEqual(classifyChat('no lag at all', rules), ['positive']);
  assert.deepEqual(classifyChat('not buffering for me', rules), []);
});

test('Manglish and Malayalam-script entries match (unverified rules)', () => {
  assert.deepEqual(classifyChat('sound illa bro', rules), ['audio']);
  assert.deepEqual(classifyChat('stream hang aavunnu', rules), ['lag']);
  assert.deepEqual(classifyChat('ശബ്ദം കേൾക്കുന്നില്ല', rules), ['audio']);
  assert.deepEqual(classifyChat('അടിപൊളി ക്വാളിറ്റി', rules), ['positive']);
  assert.equal(rules.topics.find((t) => t.id === 'audio').re.flags.includes('u'), true);
});

test('terms are data, not patterns: regex characters are escaped and cannot blow up', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 't.json');
    writeFileSync(f, JSON.stringify({ negators: [], topics: [{ id: 'x', label: 'x', kind: 'problem', terms: ['(a+)+$', 'c++', '.*'] }] }));
    const r = loadTopics(f);
    assert.deepEqual(classifyChat('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!', r), []);
    assert.deepEqual(classifyChat('text (a+)+$ here', r), ['x']);
    assert.deepEqual(classifyChat('anything', r), [], '".*" is literal');
    writeFileSync(f, JSON.stringify({ topics: [{ id: 'Bad Id', kind: 'problem', terms: ['a'] }] }));
    assert.throws(() => loadTopics(f));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('collector: whole-chat window, summary at top, grouped lines, unmatched only counted, escaping, rerun is stable', () => {
  const dir = tmp();
  try {
    const rows = [
      ['a1', min(1), 'youtube', 'viewer-1', 'hello hello'],
      ['a2', min(5), 'youtube', 'viewer-2', 'the video is *blurry* <b>'],
      ['a3', min(65), 'twitch', 'viewer-3', 'so laggy [now]'],
      ['a4', min(66), 'twitch', 'viewer-4', 'sound illa'],
      ['a5', min(70), 'youtube', 'viewer-5', 'so smooth'],
      ['a6', min(71), 'youtube', 'viewer-6', 'nice play zzq'],
      ['b1', min(10), 'youtube', 'bot-1', 'TEST: how does it look?'],
      ['b2', min(12), 'youtube', 'viewer-7', 'looks fine to me'],
      ['c1', min(-30), 'youtube', 'viewer-8', 'lag before the stream'],
    ];
    mkDb(dir, rows);
    const o = opts(dir, { questionPrefix: 'TEST:', botName: 'bot-1' });
    const r = collectFeedback(o);
    const md = readFileSync(r.file, 'utf8');
    assert.equal(r.read, 7, 'question row and pre-stream row are not read');
    assert.equal(r.hinted, 3);
    assert.equal(r.total, 5, 'a2 a3 a4 a5 and the direct reply b2');
    assert.ok(md.includes('Chat read: 7'));
    assert.match(md, /- lag, buffering, freezing \[lag\]: 1, first \+1:05:00, last \+1:05:00/);
    assert.match(md, /\[direct\]: 1/);
    assert.ok(md.indexOf('Summary by topic') < md.indexOf('## lag, buffering'));
    assert.ok(!md.includes('hello hello') && !md.includes('zzq') && !md.includes('before the stream'), 'unmatched chat is not copied');
    assert.ok(md.includes('\\*blurry\\*') && md.includes('\\<b\\>'), 'escaping kept');
    assert.deepEqual(r.silent, ['kick']);
    assert.match(md, /No Kick chat was received. Is Streamer.bot running\?/);
    const again = collectFeedback(o);
    assert.equal(again.added, 0);
    assert.equal(again.total, 5);
    assert.equal(readFileSync(r.file, 'utf8'), md, 'identical on re-run');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('zero chat: all platforms silent note, and the studio notice says so in plain words', () => {
  const dir = tmp();
  try {
    mkDb(dir, []);
    const r = collectFeedback(opts(dir));
    assert.equal(r.read, 0);
    assert.deepEqual(r.silent, ['youtube', 'twitch', 'kick']);
    assert.match(silentPlatformNote({}), /No chat was received from YouTube, Twitch or Kick\. Is Streamer\.bot running\?/);
    const text = feedbackSavedText({ ...r, name: 'x.md' });
    assert.match(text, /Chat read: 0 message\(s\); 0 hinted at a problem/);
    assert.match(text, /Is Streamer\.bot running\?/);
    assert.equal(feedbackSavedText({ total: 2, counts: { youtube: 2, twitch: 0, kick: 0 }, name: 'x.md' }).startsWith('Viewer feedback saved: 2'), true, 'old result shape still works');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('learning labels carry the topic but never a name or text', () => {
  const dir = tmp(); const ldir = path.join(dir, 'ld');
  try {
    mkDb(dir, [['l1', min(2), 'twitch', 'viewer-name-zz', 'the audio is too loud today']]);
    const r = collectFeedback(opts(dir, { learningDataDir: ldir }));
    assert.equal(r.labels, 1);
    const sess = readdirSync(path.join(ldir, 'learning-store')).find((n) => n.startsWith('stream-'));
    const all = readdirSync(path.join(ldir, 'learning-store', sess)).map((n) => readFileSync(path.join(ldir, 'learning-store', sess, n), 'utf8')).join('\n');
    assert.ok(all.includes('"topic":"audio"'), all);
    assert.ok(!all.includes('viewer-name-zz') && !all.includes('too loud'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
