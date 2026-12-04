# 2026-12-04: Inno Setup installer (1.0.2): PASS (clean-PC Sandbox, 10 of 10 scenarios, after the review fixes)

Result: **PASS** for the installer on a clean Windows (Windows Sandbox, networking off), run on the exact official
`out\dist\Ujwalam-Setup-1.0.2.exe`. Full CI: see "CI" below.

## What changed

- `tools/package/ujwalam.iss` (Inno Setup 6.7.4, vendored in the gitignored `.vendor\innosetup`): a normal per-user
  Windows installer. No admin rights; the user picks the folder (default `%LOCALAPPDATA%\Programs\Ujwalam`); entry in
  **Settings > Apps** with an uninstaller; Start menu **Ujwalam** and **Ujwalam (practice)**, optional desktop shortcut.
- Install layout: `<folder>\<version>\` (programs), `<folder>\data\` (settings), `current.txt`/`previous.txt`,
  `ujwalam-start.exe`, `Ujwalam.cmd`, `unins000.exe`.
- Data folder rule (Node `services/common/install-root.mjs`, Python `services/clip/install_root.py`, C++
  `app/common/install_root.h`, the same rule in all three): `UJWALAM_DATA_ROOT`, else `<install folder>\data` when the
  version folder's parent holds `current.txt`, else the old `%LOCALAPPDATA%\Ujwalam\data`.
- "Copy my settings from the old install" page: copies the 1.0.1 `data` folder (read only) into the new folder and
  re-points `ujwalam.json` (`tools/package/inno-post.mjs`).
- The studio's **Update available** runs the Inno setup detached with `/SILENT /SUPPRESSMSGBOXES /NORESTART
  /CLOSEAPPLICATIONS /STARTAFTER /NOCOPY /DIR=<folder>` (`services/studio-ui/setup-update.mjs`).
- Old 1.0.1 updater guard: started with `--update` or `--install-root` (the way the 1.0.1 studio's **Update available**
  starts a setup), the new setup stops at once with exit 15 and changes nothing. The 1.0.1 studio then shows its own
  code-15 message: "Ujwalam is open, so its start program could not be updated for this version. Close Ujwalam, then
  run Ujwalam-Setup-1.0.2.exe to finish the update. Nothing you use was changed." That is a safe outcome: the 1.0.1
  install keeps working and the user runs the new setup by hand once.

## Build

```
node tools/live-check.mjs                       # live-check: off air
$env:TEMP = $env:TMP = 'C:\AI\Claude\_data\Ujwalam\scratch\tmp'
node tools/package/build-alpha.mjs --force --keep-staging        (BelowNormal priority)
node tools/package/inno-setup.mjs --stage <kept staging> --version 1.0.2+1 --version-dir 1.0.2 --num-version 1.0.2.1 --out-dir C:\AI\Claude\_data\Ujwalam\scratch\innotest --name Ujwalam-Setup-1.0.2+1-test
```

```
[package] zip ujwalam-1.0.2-win64.zip: 475.1 MiB, 5558 files, 1128.3 MiB unpacked, sha256 8b1d8e5205255fbed182def6f32ac0c46bbe3c6aa5a432409c0481a1863dcdc5
[package] wrote ...\out\dist\Ujwalam-Setup-1.0.2.exe (409.1 MiB, sha256 ea19548e6acb4602f61531dad561babd3144c3a068c70bfbdad6127be5327ca3, 48 s)
[inno] ...\scratch\innotest\Ujwalam-Setup-1.0.2+1-test.exe: sha256 26b7cdc85142e1497be89dc56f8d5627d1801191a71b6c1c526382e42f9a58a9 (28 s)
```

Official installer (rebuilt after the review fixes): 428,990,665 bytes, sha256
`ea19548e6acb4602f61531dad561babd3144c3a068c70bfbdad6127be5327ca3`. The build also writes `out\dist\ujwalam-build.json`
(the build-folder marker, review M2), naming each installer there and its sha256.
The "+1" exe is a test build only (same files, version `1.0.2+1`), used to test an update over a running install; it
is not shipped.

## Clean-PC test (Windows Sandbox)

```
node tools/package/sandbox/inno-check.mjs --new out\dist\Ujwalam-Setup-1.0.2.exe --plus1 <scratch>\innotest\Ujwalam-Setup-1.0.2+1-test.exe --old out\dist\Ujwalam-Setup-1.0.1.exe --timeout-min 45
```

The three setups are hard-linked into the Sandbox's read-only folder, with a `ujwalam-build.json` naming the 1.0.2
setup. Hashes taken after the run: `EA19548E...5327CA3` (1.0.2, the same as `out\dist`), `26B7CDC8...2F9A58A9` (+1),
`01DD0677...F5575A` (1.0.1). Before the run: no Sandbox process, `hcsdiag list` showed only the saved template.

```
[inno-sandbox] PASS a-install (51.1 s)
[inno-sandbox] PASS e-outside-writes (1.5 s)
[inno-sandbox] PASS a-first-start (37.9 s)
[inno-sandbox] PASS d1-uninstall-keep (8.1 s)
[inno-sandbox] PASS b-old-install (23.4 s)
[inno-sandbox] PASS f-old-updater-args (12.3 s)
[inno-sandbox] PASS b-wizard-copy-settings (151.2 s)
[inno-sandbox] PASS g-studio-update (132.3 s)
[inno-sandbox] PASS c-upgrade-running (147.7 s)
[inno-sandbox] PASS d2-uninstall-delete (15.5 s)
[inno-sandbox] all scenarios passed in 10.4 min; ...\scratch\sandbox-inno-2026-12-04T13-54-20\results.json
```

Checks per scenario (all true):

| Scenario | What it does | Checks |
|---|---|---|
| a-install | silent install into `C:\Test Folder\Ujwalam` (a space in the path) | exit0, current, versionFolder, startExe, uninstaller, shortcuts, keyLocation (`C:\Test Folder\Ujwalam\`), keyVersion (1.0.2), updateFolder, noOldRoot, noDefaultRoot |
| e-outside-writes | file and registry snapshot before and after a | 0 Ujwalam files outside the folder; only the 3 shortcuts and the uninstall key (23 lines) added; 9 other files and 1467 registry lines changed, all Windows caches (Start menu tile cache, icon cache, search index, `ntuser.dat.LOG1`) |
| a-first-start | start from the desktop shortcut | ui, host ("libobs host started (devices ALLOWED), previews H and V"), dataInChosenFolder, profileMade, noOldRoot |
| d1-uninstall-keep | uninstall, keep settings (default) | exit0, keyGone, shortcutsGone, onlyDataLeft, markerKept, nothingLeftOutside |
| b-old-install | old 1.0.1 setup `--install --quiet` into `%LOCALAPPDATA%\Ujwalam`, marker files, hash of all 5564 files | exit0, current 1.0.1, oldSetupShortcut |
| f-old-updater-args | the new setup started the way the 1.0.1 **Update available** starts it (hidden, `--update --quiet --next-start --install-root`) | exitedQuickly, exit15, noKey, noDefaultRoot, oldUnchanged |
| b-wizard-copy-settings | the wizard driven by keyboard only, screenshots of every page, into `C:\Ujwalam B`, copy ticked, **Finish** with "Start Ujwalam" | wizardClickedThrough, current, markerCopied, profileCopied, profileRepointed, noOldPathInConfig, ui, host, keyLocation, oldUnchanged (same sha256 and file count), oldStill101 |
| g-studio-update | Ujwalam open; the installed build's own `node.exe` (inside the install folder) runs the installed `setup-update.mjs` and sends the studio's POST (`tools/package/sandbox/studio-update-sim.mjs`), with the +1 setup as `C:\upd\Ujwalam-Setup-1.0.3.exe` + `.sha256`. The setup is that node's detached child; the node stays until the studio window is gone, like the studio's server | wasRunning, accepted (202), setupStarted, setupSucceeded ("Installation process succeeded." in the Inno log), keyVersion (1.0.2+1), sameFolder, markerGKept, markerBKept, oldProcessesClosed, simServerEnded, startedAgain |
| c-upgrade-running | Ujwalam open; the +1 setup with the studio's arguments | wasRunning, exit0, keyVersion (1.0.2+1), sameFolder, markerCKept, markerBKept, oneVersionFolder, oldProcessesClosed, startedAgain |
| d2-uninstall-delete | uninstall with `/DELETEDATA` | exit0, folderGone, keyGone, shortcutsGone, oldUnchanged, oldShortcutKept |

### Wizard pages and buttons (from the screenshots, `b-1` to `b-6`)

1. **Welcome to the Ujwalam Setup Wizard**: "This installs Ujwalam 1.0.2 on your computer." Buttons **Next**, **Cancel**.
2. **Select Destination Location**: "Ujwalam and its settings will be kept in this folder. Pick an empty folder or a
   new one." **Browse...**, **Back**, **Next**, **Cancel**. Shows "At least 1.11 GB of free disk space is required."
3. **Your settings from the old install**: checkbox "Copy my settings from the old install" (ticked). **Back**,
   **Next**, **Cancel**.
4. **Select Additional Tasks**: "Put a Ujwalam shortcut on the desktop" (ticked). **Back**, **Next**, **Cancel**.
5. **Ready to Install**: **Back**, **Install**, **Cancel**.
6. **Completing the Ujwalam Setup Wizard**: "Start Ujwalam" (ticked), **Finish**.

`docs/how-to.md` section 0 now uses these names.

## Problems found and fixed on the way

- Sandbox run 2 never started (no output at all). Cause: run 1's Sandbox had been force-stopped, and its VM was still
  "Running" (`hcsdiag list`: `WindowsSandbox` Running; Hyper-V log "Terminate compute system, result 0xC0370103").
  A new Sandbox started next to it never boots. Fix: `inno-check.mjs` now refuses to start while
  `WindowsSandboxRemoteSession`, `WindowsSandboxServer` or `vmmemWindowsSandbox` runs.
- Harness bugs (test code, not the installer): `.Count` on an empty result under StrictMode; `ExitCode` empty from
  `Start-Process -PassThru` unless the process handle is read first; c and d2 were skipped when one b check failed.
- b first failed on `ui`: the studio refused to start ("alpha project failed: profile is missing placeholder key(s)")
  because the harness had planted a fake `profile.local.json` (`{"marker":"b"}`) in the old install. A real old
  install has a full profile; the harness now plants the profile that a first start made in scenario a. The harness
  now keeps the launcher, studio and host logs of every start (`logs-1` to `logs-4`).

## Review fixes (independent review of 2fc93369, a7aa1a53, 9c15301f)

- **M1, the installer could kill itself.** The forced stop (after 30 s) used `taskkill /F /T` (whole process tree). A
  studio-started update is a child of the studio's `node.exe` inside the install folder, so `/T` from that node could
  reach Setup. Now each listed process is stopped by its own id (`taskkill /F /PID`, no `/T`), and the list
  (`ProcessesUnder`, WMI) never holds Setup itself or its parent chain (a parent counts only when it started before its
  child, so a reused process id is not skipped). This also covers LOW 8 (a setup exe inside the install folder).
  Covered by the new Sandbox scenario g. Unit test: `.iss` has no `/T`, has `GetCurrentProcessId`.
- **M2, Downloads as an update folder.** `inno-post.mjs` set `updateFolder` to whatever folder Setup ran from, so a
  `Ujwalam-Setup-<higher>.exe` + `.sha256` dropped into Downloads would be offered for one-click install. Now Setup
  passes its own path (`--setup {srcexe}`) and `updateFolder` is set only when that folder holds `ujwalam-build.json`
  (written by `inno-setup.mjs` next to the official exe) naming that exact file and its sha256; otherwise it stays as
  it was. The studio's own sha256 check is unchanged. Unit tests: no marker, another hash, another name, setup outside
  the folder, no `--setup`: refused; the real marker: set.
- **M3, move target.** The move goes to `C:\AI\Claude\_data\Ujwalam\install` (not `out\install`: `out` is build
  output). `docs/how-to.md` has the steps. `tools/tidy-project.mjs` refuses `out\install` and anything under it
  ('protected'; test added).
- **LOW 1.** The old root `%LOCALAPPDATA%\Ujwalam` (and any folder inside it) is always refused as the target, with or
  without data. A folder that holds `current.txt` is refused unless it is an Inno install of ours (`unins000.exe`
  there, or our uninstall key's `InstallLocation` points there).
- **LOW 2.** When Windows' process list cannot be read (`'?'`), Setup stops with "Setup cannot tell whether ... is
  open ... Nothing was changed." instead of going on.
- **LOW 3.** `install-root.mjs` reads `InstallLocation` through PowerShell `Get-ItemProperty` with UTF-8 output
  (hidden window) instead of `reg.exe` (console code page). Unit test: a path with letters outside the code page
  (`C:\Müller Ščř 日本\Ujwalam`) survives the same PowerShell call and parse; a missing key gives null. The real key
  is never read in tests.
- **LOW 4.** Its text was not in the fix list this session had, so it is not identified here. UNVERIFIED.
- **LOW 5.** `README.md` (Get started, Updating, developer table) and `PRIVACY.md` now say the data lives in
  `<install folder>\data`, older installs in `%LOCALAPPDATA%\Ujwalam\data`.
- **LOW 7.** The uninstall's "delete settings" and the old-version cleanup use `DeleteTreeNoLinks` instead of
  `DelTree`: a junction or symlink inside is removed as a link, never followed out of the folder.

Risk kept: Setup now leaves its parent chain running. If the studio's server process (the parent) did not exit when
the studio closes, its files would stay locked. In scenarios g and c every process under the folder exited when the
studio window closed, and the update succeeded.

## Moving the laptop install (for the user, once)

Not done by any agent. Steps (button names from the Sandbox screenshots):

1. Stop any stream and recording, then close Ujwalam.
2. Run `C:\AI\Claude\Ujwalam\out\dist\Ujwalam-Setup-1.0.2.exe`. On **Welcome to the Ujwalam Setup Wizard** click
   **Next**.
3. On **Select Destination Location** type `C:\AI\Claude\_data\Ujwalam\install`, click **Next**.
4. On **Your settings from the old install** leave **Copy my settings from the old install** ticked, click **Next**.
5. On **Select Additional Tasks** choose the desktop shortcut, click **Next**.
6. On **Ready to Install** click **Install**.
7. On **Completing the Ujwalam Setup Wizard** leave **Start Ujwalam** ticked, click **Finish**.
8. Check scenes, settings and outputs. Then remove the old install: Start menu **Ujwalam setup (update, repair,
   uninstall)** > **Uninstall**.
## CI

Run with live-check off air, no installed studio process (checked by path), BelowNormal priority, TEMP/TMP in the
scratch folder.

```
npm run ci
```

First run (12:07-12:51): 15/17. `lint` failed (`in-sandbox-inno.ps1`: LF line endings, the file must be CRLF; fixed).
`test` failed 1 of 3537 in "other files" (studio files: 540 tests, 538 pass, 0 fail): `tests/live-install.test.mjs`
"1.0 plan Phase 7: alpha -> 1.0.0 while the alpha runs ...". That test covers `Install-Ujwalam.ps1`, which this
change does not touch; run alone it passed (`node --test tests/live-install.test.mjs`: 14 of 14), so it was a
timing failure under load.

Second run (12:51-13:35):

```
build              PASS  1.6s
lint               PASS  12.7s
build-host         PASS  2.2s
build-studio       PASS  2.1s
build-setup        PASS  2.0s
bench              PASS  116.8s
test               PASS  1887.8s
test-py            PASS  115.2s
test-ocr           PASS  11.3s
validate-registry  PASS  0.5s
validate-outputs   PASS  0.4s
validate-games     PASS  0.5s
private-scan       PASS  4.5s
legacy-verify      PASS  0.4s
test-host          PASS  527.6s
test-capture       PASS  69.8s
stray-mocks        PASS  0.3s

