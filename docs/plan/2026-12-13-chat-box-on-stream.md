# Chat Box on stream — plan (2026-12-13, user request)

Status: **requested by the user 2026-12-13** ("there is no chat display in Ujwalam that is embedded into the
stream ... add it to the build plan"). Dropped in `docs/inbox/` because another session held the agent lock;
the next session triages it (summarise, ask, then move to `docs/plan/` and add an INDEX row).

## Finding (checked 2026-12-13 on branch `codex/reel-mix-long-video`)

- Ujwalam has **no running chat box of its own** on the stream.
  - `registry/functions/chat-list-rail.json` 0.1.0: `status: planned`, "behaviour not yet specified".
  - `registry/presets/chat-list.json`: `status: planned`, `parity: pending`, `legacySource: legacy/overlays/chat-list`.
  - `services/overlay-server/pages/` has no chat-list page (pages: alert-box, brb, campop-frame, chat-charge,
    chat-spotlight, chat-storm, counter, element-pops, elements, live-fx, mascot, mission, panel, test-broadcast).
- What exists today:
  - Chat Spotlight (`chat-spotlight` 1.0.0, in progress, plan 2026-12-07): ONE featured message at a time, not a
    running chat.
  - The scene builder reuses a project's existing `chat-list/` overlay page (`data/scene-builder/build-rules.json`
    `"chat": ["chat-list/"]`): that is the **legacy** page from the old setup. `legacy/` is never distributed, so a
    fresh install has no chat box at all.
  - Plumbing is ready: the bridge `/display` feed scope (D72) carries full chat text for pages that draw chat;
    chat ingest for YouTube, Twitch, Kick (Kick through Streamer.bot); local chat moderation (`chat-moderation`).
  - The element library plan (2026-11-29) lists "chat box" only as a competitor feature, not as a build item.

## Goal

A native, local, zero-CDN chat box layer for H and V, built as core function `chat-list-rail` + page
`ujwalam-chat-list` + presets, behind flag `chat-box` (off by default, switchable from the control page while live).

## Behaviour (proposal; numbers UNVERIFIED until a real stream)

- Shows the last N messages (default 8 on H, 5 on V), newest at the bottom; older lines fade after `fadeAfterSec`
  (default 30 s, 0 = never). Auto-hides the panel when the chat has been quiet for `idleHideSec` (default 60 s).
- Each line: platform badge (YouTube / Twitch / Kick token `--platform-<id>`), role badge (mod, member/sub, VIP),
  display name in a stable per-viewer colour from theme tokens, then the message.
- Entrance under 600 ms, exit under 400 ms (AGENTS overlay rule). No flashes. Colours and fonts from theme tokens.
- Layouts: H default left column below the camera (matches `services/scene-builder/build.mjs` H layout).
  V default below the game, **inside the V safe zone** (never in the bottom 420 px, top 220 px or right 140 px).
- Persistent layer, not an effect: it does not spend the effect budget, but it **claims its screen region** so
  live FX and pop-ups avoid it (shared guards, `data/effects/guards.json`).
- Scene builder: the `chat` role binds to `ujwalam-chat-list/` first, the legacy `chat-list/` only as a fallback.
- Presets (first set): Glass rail, Minimal lines, Bubble cards, Tactical log; plus the ★ legacy parity preset
  `chat-list` (must match `legacy/overlays/chat-list` behaviour: timing, geometry, token colours, trigger response).

## Safety (must have)

- Chat text and names are untrusted: draw with `textContent` only (no innerHTML); strip control, zero-width and
  bidi-override characters; cap names at 32 characters (same as `element-event-list`) and messages at 200.
- Moderation follows the platforms: a deleted message, timeout or ban removes that viewer's lines at once.
  The local blocklist (`engage-blocklist`) and `chat-moderation` filters apply before display.
- Links are shown masked (`[link]`) so the stream never shows phishing URLs. Option to hide `!commands`.
- The page reads only the bridge `/display` scope; it never receives the local API token.
- Emotes: shown as text in v1. Emote images would need platform CDN fetches, which the overlay rule forbids;
  a later step may cache them through a local service (needs a decision).
- Raw chat retention rules (P3: 30 days, purge) are unchanged; the page stores nothing.

## Steps

- CB0: spec the function schema (params, defaults, safeRanges, themeTokens, canvases, region) in
  `registry/functions/chat-list-rail.json` 0.2.0; capture legacy `chat-list` behaviour for parity.
- CB1: page `services/overlay-server/pages/ujwalam-chat-list/` on the `/display` feed; moderation removal;
  sanitising; idle hide; tests with recorded anonymised fixtures (no real viewer names committed).
- CB2: presets (4 styles + ★ `chat-list` parity), H and V; region claim in the guards.
- CB3: scene builder and templates (Gameplay, Lobby, Starting Soon) bind the chat role to the new page;
  "Chat and events" category in the Elements panel; Looks settings page (L3) entry.
- CB4: flag `chat-box`, control-page switch, evidence in `docs/evidence/` (side-by-side legacy capture, fixture
  run, H and V screenshots with safe-zone overlay).
- CB5: done only after one real stream with no high-severity feedback (AGENTS "Done" rule).

## Questions for the user (ask before CB1)

1. Default position on H: left column under the camera, or right side?
2. Show the chat box on the Vertical stream too, or H only (the V screen is small)?
3. Hide `!commands` from the chat box by default?
4. Emotes: text only for now, or plan a local emote cache later?
