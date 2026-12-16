# D536 Character voice: hiss root cause, roleplay link, in-app help — evidence, 2026-12-14

Result: **PASS** on the synthetic bench and the unit tests. **Awaiting live test**: the host is not rebuilt yet (the
studio was running), no voice was heard on a real mic, and the cause of the 2026-12-13 hiss was not checked against the
recording.

User report (2026-12-14): "there was bug noted as well in stream where the streamer voice was making kiss kiss hussy
hssy sound while one of the voices was on", and the function was not clear to operate. The voice is only wanted while
the streamer plays a character.

## What was on during the stream (logs, read only)

- `<data>/logs/host-2026-12-13T18-45-53.log`: line 878, 18:46:08 "character voice: Manta Ray"; line 5287, 19:01:09
  stream start; line 21059, 19:49:50 "character voice: off". Manta Ray was on for about 48 minutes of the stream.
- Manta Ray was also put on at the start of the 12-10, 12-12 and both 12-13 morning sessions (once per session; no
  repeated applies).
- The installed `data/games/codm/voices.json` was identical to the repo's 1.1.0 (the 2026-12-10 fix that removed the
  breath and bubble noise stages). So the hiss stayed after that fix: it was not a noise stage.
- No audio underruns in the logs; audio buffering fixed at 21 ms. One voice filter on the mic (no double processing).
  No sample-rate change found.

## Method (synthetic sounds only; no recordings, no mic)

All sounds are made in code with fixed seeds, so every run gives the same numbers.

- Vowel: a 140 Hz pulse train through three formant filters, peak -12 dBFS.
- Sibilant ("s"): noise 4-9 kHz, 150 ms bursts every 400 ms, -24 dBFS.
- Hush ("sh", "h", breath): noise 800-2400 Hz, 10 s, inside every voice's pass band.
- Clicks ("k", "t"): a 3 ms burst of that noise every 74.6 ms.
- Phrases: speech 400 ms on, 800 ms off.

Metrics:

- `sibFl%`: frame-to-frame level change of the "s" in 2 ms frames (std / mean). The dry "s" has 15.4 %.
- `sib6-12`: the "s" output 6-12 kHz against the input (dB).
- `pumpDb`: the hush's power folded over the pitch shifter's cycle (grain / |1 - ratio|), 24 bins, loudest bin over
  quietest. The dry hush gives 0.6 dB (what is left of the noise).
- `clickEcho`: per click, the loudest 1 ms frame 4-25 ms after its peak against the peak, comb stage off (its 3-8 ms
  ring is part of the sound). Mean and worst over all clicks.
- `gapDb`: energy 50-750 ms after each phrase ends against the phrase.

Tools:

- Scratch bench (not committed): the HEAD `voice_dsp.h` (renamed namespace) and the new one side by side, each with
  the HEAD `voices.json` (1.1.0) and the new one (1.2.0). Built with `cl /O2 /fp:fast` at low priority.
- Committed: `app/host/tools/voice_bench.cpp` "artefacts" block (pumpDb, clickEchoDb mean, gapDb), checked by
  `tests/voice-dsp.test.mjs`.

## Before and after (scratch bench, 48 kHz)

| Voice / build | sibFl% | sib6-12 dB | pumpDb | clickEcho mean / worst dB | gapDb | vowel HNR dB |
|---|---|---|---|---|---|---|
| dry | 15.4 | 0.0 | 0.6 | none | none | 41.8 |
| Templar, HEAD | 22.1 | -5.8 | 3.0 | -35.2 / -0.7 | -92.1 | 23.4 |
| Templar, D536 | **13.3** | **-1.4** | 3.0 | -33.0 / -0.1 | -91.9 | 23.3 |
| Manta Ray, HEAD | 29.5 | -39.3 | 3.3 | -28.5 / -0.3 | -74.7 | 42.7 |
| Manta Ray, D536 | **22.3** | -34.9 | **0.5** | **-38.6 / -22.1** | -90.7 | 42.7 |
| Urban Tracker, HEAD | 22.9 | -17.8 | 0.6 | -57.3 / -36.0 | -18.5 | 40.7 |
| Urban Tracker, D536 | 22.9 | -17.8 | 0.6 | -57.3 / -36.0 | **-280.7** | 40.7 |

