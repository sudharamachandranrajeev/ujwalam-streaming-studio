# D540 M1 posting monitor: design measurements and tests, 2026-12-15

Status:
- Design, tests and memory measurement: done on the developer checkout (below).
- **UNVERIFIED:** the first real run on the installed app. Setup registering the sign-in start, the tray icon after a
  real sign-in, an update closing and restarting the monitor, the uninstall, and a real post made by the monitor
  while the studio is closed. Nothing was registered on this PC and nothing was posted (fakes only).

User request (2026-12-15): posting keeps running when the studio is closed. A memory-efficient posting monitor, part
of Ujwalam, starts at Windows sign-in, with a tray icon (Open dashboard, Pause posting / Resume posting, Quit), under
80 MB total working set (monitor + tray), measured and recorded. It is the only poster: no two posting loops, no
double posts.

## Memory method

- Machine: the development laptop (i7-12650H, 32 GB), its normal background load. Node.js 26.12.1, the same version
  as the bundled runtime of the installed build (`runtime\node\node.exe` product version 26.12.1, read only).
- Each candidate ran at BelowNormal priority with a scratch data dir under `C:\AI\Claude\_data\Ujwalam\scratch\m1`
  (empty posting state: the chain loads and ticks, nothing to post). No platform call, no post, no registry write.
