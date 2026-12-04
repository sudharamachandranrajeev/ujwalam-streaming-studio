// SPDX-License-Identifier: GPL-3.0-or-later
// The Socials workspace (W1.3, D477): the Posts, Schedule and YouTube screens inline, as three sub-tabs, instead of dialogs.
// Each is the same view the dialog shows (PostsView.qml, ScheduleView.qml, YoutubeView.qml), so what you can do is the same.
// The dialogs stay: the More menu, the On Air bar's YouTube button and the command palette still open them. A view is made
// the first time its sub-tab is shown and kept after; it reads and polls only while this workspace and its sub-tab are shown
// (the dialogs' own rule: `opened`). Growth numbers stay a window, opened by the button.
// No new features. Posting and the other switches in Settings decide what each view shows, as they did.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Item {
    id: page
    required property var store
    required property var scheduleCenter
    property var windows: ({})           // growth, posts, youtube (Main.qml's dialogs)
    // W1 review: while the Posts or YouTube dialog is open, the page's copy of that view rests (no reads, no polls), so the
    // two never poll YouTube twice while live. It reads again when the dialog closes.
    readonly property bool postsDialogOpen: !!windows.posts && windows.posts.opened === true
    readonly property bool youtubeDialogOpen: !!windows.youtube && windows.youtube.opened === true
    property bool active: false          // this workspace is the one shown
    property string sub: "posts"         // posts | schedule | youtube
    property var made: ({})              // sub-tab id -> its view was made
    readonly property var subs: [
        { id: "posts", text: "Posts", tip: "Clips ready to post: edit the text, approve, and queue them." },
        { id: "schedule", text: "Schedule", tip: "Every scheduled post in one list: move, remove, upload now or retry." },
        { id: "youtube", text: "YouTube", tip: "Quality presets, the event, live status, chat and your past streams." }
    ]
    readonly property bool postingOn: store.flags["posting"] === true
    readonly property bool growthOn: store.flags["growth"] === true

    function show(id) {
        if (!subs.some(s => s.id === id)) return false;
        sub = id;
        return true;
    }
    function viewOf(id) { const l = id === "posts" ? postsLoader : id === "schedule" ? scheduleLoader : youtubeLoader; return l.item }
    function seen(id) { return made[id] === true }
    function mark() {
        if (!active || made[sub] === true) return;
        const m = Object.assign({}, made); m[sub] = true; made = m;
    }
    onActiveChanged: mark()
    onSubChanged: mark()
    Component.onCompleted: mark()

    function probe() {
        const pv = viewOf("posts"), yv = viewOf("youtube");
        return { active: active, sub: sub, made: Object.keys(made), postingOn: postingOn, growthShown: growthBtn.visible,
                 subs: subs.map(s => s.id), posts: pv ? pv.probe() : null, youtube: yv ? yv.probe() : null,
                 schedule: { hosted: scheduleCenter.hosted, loaded: scheduleCenter.loaded, available: scheduleCenter.available, total: scheduleCenter.all.length } }
    }
    // Probe actions: socials-sub:<id>, socials-growth, socials-posts:<posts-action>, socials-yt:<yt-action> (the dialogs' own
    // probe actions, run on the page's views; they work while this workspace is shown).
    function probeAction(a) {
        if (a.startsWith("socials-sub:")) return show(a.slice(12));
        if (a === "socials-growth") { if (!growthBtn.visible) return false; growthBtn.clicked(); return true }
        if (a.startsWith("socials-posts:")) { const v = viewOf("posts"); return v ? v.probeAction(a.slice(14)) : false }
        if (a.startsWith("socials-yt:")) { const v = viewOf("youtube"); return v ? v.probeAction(a.slice(11)) : false }
        return false;
    }

    Item {
        id: head
        anchors { left: parent.left; right: parent.right; top: parent.top }
        height: 34
        Row {
            id: subRow
            anchors { left: parent.left; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.xs
            Repeater {
                model: page.subs
                delegate: UButton {
                    required property var modelData
                    objectName: "socialsTab:" + modelData.id
                    implicitHeight: 30
                    text: modelData.text
                    kind: page.sub === modelData.id ? "primary" : "normal"
                    tip: modelData.tip
                    focusPolicy: Qt.NoFocus
                    onClicked: page.show(modelData.id)
                }
            }
        }
        UButton {
            id: growthBtn
            objectName: "socialsGrowth"
            visible: page.growthOn
            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
            implicitHeight: 30
            text: "Growth numbers…"
            tip: "Your own YouTube numbers for the videos Ujwalam posted. Read only."
            focusPolicy: Qt.NoFocus
            onClicked: if (page.windows.growth) page.windows.growth.show()
        }
    }

    // One surface for the three views; each is made on its first sub-tab visit and then only hidden.
    Rectangle {
        id: body
        anchors { left: parent.left; right: parent.right; top: head.bottom; bottom: parent.bottom; topMargin: Theme.sp.s }
        color: Theme.c.panel
        radius: Theme.radiusLarge
        border.width: 1
        border.color: Theme.c.border

        Loader {
            id: postsLoader
            objectName: "socialsPosts"
            anchors { fill: parent; margins: Theme.sp.m }
            active: page.seen("posts")
            asynchronous: true
            visible: page.sub === "posts" && page.postingOn
            // The first showing loads everything (show); each later one only reads the list again (resume), so a
            // workspace round trip keeps the selected clip and any text typed but not saved yet (W1 review).
            sourceComponent: PostsView {
                store: page.store
                hosted: true
                opened: page.active && page.sub === "posts" && page.postingOn && !page.postsDialogOpen
                property bool primed: false
                function wake() { if (!opened) return; if (primed) resume(); else { primed = true; show() } }
                onOpenedChanged: wake()
                Component.onCompleted: if (!primed) wake() // an asynchronous load may have run onOpenedChanged first
            }
        }
        Loader {
            id: scheduleLoader
            objectName: "socialsSchedule"
            anchors { fill: parent; margins: Theme.sp.m }
            active: page.seen("schedule")
            asynchronous: true
            visible: page.sub === "schedule" && page.postingOn
            sourceComponent: ScheduleView { center: page.scheduleCenter; inline: true }
        }
        Loader {
            id: youtubeLoader
            objectName: "socialsYoutube"
            anchors { fill: parent; margins: Theme.sp.m }
            active: page.seen("youtube")
            asynchronous: true
            visible: page.sub === "youtube"
            sourceComponent: YoutubeView {
                store: page.store
                hosted: true
                opened: page.active && page.sub === "youtube" && !page.youtubeDialogOpen
                property bool primed: false
                function wake() { if (!opened) return; if (primed) resume(); else { primed = true; show() } }
                onOpenedChanged: wake()
                Component.onCompleted: if (!primed) wake() // an asynchronous load may have run onOpenedChanged first
            }
        }
        // Posting is off: the Posts and Schedule lists have nothing to read. Say so, with the way to turn it on.
        Text {
            objectName: "socialsPostingOff"
            visible: !page.postingOn && page.sub !== "youtube"
            anchors { left: parent.left; right: parent.right; top: parent.top; margins: Theme.sp.xl }
            wrapMode: Text.Wrap
            horizontalAlignment: Text.AlignHCenter
            text: "Posting is off. Turn on Posting in Settings to see your clips here."
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
    }

    // The schedule is read (and kept fresh every 30 s) only while it is shown.
    Binding { target: page.scheduleCenter; property: "hosted"; value: page.active && page.sub === "schedule" && page.postingOn }
}
