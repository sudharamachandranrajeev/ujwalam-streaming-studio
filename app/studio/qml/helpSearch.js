// SPDX-License-Identifier: GPL-3.0-or-later
// Help search (searchable help, 2026-11-29). Pure functions, no Qt: tested by tests/help-topics.test.mjs.
// Topics come from data/help/topics.json (ui/api/help). Every typed word must be found in a topic; a topic ranks by the
// best place its words are found: title (3) > keywords (2) > body (1). Case does not matter. An empty query lists all.

function words(q) {
    return String(q || "").toLowerCase().split(/\s+/).filter(function (w) { return w !== "" });
}

// Score of one topic for the words: 0 = no match (some word is missing), else the sum over words of the best place found.
function score(topic, ws) {
    var title = String(topic.title || "").toLowerCase();
    var keys = (topic.keywords || []).join(" ").toLowerCase();
    var body = String(topic.body || "").toLowerCase();
    var total = 0;
    for (var i = 0; i < ws.length; i++) {
        var w = ws[i];
        if (title.indexOf(w) >= 0) total += 3;
        else if (keys.indexOf(w) >= 0) total += 2;
        else if (body.indexOf(w) >= 0) total += 1;
        else return 0;
    }
    return total;
}

// The topics that match, best first (ties keep the file's order). Empty query: every topic in file order.
function search(topics, query) {
    var list = Array.isArray(topics) ? topics : [];
    var ws = words(query);
    if (ws.length === 0) return list.slice();
    var hits = [];
    for (var i = 0; i < list.length; i++) {
        var s = score(list[i], ws);
        if (s > 0) hits.push({ t: list[i], s: s, i: i });
    }
    hits.sort(function (a, b) { return b.s - a.s || a.i - b.i });
    return hits.map(function (h) { return h.t });
}

function byId(topics, id) {
    var list = Array.isArray(topics) ? topics : [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
}

// "settings:Clips" -> "Clips"; anything else -> "".
function settingsPage(open) {
    var s = String(open || "");
    return s.indexOf("settings:") === 0 ? s.slice(9) : "";
}
