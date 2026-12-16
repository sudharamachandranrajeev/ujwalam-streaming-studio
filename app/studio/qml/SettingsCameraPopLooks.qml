// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Camera pop looks (D517, L2): the camera pop effects and the frame (services/looks/effects.mjs through
// ui/api/look-settings/effects?page=camera-pops). Which pop plays: the switches on Settings > Camera, "Only the selected one",
// "Random from the ticked" or "Random from all". The spotlight, takeover and freeze come with big moments and are never picked here. Each
// pop has its own speed and strength controls inside safe ranges (entrances under 600 ms, exits under 400 ms). A change
// saves at once (D332) and the next pop uses it, also on air. Previews are drawn by the engine off air.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: cl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "camera-pops"
    property bool loaded: false
    property int gen: 0
    property var view: null           // GET ui/api/look-settings/effects?page=camera-pops
    property var detail: null
    property string sel: ""
    property var previews: ({})
    property bool wantRandom: false
    property string info: ""
    property int editGen: 0
    readonly property var items: view && view.items ? view.items : []
    readonly property var ticked: view && view.choice ? view.choice.ticked : []
    readonly property string mode: wantRandom ? "random" : view && view.choice ? view.choice.mode : "switches"
    readonly property bool shown: box.page === "Camera pop looks" && box.opened
    onShownChanged: if (shown) load()

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get("ui/api/look-settings/effects?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Camera pop looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            seedPreviews();
            if (sel !== "") open(sel);
        });
    }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) { Api.post("ui/api/look-settings/effects/preview", { page: pageId, id: id }, (ok, b) => { if (ok) setPreview(id, b) }) }
    // previews on demand only: a cached one (state "ready") is fetched at once (no render); the others wait for a click
    readonly property var waitingStates: ["queued", "rendering", "after-stream", "engine-busy"]
    function hasFrames(id) { const p = previews[id]; return !!p && Array.isArray(p.frames) && p.frames.length > 0 }
    function seedPreviews() {
        for (const it of items) {
            if (hasFrames(it.id) && it.preview === "ready") continue;
            if (it.preview === "ready" || waitingStates.indexOf(it.preview) >= 0) askPreview(it.id);
            else setPreview(it.id, { state: it.preview || "none" });
        }
    }
    function askPreviews() { for (const it of items) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) askPreview(it.id) } }
    function pending() { for (const it of items) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) return true } return false }
    function open(id) {
        sel = id;
        const g = gen;
        Api.get("ui/api/look-settings/effects/item?page=" + pageId + "&id=" + encodeURIComponent(id), (ok, b, err) => {
            if (g !== gen || id !== sel) return;
            if (!ok) { info = "Could not open it: " + errText(b, err); return }
            detail = b;
            editGen++;
        });
    }
    function choose(body, done) {
        info = "";
        Api.post("ui/api/look-settings/effects/choice", Object.assign({ page: pageId, group: "pops" }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            view = Object.assign({}, view, { choice: b.choice });
            wantRandom = false;
            info = done;
        });
    }
    function mixIds() { return items.filter(i => i.pickable).map(i => i.id) }
    readonly property string selectedName: { if (mode !== "fixed" || !ticked.length) return ""; for (const i of items) if (i.id === ticked[0]) return i.name; return "" }
    function tickAll() { const t = mixIds(); if (t.length) choose({ mode: "random", ticked: t }, "Saved. Every pop is ticked.") }
    function untickAll() { if (ticked.length > 1) choose({ mode: "random", ticked: [ticked[0]] }, "Saved. One pop stays ticked: random needs at least one.") }
    function setMode(m) {
        if (m === "all") { tickAll(); return }
        if (m === "switches") { wantRandom = false; choose({ mode: "switches" }, "Saved. The switches on Settings > Camera decide again."); return }
        if (m === "fixed") {
            if (ticked.length) { choose({ mode: "fixed", ticked: [ticked[0]] }, "Saved. The next pop uses it."); return }
            wantRandom = false; info = "Click Select on the pop you want."; return
        }
        if (ticked.length) { choose({ mode: "random", ticked: ticked }, "Saved. Each pop is one of the ticked, never the same one twice in a row."); return }
        wantRandom = true;
        info = "Tick at least one pop below. Each pop then is one of them at random.";
    }
    function use(id) { choose({ mode: "fixed", ticked: [id] }, "Saved. The next pop uses it.") }
    function tick(id, on) {
        const t = ticked.filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick another choice above."; load(); return }
        choose({ mode: "random", ticked: t }, "Saved.");
    }
    function setValue(key, value) { const p = {}; p[key] = value; save({ op: "save", params: p }) }
    function save(body) {
        if (sel === "") return;
        const id = sel;
        info = "";
        Api.post("ui/api/look-settings/effects/item", Object.assign({ page: pageId, id: id }, body), (ok, b, err) => {
            if (id !== sel) return;
            if (!ok) { info = "Not saved: " + errText(b, err); open(id); return }
            detail = b;
            if (body.op === "reset") editGen++;
            if (b.preview) { if (b.preview.state === "ready") askPreview(id); else setPreview(id, b.preview) }
            info = "Saved. The next pop uses it, also while live.";
            load();
        });
    }
    Timer {
        interval: 3000
        repeat: true
        running: cl.shown && cl.loaded && cl.pending()
        onTriggered: cl.askPreviews()
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        objectName: "poplookChoiceCard"
        title: "WHICH POP PLAYS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            PlayModePicker {
                objectName: "poplookPicker"
                idPrefix: "poplookMode:"
                textName: "poplookModeText"
                loaded: cl.loaded
                mode: cl.mode
                hasSwitches: true
                switchesSentence: "The pop effect switches on Settings > Camera decide which pops play, as before."
                wantRandom: cl.wantRandom
                selectedName: cl.selectedName
                tickedCount: cl.ticked.length
                totalCount: cl.mixIds().length
                where: "Every camera pop"
                verb: "is"
                noun: "pop"
                extra: "Big moments still add the spotlight, takeover or freeze."
                onPick: m => cl.setMode(m)
                onTickAll: cl.tickAll()
                onUntickAll: cl.untickAll()
            }
            Text {
                objectName: "poplookInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: cl.info
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    UCard {
        objectName: "poplookItemsCard"
        title: "POPS AND FRAME"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Each pop on a test camera, drawn by the engine with your values (only off air). Click Show preview to draw one." }
            Flow {
                objectName: "poplookItems"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: cl.items
                    delegate: LookPreviewCard {
                        id: card
                        required property var modelData
                        readonly property bool inUse: cl.mode === "fixed" && cl.ticked.indexOf(modelData.id) >= 0
                        name: modelData.name
                        preview: cl.previews[modelData.id] || null
                        selected: inUse || (cl.mode === "random" && cl.ticked.indexOf(modelData.id) >= 0)
                        Quiet { text: card.inUse ? "Selected" : (card.modelData.help || ""); color: card.inUse ? Theme.c.text : Theme.c.muted }
                        UButton {
                            objectName: "poplookUse:" + card.modelData.id
                            visible: card.modelData.pickable && cl.mode !== "random"
                            text: card.inUse ? "Selected" : "Select"
                            enabled: !card.inUse
                            onClicked: cl.use(card.modelData.id)
                        }
                        UCheckbox {
                            objectName: "poplookTick:" + card.modelData.id
                            visible: card.modelData.pickable && cl.mode === "random"
                            text: "In the random mix"
                            checked: cl.ticked.indexOf(card.modelData.id) >= 0
                            onClicked: { cl.tick(card.modelData.id, checked); checked = Qt.binding(() => cl.ticked.indexOf(card.modelData.id) >= 0) }
                        }
                        UButton {
                            objectName: "poplookShow:" + card.modelData.id
                            visible: !cl.hasFrames(card.modelData.id)
                            text: "Show preview"
                            enabled: !cl.previews[card.modelData.id] || cl.waitingStates.indexOf(cl.previews[card.modelData.id].state) < 0
                            onClicked: cl.askPreview(card.modelData.id)
                        }
                        UButton {
                            objectName: "poplookEdit:" + card.modelData.id
                            text: cl.sel === card.modelData.id ? "Changing below" : "Change"
                            onClicked: cl.open(card.modelData.id)
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "poplookEditCard"
        title: cl.detail ? "CHANGE: " + String(cl.detail.name).toUpperCase() : "CHANGE A POP"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !cl.detail; text: "Click Change on a pop to set its speed, size and strength." }
            Quiet { visible: !!cl.detail && !!cl.detail.help; text: cl.detail && cl.detail.help ? cl.detail.help : "" }
            Repeater {
                model: cl.detail && cl.detail.controls.length > 0 ? [cl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: cl.detail.controls
                    values: cl.detail.values
                    defaults: cl.detail.defaults
                    overridden: cl.detail.overridden
                    onChanged: (key, value) => cl.setValue(key, value)
                    onReset: cl.save({ op: "reset" })
                }
            }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, mode: mode, ticked: ticked,
            items: items.map(i => ({ id: i.id, pickable: i.pickable, changed: i.changed, preview: previews[i.id] ? previews[i.id].state : null })),
            edit: detail ? { id: detail.id, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden } : null };
    }
    // settings-poplook-mode:<switches|fixed|random|all> | -use:<id> | -tick:<id>:on|off | -edit:<id> | -set:<key>:<json> | -reset
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        switch (verb) {
        case "settings-poplook-mode": if (["switches", "fixed", "random", "all"].indexOf(arg) < 0) return false; setMode(arg); return true;
        case "settings-poplook-use": use(arg); return true;
        case "settings-poplook-tick": { const j = arg.lastIndexOf(":"); tick(arg.slice(0, j), arg.slice(j + 1) === "on"); return true }
        case "settings-poplook-edit": open(arg); return true;
        case "settings-poplook-show": askPreview(arg); return true;
        case "settings-poplook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-poplook-reset": save({ op: "reset" }); return true;
        }
        return false;
    }
}
