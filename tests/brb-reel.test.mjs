// SPDX-License-Identifier: GPL-3.0-or-later
// D511 BRB highlights (services/overlay-server/brb-reel.mjs, static routes, pages/ujwalam-brb): the committed values
// load; only the user's own plain _h/_v reels of the listed kinds within maxAgeDays are listed (never long-highlights,
// style variants, other files or links); H prefers a clip's _h file; the seeded pool never repeats the last N while
// another clip is free; the same clip stays until the page reports it ended; tokens serve only that .mp4 inside the
// clips folder, with byte ranges; the flag off shows nothing; socials come from the handles in the data's order; the
// page helpers accept only the server's own token path; the overlay rules hold (no CDN, no innerHTML, fades < 600/400).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { BRB_FLAG, clipsForCanvas, createBrbReel, listOwnClips, loadBrbReelConfig, parseBrbReelConfig, socialsList } from '../services/overlay-server/brb-reel.mjs';
import { BRB_CLIP_PATH, BRB_PATH, createStaticServer } from '../services/overlay-server/static.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_DIR = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-brb');
const CFG = loadBrbReelConfig();
const RAW = JSON.parse(readFileSync(path.join(REPO, 'data', 'live', 'brb-reel.json'), 'utf8'));
const NOW = Date.parse('2026-12-11T12:00:00Z');
const name = (kind, stamp, canvas, n = '01') => `ujw_${kind}_${stamp}_codm_${n}_${canvas}.mp4`;

function clipsDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ujw-brb-'));
  const day = (d, files) => { mkdirSync(path.join(root, d), { recursive: true }); for (const f of files) writeFileSync(path.join(root, d, f), `clip ${d}/${f} 0123456789`); };
  day('2026-12-10', [name('short', '20261210-180000', 'v'), name('short', '20261210-180000', 'h'), name('won-reel', '20261210-190000', 'v'),
    name('short', '20261210-180000', 'v-neon'), name('long-highlights', '20261210-200000', 'h'), 'notes.txt', 'ujw_short_bad_v.mp4']);
  day('2026-12-09', [name('impact-play', '20261209-170000', 'v'), name('montage', '20261209-171000', 'v')]);
  day('2026-08-01', [name('short', '20260801-100000', 'v')]); // older than maxAgeDays
  day('not-a-day', [name('short', '20261210-180000', 'v', '02')]);
  return root;
}

describe('committed values', () => {
  test('load, unverified, overlay timing rules, long-highlights left out', () => {
    assert.equal(CFG.status, 'unverified');
    assert.ok(CFG.page.fadeInMs < 600 && CFG.page.fadeOutMs < 400);
    assert.ok(!('long-highlights' in CFG.kinds));
    assert.ok(Number.isInteger(CFG.noRepeatLast) && CFG.noRepeatLast >= 1);
    assert.ok(!/@|https?:/.test(JSON.stringify(RAW)), 'no handle or link in committed data');
  });
  test('a malformed document is refused in plain words', () => {
    const bad = (patch, re) => assert.throws(() => parseBrbReelConfig({ ...RAW, ...patch }), re);
    bad({ kinds: { 'long-highlights': 1 } }, /unknown kind/);
    bad({ kinds: { short: 0 } }, /kinds\.short/);
    bad({ page: { ...RAW.page, fadeInMs: 600 } }, /fadeInMs/);
    bad({ page: { ...RAW.page, fadeOutMs: 400 } }, /fadeOutMs/);
    bad({ noRepeatLast: 2.5 }, /whole number/);
    bad({ text: { ...RAW.text, ask: '' } }, /text\.ask/);
    bad({ platforms: ['You Tube'] }, /platforms/);
  });
});

