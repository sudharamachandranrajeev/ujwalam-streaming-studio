// SPDX-License-Identifier: GPL-3.0-or-later
// The workspace switch (D477, W1.1): Streaming, Creation and Socials, as three buttons in the On Air bar. The chosen one is
// filled. Switching is a window choice only (Store.setWorkspace): it never reaches the host, the outputs or a task, so it is
// safe while live. When the bar has too little room for three buttons, they fold into one button that shows the current
// workspace and opens a menu with the three (the bar decides: `collapsed`). With even less room (a small window while live,
// when the task and live chips take the bar) the folded button shows a tiles icon alone; its tip names the workspace (`tight`).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: tabs
    required property var store
    property bool collapsed: false
    property bool tight: false
    readonly property string current: store.workspace
    // The room the three buttons need, measured even while they are folded (the bar compares it with the room it has).
    readonly property real fullWidth: row.implicitWidth
    // The folded button with its label; the icon-only form is a square of its height.
    readonly property real foldedWidth: foldMeasure.implicitWidth
    implicitWidth: !collapsed ? fullWidth : tight ? foldBtn.implicitHeight : foldedWidth
    implicitHeight: 30
    width: implicitWidth
    height: implicitHeight

    readonly property var spaces: [
        { id: "streaming", text: "Streaming", tip: "Scenes, layers, previews, outputs, mixer and the live controls. Ctrl+Alt+1." },
        { id: "creation", text: "Creation", tip: "Clips, BeatDrop montages, review and the jobs that make them. Ctrl+Alt+2." },
        { id: "socials", text: "Socials", tip: "YouTube, your posts and the schedule of what goes out. Ctrl+Alt+3." }
    ]
    function textOf(id) { for (const s of spaces) if (s.id === id) return s.text; return "" }

    // ---- probe (tests): workspace-tab:<id> clicks a tab (or the folded menu's row) ----
    function probe() {
        return { current: current, collapsed: collapsed, tight: tight, width: width, fullWidth: fullWidth, foldedWidth: foldedWidth, menuOpen: foldMenu.opened,
                 tabs: spaces.map(s => ({ id: s.id, text: s.text, tip: s.tip, active: s.id === current })), menu: foldMenu.items() }
    }
    function pick(id) { return store.setWorkspace(id) }

    Row {
        id: row
        visible: !tabs.collapsed
        spacing: Theme.sp.xs
        Repeater {
            model: tabs.spaces
            delegate: UButton {
                required property var modelData
                objectName: "workspaceTab:" + modelData.id
                implicitHeight: 30
                text: modelData.text
                kind: tabs.current === modelData.id ? "primary" : "normal"
                tip: modelData.tip
                focusPolicy: Qt.NoFocus
                onClicked: tabs.pick(modelData.id)
            }
        }
    }
    // Measures the labelled folded button, whichever form shows (never drawn).
    UButton {
        id: foldMeasure
        visible: false
        implicitHeight: 30
        text: tabs.textOf(tabs.current)
        kind: "primary"
    }
    UButton {
        id: foldBtn
        objectName: "workspaceFold"
        visible: tabs.collapsed
        implicitHeight: 30
        text: tabs.textOf(tabs.current)
        kind: "primary"
        iconName: tabs.tight ? "workspaces" : ""
        iconOnly: tabs.tight
        tip: (tabs.tight ? "Workspace: " + tabs.textOf(tabs.current) + ". " : "") + "Switch workspace: Streaming, Creation or Socials."
        focusPolicy: Qt.NoFocus
        onClicked: foldMenu.popup(foldBtn, 0, foldBtn.height + 4)
        UMenu {
            id: foldMenu
            objectName: "workspaceMenu"
            UMenuItem {
                objectName: "workspaceMenu:streaming"
                text: tabs.spaces[0].text + (tabs.current === "streaming" ? "  (open)" : "")
                tip: tabs.spaces[0].tip
                onTriggered: tabs.pick("streaming")
            }
            UMenuItem {
                objectName: "workspaceMenu:creation"
                text: tabs.spaces[1].text + (tabs.current === "creation" ? "  (open)" : "")
                tip: tabs.spaces[1].tip
                onTriggered: tabs.pick("creation")
            }
            UMenuItem {
                objectName: "workspaceMenu:socials"
                text: tabs.spaces[2].text + (tabs.current === "socials" ? "  (open)" : "")
                tip: tabs.spaces[2].tip
                onTriggered: tabs.pick("socials")
            }
        }
    }
}