ci: 17/17 passed in 2622.9s
ci: full pass stamped for tree cfc0b37e38a8 (a push of a commit with this content is allowed)
```

The evidence file was finished after that run; the code is the same.

After the review fixes (14:06-14:50), same conditions:

```
build PASS, lint PASS, build-host PASS, build-studio PASS, build-setup PASS,
bench FAIL (registry-validate-wall.wall_ms: 140.07 -> 169.50 ms, 21.0 % worse, limit 10 %),
test PASS (1888.6 s), test-py PASS, test-ocr PASS, validate-registry PASS, validate-outputs PASS, validate-games PASS,
private-scan PASS, legacy-verify PASS, test-host PASS (527.7 s), test-capture PASS, stray-mocks PASS
ci: 16/17 passed in 2628.8s
```

The review fixes do not touch the registry or its validator. `npm run bench` alone right after: registry-validate-wall
150.34 ms, `bench: PASS`. So it was timing noise under load; the baseline was not changed. No full-pass stamp for this
tree: a push needs one more full `npm run ci`.

## Not checked (UNVERIFIED)

- SmartScreen: the setup is not code-signed. On a real PC Windows may show "Windows protected your PC" (**More info** >
  **Run anyway**). The Sandbox does not show SmartScreen for local files. UNVERIFIED.
- The real 1.0.1 studio clicking **Update available** for 1.0.2: the arguments it uses were replayed in scenario f
  (exit 15, nothing changed); the studio's own message after exit 15 was read from the 1.0.1 source, not seen on
  screen. UNVERIFIED on screen.
- Update across two real versions (1.0.2 to a later 1.0.3: `previous.txt` and two version folders): covered by unit
  tests of `inno-post.mjs` only; scenario c used the same version folder (`1.0.2+1` installs into `1.0.2`).
  UNVERIFIED in the Sandbox.
- With the GPU (Sandbox has `vGPU` off): the first start ran on the software path only.
- Moving the user's own install (laptop) to `C:\AI\Claude\_data\Ujwalam\install`: not done here; it needs the user's go.
- Scenario g runs the studio's own update code from a stand-in server (`studio-update-sim.mjs`), not the real studio
  server clicking **Update available** on screen. UNVERIFIED with the real button.
- LOW 2 (process list unreadable) and LOW 7 (a junction inside `data` at uninstall) are checked in the script text
  only; no Sandbox scenario makes WMI fail or plants a junction. UNVERIFIED at run time.
- LOW 1 refusals (old root, a foreign folder with `current.txt`) are checked in the script text only. UNVERIFIED in the
  wizard.
- LOW 4: not identified (its text was not passed on). UNVERIFIED.

## LOW 4 confirmed on the real move and fixed (2026-12-04)

After the user's move (44200.6 MiB, 8375 files copied), two live files in the new data folder still named the old
folder: `core\posting\ledger.json` (378 entries: 263 uploaded, 115 approved and waiting) and `core\clips\status.json`
(one failed run). Posting loads `post.json` and the video from each entry's absolute `dir`, so deleting the old
folder would have dropped the 115 waiting posts. Fix: `repointDataFiles` in `tools/package/inno-post.mjs` rewrites
every .json in the new data folder (backups excepted) that names the old data folder; `repointConfig` now walks
nested objects and arrays. Tests: `tests/install-root.test.mjs` 15/15. The user's own copy is not changed yet: that
waits on the user's yes (studio closed, ledger backed up first).

## Bare start left devices off (user report 2026-12-04, 1.0.2)

User: no game capture or camera layer. Launcher logs in the new data folder: the 15:19 start (wizard **Start Ujwalam**,`n`--live --allow-devices`) had devices ALLOWED; the 20:09 and 20:12 starts ran `ujwalam-start.exe` with no arguments,
so the host loaded without win-dshow and 14 layers were "not built: capture devices are disabled". Which shortcut or
pin started it is UNVERIFIED (reading the user's shortcuts is outside C:\AI). Fix: `app/studio/src/start_stub.cpp`
uses the main shortcut's `--live --allow-devices` when it gets no arguments (relaunch args the same). Checked with a
stand-in run-installed.mjs in `scratch\2026-12-04-start-args`: no arguments -> `["--live","--allow-devices"]`;
`--mock --no-open` passed unchanged. Reaches the user's install only with the next setup.

## D481: one install folder, updated in place (1.0.4, 2026-12-04)

Status: built and unit-tested; the clean-PC Sandbox run is NOT done yet (the user's studio was running).

Commits: c99be021 (resolvers, marker, start stub, Ujwalam.cmd), b649ba88 (installer + after-install step), acbfddfa
(studio Storage and Update available), 832335fa (Sandbox harness), d6269375 (release 1.0.4, docs, D481).

Layout: `<root>\program\` (the build), `<root>\data\`, `<root>\ujwalam-install.json` (marker), `ujwalam-start.exe`,
`Ujwalam.cmd`, `ujwalam.ico`, `unins000.*`, `install.log`. The build carries its own `data\` (models, overlays), so it
cannot sit directly in the root: it goes in `program\` (deviation from "program files in the root", on purpose).

Stale files: Setup renames `program\` to `.setup-old-program` before copying (the explicit list of names Setup owns
is in the `.iss` header and `[UninstallDelete]`; no wildcard over the root, never `data\`), then deletes the old copy
with `DeleteTreeNoLinks`. On a failed or cancelled install `DeinitializeSetup` puts the old copy back.

Targeted tests (BelowNormal, `UJWALAM_HEADLESS=1`, TEMP under scratch; the full CI was not run, studio open):

| Test | Result |
|---|---|
| `node --test tests/install-root.test.mjs` | 19/19 pass |
| `python -m unittest tests.py.test_install_root` | 7 OK |
| `node --test tests/studio-storage.test.mjs` | 9/9 pass |
| `node --test tests/setup-installer.test.mjs` | 16/16 pass |
| `node --test tests/sandbox-check.test.mjs` | 3/3 pass |
| `node --test tests/package-alpha.test.mjs` | 21/21 pass |
| ISCC compile of `tools/package/ujwalam.iss` | OK |
| `in-sandbox-inno.ps1` PowerShell parser | 0 errors |
| Commit hook quick checks (each commit) | 9/9 pass |

Build: `node tools/package/build-alpha.mjs --force --keep-staging` (BelowNormal, off air), exit 0:
`out\dist\Ujwalam-Setup-1.0.4.exe`, 429038998 bytes, sha256
`5c52ebdd2896a80b1d84fdb795e7706fe620483028094ce2d3f3534ddd8432bb` (built from d6269375; the only uncommitted files
were two unrelated tool files, `.claude/hooks/keep-going.mjs` and `.gitignore`). Replaced by the build after the
review fixes (below).

Next check (not run): `node tools/package/sandbox/inno-check.mjs --new out\dist\Ujwalam-Setup-1.0.4.exe --plus1 <a
1.0.4+1 test build> --prev out\dist\Ujwalam-Setup-1.0.3.exe --old <the 1.0.1 setup>`: 12 scenarios (a, e, a-first-start,
d1, r, m, b, f, b-wizard, g, c, d2).

UNVERIFIED:
- Every Sandbox scenario: fresh install, migration of a 1.0.3 root, in-place update with a planted stale file,
  studio-started update, uninstall keeping data, settings copy from the old install.
- The rename of `program\` during a studio-started update: the studio's server node runs from `program\` and is skipped
  by the close step (M1); Setup retries the rename for 60 s while it exits.
- Antivirus or indexer handles on `program\` files during the rename (the retries should cover a short hold).
- Going back with a 1.0.3 or older setup: by reading its code it refuses the folder and changes nothing.

### Review fixes (independent Opus review of the 1.0.4 commits, 2026-12-04)

The review found no data-loss path. Fixed in 63273e41:

- HIGH (Setup could never rename `program\` in a studio-started update): the studio's server runs with `program\` as
  its working folder, and Setup inherited it. `setup-update.mjs` now starts Setup in the setup's own folder; Setup
  also moves its own working folder to its temp folder before the rename (`SetCurrentDir`); `ujwalam-start.exe` sets
  its working folder to the install root. Sandbox scenario g now starts its stand-in server with
  `-WorkingDirectory "$RootB\program"`. Test: `tests/setup-installer.test.mjs` (spawn `cwd` = the setup's folder).
- MEDIUM (a half-deleted 1.0.3 folder): `inno-post.mjs` renames each version folder to `.setup-old-<version>` first
  (retried 15 x 1 s while in use; still in use = kept whole, still a version folder), then deletes it. Leftovers
  `.setup-old-<version>` are removed by the next Setup run and by the uninstall (this prefix only). Test:
  `tests/install-root.test.mjs` (rename refused, kept whole; next run renames and deletes; leftover removed).
- LOW (marker write only logged): the marker is now the last `[Files]` entry (`tools/package/one-folder-marker.json`),
  so a failed write is a normal copy error and the install fails with the old program folder put back.
- LOW (age of `.setup-old-program`): Setup writes `.setup-moved-aside.txt` into a folder it moves aside, so Settings >
  Storage ages it from the move. Storage also never offers `.setup-old-program` while `program\release.json` is
  missing (the last good copy). Test: `tests/studio-storage.test.mjs`.
- MEDIUM-3 (saved absolute paths into `<root>\1.0.3\`): no code change. The coordinator searched the user's data
  read-only: no .json, .txt, .ass or .srt file names a path in `install\1.0.2\` or `install\1.0.3\`.

Tests after the fixes: install-root 20/20, Python 7 OK, studio-storage 10/10, setup-installer 16/16, sandbox-check
3/3, ISCC compile (stand-in stage) OK, commit hook 9/9.

Build after the fixes: `out\dist\Ujwalam-Setup-1.0.4.exe`, 429041881 bytes, sha256
`640399f82f6e8c65a40edf9d85afba0388c69d409a20092971deb020a5043acd` (from 63273e41; uncommitted only the two
unrelated tool files).

Still UNVERIFIED: every Sandbox scenario; whether the Inno loader process (`Ujwalam-Setup-*.exe`, which starts
`setup.tmp`) keeps a working folder handle: the studio now starts it outside `program\`, but a 1.0.3 studio's update
starts it inside `<root>\1.0.3`, so that folder is kept whole and removed by the next Setup run.

## 2026-12-04 evening: Sandbox and full CI on the rebuilt 1.0.4 (D481)

- Sandbox: `node tools/package/sandbox/inno-check.mjs --new out\dist\Ujwalam-Setup-1.0.4.exe --plus1 <scratch>\innotest104\Ujwalam-Setup-1.0.4+1-test.exe --prev out\dist\Ujwalam-Setup-1.0.3.exe --old <the 1.0.1 setup> --plus1-version 1.0.4+1`: all 12 scenarios PASS in 13.5 min (a-install, e-outside-writes, a-first-start, d1-uninstall-keep, r-reinstall-kept-data, m-migrate-103, b-old-install, f-old-updater-args, b-wizard-copy-settings, g-studio-update, c-upgrade-running, d2-uninstall-delete). Results: `<scratch>\sandbox-inno-2026-12-04T21-52-03\results.json`.
- Full CI: 13/17. bench FAIL (over its limits; waits on the user's yes to a new baseline, as before). test FAIL (posting-kill-snaps: 13/13 alone) and test-py FAIL (test_caption_gpu_hang: 7 OK alone): load timing. test-host FAIL: `host-clean-gameplay` "second review N2" fails alone too (H live after a start right after a stop: 243, 307, 230, 229, 245, 234, 217, 240, 235, 217, 970, 1087, 647 ms; limit < 900; set-up probe 1062 ms). The host has no source change since it passed at 06:21 (44ba217d; only `app/common/install_root.h` was added, used by the start exe alone), so it is not caused by this change: every start is about 70 ms slower than in the D413 evidence (165 ms) and the probe about as long as the limit. UNVERIFIED cause (GPU/driver timing); open as its own item.
## D482: folder page always shown; old version folder removed file by file (2026-12-04)

Cause (user report after 1.0.4 over 1.0.3): `DisableDirPage=auto` skipped the folder page because the AppId was
installed; the 1.0.3 folder rename was refused by a directory handle while no file in it was open.

- `ujwalam.iss`: `DisableDirPage=no` (prefilled by `UsePreviousAppDir=yes`), folder checks unchanged. Read check:
  `setup-update.mjs` `innoArgs` runs `/SILENT ... /DIR=<root>` (no pages); `in-sandbox-inno.ps1` runs every
  scenario `/VERYSILENT` or `/SILENT` with `/DIR=` except b, which types its folder on the folder page.
- `inno-post.mjs` `emptyInPlace`, `emptyVersionFolders`: rename refused -> file by file, `release.json` last.
- `storage.mjs`: one-folder "Old app versions" offers leftover version folders and `.setup-old-<version>`; the
  automatic tidy removes them off air.

Tests (`UJWALAM_HEADLESS=1`, BelowNormal, TEMP in scratch): install-root 21/21 (new: rename refused -> whole folder
deleted file by file, `release.json` last, junction target untouched, read-only file deleted; one file in use ->
`release.json` kept, still a version folder; empty version folder removed next run; `DisableDirPage=no` asserted),
studio-storage 10/10 (one-folder test rewritten: 3 leftovers offered and removed by the tidy, never on air, program\,
data\, `9.9.9` with other files, `my-build`, a version-named junction kept), setup-installer 16/16, instagram-winners
20/20, taskbar-id 2/2, version 6/6. ISCC compile of `ujwalam.iss` on a stand-in stage: OK. Commit hook 9/9.

UNVERIFIED: the wizard on a real upgrade (folder page shown and prefilled); the file-by-file delete against a real
Explorer window or shell holding the folder (tests inject the refused rename); no setup built, no Sandbox run.
