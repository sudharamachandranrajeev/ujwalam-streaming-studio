# Voice callout from Streamer.bot speech-to-text (D489), 2026-12-05

## What was checked in the repo first

- `services/overlay-server/pages/**/voice-callout/index.html` does not exist. The voice-callout page is the legacy one
  (`legacy/overlays/voice-callout/index.html`, private reference); it listens for `voice { text, confidence, mode }` and
  already accepts `d.word` before `d.text`.
- Nothing forwarded speech: the connector subscribed to Twitch, YouTube and Kick chat and alerts only.
- Event names: `SpeechToText.Command` is cited in `legacy/kit/sources/streamerbot.js` (docs.streamer.bot, read 2026-09-27);
  `Dictation` is used there too. No docs access this session (no downloads): `Dictation` and the payload fields are UNVERIFIED.

## Built

- `services/event-core/voice-callout.mjs`: in-memory matcher, cooldown, confidence and mode checks, counts only.
- `services/event-core/streamerbot/map.mjs`, `connector.mjs`: subscription (only when a matcher is given), speech routed
  to the matcher and nowhere else; `mapEvent` skips speech.
- `services/event-core/model.mjs`, `validate.mjs`, `schema/event.schema.json`: kind `voice.callout` (word only, no user).
- `services/event-core/api/service.mjs`, `swappable.mjs`: matcher built from `data/voice-callouts.json` and flag `voice-callout`;
  `core.status.voice` carries counts.
- `services/overlay-server/bridge.mjs`, `app/host/overlay/child.mjs`, `services/overlay-server/cli.mjs`: `voice.` kinds reach the
  bridge, which sends the page `{ type: 'voice', data: { word, mode } }`.
- `data/flags.json` (`voice-callout`, setting, on), `app/studio/qml/SettingsChat.qml` (VOICE CALLOUTS card),
  `services/studio-ui/readiness.mjs` (hint line).

## No-persistence test

`node --test tests/voice-callout.test.mjs`, test "no persistence": a transcript carrying a unique random marker is emitted
three times (matching command, non-matching dictation, matching dictation) by the mock Streamer.bot into `startService`
(real audit database, stall tracer at 1 ms, SSE, API status) with the overlay bridge attached. After `audit.flush()` and
`service.stop()` every file in the data directory is read (UTF-8 and UTF-16 search) together with the log lines, bus events,
SSE frames, bridge frames and status output. Result: marker found 0 times; callouts DOMINATION and KILL were produced;
the control run (a chat line with the same marker) is found in the audit files, so the search can see.

## Tests run (targeted, BelowNormal)

- `tests/voice-callout.test.mjs`: 7 pass.
- With `event-core-model`, `event-core-streamerbot(-cli)`, `overlay-server`, `feature-settings`, `studio-ui-readiness`,
  `service-swap-event-core`, `event-core-api(-sse)`, `event-core-audit-privacy`: 203 run, 202 pass, 1 test-helper fail
  (`event-core-model` invalid-case helper assumed only `system.` kinds have no user); fixed, `event-core-model` + voice +
  validate re-run 26/26; readiness + overlay-server + feature-settings re-run 82/82 (incl. the new readiness test).
- Not run: the QML card (no studio build or run; the studio was open and off air), a real Streamer.bot, a real stream.

## UNVERIFIED

- `SpeechToText.Dictation` event name; payload fields `text`, `confidence` and the confidence scale; where Speech To Text
  is in Streamer.bot's menus; the callout on a real stream and the legacy page showing it from a `word` frame in a browser;
  the new QML card (not built).
- Callouts are not charged to the effects budget (no `voice-callout` effect in `data/effects/guards.json`); they are rare
  and driven by the streamer's own voice.

## Review fixes (2026-12-05)

See D489 review fixes in `docs/plan/2026-10-29-v1-decisions.md`. Tests: `tests/voice-callout.test.mjs` 12 pass (both services,
switch off, flipped live, Dictation off and on, data dir searched while running and after stop, query stripping). Related
suites (event-core model, streamerbot, overlay-server, feature-settings, readiness, service-swap, API, SSE, project): 485 of 485 pass.
UNVERIFIED: Streamer.bot's real answer to `UnSubscribe` for `SpeechToText` (the mock answers ok); the QML card (built by the commit hook only).
