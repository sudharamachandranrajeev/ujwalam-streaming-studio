// SPDX-License-Identifier: GPL-3.0-or-later
// Creation menu and per-task speed (D496, 2026-12-06). Headless probe (UJWALAM_HEADLESS=1, offscreen) against a real UI server
// and the fake host; task files in <dataDir>/tasks/*.json and clips/status.json stand in for the clip queue, and the control
// requests the studio sends are read back from <dataDir>/clips/control/. Covers: the menu cards and their order; the jobs list
// off the page; the queue button and its count; opening the queue panel; the Priority and Speed or quality buttons of one task
// (a click asks for that task only; a task with no video shows quality disabled with its reason); Run now sent as a plain
// request (the launcher reorders, it never stops a job: tests/task-priority-quality.test.mjs). Layouts at 1100x680 and
// 1920x1080 in the light and night themes (the cards never run into the finished clips; no QML errors).
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { writeTaskFile } from '../services/studio-ui/tasks.mjs';
import { runQmlProbe as probe, skipReason } from './helpers/qml-probe.mjs';

const NO_QML_ERRORS = /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)|QML .*: (Error|Warning)|is not a type|Cannot anchor/i;
const WAIT = ['gl-wait', 'gl-wait'];
const FLAGS = (dir) => writeFileSync(path.join(dir, 'flags.local.json'), JSON.stringify({ flags: { beatdrop: true } }));
const run = async (o) => { const r = await probe(o); return { ...r, p: { ...r.p.state, actions: r.p.actions } }; };
// the control requests the studio posts, recorded by the loopback stand-in (it passes every request through)
const recorder = (calls) => (url, body) => { if (url === '/ui/api/tasks/control') calls.push(body); return null; };
const failed = (r) => r.p.actions.filter((a) => !a.done && a.action !== 'gl-wait');
const NOW = Date.now();
const A = 'clip-a-0000000a', B = 'clip-b-0000000b', T = 'learning-t-0000000c';
const task = (d, o) => writeTaskFile(d, { kind: 'clips', startedAt: NOW - 5000, updatedAt: NOW, category: 'clips', ...o });
// A running clip job, a waiting clip job and a waiting job that makes no video.
const seed = (d) => {
  FLAGS(d);
  mkdirSync(path.join(d, 'clips'), { recursive: true });
  writeFileSync(path.join(d, 'clips', 'status.json'), JSON.stringify({ running: { type: 'full', name: 'a', jobId: '0000000a' }, queued: [{ type: 'full', name: 'b', jobId: '0000000b' }] }));
  const ctl = ['stop', 'priority', 'quality'];
  task(d, { id: A, title: 'Editing clips (3 of 7)', state: 'running', controls: ctl, priority: 'normal', quality: 'balanced', priorityNote: 'Applies at once.', qualityNote: 'Applies from the next clip.' });
  task(d, { id: B, title: 'Clips for a second recording', state: 'waiting', controls: ctl, priority: 'normal', quality: 'balanced', priorityNote: 'Applies when it starts.', qualityNote: 'Applies when it starts.' });
  task(d, { id: T, title: 'Learning pass', state: 'waiting', controls: ['stop', 'priority'], priority: 'background', quality: null,
    qualityWhy: 'This task makes no video, so it has no quality.', priorityNote: 'Applies when it starts.' });
};

describe('QML studio: Creation menu and per-task speed (headless probe)', { skip: skipReason }, () => {
  test('the menu: cards in order, jobs off the page, a queue button with the count that opens the panel', { timeout: 120_000 }, async () => {
    const r = await run({ prepare: seed, ms: 8000, actions: ['workspace-tab:creation', ...WAIT, 'creation-queue', ...WAIT] });
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    assert.deepEqual(failed(r), []);
    const c = r.p.workspacePages.creation;
    assert.deepEqual(c.cards.map((x) => x.id), ['reel', 'beatdrop', 'long', 'snap', 'settings', 'folder']);
    assert.deepEqual(c.cards.slice(0, 4).map((x) => x.title), ['New reel', 'New BeatDrop', 'New long video', 'New snap']);
    assert.equal(c.jobsOnPage, false);
    assert.equal(c.tasks, undefined);
    assert.equal(c.queue.count, 3, 'one running and two waiting jobs are counted');
    assert.equal(c.queue.text, `Queue (${c.queue.count})`);
    assert.equal(c.queue.enabled, true);
    assert.equal(c.queue.panelOpen, true, 'the button opened the task panel');
  });

  for (const [size, w] of [['1100x680', 1100], ['1920x1080', 1920]]) for (const theme of ['ujwalam-light', 'ujwalam-night']) {
    test(`layout ${size}, ${theme}: the cards sit above the finished clips, inside the window, no QML errors`, { timeout: 120_000 }, async () => {
      const r = await run({ prepare: seed, ms: 7000, env: { UJWALAM_STUDIO_PROBE_SIZE: size, UJWALAM_THEME: theme }, actions: ['workspace-tab:creation', ...WAIT] });
      assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
      const c = r.p.workspacePages.creation;
      assert.ok(c.cardsBottom <= c.libraryTop, `cards end ${c.cardsBottom}, library starts ${c.libraryTop}`);
      assert.ok(c.cardWidth * c.perRow <= w, 'a row of cards fits the window');
      assert.equal(c.perRow, 4);
      assert.equal(c.queue.text, 'Queue (3)', 'the button never changes its words');
    });
  }

  test('a card opens its existing flow', { timeout: 120_000 }, async () => {
    const r = await run({ prepare: FLAGS, ms: 8000, actions: ['workspace-tab:creation', ...WAIT, 'creation-open:beatdrop', ...WAIT, 'beatdrop-open'] });
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    assert.deepEqual(failed(r), []);
  });

  test('per-task buttons: a click asks for that task only; a task with no video has quality disabled with its reason', { timeout: 120_000 }, async () => {
    const calls = [];
    const r = await run({ prepare: seed, ms: 9000, answer: recorder(calls), actions: ['workspace-tab:creation', ...WAIT, 'creation-queue', ...WAIT,
      `tasks:opt:${B}:priority:background`, ...WAIT, `tasks:opt:${A}:quality:best`, ...WAIT, `tasks:opt:${B}:priority:run-now`, ...WAIT, `tasks:opt:${T}:quality:fast`] });
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    const acts = Object.fromEntries(r.p.actions.map((a) => [a.action, a.done]));
    assert.equal(acts[`tasks:opt:${B}:priority:background`], true);
    assert.equal(acts[`tasks:opt:${A}:quality:best`], true);
    assert.equal(acts[`tasks:opt:${B}:priority:run-now`], true);
    assert.equal(acts[`tasks:opt:${T}:quality:fast`], false, 'refused here: that task offers no quality, nothing was sent');
    // each click sent one request for its own task and nothing else; the refused one sent nothing
    assert.deepEqual(calls, [{ id: B, op: 'priority', priority: 'background' }, { id: A, op: 'quality', quality: 'best' }, { id: B, op: 'priority', priority: 'run-now' }]);
  });
});
