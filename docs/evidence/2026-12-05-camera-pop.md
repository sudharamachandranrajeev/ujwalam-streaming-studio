# Camera pop (D487): evidence, 2026-12-05

Camera pops driven by voice and chat, run in the host. The Cam-Pop Frame page is ported. Studio switches and "Set from
my voice" are added. Decision: D487 in `docs/plan/2026-10-29-v1-decisions.md`.

Status: **in progress**. Tests pass and the host trace matches legacy. It is not yet used on a real stream, so it is
not done (AGENTS.md: a live feature is done only after one real stream with no high-severity feedback).

## What was run

All runs were at BelowNormal priority, with TEMP/TMP in the scratch folder. `tools/live-check.mjs` reported "off air"
before each host build and host test. No studio ran from the install folder.

| Command | Result |
|---|---|
| `node --test app/host/tests/host-campop.test.mjs` (built host, `--headless --test-hooks`) | 5/5 pass |
| `node --test tests/campop.test.mjs` | 10/10 pass |
| `node --test tests/effect-guards.test.mjs tests/feature-settings.test.mjs tests/overlay-child-mic.test.mjs` | 46/46 pass |
| `node --test tests/registry.test.mjs tests/test-broadcast.test.mjs tests/project-scene-preset.test.mjs tests/project-scene-preset-v.test.mjs` (with campop.test.mjs) | 65/65 pass |
| `validateRegistry('registry')` | no errors |

## Legacy parity (★): timing and geometry

Legacy source: `legacy/tools/cam-pop.mjs:129-146`, with settings from `legacy/tools/cam-pop.json` (feedMotion
fromScale 0.72, steps 6, inMs 360, outMs 300, holdSec 5). Legacy sets step i at (i-1)·inMs/steps, easing out (cubic)
on the way in and in (quadratic) on the way out. It scales about the layer centre.

The Ujwalam trace is what the host's tick callback put on the scene item before each frame, read back from libobs. It
uses an H canvas at 60 fps, camera rect 20,609 394×374 (the legacy default) and centre (217, 796). File:
`out/host/tests/campop-trace.json` (not committed).

| Phase / step | Legacy time (ms) | Ujwalam time (ms) | Scale (both) | Item w×h (Ujwalam) | Centre |
|---|---|---|---|---|---|
| in 1 | 0 | 11 | 0.8380 | 330 × 313.5 | 217, 796 |
| in 2 | 60 | 61 | 0.9170 | 361.5 × 343 | 217, 796 |
| in 3 | 120 | 128 | 0.9650 | 380 × 361 | 217, 796 |
| in 4 | 180 | 195 | 0.9896 | 390 × 370 | 217, 796 |
| in 5 | 240 | 245 | 0.9987 | 393.5 × 373.5 | 217, 796 |
| in 6 | 300 | 311 | 1.0000 | 394 × 374 | 217, 796 |
| hold | 360 | 361 | 1.0000 | 394 × 374 | 217, 796 |
| out 1 | 4700 | 4711 | 0.9922 | 391 × 371 | 217, 796 |
| out 2 | 4750 | 4761 | 0.9689 | 381.5 × 362.5 | 217, 796 |
| out 3 | 4800 | 4811 | 0.9300 | 366.5 × 348 | 217, 796 |
| out 4 | 4850 | 4861 | 0.8756 | 345 × 327.5 | 217, 796 |
| out 5 | 4900 | 4911 | 0.8056 | 317.5 × 301.5 | 217, 796 |
| out 6 | 4950 | 4961 | 0.7200 | 283.5 × 269.5 | 217, 796 |
| hidden | ~5000 | 5011 | (reset to 1.0, hidden) | 394 × 374, not visible | 217, 796 |

- Each step lands on the first 60 fps frame at or after its time. The test allows 2 frames + 10 ms. Scales match to
  1e-3, item size to 0.3 px (libobs keeps bounds to 0.5 px), and the centre to 0.01 px.
