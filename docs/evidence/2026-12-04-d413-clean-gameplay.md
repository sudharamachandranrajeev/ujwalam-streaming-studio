# D413 item 1: clean gameplay recording (2026-12-04)

Result: PASS (headless loopback and unit tests), after the independent review's fixes (H1-H4, M1-M5, L1-L5, L7;
section "Review fixes" below). Real stream use: UNVERIFIED (awaiting live test).

Correction: the first version of this file said the clean file "starts within 8 ms of H", "never affects streams"
and "stops with H". The 8 ms was the gap between the two start signals, not the files' timestamps; on air the H file
starts up to one GOP later than the clean file (measured below: 0.57 s). The clean recording is a fourth NVENC encode
next to the live rungs, so it can load the GPU; it is now shed when the live encoders skip frames. It now also stops
on its own for the reasons listed under "Stops".

What it is: while the H recording runs, the capture card alone (no overlays, no face cam, its full frame fitted into
the H canvas size) is recorded to `<H base>-g-<stamp>.mkv` next to it. Setting: Settings > Clips "Also record the game
alone" (`settings.json` `clips.cleanGameplay`, default on). BeatDrop's H cut prefers that file; render.json `source`
says which file was used. V cuts are unchanged.

## Design

- Graph: compositor (canvas H, canvas V, and a private canvas G) -> rungs -> sinks. Canvas G holds one private scene
  with the capture-card layer's source, fitted (scale inner) to the H canvas size. Rung `clean` (canvas G, NVENC h264
  CBR, `data/live/clean-gameplay.json` kbps, keyframe every 2 s) feeds one record sink `record-clean`, which uses the
  shared AAC encoder (audio encoded once). The sink does not own an encoder. Canvas G exists while the clean track is
  set up, but its channel holds the scene only while the clean recording runs (idle it draws nothing).
- Budget: the output build probes the plan's NVENC sessions plus one, at runtime (no hard-coded limit). Fewer than
  the plan needs: the existing refusal. The plan fits but no extra session, or no NVENC: the clean track is skipped,
  with the reason in `outputs.status` `clean` and in the configure warnings. The plan's rungs and sinks are unchanged.
- Start (review fix): `record-clean` follows the H record sink. The H recording starts first; the clean recording
  starts right after it with the same file stamp, only if H started and the clean track may start: switched on, not
  shed in this on-air period, enough free disk, the project's current capture-card source (looked up again at every
  start, the studio lock only tried so H is never held up), and the card connected. Otherwise it is skipped and H and
  V start as usual.
- Own state (review fix): the clean sink is never a failed record sink. `outputs.status` `clean.run` is `idle`,
  `recording`, `stopped`, `skipped`, `failed` or `shed`, with `clean.runReason`. The live-test guard ignores clean
  sinks, and a crash resume never names `record-clean` (the host pairs it with H when it may).
- Sync (review fix): the two files do not share a time base. When a stream or the replay buffer already runs the H
  rung's encoder, the H recording joins it at its next keyframe (up to one 2 s GOP late), while the clean recording
  starts a fresh encoder. The host times the first video packet of each file (libobs packet callback: the frame's
  render time and its file timestamp; second review N5) and writes `<G stem>.sync.json` (`offsetSec`: the H file at time t shows the clean file's t +
  offsetSec). The clip maker adds the two container start times, uses the clean file only when the sync file is there
  and the gap is within -2.5..+3 s (-1..+3 s before the third review), and BeatDrop renders the H cut from the clean file at the shifted times while the plan,
  the brightness probe, the footage scan, the V cut and the ledger stay on the H recording.
- Stops (review fix): with its H recording (asked, or H stopping on its own); at once when switched off while
  recording; when its capture-card layer is removed (the source and its device are let go); and it is shed when the
  live encoders skip frames or the compositor lags (`shed` in the data file: 6 skipped or 12 lagged frames in 10 s,
  3 s grace; proposed values, not tuned on a stream) or when free space on the recordings drive drops below
  `minFreeGb` (44 GB, the agreed readiness warning). Each stop is logged with its reason. A shed clean track starts
  again only after everything has stopped.
- Switch: RPC `outputs.clean {on}` (the server sends it after Settings is saved). The same value changes nothing.
  Idle: applied at once. While something runs: off stops the clean recording at once and its encoder and canvas go
  once everything stops; on is set up once everything stops (the supervisor applies it at idle, never inside a start,
  so Go Live is not slowed).
