# 2026-11-29 Element library (on-stream elements the user picks and styles)

Status: design proposal, not approved. Placeholders only (`<channel>`, `<handle>`, `<platform-colour>`).
User request 2026-11-29: Meld-style "elements" with many style options per element.

## 1. What the user asked for (examples from the old setup)

1. Follower counter row: "<Twitch> N Followers · <YouTube> N Sub · <Kick> N Followers", bold outlined text, one colour per platform.
2. "Don't miss out / Subscribe for more" pill with a like icon and an animated "Subscribed" bell button.
3. "Click here to pop the confetti" sticker with an arrow.
4. "Subscribe and support for more" animated sticker with a curved arrow and sparkles.
5. The current social handles bar (platform icon + `<handle>`): "basic"; wants many styling options.

## 2. Findings: Ujwalam today

- Registry: `registry/functions/*.json` (core functions with schema/defaults/safeRanges, themeTokens, budgetCost, flashesPerSec, canvases), `registry/presets/*.json` (data, target a function version, tags), `registry/categories.json`, `registry/tags.json`. Relevant entries: `scrolling-ticker` + preset `social-ticker` (status planned, legacy source `legacy/overlays/social-ticker`), `html-layer` (planned, no behaviour), `alert-cards`, `chat-spotlight`, `credits-roll`, `camera-frame-decorator`, `hud-composite`.
- Overlay server: `services/overlay-server/` serves own pages from `pages/` (`ujwalam-counter`, `ujwalam-panel`, `ujwalam-test-broadcast`), legacy overlays through a Streamer.bot bridge feed (`bridge.mjs`), live flags at `/_ujwalam/flags.json`, counters at `/_ujwalam/counters.json`.
- Counts already reachable (D250, flag `live-counters`): `data/counters.json` reads Streamer.bot global variables with GetGlobal every 60 s (`ujwalam_twitch_followers`, `ujwalam_youtube_subscribers`, `ujwalam_kick_followers`); a user-owned Streamer.bot action keeps them current; live follow events add 1 between reads (`services/event-core/counters.mjs`). Read-only, no new API. So element 1 needs no new data path.
- Themes: `data/themes/*.json` (9 themes + `theme.schema.json`) provide tokens; `per-layer-theme-override` function exists.
- Performance problem: 85-98 overlay browser processes on recent streams (3.9 GB for 26 pages, `docs/plan/2026-11-28-release-1-0-plan.md`, `docs/plan/2026-11-29-staged-processing-speed.md`). Each element as its own browser source would make this worse. The design below uses one shared page per canvas.
- User assets in `data/stream assets/` (gitignored): about 93 PNG and 97 JPEG images, 31 MP4, 3 WebM (two green-screen social/subscribe button animations, one stinger), 4 HTML overlays (score/kill overlays with confetti, a game page), Meld session JSON exports. The Meld sessions list filters (ChromaKey, GlowStyles, DropShadow, Gradient, CornerPin, ...), which shows how the old elements were styled: glow + drop shadow + gradient on images/text, chroma-keyed green-screen videos.
- Meld Studio install (0.10.9.1 MSIX): no readable element catalogue (only a few unrelated HTML pages and WebView2 files). Meld element catalogue below is from public product knowledge, UNVERIFIED in detail; used as UX reference only, nothing copied.

## 3. Findings: comparable products (UNVERIFIED: not fetched this session; check before quoting)

| Product | Element categories | Common style options |
|---|---|---|
| StreamElements overlay editor, https://streamelements.com/overlays and https://docs.streamelements.com/overlays | alerts, labels (latest follower, counts), goals, chat box, event list, timers, rotators, custom widgets | font, size, colour, text shadow, animation in/out, theme packs |
| Streamlabs widgets, https://streamlabs.com/dashboard#/widgets and https://streamlabs.com/library | alert box, goals (follower/sub), event list, chat box, labels, tip jar, viewer count, emote wall, themes | theme presets, font, colours, layout horizontal/vertical, animations, duration |
| Own3d / Nerd or Die / Visuals by Impulse, https://www.own3d.tv , https://nerdordie.com , https://visualsbyimpulse.com | socials rotators, CTAs (follow/subscribe), webcam frames, lower thirds, starting soon / BRB / ending scenes, stingers, now playing | colour themes, icon style, rotation timing, entrance/exit animations, matching packs |
| OBS / StreamFX, https://github.com/Xaymar/obs-StreamFX | filters (shadow, blur, 3D transform) applied to any source | outline, shadow, glow, blur, transforms |
| Meld Studio, https://meldstudio.co | layer types (text, image, media, browser, overlays), effects (glow, shadow, gradient, chroma key) | per-layer effects stack, presets |

Shared pattern: element = type + content binding + style theme + motion (in/loop/out) + schedule. Style options that recur everywhere: preset theme, font family/weight/size, fill colour or gradient, outline width/colour, glow, drop shadow, background shape (none, pill, box, banner, sticker), icon style (brand colour, mono, outline, badge), layout (row, column, rotating one-at-a-time, scrolling), corner radius, padding, entrance/exit/loop animation, timing (every N minutes, show for N seconds), size and anchor.

