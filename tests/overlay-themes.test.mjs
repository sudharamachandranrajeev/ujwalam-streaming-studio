// SPDX-License-Identifier: GPL-3.0-or-later
// Overlay theme packs (theme packs plan 2026-12-13, TP0): the shipped files load clean, values that could break out
// of a CSS declaration are refused, and the CSS holds exactly the checked tokens.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStaticServer, OVERLAY_THEMES_CSS_PATH, THEME_PATH } from '../services/overlay-server/static.mjs';
import { createThemeState, loadOverlayThemes, overlayThemeList, overlayThemesCss, themeProblems, TOKEN_NAMES, validValue } from '../services/overlay-server/overlay-themes.mjs';

const full = (over = {}) => ({ id: 'x-test', name: 'X test', dark: true, tokens: Object.fromEntries(TOKEN_NAMES.map((k) => [k, '#112233'])), ...over });

test('the shipped overlay themes load with no problems', () => {
  const { themes, problems } = loadOverlayThemes();
  assert.deepEqual(problems, []);
  const ids = themes.map((t) => t.id);
  assert.ok(ids.includes('solar-obsidian'));
  assert.ok(ids.includes('geiger-bunker'));
});

test('values: colours and shadow lists pass, anything that could escape the declaration is refused', () => {
  for (const ok of ['#fff', '#0b0d12', '#0b0d12cc', 'rgba(20, 24, 33, 0.72)', 'rgb(1,2,3)', '0 0 14px #ff4d3d', '0 2px 0 #050608, 0 0 6px #050608']) {
    assert.equal(validValue(ok), true, ok);
  }
  for (const bad of ['red; background:url(x)', '#fff}body{', 'url(http://x)', 'var(--ink)', '"#fff"', 'expression(1)', '#ggg', '', '0 0 14px', '#fff /* c */', `#fff\n}`]) {
    assert.equal(validValue(bad), false, bad);
  }
});

test('a file with an unknown token, a bad value, a missing token or a bad id is refused', () => {
  assert.deepEqual(themeProblems(full()), []);
  assert.ok(themeProblems(full({ id: 'Bad Id' })).length);
  const t1 = full(); t1.tokens['evil'] = '#fff';
  assert.match(themeProblems(t1).join(' '), /unknown token/);
  const t2 = full(); t2.tokens.ink = 'red;}';
  assert.match(themeProblems(t2).join(' '), /not a colour/);
  const t3 = full(); delete t3.tokens.ember;
  assert.match(themeProblems(t3).join(' '), /missing/);
  assert.deepEqual(themeProblems(null), ['the file is not a JSON object']);
});

test('the loader leaves out a refused file and one whose name does not match its id', () => {
  const files = {
    'good.json': JSON.stringify(full({ id: 'good' })),
    'wrong-name.json': JSON.stringify(full({ id: 'other' })),
    'broken.json': '{',
    'notes.txt': 'ignored',
  };
  const fs = { readdirSync: () => Object.keys(files), readFileSync: (p) => files[p.split(/[\\/]/).pop()] };
  const { themes, problems } = loadOverlayThemes('d', fs);
  assert.deepEqual(themes.map((t) => t.id), ['good']);
  assert.deepEqual(problems.map((p) => p.file).sort(), ['broken.json', 'wrong-name.json']);
});

test('the static server serves the CSS at /_ujwalam/overlay-themes.css, and 404 when not wired', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ujw-othemes-'));
  const wired = createStaticServer({ root, overlayThemesCss: () => overlayThemesCss(loadOverlayThemes().themes) });
  const bare = createStaticServer({ root });
  const p1 = await wired.listen(), p2 = await bare.listen();
  try {
    const r = await fetch(`http://127.0.0.1:${p1}${OVERLAY_THEMES_CSS_PATH}`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/css/);
    assert.match(await r.text(), /\[data-theme="solar-obsidian"\]/);
    assert.equal((await fetch(`http://127.0.0.1:${p2}${OVERLAY_THEMES_CSS_PATH}`)).status, 404);
  } finally { await wired.close(); await bare.close(); rmSync(root, { recursive: true, force: true }); }
});

test('CSS: one block per theme, every token once, nothing else', () => {
  const { themes } = loadOverlayThemes();
  const css = overlayThemesCss(themes);
  for (const t of themes) assert.ok(css.includes(`[data-theme="${t.id}"] {`));
  const decls = css.match(/^ {2}--[a-z-]+: [^;]+;$/gm) ?? [];
  assert.equal(decls.length, themes.length * TOKEN_NAMES.length);
  assert.doesNotMatch(css, /url\(|var\(|<|>/);
  assert.deepEqual(overlayThemeList([full({ id: 'a', keyColour: 'green', flag: 'theme-pack-a' })]), [{ id: 'a', name: 'X test', dark: true, accent: '#112233', flag: 'theme-pack-a', keyColour: 'green' }]);
  assert.equal(overlayThemeList([full({ flag: 'not-a-pack' })])[0].flag, undefined);
});

test('live theme state: only checked ids or null, rev moves on a change, served at /_ujwalam/theme.json', async () => {
  let t = 1000;
  const st = createThemeState({ list: () => [{ id: 'solar-obsidian' }], now: () => t });
  assert.deepEqual(st.json(), { theme: null, source: 'manual', at: 0, rev: 0 });
  assert.deepEqual(st.set('evil"]{}'), { ok: false, reason: 'unknown-theme' });
  assert.deepEqual(st.set('solar-obsidian', { source: 'robot' }), { ok: false, reason: 'bad-source' });
  assert.deepEqual(st.set('solar-obsidian', { source: 'auto' }), { ok: true, changed: true, theme: 'solar-obsidian' });
  assert.equal(st.set('solar-obsidian').changed, false);
  t = 2000;
  assert.equal(st.set(null).changed, true);
  assert.deepEqual(st.json(), { theme: null, source: 'manual', at: 2000, rev: 2 });
  st.set('solar-obsidian', { source: 'auto' });
  const root = mkdtempSync(path.join(tmpdir(), 'ujw-theme-'));
  const s = createStaticServer({ root, themeJson: () => st.json() });
  const port = await s.listen();
  try {
    const r = await fetch(`http://127.0.0.1:${port}${THEME_PATH}`);
    assert.deepEqual(await r.json(), { theme: 'solar-obsidian', source: 'auto', at: 2000, rev: 3 });
  } finally { await s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('every own overlay page that reads brand tokens also links the pack sheet after them and the theme follower', () => {
  const pages = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'services', 'overlay-server', 'pages');
  let n = 0;
  for (const d of readdirSync(pages)) {
    const f = path.join(pages, d, 'index.html');
    if (!existsSync(f)) continue;
    const html = readFileSync(f, 'utf8');
    const brand = html.indexOf('../../brand/tokens.css');
    if (brand < 0) continue;
    n++;
    const sheet = html.indexOf('/_ujwalam/overlay-themes.css');
    assert.ok(sheet > brand, `${d}: overlay-themes.css after brand tokens`);
    assert.ok(html.includes('<script src="/_ujwalam/theme-follow.js"></script>'), `${d}: theme follower`);
  }
  assert.ok(n >= 13, `pages checked: ${n}`);
});
