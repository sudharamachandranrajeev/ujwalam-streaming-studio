# D486 and D488 b — Performance 1080p preset, preset checks, clean gameplay paused while streaming (2026-12-05)

## What was built

- `data/stream/stream-presets.json`: the preset "Performance 1080p", with the source of each value. Its encoder values are
  the quality preset `steady` in `data/stream/stream-options.json` (NVENC p4, tune hq, one pass, no lookahead,
  2 B-frames, psycho-visual tuning off).
- `services/studio-ui/stream-presets.mjs`: load, show, apply (`sharedH`: landscape outputs lose their own size and
  bitrate, so one rung feeds YouTube H, Twitch, Kick and Facebook), and "which preset is in use".
- `services/studio-ui/preset-checks.mjs`: one row per platform plus two rows for this computer (see D486).
- `services/studio-ui/preset-loopback.mjs`: the short local test encode on a second headless host with the test card.
- `services/studio-ui/stream-preset-routes.mjs` and the wiring in `services/studio-ui/server.mjs`.
- `app/studio/qml/SettingsStream.qml`: the PRESET card (list, two plain lines, Load preset, Check again, the results,
  Run Twitch speed test with its explanation).
- Host (`app/host/src/outputs.cpp`, `outputs.h`, `methods.cpp`, `host_config.cpp`): `options.psychoVisual` on NVENC
  rungs (obs-nvenc `adaptive_quantization`); `stream.start {bandwidthTest}` for a Twitch speed test decided per start;
  the clean gameplay pause while streaming (`pauseWhileLive`, `outputs.clean {pauseWhileLive}`).
- D488 b Node and QML: `clips.cleanGameplayPauseLive` (default true), sent to the host at start and on Save; the switch
  "Pause the clean gameplay recording while streaming" in Settings > Clips.

## The validation proof

`tests/stream-presets.test.mjs` applies the preset to a setup with all six outputs (YouTube H, YouTube V, Twitch, Kick,
Facebook, Instagram) and runs `services/outputs/validate.mjs` against every file in `data/platforms/`:

- errors: none.
- warnings: only NOT_RECOMMENDED (AAC 160 kbps against the 128 recommended by YouTube and Facebook; 48 kHz against the
  44.1 kHz recommended by YouTube and Instagram) and 16 UNVERIFIED_LIMIT notes from the platform files. validate.mjs does
  not flag 6000 kbps on YouTube H; the preset checks add that Warning from `recommendedByResolution` (17000 for 1080p60).
- graph: 3 rungs. `1920x1080@60 6000 kbps` feeds facebook, kick, twitch, youtube-h; `1080x1920@60 7500 kbps` feeds
  youtube-v; `720x1280@30 4000 kbps` feeds instagram. One AAC track, 160 kbps, 48 kHz.
- host plan params: `options { preset p4, multipass disabled, tune hq, bf 2, lookahead false, psychoVisual false }`.

## Test runs (2026-12-05, targeted, below-normal priority, TEMP in the scratch folder)

Host and studio rebuilt (`node app/host/tools/build.mjs`, `node app/studio/tools/build.mjs`): both exit 0.

| Command | Result |
|---|---|
| `node --test tests/stream-presets.test.mjs tests/stream-preset-routes.test.mjs tests/stream-setup.test.mjs tests/youtube-presets.test.mjs tests/studio-ui-stream-settings.test.mjs tests/clean-gameplay.test.mjs tests/platform-connect.test.mjs tests/youtube-events.test.mjs tests/studio-ui-readiness.test.mjs tests/stream-apply-d387.test.mjs` | 204/204 pass |
| `node --test tests/studio-qml-stream.test.mjs` (headless probe, new "D486 Preset" test included) | 17/17 pass |
| `node --test --test-name-pattern="Settings > Clips" tests/studio-qml-settings.test.mjs` (new "D488 b" switch test included) | 32/32 pass |
| `node tools/lint.mjs` | 0 findings |
| `app/host/tests/host-clean-gameplay.test.mjs` | not run: the studio was open (GPU test) |

The QML probe test loads the preset with one click and checks the saved setup (6000 kbps, quality `steady`), the six
platform rows (each OK, Warning or Problem with a sentence), the two computer rows, the test-encode row after the load,
and that the speed test did not run. The stored test key reached no shell output, log line or file.

