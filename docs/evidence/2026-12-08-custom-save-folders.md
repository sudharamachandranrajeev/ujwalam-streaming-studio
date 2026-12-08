# Evidence: Custom Save Folders in Settings + "Open folder" Everywhere (1.0.13)

## Scope

Implemented custom save folders across studio settings, host/clipper/posting backends, and Creation/Clip QML UI flows:

1. **Settings > Folders expansion & unified folder resolvers** (`services/studio-ui/user-settings.mjs`, `services/studio-ui/server.mjs`, `app/studio/qml/SettingsDialog.qml`)
2. **Backend publisher & host wiring** (`app/host/src/*`, `app/host/lib/config.mjs`, `services/studio-ui/launch.mjs`, `services/studio-ui/record-clips.mjs`, `services/clip/clipper.py`, `services/clip/clip_publish.py`, `services/posting/index.mjs`, `services/posting/repackage-missing.mjs`, `services/studio-ui/storage.mjs`)
3. **Saved path visibility & "Open folder" actions in Creation UI** (`services/studio-ui/beatdrop-review.mjs`, `app/studio/qml/BeatDropWindow.qml`, `app/studio/qml/ClipLibrary.qml`, `app/studio/qml/ClipsFromRecording.qml`)
4. **Tests & verification** (`tests/custom-save-folders.test.mjs`, `tests/beatdrop-review.test.mjs`, `tests/py/test_clip_custom_folders.py`)

## Design Choices

- **Optional folder settings (`user-settings.mjs`)**:
  - Kept `DEFAULTS.folders` as `{ recordings: null, clips: null }` and stripped blank/`null` entries for the 4 new optional folder keys (`replays`, `beatdrop`, `longVideos`, `postPackages`) on write/read so `settings.json` stays compact and backwards-compatible with existing tests/callers.
  - All 6 keys in `FOLDER_KEYS` share the same `folderProblem` validation rules (absolute local path, no UNC prefix, no disallowed Windows characters, length cap, not inside/around forbidden roots like repo/corpus).
  - Centralized active-path resolution via `recordingsFolder`, `replaysFolder`, `clipsFolder`, `beatdropFolder`, `longVideosFolder`, `postPackagesFolder`, `defaultFolders`, and `resolvedFolders`:
    - `replays` defaults to `<active recordings>/replay`.
    - `beatdrop` and `longVideos` default to `<active clips>`.
    - `postPackages` defaults to `<dataDir>/posting/packages`.
- **Safe server routes (`server.mjs`)**:
  - Exposed resolved paths, `configured`, and `defaults` in both `GET /ui/api/folders` and `GET /ui/api/settings` (under `folders`).
  - Added `POST /ui/api/folders/open` (`{ kind }` across `FOLDER_KEYS`), behind session cookie + Origin + CSRF validation. Resolves unsafe paths strictly (refuses non-absolute/UNC/traversal/`unsafe-path` inside repo/install roots), creates missing directories safely or walks up to the nearest valid existing directory via `safeResolveOpenDir`, and launches Explorer with `windowsHide: true` (short-circuiting cleanly as a safe no-op under `UJWALAM_HEADLESS=1`).
  - Added `POST /ui/api/beatdrop/open` (`{ run? }`), and extended `POST /ui/api/posts/open` with empty `{}` support opening `postPackagesFolder(dataDir)` while preserving existing `{ id }` behavior and keeping filesystem paths out of `GET /ui/api/posts`.
- **Replays (`ujwalam-host` + `launch.mjs` + `clip_publish.py` + `storage.mjs`)**:
  - Added optional `--replay-dir <dir>` to `ujwalam-host` (`app/host/src/app.h`, `main.cpp`, `outputs.h`, `outputs.cpp`, `replay.cpp`, `methods.cpp`), defaulting to `<recordings_dir>/replay` when omitted.
  - `launch.mjs` validates `folders.replays`, passes `--replay-dir` via `hostLaunchSpec` only when distinct from `<recordings>/replay`, and preserves explicit `UJWALAM_HOST_REPLAYS` overrides.
  - `clipper.py` (`cmd_live_review`) and `clip_publish.py` (`is_replay_save`, `drop_used_saves`) clean up live saves in either standard `*/replay` directories or custom `folders.replays`. `storage.mjs` scans custom `replaysFolder` cleanly.
