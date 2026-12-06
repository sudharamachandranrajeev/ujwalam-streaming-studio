// SPDX-License-Identifier: GPL-3.0-or-later
// D472/D473: the stories block of the scheduling manager and Settings > Posting & growth > Instagram Reels. Stories for each
// reel, going-live and stream-ended stories, Facebook Page posts, reshares and news stories: one click per kind to allow the
// first real post (D332: no typed phrase, no "are you sure"), a plain switch with its words for each kind, the drafts waiting,
// the supply note and the Facebook reconnect note. `full` adds the Safe pages list and the YouTube post drafts (manager only).
// State comes from ui/api/posts/instagram (stories, safePages, ytDrafts); every action is one POST on its own click.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: sb
    property bool full: false
    property bool loaded: false
    property var st: ({ stories: null, safePages: null, ytDrafts: [], queue: null })
    property string msg: ""
    property string spHandle: ""
    property string spNote: ""
    property string spType: "news"
    property string newsText: ""
    property string newsSource: ""
    width: parent ? parent.width : 400
    spacing: Theme.sp.s

    readonly property var gates: [{ gate: "story", text: "Allow automatic stories" }, { gate: "golive-story", text: "Allow going-live stories" },
        { gate: "facebook-post", text: "Allow Facebook Page posts" }, { gate: "reshare", text: "Allow reshares" }, { gate: "news-story", text: "Allow news stories" },
        { gate: "kill-snap", text: "Allow kill snaps" }]
    readonly property var kinds: [{ kind: "reel-story", text: "A story for each posted reel" }, { kind: "golive-story", text: "Going-live story" },
        { kind: "ended-story", text: "Stream-ended story" }, { kind: "facebook-post", text: "Facebook Page post when going live" },
        { kind: "reshare-story", text: "Reshare stories that mention you (with credit)" }, { kind: "news-story", text: "News stories from your safe pages" },
        { kind: "kill-snap", text: "Kill snaps: a short story of a kill (at most a few per stream)" },
        { kind: "kill-snap-style", text: "Quick snap style (used without Blender): a random filter, a 3D effect and bold modern text (off = the plain snap)" }]
    // D492: the 3D snap styles; Ujwalam picks one of the ticked ones at random for each snap
    readonly property var snapStyles: [{ kind: "snap-style-a", text: "A: speed ramp" }, { kind: "snap-style-b", text: "B: 3D text" },
        { kind: "snap-style-c", text: "C: reaction cut" }, { kind: "snap-style-d", text: "D: glitch HUD" }]
    readonly property var snaps: st.snaps ? st.snaps : null
    readonly property var s: st.stories
    readonly property int drafts: s ? s.draft : 0
    readonly property string supply: st.queue && st.queue.supplyNote ? st.queue.supplyNote : ""
    readonly property string fbNote: s && s.note ? s.note : ""

    function render(b) { st = b; loaded = true }
    function load() { Api.get("ui/api/posts/instagram", (ok, b, err) => { if (ok) render(b); else msg = "Stories are not available: " + err }) }
    function act(route, body, okText) {
        Api.post("ui/api/posts/instagram/" + route, body, (ok, b, err) => {
            if (ok) { render(b); msg = okText || "" } else msg = "Not done: " + ((b && b.text) ? b.text : err);
        });
        return true;
    }
    function allow(g) { return act("stories/allow", { gate: g }, "Allowed. Waiting items go out next.") }
    function setSwitch(k, on) { return act("stories/switch", { kind: k, on: on }, "") }
    function addPage() {
        const r = act("safe-pages", { op: "add", handle: spHandle, type: spType, note: spNote }, "Page added.");
        spHandle = ""; spNote = ""; return r;
    }
    function removePage(id) { return act("safe-pages", { op: "remove", id: id }, "Page removed.") }
    function setType(id, t) { return act("safe-pages", { op: "update", id: id, type: t }, "Page updated.") }
    function queueNews() { const r = act("news", { source: newsSource, text: newsText }, "News story queued."); newsText = ""; return r }
    function draftPost(k) { return act("yt-post/draft", { kind: k }, "Draft made.") }
    function openStudio(id) {
        Api.post("ui/api/posts/instagram/yt-post/open", { id: id }, (ok, b, err) => {
            if (ok) { render(b); msg = b.opened && b.opened.copied ? "Text copied. Paste it in YouTube Studio." : "YouTube Studio opened; the text could not be copied, copy it from the draft." }
            else msg = "Not done: " + ((b && b.text) ? b.text : err);
        });
        return true;
    }
    Component.onCompleted: load()

    component Plain: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    Text {
        text: "STORIES AND ANNOUNCEMENTS"
        color: Theme.c.muted
        font.family: Theme.ty.displayFamily
        font.pixelSize: Theme.ty.caption
        font.weight: Font.Bold
        font.letterSpacing: 1
    }
    Plain { objectName: "socIntro"; text: "Each posted reel gets a short story. When you go live, a story and a Facebook Page post say so, and one more story when the stream ends. The first post of each kind waits for your click here." }
    Flow {
        objectName: "socAllow"
        width: parent.width
        spacing: Theme.sp.s
        Repeater {
            model: sb.gates
            UButton {
                required property var modelData
                objectName: "socAllow:" + modelData.gate
                // shown while that kind is not allowed yet; the space stays (opacity, not visibility) so nothing jumps
                enabled: sb.s ? !sb.s.allowed[modelData.gate] : false
                text: sb.s && sb.s.allowed[modelData.gate] ? modelData.text + " (allowed)" : modelData.text
                kind: sb.s && !sb.s.allowed[modelData.gate] ? "primary" : "normal"
                tip: "One click allows the first real post of this kind. Until then items wait as drafts."
                onClicked: sb.allow(modelData.gate)
            }
        }
    }
    Repeater {
        model: sb.kinds
        USwitch {
            required property var modelData
            objectName: "socSwitch:" + modelData.kind
            width: sb.width
            text: modelData.text + (checked ? ": on" : ": off")
            checked: sb.s ? sb.s.kinds[modelData.kind] !== false : true
            onToggled: sb.setSwitch(modelData.kind, checked)
        }
    }
    Plain { objectName: "socSnapStyleTitle"; text: "Snap style: random of A, B, C and D (never the same as the last two snaps)" }
    Flow {
        objectName: "socSnapStyles"
        width: parent.width
        spacing: Theme.sp.m
        Repeater {
            model: sb.snapStyles
            UCheckbox {
                required property var modelData
                objectName: "socSnapStyle:" + modelData.kind
                text: modelData.text
                checked: sb.s ? sb.s.kinds[modelData.kind] !== false : true
                tip: "Ticked styles can be picked. Untick all four to use the quick snap while live instead."
                onToggled: sb.setSwitch(modelData.kind, checked)
            }
        }
    }
    // the space stays the same whichever note shows (no layout jump)
    Plain {
        id: snapNote
        objectName: "socSnapNote"
        text: !sb.snaps ? "" : sb.snaps.blender
            ? "Snaps in these styles are made after the stream ends, with Blender on the graphics card, and then post as stories. Kills wait in a list until then" + (sb.snaps.queued > 0 ? " (" + sb.snaps.queued + " waiting now)." : ".")
            : "Blender is not on this PC, so the styles above are not used: each kill gets the plain snap, made on the processor while you are live. Click Get 3D snaps below to add them."
    }
    // D499: Blender as an optional download (one click; progress, cancel, try again; never while live). The row stays
    // when it is ready and then offers Remove 3D snaps. The note above is read again when it becomes ready or goes.
    DownloadsList {
        id: snapDl
        objectName: "socSnapDownload"
        only: "blender-3d-snaps"
        keepReady: true
        width: sb.width
        onReadyIdsChanged: sb.load()
    }
    Plain { objectName: "socDrafts"; text: sb.drafts > 0 ? sb.drafts + " item(s) are waiting as drafts for your click above." : "No drafts waiting." }
    Plain { objectName: "socSupply"; visible: sb.supply !== ""; text: sb.supply }
    Text {
        objectName: "socFbNote"
        visible: sb.fbNote !== ""
        width: parent.width
        wrapMode: Text.Wrap
        text: sb.fbNote
        color: Theme.c.danger
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    // ---- Safe pages and YouTube drafts (manager) ----
    Column {
        objectName: "socFull"
        visible: sb.full
        width: parent.width
        spacing: Theme.sp.s
        Text {
            text: "SAFE PAGES"
            color: Theme.c.muted
            font.family: Theme.ty.displayFamily
            font.pixelSize: Theme.ty.caption
            font.weight: Font.Bold
            font.letterSpacing: 1
        }
        Plain { text: "Pages you trust. Their story mentions are reshared with credit, and news or leaks pages can be named as the source of a news story. Kept only on this PC. Nothing is sent to them: no messages, no tags." }
        Repeater {
            model: sb.st.safePages ? sb.st.safePages.pages : []
            Row {
                required property var modelData
                spacing: Theme.sp.s
                Text { objectName: "spRow:" + modelData.id; anchors.verticalCenter: parent.verticalCenter; text: "@" + modelData.handle + " (" + modelData.type + ")" + (modelData.note ? " - " + modelData.note : ""); color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                UButton { objectName: "spRemove:" + modelData.id; text: "Remove"; focusPolicy: Qt.NoFocus; onClicked: sb.removePage(modelData.id) }
            }
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.s
            UField { objectName: "spHandle"; label: "Page name"; width: 150; text: sb.spHandle; onTextEdited: sb.spHandle = text; placeholderText: "page name, no @" }
            UCombo {
                objectName: "spType"
                label: "Type"
                width: 130
                model: (sb.st.safePages ? sb.st.safePages.types : ["news"]).map(t => ({ value: t, text: t }))
                onChose: (v) => sb.spType = v
            }
            UField { objectName: "spNote"; label: "Note"; width: 200; text: sb.spNote; onTextEdited: sb.spNote = text; placeholderText: "optional" }
            UButton { objectName: "spAdd"; text: "Add page"; kind: "primary"; focusPolicy: Qt.NoFocus; enabled: sb.spHandle.trim() !== ""; onClicked: sb.addPage() }
        }
        Plain { objectName: "spFeed"; text: sb.st.safePages && !sb.st.safePages.mentionFeed.enabled ? "Story mentions are not read automatically: Instagram only sends them to a public web address, which this app does not have. Reshares and news stories you queue here still work." : "" }
        Flow {
            width: parent.width
            spacing: Theme.sp.s
            UCombo {
                objectName: "newsSource"
                label: "News from"
                width: 170
                model: (sb.st.safePages ? sb.st.safePages.newsSources : []).map(h => ({ value: h, text: "@" + h }))
                onChose: (v) => sb.newsSource = v
            }
            UField { objectName: "newsText"; label: "The news, in your words"; width: 300; text: sb.newsText; onTextEdited: sb.newsText = text }
            UButton { objectName: "newsQueue"; text: "Queue news story"; focusPolicy: Qt.NoFocus; enabled: sb.newsSource !== "" && sb.newsText.trim() !== ""; onClicked: sb.queueNews() }
        }
        Text {
            text: "YOUTUBE POSTS"
            color: Theme.c.muted
            font.family: Theme.ty.displayFamily
            font.pixelSize: Theme.ty.caption
            font.weight: Font.Bold
            font.letterSpacing: 1
        }
        Plain { text: "YouTube lets only partners post to the Community tab by program, so Ujwalam writes the text and you post it: Open YouTube Studio copies the text and opens Studio." }
        Row {
            spacing: Theme.sp.s
            UButton { objectName: "ytDraftLive"; text: "Draft: live now"; focusPolicy: Qt.NoFocus; onClicked: sb.draftPost("live") }
            UButton { objectName: "ytDraftEnded"; text: "Draft: stream ended"; focusPolicy: Qt.NoFocus; onClicked: sb.draftPost("ended") }
        }
        Repeater {
            model: sb.st.ytDrafts || []
            Row {
                required property var modelData
                spacing: Theme.sp.s
                Text { anchors.verticalCenter: parent.verticalCenter; text: String(modelData.text).split("\n")[0]; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.small }
                UButton { objectName: "ytOpen:" + modelData.id; text: "Open YouTube Studio"; kind: "primary"; focusPolicy: Qt.NoFocus; onClicked: sb.openStudio(modelData.id) }
            }
        }
    }
    Plain { objectName: "socMsg"; visible: text !== ""; text: sb.msg }

    function probe() {
        return { loaded: loaded, allowed: s ? s.allowed : null, kinds: s ? s.kinds : null, drafts: drafts, supply: supply, fbNote: fbNote, msg: msg,
            needsClick: s ? s.needsClick.map(x => x.text) : [], safePages: st.safePages ? st.safePages.pages.map(p => p.handle + ":" + p.type) : [], ytDrafts: (st.ytDrafts || []).length,
            snaps: snaps, snapNote: snapNote.text, snapDownload: snapDl.shown.length ? { state: snapDl.shown[0].state, words: snapDl.words(snapDl.shown[0]), go: snapDl.goText(snapDl.shown[0]) } : null };
    }
    // soc-allow:<gate> | soc-switch:<kind>:<on|off> | soc-page:<handle>:<type> | soc-page-remove:<id> | soc-news:<source>:<text> | soc-yt:<kind> | soc-refresh
    // | soc-snaps-get | soc-snaps-remove (D499)
    function probeAction(p) {
        const a = p[0], on = (v) => v === "on" || v === "1";
        if (a === "soc-allow") return allow(p[1]);
        if (a === "soc-switch") return setSwitch(p[1], on(p[2]));
        if (a === "soc-page") { spHandle = p[1]; spType = p[2]; return addPage() }
        if (a === "soc-page-remove") return removePage(p[1]);
        if (a === "soc-news") { newsSource = p[1]; newsText = decodeURIComponent(p.slice(2).join(":")); return queueNews() }
        if (a === "soc-yt") return draftPost(p[1]);
        if (a === "soc-refresh") { load(); snapDl.load(); return true }
        if (a === "soc-snaps-get") { snapDl.act("blender-3d-snaps", "start"); return true }
        if (a === "soc-snaps-remove") { snapDl.act("blender-3d-snaps", "remove"); return true }
        return false;
    }
}
