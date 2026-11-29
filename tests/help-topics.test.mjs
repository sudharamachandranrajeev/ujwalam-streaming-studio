// SPDX-License-Identifier: GPL-3.0-or-later
// Searchable help (2026-11-29): data/help/topics.json is valid, and app/studio/qml/helpSearch.js ranks and filters as the
// help panel and the command palette expect. The QML itself needs the built studio (see docs/evidence/2026-11-29-searchable-help.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const { topics } = JSON.parse(read('../data/help/topics.json'));

// helpSearch.js is a plain QML JavaScript file with no imports: run it in a bare context.
const ctx = vm.createContext({});
vm.runInContext(read('../app/studio/qml/helpSearch.js'), ctx);
const { search, byId, settingsPage } = ctx;
const ids = (list) => Array.from(list, (t) => t.id);

// Settings pages the palette lists as commands ("Settings: <page>"), read from the dialog's own page list.
const dialog = read('../app/studio/qml/SettingsDialog.qml');
const pages = new Set([...dialog.match(/readonly property var groups: \[([\s\S]*?)\n    \]/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  .filter((s) => !['GENERAL', 'LIVE', 'STUDIO', 'CLIPS', ''].includes(s) && s !== 'heading' && s !== 'pages'));

test('topics file: shape, unique ids, related and open targets exist', () => {
  assert.ok(topics.length >= 15);
  const seen = new Set();
  for (const t of topics) {
    assert.match(t.id, /^[a-z0-9-]+$/);
    assert.ok(!seen.has(t.id), `duplicate id ${t.id}`);
    seen.add(t.id);
    assert.ok(typeof t.title === 'string' && t.title.length > 3, t.id);
    assert.ok(typeof t.body === 'string' && t.body.length > 40, t.id);
    assert.ok(Array.isArray(t.keywords) && t.keywords.length > 0 && t.keywords.every((k) => typeof k === 'string'), t.id);
    assert.equal(typeof t.verified, 'boolean', t.id);
    assert.ok(Array.isArray(t.related), t.id);
  }
  for (const t of topics) {
    for (const r of t.related) assert.ok(seen.has(r) && r !== t.id, `${t.id}: related ${r}`);
    if (t.open !== undefined) {
      const page = settingsPage(t.open);
      assert.ok(page !== '' && pages.has(page), `${t.id}: open target ${t.open} is not a Settings page`);
    }
  }
});

test('topics file: covers the required subjects', () => {
  for (const q of ['go live', 'stream key', 'twitch', 'kick', 'facebook', 'instagram', 'scene', 'mixer', 'cue', 'character voice', 'speaker.bot',
    'streamer.bot', 'match reel', 'impact', 'montage', 'beatdrop', 'countdown', 'long highlights', 'slow motion', 'realism', 'captions', 'music',
    'post', 'update', 'stutter', 'no game sound', 'chat is not read']) {
    assert.ok(search(topics, q).length > 0, `no topic for "${q}"`);
  }
});

test('topics file: no private terms, no keys, plain text only', () => {
  const text = JSON.stringify(topics);
  assert.doesNotMatch(text, /@[a-z0-9-]+\.[a-z]{2,}/i); // no e-mail address
  assert.doesNotMatch(text, /[A-Za-z]:\\Users\\/i);      // no local user path
  assert.doesNotMatch(text, /<[a-z][^>]*>/i);           // no markup
  assert.doesNotMatch(text, /\b(sk|AIza|ghp|xox[bp])[-_A-Za-z0-9]{12,}/); // no key-looking string
});

test('search: an empty or blank query lists every topic in file order', () => {
  assert.deepEqual(ids(search(topics, '')), ids(topics));
  assert.deepEqual(ids(search(topics, '   ')), ids(topics));
  assert.deepEqual(ids(search(topics, undefined)), ids(topics));
});

test('search: case-insensitive, every word must match, nothing matches nonsense', () => {
  assert.deepEqual(ids(search(topics, 'STREAM KEY')), ids(search(topics, 'stream key')));
  assert.ok(ids(search(topics, 'stream key')).includes('stream-keys'));
  assert.deepEqual(ids(search(topics, 'zzzqqq')), []);
  assert.deepEqual(ids(search(topics, 'stream zzzqqq')), []);
  assert.deepEqual(ids(search([], 'x')), []);
});

test('search: title ranks above keywords, keywords above body', () => {
  const list = [
    { id: 'body', title: 'Alpha', keywords: ['beta'], body: 'the word gamma is here' },
    { id: 'keys', title: 'Alpha two', keywords: ['gamma'], body: 'nothing' },
    { id: 'title', title: 'Gamma topic', keywords: [], body: 'nothing' },
  ];
  assert.deepEqual(ids(search(list, 'gamma')), ['title', 'keys', 'body']);
  // equal scores keep file order
  assert.deepEqual(ids(search([{ id: 'a', title: 'x one', keywords: [], body: '' }, { id: 'b', title: 'x two', keywords: [], body: '' }], 'x')), ['a', 'b']);
});

test('search: real topics, a key question finds the right topic first', () => {
  assert.equal(search(topics, 'stream key')[0].id, 'stream-keys');
  assert.equal(search(topics, 'speaker.bot voice')[0].id, 'spoken-chat');
  assert.equal(search(topics, 'slow motion')[0].id, 'slow-motion-realism');
  assert.equal(search(topics, 'no game sound')[0].id, 'troubleshoot-no-game-sound');
});

test('byId and settingsPage', () => {
  assert.equal(byId(topics, 'captions').id, 'captions');
  assert.equal(byId(topics, 'nope'), null);
  assert.equal(settingsPage('settings:Clips'), 'Clips');
  assert.equal(settingsPage(undefined), '');
  assert.equal(settingsPage('window:growth'), '');
});
