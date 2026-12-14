// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Mission and mascot looks (D517, L4): the Mission tone and palette, the SITREP lines per game moment and the
// mascot packs (services/looks/mission.mjs through ui/api/look-settings/mission-scenes?page=mission). Which tone, palette or
// mascot: the on/off switches (Settings > Mission, the Mascots page), "Only the selected one", "Random from the ticked" or "Random from all". A
// SITREP line keeps to plain letters and . , ! ? ' - (shown as plain text). Mascot colours are theme colours only. An
// imported loop (Settings > Imported elements, category Mascots) can stand in for a mascot's own loops. A change saves at
// once (D332) and shows from the next update or game moment, also on air.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: ml
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "mission"
    readonly property string api: "ui/api/look-settings/mission-scenes"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property var detail: null
    property string sel: ""
    property var previews: ({})
    property var want: ({})
    property string info: ""
    property int editGen: 0
    readonly property var tones: view && view.tones ? view.tones : []
    readonly property var palettes: view && view.palettes ? view.palettes : []
    readonly property var sitrep: view && view.sitrep ? view.sitrep : []
    readonly property var mascots: view && view.mascots ? view.mascots : []
    readonly property var imported: view && view.imported ? view.imported : []
    readonly property bool shown: box.page === "Mission and mascot looks" && box.opened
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
        UButton { objectName: "missionlookPreviewH:" + br.itemId; text: "Preview H"; tip: "Opens the Mission page (or the mascot) with what is saved now in your browser, horizontal. Works while the studio runs; nothing goes on air."; onClicked: ml.openBrowser(br.itemId, "h") }
        UButton { objectName: "missionlookPreviewV:" + br.itemId; text: "Preview V"; tip: "Opens the Mission page (or the mascot) with what is saved now in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: ml.openBrowser(br.itemId, "v") }
    }

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get(api + "?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Mission and mascot looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            if (sel !== "") open(sel);
        });
    }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) { Api.post(api + "/preview", { page: pageId, id: id }, (ok, b) => { if (ok) setPreview(id, b) }) }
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
        if (m === "switches") { choose(group, { mode: "switches" }, group === "mascot" ? "Saved. The Mascots page picks the mascot again." : "Saved. The on/off switches on Settings > Mission decide again."); return }
        const t = tickedOf(group);
        if (m === "fixed") {
            if (t.length) { choose(group, { mode: "fixed", ticked: [t[0]] }, "Saved. It shows from the next update."); return }
            info = "Click Select on the one you want."; return
        }
        if (t.length) { choose(group, { mode: "random", ticked: t }, "Saved. One of the ticked is used."); return }
        const w = Object.assign({}, want); w[group] = true; want = w;
        info = "Tick at least one below. One of them is then used at random.";
    }
    function use(group, id) { choose(group, { mode: "fixed", ticked: [id] }, "Saved. It shows from the next update.") }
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
            info = "Saved. It is used from the next update, also while live.";
            load();
        });
    }
    function setLoop(pack, item) {
        info = "";
        Api.post(api + "/loop", { page: pageId, kind: pack, item: item }, (ok, b, err) => {
            if (!ok) {
                const e = b && b.error ? b.error : "";
                info = e === "loop-too-big" ? "Not saved: that loop is bigger than 64 MB." : e === "not-an-alpha-webm" ? "Not saved: a mascot loop must be a WebM video (VP8 or VP9) with a see-through background." : "Not saved: " + errText(b, err);
                return
            }
            info = item ? "Saved. The mascot shows the imported loop from its next update." : "Saved. The mascot uses its own loops again.";
            load();
        });
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    // the ids that can be in the random mix of a group
    function groupIds(group) { return (group === "tone" ? tones : group === "palette" ? palettes : mascots).map(i => i.id) }
    function nameOf(group, id) {
        for (const i of (group === "tone" ? tones : group === "palette" ? palettes : mascots)) if (i.id === id) return i.name;
        return "";
    }
    function tickAll(group) { const t = groupIds(group); if (t.length) choose(group, { mode: "random", ticked: t }, "Saved. Everything is ticked.") }
    function untickAll(group) { const t = tickedOf(group); if (t.length > 1) choose(group, { mode: "random", ticked: [t[0]] }, "Saved. One stays ticked: random needs at least one.") }
    component ModeRow: PlayModePicker {
        id: mr
        required property string group
        property string switchesText: "Follow the on/off switches"
        idPrefix: "missionlookMode:" + group + ":"
        textName: "missionlookModeText:" + group
        loaded: ml.loaded
        mode: ml.modeOf(group)
        wantRandom: !!ml.want[group]
        hasSwitches: true
        switchesLabel: switchesText
        switchesSentence: group === "mascot" ? "The Mascots page picks the mascot, as before." : "The on/off switches on Settings > Mission decide, as before."
        selectedName: ml.modeOf(group) === "fixed" && ml.tickedOf(group).length ? ml.nameOf(group, ml.tickedOf(group)[0]) : ""
        tickedCount: ml.tickedOf(group).length
        totalCount: ml.groupIds(group).length
        where: group === "tone" ? "The Mission page" : group === "palette" ? "The Mission page" : "After each match the mascot"
        verb: group === "mascot" ? "is" : "uses"
        noun: group === "tone" ? "tone" : group === "palette" ? "palette" : "mascot"
        onPick: m => ml.setMode(group, m)
        onTickAll: ml.tickAll(group)
        onUntickAll: ml.untickAll(group)
    }
    component ItemCard: LookPreviewCard {
        id: ic
        required property var modelData
        property string group: ""
        property bool editable: false
        readonly property bool pickable: group !== ""
        readonly property bool inUse: pickable && ml.modeOf(group) === "fixed" && ml.tickedOf(group).indexOf(modelData.id) >= 0
        name: modelData.name
        preview: ml.previews[modelData.id] || { state: "none", text: modelData.help || "" }
        selected: ml.sel === modelData.id || inUse
        Quiet { text: ic.inUse ? "Selected" : (ic.modelData.changed ? "Changed" : "As shipped") }
        Quiet { visible: !!ic.modelData.loop; text: ic.modelData.loop ? "Imported loop: " + ic.modelData.loop.name : "" }
        BrowserRow { itemId: ic.modelData.id }
        UButton {
            objectName: "missionlookUse:" + ic.modelData.id
            visible: ic.pickable && ml.modeOf(ic.group) !== "random"
            text: ic.inUse ? "Selected" : "Select"
            enabled: !ic.inUse
            onClicked: ml.use(ic.group, ic.modelData.id)
        }
        UCheckbox {
            objectName: "missionlookTick:" + ic.modelData.id
            visible: ic.pickable && ml.modeOf(ic.group) === "random"
            text: "In the random mix"
            checked: ml.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0
            onClicked: { ml.tick(ic.group, ic.modelData.id, checked); checked = Qt.binding(() => ml.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0) }
        }
        UButton {
            objectName: "missionlookEdit:" + ic.modelData.id
            visible: ic.editable
            text: ml.sel === ic.modelData.id ? "Changing below" : "Change"
            onClicked: ml.open(ic.modelData.id)
        }
    }

    Text {
        objectName: "missionlookInfo"
        width: parent.width
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        text: ml.info
        visible: text !== ""
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        objectName: "missionlookToneCard"
        title: "MISSION TONE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "tone" }
            Quiet { text: "How the Mission page feels. It shows a change from its next update." }
            Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: ml.tones; delegate: ItemCard { group: "tone" } } }
        }
    }
    UCard {
        objectName: "missionlookPaletteCard"
        title: "MISSION PALETTE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "palette" }
            Quiet { text: "The colours of the Mission page." }
            Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: ml.palettes; delegate: ItemCard { group: "palette" } } }
        }
    }
    UCard {
        objectName: "missionlookSitrepCard"
        title: "SITREP LINES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "The short radio lines on game moments, shown in the Mission corner and spoken. Click Change on a moment to write its lines. The next moment uses them." }
            Flow { objectName: "missionlookSitrep"; width: parent.width; spacing: Theme.sp.m; Repeater { model: ml.sitrep; delegate: ItemCard { editable: true } } }
        }
    }
    UCard {
        objectName: "missionlookMascotCard"
        title: "MASCOTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            ModeRow { group: "mascot"; switchesText: "Follow the Mascots page" }
            Quiet { text: "Which mascot shows and its colours. \"Only the selected one\" stops the mascot from changing after a match." }
            Flow { objectName: "missionlookMascots"; width: parent.width; spacing: Theme.sp.m; Repeater { model: ml.mascots; delegate: ItemCard { group: "mascot"; editable: true } } }
            Quiet { text: ml.imported.length ? "Imported loops (category Mascots): click Change on a mascot, then pick a loop for it." : "No imported mascot loops yet. Put a green-screen or alpha video in Settings > Imported elements and set its category to Mascots." }
        }
    }

    UCard {
        objectName: "missionlookEditCard"
        title: ml.detail ? "CHANGE: " + String(ml.detail.name).toUpperCase() : "CHANGE A LOOK"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !ml.detail; text: "Click Change on a SITREP moment or a mascot." }
            Quiet { visible: !!ml.detail && !!ml.detail.note; text: ml.detail && ml.detail.note ? ml.detail.note : "" }
            Repeater {
                model: ml.detail && ml.detail.controls.length > 0 ? [ml.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: ml.detail.controls
                    values: ml.detail.values
                    defaults: ml.detail.defaults
                    overridden: ml.detail.overridden
                    onChanged: (key, value) => ml.setValue(key, value)
                    onReset: ml.save({ op: "reset" })
                }
            }
            Flow {
                objectName: "missionlookLoops"
                visible: !!ml.detail && ml.detail.group === "mascot" && ml.imported.length > 0
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: ml.imported
                    delegate: LookPreviewCard {
                        id: lc
                        required property var modelData
                        name: modelData.name
                        preview: ml.previews[modelData.id] || { state: modelData.preview }
                        UButton { objectName: "missionlookShow:" + lc.modelData.id; text: "Show preview"; onClicked: ml.askPreview(lc.modelData.id) }
                        UButton { objectName: "missionlookLoop:" + lc.modelData.id; text: "Use for this mascot"; onClicked: ml.setLoop(ml.sel, lc.modelData.id) }
                    }
                }
                UButton { objectName: "missionlookLoopClear"; text: "Use its own loops"; onClicked: ml.setLoop(ml.sel, null) }
            }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, browser: lastBrowser,
            modes: { tone: modeOf("tone"), palette: modeOf("palette"), mascot: modeOf("mascot") },
            ticked: { tone: tickedOf("tone"), palette: tickedOf("palette"), mascot: tickedOf("mascot") },
            tones: tones.map(e => e.id), palettes: palettes.map(e => e.id), sitrep: sitrep.map(e => ({ id: e.id, changed: e.changed })),
            mascots: mascots.map(e => ({ id: e.id, changed: e.changed, loop: e.loop ? e.loop.item : null })), imported: imported.map(e => e.id),
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-missionlook-mode:<group>:<switches|fixed|random|all> | -use:<group>:<id> | -tick:<group>:<id>:on|off | -edit:<id>
    // | -set:<key>:<json> | -reset | -loop:<pack>:<item|none> | -browser:<id>:<h|v>
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        const groupOk = g => g === "tone" || g === "palette" || g === "mascot";
        switch (verb) {
        case "settings-missionlook-mode": if (!groupOk(parts[0]) || ["switches", "fixed", "random", "all"].indexOf(parts[1]) < 0) return false; setMode(parts[0], parts[1]); return true;
        case "settings-missionlook-use": if (!groupOk(parts[0])) return false; use(parts[0], parts[1]); return true;
        case "settings-missionlook-tick": if (!groupOk(parts[0])) return false; tick(parts[0], parts[1], parts[2] === "on"); return true;
        case "settings-missionlook-edit": open(arg); return true;
        case "settings-missionlook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-missionlook-reset": save({ op: "reset" }); return true;
        case "settings-missionlook-browser": if (parts[1] !== "h" && parts[1] !== "v") return false; openBrowser(parts[0], parts[1]); return true;
        case "settings-missionlook-loop": setLoop(parts[0], parts[1] === "none" ? null : parts[1]); return true;
        }
        return false;
    }
}
