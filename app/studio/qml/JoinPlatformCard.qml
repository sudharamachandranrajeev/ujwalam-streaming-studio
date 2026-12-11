// SPDX-License-Identifier: GPL-3.0-or-later
// The live "join" card (D520, user 2026-12-11): while live, switching a platform on (Outputs panel, Go live window,
// Settings > Stream, or Add platform) opens this card first. It shows that platform's title, quality and category,
// prefilled from its last use; where the platform cannot be set from the app the line is greyed with the reason.
// "Go live on this one" joins it (store.joinPlatform: the others keep streaming, nothing restarts). Close or Esc leaves
// it off and sends nothing. One click, no typed phrase, no "are you sure" (D332).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: card
    objectName: "joinPlatformCard"
    required property var store
    popupType: studioUnseen ? Popup.Item : Popup.Window
    modal: true
    anchors.centerIn: parent
    implicitWidth: Math.min(520, parent ? parent.width - 40 : 520)
    title: "Add platform"
    closePolicy: Popup.CloseOnEscape

    property var row: null
    property string titleText: ""
    property string categoryId: ""
    property bool busy: false
    property string errorText: ""
    property var categories: []
    property string igPaste: ""
    property string igNote: ""
    readonly property bool needsKey: !!row && row.freshKey && row.freshKey.needed === true && row.freshKey.ready !== true
    // Instagram gives a new key for every live: pasted here, sent once to this PC's server (Windows Credential Manager
    // only, never shown back); the field is cleared at once. "Go live on this one" waits for it.
    function pasteKey() {
        const t = igPaste;
        igPaste = "";
        if (t === "") return false;
        Api.post("ui/api/golive/instagram/paste", { text: t }, (ok, b, err) => {
            igNote = ok ? "Saved. Instagram is ready for this stream." : ((b && b.text) ? b.text : String(err));
            store.loadPlatforms(() => { const r = store.platformRow(row ? row.id : ""); if (r) row = r });
        });
        return true;
    }

    function ask(r) {
        if (!r) return false;
        row = r;
        titleText = r.title && r.title.can ? (r.title.value !== "" ? r.title.value : store.sharedTitle) : "";
        categoryId = r.category && r.category.can ? String(r.category.value || "") : "";
        busy = false; errorText = ""; igPaste = ""; igNote = "";
        if (r.category && r.category.can && categories.length === 0)
            Api.get("ui/api/youtube/categories", (ok, b) => { if (ok && b && Array.isArray(b.categories)) categories = b.categories });
        open();
        return true;
    }
    function qualityWords() {
        if (!row || !row.quality) return "";
        if (!row.quality.can && !row.quality.output) return row.quality.reason;
        const k = row.quality.bitrateKbps;
        return String(row.quality.output || "") + (typeof k === "number" ? ", " + (Math.round(k / 100) / 10) + " Mbps" : "") + (row.quality.reason !== "" ? ". " + row.quality.reason : "");
    }
    function join() {
        if (!row || busy || !opened || needsKey) return false;
        if (row.title.can && /[<>]/.test(titleText)) { errorText = "The title cannot contain < or >."; return false }
        busy = true; errorText = "";
        store.joinPlatform(row.id, { title: titleText, categoryId: categoryId }, (ok, why) => {
            busy = false;
            if (ok) close(); else errorText = String(why || "Not joined.");
        });
        return true;
    }
    function probe() {
        return { open: opened, id: row ? row.id : "", title: titleText, titleCan: !!row && row.title.can, titleReason: row ? row.title.reason : "",
                 categoryCan: !!row && row.category.can, categoryReason: row ? row.category.reason : "", quality: qualityWords(), busy: busy, error: errorText, needsKey: needsKey, goEnabled: joinGoBtn.enabled, igNote: igNote };
    }
    function probeAction(a) {
        if (!opened) return false;
        if (a === "join-go") return join();
        if (a === "join-close") { close(); return true }
        if (a.startsWith("join-igkey:")) { igPaste = decodeURIComponent(a.slice(11)); return pasteKey() }
        if (a.startsWith("join-title:")) { titleText = decodeURIComponent(a.slice(11)); return true }
        return false;
    }

    background: Rectangle { color: Theme.c.panel; radius: Theme.radiusLarge; border.width: 1; border.color: Theme.c.border }
    header: Text {
        text: card.row ? "Add " + String(card.row.name) + " to this stream" : "Add platform"
        padding: Theme.sp.l
        bottomPadding: Theme.sp.s
        textFormat: Text.PlainText
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.subtitle
        font.weight: Font.DemiBold
    }
    contentItem: Column {
        spacing: Theme.sp.s
        Text {
            width: parent.width
            text: "It joins the stream that is on air now. The other platforms keep going; nothing restarts."
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        UField {
            objectName: "joinTitle"
            width: parent.width
            visible: !!card.row && card.row.title.can
            label: "Title"
            placeholderText: "Title"
            maximumLength: 100
            text: card.titleText
            onTextEdited: card.titleText = text
        }
        Text {
            objectName: "joinTitleReason"
            width: parent.width
            visible: !!card.row && !card.row.title.can
            text: card.row ? "Title: " + card.row.title.reason : ""
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.muted
            opacity: 0.7
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        UCombo {
            objectName: "joinCategory"
            width: parent.width
            visible: !!card.row && card.row.category.can
            label: "Category"
            model: [{ value: "", text: "Category: as it is" }].concat(card.categories.map(c => ({ value: String(c.id), text: String(c.title) })))
            currentIndex: Math.max(0, model.findIndex(x => x.value === card.categoryId))
            onChose: (v) => card.categoryId = v
        }
        Text {
            objectName: "joinCategoryReason"
            width: parent.width
            visible: !!card.row && !card.row.category.can
            text: card.row ? "Category: " + card.row.category.reason : ""
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.muted
            opacity: 0.7
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Text {
            objectName: "joinQuality"
            width: parent.width
            text: "Quality: " + card.qualityWords()
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Row {
            visible: !!card.row && card.row.freshKey && card.row.freshKey.needed === true
            spacing: Theme.sp.s
            UField {
                objectName: "joinIgKey"
                width: 340
                label: "Instagram stream URL and key"
                placeholderText: card.needsKey ? "Paste this stream's new URL and key from Instagram" : "Ready: a new key was pasted for this stream"
                echoMode: TextInput.Password
                text: card.igPaste
                onTextEdited: card.igPaste = text
            }
            UButton { objectName: "joinIgSave"; text: "Save key"; enabled: card.igPaste !== ""; onClicked: card.pasteKey() }
        }
        Text {
            objectName: "joinIgNote"
            width: parent.width
            visible: text !== ""
            text: card.needsKey && card.igNote === "" ? "Instagram needs this stream's new key before it can join." : card.igNote
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Text {
            objectName: "joinError"
            width: parent.width
            visible: text !== ""
            text: card.errorText
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.danger
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }
    footer: Item {
        implicitHeight: 60
        Row {
            anchors { right: parent.right; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.m
            UButton { objectName: "joinClose"; text: "Close"; onClicked: card.close() }
            UButton {
                id: joinGoBtn
                objectName: "joinGo"
                text: card.busy ? "Joining..." : "Go live on this one"
                kind: "primary"
                busy: card.busy
                enabled: !card.busy && !!card.row && !card.needsKey
                onClicked: card.join()
            }
        }
    }
}
