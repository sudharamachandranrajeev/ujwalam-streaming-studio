# 2026-12-15 D539: CI that holds on the user's laptop

Decision: D539 (`docs/plan/2026-10-29-v1-decisions.md`). Rules: `docs/procedures/test-rules.md`.
Branch `ci/load-rework`, 938ff8f8..89f0020a (25 commits).

## Problem

13 full CI runs (2026-12-09..12) failed about 17 different tests, a different set each run; almost every one passed
alone. Tests asserted wall-clock time while 12+ heavy processes shared the laptop (i7-12650H 10C/16T, 32 GB,
RTX 4050 6 GB). Logs: `_data/Ujwalam/scratch/ci-full*.out`, `ci-full-*.txt`, `ci-push-run*.log`.

## What changed

- Runner (`tools/run-tests.mjs`): light files 4 at once, heavy files (start a process or the studio) 2 at once, fixed
  budgets; adaptive core tuning and the "passed when run alone" retry removed.
- CI (`tools/ci.mjs`): test-py and test-ocr out of the GPU side lane; the installed-studio check fails closed and runs
  before heavy steps only; a stopped run keeps the summary of the steps that ran.
- Lint `wallclock-test` with a shrink-only allow list (`tools/lint/wallclock-allow.json`): 84 files / 253 findings at
  the start, 82 / 247 now.
- Root-cause fixes, each race named in its commit: injected timers (posting hold cap, chunk deadline, label-server
  ffmpeg kill), order-based asserts (runCli, studio early start), cleanup on failure (host-clean-gameplay afterEach,
  service-swap-launcher hook order), per-swap timeouts (event-core swap rollback test).
- Product fixes found by the failures: Install-Ujwalam.ps1 retries the WMI process list only on "Call cancelled"
  (fails closed otherwise, test added); runCli ends grandchildren started during a stop (test fails without the fix);
  the clip heartbeat no longer counts a child's start-up as work; a bot stop ends the bot directly when taskkill ends
  nothing.
- Reviews: fresh Opus review against test-rules.md (nothing blocking; 6 should-fix items fixed in 7 commits).

## Proof

`node tools/ci.mjs` on 89f0020a (tree f7b04c6489e1), PC in normal use, installed studio closed, no retries:

This decision was D530 on `ci/load-rework`; it became D539 at the merge into `feat/posting-status` (integrate/2026-12-13
already uses D530/D531). The log files on disk keep their d530 names.

| Run | Log (`_data/Ujwalam/scratch/`) | Result | Test step | Total |
|---|---|---|---|---|
| 1 | 2026-12-15-d530-ci-3.log | 17/17 PASS | 4961.4 s | 6148.4 s |
| 2 | 2026-12-15-d530-ci-4.log | 17/17 PASS | 4658.3 s | 5786.6 s |
| 3 | 2026-12-15-d530-ci-5.log | 17/17 PASS | 4621.6 s | 5743.4 s |

Before these three: run `2026-12-15-d530-ci-1.log` passed 17/17 on an earlier commit; run `-ci-2.log` failed one test
(event-core swap rollback: a 2 s check meant for the hanging build also applied to the real build), fixed in 89f0020a.

## Open

- The test step is about 3x slower than before (4600-5000 s against 1450-1820 s). Next: per-file times, then make the
  slowest heavy files cheaper (not higher limits).
- `npm run test:host` does not honour the CI's GPU override variable (the user's resource-guard hook blocks agents from
  adding that name); it honours `UJWALAM_TESTS_BESIDE_APP=1`. Needs the user.
- Product costs found, not fixed: the update copy blocks the launcher about 5 s per service update; release copies pile
  up under `<dataDir>/live/releases`; the kill-snap look costs about 9 s of a filter thread while live.
- 82 files remain on the wall-clock allow list.
