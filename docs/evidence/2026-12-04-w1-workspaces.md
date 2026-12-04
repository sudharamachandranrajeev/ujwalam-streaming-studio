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

## Review fixes (2026-12-04)

An independent review of 694b9d1f found the items below. Each fix has a headless probe test in
`tests/studio-qml-workspaces.test.mjs`.

| Finding | Fix | Test |
|---|---|---|
| MEDIUM: `PreviewView::embed` showed the native preview while the item was hidden (resize, host restart or a start on the saved Creation workspace) | `embed()` does nothing while `!isVisible()` and marks the view `pending`. `itemChange(ItemVisibleHasChanged)` embeds when the view is shown and it is not embedded yet or it is pending. Every show/hide of the native surface goes through `showSurface()`. `probe()` counts opens and shows made while hidden. | 3 "previews:" tests: resize on Creation, `host-restarted` on Creation, start on the saved Creation workspace. Each one asserts no show and no `preview.open` while hidden, and an embedded preview back on Streaming. |
| MEDIUM: going back to Socials called `show()` each time and lost the selection and typed drafts | Posts and YouTube views call `show()` only on the first visit and `resume()` after that. Posts `resume()` reads the list again and keeps the form (`reload(..., keepForm)`). YouTube `resume()` reads the open tab again and keeps answers that are still on their way. Traced: event title drafts were already kept by `takeOutputs`. But `show()` raised `gen` and dropped answers still on their way, which could leave `busy` stuck. | "Socials Posts" and "Socials YouTube" round-trip tests: the selected clip, a typed title and the open tab survive Streaming/Socials round trips. The YouTube account is read only once. |
| LOW: the page and the Posts or YouTube dialog both read and polled | The inline view is `opened` only while its dialog is closed. | "YouTube dialog open over the Socials YouTube tab" test, run live. The Socials test now asserts that the inline Posts view rests while the dialog is open (the old assertion that both were open is removed). |
| LOW: Ctrl+Alt+1/2/3 is AltGr on many keyboards | The workspace shortcuts are off while a text box has focus (`enabled: !win.typing`). A disabled Shortcut does not take the key, so the character reaches the text box. | The behavioural "keys:" test replaces the regex test. A new probe action `chord:` sends the keys through Qt's shortcut map, like a keyboard does. Ctrl+Alt+3 goes to Socials. Ctrl+Alt+2 with the text "²" and Ctrl+Alt+1 with "¹", typed in the Posts title, switch nothing, and the title ends in "²¹". `tools/bot-clash-check` covers only the host's global hotkeys (`host_config.h`), not window shortcuts, so the keys are not added there. |
| LOW: page Loaders built on the UI thread at once | `asynchronous: true` on `creationLoader`, `socialsLoader` and the three Socials sub-tab Loaders. An asynchronous load can run `onOpenedChanged` before `Component.onCompleted`, so `wake()` runs only when the view is not primed yet. | All workspaces tests. |

Negative check: with the preview and key fixes taken out (temporary build), the 3 preview tests failed with
"h: never shown while hidden" and the keys test failed. With the fixes back, they pass.

### The 4 studio test failures in full CI

All 4 pass on the pre-W1 build (44ba217d, exported and built separately), so W1 caused them:

- `studio-qml-layout` (2 tests at 1100x680, live): the folded workspace button "Streaming" overlapped the Tasks chip
  by 29 px. Fix: when even the folded label does not fit, the button shows only a workspaces icon (new icon
  `workspaces`). Its tip names the current workspace.
- `studio-qml-review` palette test: "review" now also matched "Go to Creation", because that command's words include
  "review", and that command came first. Fix: the palette puts commands whose title has every typed word first.
- `rareui-slice1` premium test hung: `UButton`'s crown width read effective visibility, so a hidden button measured
  narrower and the workspace bar folded and unfolded without end. Fix: the width follows `look === "premium"`.

### Other CI items

- `posting-e2e` "nothing is sent to Instagram while a stream is live": not reproduced. 48 runs, 6 at once, of this
  test and its twin in `posting-instagram-feed` gave 0 failures. Read through: the chain, the Instagram poster, the
  stories poster, the kill snaps and the announcer. All use the test clock, and the lock is per data folder. No shared
  file or real-clock path was found. Cause UNVERIFIED; not changed.
- `npm run bench` run alone: PASS.

### Results

- `studio-qml-workspaces` + `studio-qml-layout`: 47 tests, 47 pass.
- `studio-qml-review`, `rareui-slice1`, `studio-qml-palette`, `studio-qml-posts`, `posting-pt3-actions`,
  `studio-qml-youtube-window`: all pass (71 pass in the combined run; the only failures there were the
  workspaces tests on a stale build, re-run above).
- Full `npm run ci` with the fixes, studio not open, off air: 17/17 steps passed in 2613 s (test 1882 s, test-host
  527 s). The bench step was ADVISORY in CI (background CPU load 12.4 % before the start); run alone, it passed. No
  pass stamp was written, because this evidence file was edited while CI ran.

## Not run, UNVERIFIED

- Real use while live: not done (never go live without the user; no test stream here). UNVERIFIED that a switch during a real stream causes no frame drop.
- W1.5 (a test stream with the workspaces) needs the user's "start stream test".
- Visible (non-headless) look and the real native preview behaviour on a physical display when hidden and shown: UNVERIFIED, only the probe and the headless embedding were tested.
- Review fixes: a real AltGr keyboard and the icon-only workspace button on a real display were not tried (probe only).
- Full `npm run ci` (before the review fixes): not run by this track; the commit hook runs the quick checks, and the full CI runs on the hourly schedule before any push.

## Design items not done

- No per-workspace window-size memory, no drag-out of a workspace into its own window (later steps in the design).
- Growth is a button to its existing window, not inline.
