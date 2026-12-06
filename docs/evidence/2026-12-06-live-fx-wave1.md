# Live game effects, wave 1 (D493, 2026-12-06)

Plan: `docs/plan/2026-12-06-gameplay-live-fx-plan.md` (decision 1.1 "effects that work today" and decision 2 "effect
sets"). Research: `docs/evidence/2026-12-06-live-gameplay-fx-research.md`. Source of the looks and motion: the approved
lab gallery (`<scratch>/live-fx-lab/`, local only).

Status: built and tested headless. Not yet used on a real stream, so every live item below is UNVERIFIED until a test
stream with no high-severity feedback.

## What was built

| Plan id | Effect | Switch (Settings > Game effects) | Trigger (events already live) |
|---|---|---|---|
| A6 | Big-moment takeover | `live-fx-takeover` | kill-chain save whose strongest medal weighs at least "Fury Kill" in `data/clip/ranking.json` |
| E4 | Instant replay PiP | `live-fx-replay` | the same save: its H replay file (V if no H), muted, 0.5x, 4 s, from `anchorBack` |
| F4 | Voice word | `live-fx-voice-word` | event-core `voice.callout` (D489: the matched word only) |
| G2 | Hype meter | `live-fx-hype` | chat messages (counted, text never read) and kill-chain saves; decays; full = level-up |
| G3 | Emote fountain | `live-fx-fountain` | a normal (not big) kill-chain save, from the moment pool |
| H2 | Edge arcs | `live-fx-arcs` | a normal kill-chain save, from the moment pool |

Not built in this wave:

- **F3 mic-reactive ring and E6 hype layout swap:** camera pop D491 already covers them (voice rim and voice bounce for
  F3; the spotlight and the V camera takeover for E6). Building them again here would put two effects on the camera.
- Anything that needs a per-kill event (plan decision 1.2): not built. Every effect here waits for the existing
  kill-chain save, which reaches overlays 12-15 s after the last kill.

## Effect sets (looks)

- Three looks, each a preset of the `live-fx-look` function (`registry/presets/lfx-look-{esports,neon,fire}.json`):
  a palette of colour roles (`a`, `b`, `c`, `deep`, `hot`, `arc`, `text`) that each name a brand token from
  `legacy/brand/tokens.css`. The page reads the token, never a colour literal (test: no hex or rgb in the page).
- Picked with `createPool` (seeded `mulberry32`, seed 20261206 in `data/effects/live-fx.json`, no-repeat-last-1) from
  the looks whose switch is on. One look per stream (new pick when the stream goes live) by default;
  `live-fx-look-per-moment` (off) picks one per moment, never the same twice in a row. All looks off = Esports.
- The bursts (fountain, arcs) are a second pool (`registry/pools/live-fx-moment.json`). When the guards refuse the
  picked burst, the other one is tried once.
- **Colour difference from the lab:** the lab used its own gold. The brand tokens have no gold of that shade: `--flare`
  is a salmon (#f6937d). The port follows the brand tokens (overlay rule "tokens only"), so Esports is flare and light
  ink with the cool blue arcs, not lab gold. Settings and the flag summaries say "your theme's" colours, not gold.

## The shared budget (no stacking)

All six effects go through `services/overlay-server/guards.mjs` `gate()` with their own entries in
`data/effects/guards.json` (source and status on every number; timing status `unverified`, source `D493: ...`):

| Guard | Duration | Region | Priority | On overlap |
|---|---|---|---|---|
| `lfx-takeover` | 2300 ms | `lfx-center` | 90 | queue |
| `lfx-replay` | 6300 ms | `lfx-pip` | 60 | queue |
| `lfx-voice` | 2100 ms | `lfx-center` | 50 | queue |
| `lfx-hype-level` | 1900 ms | `lfx-hype` | 55 | queue |
| `lfx-fountain` | 3050 ms | `lfx-fountain` | 45 | drop |
| `lfx-arcs` | 800 ms | `edge` | 40 | drop |

- Stream brake (D494, merged 2026-12-06): `lfx-takeover`, `lfx-replay`, `lfx-hype-level`, `lfx-fountain` and
  `lfx-arcs` carry `"heavy": true` (with `heavySource`), so at brake level 2 the gate refuses them with reason `brake`.
  The voice word (plain DOM letters) keeps running. Test: `stream brake (D494)` in `tests/live-fx.test.mjs`.
  Review fix M3: at level 2 the director sends no hype meter frames (they do not pass the gate), and the page reads the
  `brake` frame: it starts no new heavy effect, makes one particle in three and pauses the meter's shimmer loop.
- **The guard covers what is on screen (review M1, L4):** every cue carries `maxMs`, its guard's `durationMs`, and the
  page fits the whole timeline into it (hold, exit, the takeover's streaks, the fountain's last glyph, the arcs). The
  replay waits at most 1.5 s for its seek (then it is skipped), plays 4 s, 400 ms, a 320 ms exit: 6300 ms (was 4750,
  while the page could run about 7.7 s). The page's own fallback durations are checked against `guards.json` by a test.
- **No cut (review M2):** a new takeover, replay or voice word sends the old one out with its exit (300 ms, the old
  replay paused first) instead of removing it.
- A queued effect is sent when `setDeliver` releases it (queue time-to-live 3 s, as for every effect).
- New: a region may carry `rectsV`, its own rects on the vertical canvas (`lfx-pip` sits top right on H and in the
  lower middle on V).
- **Camera:** the camera pop holds region `camera` for 5 s on every kill chain (D491 spotlight). The new regions were
  drawn to stay clear of the built-in scenes' camera boxes on H and V (test `guards: ... avoid the built-in camera
  boxes`), so a pop does not block them. `lfx-center` (new) is the middle of the screen, above the H camera. The
  takeover still covers the whole canvas with its bars and streaks: it cuts a hole at the live camera box (the
  director sends `camPopRegion(info, 0.04)` with the cue; CSS `clip-path` with an even-odd polygon and a canvas clip for
  the particles), so the camera stays clear. Edge arcs use the shared `edge` region and drop while a pop holds it; the
  fountain drops too, so bursts never wait 3 s and play late.

## Pieces

- Director: `services/overlay-server/livefx.mjs` (`createLiveFx`). D494 live game events come first (review M3): a
  medal plays the chain's moment at once (the takeover for a big medal, else one burst; once per chain, a later big
  medal of the same chain still gets its takeover once), a kill fills the hype meter (`game` in `live-fx.json`). The
  host's `hype` op then reads the newest `live-clips/<session>/saves.jsonl` tail (64 KB) for up to 4 s (poll 150 ms):
  with a game moment in the last 30 s it adds only the replay, without one it plays the whole moment (the fallback).
  The newest session is the one with the newest `saves.jsonl` (was: the newest folder, which made a test flaky).
  Replays: only an existing file named `replay-*.mkv|mp4` whose real path (links resolved) sits directly in the host's
  replay folder, given to the overlay child as `--replay-dir <recordings>/replay` (review L5; no folder, no replay),
  handed to the page as a random 16-hex token (`/_ujwalam/livefx-replay/<token>`, the last 6 kept, each for 60 s after
  its cue, all dropped on stop: review L6). Wired in `services/overlay-server/index.mjs` (bus `livefx`, effects scope;
  `gameEvent` and `setBrake` feed the director) and `app/host/overlay/child.mjs` (`hype` op, `--replay-dir`).
- Replay route: `services/overlay-server/static.mjs`, loopback only like the rest; token map only (no path from the
  URL), byte ranges (206 / 416), `nosniff`, `no-store`.
- Page: `services/overlay-server/pages/ujwalam-live-fx/` (`index.html`, `livefx.js`). Plain script, safe DOM (no
  `innerHTML`), no CDN, loopback feed only, brand tokens only. Exits capped at 380 ms; entrances end by 600 ms (the lab's
  takeover fill and caption and the voice word's last letter were pulled in to meet this). Runtime flash guard at 3/s.
- Data: `data/effects/live-fx.json` (the wiring), registry functions `big-moment-takeover`, `instant-replay-pip`,
  `voice-word`, `hype-meter`, `emote-fountain`, `live-fx-look`, `edge-discharge` 0.1.1 (arcs); presets `lfx-*`; pools
  `live-fx-looks`, `live-fx-moment`. `node tools/registry-validate.mjs`: OK.
- Switches: 11 flags on the new Settings page "Game effects" (`data/flags.json`, page `livefx`): the master
  `live-fx`, one per effect, one per look, all ON (onBy D493), plus `live-fx-look-per-moment` (off).
- Settings > Game effects (`app/studio/qml/SettingsGameFx.qml`): the switches with plain hints, and "Add game effects
  to this scene", which puts "Live FX H" and "Live FX V" on top of the active scene (`POST /ui/api/livefx/add-layers`,
  `services/studio-ui/livefx-routes.mjs`; shared `ensurePageLayers` in `services/elements/index.mjs`).

## Big-moment rule (from existing data, not invented)

- The weights are the clip ranking's medal weights (`data/clip/ranking.json`): Triple 3, Fury Kill 4, Frenzy / Super /
  Merciless / Ruthless 5, Mega / Ultra / Brutal / Nuclear / Ultimate Terminator / Relentless 6. The threshold "at least
  Fury Kill" is in `data/effects/live-fx.json` (`bigMoment`). The word shown is the strongest medal's name without
  "Kill" (for example FURY, MEGA). The medal detectors are themselves still unverified (AGENTS.md), so this rule is
  UNVERIFIED on real play.

## Tests

```
node --test tests/live-fx.test.mjs
ℹ tests 22  ℹ pass 22  ℹ fail 0
```

Review fixes (2026-12-06): `node --test tests/live-fx.test.mjs tests/effect-guards.test.mjs` passed 12 runs in a row,
then 20 more runs, 4 at a time (32/32). Related suites after the fixes (campop, d494-live-events-brake, data-reload,
effect-guards, element-flash-static, elements-events, feature-settings, flash-detect, live-fx, overlay-child-mic,
overlay-server, stream-brake, voice-callout, event-core-counters): 197 tests, all pass. New tests: game events first
(one moment per chain, the save adds only the replay, the fallback), the brake (no meter frames at level 2), replay
folder checks (outside, sub-folder, `..`, a link out, no folder), token expiry and stop, `maxMs` on cues, and the page's
fallback durations and heavy list against `guards.json`. The flaky failure: the session folder was picked by the
folder's time, which does not change when its file is written, and two test folders made in the same millisecond tied.

Covers: presets and params, flags (11, page, defaults), guards (regions clear of the camera, measurements present),
`rectsV`, the big-moment rule, `saves.jsonl` reading and the replay file checks, the director (big moment with camera
box and replay token, the burst fallback when refused, no row in time, the queue and `deliver`, master and effect
switches, looks per stream / per moment / one on / none on, hype pacing, decay and level-up, the event-core bus), the
replay route (200, 206, 416, 404 for unknown tokens and non-replay files), the layer add, and the page rules.

Related suites, run together (`node --test`, 17 files): campop, effect-guards, elements (4 files), feature-settings,
flags, overlay-child-data-dir, overlay-root, overlay-server, rareui-slice0, studio-ui-elements-card,
studio-ui-effects, studio-ui-server, studio-ui-flags-feedback, live-fx: 269 tests, 267 pass before the two fixes below,
all pass after them:

- `effect-guards`: "every effect's timing is legacy" now allows the new `lfx-*` entries, whose timing is honestly
  `unverified` with a `D493:` source (no legacy twin).
- `flags`: "decision D493 is in the log" passes once this decision is logged.

`tests/studio-qml-settings.test.mjs` gained a Game effects test and its page lists (16 pages). Run against the studio
built by the commit hook (headless, test data root under the scratch folder):

```
node --test --test-name-pattern="Game effects|nav groups|Settings button opens|Settings > Camera" tests/studio-qml-settings.test.mjs
ℹ tests 4  ℹ pass 4  ℹ fail 0
```

The whole file was not run (it ran past an 8-minute limit here); the other tests in it do not touch this page.

## Flash measurements

`node tools/live-fx-flash-test.mjs --save` (headless Chrome, 30 fps frame capture, WCAG 2.3.1 general + red flash
counting, the same method as the D491 measurements). Saved to `data/effects/flash-measurements.json` (method `frames`,
2026-12-06). Takeover and hype were run in all three looks, the others in Esports; the worst run is saved.

| Effect | H flashes/s | V flashes/s |
|---|---|---|
| Takeover (Esports / Neon / Fire) | 0.5 / 0.5 / 0 | 0 / 0 / 0 |
| Replay | 0 | 0 |
| Voice word | 0 | 0 |
| Hype level-up | 0 | 0 |
| Emote fountain | 0 | 0.5 |
| Edge arcs | 0 | 0 |

Worst: 0.5 flash/s (limit 3; before the review fixes the fountain on V measured 1). The takeover was measured again
after the camera hole was added (same numbers), and everything again after the review fixes (20 runs, 0 over).
Control (`--control`: the arcs and voice word re-cued faster than the guard allows) fails at 5.5 flashes/s on every run, as it must, so
the tool sees flashes. Screenshots of every effect (local only): `<scratch>/lfx/shots/`.

## UNVERIFIED

- Everything on a real stream: timing, look, regions on the user's own scenes, cost on the stream laptop (plan rule:
  measure on the next test stream).
- Replay playback of `.mkv` in the host's browser source (CEF); the page skips the replay if the file does not seek
  within 1.5 s.
- The game-event chain gap (`game.chainMs` 15 s) and cover window (`game.coverMs` 30 s) are agent defaults.
- The interplay with camera pops on the user's own camera position (the hole follows the live camera box; the regions
  were checked only against the built-in scenes' boxes).
- Hype meter values (chat add, kill add, decay, level size) are the lab's; tune them from a stream.
- Medal detectors and so the big-moment rule (see above).
- The D489 voice-callout page also shows the callout word. With both layers in a scene the word may show twice; the
  user may want one of the two switched off.
- The `Bahnschrift` display font is a Windows font; the page falls back to the token font stack where it is missing.
