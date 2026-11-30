# Evidence: stream quality timeline (D468), 2026-11-30

Status: built and unit-tested. Live use UNVERIFIED (no stream yet with this build; the launcher wiring has not run
against a real host in this session: no host rebuild, no studio run, by the session's load rules).

## What was built

- `services/studio-ui/stream-quality.mjs`: sampler, delta rows with counter-reset handling, host log event parser,
  per-minute report and verdict, async log tail.
- `services/studio-ui/launch.mjs`: fed from the 5 s clip tick next to the lag pause (`qualityFeed`), report written when
  the stream ends or the studio closes.
- `data/outputs/guard/stream-quality.json`: values with source, status `proposed`.
- `data/flags.json`: `stream-quality`, ON (D468).
- `tools/stream-quality-log.mjs`: one-off reader for a finished host log.
- Output (gitignored): `<dataDir>/live/quality/<stamp>.jsonl`, `.report.json`, `.report.txt`.

## Tests

Command (headless, fresh data root under the scratch folder):

```
UJWALAM_HEADLESS=1 node --test tests/d468-stream-quality.test.mjs tests/r1-phase1-lag-pause.test.mjs
ℹ tests 12
ℹ pass 12
ℹ fail 0
```

`tests/d468-stream-quality.test.mjs` covers: config load; `sampleOf` (lag-pause counters reused, drops only for live
stream sinks, load fields); `deltaRow` with a host-restart reset (never negative); the log parser (scene, clip save,
marker, audio restart, graphics; V duplicates and noise ignored); report math on a synthetic 4-minute series (minute 2
at 10 % late, 5 % skip, 2 % drop; worst minute with its two nearby events, GPU/NVENC load; overall 2.5 % = "some
stutter"); smooth / poor / no-data verdicts; the full `createStreamQuality` cycle with 5 s ticks (row every 10 s),
state-change events, a graphics stall, a log line, a counter reset, the end grace and the files written; the log tail
(starts at the end, returns only whole new lines).

`tests/flags.test.mjs` "committed definitions" checks that D468 turns `stream-quality` on.

## 2026-11-30 stream: what the host log can tell (read-only, one-off)

Command: `node tools/stream-quality-log.mjs <LOCALAPPDATA>/Ujwalam/data/core/logs/host-2026-11-30T20-34-16-136Z.log`

- Stream: first connect 20:38:16 UTC, user stop 21:56:46 UTC (78.5 min). Four stream outputs (YouTube H, YouTube V,
  Twitch, Kick) plus H and V recordings and replay buffers.
- End totals: render-lagged 23 345 of 282 615 (8.3 %) on every output (one shared libobs render counter, so the same
  share everywhere). Encoder skips per video: 28 411 / 282 521 (10.1 %), 36 325 / 282 655 (12.9 %), 33 176 / 282 709
  (11.7 %). Frame counts match 60 fps for the whole span.
- The log has **no lag timing at all**: libobs writes lagged/skipped counts only when an output stops. That is exactly
  why the timeline is needed; the minute(s) in which the 8.3 % happened cannot be recovered for this stream.
- Timed events while live (UTC, minutes after the first connect):
  - scene switches: +0.2 (hdr-vivid), +59.8 (night-neon), +70.0 to +70.1 (four switches in 7 s);
  - replay (clip) saves with markers: +8.2, +12.6, +13.5, +14.9, +17.1, +19.6, +55.2, +67.4, +67.8 (9 saves, each
    about 250 MB written for H, plus V);
  - audio source restarts: 11 while live (+0.5, +6.0 x2, +6.6, +10.9, +11.6, +12.2, +18.1, +18.4, +22.9, +26.7), 30 in
    the whole log (9 at studio start, 9 at +88.4 after the stream, 1 at +93.3).
  - no graphics watchdog stall or device-loss line, no network disconnect line.
- Audio restarts per layer (copies folded): `lyr-34705fb3` 17, `lyr-67f71019` 13. In the project both are **media**
  layers, the looping Wordmark video (origin `scene-default-v/wordmark` and `scene-default-h/wordmark`) and their
  per-look scene copies (`-copy` .. `-copy-4`). This is the cause D460 describes (a silent AAC track in a looping
  media file joins libobs audio buffering).
- Log volume: 20 412 of the log lines are the RPC role line for `mixer.levels` (about 3.5 per second), 1 129 for
  `host.alive`.

### Cause hypotheses (all UNVERIFIED)

1. The installed build that streamed (0.1.0-alpha.55) does not carry the D460 audio-drop filter: the string
   `ujw_audio_drop` was not found in its host exe by a plain text search, and the Wordmark restarts still happen. If
   true, the next install with D460 should remove these restarts. UNVERIFIED: a text search of a binary is not proof.
2. The render lag (8.3 %, the same on every output) is compositor-side (GPU busy rendering H + V canvases with look
   filters, previews, and three NVENC encodes), not network. No network line supports a network cause. UNVERIFIED.
3. Replay saves (about 250 MB each, clustered at +8 to +20 min) may add disk and encoder pressure at those moments.
   UNVERIFIED: no timing of lag exists to compare against.
4. Scene switches with stinger transitions (+70 min, four in 7 s) may produce short lag bursts. UNVERIFIED.

The first stream with the timeline will confirm or reject 2-4 from the per-minute report (worst minutes with events
and GPU/NVENC load).

## UNVERIFIED items

- Live behaviour of the sampler on a real stream (cost, events, report).
- `overlay.stats` field name `effects` (taken from the host comment "counts ... effects"); a different name only
  means no effects events.
- Threshold values (proposed).
- A launcher restart during a stream starts a new timeline file (the old one gets no report); a host restart does not.