## 4. Recommended architecture

### 4.1 One shared element renderer per canvas

- New overlay page `services/overlay-server/pages/ujwalam-elements/` loaded once as a single browser layer per canvas (`?canvas=H` and `?canvas=V`). It draws every enabled element for that canvas. Two browser sources total instead of one per element.
- Elements are plain DOM nodes built with `createElement`/`textContent` (no innerHTML), plain `<script>`, no CDN, CSS animations only, tokens as CSS variables.
- The page polls (or uses the existing bridge feed) one JSON document `/_ujwalam/elements.json?canvas=H` holding the element list, resolved styles and bound values. A change in the studio or control page is live on the next poll (target ≤ 500 ms) without reloading the page.
- Heavy media (green-screen WebM) stays a native media layer with chroma key, not a browser video, so the page stays light. The element can reference a native layer ("companion layer") that it shows/hides.
- Click-through elements ("click here to pop the confetti") cannot be clicked by viewers on a stream; the arrow sticker points at a chat command, and the confetti is fired by the existing chat/effect path. Plain-words label in the inspector says so.

### 4.2 Data model (presets are data)

- Core functions (one per element type), in `registry/functions/`: `element-text-label`, `element-counter-row`, `element-social-bar`, `element-cta-pill`, `element-sticker`, `element-goal-bar`, `element-timer`, `element-ticker` (reuse `scrolling-ticker`), `element-now-playing`, `element-lower-third`, `element-event-list`, `element-image-badge`, `element-webcam-frame` (reuse `camera-frame-decorator`). Each declares params schema, safe ranges, themeTokens, budgetCost, `flashesPerSec: 0` (stickers may sparkle; sparkle is not a flash, still measured by `fx test`).
- Shared style block (one schema, `registry/schema/element-style.schema.json`): theme link (token names or "custom"), font, weight, size, fill (solid/gradient), outline (width, colour), glow (radius, colour), shadow (x, y, blur, colour), background shape (none/pill/box/banner/sticker/tag), corner radius, padding, icon style (brand/mono/outline/badge), layout (row/column/rotate/scroll), animation in/loop/out (from a fixed list: fade, slide, pop, bounce, wipe, typewriter; loop: none, pulse, float, shimmer, wiggle), durations clamped to in < 600 ms, out < 400 ms.
- Style presets in `registry/presets/element-*.json`, tagged (motion, intensity, mood, colourUse, flashes) so "similar" and randomise work.
- Element instances (what the user adds) live in the scene/project data next to layers: `{ id, function, preset, overrides, canvases: [H,V], anchor, x, y, scale, schedule, binding }`. Instances never edit presets; "Save as my style" writes a new user preset.
- Placeholders in committed presets (`<handle>`, `<channel>`); real handles come from `data/profile.local.json` at runtime.

### 4.3 Live data bindings (no new paid APIs)

| Binding | Source | Status |
|---|---|---|
| Twitch followers, YouTube subscribers, Kick followers | `/_ujwalam/counters.json` (Streamer.bot GetGlobal, D250) | exists |
| Latest follower/sub/cheer | event-core events (from Streamer.bot) | exists; placeholder names in tests |
| Viewer count per platform | Streamer.bot (if the user's actions expose it) | needs user input |
| Stream uptime, local clock, countdown | local | new, trivial |
| Now playing (clip music, local player) | Ujwalam's own music source | partial |
| Handles | `data/profile.local.json` | exists |

Missing source = element shows its last value or hides (choice in the inspector), never an error on stream.

### 4.4 Schedule and rotation

Per element: always on, every N minutes for M seconds, on event (e.g. on follow), or manual (one click on the control page). Rotation groups show one member at a time (e.g. CTA pill and subscribe sticker take turns). The scheduler runs in the overlay server, not the page, so H and V stay in step.

### 4.5 Budget and regions

Elements that animate on schedule (CTA, stickers, on-event labels) join the shared effects budget with a claimed screen region and priority (AGENTS.md "Budget scope"). Overlap: queue or drop, never stack. Static always-on elements (counter row, social bar) claim their region permanently so effects avoid it. Live-lock blocks edits that move elements while live unless the user clicks.

### 4.6 Studio UI (plain words)

- "Elements" panel: categories on the left (Socials, Counters, Calls to action, Stickers, Labels, Goals, Timers, Tickers, Lower thirds, Chat and events, Frames, Scenes), cards with a live animated preview (the same renderer page in a small preview), "Add to H", "Add to V", "Add to both".
- Inspector: Style presets row (click to apply), then sections Text, Colours, Outline and glow, Background, Icons, Layout, Motion, Schedule, Data. Every switch says what it does. Theme link toggle: "Follow theme colours" on by default.
- "Import my images" turns an image or green-screen video from the user's assets folder into an Image badge or a Media sticker element (copy into the project's local assets, never move originals).
- Feature flag `elements`, ON by default (user requested), switchable from the control page while live.

