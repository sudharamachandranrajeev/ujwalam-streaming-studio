# D519 gameplay rotation: evidence (2026-12-11)

Branch `d519-rotation`. Status: built and tested headless. Not yet used on a stream, so the live part is UNVERIFIED.

## What was built

- Pack `data/scene-templates/packs/gameplay-rotation`: five scenes on H and V ("Rotation: Full game", "Face focus",
  "Camera big", "Picture in picture", "Cinematic"). They are added next to the user's scenes with one click. A second
  click adds nothing (pack-present).
- Machine (`services/event-core/auto-scenes.mjs`): seeded random switch inside a range (default 30-120 s), never the
  same scene twice in a row; fixed timers (none by default); action switches for a kill streak (3 `kill` events in the
  kill-chain window), a death, and a win or MVP; busy play (picture `mad` >= 25) holds the full-game scene and the
  timers wait. Every switch passes the D511 gates and is logged.
- Runner and route (`services/studio-ui/auto-scenes.mjs`): POST `/ui/api/auto-scenes/rotation`, with every part
  checked before any part is saved. Flag `auto-scenes-rotation` (default on, a Settings switch).
- Settings > Show: a "Gameplay rotation" section with the switch, "Add gameplay scenes", the range, scene ticks,
  timers, action rules and the motion rule.

## Tests (commands and results)

| Command | Result |
|---|---|
| `node --test tests/auto-scenes-rotation.test.mjs` | 31 pass (after the review fixes) |
| `node --test tests/auto-scenes-rotation.test.mjs tests/auto-scenes*.test.mjs tests/studio-ui-auto-scenes*.test.mjs tests/feature-settings.test.mjs tests/scene-pack-rotation.test.mjs` | 96 pass |
| `node --test tests/studio-ui-auto-scenes-rotation.test.mjs` | 6 pass |
| `node --test tests/scene-pack-rotation.test.mjs tests/feature-settings.test.mjs tests/auto-scenes*.test.mjs` | all pass |
| `npm run build:studio`, then `node tools/live-check.mjs` ("off air") and `node --test tests/studio-qml-show-rotation.test.mjs` | 2 pass |
| `node --test tests/studio-qml-settings.test.mjs tests/studio-qml-scene-pack.test.mjs tests/studio-qml-scenes-move.test.mjs` (no regressions) | 43 pass |
| After the review fixes: `npm run build:studio`, live-check "off air", `node --test tests/studio-qml-show-rotation.test.mjs tests/studio-qml-settings.test.mjs` | 37 pass |
| `node --test app/host/tests/host-rotation-pack.test.mjs` | 2 pass (five scenes on H and V, second click adds nothing) |

## UNVERIFIED

- The busy threshold (`mad` 25) is the match-play p75 from one measured session
  (docs/evidence/2026-12-11-d511-brb-idle.md). It has not been checked on a live stream.
- The new layouts (Camera big, Picture in picture) have not been seen on a stream on H or V.
- The default hold times (kill streak 6 s, death 5 s, win 8 s) and the 4 s action floor are guesses to tune on a
  stream.

## Review fixes (independent review, no HIGH; behaviour proposed to the user as defaults)

1. Actions and the switch that ends a hold use a 4 s floor (`rotation.actionFloorSec`), not the 15 s dwell. Random
   switches and a timer's start keep the dwell. `holdLimits.minSec` 4, `timers.forMinSec` 5, so "for N s" stays N s.
2. A death or a match end resets the streak count and ends the kill-chain moment.
3. Actions still switch in busy play; a hold that ends while busy goes back to the full-game scene.
4. `multikill` counts as two kills toward the streak.
5. An action blocked by a gate is dropped, not run late (logged, and said in Settings).
6. The motion rule off never freezes the timers. BRB is never delayed by the dwell. A timer edited live starts over.
   A random time that passed during busy play or a pause fires at once when it ends.
7. The runner caches the rotation picks per project and settings-file change (the poll runs every 2 s).
8. Settings > Show: the timer, action and motion rows wrap at large font sizes; check boxes grow with their text.

## Open questions for the user

The five defaults above (1-5) were proposed to the user; they stay open until the user agrees.
