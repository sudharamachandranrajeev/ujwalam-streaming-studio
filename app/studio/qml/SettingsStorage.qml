// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Storage (ST1-ST3, D469): how much room each kind of Ujwalam data takes, what it is in plain words, what is
// safe to remove, and one button per kind that removes it (D332: one click, no "are you sure"). The sizes are measured by
// the UI server in the background, off air only (services/studio-ui/storage.mjs): this page only reads the small
// answer, when it opens and every 2 s while a measurement runs; no other polling, no disk work on the GUI thread. Every
// row keeps its height whatever its state (no layout jumps).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: sp
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m
    property var view: ({ categories: [], at: null, scanning: false, live: false })
    property string err: ""
    property string msg: ""
    property var busy: ({})
    readonly property bool scanning: view.scanning === true
    // the rows follow the ids; each reads its category by id, so a new answer changes only texts
    readonly property var byId: { const m = {}; for (const c of (view.categories || [])) m[c.id] = c; return m }
    readonly property var ids: ["recordings", "replays", "clips", "runs", "intermediates", "packages", "snapwork", "versions", "setup", "logs", "caches", "backups", "models"]

    function gb(b) { return b >= 1073741824 ? (b / 1073741824).toFixed(b >= 10737418240 ? 0 : 1) + " GB" : Math.max(0, b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB" }
    function summary() {
        if (view.at === null || view.at === undefined) return view.live ? "Sizes are measured when you are not live or recording." : "Measuring... this runs in the background and can take a minute.";
        return "Ujwalam's data uses " + gb(view.total || 0) + ". " + gb(view.removable || 0) + " can be freed safely." + (scanning ? " Measuring again..." : "");
    }
    function load(fresh) {
        Api.get("ui/api/storage" + (fresh ? "?fresh=1" : ""), (ok, b, e) => {
            if (!ok) { sp.err = "Could not read the storage sizes: " + e; return }
            sp.err = "";
            sp.view = b;
        });
    }
    function clear(id) {
        const x = Object.assign({}, busy); x[id] = true; busy = x;
        Api.post("ui/api/storage/clear", { category: id }, (ok, b, e) => {
            const y = Object.assign({}, sp.busy); delete y[id]; sp.busy = y;
            if (ok) sp.msg = b.message + (b.keptText && b.keptText.length ? " Kept: " + b.keptText.join(", ") + "." : "");
            else sp.msg = b && b.message ? b.message : "That did not work: " + e;
            sp.load(false);
        });
        return true;
    }
    // The spin boxes save after a short pause, not on every step (one request for a run of clicks).
    property var pendingLimits: ({})
    function queueLimits(body) { pendingLimits = Object.assign({}, pendingLimits, body); limitsTimer.restart(); }
    Timer { id: limitsTimer; interval: 800; repeat: false; onTriggered: { const b = sp.pendingLimits; sp.pendingLimits = ({}); sp.saveLimits(b); } }
    function saveLimits(body) {
        Api.post("ui/api/storage/limits", body, (ok, b, e) => {
            sp.msg = ok ? "Limits saved." : "Could not save the limits: " + e;
            sp.load(false);
        });
    }
    // D531: recordings still not fully made 3 days after they ended (<data>/clips/recordings-report.json): kept, never
    // deleted silently; one line per recording with Try again and Delete now (one click each, D332)
    property var report: ({ lines: [], olderThan3Days: { count: 0, gb: 0 }, overdue: { count: 0, gb: 0 } })
    property var repBusy: ({})
    function loadReport() {
        Api.get("ui/api/recordings/report", (ok, b, e) => { if (ok && b) sp.report = b; });
    }
    function reportSummary() {
        const old = report.olderThan3Days || { count: 0, gb: 0 };
        const n = (report.lines || []).length;
        if (!old.count && !n) return "No recording is older than 3 days. Each one is deleted as soon as all its clips, reels and long video are made.";
        return old.count + " recording file(s) older than 3 days use " + old.gb + " GB. " + (n ? n + " recording(s) below are not fully made: Ujwalam kept them and says why." : "");
    }
    function reportAct(name, op) {
        const x = Object.assign({}, repBusy); x[name] = op; repBusy = x;
        Api.post("ui/api/recordings/report/" + op, { name: name }, (ok, b, e) => {
            const y = Object.assign({}, sp.repBusy); delete y[name]; sp.repBusy = y;
            if (op === "retry") sp.msg = ok ? name + ": queued again. It runs when you are not live." : (b && b.reason ? b.reason : "That did not work: " + e);
            else sp.msg = ok ? name + ": deleted, " + b.freedGb + " GB freed." : (b && b.reason ? b.reason : b && b.kept ? "Some files were kept: " + b.kept.map(k => k.name + " (" + k.reason + ")").join(", ") : "That did not work: " + e);
            sp.loadReport(); sp.load(false);
        });
        return true;
    }
    Component.onCompleted: { load(false); loadReport() }
    onVisibleChanged: if (visible) { load(false); loadReport() }
    Timer { interval: 2000; repeat: true; running: sp.visible && (sp.scanning || ((sp.view.at === null || sp.view.at === undefined) && !sp.view.live)); onTriggered: sp.load(false) }

    // ---- probe (tests) ----
    function probe() {
        return { at: view.at, scanning: scanning, summary: summary(), msg: msg, err: err, reportSummary: reportSummary(), reportLines: (report.lines || []).length,
                 rows: ids.map(i => { const c = byId[i] || {}; return { id: i, name: c.name || "", bytes: c.bytes || 0, removable: (c.removable || {}).bytes || 0, count: (c.removable || {}).count || 0, clearable: c.clearable === true } }) };
    }

    UCard {
        title: "SPACE USED"
        Text {
            objectName: "storageSummary"
            width: parent.width
            height: 34
            wrapMode: Text.Wrap
            text: sp.summary()
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
        Repeater {
            model: sp.ids
            delegate: Rectangle {
                id: row
                required property var modelData
                readonly property var c: sp.byId[modelData] || ({ id: modelData, name: "", what: "", safe: "", bytes: 0, removable: { bytes: 0, count: 0 }, clearable: false, keptText: [] })
                objectName: "storageRow:" + modelData
                width: parent.width
                height: Math.max(112, rowCol.implicitHeight + 2 * Theme.sp.s)
                radius: 8
                color: Theme.c.field
                border.color: Theme.c.border
                Column {
                    id: rowCol
                    anchors.fill: parent
                    anchors.margins: Theme.sp.s
                    spacing: Theme.sp.xs
                    Row {
                        width: parent.width
                        spacing: Theme.sp.s
                        Text {
                            objectName: "storageName:" + row.modelData
                            width: parent.width - freeBtn.width - Theme.sp.s
                            height: freeBtn.height
                            verticalAlignment: Text.AlignVCenter
                            text: row.c.name + (sp.view.at ? "  ·  " + sp.gb(row.c.bytes || 0) : "")
                            elide: Text.ElideRight
                            color: Theme.c.text
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.body
                            font.weight: Font.DemiBold
                        }
                        UButton {
                            id: freeBtn
                            objectName: "storageClear:" + row.modelData
                            visible: row.modelData !== "models" && row.modelData !== "backups"
                            enabled: row.c.clearable === true && (row.c.removable || {}).count > 0 && !sp.view.live && sp.busy[row.modelData] !== true
                            text: sp.busy[row.modelData] === true ? "Removing..." : "Free " + sp.gb((row.c.removable || {}).bytes || 0)
                            tip: "Removes the " + ((row.c.removable || {}).count || 0) + " item(s) that are safe to remove, for good. Not while live or recording."
                            onClicked: sp.clear(row.modelData)
                        }
                    }
                    Text {
                        width: parent.width
                        height: 18
                        text: row.c.what
                        elide: Text.ElideRight
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Text {
                        width: parent.width
                        height: 18
                        text: "Safe to remove: " + row.c.safe
                        elide: Text.ElideRight
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Text {
                        objectName: "storageKept:" + row.modelData
                        width: parent.width
                        height: 18
                        text: (row.c.keptText || []).length ? "Kept: " + row.c.keptText.join(", ") : ""
                        elide: Text.ElideRight
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    // D503: why each kept recording is kept, one line per file
                    Text {
                        objectName: "storageKeptWhy:" + row.modelData
                        width: parent.width
                        visible: (row.c.keptDetails || []).length > 0
                        text: (row.c.keptDetails || []).join("\n")
                        wrapMode: Text.Wrap
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                }
            }
        }
        Row {
            spacing: Theme.sp.s
            UButton {
                objectName: "storageMeasure"
                text: "Refresh"
                enabled: !sp.scanning && !sp.view.live
                tip: "Measures every kind of data again, in the background."
                onClicked: sp.load(true)
            }
        }
        Text {
            objectName: "storageMessage"
            width: parent.width
            height: 34
            wrapMode: Text.Wrap
            text: sp.err !== "" ? sp.err : sp.msg
            color: sp.err !== "" ? Theme.c.danger : Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }

    UCard {
        title: "RECORDINGS KEPT PAST 3 DAYS"
        Text {
            objectName: "reportSummary"
            width: parent.width
            wrapMode: Text.Wrap
            text: sp.reportSummary()
            color: (sp.report.olderThan3Days || {}).count ? Theme.c.danger : Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
        Repeater {
            model: sp.report.lines || []
            delegate: Rectangle {
                id: rl
                required property var modelData
                objectName: "reportLine:" + modelData.name
                width: parent.width
                height: rlCol.implicitHeight + 2 * Theme.sp.s
                radius: 8
                color: Theme.c.field
                border.color: Theme.c.border
                Column {
                    id: rlCol
                    anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                    anchors.margins: Theme.sp.s
                    spacing: Theme.sp.xs
                    Row {
                        width: parent.width
                        spacing: Theme.sp.s
                        Text {
                            width: parent.width - retryBtn.width - delBtn.width - 2 * Theme.sp.s
                            height: retryBtn.height
                            verticalAlignment: Text.AlignVCenter
                            text: rl.modelData.name + "  ·  " + rl.modelData.gb + " GB  ·  kept " + rl.modelData.daysKept + " days"
                            elide: Text.ElideRight
                            color: Theme.c.text
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.body
                            font.weight: Font.DemiBold
                        }
                        UButton {
                            id: retryBtn
                            objectName: "reportRetry:" + rl.modelData.name
                            visible: (rl.modelData.buttons || []).indexOf("try-again") >= 0
                            enabled: sp.repBusy[rl.modelData.name] === undefined
                            text: sp.repBusy[rl.modelData.name] === "retry" ? "Queuing..." : "Try again"
                            tip: "Makes what is missing again, when you are not live."
                            onClicked: sp.reportAct(rl.modelData.name, "retry")
                        }
                        UButton {
                            id: delBtn
                            objectName: "reportDelete:" + rl.modelData.name
                            enabled: sp.repBusy[rl.modelData.name] === undefined && !sp.view.live
                            text: sp.repBusy[rl.modelData.name] === "delete" ? "Deleting..." : "Delete now"
                            tip: "Deletes this recording's files for good (" + rl.modelData.gb + " GB). Not while live or recording."
                            onClicked: sp.reportAct(rl.modelData.name, "delete")
                        }
                    }
                    Text {
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: ((rl.modelData.notMade || []).length ? "Not made: " + rl.modelData.notMade.join(", ") + ". " : "") + "Why: " + rl.modelData.reason + "."
                        color: Theme.c.text
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Text {
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: "Files: " + (rl.modelData.files || []).map(f => f.name + " (" + f.gb + " GB)").join(", ")
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Text {
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: rl.modelData.action
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                }
            }
        }
    }

    UCard {
        title: "AUTOMATIC TIDY"
        Row {
            spacing: Theme.sp.s
            height: 40
            Text { height: parent.height; verticalAlignment: Text.AlignVCenter; text: "Keep posted clips and replays for"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body }
            USpin {
                objectName: "storageKeepDays"
                label: "Days to keep posted clips and replays"
                suffix: " days"
                from: 0; to: 3650
                value: sp.view.settings && sp.view.settings.keepDays !== null && sp.view.settings.keepDays !== undefined ? sp.view.settings.keepDays : 7
                onValueModified: sp.queueLimits({ keepDays: value })
            }
        }
        Row {
            spacing: Theme.sp.s
            height: 40
            Text { height: parent.height; verticalAlignment: Text.AlignVCenter; text: "Keep Ujwalam data under (0 = no limit)"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body }
            USpin {
                objectName: "storageMaxGB"
                label: "Most gigabytes Ujwalam data may use"
                suffix: " GB"
                from: 0; to: 100000
                value: sp.view.settings && sp.view.settings.maxGB ? sp.view.settings.maxGB : 0
                onValueModified: sp.queueLimits({ maxGB: value })
            }
        }
        FeatureSwitch {
            box: sp.box; fid: "storage-auto-tidy"
            text: "Tidy storage automatically"
            hint: "Every hour, after each clip job and when Ujwalam starts, when you are not live: removes unfinished render files, clip work folders and post copies once their posts are out, posted clips and replay files older than your keep days, and old app versions after an update. If you set a size limit (it counts only what Ujwalam can remove here, not models, backups or app versions), it also removes posted clips and replays inside the keep days until you are under it. Raw recordings are cleared by Delete clipped recordings in Settings > Clips. Never touched: clips not posted yet, held posts, recordings a clip job needs, models, settings and what Ujwalam has learned. Changes when you click Save."
        }
    }
}
