// SPDX-License-Identifier: GPL-3.0-or-later
// The Creation workspace (W1.2, D477): what the studio already has for making clips, in one place. Left: the ways to start
// clip work (a recording, BeatDrop, Review, the clips folder, the clip settings) and the finished clips. Right: the jobs
// and their progress (the task manager's list, TaskView.qml). No new features: every button opens what it opened before.
// While you are live, jobs that make videos are queued and start after the stream (the clip queue already works so); the
// strip at the top says which of the two is true, and takes the same height in both cases, so nothing moves.
// Anchored by Main.qml under the On Air bar and above the status line; the pages are made on first use and kept.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: page
    required property var store
    required property var taskCenter
    property var windows: ({})           // fromRecording, beatdrop, review (Main.qml's dialogs)
    property bool active: false          // this workspace is the one shown
    signal socialsWanted()
    readonly property bool live: store.live
    readonly property string liveText: live
        ? "You are live. Clip jobs wait and start after the stream; you can queue them now."
        : "Off air. Clip jobs start as soon as you ask."
    readonly property int leftW: Math.min(380, Math.round(width * 0.38))
    readonly property bool reviewShown: store.flags["learning-review"] === true && store.reviewCount > 0
    readonly property bool beatdropOn: store.flags["beatdrop"] === true

    function probe() {
        return { active: active, live: live, liveText: liveText, tasks: taskView.probe(), library: library.probe(),
                 buttons: ["makeFromRecording", "beatdrop", "review", "openFolder", "clipSettings"].filter(n => {
                     const it = btnOf(n); return it !== null && it.visible }) }
    }
    function btnOf(n) {
        const m = { makeFromRecording: recBtn, beatdrop: bdBtn, review: revBtn, openFolder: folderBtn, clipSettings: setBtn };
        return m[n] || null;
    }
    // Probe actions: creation-open:<recording|beatdrop|review|folder|settings>; each does what its button does.
    function probeAction(a) {
        const m = { "creation-open:recording": recBtn, "creation-open:beatdrop": bdBtn, "creation-open:review": revBtn,
                    "creation-open:folder": folderBtn, "creation-open:settings": setBtn };
        const b = m[a];
        if (!b || !b.visible || !b.enabled) return false;
        b.clicked();
        return true;
    }

    component Word: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    Rectangle {
        id: strip
        objectName: "creationLiveStrip"
        anchors { left: parent.left; right: parent.right; top: parent.top }
        height: 34
        radius: Theme.radiusMedium
        color: Theme.c.panel
        border.width: 1
        border.color: page.live ? Theme.c.accent : Theme.c.border
        Text {
            objectName: "creationLiveText"
            anchors { left: parent.left; right: parent.right; leftMargin: Theme.sp.m; rightMargin: Theme.sp.m; verticalCenter: parent.verticalCenter }
            elide: Text.ElideRight
            text: page.liveText
            color: page.live ? Theme.c.text : Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }

    UPanel {
        id: startPanel
        objectName: "creationStart"
        title: "Make clips"
        anchors { left: parent.left; top: strip.bottom; topMargin: Theme.sp.m }
        width: page.leftW
        height: startCol.implicitHeight + 32 + 2 * Theme.sp.m + Theme.sp.xs
        Column {
            id: startCol
            width: parent.width
            spacing: Theme.sp.s
            UButton {
                id: recBtn
                objectName: "creationRecording"
                text: "Make clips from a recording…"
                iconName: "clip"
                tip: "Pick a recording that has no finished clips yet and make clips from it."
                onClicked: if (page.windows.fromRecording) page.windows.fromRecording.show()
            }
            UButton {
                id: bdBtn
                objectName: "creationBeatdrop"
                visible: page.beatdropOn
                text: "BeatDrop montage…"
                iconName: "play"
                tip: "See your BeatDrop montage and make a new take with one click."
                onClicked: if (page.windows.beatdrop) page.windows.beatdrop.show()
            }
            UButton {
                id: revBtn
                objectName: "creationReview"
                visible: page.reviewShown
                text: "Review reads (" + page.store.reviewCount + ")…"
                iconName: "flag"
                tip: "Optional: confirm or correct what the clip maker was not sure of. Nothing waits for it."
                onClicked: if (page.windows.review) page.windows.review.show()
            }
            Row {
                spacing: Theme.sp.s
                UButton {
                    id: folderBtn
                    objectName: "creationFolder"
                    text: "Open clips folder"
                    iconName: "folder"
                    tip: "Open the folder with your finished clips."
                    onClicked: page.store.openClipsFolder()
                }
                UButton {
                    id: setBtn
                    objectName: "creationSettings"
                    text: "Clip settings…"
                    iconName: "gear"
                    tip: "Open Settings on the Clips page: when clips are made, the reel look, music and speed."
                    onClicked: page.store.settingsWanted("")
                }
            }
            Word { objectName: "creationHint"; text: "Clips are made after the stream. Their progress shows on the right." }
        }
    }

    UPanel {
        id: libPanel
        objectName: "creationLibrary"
        title: "Finished clips"
        anchors { left: parent.left; top: startPanel.bottom; topMargin: Theme.sp.m; bottom: parent.bottom }
        width: page.leftW
        ClipLibrary {
            id: library
            anchors.fill: parent
            store: page.store
            active: page.active
            onSocialsWanted: page.socialsWanted()
        }
    }

    UPanel {
        id: jobsPanel
        objectName: "creationJobs"
        title: "Jobs and progress"
        anchors { left: startPanel.right; right: parent.right; top: strip.bottom; bottom: parent.bottom; leftMargin: Theme.sp.m; topMargin: Theme.sp.m }
        TaskView {
            id: taskView
            anchors.fill: parent
            taskCenter: page.taskCenter
            inline: true
            winVisible: page.active
        }
    }
}
