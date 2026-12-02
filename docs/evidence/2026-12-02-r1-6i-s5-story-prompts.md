# Phase 6i S5 — drawn-on reply prompts on reel stories (D475), 2026-12-02

User, 2026-12-02: "Share posts also as stories and add interactions to stories."

## Finding

Meta's IG User Media reference: publishing stickers (link, poll, location) is not supported through the API; mentions
without a sticker are (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media,
checked 2026-12-02). So real poll or question stickers cannot be added by Ujwalam. Story replies arrive as direct
messages.

## Change

- `data/posting/stories.json` `prompts`: five short reply prompts (agent defaults, tunable), `noRepeatLast` 2, `seed` 7.
- `services/posting/stories.mjs`: `createPromptPicker()` (the project's seeded pool, `createPool` + `mulberry32`), the reel
  teaser text is `teaserText` plus one prompt on a second line. `loadStoriesConfig` refuses bad prompt data (not strings,
  empty, over 60 characters). No prompts in the data: the teaser shows only `teaserText`, as before.
- Stories still wait for the user's "Allow automatic stories" click (D472); nothing changes there.

## Evidence

`UJWALAM_HEADLESS=1 node --test tests/posting-stories.test.mjs`: tests 26, pass 26, fail 0 (three new: rotation with no
repeat of the last 2 and the same order for the same seed; no prompts gives null; bad data refused).

Real render (dev laptop ffmpeg, LGPL build, `libopenh264`): `renderTeaser` with text `"New reel\nWould you clutch this?"`
returned ok; a frame at 1 s shows both lines in Barlow Bold in the boxed area near the top, inside the 9:16 frame.
Frame kept locally (`C:\AI\Claude\_data\Ujwalam\scratch\s5\frame.png`, test pattern only).

UNVERIFIED: a real story post with the prompt (needs the user's "Allow automatic stories" click), and whether replies
reach the app's direct-message reply flow.
