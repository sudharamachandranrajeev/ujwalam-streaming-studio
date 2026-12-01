# High performance mode rework (D471, HP1-HP6), 2026-12-01

Plan: `docs/plan/2026-11-30-storage-and-socials-plan.md` "High performance mode rework". Decision: D471.
Machine: the development laptop, headless studio (`UJWALAM_HEADLESS=1`, offscreen software render), fake host, each run
in its own temp data folder. Off air (`node tools/live-check.mjs`: off air) before every build and test run.

## Commands

```
npm run build:studio
node --test tests/studio-qml-performance-mode.test.mjs   # UJWALAM_HP_REPORT=<file> writes the numbers below
npm run lint
```

"Before" = the commit before this work (924e7b43) plus only the probe's `itemCount` line, same test file. Reads per
switch were not counted before (no counter); the static count from the plan is about 1,900 bound colour and size reads.

## Scenario: start, Settings open, 5 switches there and back, mock recording start and stop

| Run | Items before | Items after | Longest switch before | Longest switch after | GUI blocks > 50 ms before / after | > 250 ms |
|---|---|---|---|---|---|---|
| start full, no switches | 7621 | 7071 | - | - | 3 / 3 | 0 / 0 |
| start full, 10 switches | 7561 | 7007 | 86 ms | 60 ms | 13 / 8 | 0 / 0 |
| start High performance, no switches | 7621 | 6901 | - | - | 3 / 2 | 0 / 0 |
| start High performance, 10 switches | 7561 | 6847 | 136 ms | 70 ms | 11 / 7 | 0 / 0 |

Before, High performance made exactly as many items as full (7621 = 7621); now it makes 170 fewer (6901 vs 7071).

After, reads per switch (switch run minus the same timeline without switches, divided by 10):

| Start | Theme.c | sp | ty | family | map rebuilds | fx signals (on air) |
|---|---|---|---|---|---|---|
| full | 13.1 | -3.4 | -3.7 | -2.7 | 0 | 2 without switches (live start and stop) |
| High performance | 13.1 | -2.5 | -3.7 | -2.7 | 0 | 0 without switches (already plain) |

(Negative: run-to-run noise from status polls; the point is that a switch no longer re-reads every colour and size.)

## Every theme pack, all three modes

Per pack: High performance on, switch to the pack, reduced, full. At each effects switch the headless studio compares its
cached maps with a fresh build. All 12 packs: `stale: []` (PASS). Theme switch time (lag monitor, `probe theme:<id>`):
15-47 ms (budget in the plan: under 200 ms; PASS headless).

## Results

| Step | Done when | Result |
|---|---|---|
| HP1 | a log line per toggle; probe output | PASS: 10 `theme: effects` lines per 10 switches in the studio log; probe has `themeReads`, `itemCount`, `lag` |
| HP2 | no `Theme.c/sp/ty` re-evaluation on a toggle; toggle block < 50 ms on Settings | PASS for re-evaluation (13 colour reads per switch, from Loaders); toggle 60-70 ms headless: over 50 ms (software render; the remaining cost is making and removing shadow rectangles). UNVERIFIED on the GPU window |
| HP3 | theme switch block < 200 ms | PASS headless (15-47 ms) |
| HP4 | lower item count in plain on a fixed page | PASS: 6901 vs 7071 |
| HP5 | studio CPU and GUI-block count lower with the mode on than off | GUI blocks > 50 ms: 2 vs 3 (no switches), 7 vs 8 (switches). Studio CPU not measured (UNVERIFIED). Preview refresh not changed (host render, out of scope) |
| HP6 | fixed headless scenario in both modes; performance <= full | PASS on counts (items, fx signals, blocks > 250 ms) |

## Related tests run

`tests/studio-qml-themes`, `-settings`, `-controls`, `-gui-load`, `-lazy`, `-r1-phase3`, `-golive`, `-elements`:
see the report of this session (results listed there). Lint: 0 findings.

## UNVERIFIED

- Times on the real window with the GPU, and studio CPU with the mode on vs off, on the user's laptop.
- Whether the logged GUI blocks of 2026-11-28/29 were caused by the switch (the new log lines will show it next time).
