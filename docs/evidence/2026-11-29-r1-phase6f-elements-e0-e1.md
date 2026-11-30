# 2026-11-29 Release 1.0 phase 6f: element library E0 + E1

Branch `feat/r1-elements` (from `codex/reel-mix-long-video`). Design `docs/plan/2026-11-29-element-library.md`,
decisions D463. Placeholders only; handles come from the local profile at render time.

## What was built

| Part | Files |
|---|---|
| E0 schemas | `registry/schema/element-style.schema.json` (flat style block, tokens only, enter ≤ 550 ms, exit ≤ 350 ms, loops ≥ 1500 ms), `registry/schema/element-instance.schema.json` |
| E0 registry | 13 functions `registry/functions/element-*.json` (counter-row, social-bar, text-label in progress; 10 planned) |
| E1 presets | 12 presets `registry/presets/element-*.json`: counter row 4 (bold outline platform colours = user example 1, glass pills, minimal mono, neon glow), social bar 5 (brand chips, mono line, one at a time, glass card, vertical stack), text label 3 (keycap, bubble, glow) |
| E1 model | `services/elements/index.mjs`: catalogue, params merge → clamp → check, instance store (`<data>/elements/instances.json`), profile handles, page document, project layer helper |
| E1 route | `/_ujwalam/elements.json?canvas=h\|v` in `services/overlay-server/static.mjs` + `index.mjs` (`elementsJsonFn`), wired in `app/host/overlay/child.mjs` |
| E1 page | `services/overlay-server/pages/ujwalam-elements/` (one browser layer per canvas, polls every 500 ms) |
| E1 studio action | `services/studio-ui/elements-routes.mjs` (GET list, POST add / remove / enable), wired in `services/studio-ui/server.mjs`; the first add puts "Elements H" / "Elements V" into the active scene (not while live) |
| Flag | `elements`, on by default (onBy D463) |

## Tests

Command: `node --test tests/elements.test.mjs` → 21 pass, 0 fail.
Related: `node --test tests/test-broadcast.test.mjs tests/event-core-counters.test.mjs tests/flags.test.mjs tests/registry-validate.test.mjs` → 33 pass, 0 fail.
`node tools/registry-validate.mjs` → OK. `npm run lint` → 0 findings after an LF fix. `private-scan scan-worktree` → clean.

Covered: registry validity; style schema timing limits and no colour values; ≥ 3 presets per E1 function, each
checked by ajv and the runtime checker; no handles in presets; instance schema (ajv) vs runtime check on 7 bad cases;
clamps (enter 5000 → 550, exit 2000 → 350, loop 10 → 1500); counter binding with missing platform, flag off, no read and
junk values (all → "count not available"); flag off / other canvas / disabled / broken params; profile handles with
placeholders; page (vm + fake DOM): range parity with the schema, text as text (hostile label stays text), token
variables, in-place count update with one pulse, exit timing removal, rotate one at a time with timer stop, polling with
a failed read kept; page source rules (no innerHTML, no CDN, no module, no colour literals, keyframes move only);
overlay route per canvas with the flags read live; project layers valid and not repeated; studio routes.

## Not done / UNVERIFIED

- Headless browser render: not run (a clip job was running, so heavy work was not allowed). The page logic is tested
  in a vm with a fake DOM only; CSS look (outline, glow, shapes) in the libobs browser source is UNVERIFIED.
- One browser process per canvas: by design (two layers), not measured on a running studio.
- The user's Streamer.bot action still filling the counter globals: UNVERIFIED (D463). Flag `live-counters` is off by
  default, so counts read "count not available" until it is switched on.
- Default positions (`DEFAULT_PLACEMENT`) are proposals, UNVERIFIED on a real layout; the studio panel (E4) moves them.
- The add route's layer step (host `layers.addFromProject`) is not exercised against a real host here.

## Review fixes (independent review, 2026-11-30)