- Legacy wrote whole pixels through Meld's API and had no frame sync ("it may judder. Unverified in the real Meld",
  `cam-pop.json`). Ujwalam applies each step on the video thread before the frame is drawn.
- Changes from legacy (D487):
  - A trigger while the camera is up moves the end to that trigger + 5 s. Legacy dropped such triggers.
  - During the shrink, the camera grows back from the first in-step at least as large as the picture. The test checks
    "regrow starts at or above the last out scale".
- The eye wins: a layer the user hid stays hidden through a pop (host test 4). The model visibility in `layers.list`
  is never changed (host test 1).

## Cam-Pop Frame (browser layer)

Port of `legacy/overlays/cam-pop-frame` to `services/overlay-server/pages/ujwalam-campop-frame/`
(`index.html` + `frame.js`).

- It is a plain script with no CDN and a safe DOM (createElement only). Colours come only from brand tokens. All of this
  is checked by `tests/campop.test.mjs`.
- Entrance takes 560 ms: claws 420 ms, rip 500 ms, fangs 560 ms, cold glow 560 ms (legacy 600) and fog 550 ms
  (legacy 700).
- Exit takes 300 ms with the camera's shrink. It fades and shuts. The legacy 360 ms exit was an opacity glitch
  (1 → .3 → 1 → .5 → 1 → 0), which is a flicker, so it was replaced for the flash rule. The legacy blinking cold glow
  (`steps(1)`) now breathes smoothly.
- The frame follows the camera. It polls `/_ujwalam/campop.json?canvas=h|v` every 33 ms (about one 30 fps frame; one
  request at a time) for the rect, motion and the pop's elapsed and remaining time. It scales the frame with the host's steps (same formula; test: the scale matches
  the legacy values at every step time).

## Switches and calibration

- Flags (`data/flags.json`, page chat, `setting: true`) and their state:
  - `campop`: on by default. Settings label: "Camera pops in when you talk or chat is busy".
  - `campop-voice`: on.
  - `campop-chat-message`: on.
  - `campop-chat-burst`: on.
  - `campop-random`: on.
  - `campop-always-visible`: off.
  - Each flag has one plain line of hint. They apply on Save, also while live, and from the control page. The overlay
    child reads them on every decision.
- "Set from my voice" (Settings > Chat > Camera pops):
  - The host reads 10 s of mic meter levels from its 30 s ring (`campop.voiceLevels`; numbers only, no audio).
  - Threshold = 0.5 × the 75th percentile level, clamped to 0.01..0.6, saved in `<data dir>/campop.json` per project.
  - At least 100 samples are needed, otherwise the result is "too-few-samples". Below 0.01 the result is "too-quiet".
- Camera layer: no marker is needed in the user's project. Its facecam layers come from `scene-default-h/facecam` and
  `scene-default-v/facecam`, and those presets carry the campop rule. For another project, pick the layer in
  Settings > Chat > Camera pops > "Camera layer". The project file is never written.

## Review fixes (2026-12-05)

An independent review of 75b7cfb4 found the threading sound and listed these. Each is fixed or measured:

- A layer dropped from the target list (or every layer, with an empty list) goes back at once to its eye and full
  size, also mid-pop. `campop.set` holds the studio lock while it changes the list and puts the dropped layers back. A
  tick that read the old list sees the changed generation and skips that frame. The tick no longer returns early on an
  empty list. A project load re-hooks the tick (teardown unhooks it), so a pop that is up goes on with the new items.
  Host tests 6 to 8: a layer change mid-pop, an empty list, a reload mid-pop (still up, ends hidden), and both switches
  off mid-pop (full size at once).
- Cap on extends: `rules.campop.cap` is 15000 ms up (3 legacy holds), then a 5000 ms rest (1 legacy hold) with no pop.
  Extends past the cap are refused as `max-up`, triggers in the rest as `rest`. Extends keep the pop's one guards play;
  they add no budget stamp. Test: 10 extends reach the cap, 4 more are refused, the region is free in the rest, and a
  new pop starts after it.
