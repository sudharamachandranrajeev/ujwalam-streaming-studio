// SPDX-License-Identifier: GPL-3.0-or-later
// One universal clip processing speed control (D502 Part 2), shared by Settings > Clips (SettingsClips.qml), the
// task panel (TaskCenter.qml) and the task manager (TaskView.qml). Four pickable levels: Paused, Gentle, Balanced,
// Fast. Full-screen games automatically slow to Gentle, and Full runs by itself while you are away.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: sc
    property string value: "balanced"
    property var stages: []           // optional pickable stages from GET ui/api/settings `speed.stages`
    property bool showEstimates: false
    property bool compact: false
    property string idPrefix: "speed"
    signal picked(string stageId)

    readonly property var fallbackStages: [
        { id: "paused", name: "Paused", cost: "Nothing runs until you pick another speed.", estimate: "" },
        { id: "gentle", name: "Gentle", cost: "Games and normal use stay smooth; clips take longer.", estimate: "" },
        { id: "balanced", name: "Balanced", cost: "Half the processor; the PC stays responsive for normal use.", estimate: "" },
        { id: "fast", name: "Fast", cost: "Clips come fast; games may stutter.", estimate: "" }
    ]
    readonly property var items: {
        const src = Array.isArray(stages) ? stages.filter(s => s && s.pickable !== false && s.id !== "full") : [];
        return src.length > 0 ? src : fallbackStages;
    }
    readonly property var activeItem: {
        for (const s of items) if (s.id === value) return s;
        return items.length > 2 ? items[2] : (items[0] || fallbackStages[2]);
    }
    readonly property string explanation: {
        const est = showEstimates && activeItem.estimate ? " (" + activeItem.estimate + ")" : "";
        const base = String(activeItem.cost || "");
        return compact ? base : (base + est);
    }

    width: parent ? parent.width : 0
    implicitHeight: col.implicitHeight
    height: implicitHeight

    Column {
        id: col
        width: parent.width
        spacing: Theme.sp.xs
        Flow {
            width: parent.width
            spacing: Theme.sp.xs
            Text {
                visible: sc.compact
                height: 26
                verticalAlignment: Text.AlignVCenter
                text: "Clip speed"
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.caption
            }
            Repeater {
                model: sc.items
                UButton {
                    required property var modelData
                    objectName: sc.idPrefix + "_" + modelData.id
                    implicitHeight: sc.compact ? 26 : 30
                    text: modelData.name + (sc.showEstimates && modelData.estimate ? "  ·  " + modelData.estimate : "")
                    kind: sc.value === modelData.id ? "primary" : "normal"
                    focusPolicy: Qt.NoFocus
                    tip: String(modelData.cost || "")
                    onClicked: sc.picked(modelData.id)
                }
            }
        }
        Text {
            objectName: sc.idPrefix + "_explain"
            width: parent.width
            text: sc.explanation
            wrapMode: Text.Wrap
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.caption
        }
    }
}
