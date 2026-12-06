# Mission SITREP (D500) — 2026-12-06

Result: PASS for the focused tests, the registry and lint checks and the flash measurement. Awaiting live test: not
used on a real stream yet.

Decision: D500 in `docs/plan/2026-10-29-v1-decisions.md`.

## New focused tests

```
node --test --test-concurrency=1 tests/mission-sitrep.test.mjs
```

```
ℹ tests 25
ℹ suites 4
ℹ pass 25
ℹ fail 0
```

What they cover:

- The data file is valid. Each template is plain text. A bad file (markup, unknown placeholder, unknown moment) is refused.
- Line picking for each of the 9 moments, filled with values and never with a missing one. The pick is seeded and
  repeatable, with no repeat of the last 2.
- The callsign whitelist (format and theme word) and label cleaning: markup and links never reach a line.
- Mission wiring: first kill, plain kill, streak step, death, medal (none without a label), multi-kill, MVP and win.
  Plain kills are shown, never spoken. The screen is quiet when nothing happens, and the line leaves after 5 s. A more
  important line replaces the shown text with no second guard claim. A lesser one is refused.
- Flags: master off, screen off (the voice still reads), voice off, and both off.
- pageLive: no Mission page means no line and no speech.
- Yield: the first-kill briefing and the win debrief hold the corner, and the voice still reads. A cut card (stopAtMs)
  frees the corner.
- A line refused by the guards is counted. No speak link: the screen line still shows.
- The log line has numbers only, at most once a minute.
- The guards entry, fx-test entry, registry preset and both flags (on by default) exist.
- Voice in the event core against the fake Speaker.bot (`tools/mock/mock-speakerbot.mjs`, 127.0.0.1, random port):
  - The Speak request shape is `{ id: ujw-spoken-n, request: Speak, message, badWordFilter: true, voice }`. It is sent
    also while spoken chat is off, after the link opens.
  - An empty radio voice sends no voice field.
  - Rate limit: 1 line per 20 s. Stale drop: older than 5 s. Mute: nothing is sent, also for a line waiting for the
    link. Markup is refused.
- `speech.sitrep` over the real API server on loopback: the api token works. The system token, markup and a
  non-loopback URL are refused. Only one call is in flight. With no spoken chat (standby) the answer is
  `speech-unavailable` and nothing crashes.
- The page part (`sitrep.js`) runs in a stub DOM:
  - It draws the server line with textContent (innerHTML throws in the stub).
  - Entrance 360 ms, exit 300 ms.
  - A new seq replaces the words. The same seq, or an idle card, changes nothing.

## Related existing tests

```
UJWALAM_HEADLESS=1 node --test --test-concurrency=2 tests/mission-theme.test.mjs tests/feature-settings.test.mjs tests/event-core-api.test.mjs tests/spoken-chat.test.mjs tests/spoken-chat-routes.test.mjs tests/spoken-chat-e2e.test.mjs tests/service-swap-event-core.test.mjs tests/help-topics.test.mjs tests/studio-ui-readiness.test.mjs
```

```
ℹ tests 167
ℹ pass 167
ℹ fail 0
```

`tests/event-core-api.test.mjs` role table: `speech.sitrep` is callable by the api role only (403 for system).

## Lint and registry

```
node tools/ci.mjs --only lint,validate-registry
```

```
lint               PASS  25.2s
validate-registry  PASS  0.8s
```

## Flash rate (headless Chrome, `--disable-gpu`, manual clock)

`tools/live-check.mjs` reported first: `live-check: off air (studio open, nothing live)`.

```
node tools/mission-flash-test.mjs --only '^mil-sitrep$' --looks all --workers 1 --save --json <scratch>/all-looks.json
```

```
PASS  mil-sitrep H  cinematic/olive  0 flashes/s  general 0 red 0  (180 frames)
PASS  mil-sitrep V  cinematic/olive  0 flashes/s  general 0 red 0  (180 frames)
... (all 9 looks, H and V: 0 flashes/s)
mission-flash-test: saved to data\effects\flash-measurements.json
mission-flash-test: 18 runs (all 9 looks (cinematic/realistic/arcade x olive/nvg/blue)), worst 0 flashes/s, 0 over the limit
```

Proof that the line draws:

```
node tools/mission-flash-test.mjs --only '^mil-sitrep$' --looks one --workers 1 --shots <scratch>/shots
```

The screenshots at 3 s show the SITREP strip in the corner, on H at the top left of the game frame and on V above the
camera. Each strip has an amber "SITREP" header, the date-time group and the typed line. The shots stay in the scratch
folder and are not committed.

## Not checked (UNVERIFIED)

- Use on a real stream with real game events. The feature is awaiting a live test.
- The Settings > Mission SITREP card and the Radio voice field in the studio window. The headless QML probe needs
  the built studio shell, which this worktree did not have before the commit hook built it.
- How the user's Speaker.bot queues a SITREP line next to its own alerts and the chat it gets from Streamer.bot.
- The line templates are agent-written (status proposed in `data/overlays/mission-sitrep.json`), for the user to tune.

## Review fixes (2026-12-06, independent review: 0 high, 1 medium, 4 low)

- MEDIUM 1: while one of Ujwalam's chat lines plays, a radio line now waits in the event core and is not handed to
  Speaker.bot's queue. It is sent when the chat line ends, or dropped once it is 5 s old. The chat waits for a radio
  line too. Wording in the flag, the Settings hint, spoken-chat.json and D500: Ujwalam never sends a line late, but
  Speaker.bot's own queue (e.g. Streamer.bot alerts) can still delay it.
- LOW 1: a future atMs counts as now, so it still goes stale.
- LOW 2: after a radio line is sent, the link stays wanted until the line has played plus 2 s.
- LOW 3: chat and radio lines keep separate playing times. Switching spoken chat off sends Clear and Stop only while a
  chat line may play. Mute cuts both, with chat on or off.
- LOW 4: showMs must equal the page's 5000 ms (PAGE_SHOW_MS) and the guards' mil-sitrep durationMs. A mismatch switches
  SITREP off with a log line.

```
node --test --test-concurrency=1 tests/mission-sitrep.test.mjs
```

```
ℹ tests 31
ℹ pass 31
ℹ fail 0
```

New tests:
- chat on: the radio line waits for the chat line, is then sent, and goes stale behind a long one
- a future atMs goes stale
- chat off while a radio line plays: no Clear or Stop, and the link stays open
- Mute while a radio line plays: Clear and Stop, with chat on and with chat off
- chat off while a chat line plays: Clear and Stop
- one time for the line

```
UJWALAM_HEADLESS=1 node --test --test-concurrency=2 tests/mission-theme.test.mjs tests/feature-settings.test.mjs tests/event-core-api.test.mjs tests/spoken-chat.test.mjs tests/spoken-chat-routes.test.mjs tests/spoken-chat-e2e.test.mjs tests/service-swap-event-core.test.mjs tests/help-topics.test.mjs
```

```
ℹ tests 116
ℹ pass 116
ℹ fail 0
```
