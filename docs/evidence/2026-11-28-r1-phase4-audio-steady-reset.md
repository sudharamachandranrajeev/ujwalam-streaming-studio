# Release 1.0 phase 4: game-sound restart count resets after steady sound (2026-11-28)

Decision: D452. Plan: `docs/plan/2026-11-28-release-1-0-plan.md`, Phase 4.

## Change

`app/host/src/studio.cpp` `audio_watch_tick`: a device audio source that is "ok" without a break for
`steady_reset_ms` has `recreates` (and the attempt timer) reset. `gave_up` from the per-source limit was already
cleared when the source is ok again. `parked_full()` (max_parked) is unchanged. New host config value
`audioHealth.steadyResetMs` (0..3600000, optional, default 60000; documented in `host_config.h`), copied by the launcher
from `data/audio/health.json` (60000) and shown as `watchdog.steadyResetMs` in `host.status` audioHealth.

## Evidence

| Item | Status | Evidence |
|---|---|---|
| Host compiles | PASS | `npm run build:host` -> `out/host/build/ujwalam-host.exe` (no host run) |
| Launcher copies the value | PASS | `node --test tests/studio-ui-alpha.test.mjs`: 39 pass, 0 fail (incl. optional/bad steadyResetMs) |
| Reset after steady sound; three drops with maxRecreates 1 never give up; parked still counted | WRITTEN, NOT RUN | `app/host/tests/host-audio-health.test.mjs` "steady reset: ..." (needs the GPU host; studio was open) |
| Config range check | WRITTEN, NOT RUN | same file, "steadyResetMs is checked" |

## Still to run with the studio closed

- `node --test app/host/tests/host-audio-health.test.mjs`
- `node --test app/host/tests/host-audio-failsim.test.mjs` (expectations updated for the new watchdog field and log line)
- `npm run ci` (full)
- A real stream with capture-card drops: the game comes back after each drop.
