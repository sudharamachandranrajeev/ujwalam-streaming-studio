// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Word Slam word picker (D522, WS1): pure message -> { keyword | word } | null. Synthetic text only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileBlocklist, loadBlocklistJson } from '../services/event-core/moderation/index.mjs';
import { capWord, explainWordSlam, findKeyword, pickWordSlam, resolveWordSlamConfig } from '../services/overlay-server/word-slam-picker.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'word-slam.json'), 'utf8'));
const cfg = resolveWordSlamConfig(RAW);
const SHARED = compileBlocklist(loadBlocklistJson({ localFile: null }).json); // committed list only, never the local overlay
const EMPTY = compileBlocklist({});
const ev = (text, extra = {}) => ({ kind: 'chat.message', id: 'm', platform: 'twitch', user: { pseudoId: 'p1', displayName: 'viewer_one' }, text, emotes: [], ...extra });
const pick = (text, extra, bl = SHARED) => pickWordSlam(ev(text, extra), { cfg, blocklist: bl, rng: () => 0 });
const why = (text, extra, bl = SHARED) => explainWordSlam(ev(text, extra), { cfg, blocklist: bl, rng: () => 0 });

describe('word-slam config', () => {
  test('the committed file resolves; legacy values kept; every value has a source', () => {
    assert.equal(cfg.holdMs, 3000);
    assert.equal(cfg.cooldownMs, 900);
    assert.equal(cfg.maxConcurrent, 2);
    assert.equal(cfg.queueMax, 4);
    assert.equal(cfg.perUserCooldownMs, 4000);
    assert.deepEqual([cfg.minLen, cfg.maxLen, cfg.jitterPct, cfg.maxTiltDeg], [2, 16, 7, 3]);
    assert.ok(cfg.enterMs < 600 && cfg.exitMs < 400);
    assert.equal(Object.keys(cfg.keywords).length, 13);
    assert.equal(cfg.keywords.fuck.text, 'F*CK!', 'the swear is shown masked');
    const walk = (o, at) => {
      for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, 'value')) assert.ok(typeof v.source === 'string' && /legacy\/spark\/comic-pop\.html:\d|proposal, UNVERIFIED|user answer|plan 2026-12-13/.test(v.source), `${at}.${k} source`);
        else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, `${at}.${k}`);
      }
    };
    walk(RAW, 'word-slam');
    for (const [k, v] of Object.entries(RAW.keywords)) assert.match(v.source, /^legacy\/spark\/comic-pop\.html:\d+$/, k);
  });

  test('bad values are refused', () => {
    assert.throws(() => resolveWordSlamConfig({ ...RAW, timings: { ...RAW.timings, enterMs: { value: 700 } } }), /enterMs/);
    assert.throws(() => resolveWordSlamConfig({ ...RAW, timings: { ...RAW.timings, exitMs: { value: 400 } } }), /exitMs/);
    assert.throws(() => resolveWordSlamConfig({ ...RAW, keywords: { 'Bad Key': { text: 'X', accent: '--ember', tilt: 0, sound: 'tick', source: 's' } } }), /keyword/);
    assert.throws(() => resolveWordSlamConfig({ ...RAW, keywords: { gg: { text: 'GG', accent: 'red', tilt: 0, sound: 'tick', source: 's' } } }), /accent/);
    assert.throws(() => resolveWordSlamConfig({ ...RAW, sound: { ...RAW.sound, volume: { value: 0.9 } } }), /volume/);
    assert.throws(() => resolveWordSlamConfig({ ...RAW, timings: { ...RAW.timings, maxConcurrent: { value: 3 } } }), /maxConcurrent/);
  });
});

