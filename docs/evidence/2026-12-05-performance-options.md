# D488 d, e, f — performance options: evidence (2026-12-05)

The user approved these on 2026-12-05. Option a and the preset's Psycho Visual Tuning were done in D486. Option b is
in D488 b. Option c (changing the user's scenes) is not done. Decision: `docs/plan/2026-10-29-v1-decisions.md` D488 d, e, f.

All runs were off air: `node tools/live-check.mjs` printed "live-check: off air" before every build, test and tool
run, and no installed studio was running. Tests and builds ran at Below Normal, with TEMP and TMP pointing to the
scratch folder.

## What was built

| Option | Files |
|---|---|
| d engine priority | `services/studio-ui/host-priority.mjs` (new), `services/studio-ui/launch.mjs`, `data/flags.json` (`host-priority-live`), `app/studio/qml/SettingsStream.qml` |
| e load log | `app/host/src/stats.{h,cpp}` (`processes`, `hags`), `app/host/src/methods.cpp` (`host.processes`, `host.info hags`), `services/studio-ui/load-log.mjs` (new), `data/outputs/guard/load-log.json` (new), `services/studio-ui/stream-quality.mjs` (`loadSummary`), `services/studio-ui/launch.mjs`, `tools/package/manifest.mjs` |
| e shader cost | `tools/shader-cost.mjs` (new) |
| f Psycho Visual Tuning | `app/host/lib/outputs-plan.mjs` (`NVENC_DEFAULT_OPTIONS`), `app/host/src/outputs.cpp` (clean gameplay rung) |
| f HAGS | `services/studio-ui/hags.mjs` (new), `services/studio-ui/readiness.mjs`, `services/studio-ui/preset-checks.mjs`, `services/studio-ui/server.mjs` |

## Tests

| File | Result |
|---|---|
| `tests/d488-performance-options.test.mjs` (new) | 17/17 pass (pure, a temp folder, and the shader-cost structure checked against the project schema) |
| `app/host/tests/host-load-log.test.mjs` (new, real host) | 4/4 pass |
| Targeted existing tests (see below) | see "Targeted runs" |

### The load log's own cost (measured)

- **In the host:** 50 calls of `host.processes` with the full list of 8 program names. Each call takes one snapshot
  of every process and reads NVML. Time in the host: average 3.88 ms, p95 4.31 ms, max 4.37 ms. Round trip:
  average 4.94 ms, p95 5.62 ms, max 6.72 ms. This runs once every 5 s on the host's RPC thread, never on the render
  or encode threads. That is under 0.1 % of one core.
- **In the launcher:** Node time per sample with a fake host, over a 2-minute session of 25 samples: average 0.41 ms,
  max 1.87 ms. The first sample includes module warm-up.
- No process is started per sample.

### The shader cost tool (run on the built-in demo, never on the user's project)

`node tools/shader-cost.mjs --seconds 3` uses the demo scene: a game layer with bloom, clarity and vignette, H and
V blurred backdrops, and a V copy with clarity.

| run | frame ms | saved vs all on (ms) | GPU % |
|---|---|---|---|
| all effects on | 0.426 | - | 16 |
| all effects off | 0.320 | 0.109 | 11 |
| without blur | 0.430 | -0.001 | 8 |
| without clarity | 0.384 | 0.044 | 16 |
| without bloom | 0.394 | 0.035 | 32 |
| without vignette | 0.421 | 0.008 | 35 |
| all effects on (again) | 0.431 | - | 34 |

The two "all on" runs differ by 0.005 ms. Frame ms is render-thread CPU time; the GPU works asynchronously. GPU %
moves with the idle GPU clock (8 to 35 % for nearly the same scene), so on this machine the % column is noise.
Frame ms is the usable number.

**How to run it on your own scene (off air only):**

```
node tools/shader-cost.mjs --project "<your project .project.json>" [--scene <scene id>] [--seconds 4] [--max 12]
```

It refuses to start unless `tools/live-check.mjs` says off air. It starts its own hidden host with no outputs, no
devices and no browser. It loads only the layout: every camera, game, media, browser, image, screen or window layer
becomes a grey block of the same size and place. Text, colour and duplicate layers stay. The look and blur filters
stay. Filters that need your own files (a mask image, your own looks) or a worker (person mask, auto frame, face
sticker) are left out and listed. The project file is only read. The result is printed and saved nowhere.

## Psycho Visual Tuning

- `outputs-plan.mjs`: every NVENC rung's options start from `{ psychoVisual: false }`. The plan's own options come
  next, so a user preset that sets it wins. x264 rungs get no options. Tests cover the O1 loopback plan, a plan that
  sets it true, x264, and the Settings > Stream plan for quality, balanced and performance.
- Clean gameplay rung (host): `adaptive_quantization` false.
- The host reads this back through obs-nvenc as `adaptive_quantization`. D486 tested that in
  `app/host/tests/host-stream-preset.test.mjs`; it was not re-run here.

## HAGS

- This PC: `HwSchMode` is not set, so the state is "unset" and Windows uses its own default.
- Readiness: the GPU item gets one more sentence. The status is unchanged.
- Stream preset checks: a new "GPU scheduling" row under this computer, always OK.
- The text says the state, that turning it off may reduce stutter with the NVIDIA encoder on some laptops (not yet
  tested on this PC), and where to change it: Windows Settings > System > Display > Graphics, then the
  hardware-accelerated GPU scheduling switch, then restart the PC.
- Ujwalam only reads the value. A test asserts that the stats module has no registry write call.

**Test still needed (user):** two comparable streams of about 30 minutes each, same scene and outputs: one with HAGS
on and one with it off (with a restart between). Compare the two `.load.txt` lines and the D468 reports: render lag
%, encoder skip %, GPU % and NVENC %.

## Targeted runs

One run, Below Normal, concurrency 2: `tests/d468-stream-quality`, `flags`, `stream-presets`, `stream-preset-routes`,
`stream-setup`, `studio-ui-readiness`, `studio-qml-stream`, `studio-qml-settings`, `studio-launch-d327` and
`app/host/tests/outputs-plan` (the host and studio were built first). Result: 168 tests, 165 pass, 3 fail. All 3 failures
came from this change, and all 3 are fixed:

- `flags`: the new label was longer than 28 characters. It is now "Priority while on air".
- `flags`: the D488 decision check reads the first `## D488 ` section. The d, e, f section now comes before D488 b,
  and it says `host-priority-live` is ON by default.
- `stream-setup`: the seed plan's rung options now carry `psychoVisual: false` (the intended D488 f change). The
  expectation is updated.

Re-run of `flags`, `stream-setup` and `d488-performance-options`: 37/37 pass. `node tools/lint.mjs`: 0 findings.
Host build and studio build: OK. No full CI (task rule).

## Review fixes (independent Opus review of b98635dc)

These are listed in the decisions file under "D488 review fixes".

| File | Result |
|---|---|
| `app/host/tests/host-x264-fallback.test.mjs` (new; host with `--test-hooks --test-no-nvenc`) | 4/4 pass. An NVENC rung with every NVENC option configures on x264 with a warning, and bf is kept. The quality, balanced and performance plans configure. A bad NVENC preset and psychoVisual on an explicit x264 rung are still refused. |
| `tests/d488-performance-options.test.mjs` | 20/20 pass. New: calls never stack, retention, the cache-only gpu(), the shader-cost live recheck. |
| `app/host/tests/host-load-log.test.mjs` | 4/4 pass |
| `tests/d468-stream-quality.test.mjs` | pass |
| `host-stream-preset` (D486, real NVENC), `host-api`, `outputs-plan`, `stream-setup`, `flags`, `stream-presets` | 65/65 pass |

host.processes after the NVML cache: average 5.8 ms in the host, p95 10.1 ms. It ran next to three other test
files, so this is higher than the 3.9 ms measured alone.

## UNVERIFIED

- That Above Normal priority for the engine reduces stutter on a real stream: not yet tested live.
- The load log on a real stream: it has run in tests and with a real host, but not during a live stream.
- That Psycho Visual Tuning off reduces NVENC load or stutter on this GPU.
- The effect of HAGS on or off on this laptop: it needs the two streams above.
- The shader-cost result on the user's own scene: not run (by design, only by hand and off air).
- The NVML sampler under a real driver reset (nvlddmkm): the backoff and the 3 s shutdown wait are not exercised by a
  test.
- The retention value of 60 days (proposed).
