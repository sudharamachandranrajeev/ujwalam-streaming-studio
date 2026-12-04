# 2026-12-04: Inno Setup installer (1.0.2): PASS (clean-PC Sandbox, 9 of 9 scenarios)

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
[package] zip ujwalam-1.0.2-win64.zip: 475.1 MiB, 5558 files, 1128.3 MiB unpacked, sha256 72a9ab61e6b183d6e9ecd115520777406146dc9244d5b8891739a5289587dfe8
[package] wrote ...\out\dist\Ujwalam-Setup-1.0.2.exe (409.1 MiB, sha256 bb37533f8f1157480ce611e1a5f65350a636b68968046b06bb3314b086c73216, 54 s)
[inno] wrote ...\scratch\innotest\Ujwalam-Setup-1.0.2+1-test.exe (409.1 MiB, sha256 2f5110044f11bac34b4303ab8372189a47f1e5b7f0a446adae41a7d6ed767413, 35 s)
```

Official installer: 428,982,194 bytes, sha256 `bb37533f8f1157480ce611e1a5f65350a636b68968046b06bb3314b086c73216`.
The "+1" exe is a test build only (same files, version `1.0.2+1`), used to test an update over a running install; it
is not shipped.

## Clean-PC test (Windows Sandbox)

```
node tools/package/sandbox/inno-check.mjs --new out\dist\Ujwalam-Setup-1.0.2.exe --plus1 <scratch>\innotest\Ujwalam-Setup-1.0.2+1-test.exe --old out\dist\Ujwalam-Setup-1.0.1.exe --timeout-min 40
```

The three setups are hard-linked into the Sandbox's read-only folder. Hashes of the files the Sandbox read, taken
after the run: `BB37533F...C73216` (1.0.2, the same as `out\dist`), `2F511004...767413` (+1),
`01DD0677...F5575A` (1.0.1).

```
[inno-sandbox] PASS a-install (53.6 s)
[inno-sandbox] PASS e-outside-writes (1.4 s)
[inno-sandbox] PASS a-first-start (37.7 s)
[inno-sandbox] PASS d1-uninstall-keep (7.3 s)
[inno-sandbox] PASS b-old-install (22.9 s)
[inno-sandbox] PASS f-old-updater-args (12.9 s)
[inno-sandbox] PASS b-wizard-copy-settings (142.4 s)
[inno-sandbox] PASS c-upgrade-running (207.6 s)
[inno-sandbox] PASS d2-uninstall-delete (15.9 s)
[inno-sandbox] all scenarios passed in 9.1 min; ...\scratch\sandbox-inno-2026-12-04T11-57-30\results.json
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
- Moving the user's own install (laptop) to the new folder: not done here; it needs the user's go.
