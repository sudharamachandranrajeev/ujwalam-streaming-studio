// SPDX-License-Identifier: GPL-3.0-or-later
// The Creation workspace (W1.2, D477; the menu D496, 2026-12-06). It opens on a "make something" menu: big cards, each one
// opening the guided flow that already exists for it (no new flows). Order: New reel, New BeatDrop, New long video, New
// snap, then Clip settings, Open clips folder and (when there are reads to confirm) Review reads. Under the cards: the
// finished clips.
// The render jobs are not on this page any more (user, 2026-12-06: it had become a render progress viewer). A small
// "Queue" button with the number of jobs opens the existing task panel (TaskCenter.qml, a FloatSurface), which has the
// universal Clip speed control (SpeedControl.qml) and "Do this next" on waiting jobs.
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
    readonly property bool reviewShown: store.flags["learning-review"] === true && store.reviewCount > 0
    readonly property bool beatdropOn: store.flags["beatdrop"] === true
    // The jobs in the queue button: the ones working or waiting (finished ones are not counted).
    readonly property int queueCount: taskCenter.running + taskCenter.waiting
    readonly property int cardGap: Theme.sp.m
    readonly property int perRow: width >= 1000 ? 4 : width >= 760 ? 3 : 2
    readonly property real cardW: Math.floor((width - (perRow - 1) * cardGap) / perRow)

    // The cards, in this order. `shown` hides one that does not apply (BeatDrop off, nothing to review).
    readonly property var cards: [
        { id: "reel", title: "New reel", icon: "clip", shown: true, sub: "Pick a recording and make short clips and reels from it.",
          tip: "Pick a recording that has no finished clips yet and make clips and reels from it." },
        { id: "beatdrop", title: "New BeatDrop", icon: "play", shown: beatdropOn, sub: "A montage cut to the beat, with a new take in one click.",
          tip: "See your BeatDrop montage and make a new take with one click." },
        { id: "long", title: "New long video", icon: "record", shown: true, sub: "Pick a recording. Its long highlights video follows the clips.",
          tip: "Pick a recording. The long highlights video is made after its clips when \"Long highlights video after each recording\" is on in Clip settings." },
        { id: "snap", title: "New snap", icon: "flag", shown: true, sub: "Kill snaps from your kills: pick their styles and posting in Socials.",
          tip: "Snaps are made from your kills while you play. Their styles and where they are posted are set in Socials." },
        { id: "settings", title: "Clip settings", icon: "gear", shown: true, sub: "Look, music, captions, slow motion, speed and video quality.",
          tip: "Open Settings on the Clips page: when clips are made, the reel look, music, captions, slow motion, processing speed and video quality." },
        { id: "folder", title: "Open clips folder", icon: "folder", shown: true, sub: "The folder with your finished clips.",
          tip: "Open the folder with your finished clips." },
        { id: "review", title: "Review reads (" + store.reviewCount + ")", icon: "flag", shown: reviewShown, sub: "Optional: confirm what the clip maker was not sure of.",
          tip: "Optional: confirm or correct what the clip maker was not sure of. Nothing waits for it." }
    ]
    readonly property var shownCards: cards.filter(c => c.shown)

    function open(id) {
        if (id === "reel" || id === "long") { if (windows.fromRecording) windows.fromRecording.show() }
        else if (id === "beatdrop") { if (windows.beatdrop) windows.beatdrop.show() }
        else if (id === "snap") page.socialsWanted()
        else if (id === "settings") store.settingsWanted("")
        else if (id === "folder") store.openClipsFolder()
        else if (id === "review") { if (windows.review) windows.review.show() }
    }
    function probe() {
        return { active: active, live: live, liveText: liveText, library: library.probe(),
                 cards: shownCards.map(c => ({ id: c.id, title: c.title, sub: c.sub })), perRow: perRow, cardWidth: cardW,
                 cardsBottom: cardsBox.y + cardsBox.height, libraryTop: libPanel.y,
                 queue: { text: queueBtn.text, count: queueCount, enabled: queueBtn.enabled, panelOpen: taskCenter.open },
                 jobsOnPage: false }
    }
    // Probe actions: creation-open:<reel|recording|beatdrop|long|snap|settings|folder|review> clicks that card;
    // creation-queue clicks the queue button.
    function probeAction(a) {
        if (a === "creation-queue") { if (!queueBtn.enabled) return false; queueBtn.clicked(); return true }
        const id = a.startsWith("creation-open:") ? a.slice(14) : "";
        const name = id === "recording" ? "reel" : id;
        const it = cardsRepeater.itemAt(shownCards.findIndex(c => c.id === name));
        if (!it || !it.enabled) return false;
        it.clicked();
        return true;
    }

    component Card: Button {
        id: card
        required property var info
        property real cardW: 200
        focusPolicy: Qt.NoFocus
        width: cardW
        height: 96
        hoverEnabled: true
        Accessible.name: info.title
        ToolTip.visible: hovered && info.tip !== ""
        ToolTip.text: info.tip
        ToolTip.delay: 500
        background: Rectangle {
            radius: Theme.radiusMedium
            color: card.down ? Theme.c.panel : Theme.c.field
            border.width: 1
            border.color: card.hovered ? Theme.c.accent : Theme.c.border
            Behavior on border.color { ColorAnimation { duration: Theme.fast } }
        }
        contentItem: Row {
            spacing: Theme.sp.m
            leftPadding: Theme.sp.l
            Item {
                width: 28
                height: card.height
                Image {
                    anchors.centerIn: parent
                    source: Theme.icon(card.info.icon, "accentHi", 22)
                    width: 22
                    height: 22
                }
            }
            Column {
                anchors.verticalCenter: parent.verticalCenter
                width: card.width - 28 - 2 * Theme.sp.l - Theme.sp.m
                spacing: Theme.sp.xs
                Text {
                    width: parent.width
                    text: card.info.title
                    elide: Text.ElideRight
                    color: Theme.c.text
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.body
                    font.weight: Font.DemiBold
                }
                Text {
                    width: parent.width
                    text: card.info.sub
                    wrapMode: Text.Wrap
                    maximumLineCount: 2
                    elide: Text.ElideRight
                    color: Theme.c.muted
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.small
                }
            }
        }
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
            anchors { left: parent.left; right: queueBtn.left; leftMargin: Theme.sp.m; rightMargin: Theme.sp.m; verticalCenter: parent.verticalCenter }
            elide: Text.ElideRight
            text: page.liveText
            color: page.live ? Theme.c.text : Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        // The jobs list is not here: this button opens it as a panel (TaskCenter's FloatSurface). Its width does not change
        // with the count (a fixed minimum), so the strip never shifts.
        UButton {
            id: queueBtn
            objectName: "creationQueue"
            anchors { right: parent.right; rightMargin: 3; verticalCenter: parent.verticalCenter }
            implicitHeight: 28
            implicitWidth: 130
            text: "Queue (" + page.queueCount + ")"
            iconName: "workspaces"
            kind: page.taskCenter.open ? "primary" : "normal"
            enabled: page.taskCenter.listed > 0
            focusPolicy: Qt.NoFocus
            tip: page.taskCenter.listed > 0 ? "Open the list of jobs making your videos. You can change the clip speed or click \"Do this next\" on a waiting job."
                                           : "No jobs right now. Jobs you start from the cards below show here."
            onClicked: page.taskCenter.toggle()
        }
    }

    Item {
        id: cardsBox
        objectName: "creationMenu"
        anchors { left: parent.left; right: parent.right; top: strip.bottom; topMargin: Theme.sp.m }
        height: Math.ceil(page.shownCards.length / page.perRow) * 96 + (Math.ceil(page.shownCards.length / page.perRow) - 1) * page.cardGap
        Flow {
            anchors.fill: parent
            spacing: page.cardGap
            Repeater {
                id: cardsRepeater
                model: page.shownCards
                Card {
                    required property var modelData
                    info: modelData
                    cardW: page.cardW
                    objectName: "creationCard:" + modelData.id
                    onClicked: page.open(modelData.id)
                }
            }
        }
    }

    UPanel {
        id: libPanel
        objectName: "creationLibrary"
        title: "Finished clips"
        anchors { left: parent.left; right: parent.right; top: cardsBox.bottom; bottom: parent.bottom; topMargin: Theme.sp.m }
        ClipLibrary {
            id: library
            anchors.fill: parent
            store: page.store
            active: page.active
            onSocialsWanted: page.socialsWanted()
        }
    }
}
