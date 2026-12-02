# Kill snaps while live (SM15, D474) — evidence, 2026-12-02

Status: unit and render tests PASS. Real-stream behaviour UNVERIFIED. No real post, no network, no stream.

## Commands and results

```
node tools/live-check.mjs
live-check: off air

UJWALAM_HEADLESS=1 UJWALAM_DATA_ROOT=C:\AI\Claude\_data\Ujwalam\scratch\ks \
  node --test tests/posting-kill-snaps.test.mjs tests/posting-stories.test.mjs tests/studio-qml-socials.test.mjs tests/posting-auto-chain.test.mjs
# tests 54
# pass 54
# fail 0

npm run lint
lint: 0 finding(s), 43 allow marker(s)
```

## What `tests/posting-kill-snaps.test.mjs` covers (13 tests)

- Config: cap 6, gap 8 min, 3-5 s; every pool look exists with its LUT; filters contain no GPU filter.
- `lookFilter`: partial LUT blended, sharpen/grain/vignette mapped, bloom and path-escaping LUT names left out.
- Seeded pool: same seed, same sequence; never repeats the last 2 looks (30 picks).
- `snapArgs`: CPU encoder, 1080x1920 crop, `-sseof` at the kill. `probeCpuEncoder` never returns a GPU encoder.
- Live flow: no snap when not live; a kill while live renders once and queues a `waiting` kill-snap story with the look.
- Drops (not queued): `busy`, `min-gap`, `stream-cap` (new stream resets the count), `older`, `stream-lag`, `switched-off`.
- Gate: before "Allow kill snaps" no render, one draft, `needsClick` shows the button; the click drops it (`before-allow`).
- Story pass while live: kill-snap is not held by the live block (mocked fetch that fails; nothing posted).
- Real ffmpeg render (CPU, generated 540x960 8 s input, look gritty-war, text): still and clip, 1080x1920, 3.5-4.6 s.
  On this laptop the probe picked libopenh264 (the PATH ffmpeg is an LGPL build without libx264); the render took ~9 s
  for both snaps.

## UNVERIFIED

- Loopback measurement of SM15 (no change in late/skipped frames with snaps on) and a real stream.
- A real Instagram video story post (shared with D472).

## Review fix: reel teasers and text cards on LGPL ffmpeg (2026-12-02)

Found during SM15: the bundled ffmpeg (`runtime/ffmpeg`, alpha.56) and the winget build are LGPL builds without libx264,
while the D472 teaser and card renders hard-coded libx264, so every reel teaser and live/ended card story failed with
`render-failed`. The CPU encoder probe moved to `services/posting/stories.mjs` (`probeCpuEncoder`, `CPU_ENCODERS`,
`h264Args`; kill-snaps imports it); the story poster probes once and passes the encoder to every render.

| Command | Result |
|---|---|
| `node --test tests/posting-stories.test.mjs tests/posting-kill-snaps.test.mjs tests/posting-auto-chain*.test.mjs` | 51/51 pass (new: teaser and card use the given encoder, by bitrate) |
| probe + `renderCard` with the installed alpha.56 bundled ffmpeg | `libopenh264`, rendered; ffprobe h264 1080x1920 + aac |
| `npm run lint` | 0 findings |