- Numbers: `Get-Process` `WorkingSet64` (working set) and `PrivateMemorySize64` (private bytes), and for the second
  run the performance counter `WorkingSetPrivate` (what Task Manager's Memory column shows). MB = 2^20 bytes.
- Scripts (scratch, not committed): `measure.mjs` (stages A-E), `measure2.mjs` (Node flags and the trim),
  `ps-tray.ps1` (the PowerShell candidate).

## Results

Idle, steady state (samples at 20 s intervals after start-up, or 30/60/90 s for the flag runs):

| Candidate | Working set | Private bytes | Private WS |
|---|---|---|---|
| A. node.exe, nothing loaded | 59.8 MB | 18.1 MB | - |
| B. monitor, default heap | 71.1-71.4 MB | 29.6-30.1 MB | 22.8-23.3 MB |
| C. monitor, `--max-semi-space-size=1` | 70.4-71.4 MB | 28.5-29.8 MB | 22.4-22.8 MB |
| monitor, semi-space 1 + `--v8-pool-size=1` | 70.8-71.3 MB | 28.5-29.2 MB | 22.6-23.2 MB |
| monitor, semi-space 1 + `--lite-mode` | 70.4-70.9 MB | 27.5-28.0 MB | 21.1-21.7 MB |
| monitor, semi-space 1 + `--jitless` | 70.0-70.5 MB | 27.2-27.8 MB | 20.8-21.3 MB |
| D. Win32 tray `ujwalam-posting.exe` (its monitor beside it) | 15.7 MB | 2.3-2.4 MB | - |
| E. PowerShell `NotifyIcon` tray, no monitor | 88.3-88.9 MB | 68.5-68.9 MB | - |

- Tray choice: the Win32 helper. PowerShell alone (88 MB) is over the whole budget before the monitor starts.
- Node flags: at most 1.5 MB less (lite-mode, jitless), within the noise for semi-space and pool size; jitless and
  lite-mode also slow every script. None is used.
- Without help, tray + monitor = 15.7 + 71.1 MB = about 87 MB working set: over the 80 MB budget. Most of Node's
  working set is shared start-up pages of the 80 MB node.exe image (private working set 23 MB).
- Working-set trim (`SetProcessWorkingSetSize(h, -1, -1)`, what Windows does itself when memory runs short; pages in
  use come back on the next touch):

| Monitor (default heap) | Working set | Private bytes | Private WS |
|---|---|---|---|
| before the trim (90 s) | 71.4 MB | 30.0 MB | 23.3 MB |
| right after | 4.8 MB | 30.0 MB | 3.2 MB |
| 30 s after | 9.9 MB | 30.3 MB | 5.5 MB |
| 120 s after | 11.8 MB | 29.4 MB | 6.4 MB |
| 300 s after | 15.8 MB | 30.2 MB | 8.8 MB |

- Design: the tray trims both processes 60 s after the start and every 10 minutes after.

Tray + monitor with the trim, the built `ujwalam-posting.exe` in a staged one-folder root (its own node.exe copy):

Run 1 (samples 50 s, 90 s, 3 min, 6 min, 10.5 min after the start; the first trim at 60 s):

| After the start | Tray WS | Monitor WS | Total WS | Tray private | Monitor private |
|---|---|---|---|---|---|
| 50 s (before the trim) | 15.8 MB | 56.0 MB | 71.8 MB | 2.4 MB | 30.5 MB |
| 90 s | 0.2 MB | 42.1 MB | 42.3 MB | 2.4 MB | 31.7 MB |
| 3 min | 1.2 MB | 43.3 MB | 44.5 MB | 2.3 MB | 31.7 MB |
| 6 min | 2.4 MB | 45.2 MB | 47.6 MB | 2.3 MB | 31.9 MB |
| 10.5 min (just before the next trim) | 2.4 MB | 46.9 MB | 49.3 MB | 2.4 MB | 31.3 MB |

Run 2 (the tray now logs the first trim): the log says `idle memory handed back: monitor working set 56 MB -> 0 MB`;
samples 50 s / 90 s / 2 min / 3 min: total 71.8 / 41.1 / 42.4 / 43.6 MB.

- Result: **tray + monitor stay at 41-49 MB working set after the first trim (budget 80 MB)**; private bytes stay
  about 33 MB in all. Before the first trim (the first minute) the total is about 72 MB; without any trim it would
  stay about 87 MB.
- In the installed layout the monitor's working set comes back to about 41 MB within 30 s of the trim, while the
  checkout runs above came back only to 10-16 MB. The cause is not known (UNVERIFIED: the bundled node.exe copy and
  the installed-mode start-up are the differences). The budget holds either way.

## Lifecycle checks in the same runs

- B, C: the monitor started (`posting monitor: started`), printed `@tray state paused=0 Ujwalam posting: on`, and
  ended with exit 0 and `@tray exit tray-closed` when its stdin closed; `monitor.json` was removed.
- D: `taskkill /PID <tray>` (no /F, the polite close Setup uses) ended the tray with exit 0; the monitor logged
  `posting monitor: stopped (quit)`; `monitor.json` was removed; afterwards no `node.exe` with `monitor.mjs` in its
  command line was running (CIM query). The tray log went to `<data>\core\logs\posting-monitor-<time>-p<pid>.log` with
  the monitor's own lines in it.
- Found and fixed while measuring: started through a linked folder, the monitor did nothing (Node reports the main
  module by its real path). The main check now compares real paths.
- The installer script compiles with the new [Code] (ISCC 6 against a stub stage in scratch, removed after).

## Tests

- `tests/posting-monitor.test.mjs` (new, light: temp dirs, injected clock and timers, fake pid and start-time tables,
  fake registry and spawn): the owner record (none, alive, ended pid, reused pid, unreadable start, old or future beat,
  torn file, the start-check memo), the claim (second monitor refused, crashed and hung monitors taken over, the old
  owner's heartbeat sees the loss), the studio side (posts itself with no monitor; defers, forwards at most every 2 s,
  hands over clip jobs, Stop all pauses; takes over after STALE_MS or at once when the pid ended), the monitor
  (interval of TICK_MS, heartbeat, pause and resume with a new chain, a pause that survives a restart, the studio's
  pause, the quit request and an old leftover, the setting turned off, lost owner, tray Quit, the inbox and a busy
  answer), the live hold (fresh forward, no host, a running host with no or an old forward, torn host.json, ended or
  reused host pid, the tooltip), the pass lock (in-process and another live process; a Schedule now ask taken on a
  refused pass is kept), the Settings toggle (a checkout is never registered; on adds the value and starts the tray;
  off removes only this copy's value and asks the monitor to quit), the card line, Open dashboard, the log pruning.
  41 tests, 41 pass (`node --test --test-concurrency=1 tests/posting-monitor.test.mjs`).
- `tests/posting-status.test.mjs`: the toggle route calls the sign-in step (fake) and the card shows the monitor.
- All posting test files serially (`tests/posting-*.test.mjs`, `tests/studio-ui-posting*.test.mjs`,
  `tests/record-clips*.test.mjs`, 51 files): 821 tests, 821 pass.
- `tests/flags.test.mjs`, `tests/feature-settings.test.mjs`, `tests/package-alpha.test.mjs`, `tests/install-root.test.mjs`,
  `tests/taskbar-id.test.mjs`, `tests/lint.test.mjs`: pass (the full package build test skips without
  UJWALAM_PACKAGE_E2E).
- `tests/studio-qml-posting.test.mjs` (rebuilt studio; the monitor line and the switch on the status card): 19 tests, 19 pass.
- `npm run lint`: 0 findings.

## Review fixes (fresh reviewer, "fix first", 12 items; the list is in the D540 entry of the decisions file)

Tests added to `tests/posting-monitor.test.mjs` (light; 58 tests, 58 pass,
`node --test tests/posting-monitor.test.mjs`):
- 1: the monitor takes over during a studio pass (a held fake pass): `pausePasses` true, the live status reaches the
  chain (`observe`) during the pass, `false` again when the monitor ended; on the real chain `pausePasses(true)` makes
  the pass return `stopped` before it reads the rules, and it runs again after `pausePasses(false)`.
- 3: another installed copy's host (by program path) holds; a repo checkout's host does not; an unreadable path, an
  unreadable scan or no scan holds; the tray's scan line parser; the tooltip "another Ujwalam is open" and the hold
  once the scan is older than 30 s.
- 4: a stop with a pass in flight keeps the owner record until the pass ends (the wait limit is cleared); a pass that
  never ends is waited for 8 s (fake timer) and the monitor ends anyway; a lock whose pid was reused (another start
  time) is taken over, an unreadable start is not, a same-start live holder is `other-sender`; the refused-lock notice
  once after 15 minutes, cleared by a real pass.
- 5: the studio side's default start check is `NO_START_CHECK`; a live pid with a fresh beat owns.
- 6: the wall clock moved back an hour: the beat goes on by the monotonic clock and is written with the wall clock of
  now; after a gap over 90 s the record is claimed again before the chain runs, and the monitor stops (`lost-owner`,
  the chain not run) when another live monitor took the record.
- 7: a torn or missing record is `retry` (not overwritten, not written back), another token is `lost`, no temp file
  is left; a torn record without a gap does not stop the monitor.
- 10: a `host.json` written 10 minutes after the host started still holds; a process started 6 s after the file is
  another program.
- 11: a quit request while the setting is on is taken and dropped.
- 12: hand-overs outside the clips root, through `..` out of it, missing, or the root itself are refused and removed;
  the pass-lock test uses a fake pid with fake pid and start seams (no real parent pid).

`tests/posting-monitor-detach.test.mjs` (new, heavy: real Node processes from `tests/fixtures/posting-detach`):
- 2: a fake server starts a fake tray through `startDetached`; the tray's parent is not the server; after
  `killChildTree(server)` (taskkill /T /F, what the launcher does) the tray still answers a ping file and ends on a
  stop file. 2 tests, 2 pass. The same test with the old direct `spawn(..., { detached: true })` fails (the tray's
  parent is the server; run once by hand, the copy deleted).

Runtime check of the rebuilt tray (items 3 and 8), the built `ujwalam-posting.exe` in a staged one-folder root under
scratch with a scratch data root (`tray-check.ps1`, scratch, removed after):
- the log shows `monitor started`, then `posting monitor: process scan: 0 Ujwalam host(s) running` (the scan line
  reached the monitor; no studio was open);
- `taskkill /F` of the monitor's node.exe: the tray logged `monitor ended (exit 1)` (seen on the process handle) and
  stayed up; a polite `taskkill /PID <tray>` then ended the tray with exit 0; no node.exe of the stage was left.
- The studio build (`app/studio/tools/build.mjs`) compiled the tray with no warning (/W4).
- 9: the installer script compiles (ISCC 6 against a stub stage in scratch, removed after). The restart path itself
  (Setup cancelled after the monitor was closed) is UNVERIFIED: it needs a real Setup run. `tests/install-root.test.mjs`
  now checks the new shape (PutProgramBack, then RestartPostingMonitor, only when this Setup closed the monitor and
  the install did not finish): 23 tests, 23 pass.
- All posting-related files serially at BelowNormal (`posting-*`, `studio-ui-posting*`, `record-clips*`, `flags`,
  `feature-settings`, `package-alpha`, `install-root`, `taskbar-id`, `lint`, `studio-qml-posting`; 59 files): 963
  tests, 961 pass, 1 skip (the full package build, needs `UJWALAM_PACKAGE_E2E`), 1 fail: the installer text test
  above, which still expected the old `DeinitializeSetup` body; fixed and re-run (23/23).
- `tests/studio-qml-posting.test.mjs` on the rebuilt studio, on its own: 19 tests, 19 pass.
- `npm run lint`: 0 findings.
- Not changed: the studio's posting card still asks Windows for a lock holder's start time when a crash-left claim
  file exists (`stuckLock`, D409, before D540). It runs only in that rare state, never on the launcher's tick.

## Re-review fixes (same reviewer, 8 findings; the list is in the D540 entry of the decisions file)

`tests/posting-monitor.test.mjs` (light; 64 tests, 64 pass, `node --test tests/posting-monitor.test.mjs`):
- 1: an owner whose OS start is 30 s or an hour before its recorded start is `alive` (fake table and the real
  `createStartCheck`); an OS start 30 s after it is `stale`; a lock holder with an OS start 30 s before its recorded
  start is `other-sender`, its lock kept, the pass not run.
- 2: a host in a folder no install list knows holds (`OTHER_HOST`); a repo checkout's host does not; this data
  folder's own host is left out; `createCheckoutTest` on temp folders: a `.git` folder and a worktree's `.git` file
  mark a checkout, an install folder without one does not.
- 3: `applyKeepPosting` reports `started: false` when the start reports failure, throws or gives no answer;
  `startTrayDetached` (fake spawn): exit 0 is `ok`, exit 5, a spawn error or a throw is not, the argument is
  `--detach` with the tray's folder as cwd, hidden; a hung hand-over is capped (fake timer).
- 5: `liveView` takes the host's start from the scan and never asks for one (a start check that throws is passed in);
  a scan pid that started after `host.json` is another host; a scan without the pid that arrived more than 5 s after
  the host's start means the pid is no host, one older or within 5 s holds; `createStartCheck`
  keeps `unknown` for 60 s (asked again at 60 s, not before).

`tests/install-root.test.mjs`: 4: `runPowerShell` runs `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`
(fake spawn) and runs nothing without a valid path; `systemPowerShell` refuses a relative or UNC `SystemRoot` and one
that disagrees with `windir`. The path rule lives in `install-root.mjs` itself: a first version imported
`event-core/config.mjs` `systemTool`, and `tests/package-alpha.test.mjs` failed (the setup's helpers ship
`install-root.mjs` without the event core: `ERR_MODULE_NOT_FOUND`); fixed, `install-root` + `package-alpha`: 48 tests,
47 pass, 1 skip (the full package build, needs `UJWALAM_PACKAGE_E2E`). Light file + `install-root` + `posting-status`
before that change: 111 tests, 111 pass.

`tests/posting-monitor-detach.test.mjs` (heavy, rewritten; the real `out/studio/build/ujwalam-posting.exe` in a staged
temp folder, a fake monitor in place of `monitor.mjs`, headless, data root in the temp folder): 1 test, 1 pass.
- 6, 8: a fake UI server starts the tray through `startTrayDetached` and writes the result only after the hand-over
  ended: exit 0; the tray is neither the server nor the hand-over; after `killChildTree(server)` (taskkill /T /F) the
  fake monitor answers a ping and the tray is alive.
- 3: a second start while the first tray runs: its hand-over exits 0, no second monitor starts while the first tray
  runs; the first monitor ends with 0, the first tray ends, the second tray takes the mutex and starts its monitor;
  ending that one ends the second tray. No tray, node or temp folder was left (process list checked after the run).

Runtime check of the rebuilt tray (`tray-check3.ps1`, scratch; staged one-folder root, scratch data root), started
the way the switch starts it: `ujwalam-posting.exe --detach` exited 0; the tray's parent is `explorer.exe`; the log
shows `monitor started` and the scan line; `taskkill /F` of the monitor: `monitor ended (exit 1)` and the tray stayed
up; a polite close ended the tray; no stray node. The studio build compiled the tray with no warning (/W4).
- 7: the reader's cancel loop is covered by the same polite close (the tray ended); the race it guards (a cancel
  between two reads) is not forced in a test: UNVERIFIED beyond review.
- The installer script compiles (ISCC, unchanged this round). `npm run lint`: 0 findings.
- All posting-related files serially at BelowNormal, headless (the same 59 files as above, the rebuilt studio, the
  final code): 969 tests, 968 pass, 1 skip (the full package build), 0 fail. The first run of this round had 1 fail
  (`package-alpha`, the import above); fixed before this run.
- taskkill /T and creation times: no Microsoft document says it checks them (searched 2026-12-15); pid reuse with
  parent pids is described by Raymond Chen (devblogs.microsoft.com/oldnewthing/20150403-00/?p=44313). So the tray no
  longer relies on it.

## Third review fixes (same reviewer, 8 findings; the list is in the D540 entry of the decisions file)

The relaunch under Explorer (`--detach`) of the re-review round is gone; the round-3 lines above about it describe
that earlier state.

`tests/posting-monitor.test.mjs` (light; 65 tests, 65 pass):
- 1: `createCheckoutTest` on temp folders: `<repo>\out\host\build\ujwalam-host.exe` and `<repo>\out\build\...` with
  `<repo>\.git` (folder, or a worktree's `.git` file) and `<repo>\package.json` named `ujwalam` are a checkout;
  a `.git` at a higher level (`high\.git`, host in `high\x\out\host\build` or `high\Ujwalam\program\bin`), another
  layout (`portable\bin`, `out\host\Release`), another project's `package.json`, no `.git`, an install marker above
  the repo, and another program are not; `otherHosts` holds for the first and not for a real checkout.
- 5: `parseHostsLine` reads `hosts @<ms> ...` into `{ atMs, list }`; a line without the stamp is unreadable; a scan
  whose stamp is more than 30 s off the wall clock holds, so does a line without a stamp; a fresh one counts.
- 6: `applyKeepPosting` reports `handedOver`; `startTrayDetached` (fake spawn) starts the program with no argument,
  its folder as cwd, detached, hidden, `stdio: 'ignore'`, and an environment without tokens, keys, secrets or the
  parent-pipe marker (`trayEnv`); a spawn error or a throw is `{ ok: false }`.

`tests/kill-tree-spare.test.mjs` (new, light, fake process lists and a fake `spawnSync`; 6 tests, 6 pass):
- 4: the tree walk ends the root, its worker and the worker's child, spares the tray by its full path (case does not
  matter) with its monitor, and ends a program of the same name in another folder; a process whose parent pid
  matches but that was created before the root, or whose creation time is unreadable, is never taken; `taskkill /F`
  gets only the found pids, never `/T`; a child started during the kill is caught by the second look, while a new
  process that got the root's pid and its child are left alone; an unreadable list gives `null` (the caller ends the
  whole tree as before); `killChildTree` passes the launcher's `spareExes` mark on, without a mark it runs
  `taskkill /T /F` as before.

