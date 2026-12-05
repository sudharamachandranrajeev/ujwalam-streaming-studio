# Customised installer, release 1.0.5 (D483) — evidence

Date: 2026-12-05. Decision: `docs/plan/2026-10-29-v1-decisions.md` D483. Earlier installer evidence:
`docs/evidence/2026-12-04-inno-installer.md` (D481, review fixes M1-M3 and LOW 1-7, D482).

Status: code, unit tests and compile checked; the wizard on screen and every Sandbox scenario are **UNVERIFIED** until
`tools/package/sandbox/inno-check.mjs` runs (not run in this session, by instruction).

## What was built

| Part | File |
|---|---|
| The one group file (wizard, after-install step, uninstaller) | `data/install/import-groups.json` |
| Scan, crash-safe move or copy with a journal, resume, remove by group, CLI | `tools/package/import-groups.mjs` |
| After-install step: `--import-from --mode --groups --resume --repair`, repoint only what was brought | `tools/package/inno-post.mjs` |
| Wizard, options, Ready space check, finish runs, uninstall by group, silent switches | `tools/package/ujwalam.iss` |
| Generated Pascal include (groups, program size, what is new), new required stage files | `tools/package/inno-setup.mjs` |
| Packaged files list | `tools/package/manifest.mjs` |
| Sandbox scenarios b (new pages, move), c (finds its own install), i, j, k, l | `tools/package/sandbox/in-sandbox-inno.ps1`, `inno-check.mjs` |

### Group map (relative to `data\`; the most exact path wins)

| Group | Ticked | Paths |
|---|---|---|
| settings | yes | `core/*` (files), `core/bots`, `core/learning`, `core/learning-store`, `core/outputs`, `core/storage`, `core/tasks`, `ujwalam.json`, `profile.local.json`, `backups` |
| scenes | yes | `host`, `overlays` |
| recordings | yes | `host/recordings`, `core/recordings`, `core/live-clips` |
| projects | yes | `core/projects`, `core/looks`, `core/music`, `music`, `core/clips/*` (files) |
| posting | yes | `core/posting` |
| clipwork | no | `core/clips` |
| models | yes | `models`, `downloads` |
| logs | no | `core/logs`, `host/logs`, `core/live`, `host/live`, `core/diag`, `diag`, `feedback`, `core/stalls*`, `core/clips/run-*.log` |
| other | yes | anything no group names |

"recordings" was not in the proposed list; it was added because `host/recordings` is the default recordings folder
and would otherwise have fallen under scenes.

### Crash safety of Move

The journal `<root>\ujwalam-import.json` is written before the first item moves and saved before each step. Same
drive: one rename per item. Another drive (or a refused rename): copy into `<target>.copying`, compare every file's
size, rename into place, then delete only source files that are in the target with the same size. At any moment
each file is in the source, the target or both. Tests simulate a power loss at "moving", "copied" and "deleting" and
check that no file is missing, then resume and check the end state (`tests/import-groups.test.mjs`).

## Tests (targeted, `UJWALAM_HEADLESS=1`, BelowNormal)

| File | Result |
|---|---|
| `tests/import-groups.test.mjs` | 10/10 pass |
| `tests/install-root.test.mjs` | 23/23 pass (2 new: wizard include; D483 script checks) |
| `tests/sandbox-check.test.mjs` | 3/3 pass |
| `tests/package-alpha.test.mjs` | 21/21 pass (1.0.5 bump) |
| `tests/setup-installer.test.mjs`, `tests/taskbar-id.test.mjs` | pass (in the 51-test run with install-root and import-groups) |

Commit hook (quick CI) 9/9 on every commit.

The `install-root` rule "no file goes into data\" matched the text `\data` anywhere in `[Files]`, so it flagged the
wizard's own `dontcopy` copy of `data\install\import-groups.json` (which is never installed). The rule was fixed to
check each entry's `DestDir` (only `{app}` or `{app}\program`, or a `dontcopy` entry with no `DestDir`).

## Compile

ISCC 6.7.4 on a stand-in stage (`C:\AI\Claude\_data\Ujwalam\scratch\tmp\iss-stage`): exit 0, no warnings.

Real build, `node tools/package/build-alpha.mjs --force --keep-staging` at below-normal priority (off air):
`out\dist\Ujwalam-Setup-1.0.5.exe`, 409.4 MiB, sha256
`d45073f651ccd7a50310e017e7b6cfadfbbe94758964990cdd30abf6df28fee0`; zip `ujwalam-1.0.5-win64.zip` sha256
`d38b92ab3aef4d937ca2c5861cb4fc2d040e24dd8e8395ccc2d8f1a21bcbd29e`. The build kept the newest 2 setups and deleted
`Ujwalam-Setup-1.0.3.exe`, which the Sandbox migration scenario m needs as `--prev`: rebuild it from its commit, or
take it from a backup, before the Sandbox run.

