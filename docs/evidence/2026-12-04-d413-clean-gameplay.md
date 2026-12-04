# D413 item 1: clean gameplay recording (2026-12-04)

Result: PASS (headless loopback and unit tests). Real stream use: UNVERIFIED (awaiting live test).

What it is: while the H recording runs, the capture card alone (no overlays, no face cam, its full frame fitted into
the H canvas size) is recorded to `<H base>-g-<stamp>.mkv` next to it. Setting: Settings > Clips "Also record the game
alone" (`settings.json` `clips.cleanGameplay`, default on). BeatDrop's H cut prefers that file; render.json `source`
says which file was used. V cuts are unchanged.

## Design

- Graph: compositor (canvas H, canvas V, and a private canvas G) -> rungs -> sinks. Canvas G holds one private scene
  with the capture-card layer's shared source, fitted (scale inner) to the H canvas size. Rung `clean` (canvas G,
  NVENC h264 CBR, `data/live/clean-gameplay.json` kbps, keyframe every 2 s) feeds one record sink `record-clean`,
  which uses the shared AAC encoder (audio encoded once). The sink does not own an encoder.
- Budget: the output build probes the plan's NVENC sessions plus one, at runtime (no hard-coded limit). Fewer than
  the plan needs: the existing refusal. The plan fits but no extra session, or no NVENC: the clean track is skipped,
  with the reason in `outputs.status` `clean` and in the configure warnings. The plan's rungs and sinks are unchanged.
- Start and stop: `record-clean` follows the H record sink. `outputs.start` of the H sink starts both side by side
  (one file stamp, the two `obs_output_start` calls on two threads, joined before returning). If H did not start, the
  clean sink is stopped again. It never starts alone, and not while the card is unplugged. It stops with H.
- Switch: RPC `outputs.clean {on}` (the server sends it after Settings is saved). Applied at once when idle, else at
  the next start from idle (`pending`).
- Cleanup: "Delete clipped recordings" deletes a session's `-g-` file once its H file is deleted as clipped and
  reviewed. A `-g-` file is never treated as an H session.

## Commands and results

Checks before GPU work: `node tools/live-check.mjs` gave `live-check: off air`. A process check by the install path
(`%LOCALAPPDATA%\Ujwalam`) found no process.

Host build (BelowNormal, 4 jobs):

```
$env:CMAKE_BUILD_PARALLEL_LEVEL='4'; cmd /c "start /belownormal /b /wait node app/host/tools/build.mjs"
built ...\out\host\build\ujwalam-host.exe
```

Headless loopback test (H 1280x720@30, V 720x1280, a test capture card windowed in H under a magenta overlay band):

```
$env:UJWALAM_HEADLESS='1'; node --test --test-timeout=300000 app/host/tests/host-clean-gameplay.test.mjs
probe: {"codec":"h264","encoderId":"obs_nvenc_h264_tex","requested":3,"available":true,"started":3,"limitReached":false,"firstFailure":null,"nvmlSessionsBefore":0,"nvmlSessionsDuring":3,"durationMs":1082}
start gap H -> clean: 8 ms (0.24 frames at 30 fps)
durations: H 6.100 s, clean 6.133 s
clean file: 7589293 bytes in 6.13 s = 4.455 GB per hour (test pattern; CBR budget 4.57 GB/h)
✔ H + V + clean: the clean file is the capture card alone, 16:9 at the canvas size, same stamp, starts with H
✔ budget: no free NVENC session or no NVENC = no clean track, with the reason; H and V record as before
✔ the switch: off while idle removes it at once; a switch while recording waits for the next start
✔ the card unplugged at the start: the clean track does not start, H and V do; no capture-card layer = no clean track
ℹ tests 4  ℹ pass 4  ℹ fail 0
```

The first test checks: the clean file name (`cg-g-<H stamp>.mkv`, next to the H and V files), h264 at 1280x720, one AAC
track, the same length as H within 3 frames, and the start gap within 2 frames. It samples a 32x18 frame: every
sampled clean pixel is the game colour, including where the overlay band and the background sit in H. As a control,
the H file shows the overlay band and the background at the same points.

Probed sessions: 3 requested (H rung, V rung, clean rung), 3 started, NVML 0 before and 3 during. The budget test
uses `outputs.cleanTestProbe` (test hooks only) to replay "2 started" and "no NVENC": the clean track is skipped with
its reason, and H and V record as before.

Disk use per hour: 4.46 GB (measured, headless test card, 10000 kbps CBR + 160 kbps AAC). The CBR budget is 4.57 GB
per hour. This is inside the plan's 4-6 GB. Settings shows the measured figure ("about 4.5 GB more per hour").
Real gameplay at CBR should land at the budget: UNVERIFIED until a real stream.

Unit tests:

```
node --test tests/clean-gameplay.test.mjs tests/recording-cleanup.test.mjs tests/clips-again.test.mjs tests/record-clips.test.mjs tests/studio-ui-alpha.test.mjs tests/package-alpha.test.mjs
python -m unittest tests.py.test_clean_gameplay
```

```
node --test tests/studio-qml-settings.test.mjs tests/recording-cleanup.test.mjs tests/clips-again.test.mjs tests/clean-gameplay.test.mjs tests/record-clips.test.mjs tests/studio-ui-alpha.test.mjs app/host/tests/host-api.test.mjs
ℹ tests 169  ℹ pass 169  ℹ fail 0
python -m unittest tests.py.test_clean_gameplay tests.py.test_beatdrop
Ran 73 tests  OK (skipped=47; the skipped BeatDrop tests need local footage)
node --test tests/package-alpha.test.mjs
ℹ pass 21  ℹ fail 0
```

Full CI (`npm run ci`, studio not open, off air): 16/17 steps passed (build, lint, build-host, build-studio,
build-setup, bench, test-host, test-py, test-ocr, test-capture, the validators, private-scan, legacy-verify,
stray-mocks). The `test` step had 4 failures:

- 3 were settings expectations that did not yet list `cleanGameplay: true` (`tests/studio-ui-server.test.mjs`,
  `tests/user-settings-match-gate.test.mjs`). They are fixed, and both files pass (44/44).
- 1 was `tests/posting-e2e.test.mjs` "nothing is sent to Instagram while a stream is live". It does not touch this
  change, and it passes when run alone. It is timing under the full parallel run (UNVERIFIED cause).

## Not checked

- UNVERIFIED: real stream use (a real capture card, a full live session with three stream rungs plus the clean rung).
- UNVERIFIED: NVENC throughput with a fourth encode next to the live rungs on the RTX 4050. The probe checks only the
  session count, not encoder load.
- UNVERIFIED: real-game disk use per hour.
- The clean file fits the card's full frame into the H canvas. It does not copy the H layer's crop or position.
