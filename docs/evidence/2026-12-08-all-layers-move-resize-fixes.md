# Evidence — Track B: All-Layers Move, Resize, Select, Lock & Undo Fixes (2026-12-08)

- Date: 2026-12-08
- Branch: `subagent-Track-B-All-Layers-Move-Resize-Builder-self-07d55834`
- Status: **JS/UI checks & lint PASS (`109/109`); MSVC native host/studio builds & QML/host execution UNVERIFIED in isolated worktree (no `cmake`/`cl`/VS Build Tools on sandbox PATH, no `deps/`/`node_modules/` in worktree; coordinator to build & run native + QML suites after merging Track A + Track B)**

## 1. Fixes Implemented & Design Choices

1. **Alt+edge crop undo snapshot (`services/studio-ui/server.mjs:184, 1408-1413`)**:
   - Updated `pickKeys` so a `crop` property holding a plain object preserves finite numeric `{ left, top, right, bottom }` values alongside numeric placement keys (`x`, `y`, `width`, `height`, `rotation`).
   - Updated `previewSync` recording to fall back to zeroed `{ left: 0, top: 0, right: 0, bottom: 0 }` if a crop edit's `before` omitted `crop`, so `Ctrl+Z` / `Ctrl+Y` restores both geometry and crop accurately.

2. **Empty-canvas click deselect sync (`app/studio/qml/Store.qml:460-510`)**:
   - Updated `followPreview` so when `cur` is `null` on the active canvas (`cv === canvas`), it resets `pSelSent` to `activeScene ? (cv + "/" + activeScene + "/") : ""`, clears `selected`, clears `pElementFocusId` / `pElementFocusCanvases` / `selectedElement`, and calls `syncElementPreviewMode()`.
   - When `cur` is `null` on the inactive canvas (`cv !== canvas`), `followPreview` returns early so clicking empty background on the non-active preview never steals canvas focus or drops the active selection.
   - Selecting a normal OBS layer on preview clears any stale `pElementFocusId` / `selectedElement` and syncs Element Edit Mode cleanly.

3. **Lock & Managed Overlay-Host Guards Everywhere (`app/studio/qml/Store.qml`, `app/studio/qml/EditOps.qml`, `app/studio/qml/InspectorPanel.qml`, `app/host/src/studio.cpp`)**:
   - Lifted shared `overlayHostKind(layer)` and `isOverlayHostLayer(layer)` predicates onto `Store.qml` (`elements`, `live-fx`, `mascot`, `chat-spotlight`, plus generic `overlayHost === true`), and reused them across `Store.isElementsLayer`, `InspectorPanel.overlayHostBanner`, and `EditOps.nudge` / `sendNudge`.
   - `EditOps.qml`: blocked `nudge` and cleared `nudgeDx`/`nudgeDy` in `sendNudge` whenever `l.locked === true || store.isOverlayHostLayer(l)`.
   - `InspectorPanel.qml`: set `editable: !!lyr && !!place && !isOverlayHost && !lyr.locked`, guarded `apply()` against locked layers, updated `empty` message for locked layers (`"<name> is locked. Unlock it in Layers to edit its placement."`), and exposed `locked` in `probe()`.
   - `Store.qml`: guarded `syncElementPreviewMode()` (`fromLayer` and `fromPanel` on `curCv`) so hidden (`visible === false`) or locked (`locked === true`) `Elements H/V` layers never activate Element Edit Mode. Updated `setLocked` and `setVisible` to update cached `layers` and call `syncPreviewSelection()` + `syncElementPreviewMode()` immediately on RPC success.
   - `app/host/src/studio.cpp` (`layer_set_placement`): **intentionally kept unblocked on `l.locked`** (documented in function comment). Blocking `layers.setPlacement` in C++ would reject server Undo (`services/studio-ui/server.mjs` calls `layers.setPlacement` and clears history on error) whenever a user moves a layer and locks it before pressing `Ctrl+Z`. Interactive lock guards live in Preview (`preview_items` skips `l.locked`), Inspector, and `EditOps` nudge instead.

4. **Camera Pop preview selection at rest (`app/host/src/studio.cpp:3106-3108`)**:
   - Replaced `!obs_sceneitem_visible(l.item)` with `!l.visible` in `Studio::preview_items` (keeping `l.locked` skipped) so active Camera Pop layers (`alwaysVisible: false`, temporarily hidden at rest by `studio_campop.cpp`) remain selectable, movable, and resizable in preview while eye-hidden layers stay excluded.

5. **Small-layer Move vs Corner/Edge Resize & zero-size source Alt+edge (`app/host/src/preview_edit.cpp`)**:
   - Added `handle_tol(r, tol)` shrinking corner/edge hit tolerance to `std::min(tol, std::min(r.w, r.h) * 0.25)` when `r.w <= 2.5 * tol || r.h <= 2.5 * tol`, used in `down()` and `hover()` (both OBS layers and Element Edit Mode corners; `hit_rotate` keeps `tol`).
   - Updated `Editor::down()` when `m.alt` is held on an edge of a layer with `sw <= 0 || sh <= 0`: interior points (`contains`) fall back to `Mode::Move`, while points in the outer edge hit band keep the current layer selected with `Mode::None` (no drag, matching `Cursor::Arrow` in `hover()`) instead of falling through to background layers underneath.

6. **Expose `screen` and `window` in `AddLayerDialog` (`app/studio/qml/AddLayerDialog.qml`)**:
   - Added `Screen` (`screen`) and `Window` (`window`) to `kinds`, increased dialog `implicitHeight` to `480`, added a vertical `ScrollBar` on `kindList`, fetched `capture.listTargets` in `ask()`, mapped `screen` -> `display` and `window` -> `window` in `send()`, and surfaced `captureError` tooltips when targets are unavailable.