A step-by-step check showed which change did what. Only the sibilant split, still on the old data:

- Templar: sibFl% 13.3, sib6-12 -1.4 dB. All of Templar's gain comes from the split.
- Manta Ray: sibFl% 27.0, pumpDb 3.3. The split alone did not fix Manta Ray.

A trial with a shorter shifter crossfade (the two copies overlap 15 % of the cycle) was rejected:

- Templar's vowel HNR fell from 23.4 to 19.4 dB.
- Its worst click copy rose from -9.8 to -2.8 dB with the comb on.

## Root causes and fixes

| # | Cause | Evidence | Fix | Before, after |
|---|---|---|---|---|
| 1 | Manta Ray's -1 semitone pitch shift. The two-tap shifter crosses its copies once per 20 ms / (1 - 0.944) = 357 ms. Each crossing mixes two unrelated copies of any noise-like sound, so "sh", "h" and breath dip 3.3 dB twice per cycle: a slow 5.6 Hz "hss hss". A "k", "t" or "s" can be heard twice, 10 ms apart, the copy as loud as the sound. This was the voice on during the 2026-12-13 stream. | log lines above; bench rows Manta Ray | pitch stage removed from Manta Ray (`voices.json` 1.2.0). The mask sound is the low-pass, the EQ and the comb. | pumpDb 3.3 to 0.5 (dry 0.6); click copy mean -28.5 to -38.6 dB, worst -0.3 to -22.1 dB; "s" flutter 29.5 to 22.3 %; delay 10 ms (most 20) to 0 |
| 2 | The pitch shifter treated "s" sounds too. On noise above 4 kHz the two copies do not line up, so "s" fluttered into a combed hiss. | Templar "s" flutter 22.1 % against 15.4 % dry; 6-12 kHz cut 5.8 dB | `voice_dsp.h`: a Linkwitz-Riley crossover at `sibilantHz` (default 4500 Hz). Only the band below goes through the shifter; the band above goes round it through a grain/2 delay, the shifter's mean delay. | Templar "s" flutter 22.1 to 13.3 %; 6-12 kHz -5.8 to -1.4 dB; pitch accuracy test still within 25 cents |
| 3 | Urban Tracker's squelch: a 140 ms noise burst after every phrase, a literal "hss". | gapDb -18.5 dB | squelch stage removed from Urban Tracker | gapDb -18.5 to -280.7 dB (silence) |

Checked and not causes: breath and bubble (removed 2026-12-10; the installed data matched), audio underruns (none in
the logs), double processing (one filter), sample-rate mismatch (no sign in the logs).

What is left, and why it stays:

- Templar keeps a 3.0 dB pulse on noise. It runs about 20 Hz (cycle 97 ms), heard as roughness in a deep voice,
  not as a beat.
- Templar keeps an occasional doubled click: worst copy -0.1 dB, mean -33 dB. Every two-tap delay-line shifter does
  this when it shifts by 4 semitones.
- A shifter that knows where transients are would remove both. It is a follow-up, not part of this fix.
- The data rule test stops any voice from using a shift under 2 semitones: the slow-beat zone.

## Roleplay link (voice follows the character and Face AI)

- One choice: Character. It is set in the Audio mixer popup "Character and voice" (`voices.json`
  `character`). The future live avatar (facial mocap F-M2) is to read the same choice.
- Voice (override): `follow` (default), `off` ("Voice: always plain") or a voice id ("Voice: always Templar").
- `services/voice/voices.mjs` `resolve()` picks the voice to use:
  - manual voice: that voice (`manual`);
  - "always plain": plain (`always-plain`);
  - no character: plain (`no-character`);
  - "From the game" with no game reading: plain (`waiting-for-game`);
  - Face AI (flag `face-ai`) off: plain (`face-ai-off`);
  - otherwise the character's voice (`roleplay`).
