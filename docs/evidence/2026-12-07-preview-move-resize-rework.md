# Evidence — Phase 3 Native Preview Move & Resize Rework (2026-12-07)

- Date: 2026-12-07
- Result: **PASS (offline/headless builds, host simulation, server sync, and Qt Quick probes passed; real interactive mouse drag on screen and live stream use UNVERIFIED until tested manually/live)**

## 1. Root Causes Fixed & Scope

1. **Overscan margin around the canvas in embedded & standalone previews (`app/host/src/preview_edit.h`, `app/host/src/preview_edit.cpp`, `app/host/src/preview.cpp`, `app/host/src/methods.cpp`, `app/studio/qml/PreviewArea.qml`)**:
   - Added `pedit::kOverscanLpx = 32.0` logical px around the fitted 16:9 / 9:16 canvas rectangle in `pedit::fit_view(client_w, client_h, canvas_w, canvas_h, dpi, overscan_lpx)` so corner, edge, and `24` lpx offset rotate handles (`+6` lpx diamond, `+8` lpx hit tolerance) remain 100% visible and clickable inside the viewport even on full-canvas (`0, 0, 1920, 1080`) or edge-touching layers.
   - Updated `draw_cb` in `app/host/src/preview.cpp` to draw the canvas frame inside `(vx, vy, vw, vh)`, draw a subtle 1 lpx boundary frame when overscan/letterbox is present, and set the full-viewport orthographic projection `gs_ortho(-vx*bw/vw, (cx-vx)*bw/vw, -vy*bh/vh, (cy-vy)*bh/vh, -100, 100)` so `draw_selection` and `draw_guides` render cleanly into the overscan margin without clipping.
   - Updated `PreviewArea.qml` (`readonly property int overscan: 32`) so both `H` and `V` preview containers reserve the 32 lpx margin while keeping equal canvas heights.
   - Updated `preview.editSim` (`app/host/src/methods.cpp`) to pass `dpi` into `pedit::fit_view(...)` directly.

2. **`Editor::down` `"busy"` mutex preservation (`app/host/src/preview_edit.cpp`, `app/host/src/studio.h`, `app/host/src/studio.cpp`, `app/host/src/preview.h`, `app/host/src/methods.cpp`)**:
   - Mirrored `Editor::refresh`: `Editor::down` now returns `false` immediately when `be_.layers` returns `!ok && scene == "busy"`, leaving existing `sel_[canvas]` and `sel_seq_` intact instead of clearing selection.
   - Added `--test-hooks` `busy: true` step support in `preview.editSim` running through `Previews::run_on_ui` so `Previews::on_ui_thread()` triggers the non-blocking `preview_items(..., wait = false)` path in tests.

3. **Aspect-locked corner resize shrinking (`app/host/src/preview_edit.cpp`)**:
   - Replaced `std::max(nw / s.w, nh / s.h)` in `pedit::drag()` with dominant-delta ratio scaling (`std::fabs(rx - 1.0) >= std::fabs(ry - 1.0) ? rx : ry`, clamped to `min_f = std::max(1.0 / s.w, 1.0 / s.h)`) so dragging any corner inward shrinks smoothly along every axis instead of stalling whenever one axis remains `>= 1.0`.

4. **Shared full-canvas overlay host selection UX (`app/studio/qml/Store.qml`, `app/studio/qml/InspectorPanel.qml`, `app/host/src/model.h`, `app/host/src/model.cpp`, `app/host/src/studio.h`, `app/host/src/studio.cpp`)**:
   - `model::Source` and `Studio::layer_json` now expose `overlayHost: true` and `overlayRel` for the four shared full-canvas overlay pages (`ujwalam-elements/index.html`, `ujwalam-live-fx/index.html`, `ujwalam-mascot/index.html`, `ujwalam-chat-spotlight/index.html`).
   - `Store.qml:sendPreviewSelection` distinguishes `INVALID_PARAMS` (`RPC_-32602` / non-preview-editable layer) from transient `CONFLICT` (`RPC_-32009` dragging/live/busy), clearing the host selection box without queuing a 2 s retry loop or bouncing `selected` back to the previous layer.
   - `InspectorPanel.qml` displays `inspectorOverlayBanner` (`inspectorOverlayBannerText`) with plain-English guidance (including *"This full-canvas overlay layer holds your individual elements. To move or resize an element, open the Elements panel and click Edit."*) instead of broken box handles when an overlay host layer is selected.

5. **H/V cross-canvas selection & edit sync (`app/studio/qml/Store.qml`)**:
   - Updated `pollStatus()` and `followPreview()` so clicking or dragging a layer on the other canvas (`previewSelection.seqs` or `previewEdit.canvas`) automatically syncs `store.canvas`, updates `selected` and `pSelSent` without echoing back to `preview.select`, and reloads `loadLayers()` on the target canvas (including V-only or H-only layers).
   - Fixed `pPreviewSeq` initialization (`< 0` initialized from poll 0) so the very first preview drag after launch triggers `loadLayers()` and cross-canvas sync.

