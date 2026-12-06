# Live gameplay events, clip work after the stream, and the stream brake (D494), 2026-12-06

Plan: `docs/plan/2026-12-06-gameplay-live-fx-plan.md`, decisions 1 (step 2) and 4. Research:
`docs/evidence/2026-12-06-live-gameplay-fx-research.md`. Baseline (2026-12-05 stream): 0 % late frames, GPU 37 % mean
(60 % max), NVENC 32 % mean, clip and AI workers 29 % CPU.

Status: built and tested with fixtures and unit tests. Not yet used on a real stream: every live part is UNVERIFIED.

## 1. Detector hits as overlay events

Path (the existing live clipper; no new model, the 1 fps scan is unchanged):

```
live_worker.py tick (1 fps: frames.grab -> FrameScanner.scan -> LiveChain.step)
  -> live_events.LiveEvents.step(t, rows, kill_feeds, at_ms)      events from this frame's rows
  -> live_events.EventSender (own thread, queue 32, drops oldest)  host RPC game.event (clips token)
  -> host Overlay::game_event                                      {"op":"game",...} line to the overlay child
  -> child.mjs onGame -> server.gameEvent -> bridge.publishGame    feed frame type "game", scopes effects + display
```

- Event names and their detectors are data: `data/games/codm/live-events.json` (schema
  `data/games/live-events.schema.json`, checked by `tools/game-validate.mjs` and again by `live_events.check_live_events`).
  Engine code names no event. Shipped, all enabled: kill, death, medal, multikill, win, mvp, revenge, and loss (W1
  DEFEAT; on by the user's decision of 2026-12-06, under the name "loss", unverified like the rest). Status of the file:
  proposed.
- Only enabled events leave the worker. A hit counts when the detector row signals, or when its reasons are a non-empty
  subset of the event's `allowWhy`. Kills come from the own-kill feed list (new entries since the last frame; a counter that starts again, after a new
  scanner or match, counts its kills from the start, D494 review).
- Repeats: the same (event, detector, label) is held for `holdSec` (4 s); a second detector for the same event within
  `mergeSec` (2 s) is merged into the first. Memory is bounded (256 keys).
- A bug in the event step never stops the clipper (logged as "live events skipped a frame"). A host that does not answer
  is logged once a minute; events are moments and are never queued for later.

### Event API (for the overlay effects agent)

Host RPC `game.event` (clips role only; the api and markers tokens are refused):
`{event, detector, status, atMs, seq, label?, mode?, tier?}` -> `{delivered: bool}` (false: overlay server off).
Checks: event `^[a-z][a-z0-9-]{0,31}$`, detector `^[A-Z][A-Z0-9]{0,7}$`, status `unverified|verified`, label
`^[A-Za-z0-9 +'.-]{1,40}$` (pack texts only), mode `mp|br`, tier 0..1000, atMs and seq whole numbers 0..2^53.
Unknown fields: -32602.

Feed frame (both scopes, `effects` and `display`):

```json
{ "rp": "event", "type": "game", "timeStamp": 0,
  "data": { "event": "multikill", "detector": "X1", "label": "Triple Kill", "status": "unverified",
            "mode": "mp", "tier": 3, "atMs": 1765000000000, "seq": 12 } }
```

`label`, `mode`, `tier` are null when not known. `atMs` is the wall time of the frame grab; `seq` counts per worker run.
Every CODM detector is `unverified` (2026-12-06): a page that should react only to proven detectors can check `status`.
Server API (in-process): `server.gameEvent(ev)`, exported `gameBusEvent(ev)` (the checked frame or null). Child stats
(`overlay.stats` -> `game`): received, sent, refused, delayMs {p50, p95, max}.

### Latency

| Hop | Measured | How |
|---|---|---|
| Detector scan | about 1 s worst case (1 fps) | unchanged live clipper cadence |
| Event step | p50 0.005 ms, p95 0.015 ms, max 0.072 ms | local probe script (not committed): the fixture's 13 frames x 50 runs through `LiveEvents.step` and `EventSender` |
| Step to host call (sender thread) | p50 0.56 ms, p95 1.03 ms, max 1.16 ms (650 events) | same probe, stub host call, real wall clock |
| Host RPC `game.event` round trip (localhost) | p50 2.52 ms, p95 5.72 ms, max 6.43 ms (30 calls) | `app/host/tests/host-api.test.mjs`, built host, no overlay server |
| Host pipe to feed (child) | p50 0 ms, p95 1 ms (51 events) | `tests/d494-live-events-brake.test.mjs`, the child spawned as the host does |

