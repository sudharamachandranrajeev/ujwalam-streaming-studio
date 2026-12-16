# Test rules: tests that hold on the user's laptop (D530)

Every agent that writes or changes a test, the test runner or the CI reads this first. Every coding brief points here.

## Why this file exists

Between 2026-12-09 and 2026-12-12, 13 full CI runs failed on about 17 different tests, a different set each run; almost
every one passed alone. Each was "fixed" by widening a margin (300 ms -> 3 s), raising priority, or changing how many
files run at once. The cause was never fixed: tests asserted wall-clock time while 12+ heavy processes (Qt studio windows,
ffmpeg, PowerShell, Python, libobs) shared the laptop. The user (2026-12-14): the approach ignored the exact resources the
software runs on. This file is the replacement approach.

## The machine

- i7-12650H: 10 cores (6 performance + 4 efficiency), 16 threads. 32 GB RAM. RTX 4050 Laptop, 6 GB VRAM.
- It is the user's daily PC: games, capture card, VLC, music, the browser and the installed Ujwalam run beside the CI.
  Treat any run as sharing the machine with them. CI passes in normal use, not only on an idle PC.
- Test budget: about half the machine. At most 4 light test files at once, then at most 1 heavy one at a time (below),
  with a 10-minute per-file stall watchdog. One GPU job at a time. ffmpeg in tests: `-threads 2`. No synthetic CPU,
  memory or disk load to "test under load", ever.

## File classes (tools/run-tests.mjs sorts files by what they start)

- **light:** runs only inside Node: pure logic, in-process HTTP servers, temp files. Up to 4 at once (runs first).
- **heavy:** starts a process (child_process, ffmpeg, python, PowerShell, tar.exe, an installer) or the studio exe (Qt windows).
  1 at a time, after the light lane finishes.
- **host:** app/host/tests (libobs, NVENC). Runs alone in its own CI step; only the validate and scan checks run
  beside it.

A test file is classified automatically by its own text and the tests/helpers files it imports (`HEAVY_MARKS` in
`tools/run-tests.mjs`): `node:child_process`, `process.execPath` (node passed as a program a product module starts),
the studio build tool, `pythonIn(`, and product calls that start a process with no fake in between
(`tools/proc-registry.mjs`, `runPowerShell(`, `runCollectorChild(`, `runTar(`, `createDownloads(`, `installPlugin(`, `runCrashRounds(`). Merely importing a product module that can start
processes (the studio-ui server, posting) does not make a file heavy: those calls are faked in the tests, and counting
them would make most files heavy. A test that calls a new product function which really starts a process (no fake)
imports `node:child_process` or gets a mark added there. `npm test` prints the class counts when it starts.

## Rules for every test

1. **Order, not time.** Assert what happened and in what order (events, states, log lines, files), not how many
   milliseconds it took. "It stopped" is proven by the stop event, not by `Date.now() - t0 < N`.
2. **Fake clocks for time logic.** Schedulers, caps, retries, heartbeats, deadlines, backoff: inject the clock and
   timers (`node:test` `mock.timers`, an injected `now`/`clock.t`, Python an injected `monotonic`). The unit under test
   takes its clock as an option; add the option if it is missing.
3. **Wait for a signal, not a sleep.** Wait on an event, a ready line, a file or a port; never `sleep(N)` and hope.
4. **Real time only where real time is the product.** A test that checks a real deadline of a real process (the studio
   gives up after 10 s) states the product constant it checks and allows a slack factor of at least 3x that constant
   for scheduling, or sets the constant small through the product's own option and asserts the reason (exit code,
   log line), not the duration.
5. **A failure under load is a finding, not noise.** Find which wait raced which work. If the product itself fails
   under load (WMI query cancelled, a heartbeat that counts start-up as work), fix the product. Never widen a margin,
   raise a priority, lower concurrency or add a retry to make a test pass without naming the race it fixes.
6. **Clean up on failure.** Every test that starts something (outputs, servers, processes, temp dirs) stops it in
   `t.after`/`finally`, so one failure never cascades into the next test ("outputs are active").
7. **No retries that turn red into green.** A test that fails in the full run fails the run.

## Lint: `wallclock-test`

`npm run lint` flags, in test files (`tests/**/*.test.mjs`, `app/host/tests/*.test.mjs`, `tests/py/test_*.py`):

- a wall-clock assertion: an `assert` (or `self.assert*`) that measures a clock difference (`Date.now() - t0`,
  `performance.now() - t0`, `time.monotonic() - t0`), or compares with a number a name assigned from such a
  difference in the same file (`const ms = Date.now() - t0`); a name merely called elapsed/took/waited/held is not
  enough;
- a fixed sleep of 500 ms or more: `sleep(N)`, `delay(N)`, `new Promise((r) => setTimeout(r, N))`,
  `await setTimeout(N)`, Python `time.sleep(N)` with N >= 0.5. A sleep that only caps a `Promise.race` is not flagged.

String, regex and comment text is ignored. There is no allow marker for this rule. Files that had findings on
2026-12-14 are listed in `tools/lint/wallclock-allow.json` as `{ file: count }`; that list may only shrink. A file
passes at or below its count and fails above it; a file not listed fails on any finding. When a count drops, lint
prints a note to lower the number (lint stays green); a file leaves the list when its timing is converted.

## Model routing for tests (D530)

- Test runner, CI, and any test of timeouts, processes, concurrency or scheduling: Opus (high effort for the 2026-12-14
  rework). Sonnet writes pure-logic and UI tests only.
- Before merge, a fresh Opus reviewer checks the diff against this file (given the diff, not the author's summary).
- Haiku only for mechanical inventory with an objective check (the lint rule).
