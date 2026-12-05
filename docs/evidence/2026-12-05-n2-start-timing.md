# D484 — N2 start timing: a slower GPU, not a host bug (2026-12-05)

Host test `app/host/tests/host-clean-gameplay.test.mjs`, "second review N2: a start right after a stop is not held up
by the pending switch's set-up probe". It passed at 06:21 on 2026-12-04 (commit 44ba217d) and failed that evening
with the same host source, also when run alone.

## Findings

**The built host matches the source.** `out/host/build/ujwalam-host.exe` was built at 06:17:37 on 2026-12-04. The
newest host source file was written at 06:15:53. No commit since 44ba217d touches `app/host`, and the working tree
has no host changes. `ninja -C out/host/build -n ujwalam-host.exe` says "no work to do".

**The give-way works as intended.** Every start that met a running set-up probe made it give way, in the failing
evening runs too. The host log has the "set-up probe gave way to a waiting action" line 3 times in each N2 sweep:
the morning runs, the evening runs (22:51 and 22:52) and today's runs. After a start came, no probe created another
encoder. Only the encoder already in `obs_output_start` finished. The start times are from the host log: the
`rpc record.start ... ok <ms>` line time minus its duration.

**Where the wait goes.** Each start that met a probe, from the host log. "+a" is when the start came, counted from the
probe's start. "gate" is the time from the start's arrival to the forced stop. The forced stop of a libobs replay
buffer takes effect at its next packet, about 0.48 s after the first probe encoder starts, whenever the start came.
"release" is the time from the stop to all probe encoders destroyed. "rpc" is `record.start`, which the test's wait
includes.

| run | +a (ms) | gate | release | released to H live | rpc |
|---|---|---|---|---|---|
| 2026-12-04 08:43 (pass) | 24 / 133 / 228 | 507 / 397 / 326 | 38 / 75 / 97 | 50 / 47 / 59 | 711 / 652 / 596 |
| 2026-12-04 16:21 (pass) | 30 / 111 / 246 | 501 / 418 / 296 | 51 / 77 / 109 | 56 / 60 / 54 | 708 / 697 / 561 |
| 2026-12-04 22:45, full host suite running in parallel | 15 / 120 / 243 | 545 / 441 / 321 | 93 / 144 / 133 | 96 / 89 / 89 | 897 / 834 / 777 |
| 2026-12-04 22:51, alone | 52 / 111 / 237 | 486 / 451 / 294 | 162 / 250 / 285 | 65 / 67 / 65 | 864 / 924 / 879 |
| 2026-12-04 22:52, alone (the failing run reported) | 23 / 143 / 245 | 506 / 387 / 290 | 229 / 405 / 105 | 64 / 61 / 62 | 966 / 1082 / 644 |
| 2026-12-05 (pass) | 45 / 112 / 222 | 493 / 450 / 306 | 64 / 94 / 77 | 59 / 51 / 54 | 726 / 699 / 572 |

The gate is the same in every run. What grew that evening is the NVENC work: the release of the probe encoders went
from 38-109 ms to 105-405 ms. The H start after the release took 61-96 ms instead of 47-60 ms. The V and clean starts
after H took 153-167 ms instead of 101-116 ms. Starts with no probe running took 217-307 ms instead of 162-174 ms. In
the same evening run the normal probe's release, after a graceful stop, still took 95 ms. The 22:45 run was during the
full host suite (4 jobs). Its `record.start` calls took 777-897 ms, and the test's wait adds a status poll to that,
so that run was at or over the 900 ms limit too. The 22:51 and 22:52 runs were
2-3 minutes after that suite ended.

**What this rules out:**

- A driver change. The NVIDIA driver is 32.0.16.2101 (621.01), installed on 2026-11-24 at 08:45, before both runs.
  The System log has no nvlddmkm event since 2026-11-25, and no display, DxgKrnl or WHEA event since 2026-12-04
  06:00.
- The power plan. It is "Ultimate Power Plan", and the laptop is on AC.
- Another encoder. Every evening probe logged "nvml before 0", so no other NVENC session was active.
- A slow NVML read. `nvmlDeviceGetEncoderStats`, the host's `stats::encoder_sessions`, takes 0.08-0.13 ms on
  average and 3.9 ms at most, with 0 to 3 sessions active. It was measured with the driver's `nvml.dll` during a
  test run (`C:\AI\Claude\_data\Ujwalam\scratch\nvml-latency.py`).