- Cleanup: "Delete clipped recordings" deletes a session's `-g-` file once its H file is deleted as clipped and
  reviewed, and a settled `-g-` file whose H recording is gone; each time with its `.sync.json`. Same gates (Keep for
  labelling, live state, in use, inside the recordings folder). A `-g-` file is never treated as an H session.

## Commands and results

Checks before GPU work: `node tools/live-check.mjs` gave `live-check: off air`. A process check by the install path
(`%LOCALAPPDATA%\Ujwalam`) found no process.

Host build (BelowNormal, 4 jobs):

```
$env:CMAKE_BUILD_PARALLEL_LEVEL='4'; cmd /c "start /belownormal /b /wait node app/host/tools/build.mjs"
built ...\out\host\build\ujwalam-host.exe
```

First run, before the review (kept for the record; its "start gap" line is the start-signal gap, not file sync).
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

## Review fixes (2026-12-04)

| Finding | Fix | Test |
|---|---|---|
| H1 resume names record-clean | `activeSinks` skips clean sinks; `select()` ignores a missing `record-clean` | crash-recovery unit test; host "budget" test starts `{sinks: [rec-h, rec-v, record-clean]}` with the clean track skipped |
| H2 a clean failure stops test streams | clean sink never `failed` (own `clean.run`); live guard skips `clean: true` | live-guard unit test (clean live, failed, stopped, gone: the test runs to its time limit); host "unplugged" test |
| H3 sync | first-packet timing per file, `<G stem>.sync.json`, clip maker offset with fallback, BeatDrop renders from the clean file at shifted times | host tests 1 and 7 (content check below); `test_clean_gameplay.py`; L7 BeatDrop render |
| H4 load, switch off | off while recording stops it at once; shedding on skipped/lagged frames | host "switch" and "shedding" tests |
| M1 removed layer | the source's `remove` signal stops the clean recording and releases the source; looked up again at each start | host "removed card layer" test |
| M2 H stops on its own | its clean follower is stopped | code path in `on_stop` (not forced in a test: UNVERIFIED by test) |
| M3 no-op, no apply in start | same value returns at once; pending applied by the supervisor at idle | host "switch" test |
| M4 start checks the switch | `clean_may_start_locked` | host "switch" and "shedding" tests |
| M5 disk | `minFreeGb` 44 (readiness `warnBelowGB`): no start below it, shed during; cleanup orphan rule | host "shedding" test; `recording-cleanup.test.mjs` orphan test |
| L1 order, exception safety | sequential start: H, then the clean sink with `want` set only once H started | host tests |
| L2 file-name clash | the clean track is skipped with the reason | code path (UNVERIFIED by test) |
| L3 Studio lock | `Studio::game_source_try` (try-lock, 10 x 5 ms, then skip; one try since the second review) | host tests |
| L4 canvas G idle | channel 0 set only while the clean recording runs | code path; idle GPU cost not measured (UNVERIFIED) |
| L5 audio | known limit, below | - |
| L7 BeatDrop clean path | `RenderedMontageTests.test_clean_source_with_its_time_offset` | below |

Checks before GPU work, each time: `live-check: off air`; no process under `%LOCALAPPDATA%\Ujwalam`.

Host test, after the fixes (rebuilt host, BelowNormal, 4 jobs):

```
$env:UJWALAM_HEADLESS='1'; node --test --test-timeout=600000 app/host/tests/host-clean-gameplay.test.mjs
probe: {"codec":"h264","encoderId":"obs_nvenc_h264_tex","requested":3,"available":true,"started":3,...}
sync: offsetSec -0.0333 (with start times -0.0333 s); the colour change at H 2.6330 s, clean 2.6000 s: predicted within 0.01 frames (with no offset: -0.99 frames)
✔ H + V + clean: the clean file is the capture card alone, 16:9 at the canvas size, same stamp, starts with H
✔ budget: no free NVENC session or no NVENC = no clean track, with the reason; H and V record as before
✔ the switch: off while idle removes it at once; off while recording stops it at once and removes it once idle
✔ shedding: skipped encoder frames or low disk stop the clean recording alone; low disk at the start skips it
✔ a removed card layer stops the clean recording; a re-added one records again
✔ the card unplugged at the start: the clean track does not start, H and V do; no capture-card layer = no clean track
sync: offsetSec 0.5667 (with start times 0.5667 s); the colour change at H 2.4330 s, clean 3.0000 s: predicted within 0.01 frames (with no offset: 17.01 frames)
✔ on air: H joins the running stream encoder; the sync file still predicts the clean times within a frame
ℹ tests 7  ℹ pass 7  ℹ fail 0
```