1. Every elements POST answers 404 `elements-off` while flag `elements` is off.
2. Add: live is checked again right before the project save (D240); the answer names the change ("Added layer Elements
   H and Elements V to scene Main."). The project side lives in `projectLayerOps` (`services/studio-ui/elements-routes.mjs`).
3. Handles: `handles.*` only, never a `links.*` URL; URL-looking values are left out.
4. Runtime checker: an unknown `$ref` is a problem (parity with ajv); `pattern` is checked too.
5. Remove: the answer lists `emptyCanvases`; the empty layer is removed only with `removeLayers: true` (the click), else
   the note says it stays.
6. instances.json writes go through an in-process queue (12 parallel adds, none lost).
7. (optional memoise) not done: the child already caches reads for 1 s.

## E2 (2026-11-30)

- Functions now in progress: `element-cta-pill` (every 10 min for 8 s by default, D463), `element-sticker` (`{command}`
  → `!confetti` by default, editable and checked as a chat command), `element-image-badge`.
- 13 more presets: CTA pill 4, confetti sticker 3, "Subscribe and support" sticker 3, image badge 3. Style loop
  `wiggle` (rotation only).
- Image import: `POST /ui/api/elements/import-image { rel }`. It only takes an image in the assets listing, COPIES it to
  `<data>/elements/images/` (the original is kept) and serves it flat at `/_ujwalam/element-images/<name>`.
- Tests: `node --test tests/elements.test.mjs` → 30 pass, 0 fail.
- The CTA and sticker timing runs in the page for now; in E3 the overlay-server scheduler takes over so H and V stay in step.
- UNVERIFIED: no headless render or screenshots yet (a heavy job was running for most of the session). The look of the
  emoji glyphs (like, bell) in the libobs browser is unchecked.
## Headless render check (2026-11-30)

All 25 presets rendered with headless Chrome on H (1920x1080) and V (1080x1920): 50 screenshots in docs/evidence/private/elements/ (local only, fixture handles and counts). Emoji icons (like, bell) rendered as colour emoji that clashed with the token palette, so all icons are now bundled inline SVG paths (createElementNS, currentColor, no emoji, no external load). A test asserts no emoji escapes remain. Look inside libobs's browser source stays UNVERIFIED.

## E3: one scheduler, rotation groups, shared budget and regions (2026-11-30)

- `services/elements/scheduler.mjs`: one scheduler in the overlay server for both canvases. `elements.json?canvas=h|v` carries `visible` (timed elements and rotation-group members) and `rotateIndex` (layout rotate). The page keeps no show or rotate timers, so H and V change on the same server clock (each page polls every 500 ms).
- Rotation groups: instances with the same `group` (schema `element-instance`, pattern `^[a-z0-9][a-z0-9-]{0,23}$`) take turns, one at a time, in id order. A group of timed members shows every `showEverySec` (the shortest in the group); a group with a static member turns back to back every 10 s.
- Regions: a show starts only if its approximate rects (placement + `APPROX_SIZE`, UNVERIFIED sizes from the headless renders) do not meet a static element, another visible show, or a running effect. A blocked show waits, then gives up its turn after half a cycle (max 60 s). The default CTA placement on H moved to y 0.1, clear of the counter row.
- Shared budget: with the effect guards, each show calls `guards.reserve()`. That takes one stamp from the shared budget and registers a running, non-interruptible play in the show's area, so effects queue or drop there and never stack.
- Tests (fake clock): `node --test tests/elements.test.mjs tests/effect-guards.test.mjs tests/overlay-server.test.mjs tests/flags.test.mjs tests/registry.test.mjs` gave 116 pass, 0 fail. Covered: H and V agree at every step over 200 s, rotation index shared, group turns, static-region block and skip, two shows queued not stacked, guards budget stamp, and effect blocked during a show and vice versa.
- UNVERIFIED: on-air timing in libobs browser sources, and the real element sizes against `APPROX_SIZE`.

## Review fixes after E3 (2026-11-30)

1. Element shows no longer use the effects budget. They have their own budget (`elementBudget`, default 12 per minute). `guards.reserve()` holds only the screen area. Effects keep exactly their old budget.
2. `reserve()` returns an id, and `guards.release(id)` frees the area at once. The scheduler releases when a slot is dropped or rebuilt, when an element is removed, and when the flag goes off (`scheduler.reset()`).
3. Held rects keep their canvas. An H effect checks only H rects; a V effect checks only V rects.
4. A missing count is hidden on air by default (`missing: 'hide'`). Option `dash` shows the label and "—". The plain note "count not available" shows only in the studio preview (page query `preview=1`). A hidden item also hides its separator. The bold and neon presets hide; glass pills uses the dash.
5. Image import adds an 8-character content hash to the copied name. The same picture reuses its file. A different file is never overwritten (`COPYFILE_EXCL`).
6. The scheduler moves only while a page polls. At startup, a timed element waits one `showEverySec` before its first show; an element added later shows at once.
7. A long line in static.mjs is now broken over several lines.

Tests: `node --test tests/elements.test.mjs tests/effect-guards.test.mjs tests/overlay-server.test.mjs tests/flags.test.mjs tests/registry.test.mjs` gave 120 pass, 0 fail. New tests: element budget full means reserve is refused while the effect still runs; release frees the area; release on removal and on flag off; canvas-only checks; startup wait; no shows without polls; hidden on air; hash naming and no overwrite.
UNVERIFIED: whether the studio panel preview loads the page with `preview=1`.

## E4: studio Elements box (2026-11-30)

- Studio box `app/studio/qml/ElementsPanel.qml`, in the right column, shown while flag `elements` is on. It lists the 6 ready element types. Each style of the chosen type has a small native preview (font weight, italic, capitals, outline, shape, background; theme tokens only). The real look opens with Preview H or Preview V.
- Buttons Add to H, Add to V and Add to both act on the click. The server's sentence ("Added layer Elements H and Elements V to scene <name>.") is shown as it is.
- Each element has toggles with visible words (H, V, Shown or Hidden, Edit or Close) and a Remove button. Edits (style, words, second line, chat command, show every N minutes for N seconds, rotation group, image) wait for Save; Discard drops them. Handles show where they come from (the profile), with platform names only.
- Image picker: a list of images in the assets folder; a pick copies the image (the original stays).
- After Remove empties a canvas, the button "Remove layer Elements H" is offered; its click removes the layer and shows the server's sentence.
- Preview: the new bridge method `Api.openElementsPreview(url)` accepts only `http://127.0.0.1:<port>/overlays/ujwalam-elements/index.html?canvas=h|v&preview=1`. Anything else is refused, and in test mode it is checked but never opened. URLs come from `overlay.status` through GET `/ui/api/elements` (`previewUrls`).
- New routes: POST `update` and `remove-layers`. GET adds `assetImages`, `previewUrls`, and presets with resolved params.
- Tests: `node --test tests/studio-qml-elements.test.mjs` gave 4 pass (headless QML probe, real UI server, fake host). `node --test tests/studio-qml-outputs-bots.test.mjs tests/studio-qml-shell.test.mjs tests/elements.test.mjs` gave 53 pass, 0 fail.
- UNVERIFIED: the native style previews are an approximation, not the renderer page; a real browser opening from Preview H/V on the laptop; the look on every theme.