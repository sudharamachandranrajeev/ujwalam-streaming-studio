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

## Tests (2026-12-11, headless, live-check "off air")

| Command | Result |
|---|---|
| `node --test tests/looks-transitions.test.mjs` | 11/11 pass (renderer, model, routes on a real UI server with a fake host) |
| `node --test` looks-routes, looks-overrides, studio-ui-transitions, studio-ui-transitions-d394, transitions-stingers, transitions-stinger-defaults, shader-transitions, realism-looks, user-looks | all pass |
| `python -m unittest tests/py/test_looks.py` | OK (new: per-canvas choice key parity with Node) |
| `npm run build:studio` | built |
| `node --test tests/studio-qml-settings.test.mjs tests/studio-qml-transitions.test.mjs` | 51/51 pass |
| commit hook quick CI (backend commit) | 9/9 pass |

## UNVERIFIED

- The real host: a random pick switching on a live scene change, and an imported clip playing from base `userluts`.
- Previews against real engine renders (see above).
- Light and night themes of the new page (built from theme tokens only; not looked at).
- The page while live (Use this one is disabled while live; the route refuses project changes while live as before).
