# Linux port (Arch / Omarchy, D529): Windows regression check and Linux pieces (2026-12-14)

Plan: `docs/plan/2026-12-13-linux-arch-port.md`. Decision: D529. Branch `feat/linux-arch` (worktree), base 2769ca0f.

Result: **Windows: PASS** (build, lint and the affected tests; the few failures are timing checks that fail the same
way on a host without the Linux changes, or pass on a re-run). **Linux: BLOCKED / UNVERIFIED** (no Linux program has
been compiled or run yet; see "Not checked").

## What the branch changes

- Native host and studio: one shim header (`app/host/src/compat_win32.h`; on Windows it is exactly `<windows.h>`),
  the libobs ids per platform (`platform_ids.h`; the Windows values are the ones the host always used), Linux-only
  files (`discovery_linux.cpp`, `stream_keys_linux.cpp`, `crash_linux.cpp`) and `#ifdef _WIN32` / `#ifndef _WIN32`
  blocks elsewhere. A review of the diff found no removed Windows line other than `#include <windows.h>` (now through
  the shim), the literal libobs ids (now `platids::*` with the same values) and three pipe read/write calls moved
  into `write_all` / `read_chunk` helpers with the same Win32 calls (`overlay.cpp`).
- Node: one `process.platform` (or injected `platform`) check per concern where a Windows tool is started
  (credential store, browser open, clipboard, zip unpack, process list, worker Python, exe names, plugin installs).
- Packaging: `packaging/linux/` (PKGBUILD, launcher script, desktop file, `build-package.sh`),
  `tools/package/stage-linux.mjs`; CI job `linux` in `.github/workflows/ci.yml`; README "Linux (Arch / Omarchy)".
- Tests: `tests/linux-platform.test.mjs` (the Linux choices, checked on any OS by passing the platform in).
  `tests/helpers/win-source.mjs`: two source-reading tests (`normal-windows`, `startup-clock`) now read the Windows
  part of `preview.cpp` and `obs_runtime.cpp`; they failed before because the Linux branch of the same function
  comes first in the file.

## Commands and results (Windows 11, Node 26.12.1, `UJWALAM_HEADLESS=1`)

Every test file ran alone (`node --test --test-concurrency=1 <file>`), at BelowNormal priority, while other test
work ran on the same PC.

```
node app/host/tools/build.mjs      (VS Build Tools, CMAKE_BUILD_PARALLEL_LEVEL=2)
  built ...\feat-linux\out\host\build\ujwalam-host.exe     (one warning, C4996 obs_add_data_path, in the Windows code that was already there)
node app/studio/tools/build.mjs
  built ...\feat-linux\out\studio\build\ujwalam-studio.exe (Qt 6.8.3)
node tools/lint.mjs
  lint: 0 finding(s), 45 allow marker(s), in 49.3s
```