- Camera region per canvas: the overlay server builds it from the camera rects the host sends (`campop.set` info),
  padded by `regionPad` 0.18 of the camera width (how far the frame draws outside the camera), clipped and normalised.
  Holds meet only on a shared canvas. `regions.camera` in guards.json stays the fallback.
- A manual `effect.fire campop` now takes the camera pop's own path (`fireEffect`), so the host and the frame page see
  it, with the flags, cap and rest applied.
- Flash measurement of the new page with the real fx test tool (`tools/fx-test.mjs --host`, `data/effects/fx-test.json`
  now points at `ujwalam-campop-frame` and sends the camera rect first):

  | Canvas | Frames | fps | Flashes/s | Drawn peak | Input |
  |---|---|---|---|---|---|
  | H | 270 | 30 | 0 | 0.026 | `fx-campop-h-20261205-162606.mkv?canvas=h` |
  | V | 270 | 30 | 0 | 0.0367 | `fx-campop-v-20261205-162624.mkv?canvas=v` |

  A frame from 1.5 s after the fire shows the claws, the rip and the border on the camera rect. The 3 claw flares
  cover too little of any analysed region to count as flashes under the definition. `effects.campop.flashes` stays
  `[]`, now with that source and status verified.
- Audio: a hidden scene item drops out of the audio mix. In the built-in H and V scenes, the facecam is a capture
  layer whose own device audio is off (no bound audio entry). The mic and game are separate audio sources. Hiding the
  facecam mutes nothing in the user's project (read-only check). A camera layer that does carry its own sound (a
  capture with device audio on, or a media or browser source) is now left alone by the pop (shown, full size), and
  `campop.status` reports `deviceAudio: true`.
- The frame page polls at 33 ms (was 100 ms).
- Tests: host-campop 8/8; campop, effect-guards, elements, fx-test, overlay-server, flash-detect, overlay-child-mic,
  studio-ui-server, record-clips, user-settings-match-gate and feature-settings: 278/278. The last three had stale
  expected settings from the D488 b commit (`cleanGameplayPauseLive: true` added).

## UNVERIFIED

- The default threshold 0.5 × p75, and how the host meter scale compares with the legacy `spikeLevel` 0.12 (measured
  with legacy `tools/mic-check.mjs`, a different meter). Not tested on the user's voice.
- The camera pop on a real stream (budget and region interplay with other effects while live; CPU of the tick callback
  in a full scene).
- The cap (15 s up, 5 s rest) and the region pad 0.18 are proposals, not yet used on a stream.
- The audio rule for a camera with its own sound has no host test with a real capture device (the test layers are
  colour sources, which carry no audio).
- The preview cannot pick a camera layer while it is hidden at rest. Turn on "Camera always visible" to move it.
- Voice callout (item 5) was skipped. The read-only Streamer.bot connection subscribes to no `SpeechToText` events, and
  there is no event kind for it (D75). It needs:
  - `SpeechToText` subscribed in `services/event-core/streamerbot/map.mjs` EVENT_TABLE;
  - a new event kind (model, schema, validator);
  - the kind added to the overlay child's remote bus;
  - a privacy decision on transcript text.

## D491: why the camera never popped on the 2026-12-05 stream, the Camera page, pop effects (2026-12-05)

### Root causes (from the installed app's logs; counts only, no chat text or names)

