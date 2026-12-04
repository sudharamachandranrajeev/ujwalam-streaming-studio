// SPDX-License-Identifier: GPL-3.0-or-later
// The task manager window (D442, approved 2026-11-24): the task list (TaskView.qml: sort, filter, per-task Stop / Pause /
// Resume / Next start, a detail view) in its own top-level window. "Dock", or closing the window, returns to the panel
// (TaskCenter.qml). Never shown in the hidden test mode (studioUnseen): the probe reads the same state. The list itself
// moved to TaskView.qml (2026-12-04, W1.2) so the Creation page shows the same one.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Window {
    id: win
    objectName: "taskWindow"
    required property var taskCenter
    visible: taskCenter.windowOpen && !studioUnseen
    width: 1020
    height: 680
    minimumWidth: 780
    minimumHeight: 480
    title: "Ujwalam - Tasks"
    color: Theme.c.bg
    // Opened from a click inside the task panel's own popup window: without this it could open behind the studio window
    // and look as if "Open in own window" did nothing (2026-11-26).
    onVisibleChanged: if (visible) Qt.callLater(() => { win.raise(); win.requestActivate() })
    onClosing: (close) => { close.accepted = true; taskCenter.dockWindow() } // the window's own X: back to the panel
    function closeByUser() { return taskCenter.dockWindow() }
    function probe() { return view.probe() }
    function probeAction(a) { return view.probeAction(a) }

    TaskView { id: view; anchors.fill: parent; taskCenter: win.taskCenter; winVisible: win.visible }
}
