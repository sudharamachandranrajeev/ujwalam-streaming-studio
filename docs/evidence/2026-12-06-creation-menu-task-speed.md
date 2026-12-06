# Creation menu and per-task speed (D496), evidence 2026-12-06

Plan: `docs/plan/2026-12-06-creation-menu-and-task-speed.md`. Decision: D496 in `docs/plan/2026-10-29-v1-decisions.md`.

## What was built

- Creation opens on a make-something menu: New reel, New BeatDrop, New long video, New snap, then Clip settings,
  Open clips folder and Review reads. Each card opens an existing flow. The render job list is no longer on the page.
- A "Queue (N)" button (running plus waiting) opens the existing task panel. Each running or waiting task there, and
  each task in the task window, has Priority (Run now, Normal, Background) and Speed or quality (Fast, Balanced,
  Best quality) buttons (`TaskPace.qml`). A task with no video shows quality disabled with its reason.
- Settings > Clips has "New tasks start with" (priority Normal or Background, quality). A change on one task does not
  touch the defaults or another task.
- Backend: control ops `priority` and `quality` on `POST ui/api/tasks/control`; the launcher persists them per job, writes
  a per-job options file, applies priority to the running process at once, and Python reads the options at every pacing
  step and at every encoder choice.

## Tests run (worktree, UJWALAM_DATA_ROOT in scratch)

| Suite | Result |
|---|---|
| `python -I -m unittest discover -s tests/py -t tests/py -p "test_job_*.py"` (incl. 8 new) | 23 OK |
| `tests/task-priority-quality.test.mjs` (8) | pass |
| `tests/task-manager-jobs.test.mjs`, `record-clips`, `clips-again`, `speed-stages` | pass |
| `tests/studio-qml-creation-menu.test.mjs` (7: menu order and count, queue panel opens, layout at 1100x680 and 1920x1080 in light and night, per-task clicks send one request for that task only, disabled quality) | pass |
| `tests/studio-qml-workspaces.test.mjs`, `studio-qml-task-window.test.mjs` | 24 pass (workspaces 18 incl. the new Creation menu assertions, task window 6) |

What the tests prove:

- Run now on a waiting job moves it behind the running job and kills nothing (node test, real queue).
- A priority change on a running job reaches a real spawned process (`os.getPriority` read back) and the options file.
- Priority and quality changes stay on their own task and survive a launcher restart.
- Run now leaves the speed stage at the Settings value (review fix); holds (gaming, live, stream) stay holds; the process class is never above Below normal; a Background child starts Idle.
- A failed options write or rename (first write, EPERM) is retried each tick, leaves no .tmp, the clipper still gets the file name, and the task says "Applying..." until it is written. A partial or missing file keeps the last good value.

## UNVERIFIED

- The QML on screen (tests are headless probes only).
- A real clip render at Fast and Best quality: sizes, times and look are not measured.
- The process class of a real ffmpeg child after a live priority change.
- Best quality (NVENC p7, higher bitrate) against the encode budget on the 6 GB laptop.
- New long video and New snap have no standalone starter in the app; their cards open the recording picker and Socials.
