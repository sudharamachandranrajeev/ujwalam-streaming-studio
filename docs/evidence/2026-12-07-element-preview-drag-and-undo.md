# Evidence — Direct Native Preview Drag & Resize for Elements + Reliable `Ctrl+Z` Undo Everywhere (2026-12-08)

- Date: 2026-12-08
- Branch: `subagent-Element-Drag-and-Undo-Pro-Builder-self-5db205b1`
- Result: **PASS (headless builds, C++ host preview-edit simulation, studio-ui routes, elements unit tests, Qt Quick headless probes, and lint passed; interactive desktop mouse drag/focus and rendered element outline/handle visuals on a live window remain UNVERIFIED until tested manually/live)**

## 1. Scope Implemented

### Part 1 — Reliable `Ctrl+Z` / `Ctrl+Y` Undo Everywhere
1. **Flush `preview.edits` on edit routes & element placement undo/redo (`services/studio-ui/server.mjs`, `services/studio-ui/edit-history.mjs`)**:
   - `syncPreviewEdits()` pulls new host edits (`preview.edits` since `previewSeen`) on demand; `GET /ui/api/edits`, `POST /ui/api/edits/undo`, and `POST /ui/api/edits/redo` now `await syncPreviewEdits()` first (before popping/peeking the undo/redo stack) so `Ctrl+Z` immediately captures and reverts even a just-finished drag before the background status poll runs.
   - Added `'elements.setPlacement'` to `UNDOABLE` in `services/studio-ui/edit-history.mjs` and handled undo/redo in `services/studio-ui/server.mjs` (updating `elementStore` via `applyStoredPlacement` and re-syncing `preview.setElementBoxes`).
2. **Immediate Undo state sync, `ApplicationShortcut` `Ctrl+Z`, and preview child-focus handoff (`app/studio/qml/Store.qml`, `app/studio/qml/Main.qml`, `app/studio/qml/EditOps.qml`, `app/studio/qml/ElementsPanel.qml`, `app/host/src/preview.cpp`, `app/studio/src/qml_bridge.{h,cpp}`)**:
   - `Store.qml` calls `edit.loadEdits()` immediately alongside `loadLayers()` / `elementsChanged()` whenever `ed.seq !== pPreviewSeq`.
   - `ElementsPanel.qml` refreshes `panel.store.edit.loadEdits()` when `save()` succeeds.
   - `Main.qml` sets `context: Qt.ApplicationShortcut` on `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z` `Shortcut` delegates while keeping `enabled: !win.typing` so focused text boxes keep their own `Ctrl+Z`.
   - `app/host/src/preview.cpp` adds `ensure_studio_focus(w)` on embedded child `WM_LBUTTONDOWN` / `WM_LBUTTONUP` / `WM_SETFOCUS` (preserving `WM_MOUSEACTIVATE` -> `MA_NOACTIVATE`), and `app/studio/src/qml_bridge.{h,cpp}` clears stale `activeFocusItem` and restores activation/focus to the visible studio `QQuickWindow` on `WM_PARENTNOTIFY` / `WM_LBUTTONDOWN` / `WM_SETFOCUS`.

### Part 2 — Direct Native Preview Drag & Resize for Individual Elements
1. **Host RPC `preview.setElementBoxes` & isolated Element Edit Mode (`app/host/src/methods.cpp`, `app/host/src/preview_edit.{h,cpp}`, `app/host/src/preview.cpp`)**:
   - Registered `preview.setElementBoxes { canvas, active, selected?, boxes: [{ id, x, y, width, height }] }` with strict parameter validation (`<= 64` unique non-empty ids, finite bounds).
   - When `active` is true on a canvas in `pedit::Editor`, `down()` and `hover()` hit-test only element `boxes` and never fall through to Game Capture or other OBS layers underneath.
   - Corner handles resize proportionally using dominant-delta scaling (clamped cleanly to `[min_f, max_f]` with `>= 8` px max side and `<= 12x`), interior drags move `(x, y)` (with optional snapping), edge/rotate handles are disabled, `up()` emits `{ seq, kind: "element", elementId, canvas, placement, before }` into `preview.edits`, and `draw_element_outlines` / `draw_selection` render subtle outlines + active selection/corner handles in `app/host/src/preview.cpp`.
   - `--test-hooks` `preview.editSim` supports Element Edit Mode identically.
