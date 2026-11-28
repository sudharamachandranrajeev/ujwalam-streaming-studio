# Ujwalam 1.0 — plan (2026-11-28)

User, 2026-11-28 (during the stream): finish all pending work phase by phase, check and test every phase, and ship
it as one release, **version 1.0**. No in-between builds unless the user asks. Setup screens in plain words, no
technical set-up steps. Steps are only given to the user after they were clicked through (or marked UNVERIFIED).

Order follows the priority rule: live-stream breakage first, then the user's bug reports, then annoyances, then
features. Each phase ends with its tests, evidence in `docs/evidence/`, a commit and (about hourly) the full checks.
Live-path phases (1, 2, 3, 5) are built on the strongest model and get an independent second review.

## Phase 1 — Smooth stream (live-stream breakage)

Stream of 2026-11-28 (56 min): about 15 % of frames late on every output, 25–33 % skipped for encoding lag;
only 0.1 % lost to the network. 85 overlay browser processes (3.9 GB) for 26 overlay pages.

- Find and remove the cause (investigation running): leftover overlay browsers, encoder load, GPU work while live.
- Done when: a one-hour loopback test with the real scene shows under 1 % late frames, and the next real stream
  confirms it.

## Phase 2 — Go live always works

- Facebook or Instagram failing never blocks the stream: the main outputs go live, the extra one is skipped with
  a plain message.
- The studio waits long enough for a start (YouTube events plus outputs) and shows the real reason, never
  "Operation canceled" for a start that worked.
- The confirm step does not expire while the user reads it.
- "Use an event on your channel" lists only upcoming or running events, never finished ones.

## Phase 3 — Facebook and Instagram as normal outputs

- Settings > Stream > Add output lists Facebook and Instagram next to YouTube, Twitch and Kick. No hidden switches,
  no restart.
- Facebook: Connect with Facebook and a Page picker inside the output; the live video is made at each Go live.
  Clear words when the sign-in lacks a permission ("Connect again and allow …").
- Instagram: two boxes in the output, **Stream URL** and **Stream key**, with "Open Instagram Live" to get them.
  A missing or old key means Instagram is skipped with a plain message; the main stream still goes live.
- The old Go live Facebook/Instagram cards and the old flags go away.
- "Paste key..." in Settings > Connections opens its box right under the row, with the cursor in it.
- A headless test clicks through Add output > Instagram > paste > OK, with screenshots (no key in them).

## Phase 4 — Game sound and capture card

- The game-sound watchdog's restart count resets after the sound has been steady for a while, so repeated capture
  card drops never leave the game silent for the rest of a stream.

## Phase 5 — Spoken chat proven

- Check the 2026-11-28 stream: was chat read out, did viewers hear it? Fix what failed.
- Evidence from a real stream before it counts as done.

## Phase 6 — Posting

- Instagram Reel posts failing with `graph-error`: log Meta's own reason (no tokens), retry only what can work.

## Phase 7 — Release 1.0

- Version 1.0.0 in the release files, changelog in plain words, README updated (install first).
- Full checks, Setup.exe, the user pushes and installs.
- A real test stream (only after the user's "start stream test").

Items found during the work are added here, in priority order.
