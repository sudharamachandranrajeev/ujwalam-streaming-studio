# 2026-11-29 Release 1.0 phase 1: smooth stream (D454)

Status: loopback-verified, headless. Not yet used on a real stream.

## How it was measured

`node tools/soak/smooth-check.mjs` (new): the real host and studio stack (`tools/soak/stack.mjs`), loopback stream
sinks and local mkv recordings only, no platform. Input: copies of the user's `stream-setup.json` and project file in
the local scratch folder (never committed; they hold private names). Devices are off in headless runs, so the 32
capture layers were not built: the capture-card load is not in these numbers (UNVERIFIED). 10 minutes each, sampled
every 10 s, ffprobe on every loopback and recording file. Machine: RTX 4050 Laptop 6 GB, nothing else on the GPU
(`node tools/live-check.mjs`: off air).

## Results

| Run | Setup | render lagged | encode skipped (worst sink) | GPU avg | NVENC avg | VRAM max | browser processes (live) | browser memory (working set) |
|---|---|---|---|---|---|---|---|---|
| before | 2560x1440 34 Mbps + 1440x2560 17 Mbps, multipass qres, 5 scenes | 4.3 % (1571/36507) | 18.94 % (youtube-h) | 28 % | 76 % | 2376 MB | 85 | 3862 MB |
| fix 1 | 1920x1080 17 Mbps + 1080x1920, multipass disabled, p5 | 0 % (0/36265) | 0 % | 21 % | 64 % | 1702 MB | 85 | 3935 MB |
| fix 1+2 | as fix 1, look copies merged (1 scene) | 0 % (0/36246) | 0 % | 21 % | 64 % | 1467 MB | 21 | 1026 MB |

ffprobe: before 2560x1440@60 and 1440x2560@60; after 1920x1080@60 (H, Twitch, Kick, recording) and 1080x1920@60 (V).
Second segments of some files report 59.95 (container rounding of a segment boundary; frame counters show no loss).

Preset: p5 kept. At 1080p p5 had 0 % skipped, so p4 was not measured further.

Fix 3 (lag pause): unit-tested only (`tests/r1-phase1-lag-pause.test.mjs`). The soak stack does not start the live
clipper or face worker, so a before/after with them running was not possible here (UNVERIFIED). Every after-run had
0 % lag, so the pause would not have fired.

## Fix 2 on the user's project (what the merge would change, not run on the user's data)

4 copies (hdr-vivid, filmic, night-neon, dark-cinematic) of the main scene are removed. No layer differs from the main
scene. Each copy's own scene transition is lost (blurZoom 450 ms, lightLeak 700 ms, glitch 400 ms, motionSwipe 550 ms
left). Nothing else refers to the copy ids. A backup is written first in `projects/_old/`.

## Tests

- `tests/r1-phase1-size.test.mjs`, `tests/r1-phase1-looks.test.mjs`, `tests/r1-phase1-lag-pause.test.mjs`: 12 pass.
- Related suites (stream setup, FB/IG outputs, realism look, project structure, user looks, transitions, Instagram,
  Facebook): pass after the multipass expectation update.
- QML editing and scenarios probes: see the commit for the run result.
- `npm run lint`: 0 findings.
