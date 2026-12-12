// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Imported elements (D517, L0): the elements library (services/looks/elements.mjs). "Import new files" scans
// the elements folder off air (one job in the task manager); each item shows a preview card (LookPreviewCard; frames
// from ui/api/look-settings/preview, made one at a time, never on air) and a list to say what it is for. The category
// is a suggestion until the user picks one; a pick saves at once (D332: the click is the decision).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: lk
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    property bool loaded: false
    property int gen: 0
    property var view: null           // GET ui/api/look-settings
    property var previews: ({})       // item id -> preview answer
    property string info: ""
    readonly property var items: view && view.library ? view.library.items : []
    readonly property var failed: view && view.library ? view.library.failed : []
    readonly property var cats: view && view.elementCategories ? view.elementCategories : []
    readonly property bool scanning: !!view && !!view.scan && view.scan.state === "running"
    readonly property bool shown: box.page === "Imported elements" && box.opened
    onShownChanged: if (shown) { load(); loadUses() }

    function catLabel(id) { const c = cats.find(x => x.id === id); return c ? c.label : id }
    function load() {
        const g = ++gen;
        Api.get("ui/api/look-settings", (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Imported elements are not available: " + err; return }
            view = b;
            loaded = true;
            askPreviews();
        });
    }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreviews() {
        for (const it of items) {
            const cur = previews[it.id];
            if (cur && (cur.state === "ready" || cur.state === "failed" || cur.state === "none")) continue;
            const id = it.id;
            Api.post("ui/api/look-settings/preview", { category: "imported", id: id }, (ok, b) => { if (ok) setPreview(id, b) });
        }
    }
    function pending() { for (const it of items) { const p = previews[it.id]; if (!p || ["queued", "rendering", "after-stream"].indexOf(p.state) >= 0) return true } return false }
    function scan() {
        info = "";
        Api.post("ui/api/look-settings/elements", { op: "scan" }, (ok, b, err) => {
            if (b && b.library) view = Object.assign({}, view, { library: b.library, scan: b.scan || (view ? view.scan : null) });
            info = ok ? (b.note || "") : ((b && b.text) ? b.text : err);
            if (ok) Qt.callLater(load);
        });
    }
    function pick(id, category) {
        Api.post("ui/api/look-settings/elements", { op: "category", id: id, category: category }, (ok, b, err) => {
            if (!ok) { info = "Not saved: " + ((b && b.text) ? b.text : err); return }
            view = Object.assign({}, view, { library: b.library });
            info = "Saved.";
        });
    }
    // while a preview or an import is on its way: ask again every few seconds (only while the page is shown)
    Timer {
        interval: 3000
        repeat: true
        running: lk.shown && lk.loaded && (lk.scanning || lk.pending())
        onTriggered: { if (lk.scanning) lk.load(); else lk.askPreviews() }
    }

    UCard {
        objectName: "looksElementsCard"
        title: "YOUR ELEMENTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Text {
                objectName: "looksFolder"
                width: parent.width
                wrapMode: Text.WrapAnywhere
                text: lk.view ? "Elements folder: " + lk.view.folder : ""
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Row {
                spacing: Theme.sp.m
                UButton {
                    objectName: "looksScan"
                    text: lk.scanning ? "Importing..." : "Import new files"
                    enabled: lk.loaded && !lk.scanning
                    onClicked: lk.scan()
                }
            }
            Text {
                objectName: "looksInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: lk.info !== "" ? lk.info : (lk.view && lk.view.scan && lk.view.scan.note ? lk.view.scan.note : "")
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Text {
                objectName: "looksEmpty"
                width: parent.width
                wrapMode: Text.Wrap
                visible: lk.loaded && lk.items.length === 0
                text: "Nothing imported yet. Put pictures, video clips or music in the elements folder, then click Import new files. Pictures on a green screen get a clear background; a sheet of several graphics becomes one element per graphic."
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Flow {
                objectName: "looksItems"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: lk.items
                    delegate: LookPreviewCard {
                        id: cardItem
                        required property var modelData
                        name: modelData.name
                        preview: lk.previews[modelData.id] || null
                        selected: !!modelData.category
                        Text {
                            width: parent.width
                            wrapMode: Text.Wrap
                            text: (cardItem.modelData.kind === "video" ? "Video" : cardItem.modelData.kind === "audio" ? "Music" : "Picture")
                                + (cardItem.modelData.durationSec ? ", " + Number(cardItem.modelData.durationSec).toFixed(1) + " s" : "")
                                + (cardItem.modelData.width ? ", " + cardItem.modelData.width + " x " + cardItem.modelData.height : "")
                            color: Theme.c.muted
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.small
                        }
                        Text {
                            width: parent.width
                            wrapMode: Text.Wrap
                            text: cardItem.modelData.category ? "Used for: " + lk.catLabel(cardItem.modelData.category)
                                : "Suggested: " + lk.catLabel(cardItem.modelData.suggested) + ". Pick to confirm."
                            color: cardItem.modelData.category ? Theme.c.text : Theme.c.muted
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.small
                        }
                        UCombo {
                            objectName: "looksCategory:" + cardItem.modelData.id
                            width: parent.width
                            label: "What it is for"
                            model: lk.cats.map(c => ({ value: c.id, text: c.label }))
                            Component.onCompleted: pick(cardItem.modelData.category || cardItem.modelData.suggested)
                            onChose: (v) => lk.pick(cardItem.modelData.id, v)
                        }
                    }
                }
            }
            Text {
                objectName: "looksFailed"
                width: parent.width
                wrapMode: Text.Wrap
                visible: lk.failed.length > 0
                text: "Not imported: " + lk.failed.map(f => f.source + " (" + f.note + ")").join("; ")
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    // D521: what each imported clip plays on (a small pop clear of the HUD; only mode titles fill the screen), a switch per
    // clip and per chat trigger (all on unless switched off), the burst size and the death rule numbers. Saves on the click.
    property var uses: null           // GET ui/api/look-settings/uses
    property string usesInfo: ""
    function loadUses() { Api.get("ui/api/look-settings/uses", (ok, b, err) => { if (ok) uses = b; else usesInfo = "Element uses are not available: " + err }) }
    function saveUses(body) {
        Api.post("ui/api/look-settings/uses", body, (ok, b, err) => {
            if (!ok) { usesInfo = "Not saved: " + ((b && b.text) ? b.text : err); return }
            uses = b;
            usesInfo = "Saved. It applies from the next pop, also while live.";
        });
    }

    UCard {
        objectName: "looksUsesCard"
        title: "WHAT THEY PLAY ON"
        visible: !!lk.uses
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Text {
                width: parent.width
                wrapMode: Text.Wrap
                text: "Each clip pops up in a small part of the game picture, clear of the HUD, on the moment it is made for. Mode titles fill the screen when you click Mode title. Switch off any you do not want."
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Repeater {
                model: lk.uses ? lk.uses.entries : []
                delegate: USwitch {
                    required property var modelData
                    objectName: "looksUse:" + modelData.id
                    width: parent.width
                    text: modelData.name + " (" + modelData.label + (modelData.mode ? ": " + modelData.mode : "") + ")"
                    hint: modelData.admitted ? "" : "Not played: it flashes too fast for the 3 flashes a second limit."
                    enabled: modelData.admitted
                    checked: modelData.ticked
                    onToggled: lk.saveUses({ op: "switch", id: modelData.id, on: checked })
                }
            }
            Text {
                width: parent.width
                wrapMode: Text.Wrap
                text: "CHAT BURSTS (face reactions). Chat words are only matched, never shown."
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Repeater {
                model: lk.uses ? lk.uses.triggers : []
                delegate: USwitch {
                    required property var modelData
                    objectName: "looksTrigger:" + modelData.id
                    width: parent.width
                    text: modelData.label
                    checked: modelData.on
                    onToggled: lk.saveUses({ op: "switch", id: modelData.id, on: checked })
                }
            }
            Row {
                spacing: Theme.sp.m
                Text { anchors.verticalCenter: parent.verticalCenter; text: "Viewers in a burst"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body }
                USpin {
                    objectName: "looksBurst"
                    label: "Viewers in a burst"
                    from: lk.uses ? lk.uses.ranges.burst[0] : 1
                    to: lk.uses ? lk.uses.ranges.burst[1] : 5
                    value: lk.uses ? lk.uses.burst : 1
                    suffix: value === 1 ? " viewer" : " viewers"
                    onValueModified: lk.saveUses({ op: "burst", minViewers: value })
                }
            }
            Text {
                width: parent.width
                wrapMode: Text.Wrap
                text: "A death reaction plays only after a kill streak ends, or after quick deaths in a row:"
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            Flow {
                width: parent.width
                spacing: Theme.sp.m
                USpin {
                    objectName: "looksStreakMin"
                    label: "Streak"
                    from: lk.uses ? lk.uses.ranges.streakMin[0] : 2
                    to: lk.uses ? lk.uses.ranges.streakMin[1] : 10
                    value: lk.uses ? lk.uses.deathRule.streakMin : 3
                    suffix: " kills"
                    onValueModified: lk.saveUses({ op: "death", rule: { streakMin: value } })
                }
                USpin {
                    objectName: "looksQuickDeaths"
                    label: "Quick deaths"
                    from: lk.uses ? lk.uses.ranges.quickDeaths[0] : 2
                    to: lk.uses ? lk.uses.ranges.quickDeaths[1] : 5
                    value: lk.uses ? lk.uses.deathRule.quickDeaths : 2
                    suffix: " deaths"
                    onValueModified: lk.saveUses({ op: "death", rule: { quickDeaths: value } })
                }
                USpin {
                    objectName: "looksQuickWithin"
                    label: "Within"
                    from: lk.uses ? lk.uses.ranges.quickWithinSec[0] : 15
                    to: lk.uses ? lk.uses.ranges.quickWithinSec[1] : 300
                    value: lk.uses ? lk.uses.deathRule.quickWithinSec : 60
                    suffix: " s"
                    onValueModified: lk.saveUses({ op: "death", rule: { quickWithinSec: value } })
                }
            }
            Text {
                objectName: "looksUsesInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: lk.usesInfo
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    function probe() {
        return { uses: uses ? { entries: uses.entries.map(e => e.id + ":" + e.use + ":" + e.ticked), triggers: uses.triggers.map(t => t.id + ":" + t.on), burst: uses.burst } : null, loaded: loaded, items: items.map(i => ({ id: i.id, name: i.name, kind: i.kind, category: i.category, suggested: i.suggested,
            preview: previews[i.id] ? previews[i.id].state : null, frames: previews[i.id] && previews[i.id].frames ? previews[i.id].frames.length : 0 })),
            failed: failed.length, scanning: scanning, info: info, folderShown: !!view && typeof view.folder === "string" };
    }
    function probeAction(a) {
        if (a === "looks-scan") { scan(); return true }
        // D521: the same calls as the switch and the box (id: an imported item or a chat trigger)
        const u = /^looks-use:([a-z0-9-]+):(on|off)$/.exec(a);
        if (u) { saveUses({ op: "switch", id: u[1], on: u[2] === "on" }); return true }
        const bu = /^looks-burst:([0-9])$/.exec(a);
        if (bu) { saveUses({ op: "burst", minViewers: Number(bu[1]) }); return true }
        const m = /^looks-category:([a-z0-9-]+):([a-z]+)$/.exec(a);
        if (m) { pick(m[1], m[2]); return true }
        return false;
    }
}
