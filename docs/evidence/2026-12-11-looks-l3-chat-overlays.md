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

## UNVERIFIED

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