- **No pop:** the installed host started the overlay child without a data dir. The child's switches failed to load
  (`overlay flags off (flags: dataDir required)`), so every overlay switch read as off and the cam-pop rule never ran.
  The host still had camera pops on, so it hid the camera at rest for the whole stream. Fixed in 7b2169b2: the studio
  passes `--overlay-data-dir` (the event core's data dir, absolute, checked by host and child); the child reports
  `campop` in its ready line; `host.status` has `campop.decider`; with no decider the studio sends camera pops off and
  the camera stays on screen.
- **Hard to find:** the switches sat low on the Chat & bots page under Spoken chat. They now have their own page,
  Settings > Camera (Live group, after Stream).
- **Twitch / Kick 0:** the event-core database had 13 YouTube chat messages for the stream and none from Twitch or
  Kick. Streamer.bot's own Kick connection dropped at 18:32:44 and came back at 20:34, while Ujwalam's socket to
  Streamer.bot stayed up, so the log said "Kick chat reader: connected". Not a mapping bug. Twitch: no events reached
  Streamer.bot (likely no chat; UNVERIFIED). The connector now asks `GetBroadcaster` (read-only) after connect and every
  60 s and logs "Kick chat reader: Streamer.bot is not connected to Kick ..." and "connected again".

### Pop effects (host, per frame)

| Effect | What the host does | Numbers (`guards.json rules.campop.effects`) |
|---|---|---|
| grow | D487 legacy steps, bit-identical | `rules.campop.motion` |
| punch | in 300 ms from 72 % to 110 % at 55 %, settle to 100 %; a shake of 2.5 % x / 1 % y at 12 Hz fading over 420 ms; out 250 ms | overshoot 1.1, shakePct 2.5 |
| flip | width opens from 4 % in 420 ms with a tilt from -4 degrees; a 4 degree swing, period 900 ms, decay 1200 ms; out 300 ms closes the width | edge 0.04, swingDeg 4 |
| neon | the grow, plus a `ujw_pass` kind `neon` filter (rim 1.2 %, glow 4 % of the shorter side, colour `--hud-cyan`) at strength 0 at rest, rising over inMs, 1 in the hold, falling over outMs | rimPct 1.2, glowPct 4 |

Region: overshoot past each side (5 %) plus the shake (2.5 %) is 7.5 %, inside the 18 % pad (`tests/campop.test.mjs`).
Flashes: only the neon changes brightness, once up and once down per pop (a test counts the turns). Entrances < 600 ms,
exits < 400 ms (checked by the guard loader).

### Tests

- `app/host/tests/host-campop-fx.test.mjs` (new): punch, flip, neon, the seeded pick, hide/restore for every effect,
  bad params: 6/6. `app/host/tests/host-campop.test.mjs` (D487, unchanged): 8/8. One earlier run of the fx file failed
  once: the flip trace had no out steps and the rest came about 390 ms late (the host's tick did not run for that
  time); a debug run and the next full run were clean. Cause UNVERIFIED (machine load next to the open studio).
- `tests/campop.test.mjs` (fx params, guards, registry), `tests/flags.test.mjs`, `tests/effect-guards.test.mjs`,
  `tests/event-core-streamerbot.test.mjs` (GetBroadcaster: off, on again, noted once; old answer notes nothing),
  `tests/spoken-chat-e2e.test.mjs`: 96/96 after the fixes.

## D491 b and the review fixes (2026-12-05)

An independent Opus review of 7b2169b2, 655fd0bf and 05a5bf5a found the effect math sound and listed six findings.
The user then picked four more effects from the research shortlist. Research round 2:
`docs/evidence/2026-12-05-campop-effects-research.md`.

### Review fixes

| Finding | Fix | Test |
|---|---|---|
| HIGH: the fail-safe lived only in the studio | The host's tick asks `Overlay::campop_decider()` (an atomic set with the child's state) every frame; no decider alive drops the pop and shows the camera at its base look; `campop_hides` and `campop_look` also need it. `campop.testDecider` (test hooks) stands in for the child | `host-campop-decider.test.mjs`: the real overlay child killed mid-pop, camera shown at base 29 ms later (1 dead tick), hidden again when the supervisor restarts the child. `host-campop-fx.test.mjs`: testDecider false mid-flip |
| MEDIUM: `on:false` could be refused with the rest | `campop.set` applies off (reset, camera at base, filters removed) before it rethrows; the studio sends a bare `{on:false}` | host: `{on:false, fx:{enabled:['spin']}}` rejected, status off, camera at base; unit: the bare off call |
| MEDIUM: neon on the shared source | Neon and dim filters go on the layer's own wrapper (a wrapper is made for a camera without effects through the D260 swap), keyed per canvas, scene and layer; re-synced after layer add / remove, effects change, scene remove, project load | host: `wrapped` true, `sharedFilters` 0; circle mask: no neon; mask removed: neon back; layer removed and re-added: neon back; hide/restore asserts `neonFilter === false` for all 7 effects |
| MEDIUM: neon flashes not measured | `tools/fx-test.mjs --campop neon|spotlight` renders the host's own pop, records and analyses it | see Flashes below |
| MEDIUM: flaky flip test | Trace entries carry `ticks` and `busyTicks`. The flip test checks the opening strictly only when the first frame came in time, and in any case that it never closes while opening. The D487 step test accepts a missing or late step only when the trace shows a video-thread stall | 3 flip runs: first frame at 3, 9 and 15 ms, 57-60 fps, at most 1 busy tick |
| LOW | the guard loader checks every effect's reach against `regionPad`; masked cameras get no neon (Settings line); a grown-back flip or squash has no in-tilt / in-squash; Streamer.bot warns only for platforms that are enabled outputs in `stream-setup.json` | effect-guards, host flip-extend test, event-core-streamerbot |

