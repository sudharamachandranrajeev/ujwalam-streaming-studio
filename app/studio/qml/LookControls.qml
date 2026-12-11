// SPDX-License-Identifier: GPL-3.0-or-later
// Looks (D517, L0): the controls of one look, built from its function's parameter schema (the server sends them:
// ui/api/look-settings/item -> controls [{key, label, kind, ...}], values, defaults). Nothing is hand-built per look:
//   number (with a range) -> a slider with its value     boolean -> a switch with its words (ON / OFF)
//   enum -> a list                                       colour  -> a swatch, a few colours to click and a #hex box
//   string -> a text field
// changed(key, value) is one change (the page saves it; the server checks it against the schema and the flash guard,
// and a refused value shows the old one again when the page sets values back). "Reset to default" asks for reset().
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: lc
    property var controls: []
    property var values: ({})
    property var defaults: ({})
    property var overridden: []
    signal changed(string key, var value)
    signal reset()
    objectName: "lookControls"
    width: parent ? parent.width : 0
    spacing: Theme.sp.s
    readonly property var swatches: ["#ffffff", "#000000", "#ff3b3b", "#ffb020", "#ffe14d", "#3ddc84", "#33b5ff", "#7c5cff", "#ff4fd8"]
    function valueOf(k) { return values && values[k] !== undefined ? values[k] : (defaults ? defaults[k] : undefined) }
    function decimalsOf(c) { if (c.int) return 0; const s = String(c.step); return s.indexOf(".") >= 0 ? Math.min(3, s.length - s.indexOf(".") - 1) : 1 }

    Repeater {
        model: lc.controls
        delegate: Column {
            id: row
            required property var modelData
            readonly property var c: modelData
            width: lc.width
            spacing: Theme.sp.xs
            objectName: "lookControl:" + c.key
            Text {
                visible: row.c.kind !== "boolean"
                text: row.c.label + (lc.overridden.indexOf(row.c.key) >= 0 ? "  (changed)" : "")
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
            UValueSlider {
                visible: row.c.kind === "number"
                width: parent.width
                from: row.c.kind === "number" ? row.c.min : 0
                to: row.c.kind === "number" ? row.c.max : 1
                stepSize: row.c.kind === "number" ? row.c.step : 0.1
                decimals: row.c.kind === "number" ? lc.decimalsOf(row.c) : 1
                value: row.c.kind === "number" ? Number(lc.valueOf(row.c.key)) : 0
                label: row.c.label
                onCommitted: (v) => lc.changed(row.c.key, row.c.int ? Math.round(v) : v)
            }
            USwitch {
                visible: row.c.kind === "boolean"
                width: parent.width
                text: row.c.label
                checked: lc.valueOf(row.c.key) === true
                onToggled: lc.changed(row.c.key, checked)
            }
            UCombo {
                visible: row.c.kind === "enum"
                label: row.c.label
                width: Math.min(320, parent.width)
                // the server's own words when it sends them (labels, same order as options), else the option made readable
                model: row.c.kind === "enum" ? row.c.options.map((o, i) => ({ value: o, text: row.c.labels && row.c.labels[i] ? row.c.labels[i] : String(o).charAt(0).toUpperCase() + String(o).slice(1).replace(/[-_]/g, " ") })) : []
                Component.onCompleted: if (row.c.kind === "enum") pick(lc.valueOf(row.c.key))
                onChose: (v) => lc.changed(row.c.key, v)
            }
            Row {
                visible: row.c.kind === "colour"
                spacing: Theme.sp.s
                Rectangle {
                    objectName: "lookSwatch"
                    width: 36; height: 36
                    radius: Theme.radiusSmall
                    color: row.c.kind === "colour" ? String(lc.valueOf(row.c.key) || "#000000") : "transparent"
                    border.width: 1
                    border.color: Theme.c.border
                }
                Repeater {
                    model: row.c.kind === "colour" ? lc.swatches : []
                    delegate: Rectangle {
                        required property string modelData
                        width: 22; height: 22
                        y: 7
                        radius: 11
                        color: modelData
                        border.width: 1
                        border.color: Theme.c.border
                        Accessible.role: Accessible.Button
                        Accessible.name: "Colour " + modelData
                        MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: lc.changed(row.c.key, parent.modelData) }
                    }
                }
                UField {
                    width: 110
                    label: row.c.label
                    text: row.c.kind === "colour" ? String(lc.valueOf(row.c.key) || "") : ""
                    validator: RegularExpressionValidator { regularExpression: /#[0-9A-Fa-f]{0,6}/ }
                    onEditingFinished: if (/^#[0-9A-Fa-f]{6}$/.test(text)) lc.changed(row.c.key, text)
                }
            }
            UField {
                visible: row.c.kind === "string"
                width: Math.min(420, parent.width)
                label: row.c.label
                maximumLength: row.c.maxLength || 120
                text: row.c.kind === "string" ? String(lc.valueOf(row.c.key) ?? "") : ""
                onEditingFinished: lc.changed(row.c.key, text)
            }
        }
    }
    UButton {
        objectName: "lookReset"
        text: "Reset to default"
        enabled: lc.overridden.length > 0
        onClicked: lc.reset()
    }
}