## Review fixes (2026-12-05)

An independent Opus review found 2 high, 4 medium and 4 low issues. All are fixed; the list is in D483 item 8
(`docs/plan/2026-10-29-v1-decisions.md`).

| Fix | Test |
|---|---|
| High 1: `/DIR=` wins in a silent run | `install-root`: ShouldSkipPage and NextButtonClick use `WizardSilent` (script check) |
| High 2: finished clips ticked, run folders a queued post uses come along | `import-groups`: group of each clips path; pull in scan and import; uninstall keeps the used run |
| Medium 3: no start while an import is half done; resume never claims a file it did not make | `package-alpha`: `run-installed.mjs` exits 16 with the journal; `import-groups`: a same-size file made at the target is a conflict; `install-root`: `Check: PostOk` |
| Medium 4: delete only when size and change time still match | `import-groups`: a file changed after its copy is kept in both and logged |
| Medium 5: repoint only what was brought | `import-groups`: `repointFilter` cases |
| Medium 6: the uninstall of one copy keeps another copy's entry, shortcuts and Run value | `install-root`: script checks only (UNVERIFIED in use) |
| Low a, b: silent space check, `/RESUME` | `install-root`: script checks only |
| Low c: forward-slash and `file://` paths | `import-groups`: `repointConfig` keeps the form |
| Low d: a junction data folder is refused | `import-groups`: `runImport` returns null, nothing copied |
| Sandbox `--prev` pruned by the build | `sandbox-check`: `oldSetups` keeps and reuses the 1.0.3/1.0.1 setups |

Targeted tests after the fixes: import-groups 16/16, install-root 23/23, sandbox-check 4/4, package-alpha 21/21,
setup-installer 16/16, live-install 14/14. Lint: 0 findings.

The Sandbox harness (`in-sandbox-inno.ps1`) now makes the new clips layout and a post ledger that names a run
folder; scenarios i, j and l check the finished clips, the pulled run and the kept run. Not run (no Sandbox in this
session). The 1.0.3 and 1.0.1 setups are in `C:AIClaude_dataUjwalamscratchsandbox-setups`.

Rebuild after the fixes (off air, below-normal priority, the Inno compile ended with exit 0; its warnings are not in the build log): `out\dist\Ujwalam-Setup-1.0.5.exe`, 429,288,973 bytes, sha256
`e912519a9894a225824a213303f7ac52593ff0338e544a40f3045270af83fea0`; zip sha256
`b9c8a573511078f8a4dd99f84029a850c3957e055ea68c636b2b056e06138743`. Nothing was pruned.

## Not checked (UNVERIFIED)

- Every page on screen: layout, the two-line tick-box captions in the group lists, the dark mode look.
- The live status text under the progress bar while data is brought over (`ExecAndLogOutput` line callback).
- The uninstall data window (`CreateCustomForm` in the uninstaller) and the removal of groups there.
- That a task added in 1.0.5 (`startmenu`) is ticked on a silent update from 1.0.3/1.0.4 (Inno's previous-tasks
  memory; Sandbox m and c check the Start menu shortcut).
- All Sandbox scenarios (a, e, d1, r, m, b, f, g, c, d2, i, j, k, l).
- Review fixes in use: that Inno deletes its own uninstall key before `usPostUninstall` (the other copy's entry is
  written back then), the shortcut restore, the silent page skipping with an install already registered, the silent
  space check, and the wizard note about pulled run folders.

## Known limits

- `.sqlite` files (e.g. the footage ledger) are not repointed; only `.json` files are.
- A fresh copy from an install made by this Setup moves the Settings > Apps entry to the new folder; the old folder
  keeps its own uninstaller.
- A half-done import is finished only by a Setup run on the same install folder.
- No "Check for updates" option (the app has no setting to turn it off) and no Settings > Apps "Modify" (it would need
  the 400 MB setup kept in the install folder).

## 2026-12-05: Sandbox on the rebuilt 1.0.5 (after the review fixes)

`node tools/package/sandbox/inno-check.mjs --new out\dist\Ujwalam-Setup-1.0.5.exe --plus1 <scratch>\innotest105\Ujwalam-Setup-1.0.5+1-test.exe --plus1-version 1.0.5+1` (prev/old from `<scratch>\sandbox-setups`): all 16 scenarios PASS in 22.6 min (a-install, e-outside-writes, a-first-start, d1-uninstall-keep, r-reinstall-kept-data, m-migrate-103, b-old-install, f-old-updater-args, b-wizard-move-settings, g-studio-update, c-upgrade-running, d2-uninstall-delete, i-fresh-copy-move, j-fresh-copy-copy, k-repair, l-startup-uninstall-groups). Results: `<scratch>\sandbox-inno-2026-12-05T01-15-13\results.json`. Still UNVERIFIED: the wizard pages by eye (layout, notes, dark mode), and a real upgrade of the user's install.