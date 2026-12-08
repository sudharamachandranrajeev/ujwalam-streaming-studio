// SPDX-License-Identifier: GPL-3.0-or-later
// The finished clips list of the Creation page (W1.2, D477): the clip packages that were made after a stream, read from the same
// route the Posts window reads (ui/api/posts); no new data source. Read only: it shows each package's name, where it is for and
// its state. Editing, approving and posting stay in Socials (the button says so). Read when the page is shown and on Refresh;
// nothing polls.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: lib
    required property var store
    property bool active: false          // the Creation page is shown
    signal socialsWanted()
    property var posts: []
    property string info: "Loading..."
    property string folderPath: ""
    property int gen: 0
    property int reads: 0

    onActiveChanged: if (active) reload()
    function reload() {
        const g = ++gen;
        reads++;
        Api.get("ui/api/folders", (fok, fb) => {
            if (g === gen && fok && fb && typeof fb.clips === "string") folderPath = fb.clips;
        });
        Api.get("ui/api/posts", (ok, r, err) => {
            if (g !== gen) return;
            if (!ok) {
                posts = [];
                info = String(err).indexOf("posting-off") >= 0 ? "Finished clips show here once Posting is on (Settings)." : "Finished clips are not available: " + err;
                return;
            }
            posts = (r.posts || []);
            info = posts.length === 0 ? "No finished clips yet. They appear here after a stream or a recording."
                 : posts.length + (posts.length === 1 ? " finished clip." : " finished clips.");
        });
    }
    function openClipsFolder() {
        Api.post("ui/api/folders/open", { kind: "clips" }, (ok, r, err) => {
            if (!ok) lib.store.say("Could not open the clips folder: " + ((r && r.detail) ? String(r.detail) : err));
        });
    }
    function openPostFolder(id) {
        Api.post("ui/api/posts/open", { id: id }, (ok, r, err) => {
            if (!ok) lib.store.say("Could not open the folder: " + ((r && r.detail) ? String(r.detail) : err));
        });
    }
    function rowTitle(p) { return String(p.title || p.clipId || p.id || "") }
    function rowMeta(p) {
        return [p.target || "", p.status || "", p.queueState || "", p.sourceName ? ("File: " + p.sourceName) : ""].filter(x => x !== "").join("  -  ");
    }
    function probe() { return { active: active, info: info, folder: folderPath, reads: reads, rows: posts.map(p => ({ title: rowTitle(p), meta: rowMeta(p) })) } }

    Item {
        id: top
        anchors { left: parent.left; right: parent.right; top: parent.top }
        height: 30
        Text {
            objectName: "libInfo"
            anchors { left: parent.left; right: btns.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
            elide: Text.ElideRight
            text: lib.info
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Row {
            id: btns
            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.xs
            UButton {
                objectName: "libRefresh"
                text: "Refresh"
                implicitHeight: 26
                tip: "Read the list again."
                focusPolicy: Qt.NoFocus
                onClicked: lib.reload()
            }
            UButton {
                objectName: "libOpenFolder"
                text: "Open folder"
                implicitHeight: 26
                tip: lib.folderPath !== "" ? ("Open " + lib.folderPath) : "Open your finished clips folder."
                focusPolicy: Qt.NoFocus
                onClicked: lib.openClipsFolder()
            }
            UButton {
                objectName: "libToSocials"
                text: "Open in Socials"
                implicitHeight: 26
                tip: "Edit the text of a clip, approve it and schedule it in the Socials workspace."
                focusPolicy: Qt.NoFocus
                onClicked: lib.socialsWanted()
            }
        }
    }
    Text {
        id: folderLine
        objectName: "libFolderPath"
        anchors { left: parent.left; right: parent.right; top: top.bottom; topMargin: 2 }
        visible: lib.folderPath !== ""
        height: visible ? implicitHeight : 0
        elide: Text.ElideMiddle
        textFormat: Text.PlainText
        text: "Clips folder: " + lib.folderPath
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.caption
        HoverHandler { id: fph }
        ToolTip.visible: fph.hovered && lib.folderPath !== ""
        ToolTip.text: lib.folderPath
        ToolTip.delay: 400
    }
    ListView {
        id: list
        objectName: "libList"
        anchors { left: parent.left; right: parent.right; top: folderLine.bottom; topMargin: Theme.sp.xs; bottom: parent.bottom }
        clip: true
        spacing: Theme.sp.xs
        boundsBehavior: Flickable.StopAtBounds
        ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }
        model: lib.posts
        delegate: Rectangle {
            id: row
            required property var modelData
            width: ListView.view.width
            height: 46
            radius: Theme.radiusMedium
            color: Theme.c.field
            border.width: 1
            border.color: Theme.c.border
            Column {
                anchors { left: parent.left; leftMargin: Theme.sp.m; right: rowOpen.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                Text {
                    width: parent.width
                    elide: Text.ElideRight
                    textFormat: Text.PlainText
                    text: lib.rowTitle(row.modelData)
                    color: Theme.c.text
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.body
                }
                Text {
                    width: parent.width
                    elide: Text.ElideRight
                    textFormat: Text.PlainText
                    text: lib.rowMeta(row.modelData)
                    color: Theme.c.muted
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.caption
                }
            }
            UButton {
                id: rowOpen
                objectName: "libRowOpen:" + row.modelData.id
                anchors { right: parent.right; rightMargin: Theme.sp.m; verticalCenter: parent.verticalCenter }
                text: "Open folder"
                implicitHeight: 26
                tip: "Open this clip's package folder."
                focusPolicy: Qt.NoFocus
                onClicked: lib.openPostFolder(row.modelData.id)
            }
        }
    }
}
