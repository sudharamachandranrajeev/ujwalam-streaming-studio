# 2026-11-29 Release 1.0 phase 6f: element library E0 + E1

Branch `feat/r1-elements` (from `codex/reel-mix-long-video`). Design `docs/plan/2026-11-29-element-library.md`,
decisions D463. Placeholders only; handles come from the local profile at render time.

## What was built

| Part | Files |
|---|---|
| E0 schemas | `registry/schema/element-style.schema.json` (flat style block, tokens only, enter ≤ 550 ms, exit ≤ 350 ms, loops ≥ 1500 ms), `registry/schema/element-instance.schema.json` |
| E0 registry | 13 functions `registry/functions/element-*.json` (counter-row, social-bar, text-label in progress; 10 planned) |
| E1 presets | 12 presets `registry/presets/element-*.json`: counter row 4 (bold outline platform colours = user example 1, glass pills, minimal mono, neon glow), social bar 5 (brand chips, mono line, one at a time, glass card, vertical stack), text label 3 (keycap, bubble, glow) |
| E1 model | `services/elements/index.mjs`: catalogue, params merge → clamp → check, instance store (`<data>/elements/instances.json`), profile handles, page document, project layer helper |
| E1 route | `/_ujwalam/elements.json?canvas=h\|v` in `services/overlay-server/static.mjs` + `index.mjs` (`elementsJsonFn`), wired in `app/host/overlay/child.mjs` |
| E1 page | `services/overlay-server/pages/ujwalam-elements/` (one browser layer per canvas, polls every 500 ms) |
| E1 studio action | `services/studio-ui/elements-routes.mjs` (GET list, POST add / remove / enable), wired in `services/studio-ui/server.mjs`; the first add puts "Elements H" / "Elements V" into the active scene (not while live) |
| Flag | `elements`, on by default (onBy D463) |

## Tests

Command: `node --test tests/elements.test.mjs` → 21 pass, 0 fail.
Related: `node --test tests/test-broadcast.test.mjs tests/event-core-counters.test.mjs tests/flags.test.mjs tests/registry-validate.test.mjs` → 33 pass, 0 fail.
`node tools/registry-validate.mjs` → OK. `npm run lint` → 0 findings after an LF fix. `private-scan scan-worktree` → clean.

Covered: registry validity; style schema timing limits and no colour values; ≥ 3 presets per E1 function, each
checked by ajv and the runtime checker; no handles in presets; instance schema (ajv) vs runtime check on 7 bad cases;
clamps (enter 5000 → 550, exit 2000 → 350, loop 10 → 1500); counter binding with missing platform, flag off, no read and
junk values (all → "count not available"); flag off / other canvas / disabled / broken params; profile handles with
placeholders; page (vm + fake DOM): range parity with the schema, text as text (hostile label stays text), token
variables, in-place count update with one pulse, exit timing removal, rotate one at a time with timer stop, polling with
a failed read kept; page source rules (no innerHTML, no CDN, no module, no colour literals, keyframes move only);
overlay route per canvas with the flags read live; project layers valid and not repeated; studio routes.

## Not done / UNVERIFIED

- Headless browser render: not run (a clip job was running, so heavy work was not allowed). The page logic is tested
  in a vm with a fake DOM only; CSS look (outline, glow, shapes) in the libobs browser source is UNVERIFIED.
- One browser process per canvas: by design (two layers), not measured on a running studio.
- The user's Streamer.bot action still filling the counter globals: UNVERIFIED (D463). Flag `live-counters` is off by
  default, so counts read "count not available" until it is switched on.
- Default positions (`DEFAULT_PLACEMENT`) are proposals, UNVERIFIED on a real layout; the studio panel (E4) moves them.
- The add route's layer step (host `layers.addFromProject`) is not exercised against a real host here.
