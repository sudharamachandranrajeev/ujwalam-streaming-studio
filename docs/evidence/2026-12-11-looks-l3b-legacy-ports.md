# Looks L3b: repo ports of the chat storm, chat charge and alert box pages (D517)

Date: 2026-12-11. Branch `looks-l3b` (from 14c5398a). Status: tests PASS; flash parity on the host PASS (H and V);
alert box on-screen parity UNVERIFIED (see the end).

## What changed

- `services/overlay-server/pages/ujwalam-chat-storm/` (`storm.js`), `ujwalam-chat-charge/` (`charge.js`) and
  `ujwalam-alert-box/` (`alerts.js`): repo ports of the legacy pages, plain `<script>`, safe DOM, theme tokens.
- Each port reads `/_ujwalam/looks.json?page=storm|charge|alerts`. It reads at most once per play, keeps an answer
  for 2 s, and uses it from the next play. It keeps the address and shipped values when the server is unreachable.
- Each port clamps the values a guard or the flash rule needs. Flash, opacity, rim and width can only go calmer than
  shipped. Cooldowns never go shorter. A saved `?duration=` is honoured up to the shipped length; a longer one is held,
  because the effect guard books the region for the shipped length. When an address value is held, the page logs it
  once per load (`console.info`).
- The endpoint accepts exactly one key, `page`, with one of three values; anything else gets a 404. A broken store
  answers `{page, options:{}}`. Answers are cached per page by the looks object (mtime+size of settings.json).
- Alert box: one imported graphic each for follow, sub and raid. It is served only as
  `/_ujwalam/element-images/<file>`, and only if the file exists. The viewer name is set with `textContent`, capped
  at 22 characters, under or beside the graphic. Alerts with no graphic keep the legacy card.
- Settings > Overlay and alert looks: a new card "ALERT GRAPHICS FROM YOUR IMPORTS" with one toggle per kind, and
  "Use, name under", "Use, name beside" and "No graphic" buttons. The route accepts only `alert-follow`, `alert-sub`
  and `alert-raid`, and only a library item id.
- Old addresses: `/overlays/chat-storm/`, `/overlays/chat-charge/` and `/overlays/alert-box/` (also `index.html`)
  answer 302 to the port, with the query re-encoded as plain ASCII. The `lk=` redirect is removed.
- The host's `overlayUrls` maps saved scene layers on those pages to the ports. It uses the `ported` map in
  `data/overlays/feed-scopes.json` (v3). Each port keeps its legacy page's feed scope and guarded effect.
- Templates (`scene-default-h/v`), `fx-test.json`, the look settings and the scene builder's alert match now name
  the ports. Packaging: the pages ship inside `services/overlay-server` (already in `REPO_DIRS`).
  `tests/package-alpha.test.mjs` asserts this.

## Tests

```
node --test tests/looks-l3b-ports.test.mjs tests/looks-chat-overlays.test.mjs tests/overlay-server.test.mjs
ℹ pass 54
ℹ fail 0
```

`tests/looks-l3b-ports.test.mjs` runs the pages in a vm with a fake window. It covers:

- the shipped values;
- hostile address and look values being clamped;
- the look applying at the next play, with one read per play and the 2 s cache;
- offline fallback, and an answer for another page being ignored;
- alert graphic URL safety, the name cap and text-only names;
- alert hold, count, kinds and graphic from the next alert;
- static rules: SPDX, no innerHTML, CDN or eval, and alert entrance 520 ms (< 600) and exit 360 ms (< 400).

`tests/looks-chat-overlays.test.mjs` covers:

- the endpoint, read again after a save;
- strict page validation;
- the broken-store fallback;
- the graphic served only when its file exists, with traversal names dropped;
- the redirect for each old page and suffix, with an ASCII-only Location header;
- the route's alert graphic pick and clear, and the refused kinds, places and keys.

The other tests:

- `tests/overlay-server.test.mjs`: the legacy-served-unchanged test now expects a 302 for the three ported folders.
  The feed-scope test checks that each port keeps its legacy scope and effect.
- Tests touching scene-default, fx-test, feed-scopes, overlayUrls, the look settings, static.mjs and the build
  rules: 34 files, 521 pass, 0 fail, 3 skipped.
- `UJWALAM_HEADLESS=1 node --test --test-name-pattern="Overlay and alert looks" tests/studio-qml-settings.test.mjs`
  (after `npm run build:studio`): 2 pass. It picks a graphic for raid (beside), picks then clears sub, and the
  refused gift kind returns false.
- `node --test --test-name-pattern="L3b" tests/package-alpha.test.mjs`: 1 pass.
- `node tools/lint.mjs`: 0 findings. Both commits passed the commit hook (`ci: 9/9`).

## Flash parity, measured like fx test (host render, libobs + obs-browser)

`node tools/live-check.mjs` reported `live-check: off air` (studio not open). The command was:

`UJWALAM_HEADLESS=1 node tools/fx-test.mjs --effect <storm|charge> --host --canvas <h|v> --json [--query ...]`

The legacy column is the recorded legacy-page measurement in `data/effects/flash-measurements.json` (2026-11-05,
same tool, same queries). The port was not written with `--write`, so the legacy record stays.

