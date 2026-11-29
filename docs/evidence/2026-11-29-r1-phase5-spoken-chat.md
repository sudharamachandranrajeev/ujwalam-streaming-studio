# R1 phase 5: spoken chat proven (2026-11-29)

Decision: D456. Plan: `docs/plan/2026-11-28-release-1-0-plan.md` Phase 5. Status: code and tests PASS; real stream UNVERIFIED.

## What the 2026-11-28 stream showed (counts only, no chat text or names)

Sources: launcher and studio logs of the 16:01 start in `%LOCALAPPDATA%\Ujwalam\data\core\logs`, and the event core's
audit (`event-core.db`, read-only).

| Question | Answer |
|---|---|
| Spoken chat on? | Yes: the shipped default (`data/chat/spoken-chat.json` enabled true); no user settings file. 1 line "spoken chat: ready". |
| Speaker.bot reachable? | Yes: 1 line "[spoken-chat] Speaker.bot connected" (port 8083, the integrations default). |
| Chat readers (YouTube, Twitch, Kick through Streamer.bot) connected? | No: 0 "connected" notes in the log, 0 Streamer.bot connected events in the audit after the start. |
| Chat messages arrived? | 0. The last chat row in the audit is from 2026-11-19. The overlay feed line also says 0 chat frames. |
| Would a message have reached Speaker.bot? | Yes, if one had arrived: the Speak request shape and port are the ones the unit tests send. |

Cause: the read-only Streamer.bot connection (`ws://127.0.0.1:8093/`, profile default) never came up, and the connector
retried a refused address without any log line. Streamer.bot was not running when checked on 2026-11-29; whether it ran
during the stream, or listened on another port, is UNVERIFIED.

## Fixes

- Plain log lines per chat reader: "[chat] YouTube chat reader: connected (through Streamer.bot at 127.0.0.1:8093)"
  (Twitch, Kick the same), "disconnected", and once per outage "[chat] Streamer.bot not reachable at ...".
- Spoken chat status line in Settings > Chat (refreshed every 3 s) and in the log: off, muted, "Speaker.bot not
  reachable", "no chat coming in (Streamer.bot not connected)", "listening on YouTube, Twitch and Kick".
- "Test spoken chat" button: one click, Speaker.bot says a fixed sentence (also while spoken chat is off).

## Tests

`node --test tests/spoken-chat-e2e.test.mjs` -> 7 pass, 0 fail. The end-to-end test runs the real event core service
with a mock Streamer.bot and a mock Speaker.bot (loopback): 10 messages in, 6 Speak requests out; link, command, repeat
and flood skipped; email removed; long text cut to the limit; badWordFilter on; 3 reader lines; status file written;
test sentence sent while off; 3 disconnect lines on a drop. A second test: no Streamer.bot -> exactly one "not
reachable" line over several retries and status "no chat coming in".

Related files run together (spoken-chat, spoken-chat-routes, event-core-streamerbot, -credential, -cli,
service-swap-event-core, spoken-chat-e2e): 94 pass, 0 fail. `node tools/lint.mjs`: 0 findings.

## Not done here

- QML: the status line and the Test button in `app/studio/qml/SettingsChat.qml` are written but not run (no studio
  runs during this work); their QML test is left for later. UNVERIFIED.
- A real stream with chat read out: UNVERIFIED (needed before phase 5 counts as done).