describe('pickWordSlam', () => {
  test('the most shoutable word wins (legacy scoring): length, ALL CAPS, a letter three times', () => {
    assert.deepEqual(pick('that was an incredible play'), { kind: 'word', text: 'INCREDIBLE' });
    assert.deepEqual(pick('nice one LETSGO'), { kind: 'word', text: 'LETSGO' });
    assert.deepEqual(pick('noooo way man'), { kind: 'word', text: 'NOOOO' });
  });

  test('stopwords alone give nothing', () => {
    assert.equal(pick('i am so very much here'), null);
    assert.equal(why('the and of').reason, 'no-word');
  });

  test('keywords anywhere win, first mention first, with or without !', () => {
    assert.deepEqual(pick('what a HEADSHOT that was'), { kind: 'keyword', key: 'headshot', text: 'HEADSHOT', accent: '--flare', tilt: 1, sound: 'click' });
    assert.equal(pick('lol gg everyone').key, 'lol');
    assert.equal(pick('everyone gg lol').key, 'gg');
    assert.equal(pick('ok !clutch').key, 'clutch');
    assert.equal(pick('GG').text, 'GG!');
    assert.deepEqual(pick('eggs for breakfast'), { kind: 'word', text: 'BREAKFAST' }, 'no keyword inside a longer word');
  });

  test('a keyword command shows; any other command never does', () => {
    assert.equal(pick('!gg').text, 'GG!');
    assert.equal(pick('!GG well played').text, 'GG!');
    assert.equal(pick('!uptime please'), null);
    assert.equal(why('/me dances wildly').reason, 'command');
    assert.equal(why('!discord').reason, 'command');
  });

  test('links, mentions, channels, emotes and bare numbers never pop', () => {
    assert.equal(why('look https://example.test/aaaaaaaaaaa wow').reason, 'blocked', 'the shared list drops any message with a link');
    assert.equal(why('www.example.test').reason, 'blocked');
    // with a list that lets it through, the link token itself is still never a word
    assert.deepEqual(pick('look https://example.test/aaaaaaaaaaa amazing', undefined, EMPTY), { kind: 'word', text: 'AMAZING' });
    assert.deepEqual(pick('www.exampleexample.test nice', undefined, EMPTY), { kind: 'word', text: 'NICE' });
    assert.equal(why('visit example dot com today').reason, 'link');
    assert.deepEqual(pick('@someone_long_name hello'), { kind: 'word', text: 'HELLO' });
    assert.deepEqual(pick('#someverylongchannel hello'), { kind: 'word', text: 'HELLO' });
    assert.deepEqual(pick('PogChampion hello', { emotes: [{ id: '1', name: 'PogChampion' }] }), { kind: 'word', text: 'HELLO' });
    assert.deepEqual(pick(':party_parrot: hello'), { kind: 'word', text: 'HELLO' });
    assert.equal(pick('1234567890 99999'), null);
    assert.deepEqual(pick('12345 nice'), { kind: 'word', text: 'NICE' });
  });

  test('control, zero-width and bidi characters are stripped before anything else', () => {
    assert.deepEqual(pick('he​llo‮ there\u0007'), { kind: 'word', text: 'HELLO' });
    assert.deepEqual(pick('g​g'), pick('gg'), 'a zero-width split keyword is still the keyword');
    assert.equal(why('​‏⁦').reason, 'empty');
  });

  test('words are capped at 16 characters (15 + ellipsis)', () => {
    const j = pick('supercalifragilisticexpialidocious');
    assert.equal([...j.text].length, 16);
    assert.ok(j.text.endsWith('…'));
    assert.equal(capWord('abc', 16), 'ABC');
    assert.equal([...capWord('a'.repeat(40), 16)].length, 16);
  });

  test('blocklist terms are never returned; a blocked message gives no pop at all', () => {
    assert.equal(why('you are a fuck').reason, 'blocked', 'shared list drops the message (as the event core does upstream)');
    assert.equal(why('total shit play').reason, 'blocked');
    const bl = compileBlocklist({ dropMessage: ['\\bbadword\\b'] });
    assert.equal(pickWordSlam(ev('what a badword'), { cfg, blocklist: bl, rng: () => 0 }), null);
  });

  test('a blocked single word never pops even when the message passes (word-level check)', () => {
    const bl = compileBlocklist({ dropMessage: ['^zzzbadword$'] }); // matches the lone word only, not the message
    assert.deepEqual(pickWordSlam(ev('zzzbadword nice'), { cfg, blocklist: bl, rng: () => 0 }), { kind: 'word', text: 'NICE' });
  });

  test('masked swear keyword shows only when the blocklist lets the message through', () => {
    assert.deepEqual(pick('oh fuck', undefined, EMPTY), { kind: 'keyword', key: 'fuck', text: 'F*CK!', accent: '--threat', tilt: -2, sound: 'click' });
    assert.equal(pick('oh fuck'), null, 'shared list: never shown');
  });

  test('personal details and blocked senders give no pop', () => {
    assert.equal(why('mail me at someone@example.test').reason, 'pii');
    assert.equal(why('call 555 123 4567 now').reason, 'pii');
    const bl = compileBlocklist({ dropUser: ['somebot'] });
    assert.equal(explainWordSlam(ev('hello there', { user: { pseudoId: 'b', displayName: 'SomeBot' } }), { cfg, blocklist: bl }).reason, 'bot');
  });

  test('only the one word is returned: never the sender or the rest of the message', () => {
    const j = pick('amazing teamwork everyone', { user: { pseudoId: 'p', displayName: 'longviewername' } });
    assert.deepEqual(Object.keys(j).sort(), ['kind', 'text']);
    assert.ok(!/LONGVIEWERNAME/.test(j.text));
  });

  test('ties are broken by the rng (seeded)', () => {
    const a = pickWordSlam(ev('alpha bravo'), { cfg, blocklist: SHARED, rng: () => 0 });
    const b = pickWordSlam(ev('alpha bravo'), { cfg, blocklist: SHARED, rng: () => 0.99 });
    assert.deepEqual([a.text, b.text], ['ALPHA', 'BRAVO']);
  });

  test('popEveryMessage off: keywords only', () => {
    const only = resolveWordSlamConfig({ ...RAW, popEveryMessage: { value: false, source: 's' } });
    assert.equal(explainWordSlam(ev('incredible'), { cfg: only, blocklist: SHARED }).reason, 'no-keyword');
    assert.equal(pickWordSlam(ev('gg'), { cfg: only, blocklist: SHARED }).key, 'gg');
  });

  test('findKeyword: Unicode word edges', () => {
    assert.equal(findKeyword('ggwp', cfg.keywords), null);
    assert.equal(findKeyword('wow, gg', cfg.keywords), 'wow');
    assert.equal(findKeyword('(boom)', cfg.keywords), 'boom');
  });

  test('non-chat or odd input never throws', () => {
    for (const bad of [null, {}, { text: 5 }, { text: '' }, { text: '   ' }]) assert.equal(pickWordSlam(bad, { cfg, blocklist: SHARED }), null);
  });
});
