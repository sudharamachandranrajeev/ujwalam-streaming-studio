# Facebook and Instagram: integration and chat (plan, 2026-12-05)

Requested by the user during the stream test on 2026-12-05. For the next build (after 1.0.7). Nothing starts while live.

## 1. Facebook integration (user: "build fb integration for next build")

- Found in the test: Facebook never started, because no key and no server were saved
  (`Ujwalam/stream/facebook`, `Ujwalam/stream/facebook-server` not set). The user streams on Facebook.
- Sign in with Meta from Settings > Connections. Ujwalam then gets the stream key and server itself, like the YouTube sign-in,
  so the user never pastes a key. Token in Windows Credential Manager only.
  UNVERIFIED: which Meta permissions and app review this needs. Check before building, and ask the user before creating any Meta app.
- Until sign-in exists, or if the user does not sign in: the card says "Facebook: paste a persistent stream key"
  (Live Producer > Use a persistent stream key).
- Facebook and Instagram start with Go live when their "Go live here" switch is on. They already work this way; keep it.
- Instagram: if its key changes for each live (UNVERIFIED), the card says so plainly ("Instagram needs a new key for each live:
  paste it") instead of a bare Problem. Check from the 2026-12-05 host log and platform result whether today's Instagram send worked.

## 2. Bugs from the test

- The Facebook card shows "1920p" (the width). It must show the height: "1080p". Check every card's quality text.
- A sink with no key shows "stopped with an error". It must say "No stream key saved. Paste it in Settings > Connections."
- The preset checks (D486) should have flagged the missing Facebook key before Go live. Find out why they did not
  (preset not loaded, or the check skips switched-off sinks), and fix it.

## 3. Instagram and Facebook chat, read aloud by Speaker.bot (user: "speaker bot has function for this")

- Goal: chat from Instagram and Facebook is announced (read aloud) like YouTube, Twitch and Kick chat.
- The user says Speaker.bot can do this. UNVERIFIED: which Speaker.bot feature, and whether it needs Streamer.bot or its own
  connection to Meta. Check Speaker.bot's docs and the user's setup (read-only) first.
- Ujwalam's part: also bring Instagram and Facebook chat into Ujwalam's chat bus (chat overlay, chat effects, camera pops,
  after-stream feedback from normal chat). Read-only, like the Streamer.bot connection. Never post to chat.
- Check for clashes: one chat message must not be announced twice (Speaker.bot plus any Ujwalam alert), and the same
  audio device and hotkey rules as for the other bots apply.

## Order

1. Bugs (section 2). Small, ship first.
2. Instagram and Facebook chat and announcing (section 3). Find out what Speaker.bot already does, then do only what is missing.
3. Meta sign-in (section 1), after the permission check.
