// SPDX-License-Identifier: GPL-3.0-or-later
// The on-air bar (plan Q2): LIVE state with its timer, the stream bitrate, recording with its timer, dropped frames and
// load, and the two labelled controls. Go live and Record use the widget studio's paths (store.hostAction: one click,
// D332; the server holds an action only for readiness problems).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Rectangle {
    id: bar
    required property var store
    property var taskCenter: null // TaskCenter.qml: the task chip opens its panel
    property var scheduleCenter: null // ScheduleCenter.qml: More > Scheduled posts opens its panel
    property var guide: null      // Guide.qml: the ? button opens its help panel
    property var windows: ({})    // the More menu's windows (Main.qml): importer, feedback, posts, growth, report
    color: Theme.c.panel
    border.width: 1
    border.color: Theme.c.border
    radius: Theme.radiusLarge

    // Timers tick every second between the 2 s status polls.
    property real now: Date.now()
    property real stamp: Date.now()
    Connections { target: bar.store; function onOnAirChanged() { bar.stamp = Date.now(); bar.now = bar.stamp } }
    Timer { interval: 1000; repeat: true; running: bar.store.live || bar.store.recording; onTriggered: bar.now = Date.now() }

    function clock(ms) {
        if (typeof ms !== "number" || ms < 0) return "0:00:00";
        const t = Math.floor((ms + (now - stamp)) / 1000);
        const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
        return h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
    }
    // ---- probe (tests): more-open, more:<item id> (import, feedback, posts, growth, report); clips-open, clips:<id> ----
    function workspaceProbe() { return workspaceTabs.probe() }
    function workspacePick(id) { return workspaceTabs.pick(id) }
    function moreProbe() { return { open: moreMenu.opened, items: moreMenu.items(), clipsOpen: clipsMenu.opened, clips: clipsMenu.items() } }
    function moreAction(a) {
        if (a === "more-open") { moreBtn.clicked(); return true }
        if (a.startsWith("more:")) return moreMenu.opened && moreMenu.trigger(a.slice(5));
        // D431: the Clips menu (clips-open, clips:<folder|review|beatdrop>)
        if (a === "clips-open") { clipsBtn.clicked(); return true }
        if (a.startsWith("clips:")) return clipsMenu.opened && clipsMenu.trigger(a.slice(6));
        return false;
    }

    // Narrow window (D389): the secondary buttons show their icon alone and the idle chips step aside, so nothing runs off the bar.
    // 2026-11-22 (user: buttons over the name): a fixed 1500 px no longer fit once Review reads and BeatDrop joined the bar,
    // so the bar also goes compact at the width the full labels were measured to need (fullNeed only grows while full
    // labels overlap the name, so the switch never flips back and forth).
    property real fullNeed: 0
    // D431: compact now only shortens two labels and turns More/Settings into their icons; nothing else goes icon-only.
    readonly property bool compact: width < Math.max(1280, fullNeed)
    readonly property real nameEnd: brand.x + brand.implicitWidth + Theme.sp.l
    // Narrower still (1100 px while live: the Tasks and LIVE chips ran off the left edge and over the workspace button).
    // D431 keeps every action's label, so the bar saves room another way: shorter plain words (Tasks as a count, LIVE as the
    // clock, Pause auto), less padding and gaps. It follows the window width only, never the live state, so nothing jumps
    // when a stream starts or a value changes. tightNeed grows only while the chips still reach the folded workspace button.
    property real tightNeed: 1200
    readonly property bool tight: width < tightNeed
    function fitCheck() {
        if (!compact && chips.x < nameEnd) fullNeed = width + (nameEnd - chips.x) + 1;
        const lim = Theme.sp.l + workspaceTabs.foldedWidth + Theme.sp.l;
        if (tight && chips.x < lim) tightNeed = width + (lim - chips.x) + 1;
    }
    onWidthChanged: Qt.callLater(fitCheck)
    readonly property bool reviewShown: store.flags["learning-review"] === true && store.reviewCount > 0
    readonly property var oa: store.onAir || {}
    readonly property string mbps: typeof oa.kbps === "number" && oa.kbps > 0 ? (oa.kbps / 1000).toFixed(1) + " Mbps" : ""
    readonly property string sinkTip: Array.isArray(oa.sinks) ? oa.sinks.map(s => (s.platform || s.id) + ": " + s.state +
        (typeof s.kbps === "number" && s.kbps > 0 ? ", " + (s.kbps / 1000).toFixed(1) + " Mbps" : "")).join("\n") : ""

    Text {
        id: brand
        objectName: "barBrand"
        anchors { left: parent.left; leftMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
        text: "Ujwalam"
        // Even the compact bar can be wider than a very small window: the name steps aside rather than sit under a button.
        // It also steps aside when the workspace button (folded to its smallest) would not fit after it (D477).
        visible: chips.x >= bar.nameEnd - Theme.sp.l + workspaceTabs.foldedWidth + Theme.sp.l
        color: Theme.c.text
        font.family: Theme.ty.displayFamily
        font.pixelSize: Theme.ty.title
        font.weight: Font.Bold
    }
    // The workspace switch (D477, W1.1): after the name, so the panels below keep their places. Three buttons while they fit,
    // else one button with a menu. The scene name takes what is left.
    WorkspaceTabs {
        id: workspaceTabs
        objectName: "workspaceTabs"
        store: bar.store
        x: brand.visible ? brand.x + brand.implicitWidth + Theme.sp.l : Theme.sp.l
        anchors.verticalCenter: parent.verticalCenter
        collapsed: chips.x - x - Theme.sp.l < fullWidth
        tight: chips.x - x - Theme.sp.l < foldedWidth
    }
    Text {
        id: sceneName
        objectName: "barScene"
        anchors { left: workspaceTabs.right; leftMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
        width: Math.max(0, chips.x - x - 16)
        elide: Text.ElideRight
        text: bar.store.activeSceneObj ? bar.store.activeSceneObj.name : ""
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.body
    }

    Row {
        id: chips
        anchors { right: controls.left; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
        spacing: bar.tight ? 4 : Theme.sp.s
        onXChanged: Qt.callLater(bar.fitCheck)
        // Update available (setup installer, 2026-11-18): only when the build folder has a newer verified package.
        UpdateButton {
            id: updateBtn
            store: bar.store
        }
        TaskChip {
            objectName: "taskChip"
            visible: bar.taskCenter !== null && bar.taskCenter.listed > 0
            countOnly: bar.tight
            center: bar.taskCenter
        }
        UChip {
            objectName: "chipLive"
            minWidth: bar.tight ? 80 : 124
            on: bar.store.live
            text: bar.store.live ? (bar.tight ? "" : "LIVE  ") + bar.clock(bar.oa.liveForMs) : "Offline"
            tip: bar.store.live ? bar.sinkTip : "Not streaming"
        }
        // D511: Pause / Resume automatic scenes, while live with the feature on
        UButton {
            objectName: "autoScenesPauseBtn"
            visible: bar.store.live && bar.store.flags["auto-scenes"] === true && bar.store.autoScenes !== null
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.store.autoScenes && bar.store.autoScenes.paused ? (bar.tight ? "Resume auto" : "Resume auto scenes") : (bar.tight ? "Pause auto" : "Pause auto scenes")
            tip: bar.store.autoScenes && bar.store.autoScenes.paused ? "Automatic scenes are paused. Click to let them switch again."
                : "Stops automatic scene switching until you resume it or the stream ends."
            onClicked: bar.store.toggleAutoScenesPause()
        }
        // D523: Just Chatting, only while live in the lobby with a Just Chatting scene in the project
        UButton {
            objectName: "justChattingBtn"
            visible: bar.store.live && bar.store.autoScenes !== null && bar.store.autoScenes.state === "lobby" && !!bar.store.autoScenes.justChatting
                && (!bar.store.activeSceneObj || bar.store.activeSceneObj.id !== bar.store.autoScenes.justChatting)
            hpad: bar.tight ? 8 : Theme.sp.l
            kind: bar.store.autoScenes && bar.store.autoScenes.suggestJustChatting ? "primary" : "normal"
            text: bar.tight ? "Chatting" : "Just chatting"
            tip: "Puts your Just Chatting scene on air. Shown only in the lobby, and lit after five minutes there; automatic scenes wait after the click like any scene click."
            onClicked: bar.store.justChatting()
        }
        UChip {
            objectName: "chipBitrate"
            minWidth: 88
            visible: !bar.compact || (bar.store.live && bar.mbps !== "")
            text: bar.mbps !== "" ? bar.mbps : "0.0 Mbps"
            tip: bar.sinkTip
        }
        UChip {
            objectName: "chipRec"
            minWidth: 124
            visible: !bar.compact || bar.store.recording
            on: bar.store.recording
            text: bar.store.recording ? "REC  " + bar.clock(bar.oa.recordForMs) : "Not recording"
        }
        // Clips from finished recordings and streams (D283, D284), in plain words; the tip has the modes, folder and why.
        UChip {
            objectName: "chipClips"
            visible: !bar.compact || (bar.store.clips.asks || []).length > 0
            text: bar.store.clipsText
            tip: bar.store.clipsTip
            on: (bar.store.clips.asks || []).length > 0
            token: "accent"
        }
        // D431 (user 2026-11-22): one labelled Clips menu instead of three icon buttons that all drew the same clip icon.
        // My clips, Review reads (LL3, D340, flag learning-review, only with something to review) and BeatDrop (BD7b,
        // D420, flag beatdrop) are its items; the button shows the review count.
        UButton {
            id: clipsBtn
            objectName: "clipsFolderBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.reviewShown ? "Clips (" + bar.store.reviewCount + ")" : "Clips"
            iconName: "folder"
            tip: "Your finished clips" + (bar.reviewShown ? ", reads to review" : "") + (bar.store.flags["beatdrop"] === true ? " and the BeatDrop montage" : "") + "."
            onClicked: clipsMenu.popup(clipsBtn, 0, clipsBtn.height + 4)
            UMenu {
                id: clipsMenu
                objectName: "clipsMenu"
                UMenuItem { objectName: "clipsMenu:folder"; text: "Open clips folder"
                            tip: "Open the folder with your finished clips."
                            onTriggered: bar.store.openClipsFolder() }
                UMenuItem { objectName: "clipsMenu:recording"; text: "Make clips from a recording…"
                            tip: "Pick a recording that has no finished clips yet and make clips from it."
                            onTriggered: if (bar.windows.fromRecording) bar.windows.fromRecording.show() }
                UMenuItem { objectName: "clipsMenu:review"; text: "Review reads (" + bar.store.reviewCount + ")…"
                            visible: bar.reviewShown; height: visible ? implicitHeight : 0
                            tip: "Optional: confirm or correct what the clip maker was not sure of. Nothing waits for it."
                            onTriggered: if (bar.windows.review) bar.windows.review.show() }
                UMenuItem { objectName: "clipsMenu:beatdrop"; text: "BeatDrop montage…"
                            visible: bar.store.flags["beatdrop"] === true; height: visible ? implicitHeight : 0
                            tip: "See your BeatDrop montage and make a new take with one click."
                            onTriggered: if (bar.windows.beatdrop) bar.windows.beatdrop.show() }
            }
        }
        // The stats chip is gone: the stats cards under the side column show the same numbers (D287, as the widget).
    }

    Row {
        id: controls
        anchors { right: parent.right; rightMargin: Theme.sp.m; verticalCenter: parent.verticalCenter }
        spacing: bar.tight ? 4 : Theme.sp.s
        // RareUI slice 2 (D384, Floating Navigation; design after RareUI, MIT, Swapnil Kalambe): More, ? and Settings (the
        // bar's navigation; it has no mode switches, the rest are actions) sit in a pill dock when the pack's components.tabs
        // is "dock". A disc follows the hovered button (a spring in "full", a jump in "calm"). "plain" (on air, High
        // performance) and the flag off: the row as it was.
        Item {
            id: dock
            objectName: "tabLook:dock"
            readonly property string look: Theme.rareui && Theme.fx !== "plain" && Theme.tabsStyle === "dock" ? "dock" : ""
            readonly property bool full: Theme.fx === "full" && Theme.motion
            readonly property bool loop: false // read by the probe: a spring that stops at rest, not a loop
            readonly property int pad: look === "dock" ? 4 : 0
            property Item hoverBtn: null
            width: dockRow.width + 2 * pad
            height: dockRow.height + 2 * pad
            // Left and right move the focus along the dock and wrap.
            Keys.onPressed: (e) => {
                if (look !== "dock" || (e.key !== Qt.Key_Left && e.key !== Qt.Key_Right)) return;
                const it = [moreBtn, helpBtn, settingsBtn];
                const i = it.findIndex(x => x.activeFocus);
                if (i < 0) return;
                it[(i + (e.key === Qt.Key_Right ? 1 : it.length - 1)) % it.length].forceActiveFocus(Qt.TabFocusReason);
                e.accepted = true;
            }
            Loader {
                anchors.fill: parent
                active: dock.look === "dock"
                sourceComponent: Rectangle {
                    radius: height / 2
                    color: Theme.c.field
                    border.width: 1
                    border.color: Theme.c.border
                    NavPill {
                        host: parent
                        target: dock.hoverBtn
                        animate: dock.full
                        fill: Theme.c.text
                        fillOpacity: 0.10
                        stiffness: 400
                        damping: 25
                        mass: 1
                    }
                }
            }
            Row {
                id: dockRow
                x: dock.pad
                y: dock.pad
                spacing: Theme.sp.s
        // More (the widget's More menu, same order and tips): the flag-gated items show only with their flag on.
        UButton {
            id: moreBtn
            objectName: "moreBtn"
            iconOnly: bar.compact && dock.look !== "dock"
            bare: dock.look === "dock"
            onHoveredChanged: if (hovered) dock.hoverBtn = moreBtn; else if (dock.hoverBtn === moreBtn) dock.hoverBtn = null
            text: "More"
            iconName: "more"
            onClicked: moreMenu.popup(moreBtn, 0, moreBtn.height + 4)
            UMenu {
                id: moreMenu
                objectName: "moreMenu"
                readonly property var f: bar.store.flags || ({})
                // D521 review LOW 3: load the mode list as the menu opens, so the first Mode title click lists every mode
                onAboutToShow: if (f["element-pops"] === true && !bar.store.elementModes.length) bar.store.loadElementModes()
                UMenuItem { objectName: "moreMenu:import"; text: "Import Meld session…"
                            tip: "Make a new project file from the Meld session, check it against the host, then load it."
                            onTriggered: bar.windows.importer.show() }
                UMenuItem { objectName: "moreMenu:scenebuilder"; text: "New scene from a reference…"; visible: moreMenu.f["scene-builder"] === true; height: visible ? implicitHeight : 0
                            tip: "Build a new H + V scene from a picture or video in your stream assets folder. Your other scenes stay as they are."
                            onTriggered: bar.windows.sceneBuilder.show() }
                UMenuItem { objectName: "moreMenu:modetitle"; text: "Mode title…"; visible: moreMenu.f["element-pops"] === true; height: visible ? implicitHeight : 0
                            tip: "Play the title of the game mode you are about to play, full screen on the Element pops overlay. (D521: in More, not the bar: a bar button hid the channel name at 1920x1080.)"
                            onTriggered: { if (!bar.store.elementModes.length) bar.store.loadElementModes(); modeMenu.popup(moreBtn, 0, moreBtn.height + 4) } }
                UMenuItem { objectName: "moreMenu:feedback"; text: "Feedback notes…"
                            tip: "Add a note to each feedback moment (feedback hotkey while streaming)."
                            onTriggered: bar.windows.feedback.show() }
                UMenuItem { objectName: "moreMenu:assistant"; text: "Ask AI…"
                            tip: "Ask your own AI (Claude, Codex or Google, signed in on this PC) about settings and looks. It only suggests; you click Apply."
                            onTriggered: bar.windows.assistant.show() }
                UMenuItem { objectName: "moreMenu:posts"; text: "Posts…"; visible: moreMenu.f["posting"] === true; height: visible ? implicitHeight : 0
                            tip: "Review clip packages. Nothing is uploaded until you click Upload."
                            onTriggered: bar.windows.posts.show() }
                UMenuItem { objectName: "moreMenu:schedule"; text: "Scheduled posts…"; visible: moreMenu.f["posting"] === true; height: visible ? implicitHeight : 0
                            tip: "Every scheduled post in one list: move, remove, upload now or retry. Opens a panel, or its own window."
                            onTriggered: if (bar.scheduleCenter) bar.scheduleCenter.toggle() }
                UMenuItem { objectName: "moreMenu:growth"; text: "Growth numbers…"; visible: moreMenu.f["growth"] === true; height: visible ? implicitHeight : 0
                            tip: "Your own YouTube numbers for the videos Ujwalam posted. Read only."
                            onTriggered: bar.windows.growth.show() }
                UMenuItem { objectName: "moreMenu:report"; text: "Report a problem…"; visible: moreMenu.f["report-button"] === true; height: visible ? implicitHeight : 0
                            tip: "Opens a prefilled GitHub issue in your browser; you review it before submitting."
                            onTriggered: bar.windows.report.show() }
                UMenuItem { objectName: "moreMenu:updates"; text: "Check for updates"
                            tip: "Looks in the build folder for a newer Ujwalam package. Nothing is installed until you click Update available."
                            onTriggered: updateBtn.check(true) }
            }
            UMenu {
                id: modeMenu
                objectName: "modeMenu"
                UMenuItem { objectName: "modeMenu:generic"; text: "Any mode (generic title)"
                            tip: "Your generic title animation."
                            onTriggered: bar.store.fireModeTitle("") }
                Instantiator {
                    model: bar.store.elementModes
                    delegate: UMenuItem {
                        required property var modelData
                        objectName: "modeMenu:" + modelData
                        text: String(modelData).charAt(0).toUpperCase() + String(modelData).slice(1)
                        tip: "Your imported title for " + modelData + "."
                        onTriggered: bar.store.fireModeTitle(modelData)
                    }
                    onObjectAdded: (index, object) => modeMenu.insertItem(index + 1, object)
                    onObjectRemoved: (index, object) => modeMenu.removeItem(object)
                }
            }
        }
        // Help (the widget's ? button): how clips are made, how posting works, and the welcome tour.
        UButton {
            id: helpBtn
            objectName: "helpBtn"
            bare: dock.look === "dock"
            onHoveredChanged: if (hovered) dock.hoverBtn = helpBtn; else if (dock.hoverBtn === helpBtn) dock.hoverBtn = null
            // The drawn help icon (a question mark in a circle), not a "?" text glyph (user 2026-11-22: unclear icon).
            text: "Help"
            iconName: "help"
            iconOnly: true
            tip: "Help: how clips are made, how posting works, and the welcome tour."
            onClicked: if (bar.guide) bar.guide.toggleHelp()
        }
        UButton {
            id: settingsBtn
            objectName: "settingsBtn"
            iconOnly: bar.compact && dock.look !== "dock"
            bare: dock.look === "dock"
            onHoveredChanged: if (hovered) dock.hoverBtn = settingsBtn; else if (dock.hoverBtn === settingsBtn) dock.hoverBtn = null
            text: "Settings"
            iconName: "gear"
            onClicked: bar.store.settingsWanted("")
        }
            }
        }
        // Clipping (D281): save the replay buffer now; mark a moment for the post-stream clipper. One click each (D332).
        UButton {
            objectName: "clipBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.compact ? "Clip" : "Save clip"
            iconName: "clip"
            tip: "Save the last 60 seconds of H and V as clip files (replay buffer)."
            onClicked: bar.store.saveClip()
        }
        UButton {
            objectName: "markBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.compact ? "Mark" : "Mark moment"
            iconName: "flag"
            tip: "Mark this moment for the clipper (same as the marker hotkey, Ctrl+Alt+Shift+M by default)."
            onClicked: bar.store.markMoment()
        }
        // D495: the mission briefing card (also Ctrl+Alt+B and the control page). Only while the mission theme is on.
        UButton {
            objectName: "briefingBtn"
            visible: bar.store.flags["mission"] === true
            text: bar.compact ? "Brief" : "Briefing"
            iconOnly: bar.compact // icon alone on a narrow bar: the full word pushed the workspace button under the Tasks chip at 1100 px
            iconName: "flag"
            tip: "Play the mission briefing card on the Mission overlay (Ctrl+Alt+B)."
            onClicked: bar.store.fireBriefing()
        }
        UButton {
            objectName: "recordBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.store.recording ? "Stop recording" : "Record"
            iconName: bar.store.recording ? "stop" : "record"
            kind: bar.store.recording ? "danger" : "normal"
            enabled: bar.store.canRecord && !bar.store.actionBusy
            tip: enabled ? (bar.store.recording ? "Stop recording." : "Start recording to a file.") : "No recording output is set up in this start."
            onClicked: bar.store.toggleRecord()
        }
        // D388: the YouTube window (presets, event, live status, chat, past streams). Always there, also while live.
        UButton {
            objectName: "youtubeEventsBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: "YouTube"
            iconName: "play"
            tip: "YouTube presets, the event for each output, live status and chat, and your past streams."
            onClicked: if (bar.windows.youtube) bar.windows.youtube.show()
        }
        UButton {
            objectName: "streamBtn"
            hpad: bar.tight ? 8 : Theme.sp.l
            text: bar.store.live ? "End stream" : "Go live"
            iconName: bar.store.live ? "stop" : "play"
            kind: bar.store.live ? "danger" : "primary"
            enabled: bar.store.canStream && !bar.store.actionBusy
            // Say why the button is off (D281): no stream target unless Ujwalam was started for live.
            tip: enabled ? (bar.store.live ? "Stop the stream." : "Go live.")
                         : "Streaming needs the LIVE start: the \"Ujwalam (alpha)\" shortcut (not the practice one), or Ujwalam.cmd --live."
            onClicked: bar.store.toggleStream()
        }
    }
}
