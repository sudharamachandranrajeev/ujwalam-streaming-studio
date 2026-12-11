# Looks L3 (D517): Chat effect looks and Overlay and alert looks

Date: 2026-12-11. Branch: `looks-l3` (from `codex/reel-mix-long-video` 6221af8b). Not merged.

## What was built

- Settings > Looks > **Chat effect looks**: the 6 Chat Spotlight styles, the 8 chat storms plus one shared storm item, and
  Chat Charge with its 4 parts. Each item has controls from its data and a Reset. The spotlight, storm and charge groups
  each offer "Use the on/off switches", "Always this one" and "Random from the ticked".
- Settings > Looks > **Overlay and alert looks**: the 13 element types, each with its styles and the same three choices.
  Imported banners and graphics from the L0 library can be picked per type. The live words go under or beside the
  graphic. The viewer alerts have hold time, how many at once, and which kinds show.
- "Customise look" buttons: Settings > Chat & bots (Chat Spotlight card) and the Elements panel.
- The effects read the store where they run:
  - Chat Spotlight runtime: style choice, timing, keyword and hold bar on the next card.
  - Elements page: style choice, values and graphic on the next poll.
  - Legacy storm, charge and alert pages: one redirect on the page address that adds the options.
  - A failing read falls back to the shipped values.
- Previews: a new `host-page` kind, rendered only on a click, off air, with the engine free.
- Data: `data/look-settings/chat-looks.json` and `overlay-looks.json`. Both ship and are asserted in `tests/package-alpha.test.mjs`.
- Limits:
  - Storm flash and charge strength only go calmer than shipped.
  - Spotlight entrance is at most 580 ms, exit at most 360 ms.
  - Colours are named choices only.
  - Routes refuse unknown keys, pages and ids, and any path input.

## Commands and results

```
node tools/live-check.mjs
live-check: off air

node --test tests/looks-chat-overlays.test.mjs
ℹ pass 10  ℹ fail 0

node --test tests/chat-spotlight.test.mjs tests/chat-spotlight-routes.test.mjs tests/elements.test.mjs tests/elements-scheduler.test.mjs tests/looks-*.test.mjs tests/element-flash-static.test.mjs
ℹ pass 145  ℹ fail 0

node --test tests/package-alpha.test.mjs
ℹ pass 20  ℹ fail 0  ℹ skipped 3

npm run lint
lint: 0 finding(s)

npm run build:studio
built out/studio/build/ujwalam-studio.exe

UJWALAM_HEADLESS=1 node --test --test-name-pattern="looks|Settings button" tests/studio-qml-settings.test.mjs
ℹ pass 9  ℹ fail 0  (includes the two new page tests)

commit hook quick CI: 9/9 passed (both commits)
```

## Review fixes (independent review: 0 HIGH, 1 MED, 6 LOW)

- **MED 1:** the legacy-page redirect now always writes every number of the shared storm item and of the charge:
  flash, strength, edge, thickness and rest. Each value is held to its calmer-only limit, and any value the address
  brings is replaced. For example, `flash=1&cooldown=0&flash=0.9` becomes the single shipped flash and the shipped rest.
- **LOW 2:** the server checks each wanted option against the address itself, not only `lk`. A forged `lk` with
  `flash=1` is redirected. An address that already matches is served at once, so there is no loop.
- **LOW 3:** a fixed spotlight style clicked on the control page wins over the stored look choice. This is recorded
  under D517 in docs/plan/2026-10-29-v1-decisions.md.
- **LOW 4:** the elements looks cache uses a cheap signature (instances JSON and image names), not object identity.
  The random-style hash is memoised per element and choice. A test checks that two fresh objects give one build.
- **LOW 5:** `importImage` already reuses a copy by content hash. A test checks that two clicks leave one file.
- **LOW 6:** the graphic now sits inside `.box`, so it gets the same entrance and exit motion as the words.
- **LOW 7:** a test checks that no alert kind ticked gives `types=none`, and that one kind gives only that kind.

```
node --test tests/looks-chat-overlays.test.mjs tests/chat-spotlight*.test.mjs tests/elements*.test.mjs tests/looks-*.test.mjs
ℹ pass 146  ℹ fail 0
node tools/live-check.mjs        -> live-check: off air
npm run build:studio             -> built out/studio/build/ujwalam-studio.exe
node --test tests/package-alpha.test.mjs  -> ℹ pass 22  ℹ fail 0
UJWALAM_HEADLESS=1 node --test --test-name-pattern="looks|Settings button" tests/studio-qml-settings.test.mjs  -> ℹ pass 9  ℹ fail 0
```

## UNVERIFIED

- Each picture can still change the box size when it loads: it is capped at 240 px high and 640 px wide, with no fixed size.

- **Legacy pages:** storm, charge and alerts take a change at their next page load, not at the next play. The host has
  no browser-source refresh method, and the legacy pages read their options only once. While live, a change shows only
  after that layer reloads.
- **Previews not rendered:** no `host-page` preview was rendered on a real host. The tests stub the queue, and the QML
  tests count the engine as busy. The spotlight `preview=` loop mode and the storm `test=1` / alert `demo=1` loops are
  also not checked in a real render.
- **Element styles have no rendered preview.** Their cards say each element shows live in the Elements panel preview.
- **Graphics untested in a browser:** the graphic beside or under the words was not checked in a real browser. There is
  no flash-rate or timing capture of it.
- **Not used live:** no real stream used these changes.
