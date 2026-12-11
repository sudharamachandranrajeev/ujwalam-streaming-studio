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
| `node --test tests/auto-scenes-rotation.test.mjs` | 23 pass |
| `node --test tests/studio-ui-auto-scenes-rotation.test.mjs` | 6 pass |
| `node --test tests/scene-pack-rotation.test.mjs tests/feature-settings.test.mjs tests/auto-scenes*.test.mjs` | all pass |
| `npm run build:studio`, then `node tools/live-check.mjs` ("off air") and `node --test tests/studio-qml-show-rotation.test.mjs` | 2 pass |
| `node --test tests/studio-qml-settings.test.mjs tests/studio-qml-scene-pack.test.mjs tests/studio-qml-scenes-move.test.mjs` (no regressions) | 43 pass |
| `node --test app/host/tests/host-rotation-pack.test.mjs` | 2 pass (five scenes on H and V, second click adds nothing) |

## UNVERIFIED

- The busy threshold (`mad` 25) is the match-play p75 from one measured session
  (docs/evidence/2026-12-11-d511-brb-idle.md). It has not been checked on a live stream.
- The new layouts (Camera big, Picture in picture) have not been seen on a stream on H or V.
- The default hold times (kill streak 6 s, death 5 s, win 8 s) are guesses. The 15 s minimum dwell makes each hold
  at least 15 s.

## Open questions for the user

1. Should an action switch skip the minimum dwell time, so the hold is shorter than 15 s?
2. Should a death end the kill-chain moment? Now a running kill chain holds the death switch back.
3. Event actions run during busy play; only the timers wait. Is that right?
4. The kill streak counts only `kill` events, not `multikill`. Should `multikill` count too?
