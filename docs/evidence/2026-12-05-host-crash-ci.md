# D485 — Host crash in the full CI: a start met a sibling still letting go of the shared AAC encoder (2026-12-05)

The full CI on 2026-12-05 passed 16 of 17 steps. `test-host` failed in `app/host/tests/host-clean-gameplay.test.mjs`.
"final review L-a" got `connect ECONNREFUSED` at once, and the file's after hook got exit code 3221225477
(0xC0000005, an access violation) from `ujwalam-host.exe`. Run alone twice right afterwards, the file passed 14 of 14.

## Where it crashed

The CI log keeps only the last 30 lines of a failing step (`tools/ci.mjs --tail`), so it showed the last two failures
only. The test keeps its work folder. The CI run's folder is `out/host/tests/clean-gameplay-SWZIeF` (10:40:53). Its first
host wrote its own crash report next to its log: `host-data/logs/crash-2026-12-05T10-42-26-271Z-p32484.txt`. The
host's crash handler writes text only (module+offset stack, symbols from the PDBs, no memory). The second, on-air host
was never started (no `host-data-onair` folder). The first host died during "second review N2", and every later test
failed against a dead host. L-a was simply the last one in the 30-line tail.

```
code: 0xc0000005 (access violation)   thread: 25724 (not the main thread)
address: obs-ffmpeg.dll+0x8560         access: read at 0x18 (null page)
  #00 obs-ffmpeg!enc_initial_padding+0x0
  #01 obs-ffmpeg!build_command_line+0x1e6
  #02 obs-ffmpeg!ffmpeg_mux_start_internal+0x31d
  #03 obs-ffmpeg!ffmpeg_mux_start+0x24
  #04 obs!obs_output_actual_start+0x73 (obs-output.c:371)
  #05 obs!obs_output_start+0xc7 (obs-output.c:410)
  #06 ujwalam-host!Outputs::start_sink+0x10bc (outputs.cpp:1594)
  #07 ujwalam-host!Outputs::start_pair+0x51f (outputs.cpp:1644)
  #08 ujwalam-host!Outputs::start+0x25f (outputs.cpp:1706)
  #09 ujwalam-host!<lambda> (methods.cpp:1260)   record.start, on an RPC worker thread
```

The host log at that moment (N2 sweep, a record.start right after a record.stop):

```
10:42:25.886 sink rec-v stopped (code 0)
10:42:25.903 sink rec-h stopped (code 0)
10:42:25.928 sink record-clean stopped (code 0)
10:42:26.224 [obs-nvenc: 'ujw:enc:rh'] settings: ...      next record.start: H's encoder created
   (no "[FFmpeg aac encoder: 'ujw:enc:audio']" line: the shared AAC encoder still counted as running)
10:42:26.271 crash
```

## Why

In libobs 32.1.2 (`_Vendor/obs-32.1.2`):

- `obs_output_end_data_capture_internal` (obs-output.c:2875-2923) starts `end_data_capture_thread` and then sends
  "stop" at once. That thread then stops the output's video encoders and after that its audio encoders
  (obs-output.c:2850-2853). For an NVENC encoder that is the last user, that stop includes the NVENC teardown
  (0.1-0.4 s, evidence 2026-12-05-n2-start-timing).
- All of the host's sinks share one AAC encoder (`aac_`). The sinks of a rung, and the replay buffer, share its video
  encoder.
- `obs_encoder_initialize` (obs-encoder.c:619-622) does nothing when the encoder is still active or initialized.
- When the last output lets go, `remove_connection` → `obs_encoder_shutdown` (obs-encoder.c:404-406, 704-723) frees the
  encoder's data and sets `context.data = NULL`.
- `ffmpeg_mux_start_internal` initializes the encoders, then `build_command_line` →
  `obs_encoder_get_priming_samples(aencoder)` → `enc_initial_padding(context.data)` reads `enc->context`
  (obs-ffmpeg-audio-encoders.c:459-463, `context` is the fourth pointer: offset 0x18). There is no NULL check.

So after a stop, the host saw "stopped" for rec-h, rec-v and record-clean, and the test's next `record.start` started
rec-h. Another sink's end-capture thread (record-clean's or rec-v's, still tearing its NVENC session down) was still
connected to the AAC encoder. So rec-h's `obs_encoder_initialize` of it did nothing. Then that thread let go of the
encoder as its last user and shut it down, and rec-h's `build_command_line` read the NULL data. If the shutdown comes a
few ms later instead, after `build_command_line` but before `obs_output_begin_data_capture`,
`obs_encoder_start_internal` returns at once on the NULL context (obs-encoder.c:752-753). The new recording then never
gets audio, writes nothing and never stops (see the reproduction below). The window is a few ms wide, which is why
it shows only under load (the full CI runs two host test files at a time, `--test-concurrency=2`).

The host already knew that "stop" comes before the end (`Outputs::idle_soon`, outputs.cpp), but a start did not wait
for a sibling output that shares an encoder.

## Reproduction (before the fix)