| effect, canvas, query | legacy flashes/s, transitions, general/red peak, drawn | port (2026-12-11) |
|---|---|---|
| storm h, color=roar | 1, 2, 1/0, 0.417 | 1, 2, 1/0, 0.372, PASS |
| storm v, color=roar | 0, 0, 0/0, 0.248 | 0, 0, 0/0, 0.254, PASS |
| storm h, color=red | (none recorded) | 0, 0, 0/0, 1.0, PASS |
| charge h | 0, 0, 0/0, 0.0047 | 0, 0, 0/0, 0.0042, PASS |
| charge v | 0, 0, 0/0, 0.0136 | 0, 0, 0/0, 0.0043, PASS |

Results:

- Flash rate, transitions and peaks match on every row.
- "drawn" differs a little. It depends on the random bolt and variant that each run picks.

## UNVERIFIED

- Side-by-side legacy against port in the same run. The old URL now redirects to the port, so a legacy capture
  needs the legacy page served raw. The legacy column above is the earlier recorded run. To compare in one run,
  serve `legacy/` with a plain static server and render its `overlays/chat-storm/index.html` with fx test's
  `--video` mode.
- Alert box on-screen geometry and timing on H and V. Timings come from the CSS (520 ms in, 360 ms out, unchanged),
  and the vm test checks the DOM. No host capture of an alert card was made. fx test has no alert entry. A
  capture needs a host scene with a browser layer on `ujwalam-alert-box/index.html?demo=1`, and the same layer on
  the legacy `alert-box/index.html?demo=1` served raw. Neither scene was built here.
- Behaviour on a real stream. A live feature is done only after one real stream with no high-severity feedback.

## Known parity differences from legacy (after the L3b review)

Every remaining difference, on purpose:

- Storm and charge: `flash`, `opacity`, `rim` and `width` are capped at the shipped value (flash rule). Legacy
  took any value.
- Storm and charge: `cooldown` never goes below the shipped 250 ms (storm) or 900 ms (charge). Legacy took any value.
- Storm and charge: `duration` is capped at the shipped 750 ms (storm) or 620 ms (charge), floor 50 ms. Legacy took
  any value. The guard books the shipped length (`data/effects/guards.json` `durationMs`).
- Storm: the length multipliers (`blood`, `claw`, `ghost`, `roar`, `horde`, `party`) stay between the shipped
  value and 3, so the long kinds never play faster (flash rule). The counts `bolts` 1-3, `drips` 1-14,
  `claws` 1-5, `zombies` 0-45 and `confetti` 0-200 cap the shipped strength. `freeze` stays in -1..1.
- Charge: a `band` wider than the guard's edge strip is held to it. The strip is 220 px H and 260 px V, read from
  `data/effects/guards.json` `regions.edge.bandPx` and sent in the looks answer (`limits.band`). The shipped
  default (`band=0`) is the same as legacy.
- Charge: an unknown `variants` name draws as crackle, as in legacy (its last branch). An empty list is crackle only.
- Storm and charge: the look from Settings is read at play time (`/_ujwalam/looks.json`), not from the address.
- Alert box: `hold` and `max` have no limits, as in legacy (any finite number; not a number keeps 7000 and 3).
  Graphic alerts cap the viewer name at 22 characters. Alerts with no graphic show the legacy card, name uncut.
- Storm: the fallback colours are only used when `tokens.css` does not load. They are the same values as the tokens
  (checked 2026-12-11).

## Flash records

The legacy records `storm` and `charge` in `data/effects/flash-measurements.json` are kept. The port runs above
are added by hand as new records `storm-port` and `charge-port` (h and v), dated 2026-12-11, with the command in a
`note`. `--write` would replace the legacy record, so it was not used.

## Review fixes (L3b independent review, 0 HIGH, 2 MED, 6 LOW)

- MED 1: `duration` honoured up to the shipped length; alert `hold`/`max` limits removed; clamped address values
  logged once per load; every remaining difference listed above.
- MED 2: charge `band` held to the guard edge strip from `guards.json` (`bandPx`), not hardcoded in the server.
- LOW 3: the literal `\n` comment in `static.mjs` fixed.
- LOW 4: the legacy folder matches without case in the static redirect and the host remap (tested).
- LOW 5: the host remap also takes `<folder>`, `<folder>/` and a `?query` on the rel (tested; other files in the
  folder are not remapped).
- LOW 6: storm fallback palette kept; same values as the tokens, said in a comment.
- LOW 7: charge `variants` fallback matches legacy (unknown names draw as crackle).

Tests after the fixes: live-check `off air`; `npm run build:studio` built; the 37 test files that touch the
changed code and data: 660 pass, 0 fail, 1 skipped; the QML Overlay and alert looks tests: 2 pass; lint 0 findings.

## Note for review

- `ujwalam-alert-box` was added to the `display` feed scope in `data/overlays/feed-scopes.json`. This is the same
  page under its new folder, not a wider scope. The file says "Widen only with the user's yes", so it is flagged
  here. The coordinator confirmed on 2026-12-11: keep it, and keep the legacy keys in `feed-scopes.json` too.
