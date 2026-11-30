# Chat-wide stream feedback (D467), 2026-11-30

Status: tested with synthetic chat rows only. Not yet used on a real stream (UNVERIFIED on real chat).

## What was checked

`node --test tests/chat-wide-feedback.test.mjs tests/stream-feedback.test.mjs tests/live-test-kit.test.mjs tests/studio-ui-flags-feedback.test.mjs`

- Topic matching (English, whole words, case-insensitive, extra spaces), negation ("no lag" is praise).
- Manglish and Malayalam-script entries match (entries are UNVERIFIED guesses).
- Terms with regex characters are literal; a catastrophic-pattern term does not hang.
- Whole-chat window: question rows and pre-stream chat are not read; unmatched chat is counted only; escaping kept; the summary comes first with offsets from stream start; a re-run changes nothing.
- Zero chat: all three platforms silent gives the "Is Streamer.bot running?" note; the studio notice text states chat read and problem hints.
- Learning labels carry the topic, never name or text.

## UNVERIFIED

- Manglish and Malayalam terms against the user's real chat.
- Twitch and Kick chat comes only through Streamer.bot (read from `services/event-core/chat-readers.mjs`); not re-tested live.
- Keyword matching quality on real chat (false positives such as "camera" or "overlay" in normal talk).
