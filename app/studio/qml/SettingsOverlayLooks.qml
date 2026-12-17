// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Overlay and alert looks (D517, L3): each element type (lower third, start/BRB/end cards, ticker, badges,
// frames ...) with its styles, the viewer alerts, and the banners and graphics imported into the elements library
// (services/looks/overlays.mjs through ui/api/look-settings/chat?page=overlays). Which style an element type gets: as set
// on each element, "Only the selected one", "Random from the ticked" or "Random from all". An imported graphic picked for a type is drawn with the
// element's live words (a viewer name) under or beside it; words inside the picture stay. A change saves at once (D332):
// the elements page shows it from its next poll, the alert page from its next alert, also on air. L3b: an imported graphic per
// alert kind (follow, sub, raid) with the viewer name under or beside it (the alert box port reads it per alert).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: ol
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string pageId: "overlays"
    readonly property string api: "ui/api/look-settings/chat"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property var detail: null
    property string sel: ""
    property string kind: ""           // the element type shown
    property var previews: ({})
    property var want: ({})
    property string info: ""
    property int editGen: 0
    readonly property var types: view && view.types ? view.types : []
    readonly property var imported: view && view.imported ? view.imported : []
    readonly property var alerts: view && view.alerts ? [view.alerts] : []
    readonly property var alertGraphics: view && view.alertGraphics ? view.alertGraphics : []
    property string alertKind: "alert-follow"   // the alert kind whose graphic is shown
    readonly property var alertCur: { for (const g of alertGraphics) if (g.kind === alertKind) return g; return alertGraphics.length ? alertGraphics[0] : null }
    readonly property var cur: { for (const t of types) if (t.kind === kind) return t; return types.length ? types[0] : null }
    readonly property var styles: cur ? cur.styles : []
    readonly property bool shown: box.page === "Overlay and alert looks" && box.opened
    onShownChanged: if (shown) load()

    function typeOf(k) { for (const t of types) if (t.kind === k) return t; return null }
    function modeOf(k) { if (want[k]) return "random"; const t = typeOf(k); return t && t.choice ? t.choice.mode : "switches" }
    function tickedOf(k) { const t = typeOf(k); return t && t.choice ? t.choice.ticked : [] }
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
        UButton { objectName: "ovlookPreviewH:" + br.itemId; text: "Preview H"; tip: "Opens the alerts playing with your values in your browser, horizontal. Works while the studio runs; nothing goes on air."; onClicked: ol.openBrowser(br.itemId, "h") }
        UButton { objectName: "ovlookPreviewV:" + br.itemId; text: "Preview V"; tip: "Opens the alerts playing with your values in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: ol.openBrowser(br.itemId, "v") }
    }
    // the elements' styles show on the element page itself (the Elements panel's preview: every element on that canvas)
    function openElements(cv) {
        Api.get("ui/api/elements", (ok, b, err) => {
            const u = ok && b && b.previewUrls ? b.previewUrls[cv] : null;
            if (!u) { lastBrowser = "no-overlay"; info = ok ? "The preview needs the studio engine running (it starts the overlay pages)." : errText(b, err); return }
            lastBrowser = Api.openElementsPreview(u);
            info = lastBrowser === "opened" || lastBrowser === "headless" ? "The element page " + cv + " opened in your browser (not on air)." : "The preview could not be opened.";
        });
    }

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get(api + "?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Overlay and alert looks are not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            if (kind === "" && b.types && b.types.length) kind = b.types[0].kind;
            seedPreviews();
            if (sel !== "") open(sel);
        });
    }
    function cards() { return styles.concat(alerts).concat(imported) }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) {
        Api.post(api + "/preview", { page: pageId, id: id }, (ok, b, err) => {
            if (ok) setPreview(id, b);
            else setPreview(id, { state: "failed", text: errText(b, err) });
        });
    }
    readonly property var waitingStates: ["queued", "rendering", "after-stream", "engine-busy"]
    function hasFrames(id) { const p = previews[id]; return !!p && Array.isArray(p.frames) && p.frames.length > 0 }
    function seedPreviews() {
        for (const it of cards()) {
            if (hasFrames(it.id) && it.preview === "ready") continue;
            if (it.preview === "ready" || waitingStates.indexOf(it.preview) >= 0) askPreview(it.id);
            else setPreview(it.id, { state: it.preview || "none" });
        }
    }
    function askPreviews() { for (const it of cards()) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) askPreview(it.id) } }
    function pending() { for (const it of cards()) { const p = previews[it.id]; if (p && waitingStates.indexOf(p.state) >= 0) return true } return false }
    function showType(k) { kind = k; seedPreviews() }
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
    function choose(k, body, done) {
        info = "";
        Api.post(api + "/choice", Object.assign({ page: pageId, group: k }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            const w = Object.assign({}, want); delete w[k]; want = w;
            info = done;
            load();
        });
    }
    function styleName(id) { for (const t of styles) if (t.id === id) return t.name; return "" }
    function tickAll(k) { const t = typeOf(k); if (t && t.styles.length) choose(k, { mode: "random", ticked: t.styles.map(i => i.id) }, "Saved. Every style is ticked.") }
    function untickAll(k) { const t = tickedOf(k); if (t.length > 1) choose(k, { mode: "random", ticked: [t[0]] }, "Saved. One style stays ticked: random needs at least one.") }
    function setMode(k, m) {
        if (m === "all") { tickAll(k); return }
        if (m === "switches") { choose(k, { mode: "switches" }, "Saved. Each element keeps the style set on it."); return }
        const t = tickedOf(k);
        if (m === "fixed") {
            if (t.length) { choose(k, { mode: "fixed", ticked: [t[0]] }, "Saved. It shows from the next update."); return }
            info = "Click Select on the style you want."; return
        }
        if (t.length) { choose(k, { mode: "random", ticked: t }, "Saved. Each element of this type gets one of the ticked styles."); return }
        const w = Object.assign({}, want); w[k] = true; want = w;
        info = "Tick at least one style below.";
    }
    function use(k, id) { choose(k, { mode: "fixed", ticked: [id] }, "Saved. It shows from the next update.") }
    function tick(k, id, on) {
        const t = tickedOf(k).filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick another choice above."; load(); return }
        choose(k, { mode: "random", ticked: t }, "Saved.");
    }
    function pickGraphic(k, item, place) {
        info = "";
        const body = item === null ? { page: pageId, kind: k, item: null } : { page: pageId, kind: k, item: item, place: place };
        Api.post(api + "/graphic", body, (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); return }
            info = k.indexOf("alert-") === 0 ? (item === null ? "Saved. No graphic for this alert." : "Saved. The graphic shows with the viewer name from the next alert.")
                : item === null ? "Saved. No graphic for this type." : "Saved. The graphic shows with the live words from the next update.";
            load();
        });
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
            info = b.note ? "Saved. " + b.note : "Saved. It shows from the next update, also while live.";
            load();
        });
    }
    Timer {
        interval: 3000
        repeat: true
        running: ol.shown && ol.loaded && ol.pending()
        onTriggered: ol.askPreviews()
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        objectName: "ovlookTypeCard"
        title: "ELEMENT TYPE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Pick a type to set its style and graphic. Which elements are on stays in the Elements panel." }
            Flow {
                objectName: "ovlookTypes"
                width: parent.width
                spacing: Theme.sp.s
                Repeater {
                    model: ol.types
                    delegate: UToggle {
                        required property var modelData
                        objectName: "ovlookType:" + modelData.kind
                        text: modelData.name
                        checked: ol.cur && ol.cur.kind === modelData.kind
                        onClicked: { ol.showType(modelData.kind); checked = Qt.binding(() => ol.cur && ol.cur.kind === modelData.kind) }
                    }
                }
            }
            Text {
                objectName: "ovlookInfo"
                width: parent.width
                wrapMode: Text.Wrap
                text: ol.info
                visible: text !== ""
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
    }

    UCard {
        objectName: "ovlookStyleCard"
        title: ol.cur ? "STYLES: " + String(ol.cur.name).toUpperCase() : "STYLES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            PlayModePicker {
                objectName: "ovlookPicker"
                idPrefix: "ovlookMode:"
                textName: "ovlookModeText"
                loaded: ol.loaded && !!ol.cur
                mode: ol.cur ? ol.modeOf(ol.cur.kind) : "switches"
                wantRandom: !!ol.cur && !!ol.want[ol.cur.kind]
                hasSwitches: true
                switchesLabel: "As set on each element"
                switchesSentence: "Each element keeps the style set on the element itself."
                selectedName: ol.cur && ol.modeOf(ol.cur.kind) === "fixed" && ol.tickedOf(ol.cur.kind).length ? ol.styleName(ol.tickedOf(ol.cur.kind)[0]) : ""
                tickedCount: ol.cur ? ol.tickedOf(ol.cur.kind).length : 0
                totalCount: ol.styles.length
                where: ol.cur ? "Every " + String(ol.cur.name).toLowerCase() : "Every element"
                verb: "uses"
                noun: "style"
                onPick: m => ol.setMode(ol.cur.kind, m)
                onTickAll: ol.tickAll(ol.cur.kind)
                onUntickAll: ol.untickAll(ol.cur.kind)
            }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                UButton { objectName: "ovlookElementsH"; text: "Preview H"; tip: "Opens the element page in your browser, horizontal: your elements with the styles saved now. Works while the studio runs; nothing goes on air."; onClicked: ol.openElements("H") }
                UButton { objectName: "ovlookElementsV"; text: "Preview V"; tip: "Opens the element page in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: ol.openElements("V") }
            }
            Flow {
                objectName: "ovlookStyles"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: ol.styles
                    delegate: LookPreviewCard {
                        id: sc
                        required property var modelData
                        readonly property string k: ol.cur ? ol.cur.kind : ""
                        readonly property bool inUse: ol.modeOf(k) === "fixed" && ol.tickedOf(k).indexOf(modelData.id) >= 0
                        name: modelData.name
                        preview: ol.previews[modelData.id] || null
                        selected: ol.sel === modelData.id || inUse
                        Quiet { text: sc.inUse ? "Selected" : (sc.modelData.changed ? "Changed" : "As shipped") }
                        UButton {
                            objectName: "ovlookUse:" + sc.modelData.id
                            visible: ol.modeOf(sc.k) !== "random"
                            text: sc.inUse ? "Selected" : "Select"
                            enabled: !sc.inUse
                            onClicked: ol.use(sc.k, sc.modelData.id)
                        }
                        UCheckbox {
                            objectName: "ovlookTick:" + sc.modelData.id
                            visible: ol.modeOf(sc.k) === "random"
                            text: "In the random mix"
                            checked: ol.tickedOf(sc.k).indexOf(sc.modelData.id) >= 0
                            onClicked: { ol.tick(sc.k, sc.modelData.id, checked); checked = Qt.binding(() => ol.tickedOf(sc.k).indexOf(sc.modelData.id) >= 0) }
                        }
                        UButton {
                            objectName: "ovlookEdit:" + sc.modelData.id
                            text: ol.sel === sc.modelData.id ? "Changing below" : "Change"
                            onClicked: ol.open(sc.modelData.id)
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "ovlookGraphicCard"
        visible: !!ol.cur && ol.cur.graphic
        title: "GRAPHIC FROM YOUR IMPORTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet {
                objectName: "ovlookPicked"
                text: !ol.cur ? "" : ol.cur.picked ? "Selected: " + ol.cur.picked.name + ", live words " + (ol.cur.picked.place === "beside" ? "beside it." : "under it.")
                    : (ol.imported.length ? "No graphic. Pick one of your imported banners or graphics below; the live words (a viewer name) go under or beside it." : "Nothing imported yet. Import banners and graphics on Settings > Looks first.")
            }
            UButton { objectName: "ovlookGraphicNone"; visible: !!ol.cur && !!ol.cur.picked; text: "No graphic"; onClicked: ol.pickGraphic(ol.cur.kind, null, "") }
            Flow {
                objectName: "ovlookImported"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: ol.imported
                    delegate: LookPreviewCard {
                        id: gcard
                        required property var modelData
                        readonly property bool inUse: !!ol.cur && !!ol.cur.picked && ol.cur.picked.item === modelData.id
                        name: modelData.name
                        preview: ol.previews[modelData.id] || null
                        selected: inUse
                        Quiet { text: gcard.inUse ? "Selected" : "Imported" }
                        UButton {
                            objectName: "ovlookShow:" + gcard.modelData.id
                            visible: !ol.hasFrames(gcard.modelData.id)
                            text: "Show preview"
                            enabled: !ol.previews[gcard.modelData.id] || ol.waitingStates.indexOf(ol.previews[gcard.modelData.id].state) < 0
                            onClicked: ol.askPreview(gcard.modelData.id)
                        }
                        UButton { objectName: "ovlookUnder:" + gcard.modelData.id; text: "Select, words under"; onClicked: ol.pickGraphic(ol.cur.kind, gcard.modelData.id, "under") }
                        UButton { objectName: "ovlookBeside:" + gcard.modelData.id; text: "Select, words beside"; onClicked: ol.pickGraphic(ol.cur.kind, gcard.modelData.id, "beside") }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "ovlookAlertsCard"
        title: "VIEWER ALERTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Follow, sub, raid and the other alerts: how long each shows, how many at once, which kinds show. A change shows from the next alert." }
            Flow {
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: ol.alerts
                    delegate: LookPreviewCard {
                        id: ac
                        required property var modelData
                        name: modelData.name
                        preview: ol.previews[modelData.id] || null
                        selected: ol.sel === modelData.id
                        Quiet { text: ac.modelData.changed ? "Changed" : "As shipped" }
                        UButton {
                            objectName: "ovlookShow:" + ac.modelData.id
                            visible: !ol.hasFrames(ac.modelData.id)
                            text: "Show preview"
                            enabled: !ol.previews[ac.modelData.id] || ol.waitingStates.indexOf(ol.previews[ac.modelData.id].state) < 0
                            onClicked: ol.askPreview(ac.modelData.id)
                        }
                        UButton { objectName: "ovlookEdit:" + ac.modelData.id; text: ol.sel === ac.modelData.id ? "Changing below" : "Change"; onClicked: ol.open(ac.modelData.id) }
                        BrowserRow { itemId: ac.modelData.id }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "ovlookAlertGraphicCard"
        visible: ol.alertGraphics.length > 0
        title: "ALERT GRAPHICS FROM YOUR IMPORTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "A follow, sub or raid alert can show one of your imported banners or graphics, with the viewer name under or beside it. Words inside the picture stay." }
            Flow {
                objectName: "ovlookAlertKinds"
                width: parent.width
                spacing: Theme.sp.s
                Repeater {
                    model: ol.alertGraphics
                    delegate: UToggle {
                        required property var modelData
                        objectName: "ovlookAlertKind:" + modelData.kind
                        text: modelData.name
                        checked: !!ol.alertCur && ol.alertCur.kind === modelData.kind
                        onClicked: { ol.alertKind = modelData.kind; checked = Qt.binding(() => !!ol.alertCur && ol.alertCur.kind === modelData.kind) }
                    }
                }
            }
            Quiet {
                objectName: "ovlookAlertPicked"
                text: !ol.alertCur ? "" : ol.alertCur.picked ? "Selected: " + ol.alertCur.picked.name + ", viewer name " + (ol.alertCur.picked.place === "beside" ? "beside it." : "under it.")
                    : (ol.imported.length ? "No graphic: the alert shows as text. Pick one of your imports below." : "Nothing imported yet. Import banners and graphics on Settings > Looks first.")
            }
            UButton { objectName: "ovlookAlertGraphicNone"; visible: !!ol.alertCur && !!ol.alertCur.picked; text: "No graphic"; onClicked: ol.pickGraphic(ol.alertCur.kind, null, "") }
            Flow {
                objectName: "ovlookAlertImported"
                width: parent.width
                spacing: Theme.sp.m
                Repeater {
                    model: ol.alertCur ? ol.imported : []
                    delegate: LookPreviewCard {
                        id: agc
                        required property var modelData
                        readonly property bool inUse: !!ol.alertCur && !!ol.alertCur.picked && ol.alertCur.picked.item === modelData.id
                        name: modelData.name
                        preview: ol.previews[modelData.id] || null
                        selected: inUse
                        Quiet { text: agc.inUse ? "Selected" : "Imported" }
                        UButton { objectName: "ovlookAlertUnder:" + agc.modelData.id; text: "Select, name under"; onClicked: ol.pickGraphic(ol.alertCur.kind, agc.modelData.id, "under") }
                        UButton { objectName: "ovlookAlertBeside:" + agc.modelData.id; text: "Select, name beside"; onClicked: ol.pickGraphic(ol.alertCur.kind, agc.modelData.id, "beside") }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "ovlookEditCard"
        title: ol.detail ? "CHANGE: " + String(ol.detail.name).toUpperCase() : "CHANGE A STYLE OR THE ALERTS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !ol.detail; text: "Click Change on a style or on the alerts." }
            Quiet { visible: !!ol.detail && !!ol.detail.note; text: ol.detail && ol.detail.note ? ol.detail.note : "" }
            Repeater {
                model: ol.detail && ol.detail.controls.length > 0 ? [ol.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: ol.detail.controls
                    values: ol.detail.values
                    defaults: ol.detail.defaults
                    overridden: ol.detail.overridden
                    onChanged: (key, value) => ol.setValue(key, value)
                    onReset: ol.save({ op: "reset" })
                }
            }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, browser: lastBrowser, kind: cur ? cur.kind : "", types: types.map(t => t.kind), mode: cur ? modeOf(cur.kind) : "", ticked: cur ? tickedOf(cur.kind) : [],
            styles: styles.map(s => s.id), picked: cur && cur.picked ? cur.picked : null, imported: imported.map(x => x.id), alerts: alerts.map(a => a.id),
            alertKind: alertCur ? alertCur.kind : "", alertGraphics: alertGraphics.map(g => ({ kind: g.kind, picked: g.picked || null })),
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-ovlook-type:<kind> | -mode:<switches|fixed|random> | -use:<id> | -tick:<id>:on|off | -edit:<id> | -show:<id>
    // | -graphic:<item|none>:<under|beside> | -set:<key>:<json> | -reset   (mode/use/tick/graphic act on the type shown)
    // | -alertgraphic:<alert-follow|alert-sub|alert-raid>:<item|none>:<under|beside> | -browser:<id>:<h|v> | -elements:<H|V>
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        const k = cur ? cur.kind : "";
        switch (verb) {
        case "settings-ovlook-type": if (!typeOf(arg)) return false; showType(arg); return true;
        case "settings-ovlook-mode": if (!k || ["switches", "fixed", "random", "all"].indexOf(arg) < 0) return false; setMode(k, arg); return true;
        case "settings-ovlook-use": if (!k) return false; use(k, arg); return true;
        case "settings-ovlook-tick": if (!k) return false; tick(k, parts[0], parts[1] === "on"); return true;
        case "settings-ovlook-edit": open(arg); return true;
        case "settings-ovlook-show": askPreview(arg); return true;
        case "settings-ovlook-graphic": if (!k) return false; pickGraphic(k, parts[0] === "none" ? null : parts[0], parts[1] || "under"); return true;
        case "settings-ovlook-alertgraphic": {
            let g = null; for (const x of alertGraphics) if (x.kind === parts[0]) g = x;
            if (!g) return false;
            alertKind = g.kind; pickGraphic(g.kind, parts[1] === "none" ? null : parts[1], parts[2] || "under"); return true
        }
        case "settings-ovlook-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "settings-ovlook-reset": save({ op: "reset" }); return true;
        case "settings-ovlook-browser": if (parts[1] !== "h" && parts[1] !== "v") return false; openBrowser(parts[0], parts[1]); return true;
        case "settings-ovlook-elements": if (arg !== "H" && arg !== "V") return false; openElements(arg); return true;
        }
        return false;
    }
}