| Test file | Pass | Fail | Skip |
|---|---|---|---|
| tests/linux-platform | 9 | 0 | 0 |
| tests/event-core-streamerbot-credential | 15 | 0 | 0 |
| tests/platform-connect | 38 | 0 | 0 |
| tests/plugins-download | 19 | 0 | 1 |
| tests/posting-ai-text | 26 | 0 | 0 |
| tests/posting-youtube-cli | 7 | 0 | 0 |
| tests/posting-e2e | 69 | 0 | 0 |
| tests/downloads | 19 | 0 | 0 |
| tests/downloads-unpack | 17 | 0 | 0 |
| tests/studio-ui-readiness | 52 | 0 | 0 |
| tests/record-clips | 57 | 0 | 0 |
| tests/live-install | 14 | 0 | 0 |
| tests/studio-launch-d327 | 5 | 0 | 0 |
| tests/overlay-root | 1 | 0 | 0 |
| tests/cli-data-dir | 3 | 0 | 0 |
| tests/service-swap-launcher | 4 | 0 | 0 |
| tests/startup-clock (after the helper) | 3 | 0 | 0 |
| tests/normal-windows (after the helper) | 5 | 0 | 0 |
| tests/clip-argv-contract | 3 | 0 | 0 |
| tests/host-watch | 14 | 0 | 0 |
| tests/studio-ui-connect | 14 | 0 | 0 |
| tests/youtube-control | 44 | 0 | 0 |
| tests/ci | 23 | 0 | 1 |
| tests/clean-gameplay | 6 | 0 | 0 |
| tests/d488-performance-options | 20 | 0 | 0 |
| tests/diag-bundle | 4 | 0 | 0 |
| tests/rareui-slice0 | 12 | 0 | 0 |
| tests/realism-look | 11 | 0 | 0 |
| tests/taskbar-id | 2 | 0 | 0 |
| tests/version | 6 | 0 | 0 |
| tests/studio-swap-launcher | 9 | 0 | 0 |
| tests/install-root | 23 | 0 | 0 |
| tests/package-alpha | 23 | 0 | 1 |
| tests/lint | 36 | 0 | 0 |
| tests/studio-crash-capture | 6 | 0 | 0 |
| tests/studio-early-start | 9 | 0 | 0 |
| tests/studio-qml-shell | 5 | 0 | 0 |
| tests/studio-qml-gui-load | 4 | 0 | 0 |
| tests/studio-qml-devices-mixer | 6 | 0 | 0 |
| tests/studio-qml-stream (re-run) | 17 | 0 | 0 |
| app/host/tests/host-structure | 5 | 0 | 0 |
| app/host/tests/host-api | 16 | 0 | 0 |
| app/host/tests/host-log | 3 | 0 | 0 |
| app/host/tests/host-crash-report | 9 | 0 | 0 |
| app/host/tests/host-parent-pipe | 2 | 0 | 0 |
| app/host/tests/host-device-hotplug | 7 | 0 | 0 |
| app/host/tests/host-devices-late | 6 | 0 | 0 |
| app/host/tests/host-browser (runs 2 and 3) | 11 | 0 | 0 |
| app/host/tests/host-screen-capture | 2 | 0 | 1 |
| app/host/tests/host-audio-tools | 27 | 0 | 0 |
| app/host/tests/host-audio-health | 9 | 0 | 0 |
| app/host/tests/host-live-keys | 5 | 0 | 0 |
| app/host/tests/host-preview-headless | 2 | 0 | 0 |
| app/host/tests/host-face | 4 | 0 | 8 |
| app/host/tests/host-stream-preset | 3 | 0 | 0 |
| app/host/tests/host-project (re-run) | 26 | 0 | 0 |
| app/host/tests/host-studio-launch | 6 | 0 | 0 |
| app/host/tests/outputs-plan | 19 | 0 | 0 |

Failures seen, and why they are not from this branch:

- `host-gfx-watch`, "seqlock stress": `torn` was 0 every time (the property); the precondition "the reader ran during
  the writes" failed (3, 38 and 23 new values seen, 100 needed). The host built from feat-theme-packs (no Linux
  changes) failed the same way on the same PC at the same time (7 new values seen). Load on the PC, not this branch.
- `host-browser`, run 1: all 11 tests passed, then the host exited with 0x80000003 inside libcef on shutdown (crash
  report: a CEF thread). Runs 2 and 3 with the same exe passed and exited 0; the feat-theme-packs host passed once.
  The known CEF shutdown breakpoint (`docs/plugins/compat-matrix.md`), intermittent.
- `host-project`, run 1: a recording did not stop within its 6 s wait under load ("outputs are active"); the re-run
  passed 26 of 26.
- `voice-dsp`: one 20 ms (then 6.9 ms) worst block over the 2 ms limit; the averages pass. The bench is built from
  `voice_dsp.h`, which this branch does not touch.
- `studio-qml-stream`, run 1: 10 passed, then 7 probes ended without an exit code (the probe deadline) while the PC
  was at about 70 % CPU from other work. The re-run with the CPU low passed 17 of 17.

## Linux pieces checked on Windows

```
node <scratch>/stage-dry.mjs <worktree> <scratch>/stage-out data/profile.local.json
  [stage-linux] 1.0.23: 1231 files in ...\stage-out\opt-ujwalam (private scan: 1229 text files clean)
```

The staging step of the Arch package (`tools/package/stage-linux.mjs`: import closure, data references, allowlist,
forbidden paths, private-term scan) passes on this tree with two stand-in ELF x86-64 headers in place of the Linux
programs. The staged folder was deleted afterwards.

## Not checked (UNVERIFIED)

- No Linux compile yet: the host and studio were configured (cmake) in the Arch WSL distro `ujwalam-arch` on
  2026-12-13 (obs-studio 33.0.3, qt6-base 6.12.1, gcc 16.2.1, cmake 4.5.1 installed there), but not compiled; the
  resource guard holds native builds while any studio or host test runs on the PC, and another session's studio
  tests were running when this was written.
- The host headless under Xvfb (plan step 3), `makepkg` (step 4), the CI job `linux` (step 5: written, never run).
- Everything on the laptop: XWayland previews, NVENC through the nvidia driver, PipeWire screen capture through the
  portal picker, v4l2 capture cards, the keyring, PRIME offload. The plan's "Risks and checks" list stands.
- The laptop bitrate budget (H 1080p60 9000 kbps, V 1080x1920 30 fps) is in the plan only; no Linux preset exists.
