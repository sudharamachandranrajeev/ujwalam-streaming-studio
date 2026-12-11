# MV0: Move plugin load, glide and frame-time test (D512), 2026-12-11

Result: **PASS** for the MV0 items in `docs/plan/2026-12-06-move-plugin-and-scenes.md`. These are the module load, a
glide with no jump on H and V, and frame time against a fade. There is one **finding** for MV1/MV2: layers that have
effects are moved, but Move pairs them by its own rule, not by layer. With more than one such layer per scene, a card
can fly to another card's place.

Setup: studio closed (`node tools/live-check.mjs` said `live-check: off air` before every GPU run), host built from
`a819a64b` sources (host exe 2026-12-10 18:54, rebuilt by the commit hook at `02bafb44`). Move 3.2.2 is in the
gitignored dev plugin root `.vendor/obs-plugins/move-transition` (pinned in `data/plugins/move.json`). The laptop is
the RTX 4050 Laptop GPU with NVENC. Tests are headless (`UJWALAM_HEADLESS=1`, `--headless`).

## Commands

```
node tools/live-check.mjs
UJWALAM_HEADLESS=1 MV0_PNG_DIR=<scratch>/mv0/png node --test app/host/tests/host-move-d512.test.mjs
UJWALAM_HEADLESS=1 node --test app/host/tests/host-transitions-d391.test.mjs
UJWALAM_HEADLESS=1 node --test tests/studio-qml-transitions.test.mjs
```

The new test is `app/host/tests/host-move-d512.test.mjs`. It starts the host with
`--plugin-root <repo>/.vendor/obs-plugins`. If the plugin DLL is missing, every test skips and gives the reason, so CI
without the plugin still passes. Recordings go to `out/host/tests/mv0-*/recordings` (gitignored). Sample frames are
written as PNG only when `MV0_PNG_DIR` is set; they were saved in the local scratch folder (`<scratch>/mv0/png`).
None are committed.

## 1. Load

```
MV0 LOAD: 2026-12-11T07:59:25.536Z info: [Move Transition] loaded version 3.2.2
✔ MV0 load: transitions.types reports move available; the host log shows move-transition loaded, no module failure
```

- `transitions.types` → `{"type":"move","fields":["durationMs"],"available":true}`.
- `host.info.loadedModules` includes `move-transition.dll`; no `MODULE LOAD FAILURE` line.
- The host log has one extra line right after Move loads: `error: Failed to get nvARPose.dll version info size`. It is
  not in the d391 host log, which runs without the plugin root. It is not a module failure (the plugin loads and
  works). It most likely comes from Move looking for the NVIDIA AR SDK, which is not installed (UNVERIFIED: the plugin
  source is not on this machine).

## 2. Glide on H and V

The project has H 640x360 and V 360x640 at 30 fps, and two scenes with the same layers:

- A grey background.
- A red "camera" box (scene B uses duplicates of scene A's layers, so both scenes show the same source) at a different
  place and size in each scene.
- Three boxes with an effect (rounded corners), each in its own band so no two ever overlap:
  - green card, ids `fx` / `fx-b` (a duplicate);
  - blue tile, ids made like the studio's (`tile-5e3a9c1f` / `copy-8b2d4e7a`, a duplicate);
  - yellow decoy, two separate colour sources (`mark-3f9a1b2c` / `sign-7c4e0d5b`, not a duplicate).

The test records both canvases (NVENC, file), switches A to B under Move at 1000 ms, and reads every frame back
(ffmpeg rgb24). It tracks each colour's centre, size and bounding box.

Camera box (no effects), three runs, the same every time:

| Canvas | Frames in between | Largest step per frame | Largest distance off the start-end line | Start / end centre (expected) |
|---|---|---|---|---|
| H | 22-23 (1 s at 30 fps, eased ends) | 38.5 px of 404.8 px | 1.2-1.3 px | (79.5,53.5) / (479.5,115.5) ((80,54) / (480,116)) |
| V | 21 | 24.1-24.8 px of 256.1 px | 1.2-1.3 px | (89.5,89.5) / (249.5,289.5) ((90,90) / (250,290)) |

Progress along the line rises smoothly, for example on H: 0.01, 0.02, 0.04, 0.06, 0.08, 0.12, 0.16, 0.21, 0.28, 0.35,
0.43, 0.53, 0.62, 0.69, 0.76, 0.82, 0.86, 0.90, 0.93, 0.95, 0.97, 0.98. There is one box in every frame, and it grows
from the scene-A size to the scene-B size. So the switch glides with no jump. Move's default easing is in-out.

Control: the same switch under a 1000 ms fade shows two boxes at once (the old one fading out, the new one fading in):
`kind: crossfade` on H and V, with 9 frames in between. So the check tells a glide from a cross-fade.

## 3. Finding: layers with effects

Every scene item that has effects shows its own private wrapper source, `ujw:fx:<canvas>:<layer id>`
(`fx::create_chain` in `studio.cpp` load, one wrapper per item). So scene A and scene B never hold the same source for
such a layer. Move still moves these items, with no fade and no jump, but it pairs them with each other by its own
rule, not by layer:

- All three runs of the test: green (A) flew to yellow's place in B, and yellow (A) to green's place. They swap
  pictures at the half-way point. The largest distance off their own line was 34.5-43.8 px for green and 52.5-70.5 px
  for yellow, against about 1.3 px for the camera. Blue paired with itself (off line 1.3-8.7 px).
- Mid-switch frame (H, frame 36, scratch PNG `mv0-move-h-half-f36.png`): the camera is half way, and the green, blue
  and yellow boxes meet in one stack in the middle band instead of each staying in its own band.
- Scratch probe (`<scratch>/mv0/pair-probe.mjs`, H only, three effects boxes in three bands, A on the right, B on the
  left):
  - same list order in both scenes: green and yellow crossed, blue straight;
  - scene B's list order changed (blue, green, yellow): all three went to another box's place (green to blue's band,
    blue to yellow's, yellow to green's);
  - blue box a smaller size: same crossing as the first case, so size does not decide the pairing;
  - yellow without effects (a plain shared source): yellow glided straight, and the two effects boxes (green, blue)
    crossed.
- Name rules: Move's settings offer name matching ("contains the other source name", "with numbers removed from end",
  "with the last word removed", from its `en-US.ini`). The names `ujw:fx:h:fx` / `ujw:fx:h:fx-b` were still crossed, so
  name matching is not what pairs these items with Move's defaults. The real pairing rule is UNVERIFIED (the plugin
  source is not on this machine, and no download was made).
