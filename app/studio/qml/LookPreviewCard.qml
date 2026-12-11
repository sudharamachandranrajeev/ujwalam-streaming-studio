// SPDX-License-Identifier: GPL-3.0-or-later
// A Looks preview card (D517, L0): the look's name over a short loop of its real look (a few small frames from the
// preview cache, services/looks/previews.mjs, cycled here; the studio has no video player). One fixed size whatever
// the state, so nothing jumps when a preview arrives. Without frames it shows a plain line instead: "made after the
// stream", "in line", "could not be made", ... (the server's words). Theme tokens only.
import QtQuick
import Ujwalam.Core

Rectangle {
    id: card
    property string name: ""
    property var preview: null        // { state, text?, fps?, frames?: [data URLs] }
    property bool selected: false
    default property alias extra: below.data   // controls under the name (a category list, a tick)
    readonly property var frames: preview && Array.isArray(preview.frames) ? preview.frames : []
    readonly property string stateText: preview && preview.text ? preview.text : (frames.length ? "" : "No preview yet.")
    property int frame: 0
    objectName: "lookCard:" + name
    width: 200
    implicitHeight: pic.height + col.implicitHeight + Theme.sp.s * 3
    height: implicitHeight
    radius: Theme.radiusMedium
    color: Theme.c.panel
    border.width: selected ? 2 : 1
    border.color: selected ? Theme.c.accent : Theme.c.border

    Rectangle {
        id: pic
        x: Theme.sp.s
        y: Theme.sp.s
        width: card.width - Theme.sp.s * 2
        height: Math.round(width * 9 / 16)
        radius: Theme.radiusSmall
        color: Theme.c.field
        border.width: 1
        border.color: Theme.c.border
        clip: true
        Image {
            id: img
            objectName: "lookCardPicture"
            anchors.fill: parent
            anchors.margins: 2
            fillMode: Image.PreserveAspectFit
            asynchronous: true
            visible: card.frames.length > 0
            source: card.frames.length ? card.frames[Math.min(card.frame, card.frames.length - 1)] : ""
        }
        Text {
            objectName: "lookCardState"
            anchors.fill: parent
            anchors.margins: Theme.sp.s
            visible: card.frames.length === 0
            text: card.stateText
            wrapMode: Text.Wrap
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignVCenter
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }
    Timer { // the loop: frames at the preview's own rate, only while the card is on screen and motion is allowed
        running: card.visible && card.frames.length > 1 && Theme.motion
        repeat: true
        interval: Math.round(1000 / Math.max(1, card.preview && card.preview.fps ? card.preview.fps : 5))
        onTriggered: card.frame = (card.frame + 1) % card.frames.length
    }
    onFramesChanged: frame = 0
    Column {
        id: col
        x: Theme.sp.s
        y: pic.y + pic.height + Theme.sp.s
        width: card.width - Theme.sp.s * 2
        spacing: Theme.sp.xs
        Text {
            width: parent.width
            text: card.name
            elide: Text.ElideRight
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
            font.weight: Font.DemiBold
        }
        Column { id: below; width: parent.width; spacing: Theme.sp.xs }
    }
}