- Clocks today: during the passing runs the GPU is mostly at P3, about 2080 MHz, with SW thermal and power-cap
  slowdown active (`0x24`). That is the laptop's normal state under this test.

**UNVERIFIED:** the GPU state in the evening of 2026-12-04, such as its clocks, temperature or other GPU work. It
was not logged at the time. The studio's own logs are in the install folder, which was not read.

## Change (D484): the assertion, no host change

A fixed `< 900 ms` check measured the GPU's speed together with the logic. That limit has about 165 ms of start time
in it, and the extra wait from a probe was up to 0.55 s on 2026-12-04 morning. With the GPU slower, the same give-way
gives 0.65-1.09 s. The old limit also only caught the pre-fix behaviour by chance. Before the fix, starts took
740-1062 ms, and some of those are under 900.

The new N2 checks:

1. **From the host log, independent of GPU speed.** These checks follow the invariant exactly:
   - The sweep met a running set-up probe at least once.
   - Every probe a start met gave way. Before the fix, no probe gave way.
   - After the start came, no probe encoder was created. A 5 ms margin covers the log's ms resolution.
2. **In time, from the probe measured in the same run.** No start waited for a whole set-up probe: each start's
   wait, minus the run's median start, is less than `outputs.status` `probe.durationMs`. That value is the probe
   from `outputs.configure`, measured on this GPU a few seconds before the sweep.

Checked against the logs: the morning, the failing evening and today's runs all pass check 1, with 3 of 3 probes
giving way and 0 encoders created after a start came. On check 2, the failing evening run has extra waits 730 / 847 /
407 ms against a 1062 ms probe. Today's run has 517 / 464 / 383 ms against 1053 ms. That the hold is skipped is shown
by "third review 3", whose probe holds 6 s.

## Test runs (2026-12-05, studio closed, no process from the install folder, BelowNormal)

`UJWALAM_HEADLESS=1`, `TEMP`/`TMP` = `C:\AI\Claude\_data\Ujwalam\scratch\tmp`.

Old assertion, N2 alone, twice (`--test-name-pattern "second review N2"`):

```
set-up probe: 1067 ms
H live after a start right after a stop (ms): 223, 187, 172, 178, 175, 181, 171, 178, 182, 173, 729, 702, 576
set-up probes that gave way to a start: 3
✔ second review N2 ...
set-up probe: 1053 ms
H live after a start right after a stop (ms): 215, 174, 185, 157, 182, 192, 182, 168, 174, 170, 699, 646, 565
✔ second review N2 ...
```

New assertion, N2 alone:

```
set-up probe: 1067 ms
H live after a start right after a stop (ms): 219, 170, 179, 175, 166, 173, 180, 163, 172, 174, 718, 693, 588
set-up probes a start met: 3, gave way: 3; probe encoders created: 1 of 3, 3 of 3, 3 of 3
typical start 175 ms; extra waits 44, -5, 4, 0, -9, -2, 5, -12, -3, -1, 543, 518, 413 ms against the 1067 ms probe
✔ second review N2 ...
```

New assertion, the whole file (`node --test app/host/tests/host-clean-gameplay.test.mjs`):

```
set-up probe: 1042 ms
H live after a start right after a stop (ms): 192, 175, 181, 173, 157, 162, 163, 153, 168, 166, 698, 665, 568
set-up probes a start met: 3, gave way: 3; probe encoders created: 1 of 3, 3 of 3, 3 of 3
typical start 173 ms; extra waits 19, 2, 8, 0, -16, -11, -10, -20, -5, -7, 525, 492, 395 ms against the 1042 ms probe
with a set-up probe running (6 s hold): outputs.configure 1169 ms, outputs.stop 115 ms, record.start 280 ms
ℹ tests 14  ℹ pass 14  ℹ fail 0
```

The failing evening condition was not reproduced today. The new check was applied to that run's saved host log, using
the timeline script `C:\AI\Claude\_data\Ujwalam\scratch\n2-newcheck.mjs`.

Files changed: `app/host/tests/host-clean-gameplay.test.mjs`, `docs/plan/2026-10-29-v1-decisions.md`, this file.