describe('own clips', () => {
  test('only plain _h/_v reels of the listed kinds within maxAgeDays, newest day first', () => {
    const root = clipsDir();
    try {
      const ids = listOwnClips(root, CFG, NOW).map((c) => c.id);
      assert.deepEqual(ids, [
        `2026-12-10/${name('short', '20261210-180000', 'h')}`, `2026-12-10/${name('short', '20261210-180000', 'v')}`, `2026-12-10/${name('won-reel', '20261210-190000', 'v')}`,
        `2026-12-09/${name('impact-play', '20261209-170000', 'v')}`, `2026-12-09/${name('montage', '20261209-171000', 'v')}`]);
      assert.deepEqual(listOwnClips(root, { ...CFG, maxClips: 2 }, NOW).length, 2);
      assert.deepEqual(listOwnClips('relative/dir', CFG, NOW), []);
      assert.deepEqual(listOwnClips(path.join(root, 'missing'), CFG, NOW), []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('V plays the vertical reels; H plays a clip\'s _h file when there is one, else its _v', () => {
    const root = clipsDir();
    try {
      const all = listOwnClips(root, CFG, NOW);
      assert.deepEqual(clipsForCanvas(all, 'v').map((c) => c.canvas), ['v', 'v', 'v', 'v']);
      const h = clipsForCanvas(all, 'h');
      assert.equal(h.length, 4);
      assert.equal(h.find((c) => c.kind === 'short').canvas, 'h');
      assert.equal(h.find((c) => c.kind === 'won-reel').canvas, 'v');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('socials: handles in the data order, empty ones left out', () => {
    assert.deepEqual(socialsList({ twitch: 'tw', youtube: ' @yt ', kick: '', x: 7, other: 'o' }, CFG.platforms), [{ platform: 'youtube', handle: '@yt' }, { platform: 'twitch', handle: 'tw' }]);
    assert.deepEqual(socialsList(null, CFG.platforms), []);
  });
});

describe('the pick', () => {
  const rig = (o = {}) => {
    const root = o.root ?? clipsDir();
    let on = o.on ?? true;
    let t = NOW;
    const reel = createBrbReel({ cfg: CFG, seed: 7, flagOn: (id) => id === BRB_FLAG && on, clipsFolder: () => root, handles: () => ({ youtube: '@me', twitch: 'me' }), now: () => t });
    return { reel, root, set: (v) => { on = v; }, adv: (s) => { t += s * 1000; }, done: () => rmSync(root, { recursive: true, force: true }) };
  };
  test('flag off or a bad canvas: nothing; on: a clip by token, the text and the socials', () => {
    const r = rig({ on: false });
    try {
      assert.deepEqual(r.reel.json('v'), { on: false, canvas: 'v' });
      assert.deepEqual(r.reel.json('x'), { on: false });
      r.set(true);
      const j = r.reel.json('V');
      assert.equal(j.on, true);
      assert.match(j.clip.token, /^[a-f0-9]{16}$/);
      assert.equal(j.clip.src, `${BRB_CLIP_PATH}${j.clip.token}`);
      assert.equal(j.clips, 4);
      assert.deepEqual(j.text, { ...CFG.text });
      assert.deepEqual(j.socials, [{ platform: 'youtube', handle: '@me' }, { platform: 'twitch', handle: 'me' }]);
      assert.ok(!JSON.stringify(j).includes(r.root), 'the page never gets a path');
    } finally { r.done(); }
  });
  test('the same clip stays until the page reports it ended; the next never repeats the last N', () => {
    const r = rig();
    try {
      const first = r.reel.json('v');
      assert.equal(r.reel.json('v').clip.token, first.clip.token, 'a second poll keeps the clip');
      assert.equal(r.reel.json('v', { after: 'ffffffffffffffff' }).clip.token, first.clip.token, 'a wrong after keeps the clip');
      const seen = [];
      let cur = first;
      for (let i = 0; i < 40; i++) {
        seen.push(r.reel.file(cur.clip.token));
        cur = r.reel.json('v', { after: cur.clip.token });
      }
      const n = Math.min(CFG.noRepeatLast, 3); // 4 clips: the last 3 are never repeated
      for (let i = n; i < seen.length; i++) assert.ok(!seen.slice(i - n, i).includes(seen[i]), `pick ${i} repeats one of the last ${n}`);
      assert.equal(new Set(seen).size, 4, 'every clip plays');
    } finally { r.done(); }
  });
  test('a clip list change (a new or deleted clip) keeps the no-repeat history', () => {
    const r = rig();
    try {
      const extra = path.join(r.root, '2026-12-10', name('montage', '20261210-210000', 'v'));
      const ids = [];
      let cur = r.reel.json('v');
      for (let i = 0; i < 40; i++) {
        ids.push(path.basename(r.reel.file(cur.clip.token) ?? 'gone'));
        if (i % 2) rmSync(extra, { force: true }); else writeFileSync(extra, 'clip');
        r.adv(CFG.listCacheSec);
        cur = r.reel.json('v', { after: cur.clip.token });
      }
      const n = Math.min(CFG.noRepeatLast, 3);
      for (let i = n; i < ids.length; i++) assert.ok(!ids.slice(i - n, i).includes(ids[i]), `pick ${i} (${ids[i]}) repeats one of the last ${n} across a list change`);
    } finally { r.done(); }
  });
  test('the token serves only its own .mp4 inside the clips folder, and only while the flag is on', () => {
    const r = rig();
    try {
      const j = r.reel.json('h');
      const f = r.reel.file(j.clip.token);
      assert.ok(f.startsWith(r.root) && f.endsWith('.mp4'));
      assert.equal(r.reel.file('0000000000000000'), null);
      assert.equal(r.reel.file('../x'), null);
      r.set(false);
      assert.equal(r.reel.file(j.clip.token), null);
    } finally { r.done(); }
  });
  test('a clip that is deleted is dropped on the next list read', () => {
    const r = rig();
    try {
      const j = r.reel.json('v');
      rmSync(r.reel.file(j.clip.token));
      assert.equal(r.reel.file(j.clip.token), null, 'gone: never served');
      r.adv(CFG.listCacheSec);
      const k = r.reel.json('v');
      assert.notEqual(k.clip.token, j.clip.token);
      assert.equal(k.clips, 3);
    } finally { r.done(); }
  });
  test('no clips: on, but no clip (the page shows the text and socials only)', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ujw-brb-empty-'));
    const r = rig({ root });
    try { const j = r.reel.json('v'); assert.equal(j.on, true); assert.equal(j.clip, null); assert.equal(j.clips, 0); } finally { r.done(); }
  });
  test('a broken data file leaves it off', () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-brb-cfg-'));
    try {
      writeFileSync(path.join(d, 'c.json'), '{"kinds": {}}');
      const logs = [];
      const reel = createBrbReel({ configFile: path.join(d, 'c.json'), flagOn: () => true, clipsFolder: () => d, log: (m) => logs.push(m) });
      assert.deepEqual(reel.json('v'), { on: false, canvas: 'v' });
      assert.match(logs[0], /BRB highlights off/);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('static routes', () => {
  test('brb.json passes canvas and after; brb-clip serves the token file with byte ranges, .mp4 only; the rest 404', async () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-brb-static-'));
    const f = path.join(d, 'a.mp4'); writeFileSync(f, '0123456789');
    writeFileSync(path.join(d, 'a.mkv'), 'x');
    const map = new Map([['00112233aabbccdd', f], ['ffffffffffffffff', path.join(d, 'a.mkv')]]);
    const asked = [];
    const staticRoot = existsSync(path.join(REPO, 'legacy')) ? path.join(REPO, 'legacy') : d;
    const s = createStaticServer({ root: staticRoot, brbJson: (cv, q) => { asked.push([cv, q.after]); return { on: true, canvas: cv }; }, brbClip: (t) => map.get(t) ?? null });
    const port = await s.listen();
    try {
      const base = `http://127.0.0.1:${port}`;
      let r = await fetch(`${base}${BRB_PATH}?canvas=v&after=00112233aabbccdd`);
      assert.deepEqual(await r.json(), { on: true, canvas: 'v' });
      await fetch(`${base}${BRB_PATH}?canvas=h`);
      assert.deepEqual(asked, [['v', '00112233aabbccdd'], ['h', null]]);
      r = await fetch(`${base}${BRB_CLIP_PATH}00112233aabbccdd`, { headers: { Range: 'bytes=2-4' } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-type'), 'video/mp4');
      assert.equal(await r.text(), '234');
      assert.equal((await fetch(`${base}${BRB_CLIP_PATH}ffffffffffffffff`)).status, 404, '.mkv is not a BRB clip');
      assert.equal((await fetch(`${base}${BRB_CLIP_PATH}0011223344556677`)).status, 404);
      assert.ok([400, 404].includes((await fetch(`${base}${BRB_CLIP_PATH}..%2F..%2Fx`)).status));
    } finally { await s.close(); rmSync(d, { recursive: true, force: true }); }
  });
});

describe('the page', () => {
  const ctx = vm.createContext({ URLSearchParams });
  vm.runInContext(readFileSync(path.join(PAGE_DIR, 'brb.js'), 'utf8'), ctx);
  const B = ctx.UjwBrb;
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const TOK = '00112233aabbccdd'; // lint-allow: secret (a made-up page token for the test, not a credential)
  test('canvas query', () => {
    assert.deepEqual(plain(B.parseParams('?canvas=V')), { canvas: 'v' });
    assert.equal(B.parseParams('?canvas=x'), null);
    assert.equal(B.parseParams(''), null);
  });
  test('view: only the server\'s own token path; flag off or junk shows nothing; fades clamped under the limits', () => {
    assert.equal(B.view(null), null);
    assert.equal(B.view({ on: false }), null);
    const v = B.view({ on: true, clip: { token: TOK, src: `/_ujwalam/brb-clip/${TOK}`, shape: 'h' },
      text: { title: 'T', subtitle: 'S', ask: 'A' }, socials: [{ platform: 'youtube', handle: '@me' }, { platform: 'evil', handle: 'x' }, { platform: 'kick', handle: '' }],
      page: { pollMs: 2000, fadeInMs: 5000, fadeOutMs: 5000, socialRotateSec: 6, maxClipSec: 120 } });
    assert.deepEqual(plain(v.clip), { src: `/_ujwalam/brb-clip/${TOK}`, token: TOK, shape: 'h' });
    assert.deepEqual(plain(v.socials), [{ platform: 'youtube', name: 'YouTube', handle: '@me' }]);
    assert.ok(v.page.fadeInMs < 600 && v.page.fadeOutMs < 400);
    for (const src of ['https://x.example/a.mp4', '/_ujwalam/brb-clip/ffffffffffffffff', 'javascript:alert(1)']) {
      assert.equal(B.view({ on: true, clip: { token: TOK, src } }).clip, null, src);
    }
  });
  test('json url and rotation', () => {
    assert.equal(B.jsonUrl('v', null), '/_ujwalam/brb.json?canvas=v');
    assert.equal(B.jsonUrl('h', '00112233aabbccdd'), '/_ujwalam/brb.json?canvas=h&after=00112233aabbccdd');
    assert.equal(B.jsonUrl('h', '../x'), '/_ujwalam/brb.json?canvas=h');
    assert.equal(B.nextIndex(2, 3), 0);
    assert.equal(B.nextIndex(0, 0), 0);
  });
  /** run() on a fake page: timers by hand, fetch answers from a queue. */
  function page({ obs = true } = {}) {
    const timers = new Map(); let nextId = 1;
    const winL = {}; const docL = {};
    const el = () => ({ style: {}, className: '', textContent: '', setAttribute() {} });
    const video = { ...el(), calls: [], src: '', play() { this.calls.push('play'); return Promise.resolve(); }, pause() { this.calls.push('pause'); },
      load() { this.calls.push('load'); }, removeAttribute(k) { if (k === 'src') this.src = ''; }, addEventListener() {} };
    const els = { stage: el(), clip: video, brb: el(), title: el(), subtitle: el(), ask: el(), sname: el(), shandle: el(), social: el() };
    const answers = [];
    const doc = { hidden: false, getElementById: (id) => els[id], addEventListener: (k, f) => { docL[k] = f; } };
    const win = {
      ...(obs ? { obsstudio: {} } : {}),
      fetch: async () => { const j = answers.shift() ?? null; return { ok: true, json: async () => j }; },
      setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers.delete(id); },
      setInterval: () => 0,
      addEventListener: (k, f) => { winL[k] = f; },
    };
    const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    const fire = (ms) => { for (const [id, t] of [...timers]) if (t.ms === ms) { timers.delete(id); t.fn(); } };
    return { video, answers, timers, flush, fire, win, doc, emit: (k, detail) => winL[k]({ detail }), run: () => B.run({ canvas: 'v' }, doc, win) };
  }
  const DOC = { on: true, clip: { token: TOK, src: `/_ujwalam/brb-clip/${TOK}`, shape: 'v' }, text: { title: 'T', subtitle: 'S', ask: 'A' }, socials: [],
    page: { pollMs: 2000, fadeInMs: 500, fadeOutMs: 300, socialRotateSec: 6, maxClipSec: 120 } };
  const has = (timers, ms) => [...timers.values()].some((t) => t.ms === ms);
  test('in OBS the page starts paused and plays only while its scene is on program; the clip limit runs only while it plays', async () => {
    const p = page();
    p.answers.push(DOC);
    p.run();
    await p.flush();
    p.fire(300); // the swap after the fade out
    assert.equal(p.video.src, DOC.clip.src);
    assert.deepEqual(p.video.calls, [], 'off program: no play');
    assert.ok(!has(p.timers, 120_000), 'no clip limit while paused');
    p.emit('obsSourceActiveChanged', { active: true });
    assert.deepEqual(p.video.calls, ['play']);
    assert.ok(has(p.timers, 120_000));
    p.emit('obsSourceActiveChanged', { active: false });
    assert.deepEqual(p.video.calls, ['play', 'pause']);
    assert.ok(!has(p.timers, 120_000), 'the limit stops with the pause');
  });
  test('the flag going off clears the swap and clip timers and unloads the clip', async () => {
    const p = page();
    p.answers.push(DOC);
    p.run();
    await p.flush();
    assert.ok(has(p.timers, 300), 'a swap is waiting');
    p.answers.push({ on: false });
    p.fire(2000); // the next poll
    await p.flush();
    assert.ok(!has(p.timers, 300) && !has(p.timers, 120_000), 'no swap or clip timer left');
    const q = page({ obs: false });
    q.answers.push(DOC);
    q.run();
    await q.flush();
    q.fire(300);
    assert.deepEqual(q.video.calls, ['play'], 'outside OBS (a plain browser preview) it plays while shown');
    q.answers.push({ on: false });
    q.fire(2000);
    await q.flush();
    assert.equal(q.video.src, '');
    assert.ok(!has(q.timers, 120_000));
  });
  test('overlay rules: plain script, no CDN, no innerHTML, muted video, tokens for colours', () => {
    const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
    const js = readFileSync(path.join(PAGE_DIR, 'brb.js'), 'utf8');
    assert.ok(!/https?:\/\//.test(html + js), 'no remote URL');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(html + js));
    assert.match(html, /<video[^>]*\bmuted\b/);
    assert.match(js, /video\.muted = true/);
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css), 'colours only from tokens');
  });
});