How sync is checked: while recording, the test capture card changes from green to red (`devices.testSet {colour}`,
test hooks only). The first red frame is found in the H file (the game window) and in the clean file, as ffmpeg
`-ss` counts time. The sync file's offset plus the two container start times predicts the clean time from the H time
within 0.01 frames in both runs. Off air (fresh encoders) the files are 1 frame apart. On air (a stream to an ffmpeg
RTMP listener on 127.0.0.1 and the replay buffer running, recording started 1.3 s later) H starts 0.57 s (17 frames)
after the clean file: without the sync file a montage would be 17 frames off.

The on-air shedding thresholds and the low-disk path are driven with `outputs.cleanTestLoad` (test hooks only):
1000 extra skipped frames stop the clean recording (`clean.run` "shed", reason "the stream and
recording encoders skipped 1000 frames in N s: stopped to protect the stream"), H and V stay live; 10 GB free stops
it, and at the start skips it.

BeatDrop on synthetic footage (L7): the same recording with 0.5 s more at its start stands in for the clean file.

```
cd tests/py; ..\..\.venv\Scripts\python.exe -m unittest -v test_beatdrop.RenderedMontageTests
D413 clean source: 48 kills, 100.0 % within one frame of a beat at offset 0.5 s
Ran 15 tests in 834.456s  OK
```

Unit tests:

```
node --test tests/clean-gameplay.test.mjs tests/recording-cleanup.test.mjs tests/live-guard.test.mjs tests/studio-ui-crash-recovery.test.mjs tests/record-clips.test.mjs tests/studio-ui-alpha.test.mjs tests/package-alpha.test.mjs app/host/tests/host-api.test.mjs
ℹ tests 169  ℹ pass 168  ℹ fail 0
python -I -m unittest discover -s tests/py -t tests/py -p "test_clean_gameplay.py"
Ran 8 tests  OK
```

Full CI after the fixes (`npm run ci`, BelowNormal, off air, studio not open): 16/17 steps passed (build, lint,
build-host, build-studio, build-setup, bench, test, test-py, test-ocr, the validators, private-scan, legacy-verify,
test-capture, stray-mocks). `test-host` failed in 3 tests of `app/host/tests/host-browser.test.mjs` ("outputs are
active: stop them before loading a project", after the overlay-restart test that records). That file passes alone
(10/10), and the step passes when rerun on its own (`node tools/ci.mjs --only test-host`: PASS, 467.8 s). It runs
next to `test-capture` in the full CI; the cause is UNVERIFIED (timing under load is likely; this host plan has no
clean track, so the new code there is only the supervisor's idle check).

## Second review fixes (2026-12-04)

| Finding | Fix | Test |
|---|---|---|
| N1 clean scene item used after libobs freed it | `obs_sceneitem_addref` after `obs_scene_add`; on release `obs_sceneitem_remove` (a no-op when libobs already pruned it) then `obs_sceneitem_release` | host "second review N1": 6 cycles of record, refused project load while recording, card layer removed while G renders (stop at once or after more G renders), project reload; H and V layer lists and the H file's overlay band checked each cycle; no crash |
| N2 pending-apply probe holds `op_m_` | `Outputs::start` counts itself in `op_waiters_` before it waits for `op_m_`; the supervisor's idle apply skips while one waits; the probe stops before each encoder start and during its 300 ms hold when one waits (forced stop), the old clean part is kept and the switch stays pending | host "second review N2" (below) |
| N3 orphan G gated on the G stem | `hSessionsOfG`: `<prefix>-g-<ts>` gates on `<prefix>-<ts>` and `<prefix>-h-<ts>` (delete and dry run) | `recording-cleanup.test.mjs`: Keep for labelling on the H name and on the `-h-` name keeps the G file; dry run says `keep` |
| N4 loader ranges | `SHED_RANGE` and `MIN_FREE_RANGE` equal the host's (windowSec 1..600, skippedFrames 0..100000, laggedFrames 0..100000, graceSec 0..600, minFreeGb 0..100000) | `clean-gameplay.test.mjs`: the ranges read from `host_config.cpp` source, each bound accepted, one past it refused |
| N5 sync biased by B-frame reorder | each file's zero time from the frame's render time (`encoder_packet_time.cts`, the tick both canvases share); the packet system time is the fallback only when no timing entry comes in 30 packets; the sync file names the timing per file | host "second review N5": H rung `bf: 0`, clean rung `bf: 2` |
| N6 free space units | `clean_gib`: bytes / 1024^3, as `readiness.mjs` counts; `clean.freeGb` and `clean.minFreeGb` in the status | host test 1: host 399.485 GiB = Node `statfs` 399.485 GiB (428.944 in 10^9) |
| N7 skipped frames counted twice | dedupe on `obs_encoder_parent_video` (the root `video_t`; `video_output_get_skipped_frames` reads the root's counter) | host "shedding" test |
| L3 Sleep loop with `op_m_` held | one `game_source_try`; busy = no clean recording this time | host tests |

Host test, all 10 (rebuilt host, BelowNormal, 4 jobs, `live-check: off air`, no process under `%LOCALAPPDATA%\Ujwalam`):

```
$env:UJWALAM_HEADLESS='1'; node --test app/host/tests/host-clean-gameplay.test.mjs
sync: offsetSec -0.0667 ...: predicted within 0.02 frames (with no offset: -1.98 frames)
free space: host 399.485 GiB, node 399.485 GiB (in 10^9: 428.944); floor 44
✔ H + V + clean ...   ✔ budget ...   ✔ the switch ...   ✔ shedding ...   ✔ a removed card layer ...
✔ second review N1: the card layer removed while G renders and records, repeatedly; a project load while recording is refused; H and V untouched
sync: offsetSec -0.0667 ...: predicted within 0.02 frames (with no offset: -1.98 frames)
✔ second review N5: an H rung with no B-frames (the clean rung has 2): the sync file still predicts the clean times within a frame
set-up probe: 1032 ms
H live after a start right after a stop (ms): 170, 172, 162, 163, 164, 164, 162, 174, 170, 166, 709, 710, 556
set-up probes that gave way to a start: 3
✔ second review N2: ...   ✔ the card unplugged ...
sync: offsetSec 0.6000 ...: predicted within 0.00 frames (with no offset: 18.00 frames)
✔ on air: ...
ℹ tests 10  ℹ pass 10  ℹ fail 0
```

N5 in the host log: with both rungs at `bf 2` the render-time and the old packet-time figures agree (-0.067 s); with
the H rung at `bf 0` the render-time offset is -0.067 s (the content check: within 0.02 frames) and the old
packet-time figure would have been -0.133 s, 2 frames off.

N2: the idle apply's probe takes about 1 s. A start that lands in it now waits 0.4-0.55 s (H live 556-710 ms against
160-175 ms otherwise): one probe encoder start and the forced stop and release of the started probe encoders, whose
NVENC sessions must be free before H starts. Before this fix the same starts took 740-1062 ms. The supervisor skips
the apply while a start waits, so the wait exists only when the start lands inside a running probe (an apply follows
only a Settings switch changed while recording).

Unit tests:

```
node --test tests/clean-gameplay.test.mjs tests/recording-cleanup.test.mjs tests/live-guard.test.mjs
ℹ tests 51  ℹ pass 51  ℹ fail 0
cd tests/py; ..\..\.venv\Scripts\python.exe -m unittest test_clean_gameplay
Ran 8 tests  OK
```

Full CI after the second review fixes (`npm run ci`, BelowNormal, off air, studio not open): `ci: 17/17 passed in
2561.2s` (bench advisory: Defender CPU before the start; `test-host` PASS 505.7 s, the host-browser tests included).
No pass stamp: a header comment and this file changed during the run.

## Third review fixes (2026-12-04)

| Finding | Fix | Test |
|---|---|---|
| 1 free-space read under `m_` on every status | a `disk_` thread reads the recordings drive (a sample at once, then every 5 s) with no lock of ours held; status (`clean.freeGb`, new `clean.freeGbAgeMs`), the start check and the watch read the last sample; the test hooks are atomics | host "third review 1": each read delayed 4 s (`outputs.cleanTestLoad {diskDelayMs}`) |
| 2 a busy Studio lock drops the clean file | the supervisor tries the clean start again every 100 ms for 1.5 s while H records (`kCleanRetryMs`), then gives up with the reason; the clip maker's usable offset range widened from -1..+3 s to -2.5..+3 s (1.5 s plus the encoder start) | host "third review 2" (`busy` test hook: N tries answer busy); `test_clean_gameplay.py` `test_a_late_clean_start_is_usable` |
| 3 only `start()` made the probe give way | `OpLock` (counts in `op_waiters_` while it waits) on every `op_m_` entry a user action drives: start, stop, stop_all, configure, clear, release_for_reload (project load), defer_configure, reconfigure, probe_sessions, clean_set, set_replay_config, replay_start/stop/defer/resume; the supervisor's own passes take `op_m_` directly | host "third review 3": the idle probe held 6 s (`outputs.cleanTestProbe {holdMs}`), then `outputs.configure`, `outputs.stop` and `record.start` each made it give way (host log) |

Host test, all 13 (rebuilt host, BelowNormal, 4 jobs, `live-check: off air`, no process under `%LOCALAPPDATA%\Ujwalam`):

```
$env:UJWALAM_HEADLESS='1'; node --test app/host/tests/host-clean-gameplay.test.mjs
no probe running: outputs.configure 1076 ms, outputs.stop 1 ms
with a set-up probe running (6 s hold): outputs.configure 1205 ms, outputs.stop 115 ms, record.start 265 ms
✔ third review 3: outputs.configure, outputs.stop and record.start all make a running set-up probe give way
slow drive (4 s a read): slowest outputs.status 21 ms, oldest sample 8957 ms, record.start to clean live 364 ms
✔ third review 1: status stays fast while the free-space read is slow (it reads the last sample)
sync: offsetSec -0.7000 (with start times -0.7000 s); the colour change at H 3.2670 s, clean 2.5670 s: predicted within 0.00 frames (with no offset: -21.00 frames)
✔ third review 2: a busy studio at the H start: the clean start is tried again while H records; the sync file still holds
(the 10 earlier tests pass as before: sync within 0.02 frames off air, 0.00 frames on air, N1 cycles, N2 sweep 162-211 ms / 605-737 ms)
ℹ tests 13  ℹ pass 13  ℹ fail 0
```

Unit tests: `node --test tests/clean-gameplay.test.mjs tests/recording-cleanup.test.mjs tests/live-guard.test.mjs`
51/51 pass; `test_clean_gameplay` 9/9 OK.

Full CI was not run this round: another agent was working on studio files on the same branch, and a full run would
build and test its unfinished work next to its own runs. The commit hook's quick checks ran.

Known limit added: on exit the host waits for a free-space read in progress (a hung network drive delays exit by that
one read). Fixed in the final review lows (L-a, below).

## Final review lows (2026-12-04)

| Finding | Fix | Test |
|---|---|---|
| L-a exit waits for a stuck free-space read | the sampler's state is a `shared_ptr<DiskSampler>` its thread holds; at exit the host signals stop, waits up to 2 s for the thread's done flag, then joins, or detaches it with a log line (the thread writes only to its own `DiskSampler`) | host "final review L-a": each read blocks 30 s (`outputs.cleanTestLoad {diskStuckMs}`), the host exits 0 well before that |
| L-b a piece before the clean file's start | `beatdrop.clean_misfit`: when any piece's start + offset is below 0, the whole render uses the H recording (logged; render.json `source` says so). One source per render, because the cut, title pin, colour and slow motion all read one file; a per-piece mix would need a second source in every render step. Such a plan has a piece in the first 2.5 s of the recording, which is rare | `test_clean_gameplay.py` `test_a_piece_before_the_clean_start_uses_the_h_recording` (the decision; the render path was not re-rendered: UNVERIFIED by a render test) |
| L-c a sync file about other files | `read_g_sync(g_path, h_path)` requires `h.file` = the H recording's name and `g.file` = the clean file's name, else the H recording is used | `test_clean_gameplay.py` `test_sync_file_next_to_the_clean_file` (another H, another clean file, no names) |

Host test, all 14 (rebuilt host, BelowNormal, 4 jobs, headless, `live-check: off air`, no studio or host running):
`host exit with a stuck free-space read: 2313 ms, code 0` (the read would have blocked 30 s); `tests 14, pass 14,
fail 0`. Python: `test_clean_gameplay` 10/10 OK; `test_clip_live_review_gate`, `test_g1_coverage` OK.

## Known limits

- L5: the clean file carries the full stream audio mix (mic, music, alerts, TTS), not game audio only: audio is
  encoded once and shared. BeatDrop uses its own music bed, so this matters only for a montage that would use game
  sound from the clean file.
- Only BeatDrop's H cut uses the clean file. The full frame of the card is fitted into the H canvas; it does not copy
  the H layer's crop or position.
- The shedding thresholds are proposed, not tuned on a real stream.

## Not checked

- UNVERIFIED: real stream use (a real capture card, a full live session with three stream rungs plus the clean rung).
- UNVERIFIED: NVENC throughput with a fourth encode next to the live rungs on the RTX 4050. The probe checks only the
  session count, not encoder load; the shedding stops the clean recording when the live encoders skip frames.
- UNVERIFIED: canvas G's idle GPU cost with its channel cleared (not measured).
- UNVERIFIED: real-game disk use per hour.
- The clean file fits the card's full frame into the H canvas. It does not copy the H layer's crop or position.
