# Spoken chat through Speaker.bot, Facebook Page Live comments (2026-11-28)

Plan: `docs/plan/2026-11-28-spoken-chat.md`. Decision: D450 (`docs/plan/2026-10-29-v1-decisions.md`).
Status: built and unit-tested against fakes. **Not done**: a live feature is done only after one real stream with no
high-severity feedback (AGENTS.md). Nothing here was tested against a real Speaker.bot or real Meta.

## What was built

| Part | Where |
|---|---|
| Filter, skip-ahead queue, Speaker.bot link, service part | `services/event-core/spoken-chat.mjs` |
| Settings store (defaults + user file, read every 250 ms) | `services/event-core/spoken-chat-settings.mjs`, `data/chat/spoken-chat.json` |
| Facebook Page Live comments as `chat.message` (platform `facebook`, source `meta`) | `services/event-core/facebook-comments.mjs`, `model.mjs`, `schema/event.schema.json` |
| Started in the event core for real runs only (`cli serve`, not `--mock`, not `UJWALAM_HEADLESS=1`) | `services/event-core/api/service.mjs` (`startChatExtras`), `api/swappable.mjs`, `cli.mjs` |
| UI routes: settings, Skip, Mute speech, strip | `services/studio-ui/spoken-chat-routes.mjs`, `server.mjs` |
| "Spoken chat" mixer strip (Speaker.bot app sound, AU1 app capture, stream mix, never twice) | `services/studio-ui/audio-routes.mjs` op `speaker-strip` |
| Settings > Chat & bots: SPOKEN CHAT card (inline switch, Skip, Mute speech, name says, voice, words, Add strip) | `app/studio/qml/SettingsChat.qml`, `SettingsDialog.qml` |
| Mixer heading: Skip and Mute speech while Spoken chat is on | `app/studio/qml/MixerPanel.qml`, `Main.qml` (probe routing) |
| Live test kit flag text | `data/flags.json` (`live-test-kit`) |

Speaker.bot request (https://speaker.bot/api/websocket/requests, read 2026-11-28; the docs.speaker.bot host did not
resolve, the same pages are on speaker.bot):

```json
{ "id": "<id>", "request": "Speak", "voice": "EventVoice", "message": "This is a test message", "badWordFilter": true }
{ "id": "<id>", "request": "Stop" }
{ "id": "<id>", "request": "Clear" }
```

Ujwalam sends `voice` only when the user names one. Skip = `Stop`; Mute / off = `Clear` then `Stop`. Docs: default
port 7680, endpoint `/`, no authentication documented, no response shape documented. Ujwalam uses the Speaker.bot port
from Settings > Chat & bots (`integrations.json`; default there 8083, `services/bots/index.mjs` DEFAULT_WS).

## Commands and results

Pure Node (fake Speaker.bot WebSocket server `tools/mock/mock-speakerbot.mjs`, fake Graph server on 127.0.0.1):

```
> node --test tests/spoken-chat.test.mjs
ℹ tests 16
ℹ pass 16
ℹ fail 0

> node --test tests/spoken-chat-routes.test.mjs
ℹ tests 1
ℹ pass 1
ℹ fail 0

> node --test tests/spoken-chat.test.mjs tests/spoken-chat-routes.test.mjs tests/mixer-audio-sources.test.mjs tests/audio-tools-routes.test.mjs tests/facebook-instagram-live.test.mjs tests/live-test-kit*.test.mjs
ℹ tests 70
ℹ pass 70
ℹ fail 0

> node --test tests/event-core*.test.mjs tests/live-markers.test.mjs   (platform 'facebook' and source 'meta' added)
ℹ tests 410
ℹ pass 409
ℹ fail 1     <- tests/event-core-counters.test.mjs: ENOENT legacy/ (worktree had no legacy junction yet)
> node --test tests/event-core-counters.test.mjs   (after the junction)
ℹ pass 9
ℹ fail 0
```

Studio build (compile only): `node app/studio/tools/build.mjs` -> `built ...\out\studio\build\ujwalam-studio.exe`.

QML headless probe (`tests/studio-qml-chat.test.mjs`, two new tests: Spoken chat switch / Mute / Skip with the
integrations flag off; mixer heading Skip and Mute speech). Run after checking that no installed studio and no
`tools/ci.mjs` was running:

```
> set UJWALAM_HEADLESS=1 && node --test --test-concurrency=1 tests/studio-qml-chat.test.mjs
  ✔ Spoken chat ships on; the switch, Mute speech and Skip save at once, also with the integrations flag off
  ✔ mixer heading: Skip and Mute speech while Spoken chat is on
ℹ tests 12
ℹ pass 12
ℹ fail 0
```

## What the tests show

