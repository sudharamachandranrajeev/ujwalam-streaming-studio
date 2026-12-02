# 1.0 Phase 7 — release version form "1.0.0" in every version check, 2026-12-02

Found while preparing 1.0: every version check accepted only `X.Y.Z-alpha.N`, so a 1.0.0 package would have been
refused by Setup, the install script and the studio's update check.

## Change

| File | Change |
|---|---|
| `services/common/version.mjs` (new) | `parseVersion`, `cmpVersion`, `VERSION_SRC`: "X.Y.Z" or "X.Y.Z-alpha.N"; a release ranks after every alpha of the same X.Y.Z (semver pre-release rule); an unreadable version is never newer. |
| `services/studio-ui/setup-update.mjs` | package name patterns built from `VERSION_SRC`; `cmpVersion` from the shared module (still exported). |
| `services/studio-ui/storage.mjs` | `VERSION_RE` accepts release folders (Settings > Storage, old app versions). |
| `tools/package/Install-Ujwalam.ps1` | the four version patterns (pointer files, uninstall, release.json, older folders) accept "X.Y.Z". |
| `app/setup/src/setup.cpp` | `parseVer` reads "X.Y.Z" as a release (N = `kReleaseN`, after every alpha N). |
| `tools/package/build-alpha.mjs` | a build entry may carry `version` ("X.Y.Z") and `changelog` (`CHANGELOG-*.md`); otherwise the alpha form as before. |

### Review fixes (independent review, same day)

