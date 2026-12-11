// SPDX-License-Identifier: GPL-3.0-or-later
// The Go live window (D389, D520). Go live ALWAYS opens it (D520 bug fix: it had started at once, with no window, when
// the YouTube options could not be read or YouTube was signed out or off); nothing starts before its own Go live button.
// D520 (user, 2026-12-11): a "Platforms" part lists every destination with its "Go live here" switch, the same state as
// the Outputs panel and Settings > Stream (store.setPlatformOn, one write path). Pre-ticked = the last stream's set.
// Each platform opens to its title (one shared title by default), quality (own rung, platform limits) and category;
// what a platform cannot take from the app is greyed with the reason. Custom RTMP/RTMPS servers can be added here (the
// address and key go to Windows Credential Manager only). Instagram asks for its fresh key here. When YouTube cannot be
// used, the YouTube part is greyed with the reason and the other platforms still go live.
// One choice for the whole start: use an event on the channel, pick from past streams, a new stream like the last one,
// or set up a new stream (optionally with "Help me write it", local model only). Then one quality per YouTube output
// (a size without a stored key is greyed with "Add the key") and one Go live button. Go live posts ui/api/youtube/golive/prepare
// and then hands over to the unchanged stream.start path (readiness checks, refusals and toasts stay where they were).
// Cancel or Esc sends nothing. No typed phrase and no "are you sure" (D332). The last choice is pre-selected.
// Titles and descriptions from YouTube are untrusted: shown as plain text, never logged. Every route shape this file
// assumes is read in one place: ask() (options), prepareBody() (prepare), help() (suggest).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: dlg
    objectName: "goLiveDialog"
    required property var store
    popupType: studioUnseen ? Popup.Item : Popup.Window
    modal: true
    anchors.centerIn: parent
    implicitWidth: Math.min(900, parent ? parent.width - 40 : 900)
    implicitHeight: Math.min(780, parent ? parent.height - 40 : 780)
    title: "Go live"
    closePolicy: Popup.CloseOnEscape

    // ---- state ----
    property var options: ({})           // golive/options
    property string mode: "last"         // existing | copy | last | new
    property var picks: ({})             // output id -> { size, broadcastId, templateId }
    property var fields: ({ title: "", description: "", privacy: "public", categoryId: "", tags: "", thumb: "" })
    // This go-live's changes (2026-12-09), every go-live type: "" = keep (the event's / template's value; latency: the
    // Settings > Stream choice). Title/description/privacy apply to existing/copy/last; "new" uses its own form.
    property var edit: ({ title: "", description: "", privacy: "", latency: "" })
    property string hint: ""
    property bool busy: false
    property bool helping: false
    property string errorText: ""
    property string helpSource: ""       // "" | local-model | smart-fill
    property string helpNote: ""
    property var categories: []
    property var others: []              // plain names of the other switched-on outputs ("Twitch", "Kick")
    property int gen: 0
    property var extras: ({})            // golive/extras: { facebook: {...}, instagram: {...} } status words only (D453)

    readonly property var modes: [
        { id: "existing", title: "Use an event on your channel", text: "Go live in an upcoming or running YouTube event you already made.", icon: "flag" },
        { id: "copy", title: "Pick from your past streams", text: "Make a new event from one of your earlier streams.", icon: "folder" },
        { id: "last", title: "New stream like the last one", text: "Same title, description and picture as your latest stream.", icon: "redo" },
        { id: "new", title: "Set up a new stream", text: "Write the title and details yourself.", icon: "plus" }
    ]
    // D520: YouTube can be used in this window only when its options were read and it is signed in; else ytReason says why.
    readonly property bool ytUsable: options.failed !== true && options.signedIn === true && Array.isArray(options.outputs)
    readonly property string ytReason: options.failed === true ? "YouTube could not be reached just now, so its events and sizes cannot be chosen. Other platforms can still go live; YouTube outputs start with their saved settings."
        : options.signedIn !== true ? "YouTube is not signed in (or the sign-in ran out). Sign in from the YouTube button at the top to pick events and sizes. Other platforms can still go live."
        : ""
    function rowOn(id, fallback) { const r = store.platformRow(id); return r ? r.on === true : fallback === true }
    readonly property var active: ytUsable ? (options.outputs || []).filter(o => rowOn(o.id, o.on)) : []
    readonly property var rows: (store && Array.isArray(store.platformRows)) ? store.platformRows : []
    readonly property var switchedOn: rows.filter(r => r.on === true)
    property string openRow: ""          // the platform whose details are shown ("" = none)
    property string qualityNote: ""      // a quality choice that did not fit, in words
    property var nearest: null           // { id, output, bitrateKbps, label }: the shared quality offered instead
    property var custom: ({ name: "", server: "", key: "", busy: false, error: "", shown: false })
    property string igPaste: ""
    property string igNote: ""
    readonly property var existing: Array.isArray(options.existing) ? options.existing : []
    readonly property var past: Array.isArray(options.past) ? options.past : []
    readonly property bool sizesUsable: options.setupInUse !== false
    readonly property var sizeWords: ({ "1080p": "1080p", "1440p": "1440p", "2160p": "4K" })
    readonly property var latencyWords: ({ ultraLow: "Ultra-low", low: "Low", normal: "Normal" })
    readonly property var latencyModel: [
        { value: "", text: "As in Settings > Stream (" + (latencyWords[options.latencyDefault] || "Normal") + ")" },
        { value: "ultraLow", text: "Ultra-low: almost real time (under 5 s, up to 1080p)" },
        { value: "low", text: "Low: under 10 s (not 4K)" },
        { value: "normal", text: "Normal: smoothest playback" }
    ]

    // ---- helpers ----
    function safe(s) { return String(s === null || s === undefined ? "" : s).replace(/</g, "‹").replace(/>/g, "›") }
    function errText(b, err) { return b && typeof b.message === "string" && b.message !== "" ? b.message : (b && typeof b.detail === "string" && b.detail !== "" ? b.detail : "That did not work (" + String(err) + ").") }
    function dateText(w) {
        if (!w) return "";
        const d = new Date(w);
        return isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
    }
    function sizeWord(s) { return sizeWords[s] || String(s || "") }
    function mbps(kbps) { return typeof kbps === "number" ? (Math.round(kbps / 100) / 10) + " Mbps" : "" }
    function outName(o) { return "YouTube " + (o.orientation === "portrait" ? "portrait" : "landscape") }
    function outOf(id) { return active.find(o => o.id === id) || null }
    function sizeOf(id) { return picks[id] ? picks[id].size : "" }
    function pickOf(id) { return picks[id] || ({ size: "", broadcastId: null, templateId: null }) }
    function lastOf(id) { return options.last && options.last[id] ? options.last[id] : null }
    function inList(list, id) { return typeof id === "string" && list.some(x => x.id === id) ? id : null }
    function indexOfValue(m, v) { return Math.max(0, m.findIndex(x => x.value === v)) }
    function tagList(s) { return String(s).split(",").map(x => x.trim()).filter(x => x !== "") }
    function sizeEntry(o, size) { return (o.sizes || []).find(x => x.size === size) || null }
    function firstSize(o, want) {
        const ok = (s) => { const e = sizeEntry(o, s); return !!e && e.key === true };
        if (ok(want)) return want;
        if (ok(o.size)) return o.size;
        const f = (o.sizes || []).find(x => x.key === true);
        return f ? f.size : (o.size || "");
    }

    // ---- open ----
    function ask(o) {
        gen++;
        options = o && typeof o === "object" ? o : ({});
        errorText = ""; helpSource = ""; helpNote = ""; busy = false; helping = false; hint = "";
        const ch = options.choice && typeof options.choice === "object" ? options.choice : null;
        const co = ch && ch.outputs && typeof ch.outputs === "object" ? ch.outputs : ({});
        let m = ch ? (modes.some(x => x.id === ch.mode) ? ch.mode : "copy") : (past.length > 0 ? "last" : "new");
        if ((m === "copy" || m === "last") && past.length === 0) m = "new";
        if (m === "existing" && existing.length === 0) m = past.length > 0 ? "last" : "new";
        mode = m;
        const p = {};
        let f0 = null;
        let e0 = null;
        for (const out of active) {
            const c = co[out.id] || ({});
            if (!f0 && c.fields && typeof c.fields === "object") f0 = c.fields;
            if (!e0 && c.edit && typeof c.edit === "object") e0 = c.edit;
            const last = lastOf(out.id);
            p[out.id] = {
                size: firstSize(out, c.size),
                broadcastId: inList(existing, c.broadcastId),
                templateId: inList(past, c.templateId) || (last && inList(past, last.id)) || (past.length > 0 ? past[0].id : null)
            };
        }
        picks = p;
        const f = f0 || ({});
        fields = {
            title: typeof f.title === "string" ? f.title : "", description: typeof f.description === "string" ? f.description : "",
            privacy: ["public", "unlisted", "private"].includes(f.privacy) ? f.privacy : "public",
            categoryId: f.categoryId ? String(f.categoryId) : "", tags: Array.isArray(f.tags) ? f.tags.join(", ") : "", thumb: ""
        };
        const e = e0 || ({});
        edit = {
            title: typeof e.title === "string" ? e.title : "", description: typeof e.description === "string" ? e.description : "",
            privacy: ["public", "unlisted", "private"].includes(e.privacy) ? e.privacy : "",
            latency: ["ultraLow", "low", "normal"].includes(e.latency) ? e.latency : ""
        };
        openRow = ""; qualityNote = ""; nearest = null; igPaste = ""; igNote = "";
        custom = { name: "", server: "", key: "", busy: false, error: "", shown: false };
        store.loadPlatforms();
        loadCategories();
        loadOthers();
        loadExtras();
        open();
        return true;
    }

    // ---- D520: platforms (one state with the Outputs panel and Settings > Stream) ----
    function badgeOf(p) { return p === "youtube" ? "YT" : p === "twitch" ? "TW" : p === "kick" ? "K" : p === "facebook" ? "FB" : p === "instagram" ? "IG" : p === "custom" ? "RTMP" : "?" }
    function rowName(r) { return String(r.name || r.id) + (r.platform === "youtube" || r.canvas === "V" ? (r.canvas === "V" ? " · portrait" : " · landscape") : "") }
    function setOn(id, on) { const r = store.platformRow(id); if (!r || (on && r.connect.ok !== true)) return false; store.setPlatformOn(id, on); return true }
    function fixConnection(r) {
        if (!r) return false;
        close();
        if (r.connect.action === "key") store.connectionsWanted(r.id); else store.settingsWanted("Stream");
        return true;
    }
    function saveDetails(body) {
        Api.post("ui/api/golive/platforms/details", body, (ok, b, err) => { if (!ok) errorText = (b && b.text) ? b.text : String(err); else store.loadPlatforms() });
        return true;
    }
    function setShared(t) { store.sharedTitle = t; return saveDetails({ sharedTitle: t }) }
    function setRowTitle(id, t) { return saveDetails({ id: id, title: t }) }
    function setRowCategory(id, c) { return saveDetails({ id: id, categoryId: c }) }
    function setQuality(id, output, kbps) {
        qualityNote = ""; nearest = null;
        Api.post("ui/api/golive/platforms/quality", { id: id, output: output, bitrateKbps: kbps }, (ok, b, err) => {
            if (!ok) {
                qualityNote = (b && b.text) ? b.text : String(err);
                if (b && b.nearest) nearest = Object.assign({ id: id }, b.nearest);
            }
            store.loadPlatforms(() => store.platformsChanged());
        });
        return true;
    }
    function useNearest() { if (!nearest) return false; const n = nearest; return setQuality(n.id, n.output, n.bitrateKbps) }
    function addCustom() {
        if (custom.busy) return false;
        const c = custom;
        custom = Object.assign({}, c, { busy: true, error: "" });
        // the key is sent once to this PC's own server, which puts it in Windows Credential Manager; it is cleared here at once
        Api.post("ui/api/golive/custom", { name: c.name, server: c.server, key: c.key }, (ok, b, err) => {
            if (!ok) { custom = Object.assign({}, custom, { busy: false, key: "", error: (b && b.text) ? b.text : String(err) }); return }
            custom = { name: "", server: "", key: "", busy: false, error: "", shown: false };
            store.say("Custom server added and switched on. Its address and key are in Windows Credential Manager.");
            store.loadPlatforms(() => store.platformsChanged());
        });
        return true;
    }
    function pasteInstagram() {
        const t = igPaste;
        igPaste = "";
        Api.post("ui/api/golive/instagram/paste", { text: t }, (ok, b, err) => {
            igNote = ok ? "Saved. Instagram is ready for this stream." : ((b && b.text) ? b.text : String(err));
            loadExtras();
            store.loadPlatforms();
        });
        return true;
    }

    // ---- D453: Facebook and Instagram are normal outputs (Settings > Stream, Edit output holds their set-up). Here they
    // show in the "and on ..." line like the others, plus one status line each when switched on and not ready.
    function loadExtras() {
        const g = gen;
        Api.get("ui/api/golive/extras", (ok, b) => { if (g === gen && ok && b && typeof b === "object") extras = b })
    }
    readonly property var extraLines: ["facebook", "instagram"].filter(k => extras[k] && extras[k].on === true && extras[k].ready !== true)
        .map(k => (k === "facebook" ? "Facebook: " : "Instagram: ") + String(extras[k].text || "") + " (Settings > Stream, Edit output)")
    function loadCategories() {
        if (categories.length > 0) return;
        const g = gen;
        Api.get("ui/api/youtube/categories", (ok, b) => {
            if (g !== gen || !ok) return;
            categories = Array.isArray(b.categories) ? b.categories : [];
        });
    }
    // "...and on Twitch and Kick as usual": the other outputs switched on (best effort; the sentence is right without it)
    function loadOthers() {
        const g = gen;
        others = [];
        Api.get("ui/api/outputs/panel", (ok, b) => {
            if (g !== gen || !ok || !b || !Array.isArray(b.outputs)) return;
            others = b.outputs.filter(o => o.enabled === true && o.platform !== "youtube").map(o => String(o.name || o.id));
        });
    }

    // ---- choices ----
    function setMode(m) {
        if (!modes.some(x => x.id === m)) return false;
        mode = m; errorText = "";
        return true;
    }
    function setPick(id, patch) {
        if (!outOf(id)) return false;
        const p = Object.assign({}, picks);
        p[id] = Object.assign({}, pickOf(id), patch);
        picks = p; errorText = "";
        return true;
    }
    function setSize(id, size) {
        const o = outOf(id);
        const e = o ? sizeEntry(o, size) : null;
        if (!e || e.key !== true || !sizesUsable) return false;
        return setPick(id, { size: size });
    }
    function setField(patch) { fields = Object.assign({}, fields, patch); errorText = ""; return true }
    function setEdit(patch) { edit = Object.assign({}, edit, patch); errorText = ""; return true }
    function editProblem() {
        if (mode === "new") return "";
        if (String(edit.title).trim().length > 100) return "The new title is longer than 100 characters.";
        if (/[<>]/.test(edit.title) || /[<>]/.test(edit.description)) return "The new title and description cannot contain < or >.";
        if (String(edit.description).length > 5000) return "The new description is longer than 5000 characters.";
        return "";
    }
    // The edit sent for each output: only what the user changed ({} = keep everything).
    function editBody() {
        const e = {};
        if (edit.latency !== "") e.latency = edit.latency;
        if (mode !== "new") {
            const t = String(edit.title).trim();
            if (t !== "") e.title = t;
            if (String(edit.description).trim() !== "") e.description = String(edit.description);
            if (edit.privacy !== "") e.privacy = edit.privacy;
        }
        return e;
    }
    function addKey(id) {
        if (!outOf(id)) return false;
        close();
        store.connectionsWanted(id);
        return true;
    }
    function chooseThumb() {
        const p = Api.chooseImage("Choose a thumbnail (PNG or JPEG)");
        if (p === "") return false;
        return setField({ thumb: p });
    }

    // ---- checks: what stops Go live, said in plain words ----
    function fieldProblem() {
        const t = String(fields.title).trim();
        if (t === "") return "Type a title (1 to 100 characters).";
        if (t.length > 100) return "The title is longer than 100 characters.";
        if (/[<>]/.test(fields.title) || /[<>]/.test(fields.description) || /[<>]/.test(fields.tags)) return "The title, description and tags cannot contain < or >.";
        if (String(fields.description).length > 5000) return "The description is longer than 5000 characters.";
        if (tagList(fields.tags).length > 15) return "Use at most 15 tags.";
        return "";
    }
    function problem() {
        if (switchedOn.length === 0 && active.length === 0) return "Switch on at least one platform.";
        if (active.length === 0) return "";
        return ytProblem();
    }
    function ytProblem() {
        if (sizesUsable) {
            for (const o of active) {
                const e = sizeEntry(o, sizeOf(o.id));
                if (e && e.key !== true) return outName(o) + " has no stream key for " + sizeWord(e.size) + " yet. Add the key, or pick another size.";
            }
        }
        if (mode === "existing") {
            const seen = {};
            for (const o of active) {
                const id = pickOf(o.id).broadcastId;
                if (!id) return "Pick an event for " + outName(o) + ".";
                const ev = existing.find(x => x.id === id);
                if (ev && ev.boundToOther === true) return "'" + safe(ev.title) + "' is already on air with another stream, so it cannot be used. Pick another event.";
                if (seen[id]) return "Landscape and portrait cannot use the same event. Pick a different event for " + outName(o) + ".";
                seen[id] = true;
            }
        } else if (mode === "copy") {
            for (const o of active) if (!pickOf(o.id).templateId) return past.length === 0 ? "You have no earlier streams to copy yet. Pick another way." : "Pick a past stream for " + outName(o) + ".";
        } else if (mode === "last") {
            if (past.length === 0) return "You have no earlier streams to copy yet. Pick another way.";
        } else if (mode === "new") {
            return fieldProblem();
        }
        return editProblem();
    }
    function titleOfEvent(id) { const e = existing.find(x => x.id === id); return e ? safe(e.title) : "" }
    function titleOfPast(id) { const e = past.find(x => x.id === id); return e ? safe(e.title) : "" }
    function listWords(a) { return a.length <= 1 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1] }
    function summaryText() {
        if (active.length === 0) {
            const names = switchedOn.map(r => rowName(r));
            return names.length ? "Goes live on " + listWords(names) + "." : "";
        }
        const where = listWords(active.map(o => outName(o) + (sizesUsable && sizeOf(o.id) !== "" ? " in " + sizeWord(sizeOf(o.id)) : "")));
        let into = "";
        if (mode === "existing") into = " into " + listWords(active.map(o => "'" + titleOfEvent(pickOf(o.id).broadcastId) + "'"));
        else if (mode === "copy") into = " as a new event made from " + listWords(active.map(o => "'" + titleOfPast(pickOf(o.id).templateId) + "'"));
        else if (mode === "last") { const l = lastOf(active[0].id) || past[0]; into = " as a new event like " + (l ? "'" + safe(l.title) + "'" : "your last stream") }
        else into = " as a new event '" + safe(String(fields.title).trim()) + "'";
        return "Goes live on " + where + into + (others.length > 0 ? ", and on " + listWords(others) + " as usual." : ".");
    }

    // ---- the call ----
    // The prepare body: { mode, outputs: { <output>: { size, broadcastId | templateId | fields } } } (contract 2026-11-15).
    function prepareBody() {
        const outs = {};
        for (const o of active) {
            const pk = pickOf(o.id);
            const e = {};
            if (sizesUsable && pk.size !== "") e.size = pk.size;
            if (mode === "existing") e.broadcastId = pk.broadcastId;
            else if (mode === "copy") e.templateId = pk.templateId;
            else if (mode === "new") {
                const f = { title: String(fields.title).trim(), description: String(fields.description), privacy: fields.privacy, tags: tagList(fields.tags) };
                if (fields.categoryId !== "") f.categoryId = fields.categoryId;
                if (fields.thumb !== "") f.thumbnail = fields.thumb;
                e.fields = f;
            }
            e.edit = editBody();
            // D520: this YouTube output's own title from the Platforms part (else the shared title), when the YouTube
            // part's own "New title" is empty. "new" mode keeps its own form.
            const own = titleFor(o.id);
            if (mode !== "new" && e.edit.title === undefined && own !== "") e.edit.title = own;
            if (mode === "new" && e.fields) {
                const r = store.platformRow(o.id);
                if (r && r.category.can && r.category.value !== "" && !e.fields.categoryId) e.fields.categoryId = r.category.value;
            }
            outs[o.id] = e;
        }
        return { mode: mode, outputs: outs };
    }
    function titleFor(id) {
        const r = store.platformRow(id);
        const own = r && r.title.can ? String(r.title.value || "").trim() : "";
        return own !== "" ? own : String(store.sharedTitle || "").trim();
    }
    function go() {
        if (busy || !opened || problem() !== "") return false;
        busy = true;
        errorText = "";
        const g = gen;
        // D520: no YouTube part in use (signed out, off, or not reachable): the other platforms start as they are.
        if (active.length === 0) { busy = false; close(); store.startPrepared(); return true }
        Api.post("ui/api/youtube/golive/prepare", prepareBody(), (ok, b, err) => {
            if (g !== gen) return;
            busy = false;
            if (!ok) { errorText = errText(b, err); return }
            if (b && Array.isArray(b.missingKeys) && b.missingKeys.length > 0) { errorText = "A stream key is missing for a size you picked. Add it in Settings > Connections."; return }
            if (b && (b.ok === false || b.ready === false)) { errorText = typeof b.detail === "string" && b.detail !== "" ? b.detail : "That could not be set up. Check the choices and try again."; return }
            close();
            store.startPrepared();
        });
        return true;
    }
    // "Help me write it": title, description and tags from the local model (or smart fill from earlier streams).
    function help() {
        if (helping || !opened) return false;
        helping = true; helpNote = "";
        const g = gen;
        const req = {};
        if (active.length > 0) req.output = active[0].id;
        const h = hint.trim().slice(0, 200);
        if (h !== "") req.hint = h;
        Api.post("ui/api/youtube/golive/suggest", req, (ok, b, err) => {
            if (g !== gen) return;
            helping = false;
            if (!ok) { helpNote = errText(b, err); return }
            setField({ title: String(b.title || "").slice(0, 100), description: String(b.description || "").slice(0, 5000),
                       tags: Array.isArray(b.tags) ? b.tags.join(", ") : fields.tags });
            helpSource = b.source === "local-model" ? "local-model" : "smart-fill";
        });
        return true;
    }
    function sourceText() {
        if (helpSource === "local-model") return "Written by the model on this PC. Change anything you like.";
        if (helpSource === "smart-fill") return "Filled in from your earlier streams (the model on this PC was not running). Change anything you like.";
        return "";
    }
    onClosed: { gen++; busy = false; helping = false }

    // ---- probe (tests) ----
    function probe() {
        return {
            open: opened, mode: mode, busy: busy, helping: helping, error: errorText, problem: problem(), summary: summaryText(),
            goEnabled: goBtn.enabled, active: active.map(o => o.id),
            outputs: active.map(o => ({ id: o.id, size: sizeOf(o.id), sizes: (o.sizes || []).map(s => ({ size: s.size, key: s.key === true })) })),
            picks: picks, fields: fields, edit: edit, hint: hint, helpSource: helpSource, helpNote: helpNote, categories: categories.length,
            events: existing.map(e => e.id), past: past.map(e => e.id), others: others, extraLines: extraLines,
            ytUsable: ytUsable, ytReason: ytReason, openRow: openRow, qualityNote: qualityNote, nearest: nearest,
            platforms: rows.map(r => ({ id: r.id, on: r.on === true, canSwitch: r.connect.ok === true || r.on === true, connectReason: r.connect.reason,
                                       titleCan: r.title.can, titleReason: r.title.reason, categoryCan: r.category.can, categoryReason: r.category.reason,
                                       qualityCan: r.quality.can, qualityReason: r.quality.reason, freshKey: r.freshKey })),
            sharedTitle: store.sharedTitle, custom: { shown: custom.shown, busy: custom.busy, error: custom.error, keyEmpty: custom.key === "" }, igNote: igNote
        };
    }
    function probeAction(a) {
        if (a === "gl-open") return false;
        if (!opened) return false;
        const p = a.split(":");
        const dec = (i) => decodeURIComponent(p.slice(i).join(":"));
        if (p[0] === "gl-mode") return setMode(p[1]);
        if (p[0] === "gl-size") return setSize(p[1], p[2]);
        if (p[0] === "gl-event") return outOf(p[1]) !== null && setPick(p[1], { broadcastId: inList(existing, p[2]) });
        if (p[0] === "gl-past") return outOf(p[1]) !== null && setPick(p[1], { templateId: inList(past, p[2]) });
        if (p[0] === "gl-title") return setField({ title: dec(1) });
        if (p[0] === "gl-desc") return setField({ description: dec(1) });
        if (p[0] === "gl-tags") return setField({ tags: dec(1) });
        if (p[0] === "gl-privacy") return setField({ privacy: p[1] });
        if (p[0] === "gl-category") return setField({ categoryId: p[1] === "none" ? "" : p[1] });
        if (p[0] === "gl-thumb") return setField({ thumb: dec(1) });
        if (p[0] === "gl-hint") { hint = dec(1); return true }
        if (p[0] === "gl-edit-title") return setEdit({ title: dec(1) });
        if (p[0] === "gl-edit-desc") return setEdit({ description: dec(1) });
        if (p[0] === "gl-edit-privacy") return ["", "public", "unlisted", "private"].includes(p[1] === "keep" ? "" : p[1]) && setEdit({ privacy: p[1] === "keep" ? "" : p[1] });
        if (p[0] === "gl-latency") return ["", "ultraLow", "low", "normal"].includes(p[1] === "default" ? "" : p[1]) && setEdit({ latency: p[1] === "default" ? "" : p[1] });
        if (p[0] === "gl-on") return setOn(p[1], p[2] === "on");
        if (p[0] === "gl-open") { openRow = openRow === p[1] ? "" : p[1]; return true }
        if (p[0] === "gl-shared") return setShared(dec(1));
        if (p[0] === "gl-rowtitle") return setRowTitle(p[1], dec(2));
        if (p[0] === "gl-rowcat") return setRowCategory(p[1], p[2] === "none" ? "" : p[2]);
        if (p[0] === "gl-quality") return setQuality(p[1], p[2], parseInt(p[3], 10));
        if (a === "gl-nearest") return useNearest();
        if (a === "gl-custom") { custom = Object.assign({}, custom, { shown: true }); return true }
        if (p[0] === "gl-custom-name") { custom = Object.assign({}, custom, { name: dec(1) }); return true }
        if (p[0] === "gl-custom-server") { custom = Object.assign({}, custom, { server: dec(1) }); return true }
        // No key action: a stream key is typed only into the password field, never into a probe action string (review LOW-3).
        if (a === "gl-custom-add") return addCustom();
        if (a === "gl-help") return help();
        if (a === "gl-go") return go();
        if (a === "gl-cancel") { close(); return true }
        return false;
    }

    // ---- look ----
    component Words: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    component Heading: Text {
        width: parent ? parent.width : 0
        textFormat: Text.PlainText
        elide: Text.ElideRight
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.body
        font.weight: Font.DemiBold
    }

    background: Item { // Molten Stone (2026-11-27): the cracked stone slab, kept inside the dialog's window; flat elsewhere
        Rectangle { anchors.fill: parent; visible: !glSlab.on; color: Theme.c.panel; radius: Theme.radiusLarge; border.width: 1; border.color: Theme.c.border }
        UTexture { id: glSlab; surface: "modal"; inset: true }
    }
    header: Text {
        text: "Go live"
        padding: Theme.sp.l
        bottomPadding: Theme.sp.s
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.subtitle
        font.weight: Font.DemiBold
    }
    contentItem: Item {
        id: root
        Keys.onReturnPressed: dlg.go()
        Keys.onEnterPressed: dlg.go()

        Flickable {
            id: scroll
            objectName: "glScroll"
            anchors { left: parent.left; right: parent.right; top: parent.top; bottom: tail.top; bottomMargin: Theme.sp.s }
            clip: true
            contentWidth: width
            contentHeight: body.implicitHeight
            boundsBehavior: Flickable.StopAtBounds
            ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

            Column {
                id: body
                width: scroll.width - 12
                spacing: Theme.sp.m

                // ---- D520: Platforms ----
                Heading { text: "Platforms" }
                Words { text: "The same switches as \"Where you go live\" and Settings > Stream. Ticked = what this Go live starts (as in your last stream)." }
                UField {
                    objectName: "glSharedTitle"
                    width: parent.width
                    label: "Title for every platform"
                    placeholderText: "Title for every platform (each platform can have its own below)"
                    maximumLength: 100
                    text: dlg.store.sharedTitle
                    onEditingFinished: if (text !== dlg.store.sharedTitle) dlg.setShared(text)
                }
                Repeater {
                    model: dlg.rows
                    delegate: Rectangle {
                        id: pr
                        required property var modelData
                        readonly property var r: modelData
                        readonly property bool expanded: dlg.openRow === r.id
                        objectName: "glPlatform:" + r.id
                        width: body.width
                        height: prHead.height + (expanded ? prBody.implicitHeight + Theme.sp.m : 0) + Theme.sp.m * 2
                        radius: Theme.radiusMedium
                        color: Theme.c.field
                        border.width: 1
                        border.color: pr.r.on ? Theme.c.accent : Theme.c.border
                        Item {
                            id: prHead
                            anchors { left: parent.left; right: parent.right; top: parent.top; margins: Theme.sp.m }
                            height: 40
                            Rectangle {
                                id: prBadge
                                anchors { left: parent.left; verticalCenter: parent.verticalCenter }
                                width: 40; height: 22
                                radius: Theme.radiusSmall
                                color: Theme.c.panel
                                border.width: 1
                                border.color: Theme.c.border
                                Text { anchors.centerIn: parent; text: dlg.badgeOf(pr.r.platform); color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.caption; font.weight: Font.Bold }
                            }
                            Column {
                                anchors { left: prBadge.right; leftMargin: Theme.sp.s; right: prSwitch.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                                Text {
                                    width: parent.width
                                    text: dlg.rowName(pr.r)
                                    textFormat: Text.PlainText
                                    elide: Text.ElideRight
                                    color: Theme.c.text
                                    font.family: Theme.family
                                    font.pixelSize: Theme.ty.body
                                    font.weight: Font.DemiBold
                                }
                                Text {
                                    objectName: "glPlatformReason:" + pr.r.id
                                    width: parent.width
                                    text: pr.r.connect.ok !== true ? pr.r.connect.reason
                                          : (pr.r.platform === "instagram" && pr.r.on && pr.r.freshKey.ready !== true) ? "Needs this stream's new key: open the details to paste it."
                                          : pr.r.on ? "Goes live." : "Left out."
                                    textFormat: Text.PlainText
                                    elide: Text.ElideRight
                                    color: pr.r.connect.ok !== true ? Theme.c.danger : Theme.c.muted
                                    font.family: Theme.family
                                    font.pixelSize: Theme.ty.small
                                }
                            }
                            UButton {
                                objectName: "glFix:" + pr.r.id
                                anchors { right: prSwitch.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                                visible: pr.r.connect.ok !== true
                                text: pr.r.connect.action === "key" ? "Add the key" : pr.r.connect.action === "connect" ? "Connect" : "Settings"
                                onClicked: dlg.fixConnection(pr.r)
                            }
                            USwitch {
                                id: prSwitch
                                objectName: "glOn:" + pr.r.id
                                anchors { right: prMore.left; rightMargin: Theme.sp.m; verticalCenter: parent.verticalCenter }
                                wrap: false
                                text: "Go live here"
                                checked: pr.r.on === true
                                enabled: pr.r.connect.ok === true || pr.r.on === true
                                Accessible.name: "Go live here: " + dlg.rowName(pr.r)
                                onToggled: { dlg.setOn(pr.r.id, checked); checked = Qt.binding(() => pr.r.on === true) }
                            }
                            UButton {
                                id: prMore
                                objectName: "glDetails:" + pr.r.id
                                anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                                text: pr.expanded ? "Hide details" : "Details"
                                onClicked: dlg.openRow = pr.expanded ? "" : pr.r.id
                            }
                        }
                        Column {
                            id: prBody
                            visible: pr.expanded
                            anchors { left: parent.left; right: parent.right; top: prHead.bottom; margins: Theme.sp.m }
                            spacing: Theme.sp.s
                            UField {
                                objectName: "glRowTitle:" + pr.r.id
                                width: parent.width
                                visible: pr.r.title.can
                                label: "Title on " + pr.r.name
                                placeholderText: "Title on " + pr.r.name + " (empty = the title for every platform)"
                                maximumLength: 100
                                text: pr.r.title.value
                                onEditingFinished: if (text !== pr.r.title.value) dlg.setRowTitle(pr.r.id, text)
                            }
                            Words { visible: !pr.r.title.can; text: "Title: " + pr.r.title.reason; opacity: 0.7 }
                            UCombo {
                                objectName: "glRowCategory:" + pr.r.id
                                width: parent.width
                                visible: pr.r.category.can
                                label: "Category on " + pr.r.name
                                model: [{ value: "", text: "Category: as it is" }].concat(dlg.categories.map(c => ({ value: String(c.id), text: dlg.safe(c.title) })))
                                currentIndex: dlg.indexOfValue(model, pr.r.category.value)
                                onChose: (v) => dlg.setRowCategory(pr.r.id, v)
                            }
                            Words { visible: !pr.r.category.can; text: "Category: " + pr.r.category.reason; opacity: 0.7 }
                            UCombo {
                                objectName: "glRowQuality:" + pr.r.id
                                width: parent.width
                                visible: pr.r.quality.can
                                label: "Quality on " + pr.r.name
                                model: (pr.r.quality.choices || []).filter(c => c.ok).map(c => ({ value: c.output, text: c.label + ", " + dlg.mbps(c.bitrateKbps), kbps: c.bitrateKbps }))
                                currentIndex: dlg.indexOfValue(model, pr.r.quality.output)
                                onChose: (v) => { const c = (pr.r.quality.choices || []).find(x => x.output === v); if (c) dlg.setQuality(pr.r.id, c.output, c.bitrateKbps) }
                            }
                            Words {
                                visible: pr.r.quality.can && (pr.r.quality.choices || []).some(c => !c.ok)
                                text: "Not offered: " + (pr.r.quality.choices || []).filter(c => !c.ok).map(c => c.label).join(", ") + " (over " + pr.r.name + "'s limits)."
                            }
                            Words { visible: !pr.r.quality.can; text: "Quality: " + (pr.r.quality.output ? pr.r.quality.output + ", " + dlg.mbps(pr.r.quality.bitrateKbps) + ". " : "") + pr.r.quality.reason; opacity: 0.7 }
                            Row {
                                visible: dlg.qualityNote !== "" && dlg.openRow === pr.r.id
                                spacing: Theme.sp.s
                                Words { width: body.width - 200; text: dlg.qualityNote; color: Theme.c.danger }
                                UButton { objectName: "glNearest"; visible: !!dlg.nearest; text: dlg.nearest ? "Use " + dlg.nearest.label : ""; onClicked: dlg.useNearest() }
                            }
                            Row {
                                visible: pr.r.platform === "instagram"
                                spacing: Theme.sp.s
                                UField {
                                    objectName: "glIgPaste"
                                    width: body.width - 140
                                    label: "Instagram stream URL and key"
                                    placeholderText: pr.r.freshKey.ready ? "Ready: a new key was pasted for this stream" : "Paste this stream's new URL and key from Instagram"
                                    echoMode: TextInput.Password
                                    text: dlg.igPaste
                                    onTextEdited: dlg.igPaste = text
                                }
                                UButton { objectName: "glIgSave"; text: "Save key"; enabled: dlg.igPaste !== ""; onClicked: dlg.pasteInstagram() }
                            }
                            Words { visible: pr.r.platform === "instagram" && dlg.igNote !== ""; text: dlg.igNote }
                        }
                    }
                }
                // Custom RTMP / RTMPS server: name, address, key. The key goes to Windows Credential Manager only.
                UButton { objectName: "glCustomOpen"; visible: !dlg.custom.shown; text: "Add a custom server (RTMP)"; onClicked: dlg.custom = Object.assign({}, dlg.custom, { shown: true }) }
                Column {
                    objectName: "glCustomBox"
                    visible: dlg.custom.shown
                    width: parent.width
                    spacing: Theme.sp.s
                    Heading { text: "Add a custom server" }
                    Words { text: "For any service that gives you an RTMP or RTMPS address and a stream key. The address and key are kept in Windows Credential Manager only." }
                    UField { objectName: "glCustomName"; width: parent.width; label: "Name"; placeholderText: "Name (what you call it)"; maximumLength: 60; text: dlg.custom.name; onTextEdited: dlg.custom = Object.assign({}, dlg.custom, { name: text }) }
                    UField { objectName: "glCustomServer"; width: parent.width; label: "Server address"; placeholderText: "Server address (rtmp://... or rtmps://...)"; text: dlg.custom.server; onTextEdited: dlg.custom = Object.assign({}, dlg.custom, { server: text }) }
                    UField { objectName: "glCustomKey"; width: parent.width; label: "Stream key"; placeholderText: "Stream key"; echoMode: TextInput.Password; text: dlg.custom.key; onTextEdited: dlg.custom = Object.assign({}, dlg.custom, { key: text }) }
                    Words { visible: dlg.custom.error !== ""; text: dlg.custom.error; color: Theme.c.danger }
                    Row {
                        spacing: Theme.sp.s
                        UButton { objectName: "glCustomAdd"; kind: "primary"; text: dlg.custom.busy ? "Adding..." : "Add and switch on"; enabled: !dlg.custom.busy; onClicked: dlg.addCustom() }
                        UButton { objectName: "glCustomCancel"; text: "Cancel"; onClicked: dlg.custom = { name: "", server: "", key: "", busy: false, error: "", shown: false } }
                    }
                }

                // ---- YouTube ----
                Heading { text: "YouTube" }
                Words { objectName: "glYtReason"; visible: dlg.ytReason !== ""; text: dlg.ytReason; color: Theme.c.warn }
                Words { visible: dlg.ytReason === "" && dlg.active.length === 0; text: "No YouTube output is switched on. Switch one on above to choose its event and size." }
                Flow {
                    id: modeRow
                    objectName: "glModes"
                    width: parent.width
                    visible: dlg.active.length > 0
                    spacing: Theme.sp.m
                    readonly property int cols: width >= 720 ? 4 : 2
                    Repeater {
                        model: dlg.modes
                        delegate: Button {
                            id: mc
                            required property var modelData
                            objectName: "glMode:" + modelData.id
                            readonly property bool chosen: dlg.mode === modelData.id
                            width: Math.floor((modeRow.width - modeRow.spacing * (modeRow.cols - 1)) / modeRow.cols)
                            height: 104
                            hoverEnabled: true
                            focusPolicy: Qt.StrongFocus
                            Accessible.name: modelData.title
                            onClicked: dlg.setMode(modelData.id)
                            background: Rectangle {
                                radius: Theme.radiusMedium
                                color: mc.chosen || mc.hovered ? Theme.c.field : Theme.c.panel
                                border.width: mc.chosen ? 2 : 1
                                border.color: mc.chosen || mc.visualFocus ? Theme.c.accent : Theme.c.border
                            }
                            contentItem: Item {
                                Image {
                                    id: ic
                                    anchors { left: parent.left; top: parent.top; leftMargin: Theme.sp.xs; topMargin: 2 }
                                    width: 18
                                    height: 18
                                    source: Theme.icon(mc.modelData.icon, mc.chosen ? "accentHi" : "text", 18)
                                }
                                Text {
                                    anchors { left: ic.right; leftMargin: Theme.sp.s; right: parent.right; verticalCenter: ic.verticalCenter }
                                    text: mc.modelData.title
                                    textFormat: Text.PlainText
                                    elide: Text.ElideRight
                                    color: Theme.c.text
                                    font.family: Theme.family
                                    font.pixelSize: Theme.ty.body
                                    font.weight: Font.DemiBold
                                }
                                Text {
                                    anchors { left: parent.left; right: parent.right; top: ic.bottom; bottom: parent.bottom; leftMargin: Theme.sp.xs; topMargin: Theme.sp.s }
                                    text: mc.modelData.text
                                    textFormat: Text.PlainText
                                    wrapMode: Text.Wrap
                                    elide: Text.ElideRight
                                    color: Theme.c.muted
                                    font.family: Theme.family
                                    font.pixelSize: Theme.ty.small
                                }
                            }
                        }
                    }
                }

                // existing: one event per output
                Column {
                    objectName: "glExistingBox"
                    visible: dlg.mode === "existing" && dlg.active.length > 0
                    width: parent.width
                    spacing: Theme.sp.m
                    Words { visible: dlg.existing.length === 0; objectName: "glNoEvents"; text: "No upcoming or running events found on your channel. Make one in YouTube Studio, or pick another way above." }
                    Repeater {
                        model: dlg.existing.length > 0 ? dlg.active : []
                        delegate: Column {
                            id: ex
                            required property var modelData
                            width: parent.width
                            spacing: Theme.sp.xs
                            Heading { text: "Event for " + dlg.outName(ex.modelData) }
                            UCombo {
                                objectName: "glEvent:" + ex.modelData.id
                                width: parent.width
                                label: "Event for " + dlg.outName(ex.modelData)
                                model: [{ value: null, text: "Choose an event" }].concat(dlg.existing.map(e => ({ value: e.id,
                                    text: dlg.safe(e.title) + "  (" + (e.lifeCycle === "live" ? "on air now" : dlg.dateText(e.when)) + (e.boundToOther === true ? ", on another stream" : "") + ")" })))
                                currentIndex: dlg.indexOfValue(model, dlg.pickOf(ex.modelData.id).broadcastId)
                                onChose: (v) => dlg.setPick(ex.modelData.id, { broadcastId: v })
                            }
                        }
                    }
                }

                // copy: one past stream per output
                Column {
                    objectName: "glCopyBox"
                    visible: dlg.mode === "copy" && dlg.active.length > 0
                    width: parent.width
                    spacing: Theme.sp.m
                    Words { visible: dlg.past.length === 0; text: "You have no earlier streams to copy yet. Pick another way above." }
                    Repeater {
                        model: dlg.past.length > 0 ? dlg.active : []
                        delegate: Column {
                            id: cp
                            required property var modelData
                            width: parent.width
                            spacing: Theme.sp.xs
                            Heading { text: "Copy from, for " + dlg.outName(cp.modelData) }
                            UCombo {
                                objectName: "glPast:" + cp.modelData.id
                                width: parent.width
                                label: "Past stream for " + dlg.outName(cp.modelData)
                                model: [{ value: null, text: "Choose a past stream" }].concat(dlg.past.map(e => ({ value: e.id, text: dlg.safe(e.title) + "  (" + dlg.dateText(e.when) + ")" })))
                                currentIndex: dlg.indexOfValue(model, dlg.pickOf(cp.modelData.id).templateId)
                                onChose: (v) => dlg.setPick(cp.modelData.id, { templateId: v })
                            }
                        }
                    }
                }

                // last: a plain line per output
                Column {
                    objectName: "glLastBox"
                    visible: dlg.mode === "last" && dlg.active.length > 0
                    width: parent.width
                    spacing: Theme.sp.s
                    Words { visible: dlg.past.length === 0; text: "You have no earlier streams to copy yet. Pick another way above." }
                    Repeater {
                        model: dlg.past.length > 0 ? dlg.active : []
                        delegate: Text {
                            id: ls
                            required property var modelData
                            readonly property var l: dlg.lastOf(modelData.id) || dlg.past[0]
                            objectName: "glLast:" + modelData.id
                            width: parent.width
                            wrapMode: Text.Wrap
                            textFormat: Text.PlainText
                            color: Theme.c.text
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.body
                            text: dlg.outName(modelData) + ": a new event like '" + dlg.safe(l ? l.title : "") + "'" + (l && dlg.dateText(l.when) !== "" ? " (" + dlg.dateText(l.when) + ")" : "")
                                  + ". The title, description, privacy, category, tags and picture are copied."
                        }
                    }
                }

                // new: the form
                Column {
                    objectName: "glNewBox"
                    visible: dlg.mode === "new" && dlg.active.length > 0
                    width: parent.width
                    spacing: Theme.sp.s
                    Row {
                        spacing: Theme.sp.m
                        UField {
                            objectName: "glHint"
                            width: Math.max(180, body.width - helpBtn.width - 10)
                            label: "What is the stream about"
                            placeholderText: "What is the stream about? (optional, helps the writing)"
                            maximumLength: 200
                            text: dlg.hint
                            onTextEdited: dlg.hint = text
                        }
                        UButton {
                            id: helpBtn
                            objectName: "glHelp"
                            text: dlg.helping ? "Writing..." : "Help me write it"
                            enabled: !dlg.helping && !dlg.busy
                            onClicked: dlg.help()
                        }
                    }
                    Words { objectName: "glHelpSource"; visible: text !== ""; text: dlg.helpNote !== "" ? dlg.helpNote : dlg.sourceText(); color: dlg.helpNote !== "" ? Theme.c.danger : Theme.c.muted }
                    UField {
                        objectName: "glTitle"
                        width: parent.width
                        label: "Title"
                        placeholderText: "Title"
                        text: dlg.fields.title
                        onTextEdited: dlg.setField({ title: text })
                        onAccepted: dlg.go()
                    }
                    UField {
                        objectName: "glDesc"
                        width: parent.width
                        label: "Description"
                        placeholderText: "Description"
                        text: dlg.fields.description
                        onTextEdited: dlg.setField({ description: text })
                        onAccepted: dlg.go()
                    }
                    Row {
                        spacing: Theme.sp.m
                        UCombo {
                            objectName: "glPrivacy"
                            width: Math.floor((body.width - 10) / 2)
                            label: "Privacy"
                            model: [{ value: "public", text: "Public" }, { value: "unlisted", text: "Unlisted" }, { value: "private", text: "Private" }]
                            currentIndex: dlg.indexOfValue(model, dlg.fields.privacy)
                            onChose: (v) => dlg.setField({ privacy: v })
                        }
                        UCombo {
                            objectName: "glCategory"
                            width: Math.floor((body.width - 10) / 2)
                            label: "Category"
                            model: [{ value: "", text: "Category: not set" }].concat(dlg.categories.map(c => ({ value: String(c.id), text: dlg.safe(c.title) })))
                            currentIndex: dlg.indexOfValue(model, dlg.fields.categoryId)
                            onChose: (v) => dlg.setField({ categoryId: v })
                        }
                    }
                    UField {
                        objectName: "glTags"
                        width: parent.width
                        label: "Tags"
                        placeholderText: "Tags, separated by commas"
                        text: dlg.fields.tags
                        onTextEdited: dlg.setField({ tags: text })
                        onAccepted: dlg.go()
                    }
                    Row {
                        spacing: Theme.sp.m
                        UButton { objectName: "glThumb"; text: "Choose a picture"; onClicked: dlg.chooseThumb() }
                        Text {
                            objectName: "glThumbName"
                            anchors.verticalCenter: parent.verticalCenter
                            width: Math.max(0, body.width - 160)
                            textFormat: Text.PlainText
                            elide: Text.ElideMiddle
                            color: Theme.c.muted
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.small
                            text: dlg.fields.thumb !== "" ? dlg.fields.thumb : "No picture chosen (PNG or JPEG, up to 2 MB)."
                        }
                    }
                }

                // existing / copy / last: change the title, description and privacy for this go-live (empty = keep)
                Column {
                    objectName: "glEditBox"
                    visible: dlg.mode !== "new" && dlg.active.length > 0
                    width: parent.width
                    spacing: Theme.sp.s
                    Heading { text: "Change before going live" }
                    Words { text: "Leave a box empty to keep what the event already has." }
                    UField {
                        objectName: "glEditTitle"
                        width: parent.width
                        label: "New title"
                        placeholderText: "New title (empty = keep)"
                        maximumLength: 100
                        text: dlg.edit.title
                        onTextEdited: dlg.setEdit({ title: text })
                    }
                    UField {
                        objectName: "glEditDesc"
                        width: parent.width
                        label: "New description"
                        placeholderText: "New description (empty = keep)"
                        text: dlg.edit.description
                        onTextEdited: dlg.setEdit({ description: text })
                    }
                    UCombo {
                        objectName: "glEditPrivacy"
                        width: Math.floor((body.width - 10) / 2)
                        label: "Privacy"
                        model: [{ value: "", text: "Keep as it is" }, { value: "public", text: "Public" }, { value: "unlisted", text: "Unlisted" }, { value: "private", text: "Private" }]
                        currentIndex: dlg.indexOfValue(model, dlg.edit.privacy)
                        onChose: (v) => dlg.setEdit({ privacy: v })
                    }
                }

                // latency: every go-live type
                Heading { visible: dlg.active.length > 0; text: "Delay to viewers" }
                UCombo {
                    objectName: "glLatency"
                    visible: dlg.active.length > 0
                    width: body.width
                    label: "Delay to viewers"
                    model: dlg.latencyModel
                    currentIndex: dlg.indexOfValue(model, dlg.edit.latency)
                    onChose: (v) => dlg.setEdit({ latency: v })
                }
                Words { visible: dlg.active.length > 0; text: "YouTube only. An event that has already started keeps its delay. Twitch and Kick set theirs on their own websites." }

                // quality: one row per YouTube output
                Heading { visible: dlg.active.length > 0; text: "YouTube quality" }
                Words { objectName: "glQualityOff"; visible: !dlg.sizesUsable && dlg.active.length > 0; text: "The video quality follows your current settings. Choosing a size here needs Settings > Stream to be switched on." }
                Repeater {
                    model: dlg.sizesUsable ? dlg.active : []
                    delegate: Column {
                        id: ql
                        required property var modelData
                        objectName: "glQuality:" + modelData.id
                        width: body.width
                        spacing: Theme.sp.s
                        Text {
                            width: parent.width
                            text: dlg.outName(ql.modelData)
                            textFormat: Text.PlainText
                            elide: Text.ElideRight
                            color: Theme.c.muted
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.small
                        }
                        Flow {
                            width: parent.width
                            spacing: Theme.sp.m
                            Repeater {
                                model: ql.modelData.sizes || []
                                delegate: Column {
                                    id: tile
                                    required property var modelData
                                    readonly property bool has: modelData.key === true
                                    spacing: Theme.sp.xs
                                    UButton {
                                        objectName: "glSize:" + ql.modelData.id + ":" + tile.modelData.size
                                        width: 110
                                        text: dlg.sizeWord(tile.modelData.size)
                                        kind: dlg.sizeOf(ql.modelData.id) === tile.modelData.size ? "primary" : "normal"
                                        enabled: tile.has
                                        onClicked: dlg.setSize(ql.modelData.id, tile.modelData.size)
                                    }
                                    Text {
                                        visible: tile.has
                                        width: 110
                                        horizontalAlignment: Text.AlignHCenter
                                        text: dlg.mbps(tile.modelData.bitrateKbps)
                                        color: Theme.c.muted
                                        font.family: Theme.family
                                        font.pixelSize: Theme.ty.caption
                                    }
                                    UButton {
                                        objectName: "glAddKey:" + ql.modelData.id + ":" + tile.modelData.size
                                        visible: !tile.has
                                        width: 110
                                        text: "Add the key"
                                        onClicked: dlg.addKey(ql.modelData.id)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Column {
            id: tail
            anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
            spacing: Theme.sp.s
            Text {
                objectName: "glExtras" // D453: one line per Facebook / Instagram output that needs a step first
                width: parent.width
                wrapMode: Text.Wrap
                textFormat: Text.PlainText
                visible: text !== ""
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
                text: dlg.extraLines.join("\n")
            }
            Text {
                objectName: "glSummary"
                width: parent.width
                wrapMode: Text.Wrap
                maximumLineCount: 3
                elide: Text.ElideRight
                textFormat: Text.PlainText
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.body
                text: dlg.summaryText()
            }
            Text {
                objectName: "glProblem"
                width: parent.width
                wrapMode: Text.Wrap
                textFormat: Text.PlainText
                visible: text !== ""
                color: Theme.c.danger
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
                text: dlg.errorText !== "" ? dlg.errorText : dlg.problem()
            }
        }
    }
    footer: Item {
        implicitHeight: 64
        USteps { // where the start is: details, then the check while it gets ready, then live (the dialog closes)
            objectName: "glSteps"
            anchors { left: parent.left; leftMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            width: 240
            steps: ["Details", "Check", "Live"]
            current: dlg.busy ? 1 : 0
        }
        Row {
            anchors { right: parent.right; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.m
            UButton {
                objectName: "glCancel"
                text: "Cancel"
                onClicked: dlg.close()
            }
            UButton {
                id: goBtn
                objectName: "glGo"
                text: dlg.busy ? "Getting ready..." : "Go live"
                kind: "primary"
                busy: dlg.busy
                enabled: !dlg.busy && dlg.problem() === ""
                onClicked: dlg.go()
                Keys.onReturnPressed: dlg.go()
            }
        }
    }
}