`app/host/tests/host-shared-encoder-restart.test.mjs` (new). H and V record together; H stops and ends wholly; V
stops; H starts again 0-N ms after V's sink reads "stopped", while V's end-capture thread still holds the AAC encoder.
It ran at BelowNormal priority with 3 busy CPU threads at BelowNormal alongside (`scratch/cpu-load.mjs`).

| run | host | cycles | result |
|---|---|---|---|
| 1 | before the fix | 40 (H and V stopped together, H restarted when it read "stopped") | passed: this order does not meet the window |
| 2 | before the fix | 1 of 40 (H stopped first, then V, H restarted 0 ms after V read "stopped") | **reproduced in cycle 0**: H's restart printed no AAC init line, no file was written, `sink rec-h did not stop in 5000 ms; forcing` twice, and the host did not exit within 60 s (`stopHost` killed it) |
| 3 | after the fix | 40, delays 0-380 ms | passed; 5 H starts waited for V (6-46 ms), all at delays 0-40 ms; every H file has video and audio; host exit 0 |

Run 2's folder is `out/host/tests/shared-encoder-gWxRyB`. Its log ends:

```
11:04:53.203 sink rec-v stopped (code 0)
11:04:53.272 sink rec-h live (attempt 2)            (no AAC init line before it)
11:04:53.272 rpc record.start role=api ok 64.2ms
11:04:54.476 rpc record.stop role=api ok 0.1ms
11:05:09.520 shutdown (rpc)
11:05:14.767 sink rec-h did not stop in 5000 ms; forcing
11:05:19.807 sink rec-h did not stop in 5000 ms; forcing
11:05:19.807 output 'ujw:out:rec-h' destroyed       (then nothing: the exit hung)
```

The CI crash itself (the AV variant) was not reproduced. It is the same race with the shutdown a few ms earlier.

## The fix (host)

`Outputs::settle_shared_encoders` (outputs.cpp), called right before `obs_output_start` in `start_sink` (every sink
start: user starts, the supervisor's retries, the clean track) and in the replay buffer's attach (replay.cpp). With
`op_m_` held, so no other start or stop of ours runs meanwhile, it waits until each encoder of the output is either
inactive (the start creates it anew) or held by an output that keeps running. That is a sink that is wanted, Starting
or Live, not stop-pending and active, or an attached, active replay buffer. It never waits for an output that is
still ending. The wait is capped at 3 s; after that the start goes ahead as before, with a warning
(`... still holds a shared encoder after 3000 ms; starting anyway`). The host log names each wait:
`sink rec-h start waited 46 ms for sink rec-v to let go of a shared encoder`.

## Diagnostics (test harness)

`stopHost` (`app/host/lib/launch.mjs`) now returns `crashReport` / `crashFile` when the host did not exit 0: the
host's own `logs/crash-*-p<pid>.txt`. The clean-gameplay test and the new test put it into their exit-code assertion,
so a crash in the full CI shows its stack in the CI log. No product change was needed: the host already has a crash
handler (text report, no minidump by design: no memory contents). Work folders were already kept.

## Results after the fix

- Host rebuilt: `node app/host/tools/build.mjs` (outputs.cpp, replay.cpp).
- `host-shared-encoder-restart.test.mjs`, 40 cycles under CPU load: pass (run 3 above).
- `host-clean-gameplay.test.mjs` under CPU load: 14 of 14. N2: 3 probes met, 3 gave way, extra waits up to 542 ms
  against a 1062 ms probe. L-a: host exit 2302 ms, code 0. The settle wait fired 14 times there, every time for the
  starting output's own H encoder still being torn down by its own end thread (libobs waits for that in
  `obs_output_actual_start` anyway), never for a sibling.
- Related host files, one at a time, no extra load: `host-shared-encoder-restart` (default 20 cycles, 0-190 ms in 10
  ms steps: 5 H starts waited 6-45 ms for rec-v), `host-replay-onair`, `host-output-toggle`, `host-stream-recovery`,
  `host-live-plan-record`, `host-defer-outputs`: 10 of 10 tests pass (197 s).
- In all host logs written after the fix: 82 settle waits, none reached the 3 s cap (no "starting anyway").

## UNVERIFIED

- That the 0xC0000005 in CI was the AV variant of this race and nothing else. The stack, the missing AAC init line and
  the libobs code all point to it, but that variant was not reproduced; the "no audio, hang" variant was.
- Why the host's exit hung for more than 60 s after force-stopping a sink that never got audio (run 2). The fix removes
  that trigger. The hang itself was not traced.
- Behaviour on a real stream: the wait only adds time to a start that meets a sibling that is still ending, which is
  6-46 ms in these runs. Not tried on air.

## Review fixes (independent Opus review of 07cbf017, same day)

The review confirmed the root cause and found no deadlock. It raised these points, now fixed:

