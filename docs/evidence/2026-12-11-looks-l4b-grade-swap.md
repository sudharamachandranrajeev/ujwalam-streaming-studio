# Looks L4b: grade swap on air without lagged frames (D517), 2026-12-11

Branch `looks-l4b` (from `codex/reel-mix-long-video` at 8da9d43b, the Looks L4 merge). Not merged.

## L4b

Problem (L4 review LOW 4, `docs/evidence/2026-12-11-looks-l4-mission-scenes.md`): a scene look swapped on air made
lagged render frames: 20 swaps, 34 lagged frames at 1080p60 (about 1.7 per swap).

### Cause (measured, not guessed)

Temporary timing logs in the host (removed before commit) around shader compiles, each filter create, the
stage/commit/release of the item swap, the first frames of the new filters, and a tick callback that logs every video
tick gap over 20 ms. Run on the old code (instrumented copy of the old host):

| step (per swap: 4 layers) | where it runs | time |
|---|---|---|
| shader compile per filter (`make_effect`: gaussian blur, bloom/clarity) | RPC thread, holding the graphics lock | 2-3 ms each, up to 24 ms the first time |
| LUT filter create (`clut_filter`) | RPC thread | 0.24 ms (the file is not read here) |
| item swap commit (`obs_scene_atomic_update`) | RPC thread | 0.01-0.02 ms |
| release of the old chain | RPC thread | 0.05-0.2 ms |

After removing the per-filter compiles (step 1 of the fix) the swap still lagged (53-57 lagged frames per 20 swaps),
although the host's whole stage took about 2.5 ms and the new filters' own render took under 0.2 ms. The tick log showed
a 50 ms video tick right before the new filters' first frame on every swap, and that first frame came 60-70 ms after the
swap call returned:

```
21:36:12.833Z FXTIME restage n=4 stage 1.73 commit 0.01 release 0.18 ms
21:36:12.905Z FXTIME local render frame 0 0.09 ms
21:36:12.906Z FXTIME tick gap 50.00 ms
```

A probe that swapped only one kind of effect (20 swaps each, one `layers.setEffectsMany` per swap):

| swapped look effects | lagged frames |
|---|---|
| none (the layers' own blur only, chains still rebuilt) | 6 of 621 |
| lut only | 139 of 610 |
| bloom only | 0 of 603 |
| grain, vignette, sharpen, clarity | 0 of 604 |

Cause: OBS's `clut_filter` reads its LUT file in its `update`, and libobs defers `update` of every video source to the
video thread's next tick (`obs_source_update` in `libobs/obs-source.c` only increments `defer_update_count` for
`OBS_SOURCE_VIDEO`; `color_grade_filter_create` calls it). The look LUTs are 33^3 `.cube` text files (~1 MB, ~36 000
lines of `sscanf`), so each new LUT filter parsed its file on the render thread: four layers per swap = about 50 ms with
the render thread stopped = 2-3 lagged frames. The per-filter shader compiles added a few ms under the graphics lock.

### Fix

1. `app/host/src/effects.cpp` `make_effect`: every effect shader compiles once per process and is shared by every
   filter of its kind (as the `ujw_pass` kinds already were); filters no longer destroy it. All are compiled at host
   start (`register_types`, logged "effect shaders compiled in N ms": 87 ms measured), so no swap waits on a compile.
   Every filter sets all parameters it uses before each draw, so a shared effect carries nothing between filters
   (checked per filter: blur/gauss, bloom/clarity, rounded, shadow, toner, corner pin, blinds, image mask, person
   mask, face frame).
2. New filter `ujw_lut` (`effects.cpp`, shader `app/host/data/effects/ujw_lut.effect`) replaces `clut_filter` for the
   `lut` effect: the same shader and maths as OBS 32.1.2 `color_grade_filter` (.cube 1D/3D, domain, amount, 512 x 512
   PNG), but the file is read in `create` (the RPC thread, never the render thread), parsed once per file version
   (path, size, write time; a small cache), and the texture is made with the graphics context held only for the upload.
   `update` only changes the amount (no file read).