`tests/posting-monitor-detach.test.mjs` (heavy, rewritten; the real rebuilt `ujwalam-posting.exe` in a staged temp
folder, a fake monitor, a fake UI server with one worker child, headless): 1 test, 1 pass (5.4 s).
- 4: the fake UI server starts the tray with `startTrayDetached`; the process list shows the tray as the server's
  child; the server is marked with the tray's path and ended with `killChildTree`: the worker is gone, the tray and
  its monitor are the same processes (pid and creation time) and the monitor answers a ping. Control run (a copy of
  the test with an empty mark, not committed): it fails at "the tray and its monitor outlived the tree kill".
- 3: the fake monitor writes start and end lines; a second start while the first tray runs: the second monitor's start
  comes after the first monitor's end, with no other start between, and its parent is the second tray.
- 2, 8: clean-up asks running monitors to end through the stop file (capped), waits for every tray and monitor of the
  test to leave the process list, ends only a process with the same pid and creation time whose program lies inside
  the staged folder, and removes the folder last; the fake monitor also ends when that folder is gone. No tray, node
  or temp folder was left after the run and after the control run (process list and `%TEMP%` checked).

Runtime check of the rebuilt tray (`tray-check4.ps1`, scratch; staged one-folder root, scratch data root, started
normally): tray A starts its monitor, the log shows `process scan: 0 Ujwalam host(s) running` (the stamped line read);
tray B with the same data folder written in upper case with a trailing `\` waits (alive, no second log); after a
polite close of A, B starts its monitor; a polite close of B ends it; no stray node.
- 7: that upper-case, trailing-separator start is the mutex check.
- The studio build compiled the tray with no warning (/W4). `npm run lint`: 0 findings.
- All posting-related files serially at BelowNormal, headless (the 59 files above plus `kill-tree`, `kill-tree-spare`
  and the launcher tests `service-swap-launcher`, `studio-swap-launcher`, `studio-launch-d327`: 64 files, the rebuilt
  studio, the final code): 1001 tests, 1000 pass, 1 skip (the full package build), 0 fail.

## Fourth review fixes (same reviewer; the list is in the D540 entry of the decisions file)

The tree walk of the third round (`spareExes`, `kill-tree-spare.test.mjs`) is reverted; the lines above about it
describe that earlier state. `services/common/kill-tree.mjs` is byte for byte the version before the third round.

Who ends the launcher's tree (checked by `grep -rn "killChildTree\|killTree(" services tools app/studio/src` and the
sources): nothing. `ujwalam-start.exe` (`app/studio/src/start_stub.cpp`) starts it with `CreateProcessW` and only
waits (no job object; the one job object in the code is the host's overlay helper, `app/host/src/overlay.cpp`); the
launcher's own `killChildTree` calls target its children (UI server, host, workers); `services/supervisor/slots.mjs`
ends swap slots (UI server, event core); `record-clips.mjs` and `reel-styles.mjs` end clip jobs; the installer ends
programs by pid without `/T` (`tools/package/ujwalam.iss` `CloseUnder`). A detached child is outside Node's
kill-on-close job.

`tests/posting-monitor.test.mjs` (light; 68 tests, 68 pass):
- 1, 3: a fake IPC pair: the launcher applies the toggle with its own install root and data folder for UI server
  processes run from the install, from `<data>\live\releases\ui-2` and from nowhere known (the asker's folder is never
  used); replies `handed-over`/`off` with `ok: true`; `not-started`, `not-installed`, a throwing apply (`failed`) with
  `ok: false`; a bad request (`on` not a boolean, another op) is refused; another message type is not answered.
- 1: a UI server without a launcher link, or with a closed one, gets `no-launcher`; one whose launcher never answers
  gets `no-answer`; the log text says why.

`tests/posting-monitor-detach.test.mjs` (heavy, rewritten; the real `ujwalam-posting.exe` in a staged install, the
test process as the launcher with a fake registry): 1 test, 1 pass (3.9 s).
- 1, 3, 4: the fake UI server runs from `<data>\live\releases\ui-1`, asks over real IPC and gets `handed-over`; the Run
  value written is the staged install's tray (not the release folder); the process list shows the tray as the
  launcher's child, not the server's; `killChildTree(server)` (taskkill /T): the server's worker ends, the tray and
  its monitor are the same processes (pid and creation time) and the monitor answers a ping.
- 4: the stop file is written right after the second start reports ok; the second monitor starts after the first
  monitor's end with no other start between; the second tray is taken from that monitor's parent pid. The fixtures
  end by themselves after `UJWALAM_FIXTURE_LIFE_MS`, the same constant every wait's cap is computed from.
- 2: the test's process list sets UTF-8 output. No tray, node or temp folder was left (process list and `%TEMP%`).
- `npm run lint`: 0 findings. The tray program is unchanged this round (no rebuild).
- All posting-related files serially at BelowNormal, headless (the same set as the third round without
  `kill-tree-spare`: 63 files, incl. `kill-tree` and the launcher tests `service-swap-launcher`,
  `studio-swap-launcher`, `studio-launch-d327`; the final code): 998 tests, 997 pass, 1 skip (the full package
  build), 0 fail.

## Fifth review fixes (same reviewer; the list is in the D540 entry of the decisions file)

`tests/posting-keep-posting.test.mjs` (new; 4 tests, 4 pass; classed heavy because it imports `node:child_process`
to replace its functions, it starts no process):
- 1: four quick switch sequences against a fake registry whose calls answer newest first: the Run value ends as the
  last position each time, never two registry calls at once, the first and the newest change run, the ones between
  are `superseded`. Control (a copy with a queue that runs every change at once, not committed): it fails at "the Run
  value follows the last position (true,false,true,false)". A failing change does not stop the next one.
- 1: `spawnSync`, `execSync` and `execFileSync` replaced by throwing fakes, `execFile` and `spawn` by fakes
  (`syncBuiltinESMExports`): on and off through the real `serveKeepPosting`, queue, `applyKeepPosting`, `regExe` and
  tray start: no sync call; reg.exe by its System32 path, hidden, 15 s timeout (`add`, then `query`, `delete`); the
  tray spawned detached.
- 2: `uiKeepPosting` asks `installedRoot` for the launcher's own folder; two UI server environments from
  `uiServerEnv` carry the marker and are served by the one queue with that root; the `spawnUi` source uses both.
`tests/posting-monitor.test.mjs` (68 tests, 68 pass): an open channel without the marker is no launcher.

`tests/posting-monitor-detach.test.mjs` (heavy, rewritten; 1 test, 1 pass, 4.2 s): the fake launcher
(`tests/fixtures/posting-detach/launcher.mjs`, its own Node process) starts the UI server from
`<data>\live\releases\ui-1`; the tray's parent is the launcher; on the quit file the launcher ends the UI server's
tree and exits 0; launcher, UI server and worker are gone (pid and creation time) while the tray and its monitor are
the same processes and answer a ping; no monitor ended before the stop; both monitors ended with `why: "stop"`.
Every wait is capped; the worst case of all caps is about 246 s (asserted to be at most half the 10 min guard). No
tray, node or temp folder was left (process list and `%TEMP%`).

`ujwalam-start.exe` (rebuilt, no warning), run from a scratch folder with `UJWALAM_DATA_ROOT` in scratch and a
stand-in `run-installed.mjs` that removes `UJWALAM_LAUNCH_LOG` while the stub holds it: "removed", no log left. The
same with the stub of the installed copy (read only, copied to scratch): `EPERM`, the log stays.

- `npm run lint`: 0 findings.
- All posting-related files serially at BelowNormal, headless (the fourth-round set plus `posting-keep-posting`: 64
  files, incl. `kill-tree` and the launcher tests `service-swap-launcher`, `studio-swap-launcher`,
  `studio-launch-d327`; the rebuilt studio, the final code): 1002 tests, 1001 pass, 1 skip (the full package build),
  0 fail.

## Sixth review fixes (same reviewer; after the merge of `ci/load-rework`, the CI rework renumbered D530 -> D539)

Merge `02ab7097` (`ci/load-rework` b72098b0 into this branch): 4 conflicts, each resolved by keeping both sides
(`clip_common.py run_tool` parameters, `auto-chain.mjs withScheduleLock` options, the decisions file, the handover).
Lint after the merge: one `wallclock-test` finding in `tests/py/test_clip_pipeline_reliability.py` (a D531 test the CI
rework never saw), fixed by asserting the busy reason instead of "< 10 s". Python tests `test_render_watch` (30),
`test_caption_gpu_hang` (7), `test_clip_pipeline_reliability` (4): all pass.

- 1, 5: `tests/posting-monitor-detach.test.mjs` passes (1 test, about 5 s). Two controls with a temporary copy (not
  committed): (a) it fails right after the tray and monitor start: the clean-up ends the launcher (quit file), the
  monitor (stop file) and the tray; (b) the same with the stop-file step switched off: the forced end targeted
  `ujwalam-posting.exe` and the staged `node.exe` (the monitor) by pid and creation time. Both times no
  `ujwalam-posting.exe`, no node under the temp folder and no `ujw-pdetach-*` folder were left.
- 3: `tests/posting-keep-posting.test.mjs`: with a fake clock, a UI server whose launcher never answers still waits at
  `KEEP_POSTING_ANSWER_MS - 1` ms and answers `no-answer` at `KEEP_POSTING_ANSWER_MS`; that is at least two of the
  longest apply; reg.exe gets `REG_TIMEOUT_MS`.
- 4: `tests/package-alpha.test.mjs`: the old logs past the newest 10 are checked by the pid in their name; the one of
  a running launcher stays, and goes once it ended.
- 6: every test in `tests/posting-keep-posting.test.mjs` carries the Windows-only skip.
- 7: `spawnUiServer` through a fake spawn, for the install and a swapped-in release folder: node with that folder's
  `services\studio-ui\cli.mjs`, hidden, the parent pipe and IPC channel, the base environment plus the marker plus the
  extras; the UI server's change is answered by the launcher's queue with the install root, never the release folder.
  Control (the serve call taken out for one run, restored): the test fails with `no-answer`.

- `npm run lint` (with `wallclock-test`): 0 findings.
- `node tools/run-tests.mjs` (D539 lanes, BelowNormal, headless) on 64 files: every `tests/posting-*`, the
  `studio-ui-posting*` files, `studio-qml-posting`, `kill-tree`, `parent-pipe`, the launcher tests
  (`service-swap-launcher`, `service-swap-ui-worker`, `studio-swap-launcher`, `studio-launch-d327`,
  `live-install-launcher`, `live-updates-launcher`), `package-alpha`, `run-tests`, `lint`: 41 light files 546 tests,
  546 pass; 23 heavy files 382 tests, 381 pass, 1 skip (the full package build); 0 fail.
- Seen in a worktree only, not a regression: `tests/ci.test.mjs` "build step recompiles a touched source" fails here
  because `app/spike/build` is a junction to the main checkout's build, which compiles the main checkout's
  `scenes.cpp`, not this worktree's.

## Not covered here

- The first real run on the installed app (see Status).
- The studio forwarding a real live status to a running monitor during a real stream.
