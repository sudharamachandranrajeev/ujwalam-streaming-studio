// SPDX-License-Identifier: GPL-3.0-or-later
// The Elements box (flag elements, D463, phase 6f E4): add on-stream elements (counters, socials, labels, calls to
// action, stickers, image badges) to H, V or both, pick a style with its preview, switch each one on or off per canvas,
// edit its words, chat command, timing and rotation group (Save / Discard), import an image from the assets folder, and
// open the live preview of the element page in the browser (preview=1). Every action runs on its click (D332): no typed
// words, no "are you sure". What the server says ("Added layer Elements H to scene Main.") is shown as it is.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

UPanel {
    id: panel
    objectName: "elementsPanel"
    required property var store
    title: "Elements"
    visible: store.flags["elements"] === true
    implicitHeight: visible ? body.implicitHeight + 56 : 0

    // D517 L3: "Customise look" opens Settings > Overlay and alert looks
    signal looksWanted()
    property var catalogue: []
    property var elements: []
    property var handles: []
    property var images: []
    property var assetImages: []
    property var previewUrls: null
    property string error: ""
    property string note: ""
    property var emptyCanvases: []      // canvases whose element layer is empty (Remove layer is offered)
    property var movePlan: null         // E6: { sentence, scenes, ... } while old ticker / counter layers can move
    property string lastPreview: ""     // what the last preview click did (opened / refused / headless ...)
    property var drafts: ({})           // id -> unsaved edits { preset, text, subtext, command, every, for, group, image, hX/hY/hAnchor/hScale, vX/vY/vAnchor/vScale }
    property string editing: ""         // id whose editor is open
    property bool adding: false         // true while POST ui/api/elements/add is in flight (prevents duplicate clicks)
    property bool clearing: false       // true while POST ui/api/elements/clear is in flight
    property bool tidying: false        // true while POST ui/api/elements/tidy is in flight
    property var overlaps: ({ H: 0, V: 0 }) // elements that overlap another one, per canvas (GET ui/api/elements): Tidy's state
    readonly property int overlapTotal: (overlaps && overlaps.H ? overlaps.H : 0) + (overlaps && overlaps.V ? overlaps.V : 0)
    property var copies: ({ count: 0, counters: 0, ids: [] }) // elements that are copies of another (GET ui/api/elements)
    property bool removingCopies: false // true while POST ui/api/elements/remove-copies is in flight
    readonly property int copyCount: copies && copies.count ? copies.count : 0
    readonly property string copiesText: copyCount === 0 ? "No copies: every element shows something different."
        : (copies.counters === copyCount
            ? (copyCount === 1 ? "1 counter is a copy of another." : copyCount + " counters are copies of another.")
            : (copyCount === 1 ? "1 element is a copy of another." : copyCount + " elements are copies of another."))
          + " Remove copies keeps the newest one; Ctrl+Z puts them back."
    property int gen: 0
    property int reads: 0

    // Add form
    property string addFn: ""
    property string addPreset: ""
    property bool addPfYoutube: true
    property bool addPfTwitch: true
    property bool addPfKick: true
    property bool addPfInstagram: false
    property bool addPfFacebook: false
    property string addCounterLabel: ""
    property string addCounterNoun: ""
    property string addCounterColour: "platform"
    property int addCounterSize: 36
    property string addCounterMissing: "dash"
    readonly property int addPfCount: (addPfYoutube ? 1 : 0) + (addPfTwitch ? 1 : 0) + (addPfKick ? 1 : 0) + (addPfInstagram ? 1 : 0) + (addPfFacebook ? 1 : 0)
    readonly property bool canAdd: !adding && addPreset !== "" && (addFn !== "element-counter-row" || addPfCount > 0)

    readonly property bool liveCountersOn: panel.store.flags["live-counters"] === true
    readonly property bool needsCounters: addFn === "element-counter-row" || addFn === "element-goal-bar"
        || elements.some((e) => e.function === "element-counter-row" || e.function === "element-goal-bar")
    readonly property var anchorChoices: [
        { value: "tl", text: "Top left" }, { value: "tc", text: "Top center" }, { value: "tr", text: "Top right" },
        { value: "cl", text: "Middle left" }, { value: "c", text: "Center" }, { value: "cr", text: "Middle right" },
        { value: "bl", text: "Bottom left" }, { value: "bc", text: "Bottom center" }, { value: "br", text: "Bottom right" }
    ]
    readonly property var platformChoices: [
        { value: "twitch", text: "Twitch" }, { value: "youtube", text: "YouTube" }, { value: "kick", text: "Kick" }
    ]
    readonly property var counterChoices: [
        { value: "followers", text: "Followers" }, { value: "subscribers", text: "Subscribers" }
    ]
    readonly property var colourModeChoices: [
        { value: "platform", text: "Platform colours" }, { value: "theme", text: "Theme accent" }, { value: "mono", text: "Mono" }
    ]
    readonly property var counterSizeChoices: [
        { value: 24, text: "24 px" }, { value: 32, text: "32 px" }, { value: 36, text: "36 px" }, { value: 44, text: "44 px" }, { value: 56, text: "56 px" }
    ]
    readonly property var missingChoices: [
        { value: "dash", text: "Show dash (\u2014)" }, { value: "hide", text: "Hide until read" }
    ]

    onVisibleChanged: reads = 0
    onEditingChanged: {
        const el = elements.find((e) => e.id === editing);
        panel.store.focusElement(el ? el.id : "", el ? el.canvases : []);
    }
    Connections {
        target: panel.store
        function onFlagsRead() {
            if (!panel.visible) return;
            if (panel.reads++ % 10 === 0 && panel.editing === "") panel.load();
        }
        function onElementsChanged() {
            if (panel.visible) panel.load();
        }
        function onElementPickedOnPreview(elementId) {
            if (!panel.visible) return;
            if (elementId !== "" && Object.keys(panel.drafts).length === 0) panel.editing = elementId;
        }
    }

    readonly property var readyTypes: catalogue.filter((f) => f.ready === true)
    function fnOf(id) { for (const f of catalogue) if (f.id === id) return f; return null }
    function presetOf(fnId, pid) { const f = fnOf(fnId); if (!f) return null; for (const p of f.presets) if (p.id === pid) return p; return null }
    function typeName(fnId) { const f = fnOf(fnId); return f ? f.name : fnId }
    function presetName(fnId, pid) { const p = presetOf(fnId, pid); return p ? p.name : pid }
    function closestCounterSize(px) {
        const sizes = [24, 32, 36, 44, 56];
        let best = 36;
        let dist = 9999;
        const n = Number(px) || 36;
        for (const s of sizes) {
            const d = Math.abs(s - n);
            if (d < dist) { dist = d; best = s; }
        }
        return best;
    }
    function syncCounterDefaults(presetId) {
        if (addFn !== "element-counter-row") return;
        const p = presetOf("element-counter-row", presetId);
        const items = p && p.params && Array.isArray(p.params.items) ? p.params.items : [];
        if (items.length > 0) {
            addPfYoutube = items.some((it) => it.platform === "youtube");
            addPfTwitch = items.some((it) => it.platform === "twitch");
            addPfKick = items.some((it) => it.platform === "kick");
            addPfInstagram = items.some((it) => it.platform === "instagram");
            addPfFacebook = items.some((it) => it.platform === "facebook");
            if (addPfCount === 0) addPfYoutube = true;
        } else {
            addPfYoutube = true;
            addPfTwitch = true;
            addPfKick = true;
            addPfInstagram = false;
            addPfFacebook = false;
        }
        addCounterLabel = items.length === 1 && items[0].label ? String(items[0].label) : "";
        addCounterNoun = items.length === 1 && items[0].noun ? String(items[0].noun) : "";
        const st = p && p.params && p.params.style ? p.params.style : {};
        addCounterColour = ["platform", "theme", "mono"].indexOf(st.colourMode) >= 0 ? st.colourMode : "theme";
        addCounterSize = closestCounterSize(st.sizePx);
        addCounterMissing = p && p.params && p.params.missing === "dash" ? "dash" : "hide";
        if (addColourCombo) addColourCombo.pick(addCounterColour);
        if (addSizeCombo) addSizeCombo.pick(addCounterSize);
        if (addMissingCombo) addMissingCombo.pick(addCounterMissing);
    }
    function buildCounterOverrides() {
        const items = [];
        const single = addPfCount === 1;
        const customLabel = addCounterLabel.trim().slice(0, 40);
        const customNoun = addCounterNoun.trim().slice(0, 40);
        const pushItem = (platform, counter, defLabel, defNoun) => {
            const it = { platform: platform, counter: counter };
            const lbl = single ? customLabel : (customLabel !== "" ? customLabel : defLabel);
            if (lbl !== "") it.label = lbl;
            const n = customNoun !== "" ? customNoun : (single ? "" : defNoun);
            if (n !== "") it.noun = n;
            items.push(it);
        };
        if (addPfYoutube) pushItem("youtube", "subscribers", "YouTube", "Subs");
        if (addPfTwitch) pushItem("twitch", "followers", "Twitch", "Followers");
        if (addPfKick) pushItem("kick", "followers", "Kick", "Followers");
        if (addPfInstagram) pushItem("instagram", "followers", "Instagram", "Followers");
        if (addPfFacebook) pushItem("facebook", "followers", "Facebook", "Followers");
        return {
            items: items,
            missing: addCounterMissing === "dash" ? "dash" : "hide",
            style: { colourMode: addCounterColour, sizePx: addCounterSize }
        };
    }
    function counterPlatformsText(el) {
        if (!el || el.function !== "element-counter-row") return "";
        const o = el.overrides || {};
        const p = presetOf(el.function, el.preset);
        const items = Array.isArray(o.items) ? o.items : (p && p.params && Array.isArray(p.params.items) ? p.params.items : []);
        const names = { twitch: "Twitch", youtube: "YouTube", kick: "Kick", instagram: "Instagram", facebook: "Facebook" };
        const seen = [];
        for (const it of items) {
            const label = names[it.platform] || it.platform || "";
            if (label && seen.indexOf(label) < 0) seen.push(label);
        }
        return seen.join(", ");
    }
    function cadenceText(el) {
        const f = fnOf(el.function);
        if (!f || f.editable.indexOf("showEverySec") < 0) return "";
        const p = presetOf(el.function, el.preset);
        const o = el.overrides || {};
        const sec = o.showEverySec !== undefined ? o.showEverySec : (p && p.params ? p.params.showEverySec : 0);
        if (!sec || sec <= 0) return "";
        const mins = Math.round(sec / 60);
        return mins >= 1 ? "Shows every " + mins + " min" : "Shows every " + sec + " s";
    }

    function load() {
        const g = ++gen;
        Api.get("ui/api/elements", (ok, b, err) => {
            if (g !== gen) return;
            error = ok ? "" : "Elements: " + err;
            if (!ok) return;
            catalogue = Array.isArray(b.catalogue) ? b.catalogue : [];
            elements = Array.isArray(b.elements) ? b.elements : [];
            handles = Array.isArray(b.handles) ? b.handles : [];
            images = Array.isArray(b.images) ? b.images : [];
            assetImages = Array.isArray(b.assetImages) ? b.assetImages : [];
            previewUrls = b.previewUrls || null;
            overlaps = b.overlaps && typeof b.overlaps === "object" ? b.overlaps : { H: 0, V: 0 };
            copies = b.copies && typeof b.copies === "object" ? b.copies : { count: 0, counters: 0, ids: [] };
            if (addFn === "" && readyTypes.length) {
                addFn = readyTypes[0].id;
                addPreset = readyTypes[0].presets.length ? readyTypes[0].presets[0].id : "";
                syncCounterDefaults(addPreset);
            }
        });
        loadMovePlan();
    }
    function say(r, okText) {
        const n = r && r.layers && r.layers.note ? r.layers.note : "";
        note = n !== "" ? n : okText;
    }
    function errText(err, r) { return "Not done: " + (r && r.error ? r.error : err) }

    // ---- actions (each on its click) ----
    function add(canvases) {
        if (!canAdd) return false;
        adding = true;
        const body = { function: addFn, preset: addPreset, canvases: canvases };
        if (addFn === "element-counter-row") body.overrides = buildCounterOverrides();
        Api.post("ui/api/elements/add", body, (ok, r, err) => {
            adding = false;
            if (!ok) {
                note = errText(err, r);
                panel.store.say(note);
            } else {
                say(r, "Added " + typeName(addFn) + " to " + canvases.join(" and ") + ".");
                panel.store.say(note);
                panel.store.loadLayers();
            }
            load();
        });
        return true;
    }
    function clearAll() {
        if (clearing || panel.store.live || elements.length === 0) return false;
        clearing = true;
        Api.post("ui/api/elements/clear", {}, (ok, r, err) => {
            clearing = false;
            if (!ok) {
                note = errText(err, r);
                panel.store.say(note);
                load();
                return;
            }
            emptyCanvases = Array.isArray(r.emptyCanvases) ? r.emptyCanvases : [];
            note = r.layers && r.layers.note ? r.layers.note : "Removed all elements.";
            editing = "";
            panel.store.say(note);
            panel.store.loadLayers();
            load();
        });
        return true;
    }
    // Tidy (2026-12-08): one click spreads elements that sit on top of each other (H and V), one Ctrl+Z puts them back.
    function tidy() {
        if (tidying || overlapTotal === 0) return false;
        tidying = true;
        Api.post("ui/api/elements/tidy", {}, (ok, r, err) => {
            tidying = false;
            if (!ok) note = r && r.error === "nothing-to-tidy" ? "Nothing to tidy: no elements overlap." : errText(err, r);
            else {
                const n = r.moved || 0;
                note = "Spread out " + n + " element" + (n === 1 ? "" : "s") + " so none overlap. Press Ctrl+Z to put them back.";
                panel.store.edit.loadEdits();
            }
            panel.store.say(note);
            load();
        });
        return true;
    }
    // Remove copies (2026-12-08): one click removes every element that is a copy of another (the newest stays), one
    // Ctrl+Z puts them all back.
    function removeCopies() {
        if (removingCopies || copyCount === 0) return false;
        removingCopies = true;
        Api.post("ui/api/elements/remove-copies", {}, (ok, r, err) => {
            removingCopies = false;
            if (!ok) note = r && r.error === "no-copies" ? "No copies to remove." : errText(err, r);
            else {
                const n = r.removed || 0;
                note = "Removed " + n + " cop" + (n === 1 ? "y" : "ies") + ". Press Ctrl+Z to put " + (n === 1 ? "it" : "them") + " back.";
                if (editing !== "" && copies.ids.indexOf(editing) >= 0) editing = "";
                panel.store.edit.loadEdits();
            }
            panel.store.say(note);
            load();
        });
        return true;
    }
    function enableLiveCounters() {
        Api.post("ui/api/flags/set", { id: "live-counters", on: true }, (ok, b, err) => {
            if (!ok) { note = "Could not turn on live counters: " + err; return }
            note = "Live counters turned on.";
            panel.store.say(note);
            panel.store.loadFlags();
        });
        return true;
    }
    function remove(el) {
        Api.post("ui/api/elements/remove", { id: el.id }, (ok, r, err) => {
            if (!ok) { note = errText(err, r); load(); return }
            emptyCanvases = Array.isArray(r.emptyCanvases) ? r.emptyCanvases : [];
            note = r.layers && r.layers.note ? r.layers.note : "Removed " + typeName(el.function) + ".";
            if (editing === el.id) editing = "";
            load();
        });
    }
    // E6: offered only while some scene still has the old social ticker or counter layers
    function loadMovePlan() {
        Api.get("ui/api/elements/move-plan", (ok, b, err) => {
            movePlan = ok && b && Array.isArray(b.scenes) && b.scenes.length ? b : null;
        });
    }
    function moveLegacy() {
        if (!movePlan) return false;
        Api.post("ui/api/elements/move-legacy", {}, (ok, r, err) => {
            if (!ok) note = r && r.error === "live-locked" ? "Not done: scenes do not change while live. Move after the stream." : errText(err, r);
            else { note = "Moved. " + r.sentence + (r.note ? " " + r.note : ""); panel.store.loadLayers(); }
            load();
        });
        return true;
    }
    function removeLayers() {
        if (!emptyCanvases.length) return false;
        Api.post("ui/api/elements/remove-layers", { canvases: emptyCanvases }, (ok, r, err) => {
            if (!ok) note = errText(err, r);
            else { note = r.layers && r.layers.note ? r.layers.note : "No layer to remove."; panel.store.loadLayers(); }
            emptyCanvases = [];
        });
        return true;
    }
    function setEnabled(el, on) {
        Api.post("ui/api/elements/enable", { id: el.id, on: on }, (ok, r, err) => {
            note = ok ? (typeName(el.function) + (on ? " is shown." : " is hidden.")) : errText(err, r);
            load();
        });
    }
    function setCanvases(el, cv) {
        if (!cv.length) { note = "An element stays on at least one canvas. Remove it to take it off both."; return }
        const had = el.canvases || [];
        const addingCanvas = cv.some((c) => had.indexOf(c) < 0);
        Api.post("ui/api/elements/update", { id: el.id, canvases: cv }, (ok, r, err) => {
            if (!ok) note = errText(err, r);
            else {
                say(r, typeName(el.function) + " is on " + cv.join(" and ") + ".");
                if (addingCanvas || (r && r.layers && r.layers.added > 0)) panel.store.loadLayers();
            }
            load();
        });
    }
    function draftOf(el) {
        const d = drafts[el.id];
        if (d) return d;
        const o = el.overrides || {};
        const p = presetOf(el.function, el.preset);
        const base = p ? p.params : {};
        const v = (k) => o[k] !== undefined ? o[k] : base[k];
        const plH = el.placements && el.placements.H ? el.placements.H : { x: 0.5, y: 0.5, anchor: "c", scale: 1 };
        const plV = el.placements && el.placements.V ? el.placements.V : { x: 0.5, y: 0.5, anchor: "c", scale: 1 };
        return { preset: el.preset, text: v("text") ?? "", subtext: v("subtext") ?? "", command: v("command") ?? "",
                 every: Math.round((v("showEverySec") ?? 0) / 60), forSec: v("showForSec") ?? 8, group: el.group || "", image: v("image") ?? "",
                 title: v("title") ?? "", subtitle: v("subtitle") ?? "", label: v("label") ?? "", goal: String(v("goal") ?? ""), target: v("target") ?? "",
                 platform: v("platform") ?? "", counter: v("counter") ?? "",
                 hX: Math.round((plH.x !== undefined ? plH.x : 0.5) * 100), hY: Math.round((plH.y !== undefined ? plH.y : 0.5) * 100),
                 hAnchor: plH.anchor || "tl", hScale: Math.round((plH.scale !== undefined ? plH.scale : 1) * 100),
                 vX: Math.round((plV.x !== undefined ? plV.x : 0.5) * 100), vY: Math.round((plV.y !== undefined ? plV.y : 0.5) * 100),
                 vAnchor: plV.anchor || "tl", vScale: Math.round((plV.scale !== undefined ? plV.scale : 1) * 100) };
    }
    function setDraft(el, key, value) {
        const d = Object.assign({}, draftOf(el));
        d[key] = value;
        const all = Object.assign({}, drafts);
        all[el.id] = d;
        drafts = all;
    }
    function dirty(el) { return drafts[el.id] !== undefined }
    function discard(el) { const all = Object.assign({}, drafts); delete all[el.id]; drafts = all; note = "Changes discarded." }
    function save(el) {
        const d = drafts[el.id];
        if (!d) return false;
        const f = fnOf(el.function);
        const ed = f ? f.editable : [];
        const o = Object.assign({}, el.overrides || {});
        if (ed.indexOf("text") >= 0) o.text = d.text;
        if (ed.indexOf("subtext") >= 0) o.subtext = d.subtext;
        if (ed.indexOf("command") >= 0 && d.command !== "") o.command = d.command;
        if (ed.indexOf("showEverySec") >= 0) o.showEverySec = Math.max(0, d.every) * 60;
        if (ed.indexOf("showForSec") >= 0) o.showForSec = d.forSec;
        if (ed.indexOf("image") >= 0 && d.image !== "") o.image = d.image;
        if (ed.indexOf("title") >= 0 && d.title !== "") o.title = d.title;
        if (ed.indexOf("subtitle") >= 0) o.subtitle = d.subtitle;
        if (ed.indexOf("label") >= 0) o.label = d.label;
        if (ed.indexOf("goal") >= 0 && /^[0-9]{1,8}$/.test(d.goal) && Number(d.goal) >= 1) o.goal = Number(d.goal);
        if (ed.indexOf("target") >= 0 && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(d.target)) o.target = d.target;
        if (ed.indexOf("platform") >= 0 && platformChoices.some((c) => c.value === d.platform)) o.platform = d.platform;
        if (ed.indexOf("counter") >= 0 && ["followers", "subscribers"].indexOf(d.counter) >= 0) o.counter = d.counter;
        // a value equal to the style's own is not an override
        const p = presetOf(el.function, d.preset);
        if (p) for (const k of Object.keys(o)) if (JSON.stringify(p.params[k]) === JSON.stringify(o[k])) delete o[k];
        const placements = {};
        if (el.canvases.indexOf("H") >= 0) placements.H = { x: Math.max(0, Math.min(100, d.hX)) / 100, y: Math.max(0, Math.min(100, d.hY)) / 100, anchor: d.hAnchor, scale: Math.max(25, Math.min(300, d.hScale)) / 100 };
        if (el.canvases.indexOf("V") >= 0) placements.V = { x: Math.max(0, Math.min(100, d.vX)) / 100, y: Math.max(0, Math.min(100, d.vY)) / 100, anchor: d.vAnchor, scale: Math.max(25, Math.min(300, d.vScale)) / 100 };
        Api.post("ui/api/elements/update", { id: el.id, preset: d.preset, overrides: o, group: d.group, placements: placements }, (ok, r, err) => {
            if (!ok) { note = errText(err, r); return }
            const all = Object.assign({}, drafts); delete all[el.id]; drafts = all;
            note = "Saved " + typeName(el.function) + ".";
            load();
            panel.store.edit.loadEdits();
        });
        return true;
    }
    function importImage(rel) {
        Api.post("ui/api/elements/import-image", { rel: rel }, (ok, r, err) => {
            note = ok ? "Copied " + rel + " into the element images (the original stays where it is)." : errText(err, r);
            load();
        });
    }
    function openPreview(cv) {
        if (!previewUrls || !previewUrls[cv]) { lastPreview = "no-overlay"; note = "The preview needs the studio engine running."; return false }
        lastPreview = Api.openElementsPreview(previewUrls[cv]);
        note = lastPreview === "opened" || lastPreview === "headless" ? "Preview of " + cv + " opened in the browser (missing counts show a note there only)." : "The preview could not be opened.";
        return true;
    }

    // ---- probe (tests) ----
    function probe() {
        const els = [];
        for (const e of elements) els.push({ id: e.id, function: e.function, preset: e.preset, canvases: e.canvases, enabled: e.enabled !== false, group: e.group || "", dirty: dirty(e), overrides: e.overrides || {}, placements: e.placements || {}, cadence: cadenceText(e), copy: Array.isArray(copies.ids) && copies.ids.indexOf(e.id) >= 0, fields: (fnOf(e.function) || { editable: [] }).editable });
        return { shown: visible, adding: adding, clearing: clearing, tidying: tidying, overlaps: overlaps, tidyEnabled: tidyBtn.enabled, tidyReason: tidyReason.text,
                 copies: copies, copiesText: copiesLine.text, copiesOffered: removeCopiesBtn.visible, copiesEnabled: removeCopiesBtn.enabled,
                 addCustom: { youtube: addPfYoutube, twitch: addPfTwitch, kick: addPfKick, instagram: addPfInstagram, facebook: addPfFacebook, label: addCounterLabel, noun: addCounterNoun, colour: addCounterColour, size: addCounterSize, missing: addCounterMissing }, editing: editing, countersNotice: !liveCountersOn && needsCounters, types: readyTypes.map((f) => ({ id: f.id, presets: f.presets.length })), previews: previewRep.count, elements: els, note: note, error: error,
                 removeLayerOffered: removeLayerBtn.visible, removeAllOffered: removeAllBtn.visible, moveOffered: moveBtn.visible, moveText: movePlan ? movePlan.sentence : "", previewUrls: previewUrls, lastPreview: lastPreview, handles: handles, assetImages: assetImages, images: images };
    }
    // elements-type:<fn>, elements-style:<preset>, elements-add:H|V|both, elements-remove:<i>, elements-clear, elements-enable:<i>:on|off,
    // elements-canvas:<i>:H|V|both, elements-edit:<i>:<key>=<value>, elements-save:<i>, elements-discard:<i>,
    // elements-removelayer, elements-preview:H|V, elements-import:<rel>, elements-open:<i>, elements-enable-counters, elements-tidy,
    // elements-remove-copies, elements-addopt:<youtube|twitch|kick|instagram|facebook>=on|off, elements-addopt:<label|noun>=<text>, elements-addopt:colour=<mode>,
    // elements-addopt:size=<px>, elements-addopt:missing=<dash|hide> (the counter customiser, as its toggles, fields and combos do)
    function probeAction(a) {
        if (!visible) return false;
        const p = String(a).split(":");
        const el = (i) => elements[parseInt(i, 10)] || null;
        switch (p[0]) {
        case "elements-type": { const f = fnOf(p[1]); if (!f || !f.ready) return false; addFn = f.id; addPreset = f.presets.length ? f.presets[0].id : ""; syncCounterDefaults(addPreset); return true }
        case "elements-style": { if (!presetOf(addFn, p[1])) return false; addPreset = p[1]; syncCounterDefaults(addPreset); return true }
        case "elements-add": { const b = p[1] === "H" ? addH : p[1] === "V" ? addV : p[1] === "both" ? addBoth : null; if (!b || !b.enabled) return false; b.clicked(); return true }
        case "elements-remove": { const e = el(p[1]); if (!e) return false; remove(e); return true }
        case "elements-clear": return clearAll();
        case "elements-enable": { const e = el(p[1]); if (!e) return false; setEnabled(e, p[2] === "on"); return true }
        case "elements-canvas": { const e = el(p[1]); if (!e) return false; setCanvases(e, p[2] === "both" ? ["H", "V"] : [p[2]]); return true }
        case "elements-open": { const e = el(p[1]); if (!e) return false; editing = editing === e.id ? "" : e.id; return true }
        case "elements-enable-counters": return enableLiveCounters();
        case "elements-tidy": { if (!tidyBtn.enabled) return false; tidyBtn.clicked(); return true }
        case "elements-remove-copies": { if (!removeCopiesBtn.visible || !removeCopiesBtn.enabled) return false; removeCopiesBtn.clicked(); return true }
        case "elements-addopt": {
            if (addFn !== "element-counter-row") return false;
            const kv = p.slice(1).join(":"); const i = kv.indexOf("="); if (i < 1) return false;
            const k = kv.slice(0, i), v = kv.slice(i + 1);
            if (k === "youtube") { addPfYoutube = v === "on"; return true }
            if (k === "twitch") { addPfTwitch = v === "on"; return true }
            if (k === "kick") { addPfKick = v === "on"; return true }
            if (k === "instagram") { addPfInstagram = v === "on"; return true }
            if (k === "facebook") { addPfFacebook = v === "on"; return true }
            if (k === "label") { addCounterLabel = v; return true }
            if (k === "noun") { addCounterNoun = v; return true }
            if (k === "colour") { if (colourModeChoices.every((c) => c.value !== v)) return false; addCounterColour = v; addColourCombo.pick(v); return true }
            if (k === "size") { const n = parseInt(v, 10); if (counterSizeChoices.every((c) => c.value !== n)) return false; addCounterSize = n; addSizeCombo.pick(n); return true }
            if (k === "missing") { if (v !== "dash" && v !== "hide") return false; addCounterMissing = v; addMissingCombo.pick(v); return true }
            return false;
        }
        case "elements-edit": {
            const e = el(p[1]); if (!e) return false;
            const kv = p.slice(2).join(":"); const i = kv.indexOf("="); if (i < 1) return false;
            const k = kv.slice(0, i), v = kv.slice(i + 1);
            const numKeys = ["every", "forSec", "hX", "hY", "hScale", "vX", "vY", "vScale"];
            setDraft(e, k, numKeys.indexOf(k) >= 0 ? parseInt(v, 10) : v);
            return true
        }
        case "elements-save": { const e = el(p[1]); return e ? save(e) : false }
        case "elements-discard": { const e = el(p[1]); if (!e || !dirty(e)) return false; discard(e); return true }
        case "elements-removelayer": { if (!removeLayerBtn.visible) return false; removeLayerBtn.clicked(); return true }
        case "elements-move": { if (!moveBtn.visible) return false; moveBtn.clicked(); return true }
        case "elements-preview": return openPreview(p[1]);
        case "elements-import": { if (assetImages.indexOf(p.slice(1).join(":")) < 0) return false; importImage(p.slice(1).join(":")); return true }
        }
        return false;
    }

    // ---- a small native style preview (the real look is in the browser preview) ----
    component StylePreview: Rectangle {
        id: sp
        property var fnInfo: null
        property var params: ({})
        readonly property var st: params && params.style ? params.style : ({})
        readonly property string kind: fnInfo ? String(fnInfo.kind || "") : ""
        function sample() {
            const p = params || {};
            if (kind === "counter-row") return "Twitch 339 Followers";
            if (kind === "social-bar") return "@your-handle";
            if (kind === "image-badge") return "Your image";
            if (kind === "goal-bar") return String(p.label || "Goal") + "  320 / " + String(p.goal || 500);
            if (kind === "timer") return (p.mode === "countdown" ? String(p.label || "") + " 4:59" : String(p.label || "") + " 1:02:33").trim();
            if (kind === "ticker") return (p.messages || []).join("  \u2022  ");
            if (kind === "now-playing") return String(p.label || "") + " Song title";
            if (kind === "lower-third") return String(p.title || "") + (p.subtitle ? " | " + p.subtitle : "");
            if (kind === "event-list") return "ViewerOne followed";
            if (kind === "webcam-frame") return "Camera frame";
            if (p.source === "latest-follower" || p.source === "latest-supporter") return String(p.text || "").split("{user}").join("ViewerOne");
            let t = String(p.text || fnInfo && fnInfo.name || "");
            return t.split("{command}").join(String(p.command || "!confetti"));
        }
        width: parent ? parent.width : 200
        height: 44
        radius: st.shape === "pill" ? height / 2 : Math.min(12, st.radiusPx || 0)
        color: st.background === "solid" ? Theme.c.accent : st.background === "glass" ? Theme.c.panel : Theme.c.field
        border.width: 1
        border.color: Theme.c.border
        Text {
            anchors { fill: parent; leftMargin: Theme.sp.m; rightMargin: Theme.sp.m }
            verticalAlignment: Text.AlignVCenter
            elide: Text.ElideRight
            text: { const s = sp.sample(); return sp.st.upper === true ? s.toUpperCase() : s }
            color: sp.st.background === "solid" ? Theme.c.onAccent : sp.st.colourMode === "mono" ? Theme.c.muted : Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
            font.weight: Math.max(100, Math.min(900, sp.st.weight || 700))
            font.italic: sp.st.italic === true
            style: (sp.st.outlinePx || 0) > 0 ? Text.Outline : Text.Normal
            styleColor: Theme.c.bg
        }
    }

    Column {
        id: body
        anchors { left: parent.left; right: parent.right; top: parent.top }
        spacing: Theme.sp.s

        Text {
            visible: panel.error !== ""
            width: body.width
            text: panel.error
            wrapMode: Text.Wrap
            color: Theme.c.danger
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }

        // ---- add ----
        Text { text: "Add an element"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; font.bold: true }
        UCombo {
            id: typeBox
            objectName: "elementsType"
            width: body.width
            label: "Element type"
            model: panel.readyTypes.map((f) => ({ value: f.id, text: f.name }))
            Component.onCompleted: pick(panel.addFn)
            onModelChanged: pick(panel.addFn)
            onChose: (v) => { panel.addFn = v; const f = panel.fnOf(v); panel.addPreset = f && f.presets.length ? f.presets[0].id : ""; panel.syncCounterDefaults(panel.addPreset) }
        }
        Text {
            width: body.width
            text: "Pick a style. The preview shows its font and shape; the real look opens with Preview H or Preview V."
            wrapMode: Text.Wrap
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.caption
        }
        // every style of the chosen type, each with its own preview; the chosen one has the accent edge
        Column {
            width: body.width
            spacing: Theme.sp.xs
            Repeater {
                id: previewRep
                model: { const f = panel.fnOf(panel.addFn); return f ? f.presets : [] }
                delegate: Item {
                    id: pr
                    required property var modelData
                    width: body.width
                    height: 44
                    objectName: "elementsStyle:" + modelData.id
                    StylePreview { fnInfo: panel.fnOf(panel.addFn); params: pr.modelData.params; width: pr.width - 120; anchors.left: parent.left
                        border.color: panel.addPreset === pr.modelData.id ? Theme.c.accent : Theme.c.border; border.width: panel.addPreset === pr.modelData.id ? 2 : 1 }
                    UToggle {
                        checkable: false
                        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                        width: 112
                        text: panel.addPreset === pr.modelData.id ? "Chosen" : "Choose"
                        checked: panel.addPreset === pr.modelData.id
                        onClicked: { panel.addPreset = pr.modelData.id; panel.syncCounterDefaults(pr.modelData.id) }
                    }
                }
            }
        }
        // ---- Customise before adding (element-counter-row) ----
        Column {
            objectName: "elementsCounterCustomiser"
            visible: panel.addFn === "element-counter-row"
            width: body.width
            spacing: Theme.sp.xs
            Text { text: "Customise before adding"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small; font.bold: true }
            Text { text: "Platforms"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.caption }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                UToggle { objectName: "elementsAddPfYoutube"; checkable: false; text: "YouTube"; checked: panel.addPfYoutube; onClicked: panel.addPfYoutube = !panel.addPfYoutube }
                UToggle { objectName: "elementsAddPfTwitch"; checkable: false; text: "Twitch"; checked: panel.addPfTwitch; onClicked: panel.addPfTwitch = !panel.addPfTwitch }
                UToggle { objectName: "elementsAddPfKick"; checkable: false; text: "Kick"; checked: panel.addPfKick; onClicked: panel.addPfKick = !panel.addPfKick }
                UToggle { objectName: "elementsAddPfInstagram"; checkable: false; text: "Instagram"; checked: panel.addPfInstagram; onClicked: panel.addPfInstagram = !panel.addPfInstagram }
                UToggle { objectName: "elementsAddPfFacebook"; checkable: false; text: "Facebook"; checked: panel.addPfFacebook; onClicked: panel.addPfFacebook = !panel.addPfFacebook }
            }
            Text {
                visible: panel.addPfCount === 0
                width: parent.width
                text: "Pick at least one platform to add a counter."
                wrapMode: Text.Wrap
                color: Theme.c.danger
                font.family: Theme.family
                font.pixelSize: Theme.ty.caption
            }
            UField { objectName: "elementsAddLabel"; width: parent.width; label: "Custom label (optional)"; placeholderText: "Blank uses platform name"; text: panel.addCounterLabel; onTextEdited: panel.addCounterLabel = text }
            UField { objectName: "elementsAddNoun"; width: parent.width; label: "Suffix / Noun (optional)"; placeholderText: "Subs, Followers, or blank"; text: panel.addCounterNoun; onTextEdited: panel.addCounterNoun = text }
            UCombo {
                id: addColourCombo
                objectName: "elementsAddColour"
                width: parent.width
                label: "Colour mode"
                model: panel.colourModeChoices
                Component.onCompleted: pick(panel.addCounterColour)
                onChose: (v) => panel.addCounterColour = v
            }
            UCombo {
                id: addSizeCombo
                objectName: "elementsAddSize"
                width: parent.width
                label: "Size (px)"
                model: panel.counterSizeChoices
                Component.onCompleted: pick(panel.addCounterSize)
                onChose: (v) => panel.addCounterSize = v
            }
            UCombo {
                id: addMissingCombo
                objectName: "elementsAddMissing"
                width: parent.width
                label: "When count is empty"
                model: panel.missingChoices
                Component.onCompleted: pick(panel.addCounterMissing)
                onChose: (v) => panel.addCounterMissing = v
            }
        }
        Flow {
            width: body.width
            spacing: Theme.sp.s
            UButton { id: addH; objectName: "elementsAddH"; text: "Add to H"; enabled: panel.canAdd; onClicked: panel.add(["H"]) }
            UButton { id: addV; objectName: "elementsAddV"; text: "Add to V"; enabled: panel.canAdd; onClicked: panel.add(["V"]) }
            UButton { id: addBoth; objectName: "elementsAddBoth"; kind: "primary"; text: "Add to both"; enabled: panel.canAdd; onClicked: panel.add(["H", "V"]) }
        }

        // ---- live-counters off notice ----
        Column {
            visible: !panel.liveCountersOn && panel.needsCounters
            width: body.width
            spacing: Theme.sp.xs
            Text {
                objectName: "elementsCountersNotice"
                width: parent.width
                text: "Live counters are off \u2014 turn them on in Settings > Chat & bots to show real numbers on air."
                wrapMode: Text.Wrap
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            UButton {
                objectName: "elementsEnableCounters"
                text: "Turn on live counters"
                onClicked: panel.enableLiveCounters()
            }
        }

        // ---- E6: the old ticker and counter layers onto the shared Elements layer (one click, the sentence says what changes) ----
        Text {
            objectName: "elementsMoveText"
            width: body.width
            visible: panel.movePlan !== null
            text: panel.movePlan ? panel.movePlan.sentence : ""
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        UButton {
            id: moveBtn
            objectName: "elementsMove"
            visible: panel.movePlan !== null
            text: "Move to Elements"
            onClicked: panel.moveLegacy()
        }

        // ---- what the last click did ----
        Text {
            objectName: "elementsNote"
            width: body.width
            visible: panel.note !== ""
            text: panel.note
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        UButton {
            id: removeLayerBtn
            objectName: "elementsRemoveLayer"
            visible: panel.emptyCanvases.length > 0
            text: "Remove layer Elements " + panel.emptyCanvases.join(" and ")
            onClicked: panel.removeLayers()
        }

        // ---- preview ----
        Flow {
            width: body.width
            spacing: Theme.sp.s
            UButton { objectName: "elementsPreviewH"; text: "Preview H"; enabled: panel.previewUrls !== null; onClicked: panel.openPreview("H") }
            UButton { objectName: "elementsPreviewV"; text: "Preview V"; enabled: panel.previewUrls !== null; onClicked: panel.openPreview("V") }
            UButton { objectName: "elementsLooksLink"; text: "Customise look"; onClicked: panel.looksWanted() } // D517 L3: styles, graphics, alerts
        }

        // ---- on the canvases ----
        Item {
            width: body.width
            height: Math.max(canvasesHead.implicitHeight, removeAllBtn.visible ? removeAllBtn.implicitHeight : 0)
            Text {
                id: canvasesHead
                anchors { left: parent.left; verticalCenter: parent.verticalCenter }
                text: panel.elements.length ? "On your canvases (" + panel.elements.length + ")" : "No elements yet."
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.body
                font.bold: true
            }
            UButton {
                id: removeAllBtn
                objectName: "elementsRemoveAll"
                anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                visible: panel.elements.length > 1
                enabled: !panel.clearing && !panel.store.live
                kind: "danger"
                text: "Remove all"
                onClicked: panel.clearAll()
            }
        }
        // ---- Tidy: spread out elements that sit on top of each other (one click, one Ctrl+Z) ----
        Row {
            width: body.width
            visible: panel.elements.length > 1
            spacing: Theme.sp.s
            UButton {
                id: tidyBtn
                objectName: "elementsTidy"
                anchors.verticalCenter: parent.verticalCenter
                text: "Tidy"
                enabled: !panel.tidying && panel.overlapTotal > 0
                onClicked: panel.tidy()
            }
            Text {
                id: tidyReason
                objectName: "elementsTidyText"
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width - tidyBtn.width - Theme.sp.s
                text: panel.overlapTotal > 0
                    ? "Spread out elements that differ but sit on top of each other (" + panel.overlapTotal + " overlap now)."
                        + (panel.copyCount > 0 ? " Copies are not moved: remove them below." : "") + " Ctrl+Z puts them back."
                    : (panel.copyCount > 0 ? "Nothing that differs overlaps, so there is nothing to tidy. Copies are not moved: remove them below."
                        : "Nothing overlaps now, so there is nothing to tidy.")
                wrapMode: Text.Wrap
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.caption
            }
        }
        // ---- Remove copies: elements that show the same count or content as a newer one (one click, one Ctrl+Z) ----
        Row {
            width: body.width
            visible: panel.elements.length > 1
            spacing: Theme.sp.s
            UButton {
                id: removeCopiesBtn
                objectName: "elementsRemoveCopies"
                anchors.verticalCenter: parent.verticalCenter
                visible: panel.copyCount > 0
                enabled: !panel.removingCopies
                text: "Remove copies"
                onClicked: panel.removeCopies()
            }
            Text {
                id: copiesLine
                objectName: "elementsCopiesText"
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width - (removeCopiesBtn.visible ? removeCopiesBtn.width + Theme.sp.s : 0)
                text: panel.copiesText
                wrapMode: Text.Wrap
                color: panel.copyCount > 0 ? Theme.c.text : Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.caption
            }
        }
        Repeater {
            id: rows
            model: panel.elements
            delegate: Column {
                id: row
                required property var modelData
                required property int index
                readonly property var el: modelData
                readonly property var fn: panel.fnOf(el.function)
                readonly property var d: panel.drafts[el.id] !== undefined ? panel.drafts[el.id] : panel.draftOf(el)
                readonly property bool open: panel.editing === el.id
                readonly property bool isCopy: panel.copies && Array.isArray(panel.copies.ids) && panel.copies.ids.indexOf(el.id) >= 0
                objectName: "elementRow:" + index
                width: body.width
                spacing: Theme.sp.xs
                Text {
                    width: row.width
                    text: {
                        const cad = panel.cadenceText(row.el);
                        const pfs = panel.counterPlatformsText(row.el);
                        const head = pfs !== ""
                            ? "Counter \u2014 " + pfs + " (" + panel.presetName(row.el.function, row.el.preset) + ")"
                            : panel.typeName(row.el.function) + " - " + panel.presetName(row.el.function, row.el.preset);
                        return head
                            + (row.el.group ? " (takes turns in " + row.el.group + ")" : "")
                            + (cad !== "" ? " \u2022 " + cad : "")
                            + (row.isCopy ? " \u2022 Copy of another" : "");
                    }
                    wrapMode: Text.Wrap
                    color: Theme.c.text
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.small
                }
                Flow {
                    width: row.width
                    spacing: Theme.sp.s
                    UToggle { checkable: false; text: "H"; checked: row.el.canvases.indexOf("H") >= 0; onClicked: panel.setCanvases(row.el, (row.el.canvases.indexOf("H") >= 0 ? [] : ["H"]).concat(row.el.canvases.filter((c) => c === "V"))) }
                    UToggle { checkable: false; text: "V"; checked: row.el.canvases.indexOf("V") >= 0; onClicked: panel.setCanvases(row.el, row.el.canvases.filter((c) => c === "H").concat(row.el.canvases.indexOf("V") >= 0 ? [] : ["V"])) }
                    UToggle { checkable: false; text: row.el.enabled !== false ? "Shown" : "Hidden"; checked: row.el.enabled !== false; onClicked: panel.setEnabled(row.el, row.el.enabled === false) }
                    UToggle { checkable: false; text: row.open ? "Close" : "Edit"; checked: row.open; onClicked: panel.editing = row.open ? "" : row.el.id }
                    UButton { text: "Remove"; kind: "danger"; onClicked: panel.remove(row.el) }
                }
                // the editor (opens below its row on the Edit click)
                Column {
                    visible: row.open
                    width: row.width
                    spacing: Theme.sp.xs
                    UCombo {
                        width: row.width
                        label: "Style"
                        model: row.fn ? row.fn.presets.map((p) => ({ value: p.id, text: p.name })) : []
                        Component.onCompleted: pick(row.d.preset)
                        onChose: (v) => panel.setDraft(row.el, "preset", v)
                    }
                    StylePreview { fnInfo: row.fn; params: { const p = panel.presetOf(row.el.function, row.d.preset); return Object.assign({}, p ? p.params : {}, { text: row.d.text, command: row.d.command }) } }
                    UField { visible: row.fn && row.fn.editable.indexOf("text") >= 0; width: row.width; label: "Words"; placeholderText: "Words on screen"; text: row.d.text; onTextEdited: panel.setDraft(row.el, "text", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("subtext") >= 0; width: row.width; label: "Second line"; placeholderText: "Second line"; text: row.d.subtext; onTextEdited: panel.setDraft(row.el, "subtext", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("title") >= 0; width: row.width; label: "Title"; placeholderText: "Big words, like your name or Starting soon"; text: row.d.title; onTextEdited: panel.setDraft(row.el, "title", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("subtitle") >= 0; width: row.width; label: "Second line"; placeholderText: "Smaller words under the title"; text: row.d.subtitle; onTextEdited: panel.setDraft(row.el, "subtitle", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("label") >= 0; width: row.width; label: "Label"; placeholderText: "Small words before it, like Follower goal"; text: row.d.label; onTextEdited: panel.setDraft(row.el, "label", text) }
                    UCombo {
                        visible: row.fn && row.fn.editable.indexOf("platform") >= 0
                        width: row.width
                        label: "Platform"
                        model: panel.platformChoices
                        Component.onCompleted: pick(row.d.platform)
                        onChose: (v) => panel.setDraft(row.el, "platform", v)
                    }
                    UCombo {
                        visible: row.fn && row.fn.editable.indexOf("counter") >= 0
                        width: row.width
                        label: "Counter"
                        model: panel.counterChoices
                        Component.onCompleted: pick(row.d.counter)
                        onChose: (v) => panel.setDraft(row.el, "counter", v)
                    }
                    UField { visible: row.fn && row.fn.editable.indexOf("goal") >= 0; width: row.width; label: "Goal"; placeholderText: "Goal number, like 500"; text: row.d.goal; onTextEdited: panel.setDraft(row.el, "goal", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("target") >= 0; width: row.width; label: "Starts at (24 h, this PC's clock)"; placeholderText: "Start time on this PC's clock, like 20:00"; text: row.d.target; onTextEdited: panel.setDraft(row.el, "target", text) }
                    UField { visible: row.fn && row.fn.editable.indexOf("command") >= 0; width: row.width; label: "Chat command"; placeholderText: "Chat command, like !confetti"; text: row.d.command; onTextEdited: panel.setDraft(row.el, "command", text) }
                    Row {
                        visible: row.fn && row.fn.editable.indexOf("showEverySec") >= 0
                        spacing: Theme.sp.s
                        Text { text: "Show every"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                        USpin { from: 0; to: 60; suffix: " min"; label: "Show every (minutes, 0 = always)"; value: row.d.every; onValueModified: panel.setDraft(row.el, "every", value) }
                        Text { text: "for"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                        USpin { from: 3; to: 60; suffix: " s"; label: "Show for (seconds)"; value: row.d.forSec; onValueModified: panel.setDraft(row.el, "forSec", value) }
                    }
                    UField { width: row.width; label: "Rotation group"; placeholderText: "Rotation group (same name = take turns)"; text: row.d.group; onTextEdited: panel.setDraft(row.el, "group", text.toLowerCase()) }
                    UCombo {
                        visible: row.fn && row.fn.editable.indexOf("image") >= 0
                        width: row.width
                        label: "Image"
                        model: panel.images.map((n) => ({ value: n, text: n }))
                        Component.onCompleted: pick(row.d.image)
                        onChose: (v) => panel.setDraft(row.el, "image", v)
                    }
                    UCombo {
                        visible: row.fn && row.fn.editable.indexOf("image") >= 0 && panel.assetImages.length > 0
                        width: row.width
                        label: "Copy an image from your assets folder"
                        displayText: "Copy an image from your assets folder"
                        model: panel.assetImages.map((n) => ({ value: n, text: n }))
                        onChose: (v) => panel.importImage(v)
                    }
                    Text {
                        visible: row.fn && row.fn.kind === "social-bar"
                        width: row.width
                        text: panel.handles.length ? "Handles come from your profile: " + panel.handles.join(", ") + "." : "No handles in your profile yet, so the bar stays empty."
                        wrapMode: Text.Wrap
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.caption
                    }
                    // ---- Position & size (per enabled canvas) ----
                    Column {
                        visible: row.el.canvases.indexOf("H") >= 0
                        width: row.width
                        spacing: Theme.sp.xs
                        Text { text: "Position & size (H)"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small; font.bold: true }
                        Flow {
                            width: parent.width
                            spacing: Theme.sp.s
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "X"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 0; to: 100; suffix: " %"; label: "Horizontal X (%)"; value: row.d.hX; onValueModified: panel.setDraft(row.el, "hX", value) }
                            }
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "Y"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 0; to: 100; suffix: " %"; label: "Horizontal Y (%)"; value: row.d.hY; onValueModified: panel.setDraft(row.el, "hY", value) }
                            }
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "Size"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 25; to: 300; stepSize: 5; suffix: " %"; label: "Horizontal size (%)"; value: row.d.hScale; onValueModified: panel.setDraft(row.el, "hScale", value) }
                            }
                        }
                        UCombo {
                            width: parent.width
                            label: "Horizontal anchor"
                            model: panel.anchorChoices
                            Component.onCompleted: pick(row.d.hAnchor)
                            onChose: (v) => panel.setDraft(row.el, "hAnchor", v)
                        }
                    }
                    Column {
                        visible: row.el.canvases.indexOf("V") >= 0
                        width: row.width
                        spacing: Theme.sp.xs
                        Text { text: "Position & size (V)"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small; font.bold: true }
                        Flow {
                            width: parent.width
                            spacing: Theme.sp.s
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "X"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 0; to: 100; suffix: " %"; label: "Vertical X (%)"; value: row.d.vX; onValueModified: panel.setDraft(row.el, "vX", value) }
                            }
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "Y"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 0; to: 100; suffix: " %"; label: "Vertical Y (%)"; value: row.d.vY; onValueModified: panel.setDraft(row.el, "vY", value) }
                            }
                            Row {
                                spacing: Theme.sp.xs
                                Text { text: "Size"; anchors.verticalCenter: parent.verticalCenter; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                                USpin { from: 25; to: 300; stepSize: 5; suffix: " %"; label: "Vertical size (%)"; value: row.d.vScale; onValueModified: panel.setDraft(row.el, "vScale", value) }
                            }
                        }
                        UCombo {
                            width: parent.width
                            label: "Vertical anchor"
                            model: panel.anchorChoices
                            Component.onCompleted: pick(row.d.vAnchor)
                            onChose: (v) => panel.setDraft(row.el, "vAnchor", v)
                        }
                    }
                    Row {
                        spacing: Theme.sp.s
                        UButton { kind: "primary"; text: "Save"; enabled: panel.dirty(row.el); onClicked: panel.save(row.el) }
                        UButton { text: "Discard"; enabled: panel.dirty(row.el); onClicked: panel.discard(row.el) }
                    }
                }
            }
        }
    }
}
