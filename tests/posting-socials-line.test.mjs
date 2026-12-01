// SPDX-License-Identifier: GPL-3.0-or-later
// SM17 (user, 2026-12-01): post texts carry a socials line (YouTube, Twitch, Kick, Facebook) instead of "Community:".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderText } from '../services/posting/index.mjs';
import { socialsLine } from '../services/posting/reach-text.mjs';

const tpl = 'Clip {n}.\n\n{socials}\nend';
test('socials line: set handles in fixed order, placeholders and blanks left out', () => {
  assert.equal(socialsLine({ handles: { facebook: 'f', kick: 'k', youtube: 'y', twitch: ' ' } }), 'YouTube y · Kick k · Facebook f');
  assert.equal(socialsLine({ handles: { twitch: '<twitch-handle>' } }), '');
  assert.equal(socialsLine({}), '');
});
test('renderText fills {socials} and drops its line when no handle is set', () => {
  assert.equal(renderText(tpl, { profile: { handles: { twitch: 't' } }, n: 2, date: 'd' }, []), 'Clip 2.\n\nTwitch t\nend');
  assert.equal(renderText(tpl, { profile: {}, n: 2, date: 'd' }, []), 'Clip 2.\n\nend');
});
test('no post text template keeps a Community line', () => {
  for (const f of ['data/posting/templates.json', 'data/posting/post-text-library.json']) {
    const s = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(s, /Community: \{/, f);
  }
});
