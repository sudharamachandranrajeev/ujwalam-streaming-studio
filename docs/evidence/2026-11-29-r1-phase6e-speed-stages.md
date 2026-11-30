# Release 1.0 Phase 6e — staged processing speed (2026-11-29, D462)

Plan: `docs/plan/2026-11-29-staged-processing-speed.md` (option B), `docs/plan/2026-11-28-release-1-0-plan.md` Phase 6e.

## What was built

- `data/clip/speed-stages.json`: nine stages as data (Paused 0 … Full 100 %), defaults (Balanced at the PC, Very quiet
  while a game is full screen, Full while away), holds, reserved room (2 cores, 3 GB, 1 GB graphics memory, 120 s
  steady), memory watch values (30 s samples, 6-sample leak window, 20 MB/min, limit min(8 GB, 50 % RAM)).
- `services/clip/speed_stages.py`: stage checks, stage choice, reserve cap, step-down, history and estimates,
  bottleneck prediction, room watcher, leak slope, and the Windows calls (job CPU hard cap, job memory limit,
  accounting, EcoQoS, private bytes, studio/host by exe path, free RAM, CPU busy, free graphics memory).
- `services/clip/clip_common.py`: `PaceGate` now runs stages (cap instead of the 1 s on / 3 s off duty cycle);
  `run_tool` sets the memory limit and Efficiency mode before the child runs, changes the cap live, runs the room
  watcher (5 s) and memory watch (30 s), counts CPU/memory/disk per run, and retries a child that hit the memory
  limit once a stage slower (`MEMORY_RC`). `speed_preflight` / `record_run` give the estimate and warnings before a
  job and write the history after it (`clipper.py main`).
- Studio: `services/studio-ui/speed-stages.mjs` (stage list + estimates for `GET ui/api/settings` `speed`),
  `clips.speed` / `clips.gamingSpeed` settings, clipper `--threads` from the chosen stage, pace words and notes on the
  task (`record-clips.mjs`), Settings > Clips "PROCESSING SPEED" card (one radio row per stage with its time and cost
  line, plus a "While a game is full screen" list); the old "Go easy" switch is gone.

## Tests (2026-11-29, worktree branch feat/r1-speed-stages)

| Command | Result |
|---|---|
| `python -I -m unittest discover -s tests/py -t tests/py -p test_speed_stages.py` | 23 tests OK |
| `python -I -m unittest discover -s tests/py -t tests/py -p test_job_pacing.py` | 15 tests OK |
| `node --test tests/speed-stages.test.mjs tests/record-clips.test.mjs` | 40 pass, 0 fail |
| `node tools/lint.mjs` | 0 findings |

Real Windows API checks inside `test_speed_stages.py` (not mocks):

- Job CPU hard cap on a dummy Python child: set 50 % → `QueryInformationJobObject` returns flags 0x5 (enable + hard
  cap), rate 5000; changed live to 10 % → 1000; 100 % → flags 0 (no cap). EcoQoS accepted by `SetProcessInformation`.
- Job memory limit: 256 MB set and read back; a child allocating 32 MB blocks under a 300 MB limit ended with
  `MEMORY_RC`, "memory limit reached" in stderr, retried once at Light (`ujwalam-pace {"pace":"light","cpu":40}`).
- Job accounting: a CPU loop child adds its processor-seconds to the run's history counters.

QML: `tests/studio-qml-settings.test.mjs` has a new Processing speed test (rows shown, Full not offered, Save sends
`speed`/`gamingSpeed`): run headless against the studio built by the commit hook, 2026-11-30:
`node --test --test-name-pattern="Processing speed|reel opening" tests/studio-qml-settings.test.mjs` → 2 pass, 0 fail.
Commit hook quick CI: 9/9 passed on both commits.

## UNVERIFIED

- Real game smoothness at Very quiet / Balanced (needs a real game while a real clip job runs).
- A real long post-stream job: time estimate accuracy, the room watcher stepping on a busy PC, the leak watch on a
  long ffmpeg run, and how the hard cap and EcoQoS combine on the RTX 4050 laptop.
- Graphics-memory warnings: dormant until a job type records peak graphics memory (not measured per job yet).

## Review fixes (2026-11-30)

`test_speed_stages.py` now 29 tests OK (adds: goEasy migration, threads rewrite, memory-limit detection incl.
0xC0000017, stall scaling, memory retry with Light's 3 threads and the partial output removed, live stop ending a
capped running job); `test_job_pacing.py` 15 OK; Node 40 pass (adds migration + reserve values); lint 0 findings.
EcoQoS: `SetProcessInformation(ProcessPowerThrottling)` exists on Windows 10 1709+, but its effect on frequency and
core choice is strongest on Windows 11 (hybrid/efficient-core scheduling); tested here on Windows 11 only, Windows 10
UNVERIFIED.