## What each check can and cannot do

- Key present: reads only whether a value is stored; it never shows, returns or logs it. It cannot tell if the key is
  still valid on the platform.
- Server reachable: a TCP (rtmp) or TLS (rtmps) connect, closed at once. It sends no key and no video, so it does not
  prove the platform takes the stream.
- Twitch nearest server: Twitch's own ingest list (the default it gives first), compared by host name with the stored
  server. It does not measure speed; that is the separate Run Twitch speed test click.
- Kick: key and server only. Kick goes through Streamer.bot (D2); nothing is sent to Kick.
- YouTube: read-only API (liveStreams, liveBroadcasts) when signed in: the stream that the key belongs to, its status,
  health, size and frame rate, and an upcoming or live event bound to it. Not signed in = a Warning row.
- Limits: `validate.mjs` findings for that output.
- NVENC: `encoders.probe` on the studio's host for the number of video encoders the plan needs. When something runs,
  the host refuses the probe and the row says the encoders are checked when you go live.
- Bots: a TCP connect to the Streamer.bot and Speaker.bot ports in use.
- Test encode: the exact rungs and encoder settings on generated test video, so it checks the encoder and the plan,
  not the capture card, scenes or network. 10 s per run; bitrate within 15 %, keyframes within 0.25 s of 2 s.

## UNVERIFIED

- YouTube Studio calling 6 Mbps low for 1080p60: not seen on a real stream.
- Twitch speed test: tested with a fake host (routes) and the real host against a local ffmpeg listener (key plus
  `?bandwidthtest=true`, refusals). It was not run against Twitch (no real platform traffic in this task). What Twitch
  shows during a bandwidth test was not checked here.
- YouTube keyStreamInfo against the real API: covered by fakes only.
- Go live yielding to a running check in `server.mjs`: covered by route tests only, no server-level test.
- Test encode and the host tests ran on the test card with the studio closed, not next to a running studio.
  (Earlier lines on this page that say "not run" were true before the review-fix run below.)

## Review fixes (2026-12-05)

See D486 review fixes in `docs/plan/2026-10-29-v1-decisions.md`.

| Command | Result |
|---|---|
| `node --test tests/stream-presets.test.mjs tests/stream-preset-routes.test.mjs tests/d468-stream-quality.test.mjs tests/r1-phase1-lag-pause.test.mjs tests/live-test-kit.test.mjs tests/golive-routes.test.mjs tests/stream-apply-d387.test.mjs tests/studio-ui-stream-settings.test.mjs tests/studio-ui-readiness.test.mjs tests/clean-gameplay.test.mjs` | 166/166 pass |
| `node tools/lint.mjs` | 0 findings |
| `node app/host/tools/build.mjs` | exit 0 |
| `node --test app/host/tests/host-stream-preset.test.mjs` (new; BelowNormal, studio closed, off air) | 3/3 pass |
| `node --test app/host/tests/host-clean-gameplay.test.mjs` (D488 b now also checks the host log) | 15/15 pass |
| real test encode, first run: `runPresetLoopback` with the Performance 1080p preset, six outputs, scratch data folder | ran; Problem on the Instagram rung: "frame rate 60, planned 30" |
| cause | the judge read `avgFps` first. The FLV header carries the canvas rate (60), not the rung rate. Fixed: it reads `measuredFps` (frames over span) first; regression case added to `tests/stream-preset-routes.test.mjs` (10/10 pass) |
| real test encode, after the fix (13.3 s) | OK: h-main 1920x1080 59.8 fps 5990 kbps GOP 2 s; v-main 1080x1920 60 fps 7575 kbps GOP 2 s; ig-v 720x1280 30 fps 4116 kbps GOP 2 s; AAC 48 kHz stereo on all |
| `tests/studio-qml-stream.test.mjs`, `tests/studio-qml-settings.test.mjs` (Clips filter) | headless, BelowNormal: stream 17/17 pass; settings with `--test-name-pattern=Clips` 19/19 pass |

New route tests:
- Go live during a speed test: Twitch is stopped before the real start, and the test does not stop it again.
- The speed test never stops a sink that is not in test mode.
- Go live aborts a test encode and waits for its host.
- The test encode re-checks at each stage and kills its host on Go live.
- A speed-test stream is not live for the lag pause or the quality timeline.
