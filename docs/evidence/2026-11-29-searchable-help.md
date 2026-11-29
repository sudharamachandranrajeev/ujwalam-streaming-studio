# Searchable help (2026-11-29)

Request: "add a searchable help section".

## What was added

- `data/help/topics.json`: 18 help topics in plain words (id, title, keywords, body, related, optional `open` = `settings:<page>`, `verified`). Topics written from reading the code and docs carry `"verified": false` except four that match the QML text directly (stream keys, spoken chat, how clips are made, updates).
- `app/studio/qml/helpSearch.js`: pure search (title 3 > keywords 2 > body 1, every word must match, case-insensitive, empty query lists all).
- `services/studio-ui/server.mjs`: `GET /ui/api/help` serves the topics (read once; a missing file gives no topics).
- `app/studio/qml/HelpPanel.qml`: search box at the top, result list, topic view with Open setting, related topics, empty state, "All topics" / "Tours" button. Existing tour buttons kept.
- `app/studio/qml/Guide.qml`: `openHelp(topicId)`, loads topics at start, forwards Open setting to the Settings dialog, probe actions `help-open[:id]`, `help-type:`, `help-topic:`, `help-open-setting`, `help-clear`.
- `app/studio/qml/Main.qml`: F1 opens help from anywhere; palette wired to topics.
- `app/studio/qml/CommandPalette.qml`: "Help: <title>" commands, shown once something is typed.
- `app/studio/CMakeLists.txt`: `qml/helpSearch.js` added to the QML module.

## Evidence

| Check | Result |
| --- | --- |
| `node --test tests/help-topics.test.mjs` | 8 of 8 pass (file valid, related and open targets exist, required subjects found, no private terms, ranking, empty query) |
| `node --test tests/guide.test.mjs` | 14 of 14 pass |
| `node tools/lint.mjs` | see the report that came with this change |

## UNVERIFIED (needs the built studio, after the stream)

- The QML compiles and draws: search box, result list, topic view, buttons, layout at 280 to 440 px width.
- F1 opens help and puts the cursor in the box; Escape clears, then closes.
- Ctrl+K lists "Help: ..." and opens the topic.
- Open setting jumps to the right Settings page.
- `tests/studio-qml-help-search.test.mjs` was written but NOT RUN (the studio was not built while a stream was live).
- Topics marked `"verified": false` describe flows read from code, not used end to end. The slow motion and realism topic follows the wording given by the request; another change is adding those settings.
