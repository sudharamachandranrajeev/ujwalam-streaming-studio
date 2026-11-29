# 2026-11-29 Release 1.0 phase 4: media layers stay out of audio buffering (D460)

Status: test-verified on the real host, headless. The user's next studio start is UNVERIFIED.

## Problem

Studio start 2026-11-29 (alpha.55): the game sound cue was silent for a while. Host log 12:08:41-12:08:57: nine
"Source ujw:lyr-...(-copy-N) audio is lagging ... at max audio buffering. Restarting source audio." lines, all for
the looping Wordmark media layers (an mp4 with an AAC stereo track) on H, V and their look copies.

## libobs mechanism (vendored OBS 32.1.2 source)

- `libobs/obs-source.c` obs_source_init (around line 271): every source with OBS_SOURCE_AUDIO goes on
  `obs->data.first_audio_source`, whatever its mixers or mute.
- `libobs/obs-audio.c` find_min_ts (around line 452) and audio_buffer_insufficient (line 424): buffering looks at every
  source on that list with `source->audio_ts != 0`; nothing else is checked.
- `libobs/obs-source.c` obs_source_set_audio_active (line 5681): only sets a flag and sends a signal; no effect on
  buffering. Mixers 0 (the host's default already) does not help either.
- `libobs/obs-source.c` filter_async_audio (line 3867) and obs_source_output_audio (line 4051): when a filter's
  filter_audio returns NULL, source_output_audio_data is never called, so `audio_ts` (set in reset_audio_data,
  line 1468) stays 0 and the source never takes part in buffering.
- `plugins/obs-ffmpeg/obs-ffmpeg-source.c` get_audio (line 265): always outputs audio; no setting to skip it.

## Change

- `app/host/src/studio.cpp`: private filter `ujw_audio_drop` (filter_audio returns NULL, video passes through);
  added to a media layer when it is built unless its sound is wanted; lifted when a project audio source takes the
  layer (at load or `audio.addFromProject`), put back on `audio.removeFromProject`. Mixer rows carry `soundOff`.
- `app/host/src/model.cpp/.h`: every media layer is built silent; no project schema change (review fix: an
  `"audio"` flag without a bound audio source would only bring the buffering back with no audible use).
- The filter is skipped in the test-hook advanced audio info filter list.

## Tests

`node --test app/host/tests/host-media-audio.test.mjs` (new): 4 of 4 pass.

- Control (review fix): the same ten layers each bound to a project audio source meter -20.00 dBFS (10 of 10);
  loaded again without them, 10 of 10 show `peakDb: null`. The test fails if the drop filter stops working.

- Ten looping media layers with a -20 dBFS tone track and one playback cue: every layer row `soundOff: true`,
  `peakDb: null`; 0 log lines name a layer with "lagging" or "buffering"; the cue flows (49152 frames in 1 s window,
  peak -12.00 dBFS).
- Adding wm1's sound: `soundOff: false`, its tone flows (49152 frames, -20.00 dBFS); others stay off; removing it
  drops it again.
- A project audio source on a layer at load plays (45056 frames); unbound layers stay off.

Review-fix run: host-media-audio, host-audio-tools, host-audio-add, host-audio-health, tests/mixer-audio-sources:
52 tests, 51 pass, 0 fail, 1 skipped. Lint 0 findings.

Note: the headless run did not reproduce the lagging lines without the fix (no capture card, short window); the proof
is that the layers send no audio at all, which by the libobs code above keeps them out of buffering.

Regression: host-audio-tools, host-project, host-api, host-audio-add, host-scene-music, tests/mixer-audio-sources:
91 tests, 90 pass, 0 fail (1 skipped). tests/*project*.test.mjs: 260 of 260 pass. `node tools/lint.mjs`: 0 findings.
