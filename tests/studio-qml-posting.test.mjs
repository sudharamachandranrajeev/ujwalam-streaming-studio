// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Posting & growth > Auto-post in the QML studio (plan Q3, slice 4): the QML twin of studio-qt-autopost.test.mjs
// (defaults, quota fit, next posting times each saying Scheduled, flags, edits, no kind blocks Save, Save writes the user's
// files in the data folder), plus the card's own rules: Move and Remove act on their own click, Save sends nothing when
// nothing changed, Cancel / the unsaved question, no sideways scrolling and plain words. Same probe actions as the widget
// (settings-open, settings-page, ap-upload, ap-kind, ap-score, ap-perday, ap-gap, ap-days, ap-placement, ap-quota,
// ap-refresh, ap-move, ap-remove). Headless probe (UJWALAM_HEADLESS=1, offscreen, never on a screen) against a real UI
// server and the fake host, temp data dir, no network. Skipped when the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeBots, createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { QUEUE_NAME, RUN_NOW_NAME, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { userRulesFile } from '../services/posting/auto-post.mjs';
import { userScheduleFile } from '../services/posting/schedule.mjs';
import { prefsFile } from '../services/posting/post-prefs.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';
import { DB_NAME as ANALYTICS_DB, openAnalyticsDb } from '../services/posting/analytics-collector.mjs';
import { ANALYTICS_SCOPE, READONLY_SCOPE, SCOPE } from '../services/posting/oauth.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;
const NOW = Date.parse('2026-11-13T10:00:00Z');
const GRID = { tierOffsets: [0, 15, 30, 45], gridGapMinutes: 15, readReuseMinutes: 120 }; // D434 shipped