- **HIGH: streams were not covered.** `rtmp_output` sets up its encoders at the start (rtmp-stream.c:1403) but connects
  to them only after the server connect (`obs_output_begin_data_capture`, :1087), 0.5-3 s later. A recording the
  user stops in that time, or a stream that drops, can be the encoders' last user and shut them down. The stream then
  went live with no audio (shared AAC) or no video (a shared rung). The same gap exists, a few ms wide, inside an
  `ffmpeg_muxer` start.
  Fix: `on_start` (libobs sends "start" after `hook_data_capture`) checks each of the sink's encoders with
  `obs_encoder_active`. If one is inactive, the sink is marked `encoder_lost` and `stop_pending`, and a warning is
  logged (`sink st started without encoder ujw:enc:rh ...: restarting`). The supervisor force-stops it; a graceful
  stop would wait for packets that never come. For a non-rtmp output it also calls `obs_output_signal_stop`, since
  `ffmpeg_muxer` ends only at its next packet. `on_stop` sends the sink to the normal retry path (a recording too, and
  its clean track stops with it). A user stop of such a sink leaves the force stop to the supervisor.
- **MEDIUM: the 3 s cap was held under `op_m_`.** A stream whose shared encoder is still held by an ending output after
  3 s now goes to the retry path instead of starting; `op_m_` is let go in between. A recording still starts anyway.
  Streams now get `max_shutdown_time_sec` = P-frame drop threshold rounded up + 2 s: 3 s by default, 12 s at the
  10 s maximum, instead of libobs's 30 s. Reason: the drop thresholds bound the send buffer, and a normal graceful
  flush on the loopback took 0.58 s (3 runs, 2026-12-05, from the stop request to "sink st stopped").
- **LOW:** a replay buffer whose `stopped` flag is set no longer counts as an output that keeps running.
- **LOW: test robustness.** The test no longer requires a start that waited (a fast machine may never meet the
  window). It asserts the invariant instead: at least 2 AAC encoder set-ups per cycle (a new one before each restart),
  every restarted H file has audio and video, every stop completes within 15 s, and the host exits 0.
- New second test in the same file: a node loopback proxy holds the stream's RTMP handshake for 2.5 s, each connection
  going to its own ffmpeg listener. The recording that shares `rh` and the AAC encoder stops and ends during the
  connect. The stream must be restarted and its second connection must carry audio and video.

### Results (rebuilt host, targeted tests, BelowNormal)

- The new stream test **fails without the fix**. By mistake, 4 runs used a host built from the 07cbf017 sources
  (restored files kept an older time stamp, so the build did not recompile them). In all 4, the stream went live
  with both encoders already shut down (the test's status timeline: `rh=false aac=false` from 0.8-1.1 s after the
  recording's stop, the stream live at 2.5 s). It then sat live with "Total frames output: 0" for over 20 s, and its
  stop needed the 5 s force at exit. That is the review's HIGH case, reproduced.
- With the fixed host (sources touched, rebuilt, the warning text checked in the exe), no extra load:
  stream test alone 2 of 2 pass. Timeline: encoders off at 0.8-1.1 s, the stream `retrying` at 2.5 s, `starting`
  again at 3.3 s. Host log: `sink st started without encoder ujw:enc:rh (another output let go of it meanwhile):
  restarting`, `sink st stopped (started without an encoder): retrying`, `sink st retry 1 in 880 ms`,
  `sink st live (attempt 2)`. The second connection probes as audio,video.
- Both tests, 3 busy threads (the load of runs 1-3): 2 of 2 pass. Restart test: 13 of 20 H starts waited 84-188 ms
  for rec-v; 40 AAC set-ups (2 per cycle); 0 starts found an encoder gone.
- `host-clean-gameplay`: 14 of 14. `host-stream-recovery`, `host-replay-onair`, `host-output-toggle`: 7 of 7.
- In every host log of these runs: 3 lost-encoder restarts (the stream tests), no settle cap reached, no "did not
  stop in 5000 ms".

### Open finding (not fixed, cause UNVERIFIED)

With 6 busy threads (twice the load above), the restart test fails on both the 07cbf017 build and the review build.
After rec-h stops while rec-v records, rec-h's output stays active for more than 15 s ("timed out waiting for H
ended", cycles 1-3). Before that, rec-h's own rung encoder took 0.9-2.4 s to tear down; without load it takes 45-270
ms. rec-v kept encoding meanwhile: it stopped within 0.8 s when asked. Where rec-h's end-capture thread waits (the
NVENC teardown, or `stop_gpu_encode` waiting for the GPU encode thread) was not traced; no debugger is installed. It is
not caused by D485. Live it would mean: under a very heavy CPU load, an H recording could take a long time to end, and
a new H start would wait the 3 s cap and then start anyway.

### UNVERIFIED (review fixes)

- The recording path of the lost-encoder restart (force stop plus `obs_output_signal_stop` on an `ffmpeg_muxer`). The
  tests met it only for a stream; a recording start now waits in `settle_shared_encoders` first, so its gap is a few ms.
  The muxer's helper process from that start keeps its pipe until the next start or the host's exit.
- The 3 s `max_shutdown_time_sec` on a real platform link: measured only on the loopback (0.58 s flush).
- The stream-retry path when the settle cap runs out: no test reaches the cap.
- A case the check cannot see: an encoder kept active by another output while this output's callback was never added.
