# Evidence: Elements Reliability, Instant Feedback & Placement Controls (2026-12-07)

## Summary

Implemented Phase 1 (Elements Reliability & Instant Feedback) and Phase 2 (Individual Element Placement & Scale Controls) on the isolated branch workspace.

## Changes

### Phase 1 — Elements Reliability & Instant Feedback
- `app/studio/qml/ElementsPanel.qml`:
  - Added `adding` boolean guard disabling `addH`, `addV`, and `addBoth` while `POST /ui/api/elements/add` is in flight, with immediate toast status via `panel.store.say(...)`.
  - Called `panel.store.loadLayers()` immediately after `add`, `setCanvases` (when adding a canvas), `removeLayers`, and `moveLegacy` succeed so `LayersPanel` reflects `Elements H`/`Elements V` without waiting.
  - Guarded periodic `onFlagsRead` reloads with `panel.editing === ""` so open inline `Edit` drawers are not destroyed every ~20 s.
  - Added an inline notice when `live-counters` is off and `element-counter-row` or `element-goal-bar` is selected or present, with a one-click `Turn on live counters` button (`POST ui/api/flags/set { id: "live-counters", on: true }`).
  - Displayed schedule cadence (e.g. `Shows every 10 min`) on timed elements in the list.
- `services/studio-ui/elements-routes.mjs`:
  - Fixed `ensureLayers` partial-failure deadlock by inspecting `host.call('layers.list', ...)` when an element layer already exists in `.project.json` and reconciling any missing layer into the running host while off air, surfacing refusals honestly.
- `services/elements/index.mjs` & `app/host/overlay/child.mjs`:
  - Added `createMtimeCache(filePath, read)` using `statSync` (`mtimeMs` + `size`) and replaced the blind `1000 ms` TTL cache for `instances.json` and element images in `app/host/overlay/child.mjs` so studio writes appear on the very next `500 ms` poll.
- `services/elements/scheduler.mjs`, `services/overlay-server/index.mjs`, `services/overlay-server/pages/ujwalam-elements/elements.js`, `services/overlay-server/pages/ujwalam-elements/index.html`:
  - Marked hidden/unknown counters (`counter-row` with all values `null` when `missing: "hide"`, `goal-bar` with `value: null`) in `scheduleEntries` so `scheduler.mjs` does not reserve `statics` space for invisible counters.
  - Allowed newly added timed elements (`cta-pill`, `sticker`) to show once right away on first add instead of waiting a full `showEverySec` cycle, then repeat every `showEverySec`.
  - Passed `live` state in `elementsDoc` / `elementsJsonFn`; when off air (`live === false`), `elements.js` renders a subtle dashed placeholder chip (`.is-preview-placeholder`, CSS tokens only) for missing `counter-row` / `goal-bar` while still hiding missing counts on air (`live === true`).

### Phase 2 — Individual Element Placement & Scale Controls
- `services/elements/index.mjs` & `services/studio-ui/elements-routes.mjs`:
  - Extended `store.update()` and `POST /ui/api/elements/update` to accept and validate `placements` (`x`, `y` in `[0, 1]`, `scale` in `[0.25, 3.0]`, `anchor` in `tl..br` with `ml`/`mc`/`mr` aliases normalized to `cl`/`c`/`cr`, canvas keys `H`/`V` or `h`/`v`).
- `app/studio/qml/ElementsPanel.qml`:
  - Added per-canvas **Position & size** controls (`X (%)`, `Y (%)`, `Size (%)`, and `Anchor` dropdown `Top left`..`Bottom right`) inside the inline `Edit` drawer with immediate Save & live preview update.

## Verification

1. **Lint (`npm run lint`)** — PASS: `lint: 0 finding(s), 43 allow marker(s)`.
2. **Qt Studio Shell Build (`npm run build:studio` with `UJWALAM_QT_DIR` and `UJWALAM_STUDIO_BUILD`)** — PASS: `built ujwalam-studio.exe` (0 errors).
3. **Targeted Tests (`node --test tests/elements.test.mjs tests/elements-scheduler.test.mjs tests/elements-e5.test.mjs tests/elements-events.test.mjs tests/studio-ui-elements-card.test.mjs tests/studio-qml-elements.test.mjs`)** — PASS: **75/75 passed, 0 failed, 0 skipped** (including all 6 headless QML studio probe tests with 0 QML errors).
