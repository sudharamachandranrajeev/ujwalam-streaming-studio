# Chat layer themes (D535, 2026-12-14)

The user asked (2026-12-14): "chat layer needs to be in stream. with customisation. take inspiration from chat layers
across streaming softwares and research and find most creative and uniquely animated overlays implement that as
selectable theme for the chat layer". On a studio screenshot they marked where it goes and wrote "need it as a layer".

This file holds the research (every fact with its source and the date it was seen), the 8 styles picked, and how each
is built. Decision: D535 in `docs/plan/2026-10-29-v1-decisions.md`.

## What other tools offer (seen 2026-12-14)

| Tool | What its chat overlay does | Source |
|---|---|---|
| Streamlabs chat box | Theme pick, font size, hide messages after N seconds, hide bot names and commands, colours, custom CSS | https://streamlabs.com/content-hub/post/chatbox-widget-setup |
| Kudos (chat widgets) | Many themed animated chat widgets: Neon Chat (glowing outline, neon colours), Glass Chat (frosted panel), Messenger Chat (speech bubbles), Kawaii horizontal chat (cute bubbles), Retro Lofi chat (cards) | https://help.kudos.tv/article/581-neon-chat, https://help.kudos.tv/article/658-glass-chat-widget, https://help.kudos.tv/article/583-messenger-chat, https://help.kudos.tv/article/642-horizontal-cute-kawaii-chat-widget, https://help.kudos.tv/article/455-retro-lofi-chat |
| jChat (open source) | Plain Twitch chat for OBS: fade and slide in, badges, size and outline options set in the URL | https://github.com/giambaJ/jChat |
| ChatIS v2 (open source) | Multi-style chat overlay with shadow, size and animation options set in the URL | https://github.com/IS2511/ChatIS-v2 |
| showmy.chat (open source) | Chat overlay themes as plain CSS files, one per look, picked by name | https://www.github.com/BenDMyers/showmy.chat |
| compact-chat-overlay | A builder page: theme, size, fade time, then a URL for a browser source | https://detekoi.github.io/compact-chat-overlay/chat-scene-creator.html |
| OBS community CSS | Custom CSS on a browser source makes the Twitch popout chat transparent; "Simply Planks" restyles each line as a wooden plank | https://obsproject.com/forum/threads/make-twitch-chat-window-transparent.133878/, https://obsproject.com/forum/threads/twitch-chat-style-css-simply-planks.183484/ |
| Kick | No first-party overlay; streamers use a third-party chat widget URL in a browser source | https://stream-rise.com/blog/how-to-get-kick-chat-on-obs, https://docs.kickbot.com/dashboard/widgets/chat |
| Meld Studio | No documented chat overlay widget found in its blog listing; a "Multi-Chat" feature is NOT VERIFIED | https://meldstudio.co/blog/author/meld/page/3 |

Safety rules used for the animated styles:

- Flashes: no more than 3 general flashes in any one second (WCAG 2.3.1). The neon flicker keeps to 2 dips, at most one
  flicker a second. https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold.html
- Contrast: text 4.5:1 against its background (WCAG 1.4.3); every style puts text on a plate or an outline.
  https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html

## Common options (the basis for ours)

Most tools let the streamer set: the theme, how many messages show, how long a message stays, the font size, hide bot
names, hide "!" commands, show or hide badges. Streamlabs and compact-chat-overlay match this list (sources above).
Ours: style, most messages (1-12), how long they stay (0 = until pushed out, as the old page), text size (14-40 px),
width (40-100 % of the layer), left or right side, platform tag on or off (YT / TW / KICK as text), highlight hosts,
mods, VIPs and members, hide "!" commands, and a list of bot names to hide.

Not offered, and why: a first-time chatter highlight and removing deleted messages need data the event feed does not
carry (no first-time flag, no delete, timeout or ban events; see D522 "Open"). Custom CSS is not offered (safe DOM and
tokens only, AGENTS.md).

## The 8 styles

Every style is a registry preset `chat-list-<style>` of the function `chat-list-rail` (presets are data). Colours come
only from the theme tokens, so a theme pack recolours every style. Entrances stay under 600 ms and exits under 400 ms.

| Style | What it does | Inspired by |
|---|---|---|
| Classic rail | The old chat list: outlined lines slide in from the left and fade out (the default, legacy parity) | the legacy page; jChat (above) |
| Neon flicker | A glowing tube outline that flickers on like a neon sign; at most one flicker a second, else a soft fade | Kudos Neon Chat |
| Glass drift | Frosted glass pills rise in and come into focus from a soft blur | Kudos Glass Chat |
| Terminal typewriter | A console line: a > prompt, then the message types itself out with a caret | own design; theme-as-CSS idea from showmy.chat |
| Comic pop | Speech bubbles with a tail and halftone dots pop in with a small bounce | Kudos Messenger Chat and Kawaii chat |
| Tactical HUD | Corner brackets snap in, then the message wipes across like a radio readout (fits the Mission theme) | own design; theme-as-CSS idea from showmy.chat |
| Card stack | Each message flips down onto a deck; older cards tuck in smaller behind it | loosely Kudos Retro Lofi chat (cards) |
| Hologram scan | A cyan hologram line: a scan bar sweeps down once as the message appears, faint scanlines stay | own design; theme-as-CSS idea from showmy.chat |

## Where the layer starts

From the user's marks (2026-12-14): H lower-left above the bottom ticker; V bottom-left above the ticker. The layer is a
normal layer: the user moves and resizes it. Values and the conflicts found: D535.