| File | Change |
|---|---|
| `tools/package/settings-backup.mjs` | was a blocker: `VERSION_RE` and the backup-name pattern required `-alpha.N`, so an alpha -> 1.0.0 update with a data folder stopped with exit 13, and a rollback/roll-forward could not find or take 1.0.0 backups. Now `parseVersion` checks `--from/--to`; backup names are `(none\|<VERSION_SRC>)-to-(<VERSION_SRC>)`, so listing, finding a snapshot and pruning see release names. |
| `app/studio/src/start_stub.cpp` | was a blocker: `ujwalam-start.exe` (the shortcuts' target) read only `X.Y.Z-alpha.N` from current.txt and exited 3 after a 1.0.0 install. `readPointer` now takes `X.Y.Z` with an optional `-alpha.N`, ASCII digits, 1-6 per part (setup.cpp `parseVer` grammar). |
| `tools/package/Install-Ujwalam.ps1` | (1) a live install (the alpha is open) that has to keep the alpha's root `ujwalam-start.exe` in use and targets a release while current.txt names an alpha now stops with exit 15 before the settings backup and before current.txt changes: "Close Ujwalam, then run Setup again to finish the update"; the new version folder stays and the retry uses it. From a release on (current.txt is a release) a kept start exe reads releases, so live updates go on as before. (2) `-Rollback` uses the newer version's settings helper (and Node) first (`Get-VerKey`), so the roll-forward alpha -> 1.0.0 never runs an alpha helper that does not know release names. (3) version patterns are case-sensitive (`-cmatch`/`-cnotmatch`). (4) the shortcut description says "Ujwalam" for a release, "Ujwalam alpha" for an alpha. |
| `app/setup/src/setup.cpp` | Roll back and Uninstall run the newer of the current/previous version's `Install-Ujwalam.ps1` (an alpha's script refuses `1.0.0` in previous.txt and does not count a `1.0.0` folder as Ujwalam's). |
| `tools/package/single-setup.mjs`, `tools/package/sandbox/sandbox-check.mjs`, `tools/tidy-project.mjs` | setup/package file names matched with `VERSION_SRC`, ordered with `cmpVersion` (single-setup's own compare gave NaN on a release; tidy kept `1.0.0-alpha.N` files as "the newest" because it matched by substring). |
| `tools/package/build-alpha.mjs`, `tools/package/manifest.mjs` | README.txt and the source offer say "alpha" only for an alpha; the package ships the build's own changelog file (`CHANGELOG-1.0.md` for 1.0.0; allowlisted as `CHANGELOG-*.md`). |
| `services/studio-ui/storage.mjs` | header comment names both version folder forms. |
| tests | `tests/package-alpha.test.mjs`: the built `ujwalam-start.exe` runs a `1.0.0` folder from current.txt and refuses 7 malformed forms. `tests/setup-installer.test.mjs`: settings backup with release names (list, find for rollback and roll-forward, prune, refusals); Install-Ujwalam.ps1 alpha -> 1.0.0 with a data folder, rollback, roll-forward, with the alpha's helper replaced by one that always fails (only 1.0.0's may be used), plus the release shortcut description. `tests/live-install.test.mjs`: alpha running -> 1.0.0 stops with 15 and changes no pointer; after closing, the retry finishes; 1.0.0 -> 1.0.1 live goes on. `tests/tidy-project.test.mjs`: 1.0.0 is the newest, `1.0.0-alpha.3` is old. Fake packages carry `services/common/version.mjs` (the helper imports it; real packages ship `services/common`). |

Repo sweep for other alpha-only version checks (app/, tools/, services/, `*.cmd`, `*.ps1`, `*.cpp`, `*.h`, `*.qml`, `*.mjs`; node_modules, legacy/, out/, _vendor, .claude/worktrees skipped): every reader of current.txt / previous.txt (setup.cpp, start_stub.cpp, Install-Ujwalam.ps1, sandbox/in-sandbox.ps1, Ujwalam.cmd, setup-update.mjs, storage.mjs), every `Ujwalam-Setup-*` / `ujwalam-*-win64` name pattern, every version compare. Ujwalam.cmd and in-sandbox.ps1 take current.txt as it is (no alpha check). Left as is: the shortcut file names "Ujwalam (alpha).lnk" (taskbar pins and uninstall find them by name; renaming is a separate change), `run-installed.mjs --alpha` (a studio mode flag, not a version).

Second review fixes (2026-12-02):

| Where | What |
|---|---|
| `app/setup/src/setup.cpp` doRollback | Runs the newer version's Install-Ujwalam.ps1. When it is missing and that version is a release while the other is an alpha (whose script cannot read "1.0.0"), Setup stops with exit 27 and plain words ("Repair 1.0.0 first … Nothing was changed"); the older script is used only when it can read both versions. |
| `app/setup/src/setup.cpp` doUninstall | When the newer (release) version's script is missing and an alpha's removes Ujwalam, Setup says that the release folder may be left behind and must be deleted by hand. |
| `tools/package/Install-Ujwalam.ps1` | The start exe is copied first, and the exit 15 stop comes right after it, before Ujwalam.cmd, the icon or Setup.exe are replaced; the message says what stays and leaves out the version when current.txt is missing. Uninstall removes a version-named folder only when it holds `release.json` and `Install-Ujwalam.ps1` or `SHA256SUMS.txt`; any other is named and left. Every version pattern caps each number at 1-6 digits (as version.mjs, setup.cpp and start_stub.cpp). |
| `tools/package/build-alpha.mjs` | An alpha build checks `base` (X.Y.Z, 1-6 digits each), `channel` "alpha" and N (at most 6 digits). |
| `tools/tidy-project.mjs` | The unpacked `ujwalam-<v>-win64` folders in out/dist count again (old ones are tidied, the newest kept). |
| `services/studio-ui/setup-update.mjs` | Plain message for exit 15 in the studio's update result. |
| tests | `tests/setup-installer.test.mjs`: new Ujwalam-Setup.exe --quiet end-to-end test with the alpha package carrying the alpha's own Install-Ujwalam.ps1 and settings-backup.mjs from `3888eba5~1` (`git cat-file --filters`): alpha -> 1.0.0, rollback, roll forward, rollback refused (27) while 1.0.0's script is missing, uninstall (a "9.9.9" non-build folder stays, named), then again alpha -> 1.0.0 and uninstall with 1.0.0's script missing (the alpha's script runs, Setup's warning is shown, the 1.0.0 folder is left as it says). The Install-Ujwalam.ps1 release test gives the installed alpha a failing `runtime\node\node.exe` (where.exe) and 1.0.0 a working one, so both rollback directions pass only with the newer version's Node first; its roll-forward comment no longer claims the alpha's own script. `tests/live-install.test.mjs`: the exit 15 stop leaves the root's Ujwalam.cmd untouched and names the alpha. `tests/version.test.mjs`: the 1-6 digit cap in every ps1 pattern, and build-alpha's base check. `tests/tidy-project.test.mjs`: unpacked folders. |

Third review fixes (2026-12-02):

| Where | What |
|---|---|
| `tools/package/Install-Ujwalam.ps1` | was a dead end: the exit 15 stop came before the root `Ujwalam-Setup.exe` was replaced, so the Start menu "Ujwalam setup" kept the alpha's Setup, which cannot see a release package. Now the start exe and Ujwalam-Setup.exe (soft, as before) are copied before the stop; Ujwalam.cmd and the icon after it. The exit 15 text names the Setup to run: `<update folder>\Ujwalam-Setup-<version>.exe` when Setup passed that folder and the file is there, else the root Ujwalam-Setup.exe with its Start menu name when it is this version's, else "the Setup of <version>". |
| `services/studio-ui/setup-update.mjs` | The exit 15 message names the Setup the studio ran (for the second run). |
| `app/setup/src/setup.cpp` doUninstall | current.txt names a version but no version's Install-Ujwalam.ps1 is left: exit 27 "Repair <v> first … Nothing was removed" instead of 24 "No Ujwalam install was found". |
| `app/setup/src/setup.cpp` doRollback, doUninstall | An alpha's script counts as reading releases when it has `function Test-Release(` (alphas built from 3888eba5 on): the rollback goes ahead with it, and the uninstall shows no "may leave the folder" warning. |
| `tools/tidy-project.mjs` | "Newest" counts from .exe / .zip names only; anything at or above it is kept, so a stray newer unpacked folder can no longer make the last complete release old. |
| tests | `tests/setup-installer.test.mjs` (Setup.exe e2e): packages carry their own Ujwalam-Setup.exe (the alpha a stand-in, 1.0.0 the real build); with the alpha "open", `--update --next-start` stops with 15, the root Setup is already 1.0.0's and is named; after closing, that root Setup (`--update`, no package, finds the build folder) finishes. current.txt naming 1.0.0 with no installer left gives 27. An alpha with the current installer (`0.1.0-alpha.9`): with 1.0.0's installer missing, the rollback goes ahead and the uninstall leaves nothing and warns of nothing. The studio route test checks the exit 15 text. `tests/live-install.test.mjs`: the root Setup is replaced before the stop and named (root path with its Start menu name; with -UpdateFolder, the Ujwalam-Setup-1.0.0.exe there). `tests/tidy-project.test.mjs`: a stray `ujwalam-1.0.1-win64` folder; 1.0.0 stays the newest. |

## Evidence

Third review fixes (2026-12-02, after `node tools/live-check.mjs`: off air):

- `npm run build:setup`: `ujwalam-setup.exe` built.
- `node --test tests/setup-installer.test.mjs tests/version.test.mjs tests/tidy-project.test.mjs`: tests 24, pass 24, fail 0 (the Setup.exe e2e ran, 11.3 s).
- `node --test tests/package-alpha.test.mjs tests/studio-storage.test.mjs tests/live-install.test.mjs tests/live-install-launcher.test.mjs tests/taskbar-id.test.mjs`: tests 47, pass 46, fail 0, skipped 1 (the full package build).
- `node --test tests/sandbox-check.test.mjs tests/live-test-kit.test.mjs tests/service-swap-launcher.test.mjs tests/studio-ui-alpha.test.mjs`: tests 61, pass 61, fail 0.
- `node tools/lint.mjs`: 0 findings.

Second review fixes (2026-12-02, after `node tools/live-check.mjs`: off air; studio closed):

- `npm run build:setup`: `ujwalam-setup.exe` built.
- `node --test tests/setup-installer.test.mjs tests/version.test.mjs tests/tidy-project.test.mjs`: tests 24, pass 24, fail 0 (the new Setup.exe end-to-end test ran, 6.4 s).
- `node --test tests/package-alpha.test.mjs tests/studio-storage.test.mjs tests/live-install.test.mjs tests/live-install-launcher.test.mjs tests/taskbar-id.test.mjs`: tests 47, pass 46, fail 0, skipped 1 (the full package build).
- `node --test tests/sandbox-check.test.mjs tests/live-test-kit.test.mjs tests/service-swap-launcher.test.mjs tests/studio-ui-alpha.test.mjs`: tests 61, pass 61, fail 0.
- `node tools/lint.mjs`: 0 findings.

Review fixes (2026-12-02, after `node tools/live-check.mjs`: off air):

- `npm run build:studio`: `ujwalam-start.exe` rebuilt (start_stub.cpp compiled and linked; the installed studio runs from %LOCALAPPDATA%, the build folder was free).
- `npm run build:setup`: `ujwalam-setup.exe` built (setup.cpp compiles).
- `node --test tests/version.test.mjs tests/setup-installer.test.mjs tests/tidy-project.test.mjs`: tests 23, pass 23, fail 0.
- `node --test tests/package-alpha.test.mjs tests/studio-storage.test.mjs tests/live-install.test.mjs tests/live-install-launcher.test.mjs tests/taskbar-id.test.mjs`: tests 47, pass 46, fail 0, skipped 1 (the full package build, needs `UJWALAM_PACKAGE_E2E=1`).
- `node --test tests/sandbox-check.test.mjs tests/live-test-kit.test.mjs tests/service-swap-launcher.test.mjs tests/studio-ui-alpha.test.mjs`: tests 61, pass 61, fail 0.
- `node tools/lint.mjs`: 0 findings.
- Full `npm run ci`: not run; it refuses its GPU steps while the installed studio runs (it was open, off air).

Before the review fixes:

- `node --test tests/version.test.mjs`: 6 pass, 0 fail (parse, order, the studio update picks Ujwalam-Setup-1.0.0.exe over
  alpha.56, storage folders, build entry with a release version and refusals, the PowerShell patterns and the C++
  branch).
- `node --test tests/setup-installer.test.mjs tests/studio-storage.test.mjs tests/package-alpha.test.mjs`: tests 43,
  pass 42, fail 0, skipped 1.
- `npm run build:setup`: `ujwalam-setup.exe` built (setup.cpp compiles).

## Known limits

- An installed alpha (alpha.56 and older) still runs its own old update check, which does not list
  `Ujwalam-Setup-1.0.0.exe`. 1.0.0 is installed by running its Setup.exe once by hand (no in-between alpha, user's rule
  2026-11-28). From 1.0.0 on, in-app updates work again.
- UNVERIFIED until the release run: a sandbox install of the real 1.0.0 Setup.exe over an alpha.56 install.
- UNVERIFIED: the real Setup.exe window while alpha.56 is open (Setup's own hand-over path included): the tests run
  Install-Ujwalam.ps1 directly with a stand-in running program; the plain-words stop (exit 15) is shown by Setup as
  "Stopped: see the lines below (code 15)" with the installer's lines.
- Leading zeros ("01.0.0") are accepted by every pattern, as before (pre-existing; no build uses them).
- UNVERIFIED: Setup's window (not --quiet) for the exit 27 refusal and the uninstall warning; the --quiet text is
  tested.
- The alpha.56 studio's own update button runs its old code (no exit 15 message, old update check); the alpha -> 1.0.0
  step is Ujwalam-Setup-1.0.0.exe run by hand. If the alpha is open then, the stop names the file to run again.
  UNVERIFIED with the real alpha.56 install and a real single-file 1.0.0 Setup (the tests use a zip package and
  stand-in programs).
- The new Setup.exe test skips itself in a clone without the commit `3888eba5~1` (shallow history).
- The shortcut files keep the name "Ujwalam (alpha)" in 1.0.0 (only their description changed).
- When the 1.0.0 build entry is added, `tests/package-alpha.test.mjs` lines 151 and 613 (current version is an alpha;
  the alpha.35 zip pattern matches it) must be updated in the same commit.