6. **Focused `InspectorPanel.qml` input protection + per-layer `Lock` toggle (`app/studio/qml/InspectorPanel.qml`, `app/studio/qml/LayersPanel.qml`, `app/studio/src/icons.{h,cpp}`, `app/studio/src/qml_studio.cpp`, `app/host/src/{model,studio,methods}.*`, `services/studio-ui/{server,project-sync,backends}.mjs`)**:
   - `InspectorPanel.qml:render(force)` preserves any `UField` with `activeFocus === true` across background `onShownChanged` updates for the same target (`scene/canvas/layer`), updating only unfocused fields; switching target or clicking Undo forces a full refresh.
   - Added `lock:<id>` (`UIconButton` with `"lock"`/`"unlock"` QPainter icons) to `LayersPanel.qml`, backed by `layers.setLocked` RPC, `project-sync.mjs` persistence (`layer.locked` in project JSON), `backends.mjs` fake support, and `locked` layer skipping in `Studio::preview_items`.

## 2. Exact Verification Commands & Real Output

### Lint
```text
npm run lint
```
Output:
```text
lint: 0 finding(s), 43 allow marker(s), in 22.4s
```

### Host & Studio Builds
```text
$env:UJWALAM_OBS_RUNTIME='<obs-runtime>'; $env:UJWALAM_OBS_SOURCE='<obs-source>'; npm run build:host
$env:UJWALAM_QT_DIR='<qt-dir>'; npm run build:studio
```
Output:
```text
[14/14] Linking CXX executable ujwalam-host.exe
built <worktree>\out\host\build\ujwalam-host.exe
...
[6/7] Linking CXX executable ujwalam-studio.exe
built <worktree>\out\studio\build\ujwalam-studio.exe
```

### Required Phase 3 Regression Suite (`host-preview-edit`, `studio-ui-preview-edit`, `studio-qml-editing`)
```text
$env:UJWALAM_OBS_RUNTIME='<obs-runtime>'; $env:UJWALAM_QT_DIR='<qt-dir>'; $env:UJWALAM_CLIP_ROOT='<main-repo>'; node --test app/host/tests/host-preview-edit.test.mjs tests/studio-ui-preview-edit.test.mjs tests/studio-qml-editing.test.mjs
```
Output (after final code and test edits; zero QML errors):
```text
✔ Phase 3: overscan keeps full-canvas corner, edge and rotate handles inside the viewport (10.3025ms)
✔ Phase 3: Editor::down preserves selection when non-blocking preview_items returns busy (10.236ms)
✔ Phase 3: aspect-locked corner drag smoothly shrinks inward in all directions (12.96ms)
✔ Phase 3: locked layers are skipped in preview_items and preview.select (JSON and live toggle) (19.4935ms)
...
  ✔ preview selection: clicking a layer on V switches the studio canvas and list to V (including V-only layers) without an echo, and V->H works via previewEdit too (22987.1772ms)
  ✔ overlay host layers (Elements H, Live FX H, Mascot H, Chat Spotlight H): no retry bounce on RPC_-32602 and plain-English banner in Inspector (29885.2532ms)
  ✔ inspector: focused input is protected from background loadLayers overwrites until focus leaves or Undo is clicked (9928.8365ms)
  ✔ layers panel: per-layer Lock toggle updates host, clears preview selection, and persists to project JSON (15959.8414ms)
...
✔ layers.setLocked: persists locked: true on the layer in project JSON and omits it when false (49.5042ms)
ℹ tests 81
ℹ suites 1
ℹ pass 81
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 762946.9238
```

### Studio Controls, Layout & Packaging Verification
```text
$env:UJWALAM_QT_DIR='<qt-dir>'; node --test tests/studio-qml-controls.test.mjs tests/package-alpha.test.mjs
```
Output:
```text
ℹ tests 32
ℹ suites 1
ℹ pass 31
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1 (UJWALAM_PACKAGE_E2E=1)
```

```text
$env:UJWALAM_QT_DIR='<qt-dir>'; node --test --test-name-pattern="frame:|probe window takes|ujwalam-light at 1100x680|ujwalam-night at 1920x1080" tests/studio-qml-layout.test.mjs
```
Output:
```text
ℹ tests 11
ℹ suites 0
ℹ pass 11
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

## 3. What Was Checked vs Not Checked

- **Checked**:
  - `pedit::fit_view`, `pedit::drag` inward corner shrinking, `Editor::down` `"busy"` path via `Previews::run_on_ui` (`wait = false`), `Studio::preview_items` locked skipping, `layers.setLocked` host RPC & project-sync persistence, `overlayHost`/`overlayRel` serialization, headless offscreen QML probes (`Store.qml`, `LayersPanel.qml`, `InspectorPanel.qml`, `PreviewArea.qml`), layout overlap/clipping across 1100x680..1920x1080 (light & dark themes), packaging manifest (`package-alpha.test.mjs`), and `npm run lint`.
- **Note on unrelated test**:
  - `app/host/tests/host-browser.test.mjs` `preview mouse editing: a click goes through a full-canvas browser page to the layer below (D233)` passed (`1068.8876ms`); `cam-pop mic feed` failed on `stats1.campop.triggers > stats0.campop.triggers` (pre-existing audio/overlay-child rule check in `host/overlay/child.mjs`, untouched by Phase 3).
- **Not checked / UNVERIFIED**:
  - Real interactive mouse drag/render inside visible `WS_CHILD` / standalone `HWND` windows with live GPU compositor (needs interactive desktop session) and real live stream test.
