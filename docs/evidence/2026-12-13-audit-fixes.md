# Routine check fixes and previews while the studio runs (D527)

Date: 2026-12-13. Result: **PASS** for the unit tests below; the studio probe tests and the C++ bridge are
**UNVERIFIED** (no studio build in this worktree; building was out of scope while the live studio runs). Every live
item is **awaiting live test** (nothing was tried on a real stream).

Branch: `fix/audit-2026-12-13` (from `integrate/2026-12-13`). Tests ran one file at a time, as the resource guard
allowed while the studio ran on the same PC.

## What changed

| Item | Change | Test |
|---|---|---|
| Word Slam moderation | **Not a wiring bug, not built.** The event core has no chat delete, ban or timeout event kinds (`services/event-core/model.mjs` KIND_FIELDS), the Streamer.bot map has no rows for them, and event ids are made by the core, not platform message ids. Removing a word by message needs new event kinds first. | none |
| Element pops after an overlay restart | `element-pops.json` carries a start id per process; the page clears its seen list when it changes and keeps only the seqs still in the reply; poll 250 ms (was 100) with a busy guard. The SITREP and Mission pages key differently and are not affected. | `tests/element-pops.test.mjs` |
| Automatic theme | A pack switched off while its theme is on air: picked again (automatic on and live) or cleared. A pick of the theme on air counts as done (its time is updated, no rev change) and logs one line per reason. | `tests/studio-ui-auto-theme.test.mjs` |
| Theme CSS | `theme-follow.js` links the theme sheet again (with a cache-buster) once per unknown theme id; the old sheet stays until the new one loads. `liveThemes()` is cached until a theme file's name, size or time changes. | `tests/theme-css-follow.test.mjs`, `tests/overlay-themes.test.mjs` |
| Lighter: camera pop frame | Polls 100 ms when idle and 33 ms during a pop (busy guard kept). 100 ms, not the suggested 500 ms: 500 ms would miss most of the 560 ms entrance that runs with the camera grow. | `tests/campop-frame-poll.test.mjs`, `tests/campop.test.mjs` |
| Lighter: elements.json | Built again only when an input changes (catalogue, instances, handles, images, now playing, counts, events, scheduler state); timed elements are never cached. Same bytes as a fresh build. | `tests/elements-json-cache.test.mjs`, `tests/elements.test.mjs`, `tests/elements-scheduler.test.mjs` |
| Lighter: chat spotlight | Draws frames only while a card has timers left (was every frame forever). | `tests/chat-spotlight-loop.test.mjs`, `tests/chat-spotlight.test.mjs` |
| Lighter: theme polling | 2 s while the page is shown, 5 s while hidden, at once when shown again. | `tests/theme-css-follow.test.mjs` |
| Previews while the studio runs | Preview H and Preview V open the overlay page in the browser (127.0.0.1 only): game effect looks and each effect row on Settings > Game effects (Listen on the kill stinger row), chat spotlight styles, storms and the charge, the alert box, the element page, the Mission page and the mascot, and a colour swatch plus Preview H/V per stream theme. `GET /ui/api/overlay-preview` builds the address from each look's own preview job (the saved values); the bridge (`openOverlayPreview`) checks it again. | `tests/overlay-preview-routes.test.mjs`; probe tests UNVERIFIED |
| Word Slam preview | **Skipped.** The page has no demo mode (only a manual test clock that does not animate); adding one means changing `wordslam.js`, which was out of bounds. | none |
| Docs | TP3 line corrected (built, commit 77cc6c6c); D527 added. | none |

Why previews were missing in 1.0.23: the D517 look previews render on a headless host that waits while the studio's
engine runs (`services/looks/previews.mjs` engine renderers), so with the studio open they never came.

## Commands and results

```
node --test tests/element-pops.test.mjs
ℹ tests 23
ℹ pass 23
ℹ fail 0

node --test tests/studio-ui-auto-theme.test.mjs
ℹ tests 12
ℹ pass 12
ℹ fail 0

node --test tests/theme-css-follow.test.mjs
ℹ tests 3
ℹ pass 3
ℹ fail 0

node --test tests/overlay-themes.test.mjs
ℹ tests 8
ℹ pass 8
ℹ fail 0

node --test tests/campop-frame-poll.test.mjs
ℹ tests 1
ℹ pass 1
ℹ fail 0

node --test tests/campop.test.mjs
ℹ tests 19
ℹ pass 19
ℹ fail 0

node --test tests/elements-json-cache.test.mjs
ℹ tests 4
ℹ pass 4
ℹ fail 0

node --test tests/elements.test.mjs
ℹ tests 53
ℹ pass 53
ℹ fail 0

node --test tests/elements-scheduler.test.mjs
ℹ tests 2
ℹ pass 2
ℹ fail 0

node --test tests/chat-spotlight-loop.test.mjs
ℹ tests 1
ℹ pass 1
ℹ fail 0

node --test tests/chat-spotlight.test.mjs
ℹ tests 17
ℹ pass 17
ℹ fail 0

node --test tests/overlay-preview-routes.test.mjs
ℹ tests 8
ℹ pass 8
ℹ fail 0

node --test tests/looks-chat-overlays.test.mjs
ℹ tests 18
ℹ pass 18
ℹ fail 0

node --test tests/looks-effects.test.mjs
ℹ tests 19
ℹ pass 19
ℹ fail 0

node --test tests/looks-mission-scenes.test.mjs
ℹ tests 17
ℹ pass 17
ℹ fail 0

node --test tests/studio-qml-settings.test.mjs
node --test tests/studio-qml-stream-theme.test.mjs
ℹ tests 0   (each: the suite skips, "studio shell not built")

node tools/lint.mjs <the 33 changed and new files>
lint: 0 finding(s), 0 allow marker(s), in 4.5s

node tools/lint.mjs
lint: 0 finding(s), 45 allow marker(s), in 218.3s
```

`tests/overlay-preview-routes.test.mjs` includes one test through the real studio server (`createStudioServer` with
the fake host answering `overlay.status`): a signed-in GET gets the live effects and theme panel addresses, a request
without a session is refused.

## Not checked

- UNVERIFIED: `tests/studio-qml-settings.test.mjs` (new test "Settings previews while the studio runs (D527)") and
  `tests/studio-qml-stream-theme.test.mjs` (new swatch and Preview test). They need the built studio shell; it is not
  built in this worktree, so they skip.
- UNVERIFIED: `QmlApi::openOverlayPreview` in `app/studio/src/qml_bridge.cpp` was not compiled. Its rules are the
  same as `PREVIEW_PATH_RE` / `PREVIEW_QUERY_RE` in `services/studio-ui/overlay-preview-routes.mjs`, which the route
  test checks. Unlike the first ask, the query may hold `,` and `%XX` escapes: the storm, charge and alert queries
  carry comma lists encoded as `%2C`, and would be refused otherwise.
- UNVERIFIED: that a browser plays the kill sounds on Listen without a click in the tab (browser autoplay rules may
  hold the sound until the tab is clicked).
- Not tried in a real browser beside the running studio, and not on a real stream: awaiting live test.
- The Mission and mascot previews show what is saved now (the page reads the store), not the card that was clicked.
- Commits: the pre-commit hook's quick CI runs `build`, `build-host` and `build-studio`, which need native build
  folders this worktree does not have; native builds were not allowed, so the work is left uncommitted.