The roughly 390 ms stall: in 2 of about 10 host runs today the trace's tick count stopped for 300 ms to 1.3 s while
`busyTicks` did not move (a D487 run: 215 ticks in 4.9 s, the out steps drawn in no frame). So the model lock was not
held; libobs's video thread did not tick. Every run was next to the open studio on the same GPU. Cause UNVERIFIED.

### New effects

| Effect | Host test (`host-campop-fx.test.mjs`) |
|---|---|
| Voice bounce | silent: full size; a choppy level (0.4 / 0.02 every 60 ms): each 60 ms step under the full range; loud: bigger than 2 % and at most 4 %, lifted at most 1.5 % of the height; grows in in steps |
| Squash and stretch | wide then tall in the entrance, never past `amount`, still in the hold, plain shrink out, ends at base |
| Slide | starts off to the left (the nearest edge), moves along x only, never back, full size while sliding, leaves to the left, ends at base; the alert layer does not move |
| Spotlight | a dim filter on the game layer only (0 at rest, on its own wrapper); the alert and the camera have none; a plain pop does not dim; a spotlight pop fades to 0.4 with no flicker and back to 0; inside the cooldown refused, after it taken; off removes the filter |

### Flashes

`node tools/fx-test.mjs --campop <fx> --canvas <h|v> --write` (host render of one pop, recorded at 30 fps and analysed
with the D487 definition `wcag2-2.3.1-general+red`; a green camera over a light grey game layer, the worst case for the
dim). Results in `data/effects/flash-measurements.json` and the effects' `source` in `guards.json`.

| Effect | Canvas | Flashes/s (limit 3) | Transitions in the worst 1 s | Frames |
|---|---|---|---|---|
| campop-neon | H | 0 | 0 | 270 |
| campop-neon | V | 0 | 0 | 270 |
| campop-spotlight | H | 0.5 | 1 (the fade down; the fade up is about 4 s later) | 270 |
| campop-spotlight | V | 0.5 | 1 | 270 |

Grow, punch, flip, bounce, squash and slide change size and position only, no brightness: nothing to flash.

### Test counts

- Host: `host-campop-fx.test.mjs` 14/14, `host-campop.test.mjs` (D487) 8/8, `host-campop-decider.test.mjs` 1/1:
  23/23 in one run after the last change. Earlier today one D487 run failed on the stall above (before the
  stall-aware check).
- Unit: `tests/campop.test.mjs`, `tests/effect-guards.test.mjs`, `tests/flags.test.mjs`,
  `tests/event-core-streamerbot.test.mjs`, `tests/feature-settings.test.mjs`: 102/102.
- QML (studio rebuilt): Settings > Camera with the 8 effect switches 1/1. In the same file, Settings > Clips tests not
  touched here failed (Record while live: "a draft until Save"; RL5 own looks; D413 and D488 b once, then passed on a
  rerun) and the lag monitor test once; none uses a camera file. Not fixed here.
