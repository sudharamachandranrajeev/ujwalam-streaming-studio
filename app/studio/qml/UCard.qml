// SPDX-License-Identifier: GPL-3.0-or-later
// A settings card (the widget's QGroupBox): a small capital heading and its rows in a column, as wide as the page.
import QtQuick
import Ujwalam.Core

Rectangle {
    id: card
    property string title: ""
    default property alias content: body.data
    width: parent ? parent.width : 0
    readonly property real pad: Theme.sp.l
    // D432: the heading's own implicit height, not its height: a height bound to its effective visibility looped (a
    // binding loop on every hidden page, 20 at a time in the user's log, each one a layout pass more).
    implicitHeight: body.implicitHeight + (card.title !== "" ? head.implicitHeight + Theme.sp.s : 0) + pad * 2
    height: implicitHeight
    color: cardTex.on ? "transparent" : Theme.c.panel
    radius: Theme.radiusMedium
    border.width: cardTex.on ? 0 : 1
    border.color: Theme.c.border
    Gradient {
        id: cardGrad
        GradientStop { position: 0; color: Theme.grad.panelTop }
        GradientStop { position: 1; color: Theme.grad.panelBot }
    }
    gradient: !cardTex.on && Theme.fx !== "plain" && Theme.grad.hasPanel ? cardGrad : null
    // Molten Stone (2026-11-27): a stone card with a fine wire rim and a second slab peeking behind it, kept inside the
    // card's box (cards sit in clipped scroll views); the flat panel elsewhere. Same size in every theme.
    UTexture { id: cardTex; surface: "card"; inset: true }
    Loader {
        anchors.fill: parent
        active: !cardTex.on && Theme.fx !== "plain" && (Theme.rim.topAlpha > 0 || Theme.rim.botAlpha > 0 || Theme.rim.glowAlpha > 0)
        sourceComponent: Item {
            Rectangle {
                visible: Theme.rim.glowAlpha > 0
                anchors { fill: parent; margins: 1 }
                radius: Math.max(0, card.radius - 1)
                color: "transparent"
                border.width: 1
                border.color: Qt.rgba(Theme.rim.glow.r, Theme.rim.glow.g, Theme.rim.glow.b, Theme.rim.glowAlpha)
            }
            Rectangle {
                visible: Theme.rim.topAlpha > 0
                readonly property real inset: Math.max(2, card.radius * 0.55)
                x: inset
                y: 1
                width: Math.max(0, parent.width - inset * 2)
                height: 1
                color: Qt.rgba(Theme.rim.top.r, Theme.rim.top.g, Theme.rim.top.b, Theme.rim.topAlpha)
            }
            Rectangle {
                visible: Theme.rim.botAlpha > 0
                readonly property real inset: Math.max(2, card.radius * 0.55)
                x: inset
                y: parent.height - 2
                width: Math.max(0, parent.width - inset * 2)
                height: 1
                color: Qt.rgba(Theme.rim.bot.r, Theme.rim.bot.g, Theme.rim.bot.b, Theme.rim.botAlpha)
            }
        }
    }
    Text {
        id: head
        x: card.pad
        y: card.pad
        width: card.width - card.pad * 2
        visible: card.title !== ""
        text: card.title
        color: Theme.c.muted
        elide: Text.ElideRight
        font.family: Theme.family
        font.pixelSize: Theme.ty.caption
        font.weight: Font.DemiBold
        font.letterSpacing: 0.6
    }
    Column {
        id: body
        x: card.pad
        y: card.pad + (card.title !== "" ? head.implicitHeight + Theme.sp.s : 0)
        width: card.width - card.pad * 2
        spacing: Theme.sp.m
    }
}
