// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M2 posting dashboard: the refresh loop. Loads the state at most every `every` ms, one load at a time, and not at
// all while the tab is hidden; showing the tab again loads at once. Plain script (no modules); the test runs it in a vm
// with fake timers (tests/posting-dashboard.test.mjs).
//   createPoller({ load, every, setTimer, clearTimer, hidden }) -> { start(), visibility(), stop(), state() }
function createPoller(o) {
  var timer = null; var busy = false; var stopped = false; var loads = 0;
  function clear() { if (timer !== null) { o.clearTimer(timer); timer = null; } }
  function plan() { clear(); if (!stopped && !busy && !o.hidden()) timer = o.setTimer(run, o.every); }
  function run() {
    timer = null;
    if (stopped || busy || o.hidden()) { plan(); return Promise.resolve(); }
    busy = true; loads++;
    return Promise.resolve().then(o.load).catch(function () { /* shown by load itself */ }).then(function () { busy = false; plan(); });
  }
  return {
    start: function () { stopped = false; return run(); },
    visibility: function () { if (o.hidden()) { clear(); return Promise.resolve(); } return run(); },
    stop: function () { stopped = true; clear(); },
    state: function () { return { waiting: timer !== null, busy: busy, loads: loads }; },
  };
}
