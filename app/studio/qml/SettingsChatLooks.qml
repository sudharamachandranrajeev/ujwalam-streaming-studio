// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Chat effect looks (D517, L3): the 6 Chat Spotlight styles, the 8 chat storms and Chat Charge
// (services/looks/chat.mjs through ui/api/look-settings/chat?page=chat-effects). Which one plays: the on/off switches on
// Settings > Chat, "Only the selected one", "Random from the ticked" or "Random from all". Each item has only the controls its data allows; a flash
// or strength only goes calmer (3 flashes a second rule). A change saves at once (D332): the spotlight plays it from the next
// card, the storm and charge pages when they next load, also on air. Previews are drawn by the engine off air, on a click.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: cl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "chat-effects"
    readonly property string api: "ui/api/look-settings/chat"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property var detail: null
    property string sel: ""
    property var previews: ({})
    property var want: ({})
    property string info: ""
    property int editGen: 0
    readonly property var spotlight: view && view.spotlight ? view.spotlight : []
    readonly property var storms: view && view.storms ? view.storms : []
    readonly property var charge: view && view.charge ? [view.charge] : []
    readonly property var variants: view && view.variants ? view.variants : []
    readonly property var allCards: spotlight.concat(storms).concat(charge)
    readonly property bool shown: box.page === "Chat effect looks" && box.opened
    onShownChanged: if (shown) load()

    function choiceOf(group) { return view && view.choices ? view.choices[group] : null }
    function modeOf(group) { if (want[group]) return "random"; const c = choiceOf(group); return c ? c.mode : "switches" }
    function tickedOf(group) { const c = choiceOf(group); return c ? c.ticked : [] }
    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get(api + "?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Chat effect looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            seedPreviews();
            if (sel !== "") open(sel);
        });
    }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) { Api.post(api + "/preview", { page: pageId, id: id }, (ok, b) => { if (ok) setPreview(id, b) }) }
    readonly property var waitingStates: ["queued", "rendering", "after-stream", "engine-busy"]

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
        UButton { objectName: "chatlookPreviewH:" + br.itemId; text: "Preview H"; tip: "Opens this look playing with your values in your browser, horizontal. Works while the studio runs; nothing goes on air."; onClicked: cl.openBrowser(br.itemId, "h") }
        UButton { objectName: "chatlookPreviewV:" + br.itemId; text: "Preview V"; tip: "Opens this look playing with your values in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: cl.openBrowser(br.itemId, "v") }
    }
    function hasFrames(id) { const p = previews[id]; return !!p && Array.isArray(p.frames) && p.frames.length > 0 }
    function seedPreviews() {
        for (const it of allCards) {
            if (hasFrames(it.id) && it.preview === "ready") continue;
            if (it.preview === "ready" || waitingStates.indexOf(it.preview) >= 0) askPreview(it.id);
            else setPreview(it.id, { state: it.preview || "none" });
        }
    }
    function askPreviews() { for (const it of allCards) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) askPreview(it.id) } }
    function pending() { for (const it of allCards) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) return true } return false }
    function open(id) {
        sel = id;
        const g = gen;
        Api.get(api + "/item?page=" + pageId + "&id=" + encodeURIComponent(id), (ok, b, err) => {
            if (g !== gen || id !== sel) return;
            if (!ok) { info = "Could not open it: " + errText(b, err); return }
            detail = b;
            editGen++;
        });
    }
    function choose(group, body, done) {
        info = "";
        Api.post(api + "/choice", Object.assign({ page: pageId, group: group }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            const ch = Object.assign({}, view.choices); ch[group] = b.choice;
            view = Object.assign({}, view, { choices: ch });
            const w = Object.assign({}, want); delete w[group]; want = w;
            info = done;
        });
    }
    function setMode(group, m) {
        if (m === "all") { tickAll(group); return }
        if (m === "switches") { choose(group, { mode: "switches" }, "Saved. The on/off switches on Settings > Chat decide again."); return }
        const t = tickedOf(group);
        if (m === "fixed") {
            if (t.length) { choose(group, { mode: "fixed", ticked: [t[0]] }, "Saved. It plays from the next one."); return }
            info = "Click Select on the one you want."; return
        }
        if (t.length) { choose(group, { mode: "random", ticked: t }, "Saved. Each time one of the ticked plays."); return }
        const w = Object.assign({}, want); w[group] = true; want = w;
        info = "Tick at least one below. Each time one of them then plays at random.";
    }
    function use(group, id) { choose(group, { mode: "fixed", ticked: [id] }, "Saved. It plays from the next one.") }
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
        Api.post(api + "/item", Object.assign({ page: pageId, id: id }, body), (ok, b, err) => {
            if (id !== sel) return;
            if (!ok) { info = "Not saved: " + errText(b, err); open(id); return }
            detail = b;
            if (body.op === "reset") editGen++;
            if (b.preview) { if (b.preview.state === "ready") askPreview(id); else setPreview(id, b.preview) }
            info = b.note ? "Saved. " + b.note : "Saved. It plays from the next one, also while live.";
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
    // the ids that can be in the random mix of a group
    function groupIds(group) {
        const l = group === "spotlight" ? spotlight : group === "storm" ? storms.filter(i => !i.shared) : group === "charge" ? variants : [];
        return l.map(i => i.id);
    }
    function nameOf(group, id) {
        const l = group === "spotlight" ? spotlight : group === "storm" ? storms : group === "charge" ? variants : [];
        for (const i of l) if (i.id === id) return i.name;
        return "";
    }
    function tickAll(group) { const t = groupIds(group); if (t.length) choose(group, { mode: "random", ticked: t }, "Saved. Everything is ticked.") }
    function untickAll(group) { const t = tickedOf(group); if (t.length > 1) choose(group, { mode: "random", ticked: [t[0]] }, "Saved. One stays ticked: random needs at least one.") }
    component ModeRow: PlayModePicker {
        id: mr
        required property string group
        idPrefix: "chatlookMode:" + group + ":"
        textName: "chatlookModeText:" + group
        loaded: cl.loaded
        mode: cl.modeOf(group)
        wantRandom: !!cl.want[group]
        hasSwitches: true
        switchesSentence: "The on/off switches on Settings > Chat decide which play, as before."
        selectedName: cl.modeOf(group) === "fixed" && cl.tickedOf(group).length ? cl.nameOf(group, cl.tickedOf(group)[0]) : ""
        tickedCount: cl.tickedOf(group).length
        totalCount: cl.groupIds(group).length
        where: group === "spotlight" ? "Every chat card" : group === "storm" ? "Every chat storm" : "The chat charge"
        verb: group === "charge" ? "uses" : "plays"
        noun: group === "charge" ? "part" : group === "storm" ? "storm" : "style"
        onPick: m => cl.setMode(group, m)
        onTickAll: cl.tickAll(group)
        onUntickAll: cl.untickAll(group)
    }
    // one item card: preview, Use / tick (when the group has a choice), Show preview, Change
    component ItemCard: LookPreviewCard {
        id: ic
        required property var modelData
        property string group: ""
        readonly property bool pickable: group !== "" && !modelData.shared
        readonly property bool inUse: pickable && cl.modeOf(group) === "fixed" && cl.tickedOf(group).indexOf(modelData.id) >= 0
        name: modelData.name
        preview: cl.previews[modelData.id] || null
        selected: cl.sel === modelData.id || inUse
        Quiet { text: ic.inUse ? "Selected" : (ic.modelData.shared ? "Shared by all storms" : (ic.modelData.changed ? "Changed" : "As shipped")) }
        UButton {
            objectName: "chatlookUse:" + ic.modelData.id
            visible: ic.pickable && cl.modeOf(ic.group) !== "random"
            text: ic.inUse ? "Selected" : "Select"
            enabled: !ic.inUse
            onClicked: cl.use(ic.group, ic.modelData.id)
        }
        UCheckbox {
            objectName: "chatlookTick:" + ic.modelData.id
            visible: ic.pickable && cl.modeOf(ic.group) === "random"
            text: "In the random mix"
            checked: cl.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0
            onClicked: { cl.tick(ic.group, ic.modelData.id, checked); checked = Qt.binding(() => cl.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0) }
        }
        UButton {
            objectName: "chatlookShow:" + ic.modelData.id
            visible: !cl.hasFrames(ic.modelData.id)
            text: "Show preview"
            enabled: !cl.previews[ic.modelData.id] || cl.waitingStates.indexOf(cl.previews[ic.modelData.id].state) < 0
            onClicked: cl.askPreview(ic.modelData.id)
        }
        UButton {
            objectName: "chatlookEdit:" + ic.modelData.id
            text: cl.sel === ic.modelData.id ? "Changing below" : "Change"
            onClicked: cl.open(ic.modelData.id)
        }
        BrowserRow { itemId: ic.modelData.id }
    }

    UCard {
        objectName: "chatlookSpotlightCard"
        title: "CHAT SPOTLIGHT STYLES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "spotlight" }
            Quiet { text: "The card that shows a chat message on stream. A change plays from the next card." }
            Text {
                objectName: "chatlookInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: cl.info
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Flow {
                objectName: "chatlookSpotlight"
                width: parent.width
                spacing: Theme.sp.m
                Repeater { model: cl.spotlight; delegate: ItemCard { group: "spotlight" } }
            }
        }
    }

    UCard {
        objectName: "chatlookStormCard"
        title: "CHAT STORMS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "storm" }
            Quiet { text: "The full-screen storm chat can start. Strength, flash and cooldown are shared by all storms. The storm page takes a change when it next loads." }
            Flow {
                objectName: "chatlookStorms"
                width: parent.width
                spacing: Theme.sp.m
                Repeater { model: cl.storms; delegate: ItemCard { group: "storm" } }
            }
        }
    }

    UCard {
        objectName: "chatlookChargeCard"
        title: "CHAT CHARGE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "charge" }
            Quiet { text: "The edge glow that charges up as chat gets busy. Pick which of its parts play. The charge page takes a change when it next loads." }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                Repeater {
                    model: cl.variants
                    delegate: Row {
                        id: vrow
                        required property var modelData
                        spacing: Theme.sp.s
                        UButton {
                            objectName: "chatlookChargeUse:" + vrow.modelData.id
                            visible: cl.modeOf("charge") !== "random"
                            readonly property bool inUse: cl.modeOf("charge") === "fixed" && cl.tickedOf("charge").indexOf(vrow.modelData.id) >= 0
                            text: inUse ? vrow.modelData.name + ": selected" : "Select " + vrow.modelData.name
                            enabled: !inUse
                            onClicked: cl.use("charge", vrow.modelData.id)
                        }
                        UCheckbox {
                            objectName: "chatlookChargeTick:" + vrow.modelData.id
                            visible: cl.modeOf("charge") === "random"
                            text: vrow.modelData.name
                            checked: cl.tickedOf("charge").indexOf(vrow.modelData.id) >= 0
                            onClicked: { cl.tick("charge", vrow.modelData.id, checked); checked = Qt.binding(() => cl.tickedOf("charge").indexOf(vrow.modelData.id) >= 0) }
                        }
                    }
                }
            }
            Flow {
                width: parent.width
                spacing: Theme.sp.m
                Repeater { model: cl.charge; delegate: ItemCard { group: "" } }
            }
        }
    }

    UCard {
        objectName: "chatlookEditCard"
        title: cl.detail ? "CHANGE: " + String(cl.detail.name).toUpperCase() : "CHANGE A CHAT EFFECT"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !cl.detail; text: "Click Change on a style, storm or the charge to set its timing, strength or parts." }
            Quiet { visible: !!cl.detail && !!cl.detail.note; text: cl.detail && cl.detail.note ? cl.detail.note : "" }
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
        return { loaded: loaded, info: info, browser: lastBrowser,
            modes: { spotlight: modeOf("spotlight"), storm: modeOf("storm"), charge: modeOf("charge") },
            ticked: { spotlight: tickedOf("spotlight"), storm: tickedOf("storm"), charge: tickedOf("charge") },
            spotlight: spotlight.map(e => ({ id: e.id, changed: e.changed, preview: previews[e.id] ? previews[e.id].state : null })),
            storms: storms.map(e => e.id), charge: charge.map(e => e.id), variants: variants.map(v => v.id),
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-chatlook-mode:<group>:<switches|fixed|random|all> | -use:<group>:<id> | -tick:<group>:<id>:on|off | -edit:<id>
    // | -show:<id> | -set:<key>:<json> | -reset | -browser:<id>:<h|v>
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        const groupOk = g => g === "spotlight" || g === "storm" || g === "charge";
        switch (verb) {
        case "settings-chatlook-mode": if (!groupOk(parts[0]) || ["switches", "fixed", "random", "all"].indexOf(parts[1]) < 0) return false; setMode(parts[0], parts[1]); return true;
        case "settings-chatlook-use": if (!groupOk(parts[0])) return false; use(parts[0], parts[1]); return true;
        case "settings-chatlook-tick": if (!groupOk(parts[0])) return false; tick(parts[0], parts[1], parts[2] === "on"); return true;
        case "settings-chatlook-edit": open(arg); return true;
        case "settings-chatlook-show": askPreview(arg); return true;
        case "settings-chatlook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-chatlook-reset": save({ op: "reset" }); return true;
        case "settings-chatlook-browser": if (parts[1] !== "h" && parts[1] !== "v") return false; openBrowser(parts[0], parts[1]); return true;
        }
        return false;
    }
}
