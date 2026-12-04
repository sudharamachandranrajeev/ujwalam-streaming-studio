// SPDX-License-Identifier: GPL-3.0-or-later
// Workspaces (D477, W1.1-W1.4): one studio window, three pages (Streaming, Creation, Socials) switched from the On Air bar.
// Headless probe (UJWALAM_HEADLESS=1, offscreen) against a real UI server and the fake host. Covers: the three tabs and their
// words; the streaming layout unchanged (same panels, same anchors, same frame); the choice saved and restored; the Creation
// and Socials pages and the components they hold; the dialogs still opening (palette, probe actions); the live guard (a switch
// sends nothing to the host and hides the previews without unloading them). Skipped when the shell is not built.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSettings, guideOnly, settingsProblems, UI_WORKSPACES } from '../services/studio-ui/user-settings.mjs';
import { runQmlProbe as probe, skipReason } from './helpers/qml-probe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QML = path.join(ROOT, 'app', 'studio', 'qml');
const src = (f) => readFileSync(path.join(QML, f), 'utf8');
const NO_QML_ERRORS = /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)|QML .*: (Error|Warning)|is not a type|Cannot anchor/i;
const FLAGS = (dir) => writeFileSync(path.join(dir, 'flags.local.json'), JSON.stringify({ flags: { posting: true, growth: true, beatdrop: true } }));
const WAIT = ['gl-wait', 'gl-wait']; // an unknown action: only gives the answers time (it reports done: false)
// The probe's window state, with the action list beside it.
const runQmlProbe = async (o) => { const r = await probe(o); return { ...r, p: { ...r.p.state, actions: r.p.actions, size: r.p.size } }; };
const failed = (r) => r.p.actions.filter((a) => !a.done && a.action !== 'gl-wait');