- **BeatDrop & Long videos (`record-clips.mjs` + `clipper.py`)**:
  - `clipRunSpec` passes `--publish-beatdrop <dir>` (when `folders.beatdrop` differs from `clipsFolder`) and `--publish-long <dir>` (when `folders.longVideos` differs from `clipsFolder`), omitting both when unset/default so existing CLI contracts remain unchanged.
  - `clipper.py` routes `cmd_beatdrop` through `--publish-beatdrop` (falling back to `--publish`) and `_long_video_steps` (`run`, `long`, `live-review`) through `--publish-long` (falling back to `--publish`).
- **Post packages (`services/posting/*` + `storage.mjs`)**:
  - Wired `postPackagesFolder(dataDir)` into `packageUploads`, `repackageMissing` / `findMissingPackages`, and `storage.mjs` (`postingView` and empty-dir pruning in `clear`), defaulting cleanly to `<dataDir>/posting/packages`.
- **QML UI**:
  - `SettingsDialog.qml`: lists all 6 folders (`Recordings`, `Replays`, `Short clips & Reels`, `BeatDrop videos`, `Long videos / Highlights`, `Post packages & covers`) with **Browse**, **Reset**, and **Open folder** actions, dynamic active defaults in placeholders and muted tooltips/subtitles (`Text.ElideMiddle`), keeping `folderRecordings` / `folderPick*` / `folderDefault*` objectNames intact for probe tests.
  - `BeatDropWindow.qml`: shows elided `savedPath` (from `published.json` if present, else working `.mp4`) or `folder` with full-path `ToolTip`, plus **Open folder** next to `Play H video` / `Play V video`.
  - `ClipLibrary.qml`: displays `Clips folder: <path>` loaded from `GET ui/api/folders` (even when `posting` flag is off), adds header **Open folder** (`kind: "clips"`), shows `sourceName` in row metadata, and adds per-row **Open folder** (`POST ui/api/posts/open { id }`).
  - `ClipsFromRecording.qml`: displays `Recordings folder: <path>` loaded from `GET ui/api/folders` with tooltip and footer **Open folder** (`kind: "recordings"`).

## Files Changed / Added

- Backend & Host:
  - `services/studio-ui/user-settings.mjs`
  - `services/studio-ui/server.mjs`
  - `services/studio-ui/beatdrop-review.mjs`
  - `services/studio-ui/launch.mjs`
  - `services/studio-ui/record-clips.mjs`
  - `services/studio-ui/storage.mjs`
  - `services/posting/index.mjs`
  - `services/posting/repackage-missing.mjs`
  - `services/clip/clipper.py`
  - `services/clip/clip_publish.py`
  - `app/host/lib/config.mjs`
  - `app/host/src/app.h`
  - `app/host/src/main.cpp`
  - `app/host/src/outputs.h`
  - `app/host/src/outputs.cpp`
  - `app/host/src/replay.cpp`
  - `app/host/src/methods.cpp`
- QML UI:
  - `app/studio/qml/SettingsDialog.qml`
  - `app/studio/qml/BeatDropWindow.qml`
  - `app/studio/qml/ClipLibrary.qml`
  - `app/studio/qml/ClipsFromRecording.qml`
- Tests & Documentation:
  - `tests/custom-save-folders.test.mjs` (new)
  - `tests/beatdrop-review.test.mjs` (updated `info()` key check + added `savedPath`/`open()` coverage)
  - `tests/py/test_clip_custom_folders.py` (new)
  - `docs/evidence/2026-12-08-custom-save-folders.md` (this file)

## Verification Results

Observed in this isolated worktree (`UJWALAM_HEADLESS=1`):