- No character means no voice, unless the user picks one by hand.
- The UI server checks every 5 s (`server.mjs` voice timer, `sync()`) and makes the host match. "Character: None"
  takes effect at once; Face AI off takes effect within 5 s. Switches crossfade over 20 ms in the host.
- The old D458 state file (`{mode, manual, auto}`) is migrated on read (`normaliseState`).
- `POST /ui/api/voice` takes `{character?, source?, voice?}`. It checks both ids before anything changes; an unknown
  id gets 422 with no partial change.

## UI and help

- Audio mixer heading: a button "Character". While a voice is on it becomes an accent chip "Voice: Templar"; its tip
  says viewers and the recording hear it.
- At start, if a voice is on, a one-time note says which voice and how to change it.
- The chip opens the popup "Character and voice". It has:
  - a short "how it works";
  - "Character: None" / "Character: Templar" / ...;
  - "Voice: follows the character" / "Voice: always plain" / "Voice: always Templar" / ...;
  - a status line;
  - "Open Face AI setting" (shown when Face AI is off);
  - "Hear myself (CUE)", which is the mic strip's CUE: headphones only;
  - "Help";
  - one line per voice saying what it sounds like.
- Settings > Editing:
  - The "Face AI on the camera" hint now says it starts and stops the character voice.
  - A new card "CHARACTER VOICE (ROLEPLAY)" explains how it works.
- Help (F1, ?, Ctrl+K):
  - "Character voices (roleplay)" is rewritten: turn on, override, test through CUE, delay per voice, what each
    voice sounds like.
  - New: "Troubleshooting: character voice sounds wrong".

## Commands and output

```
node --test tests/voice-dsp.test.mjs        # builds app/host/tools/voice_bench.cpp with cl
  tests 12, pass 12, fail 0
voice_bench.exe data/games/codm/voices.json  # artefacts, D536 data
  templar       pumpDb 2.99  clickEchoDb -33    gapDb -94.2
  manta-ray     pumpDb 0.49  clickEchoDb -38.6  gapDb -83.7
  urban-tracker pumpDb 0.6   clickEchoDb -57.3  gapDb -284.9
voice_bench.exe <HEAD voices.json 1.1.0>     # the same bench on the old data fails the new limits
  manta-ray     pumpDb 3.29  clickEchoDb -28    gapDb -68.4
  urban-tracker pumpDb 0.6   clickEchoDb -57.3  gapDb -19.7
node --test tests/voice-control.test.mjs     # tests 13, pass 13
node --test tests/help-topics.test.mjs       # tests 8, pass 8
node --test tests/qml-popup-sizes.test.mjs   # tests 1, pass 1
node tools/lint.mjs                          # 0 finding(s)
qmllint MixerPanel.qml Store.qml Main.qml SettingsDialog.qml   # exit 0 each (syntax)
```

The limits in `tests/voice-dsp.test.mjs`:

- pumpDb: at most 1 dB without a pitch shift, at most 3.5 dB with one.
- clickEchoDb: at most -30 dB.
- gapDb: at most -60 dB.

The 1.1.0 data fails two of them: Manta Ray's click copy and Urban Tracker's gap.

Not run:

- `tests/registry.test.mjs` fails in this worktree on the missing gitignored `legacy/` folder. This happens before
  this change too; no other registry error.
- The headless QML probes (`studio-qml-*`) skip: the studio shell is not built here.

## UNVERIFIED

- Not heard on a real mic or on stream. The host DLL with the new `voice_dsp.h` must be rebuilt with the studio
  closed.
- The 2026-12-13 hiss was matched to Manta Ray's shifter by the logs and the bench, not by listening to the recording.
- The QML (chip, popup, Settings card) was syntax-checked only. It was not rendered or clicked in the studio.
- Whether the voices still sound like their characters after the change (Manta Ray without pitch) is for the user's
  ear.