- In 2 of 3 runs, the blue tile also held still for one frame at the half-way swap and then caught up (largest step
  88-96 px on H against about 38 px for the camera; 63-66 px on V). Cause UNVERIFIED.
- With only one effects layer per scene (the first test version), it glided cleanly, because there was only one
  partner to pick.

What this means for MV1/MV2: a layer with effects glides correctly only if it is the only effects layer in both
scenes. Options, for the user to choose at MV1:

- **(a)** In the host, reuse one effects wrapper per canvas for items that have the same source and the same effects
  list. Scene A and scene B would then show the same source, and Move would match it like the camera.
- **(b)** Name the wrappers after the source layer (not the item) and turn on Move's name matching.
- **(c)** The MV2 scene pack keeps effects off the layers that glide.

(a) is the narrowest fix and keeps the "effects never reach the shared source" rule.

## 4. Frame time and lag: Move against fade

Setup: H 1920x1080 and V 1080x1920 at 60 fps, a background plus five shared layers (the showcase size: game, camera,
chat, alerts, brand), each at a different place in scene B. Both canvases are recorded with NVENC (6000 kbps each),
as when live. Each row is six switches of 1000 ms (A to B to A ...), with `host.status` sampled every 100 ms. The
order is fade, move, fade, move. `frameMs` is `render.avgFrameTimeMs`, which is libobs `obs_get_average_frame_time_ns`
(the render thread's average frame time, not a GPU timer query). `gpu%` is NVML for the whole GPU (all processes).

Run 1 (GPU otherwise idle):

| Kind | Rendered | Lagged | Encoder skipped | frameMs mean | frameMs max | gpu% mean / max |
|---|---|---|---|---|---|---|
| idle (2 s, no switch) | 120 | 0 | 0 | 0.966 | | |
| fade | 485 | 0 | 0 | 1.180 | 1.485 | 9.0 / 11 |
| move | 493 | 0 | 0 | 1.113 | 1.402 | 7.8 / 8 |
| fade | 482 | 0 | 0 | 1.048 | 1.242 | 8.4 / 9 |
| move | 476 | 0 | 0 | 0.720 | 0.815 | 7.5 / 8 |

Runs 2 and 3: another agent's Blender reel job started during the runs and used about 75-85% of the GPU (seen with
`nvidia-smi` and the process list). Even so, every row had 0 lagged and 0 skipped frames, and frameMs mean stayed
0.46-0.53 ms (max 0.65 ms) for both kinds. Run 3: fade 0.522 / 0.479 ms, move 0.496 / 0.512 ms.

Reading: Move costs no measurable extra render time against a fade at this layer count. The run-to-run spread
(0.5-1.2 ms) is larger than any difference between the two kinds. There were no lagged or skipped frames in 24 Move
switches and 24 fade switches at 1080p60 on H and V. Colour sources only: a real scene with game capture, camera and
browser overlays costs more per frame. Move's extra work is per matched item (a transform per frame), so it should
stay small, but this is UNVERIFIED until the switch is measured on a real stream (plan: "measured on the stream
laptop before it is used live").

## 5. Existing transition tests (re-run)

```
host-transitions-d391.test.mjs: tests 10, pass 10, fail 0 (slide 24 frames, swipe 24, wipe 27, slide left: right half
  first at frame 28, left at 36, fadeColor 12 red frames)
studio-qml-transitions.test.mjs: tests 14, pass 14, fail 0
```

Note: `launchHost` (app/host/lib/launch.mjs) does not pass the config's `pluginRoot`, so d391 runs without Move. Its
"move" case checks the fallback path (`fallback: true`, a fade). The new MV0 test covers the loaded path.

## Not checked / UNVERIFIED

- Move's pairing rule for items whose sources differ, and the one-frame hold at the swap (plugin source not here).
- Real scenes (game capture, camera, browser overlays) and a real stream: awaiting a live test.
- Move settings other than the plugin defaults (easing, curve, zoom): MV1.
- The in-app download path (Settings > Transitions): MV0 used the dev root only.
- Bundling: not bundled (user decision 2026-12-10, licence).

Files: `app/host/tests/host-move-d512.test.mjs` (new), `docs/evidence/2026-12-11-mv0-move-plugin.md` (new).
