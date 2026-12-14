// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Game effect looks (D517, L2): the live game effects, their looks (Esports, Neon, Fire) and the user's own
// colour sets (services/looks/effects.mjs through ui/api/look-settings/effects?page=game-effects). Which look plays: the
// on/off switches on Settings > Game effects, "Only the selected one", "Random from the ticked" or "Random from all" (never the same one twice in a
// row). The big-moment burst has the same choice. Each effect has only the controls its schema allows; a flash strength
// only goes down (3 flashes a second rule). A change saves at once (D332) and plays from the next effect, also on air.
// Previews are drawn by the engine off air.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: gl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "game-effects"
    property bool loaded: false
    property int gen: 0
    property var view: null           // GET ui/api/look-settings/effects?page=game-effects
    property var detail: null         // GET .../effects/item (the one being changed)
    property string sel: ""
    property var previews: ({})       // item id -> preview answer
    property var want: ({})           // group -> "random" clicked while nothing is ticked yet
    property string info: ""
    property int editGen: 0
    property string setName: ""
    readonly property var effects: view && view.effects ? view.effects : []
    readonly property var looks: view && view.looks ? view.looks : []
    readonly property var moment: view && view.moment ? view.moment : []
    readonly property bool shown: box.page === "Game effect looks" && box.opened
    onShownChanged: if (shown) load()

    function choiceOf(group) { return view && view.choices ? view.choices[group] : null }
    function modeOf(group) { if (want[group]) return "random"; const c = choiceOf(group); return c ? c.mode : "switches" }
    function tickedOf(group) { const c = choiceOf(group); return c ? c.ticked : [] }
    // Settings previews while the studio runs (D527): the overlay page a look plays on, opened in the browser (127.0.0.1
    // only, never on air). It works beside a running studio; the engine previews above wait until the engine stops.
    property string lastBrowser: ""
    function openBrowser(id, cv) {
        Api.get("ui/api/overlay-preview?page=" + pageId + "&id=" + encodeURIComponent(id) + "&canvas=" + cv, (ok, b, err) => {
            if (!ok) { lastBrowser = b && b.error ? b.error : "failed"; info = errText(b, err); return }
            lastBrowser = Api.openOverlayPreview(b.url);
            info = lastBrowser === "opened" || lastBrowser === "headless" ? "Preview " + cv.toUpperCase() + " opened in your browser (not on air)." : "The preview could not be opened.";
        });
    }
    component BrowserRow: Row {
        id: br
        required property string itemId
        spacing: Theme.sp.s
        UButton { objectName: "gfxlookPreviewH:" + br.itemId; text: "Preview H"; tip: "Opens this effect playing with your values in your browser, horizontal. Works while the studio runs; nothing goes on air."; onClicked: gl.openBrowser(br.itemId, "h") }
        UButton { objectName: "gfxlookPreviewV:" + br.itemId; text: "Preview V"; tip: "Opens this effect playing with your values in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: gl.openBrowser(br.itemId, "v") }
    }

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get("ui/api/look-settings/effects?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Game effect looks are not available: " + errText(b, err); return }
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
        for (const it of looks.concat(effects)) {
            if (hasFrames(it.id) && it.preview === "ready") continue;
            if (it.preview === "ready" || waitingStates.indexOf(it.preview) >= 0) askPreview(it.id);
            else setPreview(it.id, { state: it.preview || "none" });
        }
    }
    function askPreviews() { for (const it of looks.concat(effects)) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) askPreview(it.id) } }
    function pending() { for (const it of looks.concat(effects)) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) return true } return false }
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
    function choose(group, body, done) {
        info = "";
        Api.post("ui/api/look-settings/effects/choice", Object.assign({ page: pageId, group: group }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            const ch = Object.assign({}, view.choices); ch[group] = b.choice;
            view = Object.assign({}, view, { choices: ch });
            const w = Object.assign({}, want); delete w[group]; want = w;
            info = done;
        });
    }
    function setMode(group, m) {
        if (m === "all") { tickAll(group); return }
        if (m === "switches") { choose(group, { mode: "switches" }, "Saved. The on/off switches on Game effects decide again."); return }
        const t = tickedOf(group);
        if (m === "fixed") {
            if (t.length) { choose(group, { mode: "fixed", ticked: [t[0]] }, "Saved. It plays from the next effect."); return }
            info = "Click Select on the one you want."; return
        }
        if (t.length) { choose(group, { mode: "random", ticked: t }, "Saved. Each time one of the ticked plays, never the same one twice in a row."); return }
        const w = Object.assign({}, want); w[group] = true; want = w;
        info = "Tick at least one below. Each time one of them then plays at random.";
    }
    function use(group, id) { choose(group, { mode: "fixed", ticked: [id] }, "Saved. It plays from the next effect.") }
    function tick(group, id, on) {
        const t = tickedOf(group).filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick another choice above."; load(); return }
        choose(group, { mode: "random", ticked: t }, "Saved.");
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
            info = "Saved. It plays from the next effect, also while live.";
            load();
        });
    }
    function saveSet() {
        if (sel === "") return;
        info = "";
        Api.post("ui/api/look-settings/effects/sets", { op: "save", name: setName, from: sel }, (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); return }
            setName = "";
            info = "Saved as a colour set. Use it or tick it like a look.";
            load();
        });
    }
    function deleteSet(id) {
        info = "";
        Api.post("ui/api/look-settings/effects/sets", { op: "delete", id: id }, (ok, b, err) => {
            if (!ok) { info = "Not deleted: " + errText(b, err); return }
            if (sel === id) { sel = ""; detail = null }
            info = "Colour set deleted.";
            load();
        });
    }
    Timer { // while a preview is on its way: ask again every few seconds (only while the page is shown)
        interval: 3000
        repeat: true
        running: gl.shown && gl.loaded && gl.pending()
        onTriggered: gl.askPreviews()
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    // the ids that can be in the random mix of a group
    function groupIds(group) { return (group === "looks" ? looks : group === "moment" ? moment : effects).map(i => i.id) }
    function nameOf(group, id) {
        for (const i of (group === "looks" ? looks : group === "moment" ? moment : effects)) if (i.id === id) return i.name;
        return "";
    }
    function tickAll(group) { const t = groupIds(group); if (t.length) choose(group, { mode: "random", ticked: t }, "Saved. Everything is ticked.") }
    function untickAll(group) { const t = tickedOf(group); if (t.length > 1) choose(group, { mode: "random", ticked: [t[0]] }, "Saved. One stays ticked: random needs at least one.") }
    component ModeRow: PlayModePicker {
        id: mr
        required property string group
        idPrefix: "gfxlookMode:" + group + ":"
        textName: "gfxlookModeText:" + group
        loaded: gl.loaded
        mode: gl.modeOf(group)
        wantRandom: !!gl.want[group]
        hasSwitches: true
        switchesSentence: group === "looks" ? "The look switches on Settings > Game effects decide, as before." : "The on/off switches on Settings > Game effects decide which burst plays, as before."
        selectedName: gl.modeOf(group) === "fixed" && gl.tickedOf(group).length ? gl.nameOf(group, gl.tickedOf(group)[0]) : ""
        tickedCount: gl.tickedOf(group).length
        totalCount: gl.groupIds(group).length
        where: group === "looks" ? "Every effect" : "Each big moment"
        verb: group === "looks" ? "uses" : "plays"
        noun: group === "looks" ? "look" : "burst"
        onPick: m => gl.setMode(group, m)
        onTickAll: gl.tickAll(group)
        onUntickAll: gl.untickAll(group)
    }

    UCard {
        objectName: "gfxlookChoiceCard"
        title: "WHICH LOOK PLAYS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "looks" }
            Text {
                objectName: "gfxlookInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: gl.info
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    UCard {
        objectName: "gfxlookLooksCard"
        title: "LOOKS AND COLOUR SETS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "A look sets the colours of every effect. Change one to pick other theme colours, then save them as your own colour set." }
            Flow {
                objectName: "gfxlookLooks"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: gl.looks
                    delegate: LookPreviewCard {
                        id: lcard
                        required property var modelData
                        readonly property bool inUse: gl.modeOf("looks") === "fixed" && gl.tickedOf("looks").indexOf(modelData.id) >= 0
                        name: modelData.name
                        preview: gl.previews[modelData.id] || null
                        selected: inUse || (gl.modeOf("looks") === "random" && gl.tickedOf("looks").indexOf(modelData.id) >= 0)
                        Quiet { text: lcard.inUse ? "Selected" : lcard.modelData.group === "set" ? "Your colour set" : (lcard.modelData.changed ? "Changed" : "As shipped"); color: lcard.inUse ? Theme.c.text : Theme.c.muted }
                        UButton {
                            objectName: "gfxlookUse:" + lcard.modelData.id
                            visible: gl.modeOf("looks") !== "random"
                            text: lcard.inUse ? "Selected" : "Select"
                            enabled: !lcard.inUse
                            onClicked: gl.use("looks", lcard.modelData.id)
                        }
                        UCheckbox {
                            objectName: "gfxlookTick:" + lcard.modelData.id
                            visible: gl.modeOf("looks") === "random"
                            text: "In the random mix"
                            checked: gl.tickedOf("looks").indexOf(lcard.modelData.id) >= 0
                            onClicked: { gl.tick("looks", lcard.modelData.id, checked); checked = Qt.binding(() => gl.tickedOf("looks").indexOf(lcard.modelData.id) >= 0) }
                        }
                        UButton {
                            objectName: "gfxlookShow:" + lcard.modelData.id
                            visible: !gl.hasFrames(lcard.modelData.id)
                            text: "Show preview"
                            enabled: !gl.previews[lcard.modelData.id] || gl.waitingStates.indexOf(gl.previews[lcard.modelData.id].state) < 0
                            onClicked: gl.askPreview(lcard.modelData.id)
                        }
                        UButton {
                            objectName: "gfxlookEdit:" + lcard.modelData.id
                            text: gl.sel === lcard.modelData.id ? "Changing below" : (lcard.modelData.group === "set" ? "Colours" : "Change")
                            onClicked: gl.open(lcard.modelData.id)
                        }
                        BrowserRow { itemId: lcard.modelData.id }
                        UButton {
                            objectName: "gfxlookDelete:" + lcard.modelData.id
                            visible: lcard.modelData.group === "set"
                            text: "Delete set"
                            onClicked: gl.deleteSet(lcard.modelData.id)
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "gfxlookMomentCard"
        title: "BIG MOMENT BURST"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "moment" }
            Quiet { text: "The burst that plays on a big moment. With the switches, the effects pool picks one of those switched on." }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                Repeater {
                    model: gl.moment
                    delegate: Row {
                        id: mrow
                        required property var modelData
                        spacing: Theme.sp.s
                        UButton {
                            objectName: "gfxlookMomentUse:" + mrow.modelData.id
                            visible: gl.modeOf("moment") !== "random"
                            readonly property bool inUse: gl.modeOf("moment") === "fixed" && gl.tickedOf("moment").indexOf(mrow.modelData.id) >= 0
                            text: inUse ? mrow.modelData.name + ": selected" : "Select " + mrow.modelData.name
                            enabled: !inUse
                            onClicked: gl.use("moment", mrow.modelData.id)
                        }
                        UCheckbox {
                            objectName: "gfxlookMomentTick:" + mrow.modelData.id
                            visible: gl.modeOf("moment") === "random"
                            text: mrow.modelData.name
                            checked: gl.tickedOf("moment").indexOf(mrow.modelData.id) >= 0
                            onClicked: { gl.tick("moment", mrow.modelData.id, checked); checked = Qt.binding(() => gl.tickedOf("moment").indexOf(mrow.modelData.id) >= 0) }
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "gfxlookEffectsCard"
        title: "EFFECTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Each effect as it plays on stream, drawn by the engine with your values in the Esports look as shipped (only off air). Click Show preview to draw one. Whether an effect plays at all stays on Settings > Game effects." }
            Flow {
                objectName: "gfxlookEffects"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: gl.effects
                    delegate: LookPreviewCard {
                        id: ecard
                        required property var modelData
                        name: modelData.name
                        preview: gl.previews[modelData.id] || null
                        selected: gl.sel === modelData.id
                        Quiet { text: ecard.modelData.changed ? "Changed" : "As shipped" }
                        UButton {
                            objectName: "gfxlookShow:" + ecard.modelData.id
                            visible: !gl.hasFrames(ecard.modelData.id)
                            text: "Show preview"
                            enabled: !gl.previews[ecard.modelData.id] || gl.waitingStates.indexOf(gl.previews[ecard.modelData.id].state) < 0
                            onClicked: gl.askPreview(ecard.modelData.id)
                        }
                        UButton {
                            objectName: "gfxlookEdit:" + ecard.modelData.id
                            text: gl.sel === ecard.modelData.id ? "Changing below" : "Change"
                            onClicked: gl.open(ecard.modelData.id)
                        }
                        BrowserRow { itemId: ecard.modelData.id }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "gfxlookEditCard"
        title: gl.detail ? "CHANGE: " + String(gl.detail.name).toUpperCase() : "CHANGE A LOOK OR EFFECT"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !gl.detail; text: "Click Change on a look or an effect to set its colours, length, words or volume." }
            Quiet { visible: !!gl.detail && !!gl.detail.note; text: gl.detail && gl.detail.note ? gl.detail.note : "" }
            Repeater {
                model: gl.detail && gl.detail.controls.length > 0 ? [gl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: gl.detail.controls
                    values: gl.detail.values
                    defaults: gl.detail.defaults
                    overridden: gl.detail.overridden
                    onChanged: (key, value) => gl.setValue(key, value)
                    onReset: gl.save({ op: "reset" })
                }
            }
            Row { // a look's colours (as they are now) saved under a name of the user's own
                objectName: "gfxlookSetRow"
                visible: !!gl.detail && gl.detail.group === "look"
                spacing: Theme.sp.s
                UField {
                    objectName: "gfxlookSetName"
                    width: 220
                    placeholderText: "Name for the colour set"
                    text: gl.setName
                    onTextEdited: gl.setName = text
                }
                UButton {
                    objectName: "gfxlookSetSave"
                    text: "Save these colours as a set"
                    enabled: gl.setName.trim() !== ""
                    onClicked: gl.saveSet()
                }
            }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, browser: lastBrowser, looksMode: modeOf("looks"), looksTicked: tickedOf("looks"), momentMode: modeOf("moment"), momentTicked: tickedOf("moment"),
            effects: effects.map(e => ({ id: e.id, changed: e.changed, preview: previews[e.id] ? previews[e.id].state : null })),
            looks: looks.map(l => ({ id: l.id, group: l.group, preview: previews[l.id] ? previews[l.id].state : null })),
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-gfxlook-mode:<group>:<switches|fixed|random|all> | -use:<group>:<id> | -tick:<group>:<id>:on|off | -edit:<id>
    // | -set:<key>:<json> | -reset | -setsave:<name> | -setdelete:<id> | -browser:<id>:<h|v>
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        const groupOk = g => g === "looks" || g === "moment";
        switch (verb) {
        case "settings-gfxlook-mode": if (!groupOk(parts[0]) || ["switches", "fixed", "random", "all"].indexOf(parts[1]) < 0) return false; setMode(parts[0], parts[1]); return true;
        case "settings-gfxlook-use": if (!groupOk(parts[0])) return false; use(parts[0], parts[1]); return true;
        case "settings-gfxlook-tick": if (!groupOk(parts[0])) return false; tick(parts[0], parts[1], parts[2] === "on"); return true;
        case "settings-gfxlook-edit": open(arg); return true;
        case "settings-gfxlook-show": askPreview(arg); return true;
        case "settings-gfxlook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-gfxlook-reset": save({ op: "reset" }); return true;
        case "settings-gfxlook-setsave": setName = arg; saveSet(); return true;
        case "settings-gfxlook-setdelete": deleteSet(arg); return true;
        case "settings-gfxlook-browser": if (parts[1] !== "h" && parts[1] !== "v") return false; openBrowser(parts[0], parts[1]); return true;
        }
        return false;
    }
}