1. **New & updated folder tests (Node)**:
   - Command: `$env:UJWALAM_HEADLESS="1"; node --test tests/custom-save-folders.test.mjs tests/beatdrop-review.test.mjs`
   - **PASS**: 23 / 23 tests passed across 4 suites.
2. **Related Node unit/contract/route suites**:
   - Command: `$env:UJWALAM_HEADLESS="1"; node --test tests/custom-save-folders.test.mjs tests/beatdrop-review.test.mjs tests/clip-argv-contract.test.mjs tests/clips-again.test.mjs tests/record-clips.test.mjs tests/studio-ui-server.test.mjs tests/studio-ui-posting.test.mjs tests/studio-launch-d327.test.mjs tests/task-controls-drop.test.mjs tests/task-priority-quality.test.mjs tests/lint.test.mjs tests/user-settings-clip-look.test.mjs tests/user-settings-match-gate.test.mjs tests/user-settings-realism-looks.test.mjs tests/user-settings-reel-hook.test.mjs tests/user-settings-reel-length.test.mjs tests/user-settings-reel-styles.test.mjs tests/user-settings-reel-transition.test.mjs tests/user-settings-slow-motion.test.mjs tests/user-settings-theme.test.mjs tests/studio-qml-settings.test.mjs tests/studio-qml-workspaces.test.mjs tests/studio-qml-creation-menu.test.mjs tests/studio-qml-posts.test.mjs tests/studio-qml-clips.test.mjs`
   - **PASS**: 225 passed, 0 failed, 6 skipped (`qmlcachegen` tests in `tests/clips-again.test.mjs` + 5 headless QML probe suites skipped because Qt / built studio binary are outside this isolated worktree sandbox).
3. **Python tests**:
   - Command: `python -I -m unittest discover -s tests/py -t tests/py -p "test_clip_custom_folders.py" -v`
   - **PASS**: 4 / 4 tests passed.
   - `test_clip_live_review_gate.py`: 7 / 7 passed.
   - `test_clip_settings.py`: 4 / 4 passed.
   - `test_beatdrop_publish.py`: 8 / 8 passed.
   - `test_long_video.py`: 24 / 24 passed.
   - `test_py_shadow_check.py`: 5 / 5 passed.
   - `test_beatdrop_retake.py`: 19 / 19 skipped (system Python 3.14 lacks project `.venv` `numpy`/`PyAV`).
4. **Linter**:
   - Command: `node tools/lint.mjs`
   - 0 findings across all edited and newly created files (only 2 pre-existing `trailing-ws` findings on untracked `docs/plan/2026-12-08-theme-revamp-and-memory-efficiency.md`, left untouched).

## Unverified / Pending Main-Repo Checks

- **Native C++ host build & runtime test (`ujwalam-host --replay-dir`)**: **UNVERIFIED** (MSVC/CMake build not available/executed inside this isolated worktree; inspected all C++ changes including `#include <vector>` and `fs::absolute` error handling).
- **QML bytecode compilation (`qmlcachegen.exe`) & headless QML studio shell probes** (`tests/studio-qml-settings.test.mjs`, `tests/studio-qml-workspaces.test.mjs`, etc.): **UNVERIFIED** (Qt installation & built `studio.exe` live outside the sandboxed worktree).
- **Sandbox-blocked FS/dependency suites** (`tests/studio-ui-alpha.test.mjs` requiring `ajv` from `node_modules/`, `tests/storage-optimiser.test.mjs` scratch dir outside worktree, `tests/studio-storage.test.mjs` `symlinkSync EPERM`, and `linkSync EPERM` on `music-provenance.json` in `tests/posting-uploads.test.mjs`, `tests/posting-packages-kept.test.mjs`, and `test_clip_output_layout.py` `test_music_provenance_goes_to_the_row_and_the_sidecar`, plus cross-process termination tests `test_clip_contain.py` and `test_beatdrop.py`): **UNVERIFIED** in this sandboxed worktree; should be run by the coordinator after applying diff to the main repo.
- **Full `npm run ci` and live stream check**: **UNVERIFIED** (pending main-repo merge/build).
