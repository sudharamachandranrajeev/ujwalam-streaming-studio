// SPDX-License-Identifier: GPL-3.0-or-later
// YouTube dialog: its own window (Popup.Window), opened from the More menu, the On Air bar and the command palette. The
// content is YoutubeView.qml, the same view the Socials page shows inline (D477, W1.3). The calls the shell and the tests use
// (show, probe, probeAction, opened) pass through to the view.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: dlg
    objectName: "youtubeWindow"
    required property var store
    // Hidden test mode (never on screen): drawn inside the never-shown window, not as a window of its own.
    popupType: studioHidden ? Popup.Item : Popup.Window
    modal: false
    anchors.centerIn: parent
    implicitWidth: Math.min(940, parent ? parent.width - 40 : 940)
    implicitHeight: Math.min(700, parent ? parent.height - 40 : 700)
    title: "YouTube"
    closePolicy: Popup.CloseOnEscape
    onClosed: view.closed()

    function show(a) { return view.show(a) }
    function probe() { return view.probe() }
    function probeAction(a) { return view.probeAction(a) }

    background: Rectangle {
        color: Theme.c.panel
        radius: Theme.radiusLarge
        border.width: 1
        border.color: Theme.c.border
    }
    header: Text {
        text: dlg.title
        padding: 18
        bottomPadding: 6
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: 18
        font.weight: Font.DemiBold
    }
    contentItem: YoutubeView {
        id: view
        store: dlg.store
        opened: dlg.opened
        onOpenRequested: dlg.open()
        onCloseRequested: dlg.close()
    }
    footer: Item {
        implicitHeight: 60
        UButton {
            objectName: "ytClose"
            anchors { right: parent.right; rightMargin: 18; verticalCenter: parent.verticalCenter }
            text: "Close"
            onClicked: dlg.close()
        }
    }
}