3. New host method `layers.setEffectsMany { scene, items: [{ layer, effects }] }` (`methods.cpp`,
   `Studio::layers_set_effects_many`): 1..64 items, keys `layer` and `effects` only, each layer once; every effect list
   is checked and every layer found before anything is built; one stage for all layers, then one
   `obs_scene_atomic_update` per scene (canvas) for all of them (`restage_items_locked` now commits per scene), so all
   layers of a canvas swap on the same frame. Any refusal changes nothing and returns the error (unknown layer:
   `no such layer: <id>`). `layers.setEffects` is unchanged for other callers (it uses the same code path).
4. `services/studio-ui/server.mjs` `scene.look`: one `layers.setEffectsMany` call. A layer the host has not built
   (`no such layer: <id>`) is left for later and the rest is sent again (as before). Any other refusal: 502
   `look-partly-applied`, `restored: true` (nothing changed on the host), nothing saved. A host without the method
   (`method-not-found`, an older build) gets the old one-call-per-layer path with its restore. The fake host
   (`backends.mjs`) has the method, all or none.
5. D445 rules unchanged: the server still builds each layer's list (the old look's effects removed, never two looks
   stacked, LUT first in the look's effects); the host replaces each layer's whole chain in one swap.

`scenes.mergeLooks` still sets its look layers one call each (not on the grade-swap path; unchanged).

### LUT parity (ujw_lut against clut_filter)

`C:\AI\Claude\_data\Ujwalam\scratch\l4b-parity.mjs` (scratch, not committed): 14 tiles, each look's LUT at its own
amount and at amount 1, on a 320x180 testsrc2 picture, 1280x720 canvas, one frame recorded (NVENC CBR 40 Mbps), read back
with ffmpeg as RGB; old host (clut_filter) twice, new host (ujw_lut) once; per-tile mean and max absolute difference.

```
old vs old (encoder noise):  worst tile mean 0.000, worst pixel 0
old vs new:                  worst tile mean 0.000, worst pixel 0   (all 14 tiles)
```

The new LUT filter gives bit-identical frames. The tiles differ from each other (sample centre pixels 77,236,182 /
141,231,206 / 53,243,179 ...), so the LUTs are applied, not skipped.

### Bench: before / after

live-check printed `live-check: off air` (no "(studio open)") and no `ujwalam-studio.exe` or `ujwalam-host` from
`C:\AI\Claude\Ujwalam\out` was running before each GPU run. D445 game + backdrop scene, 1080p60 (H 1920x1080 + V
1080x1920), no output running, 20 swaps through the 7 looks, one every 500 ms.

```
UJWALAM_FX_BENCH=1 UJWALAM_HOST_EXE=<old host copy> node --test --test-timeout=600000 --test-name-pattern="D517 L4\)" app/host/tests/host-fx-bench.test.mjs
UJWALAM_FX_BENCH=1 node --test --test-timeout=600000 --test-name-pattern="scene look swap" app/host/tests/host-fx-bench.test.mjs
```

| host | swap call | frames | render lagged | encode skipped | frame ms avg / max | swap call ms avg / max |
|---|---|---|---|---|---|---|
| before (old host) | no swap, baseline | 605 | 0 | 0 | | |
| before (old host) | `layers.setEffects` x 4 | 629 | 63 | 0 | 3.536 / 5.008 | 19.4 / 37.7 |
| after | no swap, baseline | 605 | 0 | 0 | | |
| after | `layers.setEffects` x 4 | 620 | 0 | 0 | 0.445 / 0.497 | 12.9 / 30.0 |
| after | no swap, baseline | 604 | 0 | 0 | | |
| after | `layers.setEffectsMany` x 1 | 609 | 0 | 0 | 0.423 / 0.471 | 4.0 / 4.9 |

The L4 evidence measured 34 lagged frames for the old host on an earlier run; the old host's count varies between runs
(34, 63; 173 on one instrumented run), the new host's was 0 in every run (the probe above: 0 of 603-611 frames for
none / lut / all). The average frame time drops from ~2.2-3.5 ms to ~0.43 ms because the LUT parse is no longer in the
render loop.

### Tests

```
node --test tests/realism-look.test.mjs                                    pass 11, fail 0
node --test tests/looks-mission-scenes.test.mjs tests/realism-looks.test.mjs tests/studio-ui-effects.test.mjs tests/looks-routes.test.mjs tests/looks-effects.test.mjs
                                                                           pass 58, fail 0  (before the new fake-host test)
node --test --test-name-pattern="setEffectsMany" tests/studio-ui-effects.test.mjs   pass 1, fail 0
```