describe('workspaces: settings and source (no shell needed)', () => {
  test('ui.workspace is checked, read back and allowed while live', () => {
    assert.deepEqual([...UI_WORKSPACES], ['streaming', 'creation', 'socials']);
    assert.deepEqual(settingsProblems({ ui: { workspace: 'creation' } }), []);
    assert.ok(settingsProblems({ ui: { workspace: 'tv' } }).join().includes('ui.workspace'));
    assert.equal(guideOnly({ ui: { workspace: 'socials' } }), true, 'a window choice is allowed while live');
    assert.equal(guideOnly({ ui: { workspace: 'socials', motion: 'on' } }), false);
    assert.equal(guideOnly({ ui: { snap: true } }), false);
  });

  test('Main.qml: the streaming panels keep their anchors and ids; they are only hidden off Streaming', () => {
    const m = src('Main.qml');
    for (const line of [
      'anchors { left: parent.left; top: alerts.bottom; leftMargin: win.pad; topMargin: win.pad }',
      'anchors { left: parent.left; top: scenes.bottom; bottom: mixer.top; leftMargin: win.pad; topMargin: win.pad; bottomMargin: win.pad }',
      'anchors { right: parent.right; top: alerts.bottom; rightMargin: win.pad; topMargin: win.pad }',
      'anchors { right: parent.right; bottom: mixer.top; rightMargin: win.pad; bottomMargin: win.pad }',
      'anchors { left: scenes.right; right: side.left; top: alerts.bottom; bottom: mixer.top; margins: win.pad }',
      'anchors { left: parent.left; right: parent.right; bottom: statusLine.top; margins: win.pad; bottomMargin: Theme.sp.xs }',
      'anchors { left: parent.left; right: parent.right; top: parent.top; margins: win.pad }',
    ]) assert.ok(m.includes(line), `unchanged: ${line}`);
    for (const id of ['scenes', 'layers', 'side', 'stats', 'previews', 'mixer'])
      assert.match(m, new RegExp(`id: ${id}\\b[\\s\\S]{0,260}?visible: win\\.streamingShown`), `${id} is hidden (not destroyed) off Streaming`);
    assert.match(m, /objectName: "(scenesPanel|layersPanel|sideColumn|previewArea|mixerPanel|onAirBar|alertBar)"/);
    assert.ok(!/id: (scenes|layers|previews|mixer)\b[\s\S]{0,200}active:/.test(m), 'no Loader around the streaming panels');
    assert.match(m, /readonly property bool streamingShown: workspace === "streaming"/);
  });

  test('keys: Ctrl+Alt+1/2/3, never the scene keys Ctrl+1..9', () => {
    const m = src('Main.qml');
    assert.match(m, /sequence: "Ctrl\+Alt\+" \+ \(index \+ 1\)/);
    assert.match(m, /sequence: "Ctrl\+" \+ \(index \+ 1\)/, 'the scene keys are still there');
    assert.ok(src('WorkspaceTabs.qml').includes('Ctrl+Alt+1') && src('WorkspaceTabs.qml').includes('Ctrl+Alt+3'));
  });

  test('the dialogs are thin wrappers around the views the Socials page hosts', () => {
    for (const [w, v] of [['PostsWindow.qml', 'PostsView'], ['YoutubeWindow.qml', 'YoutubeView']]) {
      const t = src(w);
      assert.match(t, new RegExp(`contentItem: ${v} \\{`), `${w} shows ${v}`);
      assert.match(t, /^Dialog \{/m);
      assert.ok(t.split('\n').length < 80, `${w} holds no content of its own`);
      assert.match(src(`${v}.qml`), /^Item \{/m);
    }
    assert.match(src('SocialsPage.qml'), /PostsView \{[\s\S]*hosted: true/);
    assert.match(src('SocialsPage.qml'), /YoutubeView \{[\s\S]*hosted: true/);
    assert.match(src('SocialsPage.qml'), /ScheduleView \{ center: page\.scheduleCenter; inline: true \}/);
    assert.match(src('CreationPage.qml'), /TaskView \{[\s\S]*inline: true/);
    const cm = readFileSync(path.join(ROOT, 'app', 'studio', 'CMakeLists.txt'), 'utf8');
    for (const f of ['WorkspaceTabs', 'CreationPage', 'SocialsPage', 'ClipLibrary', 'TaskView', 'PostsView', 'YoutubeView']) assert.ok(cm.includes(`qml/${f}.qml`), `${f} in CMakeLists.txt`);
  });
});

describe('workspaces: the window (headless probe)', { skip: skipReason }, () => {
  test('Streaming is the default: three tabs with plain words and tips, the layout is the streaming layout', { timeout: 120_000 }, async () => {
    const r = await runQmlProbe({ actions: [], ms: 6000, env: { UJWALAM_STUDIO_PROBE_SIZE: '1600x900' } });
    assert.ok(r.p, 'probe line');
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    const w = r.p.workspaceTabs;
    assert.equal(r.p.workspace, 'streaming');
    assert.deepEqual(w.tabs.map((t) => t.text), ['Streaming', 'Creation', 'Socials']);
    assert.deepEqual(w.tabs.map((t) => t.active), [true, false, false]);
    for (const t of w.tabs) assert.ok(t.tip.length > 20 && /Ctrl\+Alt\+\d/.test(t.tip), `${t.id} has a tip with its key`);
    assert.equal(w.collapsed, false, 'room for the three buttons at 1600 px');
    assert.ok(w.fullWidth > 150, 'the three buttons measure a width');
    assert.equal(r.p.streamingShown, true);
    assert.deepEqual(r.p.workspacePages, { creation: null, socials: null }, 'the other pages are not made before their first visit');
    // The frame is the pre-workspace one (alpha.33 layout at 1600x900: pad 12, left 300, right 320, mixer 208, status line 28).
    const f = r.p.frame;
    assert.deepEqual(f.scenes.slice(0, 2), [12, 80]);
    assert.equal(f.scenes[2], 300);
    assert.equal(f.layers[0], 12);
    assert.equal(f.layers[1], f.scenes[1] + f.scenes[3] + 12);
    assert.deepEqual(f.side.slice(0, 2), [1600 - 12 - 320, 80]);
    assert.equal(f.side[2], 320);
    assert.equal(f.mixer[0], 12);
    assert.equal(f.mixer[2], 1600 - 24);
    assert.equal(f.mixer[3], 208);
    assert.equal(f.mixer[1] + f.mixer[3], 900 - 28 - 4, 'the mixer sits on the status line');
    assert.equal(f.previews[0], 12 + 300 + 12);
    assert.equal(f.previews[1], 80, 'previews start level with the scenes');
  });

  test('a small window folds the three buttons into one menu button; nothing overlaps', { timeout: 120_000 }, async () => {
    const r = await runQmlProbe({ actions: ['workspace-tab:socials'], ms: 6000, env: { UJWALAM_STUDIO_PROBE_SIZE: '1100x680' } });
    assert.ok(r.p, 'probe line');
    assert.equal(r.p.workspaceTabs.collapsed, true);
    assert.equal(r.p.workspace, 'socials');
    assert.deepEqual(r.p.workspaceTabs.tabs.map((t) => t.id), ['streaming', 'creation', 'socials']);
    assert.deepEqual(failed(r), []);
  });

  test('Creation: the page holds the jobs list, the clip entry points and the finished clips; the dialogs open from it', { timeout: 120_000 }, async () => {
    const r = await runQmlProbe({ prepare: FLAGS, ms: 7000, actions: ['workspace-tab:creation', ...WAIT, 'creation-open:beatdrop', ...WAIT, 'beatdrop-open'] });
    assert.ok(r.p, 'probe line');
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    assert.deepEqual(failed(r), []);
    assert.equal(r.p.workspace, 'creation');
    assert.equal(r.p.streamingShown, false);
    assert.deepEqual(r.p.workspaceTabs.tabs.map((t) => t.active), [false, true, false]);
    const c = r.p.workspacePages.creation;
    assert.ok(c, 'the Creation page was made');
    assert.equal(c.active, true);
    for (const b of ['makeFromRecording', 'beatdrop', 'openFolder', 'clipSettings']) assert.ok(c.buttons.includes(b), `${b} button`);
    assert.ok(c.tasks && Array.isArray(c.tasks.ids), 'the jobs list (TaskView) is on the page');
    assert.ok(c.library && c.library.reads >= 1, 'the finished clips list read once on showing');
    assert.match(c.liveText, /^Off air/);
  });

  test('Socials: Posts, Schedule and YouTube inline; Growth is a button; the dialogs still open', { timeout: 120_000 }, async () => {
    const r = await runQmlProbe({ prepare: FLAGS, ms: 8000, actions: ['workspace-tab:socials', ...WAIT, 'socials-sub:youtube', ...WAIT, 'socials-sub:schedule', ...WAIT, 'socials-sub:posts', ...WAIT, 'posts-open', ...WAIT, 'yt-open'] });
    assert.ok(r.p, 'probe line');
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    assert.deepEqual(failed(r), []);
    const s = r.p.workspacePages.socials;
    assert.ok(s, 'the Socials page was made');
    assert.deepEqual(s.subs, ['posts', 'schedule', 'youtube']);
    assert.deepEqual(s.made.sort(), ['posts', 'schedule', 'youtube']);
    assert.equal(s.growthShown, true, 'Growth numbers button (flag growth on)');
    assert.ok(s.posts && s.posts.open === true, 'the Posts view is open on the page');
    assert.ok(s.youtube && 'tab' in s.youtube, 'the YouTube view is on the page');
    assert.equal(s.schedule.available, true);
    // The dialogs are still there, separate from the page's views.
    assert.equal(r.p.posts.open, true, 'Posts dialog opens');
    assert.equal(r.p.youtube.open, true, 'YouTube dialog opens');
  });

  test('palette: "Go to Creation" switches; "Posts" still opens the Posts dialog', { timeout: 120_000 }, async () => {
    const a = await runQmlProbe({ ms: 6000, actions: ['palette-open', 'palette-type:go to creation', 'palette-run'] });
    assert.equal(a.p.workspace, 'creation');
    const b = await runQmlProbe({ prepare: FLAGS, ms: 6000, actions: ['palette-open', 'palette-type:approve reject queue', 'palette-run', ...WAIT] });
    assert.equal(b.p.posts.open, true);
    assert.equal(b.p.workspace, 'streaming', 'a dialog does not change the workspace');
  });

  test('the choice is saved and the window opens on it again', { timeout: 120_000 }, async () => {
    const posts = [];
    const r = await runQmlProbe({ ms: 6000, actions: ['workspace-tab:socials'], answer: (url, body) => { posts.push({ url, body }); return null; } });
    assert.equal(r.p.workspace, 'socials');
    const save = posts.filter((p) => p.url === '/ui/api/settings' && p.body && p.body.ui);
    assert.deepEqual(save.map((p) => p.body), [{ ui: { workspace: 'socials' } }], 'one save, only the workspace');
    const again = await runQmlProbe({ ms: 6000, prepare: (d) => writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ ui: { workspace: 'creation' } })) });
    assert.equal(again.p.workspace, 'creation', 'restored from settings.json');
    assert.ok(again.p.workspacePages.creation, 'the page it opens on is made');
    assert.equal(again.p.workspacePages.socials, null);
    assert.deepEqual(readSettings(path.join(ROOT, 'tests')).ui ?? {}, {}, 'sanity: no stray settings file in tests/');
  });

  test('live guard: a switch while live talks only to the settings, hides the previews and keeps the On Air bar', { timeout: 120_000 }, async () => {
    const calls = [];
    const r = await runQmlProbe({ live: true, ms: 7000, actions: ['workspace-tab:creation', ...WAIT, 'workspace-tab:socials', ...WAIT, 'workspace-tab:streaming'],
      answer: (url, body) => { calls.push({ url, body }); return null; } });
    assert.ok(r.p, 'probe line');
    assert.deepEqual(failed(r), []);
    assert.equal(r.p.workspace, 'streaming', 'back on Streaming');
    assert.equal(r.p.streamingShown, true);
    assert.equal(r.p.live, true, 'the fake host is live');
    // Every host call is a read or the preview's one-time embedding; nothing that starts, stops or changes anything.
    const hostCalls = calls.filter((c) => c.url === '/ui/api/host').map((c) => c.body.method);
    const reads = new Set(['scenes.list', 'layers.list', 'mixer.list', 'mixer.levels', 'host.status', 'outputs.status', 'preview.open', 'preview.status', 'project.status']);
    assert.deepEqual([...new Set(hostCalls)].filter((m) => !reads.has(m)), [], 'only reads reach the host');
    assert.equal(hostCalls.filter((m) => m === 'preview.open').length, 2, 'H and V embedded once each: a switch away and back never re-opens a preview');
    const others = calls.filter((c) => /quit|project|clips|outputs|stream|record/.test(c.url) && Object.keys(c.body ?? {}).length > 0);
    assert.deepEqual(others, [], 'no write to the project, outputs or clip queue');
    const settings = calls.filter((c) => c.url === '/ui/api/settings' && c.body && c.body.ui).map((c) => c.body);
    assert.deepEqual(settings, [{ ui: { workspace: 'creation' } }, { ui: { workspace: 'socials' } }, { ui: { workspace: 'streaming' } }]);
  });

  test('live guard on the Creation page: the strip says clip jobs wait for the stream', { timeout: 120_000 }, async () => {
    const r = await runQmlProbe({ live: true, ms: 7000, actions: ['workspace-tab:creation'] });
    const c = r.p.workspacePages.creation;
    assert.ok(c && c.live === true);
    assert.match(c.liveText, /^You are live\. Clip jobs wait and start after the stream/);
    assert.equal(r.p.streamingShown, false);
  });
});
