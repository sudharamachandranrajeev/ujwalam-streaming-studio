// SPDX-License-Identifier: GPL-3.0-or-later
// One surface per panel (plan: Style): the panel colour, one border, a heading row with optional tools on the right.
// Anchors only (no layout), so the frame is placed even in a window that is never shown (hidden test mode).
import QtQuick
import Ujwalam.Core

Rectangle {
    id: p
    property string title: ""
    default property alias content: body.data
    property alias tools: toolRow.data
    color: Theme.c.panel
    radius: Theme.radiusLarge
    border.width: 1
    border.color: Theme.c.border
    Gradient {
        id: panelGrad
        GradientStop { position: 0; color: Theme.grad.panelTop }
        GradientStop { position: 1; color: Theme.grad.panelBot }
    }
    gradient: Theme.fx !== "plain" && Theme.grad.hasPanel ? panelGrad : null
    // A panel rests on the window at elevation 1 (nothing in "plain").
    ShadowLayers { level: 1; radius: p.radius }
    Loader {
        anchors.fill: parent
        active: Theme.fx !== "plain" && (Theme.rim.topAlpha > 0 || Theme.rim.botAlpha > 0 || Theme.rim.glowAlpha > 0)
        sourceComponent: Item {
            Rectangle {
                visible: Theme.rim.glowAlpha > 0
                anchors { fill: parent; margins: 1 }
                radius: Math.max(0, p.radius - 1)
                color: "transparent"
                border.width: 1
                border.color: Qt.rgba(Theme.rim.glow.r, Theme.rim.glow.g, Theme.rim.glow.b, Theme.rim.glowAlpha)
            }
            Rectangle {
                visible: Theme.rim.topAlpha > 0
                readonly property real inset: Math.max(2, p.radius * 0.55)
                x: inset
                y: 1
                width: Math.max(0, parent.width - inset * 2)
                height: 1
                color: Qt.rgba(Theme.rim.top.r, Theme.rim.top.g, Theme.rim.top.b, Theme.rim.topAlpha)
            }
            Rectangle {
                visible: Theme.rim.botAlpha > 0
                readonly property real inset: Math.max(2, p.radius * 0.55)
                x: inset
                y: parent.height - 2
                width: Math.max(0, parent.width - inset * 2)
                height: 1
                color: Qt.rgba(Theme.rim.bot.r, Theme.rim.bot.g, Theme.rim.bot.b, Theme.rim.botAlpha)
            }
        }
    }

    Item {
        id: head
        anchors { left: parent.left; right: parent.right; top: parent.top; leftMargin: Theme.sp.l; rightMargin: Theme.sp.m; topMargin: Theme.sp.s }
        height: p.title !== "" ? 32 : 0
        visible: p.title !== ""
        Text {
            anchors { left: parent.left; right: toolRow.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
            elide: Text.ElideRight
            text: p.title
            color: Theme.c.text
            font.family: Theme.ty.displayFamily
            font.pixelSize: Theme.ty.subtitle
            font.weight: Font.DemiBold
        }
        Row {
            id: toolRow
            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.xs
        }
    }
    Item {
        id: body
        anchors { left: parent.left; right: parent.right; top: head.bottom; bottom: parent.bottom; margins: Theme.sp.m; topMargin: p.title !== "" ? Theme.sp.xs : Theme.sp.m }
    }
}
