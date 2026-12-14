// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Scene looks (D517, L4): the 7 realism grades and the user's own looks (D445), and the layer filters
// (services/looks/scenes.mjs through ui/api/look-settings/mission-scenes?page=scene-looks). Each grade has the strength of
// each of its effects (bloom only calmer than shipped); each layer filter its numbers. "Apply to a scene" puts a grade on a
// scene's game layers through the studio's one scene look op (ui/api/project/structure, op scene.look): the grade
// "Only the selected one" names, or one of the ticked (or of all) at random. A change saves at once (D332) and is used the next time a grade
// is applied, or a filter is switched on in the Look panel.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: sl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "scene-looks"
    readonly property string api: "ui/api/look-settings/mission-scenes"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property var detail: null
    property string sel: ""
    property bool wantRandom: false
    property string info: ""
    property int editGen: 0
    property var scenes: []
    property var current: ({})
    property bool applying: false
    readonly property var grades: view && view.grades ? view.grades : []
    readonly property var filters: view && view.filters ? view.filters : []
    readonly property bool shown: box.page === "Scene looks" && box.opened
    onShownChanged: if (shown) load()

    function modeOf() { if (wantRandom) return "random"; return view && view.choice ? view.choice.mode : "ask" }
    function tickedOf() { return view && view.choice ? view.choice.ticked : [] }
    function nameOf(id) { const g = grades.find(x => x.id === id); return g ? g.name : (id ? id : "No look") }
    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get(api + "?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Scene looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            if (sel !== "") open(sel);
        });
        Api.get("ui/api/project/structure", (ok, b) => { if (g === gen && ok && b.available) scenes = b.scenes || [] });
        Api.get("ui/api/looks/merge-plan", (ok, b) => { if (g === gen && ok && b.current) current = b.current });
    }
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
    function choose(body, done) {
        info = "";
        Api.post(api + "/choice", Object.assign({ page: pageId, group: "grade" }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            view = Object.assign({}, view, { choice: b.choice });
            wantRandom = false;
            info = done;
        });
    }
    function tickAll() { const t = grades.map(g => g.id); if (t.length) choose({ mode: "random", ticked: t }, "Saved. Every grade is ticked.") }
    function untickAll() { const t = tickedOf(); if (t.length > 1) choose({ mode: "random", ticked: [t[0]] }, "Saved. One grade stays ticked: random needs at least one.") }
    function setMode(m) {
        if (m === "all") { tickAll(); return }
        if (m === "ask") { choose({ mode: "switches" }, "Saved. Apply to a scene asks which grade."); return }
        const t = tickedOf();
        if (m === "fixed") {
            if (t.length) { choose({ mode: "fixed", ticked: [t[0]] }, "Saved."); return }
            info = "Click Select on the grade you want."; return
        }
        if (t.length) { choose({ mode: "random", ticked: t }, "Saved. Apply to a scene uses one of the ticked."); return }
        wantRandom = true;
        info = "Tick at least one grade below.";
    }
    function use(id) { choose({ mode: "fixed", ticked: [id] }, "Saved. Apply to a scene uses " + nameOf(id) + ".") }
    function tick(id, on) {
        const t = tickedOf().filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick another choice above."; load(); return }
        choose({ mode: "random", ticked: t }, "Saved.");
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
            info = b.note ? "Saved. " + b.note : "Saved.";
            load();
        });
    }
    // the studio's one scene look op; look: a grade id, "none", or "" for the page's choice
    function applyTo(scene, look) {
        if (applying) return;
        info = "";
        const send = (id) => {
            applying = true;
            Api.post("ui/api/project/structure", { op: "scene.look", scene: scene, look: id }, (ok, b, err) => {
                applying = false;
                if (!ok) {
                    const e = b && b.error ? b.error : err;
                    info = e === "look-refused" ? "Not applied: the studio engine refused this look. Nothing changed on air and nothing was saved." : e === "look-partly-applied" ? "Not applied: the studio engine refused a layer, so the scene was put back as it was. Nothing was saved." : e === "realism-look-off" ? "Not applied: Realism looks are switched off in Settings > Clips." : e === "no-game-capture" ? "Not applied: this scene has no game capture layer." : "Not applied: " + e;
                    return;
                }
                info = id === "none" ? "Applied: the scene has no look now." : "Applied: " + nameOf(id) + ".";
                load();
            });
        };
        if (look !== "") { send(look); return }
        Api.post(api + "/pick", { page: pageId }, (ok, b, err) => {
            if (!ok) { info = "Not applied: " + errText(b, err); return }
            if (!b.look) { info = "Pick Only the selected one, Random from the ticked or Random from all first, or use the grade buttons below."; return }
            send(b.look);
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

    Text {
        objectName: "scenelookInfo"
        width: parent.width
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        text: sl.info
        visible: text !== ""
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        objectName: "scenelookGradeCard"
        title: "GRADES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            PlayModePicker {
                objectName: "scenelookPicker"
                idPrefix: "scenelookMode:"
                textName: "scenelookModeText"
                loaded: sl.loaded
                mode: sl.modeOf() === "ask" ? "switches" : sl.modeOf()
                wantRandom: sl.wantRandom
                hasSwitches: true
                switchesId: "ask"
                switchesLabel: "Ask me each time"
                switchesSentence: "Apply to a scene does not choose: pick the grade with the grade buttons below, or use a grade's Select."
                selectedName: sl.modeOf() === "fixed" && sl.tickedOf().length ? sl.nameOf(sl.tickedOf()[0]) : ""
                tickedCount: sl.tickedOf().length
                totalCount: sl.grades.length
                where: "Apply to a scene"
                verb: "puts on"
                noun: "grade"
                onPick: m => sl.setMode(m === "switches" ? "ask" : m)
                onTickAll: sl.tickAll()
                onUntickAll: sl.untickAll()
            }
            Quiet { text: "The colour grade a scene's game picture gets. Change sets how strong each part is; the next time the grade is applied it uses that." }
            Flow {
                objectName: "scenelookGrades"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: sl.grades
                    delegate: LookPreviewCard {
                        id: gcard
                        required property var modelData
                        readonly property bool inUse: sl.modeOf() === "fixed" && sl.tickedOf().indexOf(modelData.id) >= 0
                        name: modelData.name + (modelData.own ? " (yours)" : "")
                        preview: { "state": "none", "text": modelData.summary || "" }
                        selected: sl.sel === modelData.id || inUse
                        Row {
                            spacing: 2
                            Repeater { model: gcard.modelData.swatch; delegate: Rectangle { required property string modelData; width: 14; height: 14; radius: 3; color: modelData } }
                        }
                        Quiet { text: gcard.inUse ? "Selected" : (gcard.modelData.changed ? "Changed" : "As shipped") }
                        UButton { objectName: "scenelookUse:" + gcard.modelData.id; visible: sl.modeOf() !== "random"; text: gcard.inUse ? "Selected" : "Select"; enabled: !gcard.inUse; onClicked: sl.use(gcard.modelData.id) }
                        UCheckbox {
                            objectName: "scenelookTick:" + gcard.modelData.id
                            visible: sl.modeOf() === "random"
                            text: "In the random mix"
                            checked: sl.tickedOf().indexOf(gcard.modelData.id) >= 0
                            onClicked: { sl.tick(gcard.modelData.id, checked); checked = Qt.binding(() => sl.tickedOf().indexOf(gcard.modelData.id) >= 0) }
                        }
                        UButton { objectName: "scenelookEdit:" + gcard.modelData.id; text: sl.sel === gcard.modelData.id ? "Changing below" : "Change"; onClicked: sl.open(gcard.modelData.id) }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "scenelookScenesCard"
        title: "APPLY TO A SCENE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: sl.scenes.length ? "Each scene and the grade it has now. Apply uses the choice above; No look takes the grade off." : "Open a project to apply a grade to its scenes." }
            Repeater {
                model: sl.scenes
                delegate: Flow {
                    id: sr
                    required property var modelData
                    width: parent ? parent.width : 0
                    spacing: Theme.sp.s
                    Text { width: 260; elide: Text.ElideRight; textFormat: Text.PlainText; text: sr.modelData.name + ": " + sl.nameOf(sl.current[sr.modelData.id] || ""); color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                    UButton { objectName: "scenelookApply:" + sr.modelData.id; text: "Apply"; enabled: !sl.applying && sl.modeOf() !== "ask"; onClicked: sl.applyTo(sr.modelData.id, "") }
                    UButton { objectName: "scenelookNone:" + sr.modelData.id; text: "No look"; enabled: !sl.applying; onClicked: sl.applyTo(sr.modelData.id, "none") }
                }
            }
        }
    }

    UCard {
        objectName: "scenelookFilterCard"
        title: "LAYER FILTERS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "The starting values of a filter when you switch it on for a layer in the Look panel." }
            Flow {
                objectName: "scenelookFilters"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: sl.filters
                    delegate: LookPreviewCard {
                        id: fc
                        required property var modelData
                        name: modelData.name
                        preview: { "state": "none", "text": "" }
                        selected: sl.sel === modelData.id
                        Quiet { text: fc.modelData.changed ? "Changed" : "As shipped" }
                        UButton { objectName: "scenelookEdit:" + fc.modelData.id; text: sl.sel === fc.modelData.id ? "Changing below" : "Change"; onClicked: sl.open(fc.modelData.id) }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "scenelookEditCard"
        title: sl.detail ? "CHANGE: " + String(sl.detail.name).toUpperCase() : "CHANGE A LOOK"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !sl.detail; text: "Click Change on a grade or a filter." }
            Quiet { visible: !!sl.detail && !!sl.detail.note; text: sl.detail && sl.detail.note ? sl.detail.note : "" }
            Repeater {
                model: sl.detail && sl.detail.controls.length > 0 ? [sl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: sl.detail.controls
                    values: sl.detail.values
                    defaults: sl.detail.defaults
                    overridden: sl.detail.overridden
                    onChanged: (key, value) => sl.setValue(key, value)
                    onReset: sl.save({ op: "reset" })
                }
            }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, mode: modeOf(), ticked: tickedOf(), grades: grades.map(e => ({ id: e.id, changed: e.changed, own: !!e.own })),
            filters: filters.map(e => e.id), scenes: scenes.map(s => s.id), current: current,
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-scenelook-mode:<ask|fixed|random|all> | -use:<id> | -tick:<id>:on|off | -edit:<id> | -set:<key>:<json> | -reset
    // | -apply:<scene>[:<look|none>]
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        switch (verb) {
        case "settings-scenelook-mode": if (["ask", "fixed", "random", "all"].indexOf(arg) < 0) return false; setMode(arg); return true;
        case "settings-scenelook-use": use(arg); return true;
        case "settings-scenelook-tick": tick(parts[0], parts[1] === "on"); return true;
        case "settings-scenelook-edit": open(arg); return true;
        case "settings-scenelook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-scenelook-reset": save({ op: "reset" }); return true;
        case "settings-scenelook-apply": applyTo(parts[0], parts.length > 1 ? parts[1] : ""); return true;
        }
        return false;
    }
}