- Filter: `!commands`, links, bot names (separator-insensitive), user word list (whole words) skipped; emails,
  phone-like numbers (8+ digits), long letter+digit tokens and long hex removed before speaking; long text cut at a word;
  same text within `repeatWindowSec` skipped; more than `perUserPerMinute` from one viewer skipped.
- Queue: over `maxBacklog` the oldest waiting message is dropped.
- Fake Speaker.bot: one Speak at a time, the next after the length estimate; Skip sends `Stop` and moves on; Mute sends
  `Clear` + `Stop` and empties the queue; off closes the connection; reconnects after Speaker.bot goes away.
- Facebook: comments of the newest live video become valid `chat.message` events oldest first, once each; comments from
  before the reader started are skipped; no request with the flag off or no live video; a rate-limit answer waits 60 s.
  The Page token comes from the injected store (Credential Manager in real runs); it is only a query parameter to Graph.
- Routes: settings saved to `<dataDir>/spoken-chat.json` (the same file the event core reads); `skipSeq` only through
  Skip; turning Spoken chat on adds the strip when Speaker.bot runs; the strip is never added twice.
- Tests and mock runs never start spoken chat (`startChatExtras` is off unless `chatExtras` is passed).

## Independent review (Opus, 2026-11-28) and fixes

Verdict: merge after fixes. Each fix below has a test in `tests/spoken-chat.test.mjs` (`review 2026-11-28` names).

1. (medium) Facebook polled `readState().live`, which also holds left-over videos an earlier stream could not end, so
   Graph was called every 5 s with no stream. Fix: poll only while the action gate says live, and only a broadcast that
   started at most 15 min before this reader first saw the stream live (no start time = not polled). Limit: an event
   core restarted more than 15 min into a broadcast stops reading its comments. Test: a left-over alone is never polled.
2. (medium) A missing Page token was not cached (a Credential Manager PowerShell child every 5 s) and `reauth-needed`
   logged every 5 s. Fix: a missing token is cached for 60 s; `reauth-needed` waits 60 s; a log line only when the state
   changes. Test: six polls in 30 s read Credential Manager once; reauth retries once a minute and logs once.
3. (medium) One bad key or bad JSON dropped the whole settings file, so speech came back on mid-stream. Fix: bad keys
   are dropped one by one; unreadable JSON keeps the last good settings, or muted when there are none. Tests.
4. (medium) Skip, Mute and off sent Speaker.bot `Stop`/`Clear`, which also cut Speaker.bot's own alerts and the
   test-stream announcement. Fix: they are sent only while one of our messages may still be playing (estimate not
   passed); the Skip and Mute tooltips say they stop whatever Speaker.bot is saying. Test: after the estimate, Skip and
   Mute send nothing. UNVERIFIED: whether `Clear` empties Speaker.bot's whole queue.
5. (low) The spoken name was unfiltered. Fix: a name that is a link is not read; names are cut to 40 characters. Test.
6. (low) Repeat map: `recent.delete` before `recent.set` so it stays in time order.
7. (low) Settings were parsed 4 times a second. Fix: parsed only when the file's modification time changes. Test.
8. (low) First-seen cutoff widened from 10 s to 60 s (restart gap). Test. Known loss: more than 25 comments in one 5 s
   poll are lost (`limit` 25).

## UNVERIFIED

- The user's Speaker.bot is 0.1.7 (WebSocket server running, Auto Start on, 127.0.0.1 port 8083, endpoint `/`;
  user screenshot 2026-11-28). Port 8083 stays the default. The Speak/Stop/Clear request shape comes from the current
  docs, so it is UNVERIFIED on 0.1.7 until the first real run.

- Speaker.bot: the answer shape; Speak without `voice` (does it use its default voice?); `badWordFilter: true` effect;
  whether `Stop` interrupts mid-sentence. Pacing is an estimate (`msPerChar` 70, 1.2 to 15 s): Speaker.bot does not say
  when a message ended.
- Speaker.bot exe name for the strip: the profile's `paths.speakerbot_exe` file name, else a running app matching
  `Speaker.bot.exe` / `Speakerbot.exe`. Not checked against the installed program.
- App sound capture of Speaker.bot (AU1/AU2 app capture): whether libobs captures its TTS output.
- Monitoring: the strip is added with CUE off (the user already hears Speaker.bot on the PC speakers; CUE on would play
  it twice). The plan says "on the stream mix and the monitor": the user can switch CUE on per strip.
- Facebook Graph: `GET /{live-video-id}/comments` with `fields=id,message,created_time,from{id,name}` and
  `order=reverse_chronological` for a live video; whether `from` is given for every viewer (missing -> "Facebook viewer");
  the rate fit (one call every 5 s). Not tried against Meta.
- Instagram Live comments: not built (webhook only; plan item 1).
- Filter values (`data/chat/spoken-chat.json`, status proposed) are agent defaults, not tuned on a real stream.
- Done-ness: needs one real stream (AGENTS.md).