- `tests/realism-look.test.mjs`: scene.look sends one `layers.setEffectsMany` with every graded layer, no per-layer
  call; an unbuilt layer is applied later (`later: 1`); another refusal returns `look-partly-applied`, `restored: true`,
  saves nothing, no layer changed; a host without the method (method-not-found) takes the per-layer path, restores the
  layers changed first on a refusal and applies the look when nothing fails.
- `tests/studio-ui-effects.test.mjs`: the fake host's `layers.setEffectsMany` is all or none and names the unknown layer.
- `app/host/tests/host-project.test.mjs` (new test, GPU): `layers.setEffectsMany` refuses an empty list, a non-list,
  65 items, an unknown item key, an empty or 65-char layer id, effects that are not a list, a layer listed twice, an
  unknown parameter, a bad effect value late in the list, an unknown effect type, an unknown layer (named) and an
  unknown scene, each with no layer changed; a good call changes both layers (list and recorded frame: pin removed,
  toner green), keeps order, placement and visibility.
- Security review fix (MEDIUM, PNG LUT out-of-bounds read): `lut_parse_png` accepts only 512x512 (8x8 tiles of 64),
  the layout its indexing assumes. Tile column/row use the tile count (the old code divided by the height count),
  every read is bound-checked in 64-bit against cx, cy and cx*cy*px before memcpy, and a refused file logs a warning
  and leaves the layer ungraded (nothing throws). Test `L4b PNG LUT` in `app/host/tests/host-project.test.mjs`:
  a 512x512 inverting PNG LUT turns red to cyan (same as the inverting .cube); 4096x64, 64x4096, 511x512 and a
  file cut in half are refused, the layer stays red, the host keeps answering.
  `node --test --test-name-pattern="PNG LUT|D291|D381" app/host/tests/host-project.test.mjs`: tests 5, pass 5, fail 0.
  UNVERIFIED: the decoder's buffer size is not exposed by `gs_image_file_t`; the check trusts it is cx*cy*px.
- Independent review LOWs (fixed):
  1. A .cube 3D LUT is capped at 65 per side (65^3 half RGBA is about 2 MB); a larger one is refused with a log line.
  2. A 1D LUT is capped at 16384; a texture that cannot be made in `lut_create` now logs a warning (the layer shows
     ungraded, no longer silently).
  3. `lut_load` checks size and mtime again after the parse; if the file changed while it was read, that parse is used
     once and not cached.
  6. Batch path: a host refusal where nothing was applied answers `502 look-refused` (`restored: true`), not
     `look-partly-applied`; the Scene looks page says "Not applied: the studio engine refused this look. Nothing changed
     on air and nothing was saved." The older one-call-per-layer path keeps `look-partly-applied`.
  Test `L4b .cube size caps` (host): 65^3 inverting grades red to cyan; 66^3 and 1D 16385 leave the layer red.
  `node --test --test-name-pattern="PNG LUT|cube size|D291|D381" app/host/tests/host-project.test.mjs`: 6/6 pass.
  `node --test tests/realism-look.test.mjs tests/studio-ui-effects.test.mjs`: 14/14 pass.
  Not tested: the texture-create failure log (no way to make the GPU refuse) and the changed-during-read path (a race).
- Host GPU tests (live-check off air, no studio or host from the main checkout running):
  `node --test --test-timeout=600000 --test-concurrency=1 app/host/tests/host-project.test.mjs app/host/tests/host-realism-fx.test.mjs app/host/tests/host-move-d512.test.mjs app/host/tests/host-campop-fx.test.mjs`
  tests 60, pass 60, fail 0 (includes the D291 inverting-.cube and D381 realism-LUT pixel checks, now through ujw_lut).

### UNVERIFIED

- Not tested on a real stream or with the studio open (the bench runs the host alone, no output running). A swap
  while encoding was not measured here.
- A LUT `.png` through `ujw_lut` is only covered by the same code as clut_filter's (no PNG LUT in the parity run; the
  shipped looks are all `.cube`).
- The scene-to-scene skew between H and V: each canvas commits in its own scene update, back to back (microseconds
  apart), not under one lock.