## 5. First catalogue (22 elements)

| # | Element | Category | Function | Style presets |
|---|---|---|---|---|
| 1 | Follower counter row (user ex. 1) | Counters | element-counter-row | Bold outline brand colours; Glass pills; Minimal mono; Neon glow |
| 2 | Subscribe pill with like + bell (ex. 2) | Calls to action | element-cta-pill | Classic red pill; Dark glass; Theme accent; Bounce bell |
| 3 | "Pop the confetti" sticker with arrow (ex. 3) | Stickers | element-sticker | Comic burst; Hand-drawn arrow; Neon tag |
| 4 | "Subscribe and support" sticker with curved arrow + sparkles (ex. 4) | Stickers | element-sticker | Sparkle script; Bold block; Retro wave |
| 5 | Social handles bar (ex. 5) | Socials | element-social-bar | Brand chips; Mono line; Rotating one-at-a-time; Glass card; Vertical stack |
| 6 | Social rotator (one handle at a time, big) | Socials | element-social-bar | Slide; Flip; Typewriter |
| 7 | Single platform counter badge | Counters | element-counter-row | Badge; Ring; Plain |
| 8 | Latest follower label | Labels | element-text-label | Tag; Underline; Glow |
| 9 | Latest supporter label | Labels | element-text-label | as 8 |
| 10 | Follower goal bar | Goals | element-goal-bar | Thin line; Chunky bar; Segmented |
| 11 | Subscriber goal bar | Goals | element-goal-bar | as 10 |
| 12 | Stream uptime | Timers | element-timer | Clock chip; Minimal |
| 13 | Countdown (starting soon) | Timers | element-timer | Big centre; Corner |
| 14 | Info ticker (rotating messages) | Tickers | scrolling-ticker | Social ticker (existing); Strip; Pill |
| 15 | Now playing (clip music) | Labels | element-now-playing | Vinyl; Bar; Minimal |
| 16 | Lower third (name + title) | Lower thirds | element-lower-third | Slab; Split colour; Glass |
| 17 | Event list (last 5 events) | Chat and events | element-event-list | Stack; Fade list |
| 18 | "Follow" CTA pill | Calls to action | element-cta-pill | shares 2's presets |
| 19 | Chat command hint ("type !<command>") | Calls to action | element-text-label | Keycap; Bubble |
| 20 | Image badge (user image, logo) | Stickers | element-image-badge | Plain; Glow; Float loop |
| 21 | Webcam frame | Frames | camera-frame-decorator | Corner brackets; Glow ring; Clean |
| 22 | BRB / Starting soon / Ending card | Scenes | element-lower-third (full-card mode) | Theme card; Minimal; Neon |

## 6. Phases (agent-sized; each ends with tests + `docs/evidence/YYYY-MM-DD-*.md`)

| Phase | Work | Tests / evidence | Model |
|---|---|---|---|
| E0 | Schemas: element function shape, `element-style.schema.json`, instance schema; registry entries for the 13 functions (status planned); tags | ajv schema tests; registry lint | Sonnet |
| E1 | Shared renderer page + `/_ujwalam/elements.json`; text label, counter row, social bar; token CSS variables; safe-DOM lint; animation duration clamps | headless page test: renders N elements from fixture JSON, no innerHTML (lint), durations within limits; counter binding test with mock counters; one browser process per canvas measured | Opus (live path, overlay server) review, Sonnet build |
| E2 | Presets for the 5 user examples (≥ 3 each) + user-image import | preset schema tests; side-by-side screenshots vs the user's old look (local only, `docs/evidence/private/`) | Sonnet |
| E3 | Scheduler, rotation groups, budget/region claims, on-event triggers | unit tests with fake clock; budget overlap test (queue/drop, never stack); `fx test` flash rate ≤ 3/s | Opus |
| E4 | Studio Elements panel + inspector + live preview + Add to H/V/both; control-page toggles | QML tests headless; trace the add flow before giving the user steps | Sonnet |
| E5 | Remaining catalogue (goals, timers, lower third, event list, now playing, frames, scene cards) | per-element fixture renders | Sonnet / Haiku for preset data entry (CI-gated) |
| E6 | Migrate legacy social ticker and look copies onto the shared renderer; count browser processes on a real stream | evidence: browser process count and memory before/after; done only after one real stream with no high-severity feedback | Opus |

E1 should land together with or after the 1.0 Phase 1 look merge so both cut browser processes in the same direction.

## 7. Questions for the user

1. Is your Streamer.bot action still filling the three follower/subscriber variables? Do you also want viewer counts (only possible if Streamer.bot exposes them)?
2. Viewers cannot click a stream. Should "pop the confetti" point at a chat command (which one), or a channel-point reward?
3. Use your green-screen subscribe/social videos as-is (native media layer with chroma key), or rebuild them as Ujwalam elements that follow your theme?
4. Should elements default to following the theme colours, or to platform brand colours (the old Meld look)?
5. CTA timing default: every 10 minutes for 8 seconds, H and V both? (proposal)