So an event reaches the overlay feed about 1 s after it happens on screen at most (the scan interval, plus under 10 ms
for the hops), inside the 1-2 s target. The host's write to a running overlay child was not timed in one piece (the
host test has no overlay server): UNVERIFIED, the two halves above add to under 10 ms.

## 2. Heavy clip work after the stream by default

- New Settings switch "Process clips while live" (Settings > Clips > While I stream; flag `process-clips-live`,
  `setting: true`, OFF by default).
- Off: while a stream runs AND is recorded, the live clipper still watches (light kill spotting, the gameplay events,
  the kill-chain marker that also starts the host's kill spotlight), but saves no replay: it writes `marker.add` and a
  `spotted.jsonl` line with `deferred: true`. After the stream, a recorded stream with clips "while live" gets a full
  clip job from the recording ("clip work waited for the end of the stream, making clips from the recording").
- The saves still happen when: the switch is on (the old way), kill snaps are on and allowed (they cut from those saves
  while live; read-only check of `data/posting/stories.json` and the user's story switches, posting code untouched),
  clips for streams are set to off (nothing would clip the recording), or the stream is not recorded.
- A clipper paused while live and recorded (the D454 lag pause or the stream brake) misses kills, so that recording also
  gets a full job after the stream (D494 review).
- Close or crash mid-stream (D494 review): while such a stream records, `<data>/clips/pending-recording.json`
  `{h, v, since, atMs}` names the recording (not with clips off for streams). It is removed once the job is queued at the
  end. At the next start, on the first status: the same recording still running (a launcher restart beside the host)
  carries on; otherwise a full job is queued from it ("ask" mode: the question), unless a job, question or job record
  for it exists. Delete clipped recordings never deletes a recording without a finished clip job (recording-cleanup.mjs
  rule 3), and a queued job keeps it too (rule 4).
- The worker never exits on a write error: `spotted.jsonl` and `saves.jsonl` errors are logged and counted (D494 review).
- Cutting, rendering, scoring, reels and the long video never ran while live; that is unchanged.
- How it travels: `record-clips.mjs` option `liveSaves()` -> `<data>/clips/live-worker.json` `{on, saves, atMs}` ->
  `live_worker.saves_wanted()` -> `Worker.set_air()` (defers only when live and recording and not saves).

## 3. Stream brake

`services/studio-ui/stream-brake.mjs`, values in `data/outputs/guard/stream-brake.json` (status unverified, source and
checked date in the file). The launcher feeds it every 5 s tick: `outputs.status` (render lag, encoder skips,
network drops per stream sink) and, while live, `host.status` (GPU and NVENC load, NVML; 2 s timeout, one call at a time).

| Value | Start value (UNVERIFIED) |
|---|---|
| Window for frame shares | 10 s, at least 300 frames |
| Trouble: late frames / skipped frames | > 1 % / > 1 % |
| Network drops (logged only, never a trigger: pausing local work cannot help the network; D494 review) | > 2 % logged once, again after < 0.5 % |
| Trouble: GPU / NVENC load | >= 80 % / >= 75 % for 15 s |
| Level 2 after | 20 s more trouble at level 1 |
| Healthy (resume) | late and skipped < 0.2 %, GPU < 65 %, NVENC < 60 % |
| Step down | one level per 60 s healthy in a row |
| Level 2 effects | at most 1 play at once, heavy effects off, budget x 0.5 |

Between trouble and healthy the level holds (hysteresis). Off air: level 0 at once. No stream status for 15 s: released.
A gap of more than two windows between samples (a stream that starts) restarts the window and the GPU/NVENC timers.
The host is told the level by `createBrakeSender`: it starts at -1, so the first tick always sends (a host that kept
level 2 from an earlier launcher is cleared); then on each change, and every 30 s while above 0. Stream end sends
level 0; the studio's stop sends `{level: 0}` before the host shutdown (1 s at most). (D494 review.)

Response order:
1. Level 1: the live clipper and the face worker stop (with the D454 lag pause; clip jobs already wait for the end of
   the stream). The live clipper view says "paused to protect the stream ...".
2. Level 2: the host's `overlay.brake` -> overlay guards (`guards.setBrake`) and a feed frame `{type: 'brake', data:
   {level}}`.
3. Down one level per healthy stretch; background work starts again when the level reaches 0.

Every change: a studio log line, a `{type: 'brake', from, to, why, values, at}` row in the open load log
(`<data>/live/quality/<stamp>.load.jsonl`, `load-log.mjs note()`), and `<data>/live/stream-brake.json` for Settings.
Settings > Clips shows "Paused to protect the stream: <why>" while the level is above 0 (state older than 30 s reads as
off).

### Brake API (for the overlay effects agent)

- Host RPC `overlay.brake` (api role): `{level 0..2, maxActive? 0..8, budgetFactor? 0.1..1, reason? ^[a-z0-9 ,._%-]{0,64}$}`
  -> `{ok: true}`; UNAVAILABLE when the overlay server is off. The host keeps the line and sends it again after an
  overlay child restart. `Overlay::brake_level()` (atomic) lets host-side effects (camera pop styles) read the level.
- Overlay child op `{"op":"brake", level, maxActive, budgetFactor, reason}` -> `server.setBrake(b)`.
- Guards (`services/overlay-server/guards.mjs`): at level 2, an effect with `"heavy": true` in `data/effects/guards.json`
  is refused with reason `brake`, any effect is refused once `maxActive` plays run, and the per-minute budget becomes
  `max(1, floor(maxPerMinute * budgetFactor))`. Queued plays refused by the brake are dropped (a moment passes).
  Levels 0 and 1 change nothing in the guards.
- Feed frame `{rp: 'event', type: 'brake', data: {level}}` to both scopes; a page loaded mid-brake gets it on connect.
  A page with heavy work of its own (shaders, particles) may lighten it at level 2.
- No effect in `guards.json` is marked `heavy` yet (shared file, left to the effects agent).

## Tests

| Command | Result |
|---|---|
| `node --test tests/stream-brake.test.mjs` | 8/8 pass (baseline never brakes, levels up and down, hysteresis, load timers, drops logged only, off air, counter reset, sample gap, sender first send and release, Settings state, load log row) |
| `node --test tests/d494-live-events-brake.test.mjs` | 4/4 pass (gameBusEvent, real feed + WebSocket client, guards brake, child ops and hop latency) |
| `node --test tests/feature-settings.test.mjs tests/record-clips.test.mjs` | pass; record-clips 39/39 (deferred saves, a paused clipper, a crash mid-stream and a launcher restart beside a recording all give one full job from the recording; cleanup keeps it) |
| `node --test tests/flags.test.mjs tests/studio-qml-settings.test.mjs tests/studio-ui-server.test.mjs tests/game-validate.test.mjs tests/d488-performance-options.test.mjs` | 90/90 pass |
| `node --test tests/effect-guards.test.mjs tests/overlay-server.test.mjs tests/r1-phase1-lag-pause.test.mjs tests/d468-stream-quality.test.mjs tests/studio-ui-flags-feedback.test.mjs` | pass |
| `python -I -m unittest discover -s tests/py -t tests/py -p "test_live_*.py"` | 50 OK (2 skipped; new: kill counter restart, write errors) |
| `node tools/game-validate.mjs` | OK: codm 0.9.1 (with live-events.json) |
| `node --test app/host/tests/host-api.test.mjs` (built host from the commit hook; role checks, field checks, RPC timing) | 16/16 pass |
| Commit hook quick checks (build, lint, build-host, build-studio, validators, private scan) | 9/9 pass |

## UNVERIFIED

- Every CODM detector (all unverified in the pack), and so every event; the event names are proposed (loss approved).
- Every brake threshold: conservative start values, not tuned on a real stream.
- The whole path in one piece (host write to a running overlay child) and on a real stream.
- No effect is marked heavy yet, so level 2 only limits plays and budget until the effects agent marks them.
- A recorded stream with deferred saves: the full clip job from the recording has not run on a real stream; nor has the
  recovery after a crash mid-stream.

## Files created or changed

Created: `data/games/codm/live-events.json`, `data/games/live-events.schema.json`, `data/outputs/guard/stream-brake.json`,
`services/clip/live_events.py`, `services/studio-ui/stream-brake.mjs`, `tests/d494-live-events-brake.test.mjs`,
`tests/stream-brake.test.mjs`, `tests/py/test_live_events.py`, `tests/fixtures/live-events/frames.json`, this file.

Changed: `services/clip/live_worker.py`, `app/host/src/methods.cpp`, `app/host/src/overlay.cpp`, `app/host/src/overlay.h`,
`app/host/overlay/child.mjs`, `app/host/tests/host-api.test.mjs`, `services/overlay-server/bridge.mjs`,
`services/overlay-server/guards.mjs`, `services/overlay-server/index.mjs`, `services/studio-ui/launch.mjs`,
`services/studio-ui/load-log.mjs`, `services/studio-ui/record-clips.mjs`, `services/studio-ui/server.mjs`,
`app/studio/qml/SettingsClips.qml`, `data/flags.json`, `tools/game-validate.mjs`, `tests/feature-settings.test.mjs`,
`tests/record-clips.test.mjs`, `data/release/CHANGELOG-1.0.md`, `docs/plan/2026-10-29-v1-decisions.md`.
