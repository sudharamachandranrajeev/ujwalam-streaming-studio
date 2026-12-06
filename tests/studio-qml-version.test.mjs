// SPDX-License-Identifier: GPL-3.0-or-later
// The running version on screen (user 2026-12-06: "Ujwalam needs to show which version it is running"): the window title
// and the right end of the status line read "current" from the start-up update check (ui/api/setup/update); a checkout
// that is not an install says "dev". Headless probe against a real UI server, the update reply faked by the stand-in.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runQmlProbe as probe, skipReason } from './helpers/qml-probe.mjs';

const NO_QML_ERRORS = /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)|QML .*: (Error|Warning)|is not a type|Cannot anchor/i;
const update = (current) => (url) => (url === '/ui/api/setup/update'
  ? [200, { installed: current !== null, current, folder: null, latest: null, available: false, installing: null, last: null }]
  : null);

describe('QML studio: the running version on screen (headless probe)', { skip: skipReason }, () => {
  test('an install: the title and the status line name its version', { timeout: 120_000 }, async () => {
    const r = await probe({ ms: 6000, answer: update('1.0.8') });
    assert.doesNotMatch(r.err, NO_QML_ERRORS, r.err.slice(0, 600));
    assert.equal(r.p.state.appVersion, '1.0.8');
    assert.equal(r.p.state.windowTitle, 'Ujwalam Studio 1.0.8');
  });

  test('a checkout with no release.json: "dev"', { timeout: 120_000 }, async () => {
    const r = await probe({ ms: 6000, answer: update(null) });
    assert.equal(r.p.state.appVersion, 'dev');
    assert.equal(r.p.state.windowTitle, 'Ujwalam Studio dev');
  });
});
