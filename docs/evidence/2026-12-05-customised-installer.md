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

## Not checked (UNVERIFIED)

- Every page on screen: layout, the two-line tick-box captions in the group lists, the dark mode look.
- The live status text under the progress bar while data is brought over (`ExecAndLogOutput` line callback).
- The uninstall data window (`CreateCustomForm` in the uninstaller) and the removal of groups there.
- That a task added in 1.0.5 (`startmenu`) is ticked on a silent update from 1.0.3/1.0.4 (Inno's previous-tasks
  memory; Sandbox m and c check the Start menu shortcut).
- All Sandbox scenarios (a, e, d1, r, m, b, f, g, c, d2, i, j, k, l).

## Known limits

- `.sqlite` files (e.g. the footage ledger) are not repointed; only `.json` files are.
- A fresh copy from an install made by this Setup moves the Settings > Apps entry to the new folder; the old folder
  keeps its own uninstaller.
- A half-done import is finished only by a Setup run on the same install folder.
- No "Check for updates" option (the app has no setting to turn it off) and no Settings > Apps "Modify" (it would need
  the 400 MB setup kept in the install folder).