function runShell(env) {
  return new Promise((resolve) => {
    const child = spawn(SHELL_EXE, [], {
      windowsHide: true,
      env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1', ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill(), 40_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

describe('QML studio Settings > Posting & growth > Auto-post (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe({ actions = [], ms = Math.max(9000, 4000 + actions.length * 700), flagIds = ['posting', 'auto-post', 'post-schedule'], seed = null, server = {} } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qmlap-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    for (const id of flagIds) flags.set(id, true);
    const queueFile = path.join(dataDir, 'posting', QUEUE_NAME);
    if (seed) seed(dataDir);
    const q = createUploadQueue(queueFile, () => NOW);
    q.add('clip1'); q.patch('clip1', { state: 'queued', publishAt: '2026-11-13T12:00:00.000Z' });
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 't'.repeat(40);
    const youtube = { auth: { status: async () => ({ signedIn: false, hasClient: false }) }, fetchImpl: async () => { throw new Error('no network in tests'); }, outputsStatus: async () => ({ sinks: [] }) };
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }),
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}), now: () => NOW, youtube, ...server });
    const { port } = await srv.listen();
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms),
        UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      const p = JSON.parse(m[1]);
      return { p, s: p.state, ap: p.state.settings?.postingPage, dataDir, item: () => createUploadQueue(queueFile).get('clip1') };
    } finally { await srv.close(); }
  }
  const node = (p, name) => p.tree.find((n) => n.name === name);
  const done = (p) => Object.fromEntries(p.actions.map((a) => [a.action, a.done]));
  const PAGE_NAMES = /^autopost/;
  const PAGE = 'settings-page:Posting%20%26%20growth';
  const open = ['settings-open', PAGE];
  // the state of a change shows on the next probe; a quiet action gives the page its turn
  const WAIT = [PAGE];
  const exists = (f) => existsSync(f);

  // ---- twin of studio-qt-autopost.test.mjs ----
  test('the card shows the defaults, the quota fit and the next posting times, each saying Scheduled', async () => {
    const { ap, s } = await probe({ actions: [...open, ...WAIT] });
    assert.ok(ap, 'the card is on the page');
    assert.equal(ap.loaded, true);
    assert.equal(ap.dirty, false);
    assert.equal(s.settings.dirty, false);
    // D434: grid-tiers is the shipped placement (a year ahead, 100 a day); the card also carries the random-daily,
    // custom-times and grid-tiers fields.
    assert.deepEqual(ap.card, { autoUpload: true, kinds: ['short', 'montage', 'won-reel', 'impact-play', 'long-highlights'], minScore: 3, maxPerDay: 100, intervalHours: 1, maxAheadDays: 365, placement: 'grid-tiers', quotaUnitsPerDay: 10000,
      minGapMinutes: 60, postsPerDayMin: 3, postsPerDayMax: 6, windowStart: '09:00', windowEnd: '23:00', customTimes: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }, skipDates: [], ...GRID });
    assert.match(ap.fit, /About 100 uploads a day fit/); assert.match(ap.fit, /own upload allowance/); // PT2 (D408): the upload bucket
    assert.match(ap.flags, /Auto post and Scheduled posting are on/);
    assert.match(ap.flags, /stay in the clips folder/);
    // SM1: the card is one line (the list is in the scheduling manager, studio-qml-schedule-manager.test.mjs)
    assert.equal(ap.schedCount, 1);
    assert.match(ap.schedLine, /^1 scheduled post, the next on /);
    assert.match(ap.timesInfo, /not been read yet/);
  });

  test('flags off: the card says nothing uploads by itself; with the posting flag off there is no card', async () => {
    let r = await probe({ actions: [...open, ...WAIT], flagIds: ['posting'] });
    assert.match(r.ap.flags, /Nothing uploads by itself until Auto post and Scheduled posting are switched on/);
    r = await probe({ actions: [...open, ...WAIT], flagIds: [] });
    assert.equal(r.ap, null);
    assert.equal(node(r.p, 'autopostUpload')?.visible ?? false, false);
    assert.match(node(r.p, 'settingsLead:Posting & growth').text, /^Posts are reviewed in the Posts window, in the More menu, once Posts window is switched on below\.$/);
  });

  test('edits make the dialog dirty; no kind at all blocks Save with a plain note and keeps Settings open', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', 'ap-quota:1000', 'ap-perday:20', 'ap-kind:short:off', 'ap-kind:montage:off', 'ap-kind:won-reel:off', 'ap-kind:impact-play:off', 'ap-kind:long-highlights:off', ...WAIT, 'settings-save'] }); // D406: five kinds
    const d = done(r.p);
    for (const a of ['ap-gap:6', 'ap-quota:1000', 'ap-perday:20', 'ap-kind:short:off', 'ap-kind:impact-play:off']) assert.equal(d[a], true, a);
    assert.equal(d['settings-save'], false, 'Save is refused');
    assert.equal(r.ap.dirty, true);
    assert.equal(r.s.settings.dirty, true);
    assert.equal(r.s.flagsInSettings, true, 'Settings stays open on the card');
    assert.equal(r.s.settings.page, 'Posting & growth');
    assert.match(r.ap.problem, /at least one kind/);
    assert.equal(node(r.p, 'autopostProblem').visible, true);
    assert.match(r.ap.fit, /More than that a day stop at the quota/);
    assert.match(r.s.note, /^Not saved: Settings > Posting & growth > Auto-post needs at least one kind of clip\.$/);
    assert.equal(exists(userRulesFile(r.dataDir)), false, 'nothing written');
  });

  // D430: the card counts what the sender counts, each upload's cover (50 units) plus one full channel read (1 + 2 x 200).
  test('PT2: a low quota with the upload bucket: the card counts the cover and the channel read, as the sender does', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-quota:1000', ...WAIT] });
    assert.equal(done(r.p)['ap-quota:1000'], true);
    assert.match(r.ap.fit, /About 1 upload a day fits/); // (1000 - 100) / (50 + 401)
  });

  test('Save writes the user files in the data folder (one click, no question)', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', 'ap-kind:impact-play:off', 'ap-placement:after-last', ...WAIT, 'settings-save'], ms: 12000 });
    assert.ok(Object.values(done(r.p)).every(Boolean), JSON.stringify(r.p.actions));
    const sched = JSON.parse(readFileSync(userScheduleFile(r.dataDir), 'utf8'));
    assert.equal(sched.intervalHours, 6);
    assert.equal(sched.placement, 'after-last');
    assert.equal(sched.maxAheadDays, 365);
    const rules = JSON.parse(readFileSync(userRulesFile(r.dataDir), 'utf8'));
    assert.deepEqual(rules.rules[0].kinds, ['short', 'montage', 'won-reel', 'long-highlights']);
    assert.equal(rules.maxUploadsPerDay, 100);
    assert.equal(r.s.flagsInSettings, false, 'Settings closed');
    assert.match(r.s.note, /Settings saved\.|Auto-post settings saved; the next upload pass uses them\./);
  });

  // ---- the card's own rules ----
  test('every value is edited and refused out of its range; unknown kinds and placements are refused', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-upload:off', 'ap-score:50', 'ap-perday:2', 'ap-gap:99', 'ap-days:5', 'ap-quota:20000', 'ap-placement:after-last',
      'ap-kind:nope:on', 'ap-placement:nope', ...WAIT] });
    const d = done(r.p);
    assert.equal(d['ap-kind:nope:on'], false);
    assert.equal(d['ap-placement:nope'], false);
    // D405: the card also carries the random-daily and custom-times fields (defaults here, untouched by these actions).
    const empty = { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
    assert.deepEqual(r.ap.card, { autoUpload: false, kinds: ['short', 'montage', 'won-reel', 'impact-play', 'long-highlights'], minScore: 50, maxPerDay: 2, intervalHours: 48, maxAheadDays: 5, placement: 'after-last', quotaUnitsPerDay: 20000,
      minGapMinutes: 60, postsPerDayMin: 3, postsPerDayMax: 6, windowStart: '09:00', windowEnd: '23:00', customTimes: empty, skipDates: [], ...GRID });
    assert.equal(r.ap.dirty, true);
    assert.equal(node(r.p, 'autopostUpload').checked, false);
    assert.equal(node(r.p, 'autopostPlacement').text, 'Always after the last scheduled post');
    assert.equal(node(r.p, 'autopostKind_short').checked, true);
  });

  // ---- D434 grid-tiers and 100 a day ----
  test('D434: hourly slots: slot minutes, gap and read reuse are edited, explained and checked; the fit follows the reuse time', async () => {
    let r = await probe({ actions: [...open, ...WAIT] });
    assert.equal(node(r.p, 'autopostPlacement').text, 'Hourly slots, a year ahead');
    assert.match(node(r.p, 'autopostPlacementHelp').text, /earliest free hour slot \(12:00, 13:00, 14:00 \.\.\.\)/);
    assert.equal(node(r.p, 'autopostTierOffsets').text, '0, 15, 30, 45');
    r = await probe({ actions: [...open, ...WAIT, 'ap-tiers:0 30', 'ap-gridgap:30', 'ap-reuse:0', ...WAIT, 'settings-save'], ms: 12000 });
    assert.ok(Object.values(done(r.p)).every(Boolean), JSON.stringify(r.p.actions));
    const sched = JSON.parse(readFileSync(userScheduleFile(r.dataDir), 'utf8'));
    assert.deepEqual([sched.placement, sched.tierOffsets, sched.gridGapMinutes, sched.readReuseMinutes], ['grid-tiers', [0, 30], 30, 0]);
    r = await probe({ actions: [...open, ...WAIT, 'ap-reuse:0', ...WAIT] });
    assert.match(r.ap.fit, /About 21 uploads a day fit/, 'a read before every upload: (10000 - 100) / (50 + 401)');
    r = await probe({ actions: [...open, ...WAIT, 'ap-gridgap:20', ...WAIT, 'settings-save'] });
    assert.match(r.ap.problem, /wider than the smallest distance between your slot minutes \(15 min\)/);
    assert.equal(done(r.p)['settings-save'], false, 'Save is refused');
    r = await probe({ actions: [...open, ...WAIT, 'ap-tiers:0 99', ...WAIT] });
    assert.match(r.ap.problem, /Slot minutes/);
    r = await probe({ actions: [...open, ...WAIT, 'ap-perday:100', 'ap-perday:101', ...WAIT] });
    assert.equal(r.ap.card.maxPerDay, 100, 'at most 100 a day');
  });

  test('a change put back to what was loaded is no change', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', 'ap-kind:short:off', ...WAIT, 'ap-gap:1', 'ap-kind:short:on', ...WAIT] });
    assert.equal(r.ap.dirty, false);
    assert.equal(r.s.settings.dirty, false);
  });

  test('the card has no per-post rows and no Move or Remove: one short line and the button that opens the scheduling manager (SM1)', async () => {
    const r = await probe({ actions: [...open, ...WAIT] });
    assert.ok(!r.p.tree.some((n) => /^autopost(Time:|Move|Remove)/.test(n.name)), 'no per-post controls in Settings');
    assert.ok(node(r.p, 'autopostOpenManager')?.visible);
    assert.match(node(r.p, 'autopostSchedLine').text, /^1 scheduled post, the next on /);
    assert.equal(r.item().state, 'queued', 'opening Settings changes no post');
  });

  test('Check the channel again reads the channel (no network here: the card says so in plain words)', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-refresh', ...WAIT, ...WAIT] });
    assert.equal(done(r.p)['ap-refresh'], true);
    assert.match(r.ap.timesInfo, /Could not read the channel/);
    assert.ok(node(r.p, 'autopostRefresh')?.visible);
  });

  test('flags on: no sideways scrolling, plain words only (no decision numbers, no file paths), every control inside the page', async () => {
    const r = await probe({ actions: [...open, ...WAIT] });
    const page = node(r.p, 'settingsPage:Posting & growth');
    assert.ok(page && page.visible);
    const [px, , pw] = page.rect;
    const mine = r.p.tree.filter((x) => x.visible && x.rect && x.rect[2] > 0 && PAGE_NAMES.test(x.name));
    assert.ok(mine.length >= 12, `${mine.length} named controls on the page`);
    for (const n of mine) assert.ok(n.rect[0] >= px - 1 && n.rect[0] + n.rect[2] <= px + pw + 1, `${n.name} ends inside the page (${n.rect} vs ${page.rect})`);
    const words = r.p.tree.filter((x) => (PAGE_NAMES.test(x.name) || /^settings(Title|Lead|Note):Posting & growth$/.test(x.name)) && typeof x.text === 'string').map((x) => x.text).join('\n');
    assert.match(words, /Upload clips automatically/);
    assert.match(words, /Check the channel again/);
    assert.doesNotMatch(words, /\bD\d{2,}\b|[\\/][\w.-]+\.(json|mjs|cpp|md)\b/, 'no decision numbers or file paths in the words');
  });

  // ---- D540 POSTING STATUS ----
  // No extra re-selects after a click: the probe runs each action, and reads its line, only once no request of the
  // screens is on the way (main.cpp afterReveal, probeIdle), so a result is read after its answer (and the status reload
  // it starts) arrived. Each test then checks that signal itself: nothing busy, and the button's own result line set.
  const settled = (st, k) => { assert.equal(st.busy, '', 'no button still at work'); assert.notEqual(st.acts[k]?.msg ?? '', '', `${k} has its result line`); return st.acts[k]; };
  test('D540: the Posting status card says each platform in plain words; YouTube gets is saved with its own click', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-ytsource:instagram-winners', 'ap-winners:3', 'ap-ytsource-save'] });
    const st = r.ap.status;
    assert.match(st.youtube.line, /^Next YouTube post: /);
    assert.equal(st.youtube.readText, 'Channel not read yet');
    assert.equal(st.instagram.line, 'Nothing waiting for Instagram');
    assert.match(st.instagram.todayText, /^Today 0 of \d+ · 0 waiting · 0 behind plan · 0 will retry$/);
    assert.match(node(r.p, 'pstYtLine').text, /^Next YouTube post: /);
    assert.ok(node(r.p, 'pstScheduleNow')?.visible);
    // lines with nothing to say keep their place (no layout jump when they fill)
    assert.ok(node(r.p, 'pstInfo')?.visible && node(r.p, 'pstClosed')?.visible);
    // D540 M1: the posting monitor's line (no monitor runs in a test) and its toggle, on by default
    assert.equal(st.monitor, 'Posting monitor: not running, so posting runs only while Ujwalam is open. It starts again when you sign in to Windows.');
    assert.equal(node(r.p, 'pstMonitor')?.text, st.monitor);
    assert.ok(node(r.p, 'feature:posting-monitor')?.visible, 'the Keep posting when Ujwalam is closed switch');
    assert.equal(done(r.p)['ap-ytsource-save'], true);
    const save = settled(st, 'source');
    assert.equal(save.msg, 'Saved: YouTube gets the Instagram winners, 3 a day.');
    assert.deepEqual([st.ytSource, st.ytWinners, st.ytSourceDirty, save.failed], ['instagram-winners', 3, false, false]);
    const rules = JSON.parse(readFileSync(userRulesFile(r.dataDir), 'utf8'));
    assert.deepEqual([rules.youtubeSource, rules.youtubeWinnersPerDay], ['instagram-winners', 3]);
  });

  test('D540 M3: Connect again shows only when the monitor\'s analytics found the YouTube sign-in without the statistics permission', async () => {
    const plain = await probe({ actions: [...open, ...WAIT] });
    assert.ok(!node(plain.p, 'pstReconnect')?.visible && !node(plain.p, 'pstAnalyticsYt')?.visible, 'no analytics file: nothing shown');
    const r = await probe({ actions: [...open, ...WAIT], seed: (d) => {
      const db = openAnalyticsDb(path.join(d, 'posting', ANALYTICS_DB));
      db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing' });
      db.close();
    } });
    assert.ok(node(r.p, 'pstReconnect')?.visible, 'the Connect again button');
    assert.equal(node(r.p, 'pstReconnect').text, 'Connect again');
    assert.match(node(r.p, 'pstAnalyticsYt')?.text ?? '', /does not allow reading statistics/);
  });

  test('D540 M3: Connect again: the page asks again until the sign-in has ended; done hides the warning (fakes, no browser, no network)', async () => {
    const MAIN = 'UCplaceholderMain00000001';
    const saved = { sets: 0, set: async () => { saved.sets += 1; } };
    const makeAuth = (mem) => ({ signIn: async () => { await mem.set('new-refresh-placeholder'); },
      grantedScopes: async () => [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE], accessToken: async () => 'tok-placeholder' });
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: MAIN }] }) });
    const r = await probe({ actions: [...open, ...WAIT, 'ap-reconnect', ...WAIT], // the probe waits while the page follows the sign-in (probeBusy)
      server: { analyticsReconnect: { makeAuth, saveStore: saved, fetchImpl, savedAuth: { grantedScopes: async () => [SCOPE] } } },
      seed: (d) => {
        mkdirSync(path.join(d, 'posting'), { recursive: true });
        writeFileSync(path.join(d, 'posting', 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'main', label: 'Main', enabled: true, channelId: MAIN }] }));
        const db = openAnalyticsDb(path.join(d, 'posting', ANALYTICS_DB));
        db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing', lastTryAt: new Date(NOW - 3600e3).toISOString() });
        db.close();
      } });
    assert.equal(saved.sets, 1, 'the same channel: saved');
    const st = settled(r.ap.status, 'reconnect');
    assert.match(st.msg, /^Connected again\./); assert.equal(st.failed, false);
    assert.ok(!node(r.p, 'pstAnalyticsYt')?.visible, 'the warning is gone once Connect again finished after the last read');
  });

  test('D540 M3 third review: Use this channel for posting shows only when Connect again could not tell the channel; one click saves it (fakes, no browser, no network)', async () => {
    const saved = { sets: 0, set: async () => { saved.sets += 1; } };
    const makeAuth = (mem) => ({ signIn: async () => { await mem.set('new-refresh-placeholder'); },
      grantedScopes: async () => [SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE], accessToken: async () => 'tok-placeholder' });
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: 'UCplaceholderNew000000001', snippet: { title: 'Placeholder Channel' } }] }) });
    const dead = { grantedScopes: async () => [SCOPE], accessToken: async () => { throw Object.assign(new Error('rejected'), { code: 'oauth-reauth-needed' }); } };
    const seed = (d) => {
      const db = openAnalyticsDb(path.join(d, 'posting', ANALYTICS_DB));
      db.setState('youtube', { state: 'needs-reconnect', reason: 'analytics-scope-missing', lastTryAt: new Date(NOW - 3600e3).toISOString() });
      db.close();
    };
    const server = { analyticsReconnect: { makeAuth, saveStore: saved, fetchImpl, savedAuth: dead, posted: () => [] } };
    const before = await probe({ actions: [...open, ...WAIT], seed });
    assert.ok(!node(before.p, 'pstUseChannel')?.visible, 'hidden before Connect again asks');
    const r = await probe({ actions: [...open, ...WAIT, 'ap-reconnect', ...WAIT], server, seed });
    assert.equal(saved.sets, 0, 'nothing saved while the channel is unknown');
    assert.ok(node(r.p, 'pstUseChannel')?.visible, 'the button shows with the choice');
    assert.equal(node(r.p, 'pstUseChannel').text, 'Use this channel for posting');
    const st = settled(r.ap.status, 'reconnect');
    assert.match(st.msg, /Placeholder Channel/); assert.equal(st.failed, true);
    const u = await probe({ actions: [...open, ...WAIT, 'ap-reconnect', ...WAIT, 'ap-use-channel', ...WAIT], server, seed });
    assert.equal(done(u.p)['ap-use-channel'], true, 'the button is clickable');
    assert.equal(saved.sets, 1, 'one click saves the new sign-in');
    const use = settled(u.ap.status, 'usech');
    assert.equal(use.failed, false); assert.match(use.msg, /^This channel now posts\./);
    assert.ok(!node(u.p, 'pstUseChannel')?.visible, 'hidden again once saved');
  });

  test('D540: Schedule now asks the chain for a filling pass (one click); Retry failed with nothing failed says so', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-schedule-now', 'ap-retry-failed'] });
    const d = done(r.p);
    assert.deepEqual([d['ap-schedule-now'], d['ap-retry-failed']], [true, true]);
    assert.equal(JSON.parse(readFileSync(path.join(r.dataDir, 'posting', RUN_NOW_NAME), 'utf8')).fill, true);
    const sch = settled(r.ap.status, 'schedule');
    assert.deepEqual([sch.msg, sch.failed], ['Asked; the lines above show the result.', false]);
    const ret = settled(r.ap.status, 'retry');
    assert.deepEqual([ret.msg, ret.failed], ['Nothing failed, so nothing to retry.', false]);
    assert.equal(r.item().state, 'queued', 'no post changed');
  });

  test('D540: a second Schedule now within minutes is refused in plain words on its own row, with its own Retry', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-schedule-now', 'ap-schedule-now'] });
    const sch = settled(r.ap.status, 'schedule');
    assert.equal(sch.failed, true);
    assert.match(sch.msg, /^Not scheduled: Schedule now was asked just now; it works again in a few minutes\.$/);
    assert.equal(node(r.p, 'pstScheduleNowMsg')?.text, sch.msg);
    assert.ok(node(r.p, 'pstScheduleNowRetry')?.visible);
    assert.equal(r.ap.status.acts.retry, undefined, 'the other buttons keep their own (empty) lines');
  });

  // ---- Save / Cancel / the unsaved question ----
  test('with nothing changed, Save writes no rules or schedule file', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'settings-save'] });
    assert.equal(r.s.flagsInSettings, false, 'Settings closed');
    assert.equal(exists(userRulesFile(r.dataDir)), false);
    assert.equal(exists(userScheduleFile(r.dataDir)), false);
  });

  test('Cancel with a card change asks Save changes / Discard / Cancel; Discard writes nothing, Save changes writes it', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', ...WAIT, 'settings-cancel', 'settings-unsaved:discard'], ms: 12000 });
    assert.equal(done(r.p)['settings-cancel'], true);
    assert.equal(r.s.flagsInSettings, false);
    assert.equal(exists(userScheduleFile(r.dataDir)), false, 'nothing written');
    const k = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', ...WAIT, 'settings-cancel'] });
    assert.deepEqual([k.s.settings.unsavedOpen, k.s.settings.dirty], [true, true]);
    const sv = await probe({ actions: [...open, ...WAIT, 'ap-gap:6', ...WAIT, 'settings-cancel', 'settings-unsaved:save'], ms: 12000 });
    assert.equal(JSON.parse(readFileSync(userScheduleFile(sv.dataDir), 'utf8')).intervalHours, 6, 'Save changes writes it');
  });
  // ---- PT5 (D410): post text and growth ----
  test('PT5: the post text and growth card shows the defaults, the quota model in plain words and growth suggestions on', async () => {
    const { ap } = await probe({ actions: [...open, ...WAIT] });
    assert.equal(ap.prefsLoaded, true);
    assert.deepEqual(ap.prefs, { text: { tone: 'hype', emoji: false, hashtags: [], tags: [], footer: '' }, kindShare: { short: 20, montage: 20, 'won-reel': 20, 'impact-play': 20, 'long-highlights': 20 }, growthSuggestions: true });
    assert.equal(ap.shareSum, 100);
    assert.equal(ap.prefsDirty, false);
    assert.match(ap.quotaModel, /^Quota model in use: YouTube's upload allowance\. It is the default/);
  });

  test('PT5: edits make it dirty; shares off 100 % block Save with a plain note; a good edit saves to the data folder', async () => {
    const bad = await probe({ actions: [...open, ...WAIT, 'ap-share:short:50', ...WAIT, 'settings-save'] });
    assert.equal(done(bad.p)['settings-save'], false, 'Save refused');
    assert.match(bad.ap.problem, /add up to 130 %/);
    assert.equal(exists(prefsFile(bad.dataDir)), false);
    const tags = encodeURIComponent('#mobile clutch');
    const footer = encodeURIComponent('Live most nights');
    const own = encodeURIComponent('my channel, Mobile Gamer, mobile gamer');
    const r = await probe({ actions: [...open, ...WAIT, 'ap-tone:clean', 'ap-emoji:on', `ap-tags:${tags}`, `ap-own-tags:${own}`, `ap-footer:${footer}`, 'ap-share:short:40', 'ap-share:montage:0', 'ap-growth:off', ...WAIT, 'settings-save'], ms: 14000 });
    const d = done(r.p);
    for (const a of ['ap-tone:clean', 'ap-emoji:on', `ap-own-tags:${own}`, 'ap-share:short:40', 'ap-growth:off', 'settings-save']) assert.equal(d[a], true, a);
    const saved = JSON.parse(readFileSync(prefsFile(r.dataDir), 'utf8'));
    assert.deepEqual(saved.text, { tone: 'clean', emoji: true, hashtags: ['#mobile', '#clutch'], tags: ['my channel', 'Mobile Gamer'], footer: 'Live most nights' });
    assert.deepEqual(saved.kindShare, { short: 40, montage: 0, 'won-reel': 20, 'impact-play': 20, 'long-highlights': 20 });
    assert.equal(saved.growthSuggestions, false);
    assert.equal(exists(userScheduleFile(r.dataDir)), false, 'the schedule card did not change, so it is not written');
  });

  test('PT5: Preview reads only and says so when there are no clips; Discard writes nothing', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'ap-preview', ...WAIT, ...WAIT] });
    assert.match(r.ap.previewInfo, /No clips yet/);
    assert.equal(exists(prefsFile(r.dataDir)), false);
    const k = await probe({ actions: [...open, ...WAIT, 'ap-growth:off', ...WAIT, 'settings-cancel', 'settings-unsaved:discard'], ms: 12000 });
    assert.equal(k.s.flagsInSettings, false);
    assert.equal(exists(prefsFile(k.dataDir)), false, 'nothing written');
  });
});
