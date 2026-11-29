# R1 phase 6c — character voices (voice part), evidence 2026-11-29

Decision: D458. Status: offline DSP proven; host wiring built, not yet run on a live host (no host GUI, no GPU during
this session: a video render was running). Not done until heard on a real stream.

## What was built

- `app/host/src/voice_dsp.h`: the DSP chain (filters, two-grain pitch shift, EQ, comb, ring, drive, breath, bubbles,
  squelch, compressor, limiter) and the crossfading engine.
- `app/host/src/voice_filter.{h,cpp}`: libobs filter `ujw_voice_filter`; host methods `voice.apply`, `voice.status`.
- `data/games/codm/voices.json`: Templar, Manta Ray, Urban Tracker.
- `services/voice/voices.mjs`, `services/studio-ui/voice-routes.mjs`: list, current, set (manual over auto).
- `app/studio/qml/MixerPanel.qml`: "Character voice" picker (Off, the three, Auto).
- Registry: `character-voice` + 3 presets.

## Tests

Command: `node --test tests/voice-dsp.test.mjs tests/voice-control.test.mjs` -> 11 pass, 0 fail.

Offline bench (`app/host/tools/voice_bench.cpp`, built with cl /O2, same header as the host; synthetic voice: 140 Hz
glottal pulses with vibrato through three formant bands, in syllables; no recordings), 48 kHz, 10 ms blocks:

| character | delay mean / most | CPU per 10 ms block | peak (ceiling -1 dBFS) |
|---|---|---|---|
| Templar | 10 / 20 ms | ~34 us (0.35 % of one core) | -7.9 dBFS |
| Manta Ray | 10 / 20 ms | ~35 us | -6.5 dBFS |
| Urban Tracker | 0 ms (no pitch stage) | ~36 us | -5.3 dBFS |

Pitch accuracy (150 Hz harmonic tone): -7 st 7.9 cents, -4 st 2.2, -1 st 0.1, +3 st 0.7, +5 st 2.0 (limit 25).
Switch clicks: 7 switches (Off -> each -> Off, every 250 ms) on a 220 Hz tone; largest sample step 0.077 vs 0.082
steady (ratio 0.93, limit 1.5).

The filter adds no buffering of its own (in-place on the libobs audio packet), so the voice delay is the pitch stage's.

## Demos (not committed)

`C:\AI\Claude\_data\Ujwalam\scratch\r1p6c\` dry.wav, templar.wav, manta-ray.wav, urban-tracker.wav (3 s, synthetic
voice). A real demo needs a short sample of the user's own mic (not recorded here).

## UNVERIFIED

- Host path not run: voice.apply on a real mic source, the crossfade under libobs, CPU inside the host.
- Sound by ear (the character values are first guesses); no true formant shift.
- Rebuilds (follow-up, same day): the chain and label are filter settings, so the watchdog's obs_source_copy_filters
  carries the voice; the host also keeps the last voice per project sound and puts it back wherever the sound's source
  is built (project load, device re-plug, watchdog rebuild); the UI server checks `voice.status` every 5 s and
  re-sends the saved voice after a host restart. Order: `ujw:voice` is moved (only it) to run right before the
  compressor/duck/limiter tools, after suppression/gate/EQ/gain, also after every strip-tool change. Tested: order
  logic 6 cases (bench), sync after host restart (Node, fake host). The host paths themselves were not run (no
  host in this session): UNVERIFIED.
- QML picker: written, no QML test yet. No hotkey yet. Auto detection from the game screen: later step.
- Live budget: no loopback stutter test yet (plan phase 6c asks for one).

## Review fixes (2026-11-29)

- Off and idle: the filter leaves the audio untouched (no forced mono). While a voice runs, every channel has its own
  chain (stereo stays stereo; cost one chain per channel, ~35 us per 10 ms block each).
- NaN/infinity in or out: that sample is 0, the chain state is cleared (no allocation).
- No heap work on the audio thread: let-go chains go to an 8-slot retire ring, freed on the control thread (set,
  collect, voice.status every 5 s); a new chain waits only if all 8 slots are full.
- Denormals: FTZ/DAZ set for process() and restored after.
- Host: the choice is stored before it is applied; voice_reattach holds the studio lock.
- ceilingDb range -12..-1 (data check and host).
- Host refusals back the 5 s sync off to 60 s, logged once per streak.

Tests: `node --test tests/voice-dsp.test.mjs tests/voice-control.test.mjs` -> 17 pass, 0 fail. Bench: stereo L/R differ
while on (0.55 max), untouched after Off (error 0); NaN/Inf/1e30 in -> 0 bad samples, finite after (3/3); silence after
speech 28 us avg, 41 us max per 10 ms block vs 30 us on speech; switch click ratio 0.93.
