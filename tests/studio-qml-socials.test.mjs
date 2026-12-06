// SPDX-License-Identifier: GPL-3.0-or-later
// D472/D473: the stories block in Settings > Posting & growth > Instagram Reels and in the scheduling manager (headless probe,
// UJWALAM_HEADLESS=1) against a real UI server with a fake Instagram sign-in: no network, nothing real posted.
// Skipped when the studio shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeBots, createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createStoryPoster } from '../services/posting/stories.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;
const PAGE = 'settings-page:Posting%20%26%20growth';
const ig = { status: async () => ({ hasApp: true, connected: true, username: 'placeholder_account', expiresAt: '2027-01-20T00:00:00.000Z' }), setApp: async () => {}, signIn: async () => ({}), signOut: async () => {} };

describe('QML studio: stories block (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function run({ actions, before, ms = Math.max(9000, 4000 + actions.length * 800) }) {
    const dataDir = mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'ujw-qmlsoc-')); dirs.push(dataDir);
    mkdirSync(path.join(dataDir, 'posting'), { recursive: true });
    const flags = createFlags({ dataDir });
    for (const id of ['posting', 'auto-post', 'post-schedule']) flags.set(id, true);
    before?.(dataDir);
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'k'.repeat(40); const opened = []; const copied = [];
    const { createYoutubePosts } = await import('../services/posting/youtube-posts.mjs');
    const ytPosts = createYoutubePosts({ dataDir, profile: () => ({ handles: { youtube: 'ytH' } }), copy: async (t) => { copied.push(t); }, openUrl: async (u) => { opened.push(u); } });
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}),
      youtube: { auth: { status: async () => ({ signedIn: false, hasClient: false }) }, fetchImpl: async () => { throw new Error('no network in tests'); }, outputsStatus: async () => ({ sinks: [] }) },
      instagram: { auth: ig, ytPosts } });
    const { port } = await srv.listen();
    try {
      const r = await new Promise((resolve) => {
        const child = spawn(SHELL_EXE, [], { windowsHide: true, env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1',
          UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms), UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') } });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
        const t = setTimeout(() => child.kill(), ms + 30_000);
        child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
      });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out); assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      return { p: JSON.parse(m[1]), dataDir, opened, copied };
    } finally { await srv.close(); }
  }
  const draft = (d) => { const sp = createStoryPoster({ dataDir: d }); sp.enqueueReel('r1'); };
  const approvals = (d) => { try { return JSON.parse(readFileSync(path.join(d, 'posting', 'story-approvals.json'), 'utf8')); } catch { return null; } };

  test('Settings: the block shows drafts and the five Allow buttons; one click on "Allow automatic stories" calls the route and records it', async () => {
    const r = await run({ actions: ['settings-open', PAGE, PAGE, 'ap-soc-allow:story', PAGE, PAGE], before: draft });
    const soc = r.p.state.settings.postingPage.socials;
    assert.equal(soc.loaded, true);
    assert.equal(soc.allowed.story, true); assert.equal(soc.allowed['golive-story'], false);
    assert.equal(soc.drafts, 0, 'the draft moved to waiting after the click');
    assert.ok(approvals(r.dataDir).allowed.story, 'recorded in local settings');
  });
  test('Settings: before any click the drafts wait and the buttons are asked for by name', async () => {
    const r = await run({ actions: ['settings-open', PAGE, PAGE, PAGE], before: draft });
    const soc = r.p.state.settings.postingPage.socials;
    assert.equal(soc.drafts, 1); assert.deepEqual(soc.needsClick, ['Allow automatic stories']); assert.equal(approvals(r.dataDir), null);
  });
  test('Settings: a switch turns a kind off, kept in local settings', async () => {
    const r = await run({ actions: ['settings-open', PAGE, PAGE, 'ap-soc-switch:reel-story:off', PAGE, PAGE] });
    assert.equal(r.p.state.settings.postingPage.socials.kinds['reel-story'], false);
    assert.equal(approvals(r.dataDir).off['reel-story'], true);
  });
  test('Settings: the four snap style ticks start on, one untick is kept; the note says where snaps are made', async () => {
    const r = await run({ actions: ['settings-open', PAGE, PAGE, 'ap-soc-switch:snap-style-b:off', PAGE, PAGE] });
    const soc = r.p.state.settings.postingPage.socials;
    assert.equal(soc.kinds['snap-style-a'], true); assert.equal(soc.kinds['snap-style-b'], false);
    assert.equal(soc.kinds['snap-style-c'], true); assert.equal(soc.kinds['snap-style-d'], true);
    assert.equal(approvals(r.dataDir).off['snap-style-b'], true);
    assert.equal(typeof soc.snaps.blender, 'boolean'); assert.equal(soc.snaps.queued, 0);
    assert.match(soc.snapNote, soc.snaps.blender ? /after the stream ends/ : /plain snap/);
    // D499: the optional Blender download sits under the note; not downloaded in this data root, so it offers it by name
    assert.deepEqual(soc.snapDownload, { state: 'missing', words: 'Not downloaded: each kill gets the plain snap, made on the processor.', go: 'Get 3D snaps (955 MB)' });
  });
  test('Manager: open Stories and socials; add and remove a safe page, queue a news story as a draft, make a YouTube draft and open Studio', async () => {
    const r = await run({ actions: ['sched:open', 'sched:search:', 'sched:socials', 'sched:search:', 'sched:soc-page:page_one:news', 'sched:search:', 'sched:search:', 'sched:soc-news:page_one:News%20in%20my%20words', 'sched:search:', 'sched:soc-yt:live', 'sched:search:', 'sched:search:'] });
    const c = r.p.state.schedule;
    assert.equal(c.socOpen, true);
    assert.deepEqual(c.socials.safePages, ['page_one:news']);
    assert.equal(c.socials.drafts, 1, 'the news story waits for "Allow news stories"');
    assert.deepEqual(c.socials.needsClick, ['Allow news stories']);
    assert.equal(c.socials.ytDrafts, 1);
    const q = JSON.parse(readFileSync(path.join(r.dataDir, 'posting', 'instagram-stories.json'), 'utf8'));
    assert.equal(q.items[0].payload.text, 'News in my words\nvia @page_one');
  });
});