2. **Studio-UI & QML wiring (`services/elements/index.mjs`, `services/studio-ui/elements-routes.mjs`, `services/studio-ui/backends.mjs`, `services/studio-ui/server.mjs`, `ui/js/app.js`, `app/studio/qml/Store.qml`, `app/studio/qml/ElementsPanel.qml`, `app/studio/qml/InspectorPanel.qml`, `app/studio/qml/EditOps.qml`)**:
   - Added `DEFAULT_CANVAS_SIZE`, `elementPixelBox`, `elementPixelBoxes`, and `placementFromPixelBox` in `services/elements/index.mjs`.
   - Added `POST /ui/api/elements/preview-mode`, per-canvas `modeState`, `syncPreviewBoxes`, `applyPreviewPlacement`, `applyStoredPlacement`, and `onPlacementEdit` in `services/studio-ui/elements-routes.mjs`, plus `clearPreviewMode()` when `elements` flag disables.
   - `Store.qml` activates Element Edit Mode when `Elements H`/`V` is selected in `LayersPanel.qml` or an element is picked/opened in `ElementsPanel.qml`, disables it when switching to a normal OBS layer, and handles `previewSelection` / `previewEdit` `{ kind: "element" }` live updates.
   - Updated `InspectorPanel.qml` `Elements H`/`V` banner text to `"Drag or resize any element directly on the preview, or fine-tune its position in the Elements panel. Press Ctrl+Z to undo."`.

## 2. Exact Verification Commands & Observed Results

### Builds
- Host:
  `$env:UJWALAM_OBS_RUNTIME='<obs-runtime>'; $env:UJWALAM_OBS_SOURCE='<obs-source>'; npm run build:host` -> exit 0 (`built <worktree>\out\host\build\ujwalam-host.exe`).
- Studio shell (re-run after final QML edit):
  `$env:UJWALAM_QT_DIR='<qt-dir>'; npm run build:studio` -> exit 0 (`built <worktree>\out\studio\build\ujwalam-studio.exe`).

### Lint
- `npm run lint` -> exit 0 (`lint: 0 finding(s), 43 allow marker(s)`).

### Regression & Unit Tests (run after final code and test edits)
```text
$env:UJWALAM_OBS_RUNTIME='<obs-runtime>'; $env:UJWALAM_QT_DIR='<qt-dir>'; $env:UJWALAM_CLIP_ROOT='<main-repo>'; node --test app/host/tests/host-preview-edit.test.mjs tests/studio-ui-preview-edit.test.mjs tests/studio-qml-editing.test.mjs tests/studio-qml-elements.test.mjs tests/elements.test.mjs
```
Observed output:
```text
tests 142
suites 2
pass 142
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 773711.2096
```

Additional unit tests passed earlier after final JS/C++ edits (with `node_modules` and `legacy` junctions linked in the worktree for registry/ajv resolution):
- `node --test tests/elements.test.mjs tests/studio-ui-elements-card.test.mjs` -> `50/50 passed, 0 failed`.
- `node --test tests/studio-ui-preview-edit.test.mjs tests/studio-ui-undo.test.mjs tests/normal-windows.test.mjs` -> `17/17 passed, 0 failed`.

## 3. Unverified / Limits

- **UNVERIFIED (desktop interactive & visual)**: Tests ran headless (`--headless` / `UJWALAM_HEADLESS=1` offscreen, `preview.editSim` for host pointer simulation, and `QWindowSystemInterface::handleShortcutEvent` for Qt shortcuts). Interactive Win32 mouse dragging, `WM_LBUTTONUP` / `WM_PARENTNOTIFY` focus handoff across the real embedded HWND border, D3D11 visual outline/corner-handle rendering of `draw_element_outlines`, and live stream end-to-end verification remain UNVERIFIED until manually tested in a visible Studio session.
- **Note on `.claude/hooks/keep-going.mjs`**: Left modified and unstaged in the worktree per instructions.
