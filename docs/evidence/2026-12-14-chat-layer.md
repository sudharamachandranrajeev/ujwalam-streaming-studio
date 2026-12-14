# Evidence: chat layer with 8 animated styles (D535, 2026-12-14)

Decision: D535 in `docs/plan/2026-10-29-v1-decisions.md`. Research and styles: `docs/plan/2026-12-14-chat-layer-themes.md`.

## Tests (run one file at a time, `UJWALAM_HEADLESS=1 node --test --test-concurrency=1 <file>`, 2026-12-14)

| File | Result |
|---|---|
| tests/chat-layer.test.mjs (new) | 17 tests, 17 pass |
| tests/feature-settings.test.mjs | 8 / 8 pass (chat-layer added to the Settings toggles) |
| tests/flags.test.mjs | 10 / 10 pass (D535 names `chat-layer` ON by default) |
| tests/test-broadcast.test.mjs | 13 / 14 pass; the 1 fail is the registry check, see below |
| tests/overlay-server.test.mjs | 22 pass, 1 skipped |
| tests/overlay-root.test.mjs | 1 / 1 |
| tests/looks-chat-overlays.test.mjs | 18 / 18 |
| tests/looks-l3b-ports.test.mjs | 14 / 14 |
| tests/looks-routes.test.mjs | 13 / 13 |
| tests/looks-overrides.test.mjs | 10 / 10 |
| tests/looks-effects.test.mjs | 19 / 19 |
| tests/rareui-slice0.test.mjs | 12 / 12 |
| tests/elements.test.mjs | 52 / 53; the 1 fail is the registry check |
| tests/elements-e6.test.mjs | 18 / 18 |
| tests/registry.test.mjs | 12 / 14; the 2 fails are the registry check |
| tests/registry-layer-effects.test.mjs | 1 / 1 |
| tests/scene-builder-build.test.mjs | 20 / 20 |
| tests/scene-scenarios.test.mjs | 40 / 40 |
| tests/project-scene-preset.test.mjs | 13 / 14; the 1 fail is the registry check |
| tests/studio-ui-server.test.mjs | 40 / 40 |
| tests/studio-ui-flags-feedback.test.mjs | 16 / 16 |
| tests/guide.test.mjs | 14 / 14 |
| tests/live-fx.test.mjs | 26 / 26 |
| tests/word-slam.test.mjs | 21 / 21 |
| tests/studio-qml-settings.test.mjs, tests/studio-qml-shell.test.mjs | skipped: the studio shell is not built in this worktree |

The registry check fails in this worktree only because `legacy/` (gitignored, private) is not in the worktree: every
message is "legacySource ... does not exist on disk", for all presets, not only the new ones. The same validator with
the main checkout as repo root passes: `node tools/registry-validate.mjs registry <main checkout>` printed
"OK: registry valid". Lint: `node tools/lint.mjs` printed "0 finding(s)".

What `tests/chat-layer.test.mjs` covers:

- Page logic: the same 8 styles in the page, the function enum, the presets and the Settings data; each style has CSS
  and a preview hint. Entrances under 600 ms and exits under 400 ms, also every ms value in the page CSS. The neon
  flicker has 2 dips and starts at most once a second.
- Safe page: no markup sinks, no links, no remote loads, no colour literals. Text: control and direction marks
  stripped; names capped at 24 characters and messages at 180. Markup and links in chat are shown as plain text.
- Feed and filters: Twitch, YouTube and Kick envelopes are read, roles come from badges, anything else is ignored.
  "!" commands and bot names are hidden, roles get a tag. Options: the address wins over the saved look, then the
  defaults, every value clamped. List: at most `lines`, holdSec leave and exit, the switch hides the list. Demo
  messages use placeholder names only.
- Routes and persistence: save, refuse and reset work. The values survive a new route instance (a restart) and
  other settings.json keys are kept. The page reads them through `/_ujwalam/looks.json?page=chat`.
- add-layers: Chat H and Chat V go to each ticked scene at the default places, once only, never while live. The layer
  URL carries `sbPath=/display`. The preview route gives the page address with `demo=1`.
- Placement: H holds the user's mark, stays clear of the aiming middle and above the ticker. V holds the mark, stays
  above the ticker and inside the Shorts safe zone left and right.

## Pictures (gitignored)

`docs/evidence/private/chat-layer/<style>-h.png` and `-v.png`, 16 pictures: the real page (`demo=1`, placeholder
chat) in headless Edge at low priority, drawn on a whole canvas (1920x1080 and 1080x1920) over a neutral test card,
the box at the default place with a dashed edge. Checked by eye. Two fixes came from them:

- Lines squashed when the list was full (holo-scan cut the last text line): `.msg { flex: none }` now pushes the
  oldest line out over the top instead.
- The comic halftone dots made the words hard to read: the dots now show only toward the bubble's end.

Short capture budgets caught some lines mid-entrance (faded or half wiped); a 12.5 s budget shows them settled.

## Not verified (UNVERIFIED)

- The Settings page (QML) did not run: the studio shell is not built here. The in-dialog preview and the "Play it in
  the browser" buttons were not tried. `openOverlayPreview` (D527) is not in this branch's base.
- The default places were not checked against the user's real scenes, and the look not on a real stream.
- The CODM HUD zones are unverified data.
