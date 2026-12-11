# Looks L1: Settings > Transition looks (D517), 2026-12-11

Branch `looks-l1`. Status: built and tested headless; not yet used in the real studio or on a stream.

## What it is

- New page Settings > Transition looks (replaces "Coming in a later update").
- Items: cut, fade, slide, swipe, wipe, fade to colour, move, the 6 shader kinds (blur zoom, light leak, motion swipe,
  glitch, heartbeat, pop), the 3 built-in stingers, and every imported element in the Transitions category.
- Each item shows only the controls its type takes in the project schema (`services/looks/transitions.mjs`
  `fieldsOf`/`controlsOf`). Wipe offers only the luma pictures the engine reports. Fade easing shows only when the
  stream-settings flag allows it.
- Per canvas (main H, portrait V): "Always this one" or "Random from the ones ticked". Reset to default per item.
- "Always this one" is the canvas transition in the project file, written through the same function as
  POST /ui/api/project/transition (`transitionApply` in server.mjs). One source of truth; the look store
  (`settings.json` > `looks.transitions`) only keeps per-item values and the per-canvas choice (`choice-h`, `choice-v`).
- Random: every scene switch on that canvas picks a ticked item (seeded pool, no repeat of the last). Move is never in
  the mix (D511 POOL_EXCLUDED_TRANSITIONS); the route refuses it. A scene's own transition still wins.
- Imported clips play as stingers from base `userluts` (`<data>/looks`), rel `elements/<file>`. Cut point default: the
  middle of the clip; the user can set it.
- Settings > Transitions keeps its controls and gains a "Customise transition looks" button. When the looks page
  changes the project transition, Settings > Transitions reloads (unless it has its own unsaved change).
- Settings data files moved from `data/looks/` to `data/look-settings/` (`categories.json`, new
  `transition-looks.json`): `data/looks/` holds realism looks only, and the L0 file there broke
  `tests/shader-transitions.test.mjs` (every file in that folder must be a realism look).

## Previews

- Stingers and imported clips: frames from their own video (the L0 file renderer).
- Every other kind: drawn offline (`services/looks/transition-render.mjs`, in a worker thread) from two test cards
  A and B with the same formulas as the engine: OBS slide/swipe (cubic in-out), OBS luma wipe (progress, softness,
  invert, with the real luma PNG from the OBS runtime), OBS fade to colour, the host easing curves
  (transition_ease.cpp), and the six `ujw_tr_*.effect` shaders ported line by line.
- NOT pixel-matched to the host. Same formulas, never compared frame by frame with an engine render. The host is not
  used for previews.
- Move is shown as a fade (it needs two real scenes); the card says so.
- Previews are made one at a time and never while live (L0 queue).

## Review fixes (2026-12-11, independent review: 1 high, 5 medium, 5 low)

- High: the package now ships `data/look-settings/*.json` and `services/looks/` (both were missing from
  `tools/package/manifest.mjs`; the installed app would have failed on every Looks page). `tests/package-alpha.test.mjs`
  asserts both, the two L0 Python files and the D519 gameplay pack.
- A failing random pick no longer stops transition sync: the canvas's own transition plays, logged once.
- A random pick the engine refuses plays a 500 ms fade at once, leaves that canvas's mix (until the mix is saved
  again) and the next pick is set at the next poll. It never enters the shared refused list of the project's own
  transitions.
- The random pick reads the engine's kinds read-only (`transitionKinds`: no project flush or load from the live poll).
  The list is dropped after 5 minutes without a successful read (engine restart).
- Imported clips are read once per change of `library.json` / `categories.json` (`importedTransitionClips`, shared by
  the routes and the Transitions panel route).
- Python `CHOICE_KEY_RE` uses `fullmatch` (Node parity; a key ending in a newline is dropped).
- Preview worker capped at 128 MB.
- The host render of game effect previews moved from `tools/fx-test.mjs` to `services/looks/host-render.mjs` (the
  installed app ships it, with `data/effects/fx-test.json`). Previews write the host data and recording in the job's
  folder in the user's data folder, never `<install>/out`; fx-test keeps `out/fx-test`. Package test 22 pass, 1 skipped
  (the full-build run, gated by UJWALAM_PACKAGE_E2E).
- The main-window Transitions panel lists imported clips ("Imported: <name>"), sent by library id; a new pick
  switches in the middle of the clip.
- On air: by D332/D394 a transition change acts while live (the Transitions panel route says "a click acts on air
  as well"). The page's "Use this one" is no longer disabled while live; a test checks that the look routes and the
  panel route act on air.

## Tests (2026-12-11, headless, live-check "off air")

| Command | Result |
|---|---|
| `node --test tests/looks-transitions.test.mjs` | 13/13 pass (renderer, model, routes on a real UI server with a fake host, refused random pick, on air) |
| `node --test` looks-routes, looks-overrides, studio-ui-transitions, studio-ui-transitions-d394, transitions-stingers, transitions-stinger-defaults, shader-transitions, realism-looks, user-looks | all pass |
| `python -m unittest tests/py/test_looks.py` | OK (new: per-canvas choice key parity with Node) |
| `npm run build:studio` | built |
| `node --test tests/studio-qml-settings.test.mjs tests/studio-qml-transitions.test.mjs` | 51/51 pass |
| commit hook quick CI (backend commit) | 9/9 pass |

## UNVERIFIED

- The real host: a random pick switching on a live scene change, and an imported clip playing from base `userluts`.
- Previews against real engine renders (see above).
- Light and night themes of the new page (built from theme tokens only; not looked at).
- The page while live on a real stream.