7. **V preview embed floor at narrow studio width (`app/studio/src/qml_bridge.cpp:723`, `app/host/src/methods.cpp:1048-1049`, `services/studio-ui/server.mjs:218`)**:
   - Lowered the minimum preview width floor from `160` to `120` (height remains `>= 90`) across all three validation sites (`PreviewView::embed`, host `preview.open` RPC, and UI server `HOST_CALLS['preview.open']` schema) so `vw = 153 px` at `Main.qml` `minimumWidth: 1100` remains embedded without breaking `studio-qml-layout.test.mjs`.

8. **Over-crop clamp, rotated resize cursors & V-canvas Browser overlay click-through**:
   - Clamped crop edits in `InspectorPanel.qml` (`clampedCrop`) and `Studio::layer_set_placement` (`app/host/src/studio.cpp:2910-2937`) so `left + right <= sourceWidth - 1` and `top + bottom <= sourceHeight - 1` whenever live source dimensions are `> 0`, preserving whichever opposite side was not edited and leaving offline/zero-size sources untouched.
   - Added `rotated_resize_cursor(base_sector, r.rot)` in `app/host/src/preview_edit.cpp` snapping `r.rot` to 45-degree sectors across `[SizeWE, SizeNWSE, SizeNS, SizeNESW]` in `hover()`.
   - Inspected `services/project/structure.mjs:126-130` vs `tests/project-structure.test.mjs:61` (`assert.deepEqual(o.layer.placements.v, { visible: true, x: 0, y: 0, width: 1080, height: 608 })`): changing `structure.mjs` V dimensions would break `project-structure.test.mjs` and stretch 16:9 HTML pages vertically. Instead, updated `Studio::preview_items` (`app/host/src/studio.cpp:3140-3146`) to treat top-origin, full-V-width aspect-fitted landscape `browser_source` overlays on portrait V canvases (`c->h > c->w && sw > sh && |x| < 1 && |y| < 1 && w >= 0.95 * c->w && h >= 0.9 * (c->w * sh / sw)`) as click-through under D233 while leaving small/repositioned widgets selectable and `structure.mjs` untouched.

## 2. Targeted Tests Added

- `tests/studio-ui-preview-edit.test.mjs`: `Alt+edge crop preview edit preserves before.crop in undo history and restores crop on Ctrl+Z Undo / Redo`.
- `tests/studio-qml-editing.test.mjs`: empty-canvas click deselect sync + same-row reselect + Element Edit Mode exit; lock & overlay-host nudge/Inspector guards + move-then-lock Undo + hidden/locked `Elements H` guards; `AddLayerDialog` `screen`/`window` add flow; Inspector over-crop clamp; V preview embedded at `1100x680`.
- `app/host/tests/host-preview-edit.test.mjs`: small-layer (`20x20`) center `Move` vs corner `Resize`; zero-size source `Alt+edge` outer band `Mode::None` no-fallthrough; rotated resize cursors (`45`, `90`, `-45` deg); host `layers.setPlacement` over-crop clamp.
- `app/host/tests/host-campop.test.mjs`: Camera Pop layer selectable and movable in preview at rest (`alwaysVisible: false`).
- `app/host/tests/host-browser.test.mjs`: custom `1080x608` top-origin 16:9 browser overlay on V canvas click-through to background layer (D233).

## 3. Observed Verification Results (in Isolated Worktree)

### Node Lint & Pure-JS Unit Tests (after final edits)
- Syntax check:
  `node --check services/studio-ui/server.mjs && node --check tests/studio-ui-preview-edit.test.mjs && node --check tests/studio-qml-editing.test.mjs && node --check app/host/tests/host-preview-edit.test.mjs && node --check app/host/tests/host-campop.test.mjs && node --check app/host/tests/host-browser.test.mjs` -> exit 0.
- Runnable unit & lint suites (`node --test tests/studio-ui-preview-edit.test.mjs tests/studio-ui-undo.test.mjs tests/project-structure.test.mjs tests/normal-windows.test.mjs tests/studio-ui-server.test.mjs tests/lint.test.mjs`):
  - **109/109 passed, 0 failed, 0 skipped** (`duration_ms 5332.5`).
- Repository lint (`node tools/lint.mjs`): verified again after writing this document (see final run in coordinator merge check if modified).

### Blocked / UNVERIFIED in Isolated Worktree
- **UNVERIFIED (native builds & host/QML execution)**: Inside this isolated sandbox worktree, `node app/host/tools/build.mjs` exited 1 (`cmake/cl not on PATH and VS Build Tools (vcvars64.bat) not found`), `qmllint.exe` hit sandbox `Access is denied`, `node_modules/` (`ajv` for `tests/studio-ui-alpha.test.mjs` etc.) and `deps/`/`out/` are absent, so `ujwalam-host.exe` and `ujwalam-studio.exe` were not compiled or executed here. The coordinator will build and run full `host` + `studio` + `QML` test suites (`host-preview-edit`, `host-campop`, `host-browser`, `studio-qml-editing`, `studio-qml-controls`, `studio-qml-layout`, `studio-qml-elements`, `studio-ui-alpha`) after merging Track A and Track B.
- **UNVERIFIED (interactive desktop & live stream)**: Interactive mouse dragging in visible embedded preview windows and live-stream validation remain UNVERIFIED until tested manually/live.
