// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Transition looks (D517, L1): every scene transition as a look (services/looks/transitions.mjs through
// ui/api/look-settings/transitions). Per canvas (main and portrait): "Only the selected one" is the canvas transition in the
// project (the same route as the Transitions panel, so there is one source of truth), or "Random from the ones ticked"
// plays a ticked one at every scene switch (never Move). Each look has only the controls its type really takes; a
// change saves at once (D332) and, for the canvas's own transition, applies at once. Previews: a short loop of A -> B.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: tl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    property bool loaded: false
    property int gen: 0
    property string canvas: "h"
    property var view: null           // GET ui/api/look-settings/transitions?canvas=
    property var detail: null         // GET .../transitions/item (the look being changed)
    property string sel: ""           // its id
    property var previews: ({})       // item id -> preview answer (per canvas: cleared on a canvas change)
    property bool wantRandom: false   // "Random" clicked while nothing is ticked yet
    property string info: ""
    property int editGen: 0           // a new set of controls (another look, or after a reset)
    readonly property var items: view && view.items ? view.items : []
    readonly property var ticked: view && view.choice ? view.choice.ticked : []
    readonly property bool random: wantRandom || (!!view && !!view.choice && view.choice.mode === "random")
    readonly property string currentName: { for (const i of items) if (i.id === currentId) return i.name; return "" }
    readonly property string currentId: view && view.current && view.current.id ? view.current.id : ""
    readonly property bool shown: box.page === "Transition looks" && box.opened
    onShownChanged: if (shown) load()

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get("ui/api/look-settings/transitions?canvas=" + canvas, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok || !b.available) { info = "Transition looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            askPreviews();
            if (sel !== "") open(sel);
        });
    }
    function setCanvas(c) { if (c === canvas) return; canvas = c; previews = ({}); wantRandom = false; detail = null; sel = ""; info = ""; load() }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) {
        const c = canvas;
        Api.post("ui/api/look-settings/transitions/preview", { canvas: c, id: id }, (ok, b) => { if (ok && c === canvas) setPreview(id, b) });
    }
    function askPreviews() {
        for (const it of items) {
            const cur = previews[it.id];
            if (cur && (cur.state === "ready" || cur.state === "failed" || cur.state === "none")) continue;
            askPreview(it.id);
        }
    }
    function pending() { for (const it of items) { const p = previews[it.id]; if (!p || ["queued", "rendering", "after-stream"].indexOf(p.state) >= 0) return true } return false }
    function open(id) {
        sel = id;
        const g = gen, c = canvas;
        Api.get("ui/api/look-settings/transitions/item?canvas=" + c + "&id=" + encodeURIComponent(id), (ok, b, err) => {
            if (g !== gen || c !== canvas || id !== sel) return;
            if (!ok) { info = "Could not open it: " + errText(b, err); return }
            detail = b;
            editGen++;
        });
    }
    // the Settings > Transitions page shows the same project transition: it reloads when it has no change of its own
    function after() { if (box.transitionsChanged) box.transitionsChanged() }
    function choose(body, done) {
        info = "";
        Api.post("ui/api/look-settings/transitions/choice", Object.assign({ canvas: canvas }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); return }
            view = Object.assign({}, view, { choice: b.choice, current: Object.assign({}, view.current, b.current) });
            wantRandom = false;
            info = done;
            after();
            if (sel !== "") open(sel);
        });
    }
    function use(id) { choose({ mode: "fixed", use: id }, "Saved. It plays at the next scene switch.") }
    // the looks that can be in the random mix (Move never is)
    function mixIds() { return items.filter(i => i.available && i.randomOk).map(i => i.id) }
    function tickAll() { const t = mixIds(); if (t.length) choose({ mode: "random", ticked: t }, "Saved. Every look in the mix is ticked.") }
    function untickAll() { if (ticked.length > 1) choose({ mode: "random", ticked: [ticked[0]] }, "Saved. One look stays ticked: random needs at least one.") }
    function setMode(m) {
        if (m === "all") { tickAll(); return }
        if (m === "fixed") { wantRandom = false; if (view && view.choice && view.choice.mode === "random") choose({ mode: "fixed" }, "Saved. The canvas plays its own transition again."); return }
        if (ticked.length) choose({ mode: "random" }, "Saved. Each scene switch plays one of the ticked looks.");
        else { wantRandom = true; info = "Tick at least one look below. Each scene switch then plays one of them at random." }
    }
    function tick(id, on) {
        const t = ticked.filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick Only the selected one."; load(); return }
        choose({ mode: "random", ticked: t }, "Saved.");
    }
    function setValue(key, value) {
        const p = {}; p[key] = value;
        save({ op: "save", params: p });
    }
    function save(body) {
        if (sel === "") return;
        const id = sel, c = canvas;
        info = "";
        Api.post("ui/api/look-settings/transitions/item", Object.assign({ canvas: c, id: id }, body), (ok, b, err) => {
            if (c !== canvas || id !== sel) return;
            if (!ok) { info = "Not saved: " + errText(b, err); open(id); return }
            detail = b;
            if (body.op === "reset") editGen++;
            if (b.preview) setPreview(id, b.preview); else askPreview(id);
            info = b.current ? "Saved. The canvas uses it from the next scene switch." : "Saved.";
            if (b.current) after();
        });
    }
    Timer { // while a preview is on its way: ask again every few seconds (only while the page is shown)
        interval: 3000
        repeat: true
        running: tl.shown && tl.loaded && tl.pending()
        onTriggered: tl.askPreviews()
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        objectName: "trlookChoiceCard"
        title: "WHICH TRANSITION PLAYS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                UToggle { objectName: "trlookCanvas:h"; text: "Main canvas"; checked: tl.canvas === "h"; onClicked: { tl.setCanvas("h"); checked = Qt.binding(() => tl.canvas === "h") } }
                UToggle { objectName: "trlookCanvas:v"; text: "Portrait canvas"; checked: tl.canvas === "v"; onClicked: { tl.setCanvas("v"); checked = Qt.binding(() => tl.canvas === "v") } }
            }
            PlayModePicker {
                objectName: "trlookPicker"
                idPrefix: "trlookMode:"
                textName: "trlookModeText"
                loaded: tl.loaded
                mode: tl.random ? "random" : "fixed"
                wantRandom: tl.wantRandom
                selectedName: tl.currentName
                tickedCount: tl.ticked.length
                totalCount: tl.mixIds().length
                where: "Every scene switch"
                noun: "look"
                extra: "Move is never in the random mix. A scene with its own transition keeps it."
                onPick: m => tl.setMode(m)
                onTickAll: tl.tickAll()
                onUntickAll: tl.untickAll()
            }
            Text {
                objectName: "trlookInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: tl.info
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    UCard {
        objectName: "trlookItemsCard"
        title: "LOOKS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Previews are drawn with the same formulas as the engine on two test pictures. Stingers and imported clips show frames from their own video." }
            Flow {
                objectName: "trlookItems"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: tl.items
                    delegate: LookPreviewCard {
                        id: card
                        required property var modelData
                        readonly property bool inUse: !tl.random && tl.currentId === modelData.id
                        name: modelData.name
                        preview: tl.previews[modelData.id] || null
                        selected: inUse || (tl.random && tl.ticked.indexOf(modelData.id) >= 0)
                        Quiet {
                            text: !card.modelData.available ? "Not available: " + (card.modelData.reason || "the engine does not have it.")
                                : card.inUse ? "Selected" : (card.modelData.help || "")
                            color: card.inUse ? Theme.c.text : Theme.c.muted
                        }
                        UButton {
                            objectName: "trlookUse:" + card.modelData.id
                            visible: !tl.random
                            text: card.inUse ? "Selected" : "Select"
                            enabled: card.modelData.available && !card.inUse
                            onClicked: tl.use(card.modelData.id)
                        }
                        UCheckbox {
                            objectName: "trlookTick:" + card.modelData.id
                            visible: tl.random && card.modelData.randomOk
                            text: "In the random mix"
                            enabled: card.modelData.available
                            checked: tl.ticked.indexOf(card.modelData.id) >= 0
                            onClicked: { tl.tick(card.modelData.id, checked); checked = Qt.binding(() => tl.ticked.indexOf(card.modelData.id) >= 0) }
                        }
                        Quiet { visible: tl.random && !card.modelData.randomOk; text: "Never in the random mix." }
                        UButton {
                            objectName: "trlookEdit:" + card.modelData.id
                            text: tl.sel === card.modelData.id ? "Changing below" : "Change"
                            enabled: card.modelData.available
                            onClicked: tl.open(card.modelData.id)
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "trlookEditCard"
        title: tl.detail ? "CHANGE: " + String(tl.detail.name).toUpperCase() : "CHANGE A LOOK"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !tl.detail; text: "Click Change on a look to set its length, direction and other settings." }
            Quiet { visible: !!tl.detail && !!tl.detail.note; text: tl.detail && tl.detail.note ? tl.detail.note : "" }
            Quiet { visible: !!tl.detail && tl.detail.controls.length === 0; text: "This look has nothing to set." }
            Quiet {
                visible: !!tl.detail && tl.detail.current
                text: "This is the canvas's own transition: a change applies to it at once (not while live)."
            }
            Repeater { // made again for each look and after a reset, so every list shows the value it has now
                model: tl.detail && tl.detail.controls.length > 0 ? [tl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: tl.detail.controls
                    values: tl.detail.values
                    defaults: tl.detail.defaults
                    overridden: tl.detail.overridden
                    onChanged: (key, value) => tl.setValue(key, value)
                    onReset: tl.save({ op: "reset" })
                }
            }
        }
    }

    function probe() {
        return { loaded: loaded, canvas: canvas, mode: random ? "random" : "fixed", current: currentId, ticked: ticked, info: info,
            items: items.map(i => ({ id: i.id, available: i.available, randomOk: i.randomOk,
                preview: previews[i.id] ? previews[i.id].state : null, frames: previews[i.id] && previews[i.id].frames ? previews[i.id].frames.length : 0 })),
            edit: detail ? { id: detail.id, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, current: !!detail.current } : null };
    }
    // settings-trlook-canvas:h | -mode:random | -use:<id> | -tick:<id>:on|off | -edit:<id> | -set:<key>:<json> | -reset
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : a.slice(i + 1);
        switch (verb) {
        case "settings-trlook-canvas": if (arg !== "h" && arg !== "v") return false; setCanvas(arg); return true;
        case "settings-trlook-mode": if (arg !== "fixed" && arg !== "random" && arg !== "all") return false; setMode(arg); return true;
        case "settings-trlook-use": use(arg); return true;
        case "settings-trlook-tick": { const j = arg.lastIndexOf(":"); tick(arg.slice(0, j), arg.slice(j + 1) === "on"); return true }
        case "settings-trlook-edit": open(arg); return true;
        case "settings-trlook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(decodeURIComponent(arg.slice(j + 1))) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-trlook-reset": save({ op: "reset" }); return true;
        }
        return false;
    }
}
