// SPDX-License-Identifier: GPL-3.0-or-later
// One task's own speed controls (D496, 2026-12-06): two rows of buttons with visible words, always both shown for a task
// that offers them, so picking one never moves the layout.
//   Priority:  Run now | Normal | Background   how much of the PC it may take; "Run now" only moves the task to the
//              front of the line (a job that is running is never stopped); Background runs slower so the PC stays free.
//   Speed or quality:  Fast | Balanced | Best quality   how its videos are made. A task that makes no video shows the
//              row greyed out with its reason in plain words.
// The chosen button is filled. A click changes this task only (the Settings > Clips defaults are what new tasks start with).
// The line under the buttons says when the change takes effect (the job side writes it: priority at once; quality from the
// next clip or part for a running job, at its start for a waiting one). Used by the task list (TaskView.qml) and the task
// panel (TaskCenter.qml); both pass the task's row (TaskCenter.rowOf) and the TaskCenter that sends the request.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: pace
    required property var row
    required property var taskCenter
    property string idPrefix: "pace"
    readonly property bool active: row.id !== "" && row.controls.indexOf("priority") >= 0 && (row.state === "running" || row.state === "waiting")
    readonly property bool qualityOffered: row.controls.indexOf("quality") >= 0
    readonly property string priority: taskCenter.chosen(row, "priority")
    readonly property string quality: taskCenter.chosen(row, "quality")
    readonly property var priorityChoices: [
        { v: "run-now", t: "Run now", tip: "Move to the front. It only changes the order of the line; a job that is already running is not stopped or sped up." },
        { v: "normal", t: "Normal", tip: "Run at the processing speed you chose in Settings > Clips." },
        { v: "background", t: "Background", tip: "Run slower, so your PC stays free for other things." }]
    readonly property var qualityChoices: [
        { v: "fast", t: "Fast", tip: "Make the videos sooner, with a little less detail." },
        { v: "balanced", t: "Balanced", tip: "The usual mix of speed and detail." },
        { v: "best", t: "Best quality", tip: "Take longer for more detail and bigger files." }]
    visible: active
    width: parent ? parent.width : 0
    implicitHeight: active ? col.implicitHeight : 0
    height: implicitHeight

    function probe() {
        return { active: active, priority: priority, quality: quality, qualityOffered: qualityOffered, qualityWhy: row.qualityWhy,
                 priorityNote: row.priorityNote, qualityNote: row.qualityNote,
                 priorityButtons: priorityChoices.map(c => c.v), qualityButtons: qualityChoices.map(c => ({ v: c.v, enabled: qualityOffered })) }
    }

    component Label: Text {
        width: 112
        height: 26
        elide: Text.ElideRight
        verticalAlignment: Text.AlignVCenter
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.caption
    }
    component Choice: UButton {
        implicitHeight: 26
        focusPolicy: Qt.NoFocus
    }

    Column {
        id: col
        width: parent.width
        spacing: Theme.sp.xs
        Row {
            spacing: Theme.sp.xs
            Label { text: "Priority" }
            Repeater {
                model: pace.priorityChoices
                Choice {
                    required property var modelData
                    objectName: pace.idPrefix + "P:" + modelData.v
                    text: modelData.t
                    kind: pace.priority === modelData.v ? "primary" : "normal"
                    tip: modelData.tip
                    onClicked: pace.taskCenter.setOption(pace.row.id, "priority", modelData.v)
                }
            }
        }
        Row {
            spacing: Theme.sp.xs
            Label { text: "Speed or quality" }
            Repeater {
                model: pace.qualityChoices
                Choice {
                    required property var modelData
                    objectName: pace.idPrefix + "Q:" + modelData.v
                    text: modelData.t
                    enabled: pace.qualityOffered
                    kind: pace.qualityOffered && pace.quality === modelData.v ? "primary" : "normal"
                    tip: pace.qualityOffered ? modelData.tip : pace.row.qualityWhy
                    onClicked: pace.taskCenter.setOption(pace.row.id, "quality", modelData.v)
                }
            }
        }
        Text {
            objectName: pace.idPrefix + "Note"
            width: parent.width
            height: 2 * (Theme.ty.caption + 4) // two lines always: a click that changes the words never moves what is below
            maximumLineCount: 2
            elide: Text.ElideRight
            text: (pace.row.priorityNote || "") + (pace.qualityOffered ? " " + (pace.row.qualityNote || "") : " " + (pace.row.qualityWhy || ""))
            wrapMode: Text.Wrap
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.caption
        }
    }
}
