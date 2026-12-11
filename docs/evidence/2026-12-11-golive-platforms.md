# 2026-12-11 Go live: one window, platform choice, Add platform while live (D520)

Status: built and tested on loopback with a fake host. Not yet used on a real stream (UNVERIFIED live).
Branch: `golive-platforms`. Nothing went live; no platform was contacted.

## Cause of the live-stream bug (confirmed)

`app/studio/qml/Store.qml` `toggleStream()` called `hostAction("stream.start")` straight away when the YouTube
options read failed, YouTube was signed out, or no YouTube output was on. Fix: it now always emits `goLiveWanted`
(with `{ failed: true, reason }` when the options could not be read). The window opens; nothing starts before its own
Go live button. Test: `tests/studio-qml-golive.test.mjs` "Go live always opens the window ...".

Other `stream.start` callers checked:

| Caller | Path now |
| --- | --- |
| Command palette, on-air bar, YouTube button | `toggleStream`: the window |
| Outputs panel / Settings switch while live | `outputs/toggle`: one sink joins or leaves (join card first) |
| Stream recovery, launcher restart | direct: bring back a stream already on air |
| Twitch bandwidth test | direct: its own click and test sink |
| Web control page Start (`ui/js/app.js`) | its own Go live list (same switches), then Go live |

## What changed

- One shared switch: `outputs[].enabled` (off air) and the host sink state (live), written only through
  `POST /ui/api/outputs/toggle`. The Go live window, the "Where you go live" panel and Settings > Stream
  ("Go live here" on each row) all use `Store.setPlatformOn`. Settings Save keeps a saved output's `enabled`.
- Go live window: a Platforms part with a shared title, one row per platform (switch, reason, Fix, Details: title,
  category, quality, Instagram key), and an "Add a custom server" form (RTMP/RTMPS; server and key go to Windows
  Credential Manager only). The YouTube part is greyed with the reason when its options cannot be read.
- Live: the panel's + is "Add platform"; picking one opens the join card (title, category, quality, and the Instagram
  per-stream key field). "Go live on this one" joins only that platform; Close leaves it off. Switching one off stops
  only that one.
- Quality: sizes inside `data/platforms` limits only; bitrate kept under the platform's maximum; identical qualities
  share one encoder; when the encoder room is known, a choice that does not fit is said in words with the nearest
  shared quality (`qualityFit`). The host's own NVENC refusal at start is not yet fed back into the window.
- Not settable here, greyed with the reason: Kick title and category (Streamer.bot only reads). Twitch title and
  category: Ujwalam's Twitch connection is read-only. Setting them needs the Twitch scope `channel:manage:broadcast`
  and a new sign-in; not in this branch (user decides).

## Tests (2026-12-11, loopback, fake host)

```
node --test tests/golive-platforms.test.mjs tests/studio-ui-stream-settings.test.mjs tests/golive-routes.test.mjs
ℹ pass 65  ℹ fail 0
node --test tests/facebook-instagram-live.test.mjs tests/r1-phase3-fb-ig-outputs.test.mjs tests/stream-setup*.test.mjs
ℹ pass 45  ℹ fail 0
node --test tests/studio-qml-golive.test.mjs           (headless, UJWALAM_HEADLESS=1)
ℹ pass 12  ℹ fail 0
node --test --test-name-pattern="Add platform lists" tests/studio-qml-outputs-cards.test.mjs
ℹ pass 1   ℹ fail 0
```

`tests/golive-platforms.test.mjs` covers: abilities and reasons; quality choices within limits; another output's fault
does not grey this one; rung sharing and the "graphics card has room for N" text; the off-air switch and the next
window's ticks; Settings Save keeps the switch; live leave/join touches only that sink (others stay live); per-platform
title over the shared one, Kick refused in words; custom server key only in the credential store (not in any file in
the data folder, not in a log line, not in an answer); a bad address refused and nothing stored.

## Review fixes (2026-12-11)

A custom server added while live is saved switched off (a saved
  setup is applied live, D387; it joins only through the join card or `outputs/toggle`). The custom, quality and details
  writes run one at a time and read the setup inside the lock (two parallel adds get two ids; neither deletes the
  other's Credential Manager entries). The quality route takes only `id`, `output` and an integer `bitrateKbps`. A
  server address path allows plain URL characters only. No probe action carries a stream key. A second "Go live on
  this one" click while a join is on its way is ignored. A stopped or failed Instagram output takes a new key while the
  rest is live; the host reads the key by `keyRef` at every connect (`outputs.cpp`, stream-key connect info), so the
  rejoin uses the new key. The web control page's Start stream now opens a Go live list with the same switches and a
  Go live button (no per-platform details there); Stop stays one click.

```
node --test tests/golive-platforms.test.mjs tests/facebook-instagram-live.test.mjs
ℹ pass 32  ℹ fail 0
node --test tests/studio-ui-golive-list.test.mjs tests/studio-ui-nudge.test.mjs tests/studio-ui-server.test.mjs
ℹ pass 45  ℹ fail 0
```

New tests: custom added while live is saved off and nothing joins; two parallel adds keep two ids and both keys;
quality route params; server path characters; Instagram paste refused while its sink runs, accepted when stopped or
failed with the new key stored; the control page's list (opens first, switch posts `outputs/toggle`, Go live starts,
Cancel sends nothing, an unreadable list still opens and allows Go live).

Screenshots (headless, placeholder names, local only): `C:\AI\Claude\_data\Ujwalam\scratch\golive-shots\`.

## UNVERIFIED / limits

- Not used on a real stream yet. A real test stream is the user's call ("start stream test").
- A custom server added while live joins from the next Go live (the host plan is fixed at the start).
- A quality change for a platform joining live applies from the next Go live.
- The NVENC room is not probed from the window; the host still probes and refuses at start as before
  (`noteHostRefusal` exists but is not wired).
- YouTube category is offered only in "Set up a new stream".
