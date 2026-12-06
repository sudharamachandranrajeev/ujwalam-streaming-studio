# Gameplay Live FX Wave 3a (D504, 2026-12-06)

Plan: `docs/plan/2026-12-06-gameplay-live-fx-plan.md` (Wave 3, overlay-driven kill, streak, death, match and frame
effects). Decision: `docs/plan/2026-10-29-v1-decisions.md` (D504). Built on top of D493 (Wave 1) and D494 (live
gameplay events + stream brake).

Status: built, validated and flash-measured headless. Not yet used on a real stream, so all live gameplay behavior
and detectors remain UNVERIFIED until a test stream with no high-severity feedback.

## What was built (17 overlay-driven effects)

| Group | Plan ID | Effect | Guard | Flag (`page: "livefx"`, default ON) | Heavy (brake L2) | Region | Trigger |
|---|---|---|---|---|---|---|---|
| A Kills | A1 | `kill-slam` | `lfx-kill-slam` | `live-fx-kill-slam` | no | `lfx-kill` | `kill`, `multikill` |
| A Kills | A4 | `spark-hit` | `lfx-spark-hit` | `live-fx-spark-hit` | yes | `lfx-center` | `kill`, `multikill` |
| A Kills | A5 | `medal-mirror` | `lfx-medal-mirror` | `live-fx-medal-mirror` | no | `lfx-center` | `medal` (non-big) |
| B Streaks | B1 | `flame-meter` | `lfx-flame-meter` | `live-fx-flame-meter` | no | `lfx-streak-bar` | `kill`, shatters on `death` |
| B Streaks | B3 | `streak-ring` | `lfx-streak-ring` | `live-fx-streak-ring` | no | `lfx-streak-badge` | `kill` milestones (3/5/7/10/15/20/25/30) |
| B Streaks | B4 | `heat-glow` | `lfx-heat-glow` | `live-fx-heat-glow` | yes | `lfx-frame` | `kill` (streak ≥ 3), cools on `death` |
| B Streaks | B5 | `stats-chip` | `lfx-stats-chip` | `live-fx-stats-chip` | no | `lfx-chip` | `kill`, `death`, `win`, `loss` (reset on `onLiveState`) |
| C Deaths | C1 | `death-scrim` | `lfx-death-scrim` | `live-fx-death-scrim` | yes | `lfx-center` | `death` |
| C Deaths | C3 | `revenge-plate` | `lfx-revenge-plate` | `live-fx-revenge-plate` | no | `lfx-center` | `revenge`, or `medal` matching Revenge |
| C Deaths | C5 | `death-counter` | `lfx-death-counter` | `live-fx-death-counter` | no | `lfx-death-chip` | `death` + chat `"F"` within 12 s (boolean match only; no chat text stored or sent) |
| D Match | D2 | `match-wipe` | `lfx-match-wipe` | `live-fx-match-wipe` | yes | `lfx-center` | `win`, `loss` |
| D Match | D3 | `match-summary` | `lfx-match-summary` | `live-fx-match-summary` | no | `lfx-center` | `win`, `loss` (queues behind `match-wipe`) |
| D Match | D4 | `mvp-crown` | `lfx-mvp-crown` | `live-fx-mvp-crown` | no | `lfx-mvp` | `mvp` (uses `opts.camera()` rect when available, safe fallback otherwise) |
| D Match | D5 | `win-ribbon` | `lfx-win-ribbon` | `live-fx-win-ribbon` | no | `lfx-ribbon` | `win`, `loss` |
| H Frames | H1 | `reactive-border` | `lfx-reactive-border` | `live-fx-reactive-border` | yes | `lfx-frame` | `kill`, `death`, `win`, `loss` |
| H Frames | H3 | `ember-atmo` | `lfx-ember-atmo` | `live-fx-ember-atmo` | yes | `lfx-frame` | `kill` (streak ≥ 2) |
| H Frames | H4/H5 | `lock-victory` | `lfx-lock-victory` | `live-fx-lock-victory` | yes | `lfx-frame` | `kill` (H4 lock-on), `win` (H5 victory gold sweep) |

Deferred by plan: host-native camera/game shader/transform & audio effects (`E1`, `E2+E3`, `F1`, `F2`) for Wave 3b;
chat games (`G1`/`G4`/`G5`) for Wave 4; clutch mode (`C4`) for Wave 5.

## Registry, guards, overlay safety & Settings

- **Registry:** 17 new core functions in `registry/functions/*.json` and 17 new presets in `registry/presets/lfx-*.json`
  with `similar` tags and schema-checked params. Validated with `tools/registry-validate.mjs`: `OK: registry valid`.
- **Guards & regions:** 7 new camera-clear regions (`lfx-kill`, `lfx-streak-bar`, `lfx-streak-badge`, `lfx-chip`,
  `lfx-death-chip`, `lfx-mvp`, `lfx-ribbon`) plus `lfx-center` and `edge`. All non-edge regions avoid the built-in
  H and V camera boxes. `MAX_MS` and `HEAVY` in `livefx.js` stay strictly synced with `data/effects/guards.json`.
- **Overlay rules:** plain `<script>` IIFE, safe DOM (`createElement`/`textContent` only, no `innerHTML`), no CDN,
  CSS token variables only (no colour literals), entrances ≤ 600 ms, exits ≤ 380 ms, runtime flash guard ≤ 3/s.
- **Settings UI:** all 17 new `live-fx-*` flags added to `data/flags.json` (`page: "livefx"`, `setting: true`,
  `default: true`, `onBy: "D504"`) and `app/studio/qml/SettingsGameFx.qml`.

## Flash measurements (headless Chrome, 30 fps)

Command:
```
node tools/live-fx-flash-test.mjs --root C:\AI\Claude\Ujwalam\legacy --only "lfx-(kill-slam|spark-hit|medal-mirror|flame-meter|streak-ring|heat-glow|stats-chip|death-scrim|revenge-plate|death-counter|match-wipe|match-summary|mvp-crown|win-ribbon|reactive-border|ember-atmo|lock-victory)" --save
```
Result: **34 runs (17 effects × H and V), worst 0 flashes/s, 0 over the limit**, all ended cleanly within their
guard budgets. Saved to `data/effects/flash-measurements.json` (`method: "frames"`).

## Verification

- `npm run lint`: **0 findings** (43 allow markers).
- `node C:\AI\Claude\Ujwalam\tools\registry-validate.mjs registry`: **OK: registry valid**.
- `node --test tests/live-fx.test.mjs tests/live-fx-feed.test.mjs tests/feature-settings.test.mjs tests/package-alpha.test.mjs`:
  **55 pass, 0 fail** (including the multi-event `onGame` simulation covering all 4 `lfx-frame` effects, preemption
  `off: true`, 10-kill shared budget safety, `kill`+`multikill`, `kill`+`death`, `medal(Revenge)`+`revenge`, throttled
  `death-f` burst, and brake L2 + `onLiveState` cleanup).
- `node --test tests/effect-guards.test.mjs`: all `lfx-*` checks pass (1 pre-existing failure on `mil-sitrep` from D500).
- `tests/studio-qml-settings.test.mjs`: updated flag count assertion (`11` -> `28`); live QML probe requires built studio exe (UNVERIFIED on screen).

## UNVERIFIED

- Real-stream appearance, detector accuracy (all CODM detectors remain `unverified`), and laptop GPU/CPU cost with Wave 3a enabled.
- QML Settings > Game effects visual layout in a built studio shell.
