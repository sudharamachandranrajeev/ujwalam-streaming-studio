# W1 workspaces: bar, Creation page, Socials page (D477)

Date: 2026-12-04. Plan: docs/plan/2026-12-03-workspaces-design.md, steps W1.1 to W1.4.

## What was built

- W1.1 Workspace bar. `WorkspaceTabs.qml` sits in the On Air bar after the brand: three buttons (Streaming, Creation, Socials) with tips. When the bar is too narrow the three fold into one button with a menu, so nothing overlaps. The choice is saved as `ui.workspace` in settings (allowed while live, like `ui.guide`) and read back at start. Keys: Ctrl+Alt+1/2/3 (Ctrl+1..9 stay the scene keys). Three "Go to ..." commands in the palette.
- Streaming is the old layout. The panels keep their ids and anchors; off Streaming they are hidden, not moved.
- W1.2 Creation page (`CreationPage.qml`, `ClipLibrary.qml`, `TaskView.qml`). Jobs and progress (the task manager list), buttons for clips from a recording, BeatDrop, Review, the clips folder and Settings > Clips, and a finished-clips list read from the existing `ui/api/posts` route (no new data source).
- W1.3 Socials page (`SocialsPage.qml`). Posts, Schedule and YouTube as inline sub-tabs; Growth stays a window opened by a button. `PostsView.qml`, `YoutubeView.qml`, `TaskView.qml` are the content of the old dialogs, extracted; `PostsWindow`, `YoutubeWindow`, `TaskWindow` are now thin wrappers, so the palette, the More menu and the On Air bar still open the dialogs. `ScheduleView` got `inline`, `ScheduleCenter` got `hosted` (read and refresh only while shown).
- W1.4 Live guard. A strip on the Creation page says "Off air. Clip jobs start as soon as you ask." or "You are live. Clip jobs wait and start after the stream; you can queue them now." (same height, no jump). The existing clip queue already starts jobs only when nothing is recording or live. A switch only posts to `ui/api/settings`: no host call, no output change, no process restart.

## Preview decision

The previews stay alive and are hidden off Streaming (`visible: false`), not destroyed. `PreviewView` (qml_bridge.cpp) hides its native child window when the item is invisible and keeps it attached. Destroying it would close and re-open the host's preview on every switch, which costs a GPU surface and risks a flicker on air. Tested: after Streaming, Creation, Streaming there are exactly two `preview.open` calls (H and V), no more.

## Tests

- `tests/studio-qml-workspaces.test.mjs`: 4 source/settings tests and 8 headless probe tests (three tabs and tips, default Streaming layout, folded menu at a small size with no overlaps, Creation contents, Socials contents and dialogs, palette "Go to Creation" and Posts dialog, saved choice across restart, live guard writes only reads to the host, Creation live strip). Result: 12 pass, 0 fail.
- Affected existing tests, run one at a time: see the results table below.
- Probe helper `tests/helpers/qml-probe.mjs` now also returns the process output.
- `tests/posting-pt3-actions.test.mjs` reads `PostsView.qml` (the content moved).

Commands (headless, BelowNormal, studio not live):

    node tools/live-check.mjs
    node app/studio/tools/build.mjs
    UJWALAM_HEADLESS=1 node --test --test-concurrency=1 tests/studio-qml-workspaces.test.mjs ...

## Results table

One run, 12 files in sequence: studio-qml-workspaces, studio-qml-posts, studio-qml-youtube-window, studio-qml-youtube-channels, studio-qml-task-window, studio-qml-schedule-manager, studio-qml-palette, posting-pt3-actions, guide, studio-theme-members, studio-qml-growth, studio-qml-socials. Result: 88 tests, 88 pass, 0 fail, about 20 minutes. The headless launches printed nothing on stderr (no QML warnings).

## Not run, UNVERIFIED

- Real use while live: not done (never go live without the user; no test stream here). UNVERIFIED that a switch during a real stream causes no frame drop.
- W1.5 (a test stream with the workspaces) needs the user's "start stream test".
- Visible (non-headless) look and the real native preview behaviour on a physical display when hidden and shown: UNVERIFIED, only the probe and the headless embedding were tested.
- Full `npm run ci`: not run by this track; the commit hook runs the quick checks, and the full CI runs on the hourly schedule before any push.

## Design items not done

- No per-workspace window-size memory, no drag-out of a workspace into its own window (later steps in the design).
- Growth is a button to its existing window, not inline.
