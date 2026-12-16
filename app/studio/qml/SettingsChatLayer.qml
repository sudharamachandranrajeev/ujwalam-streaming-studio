// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Chat layer (D535, user request 2026-12-14): the live chat list on stream as a layer. The style picker with
// a small moving preview of the chat box on H and V (placeholder messages, drawn here from the style's data hints), the
// options (most messages, how long they stay, size, width, side, platform tags, highlight, hide ! commands and bot
// names), the scenes to put the layer on (Main, Cinematic and Neon ticked when the project has them), and "Play it in
// the browser" for the real page (ui/api/chat-layer/preview; the bridge's openOverlayPreview when this studio has it).
// A change saves at once (D332) and shows on stream within a few seconds, also while live. Server: ui/api/chat-layer.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: cl
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string api: "ui/api/chat-layer"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property string info: ""
    property string sceneInfo: ""
    property string previewInfo: ""
    property bool adding: false
    property var ticked: ({})
    property int editGen: 0
    readonly property var styles: view ? view.styles : []
    readonly property var values: view ? view.values : ({})
    readonly property var styleNow: styles.find(s => s.id === values.style) || null
    readonly property var scenes: view ? view.scenes : []
    readonly property var optionControls: view ? view.controls.filter(c => c.key !== "style") : []
    readonly property bool shown: box.page === "Chat layer" && box.opened
    onShownChanged: if (shown) load()

    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function take(b) {
        view = b;
        loaded = true;
        const t = {};
        for (const s of b.scenes) t[s.id] = Object.prototype.hasOwnProperty.call(ticked, s.id) ? ticked[s.id] : (s.suggested && !(s.has.H && s.has.V));
        ticked = t;
    }
    function load() {
        const g = ++gen;
        Api.get(api, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "The chat layer settings are not available: " + errText(b, err); return }
            take(b);
            editGen++;
        });
    }
    function save(params) {
        info = "";
        Api.post(api + "/save", { params: params }, (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            take(b);
            info = "Saved. The chat layer shows it within a few seconds, also while live.";
        });
    }
    function reset() {
        Api.post(api + "/reset", {}, (ok, b, err) => {
            if (!ok) { info = "Not reset: " + errText(b, err); return }
            take(b);
            editGen++;
            info = "Back to the shipped settings.";
        });
    }
    function setTick(id, on) { const t = Object.assign({}, ticked); t[id] = on; ticked = t }
    function tickedIds() { return scenes.filter(s => ticked[s.id] === true).map(s => s.id) }
    function addLayers() {
        const ids = tickedIds();
        if (!ids.length) { sceneInfo = "Tick at least one scene."; return false }
        if (adding) return false;
        adding = true;
        sceneInfo = "";
        Api.post(api + "/add-layers", { scenes: ids }, (ok, b, err) => {
            adding = false;
            if (!ok) { sceneInfo = "Layers not added: " + errText(b, err); return }
            take(b);
            sceneInfo = b.notes && b.notes.length ? b.notes.join(" ") : (b.added > 0 ? "Added." : "");
        });
        return true;
    }
    function playInBrowser(canvas) {
        previewInfo = "";
        const style = values.style || "classic-rail";
        Api.get(api + "/preview?canvas=" + canvas + "&style=" + encodeURIComponent(style), (ok, b, err) => {
            if (!ok) { previewInfo = errText(b, err); return }
            if (typeof Api.openOverlayPreview === "function") {
                const r = Api.openOverlayPreview(b.url);
                previewInfo = r === "opened" ? "Opened in your browser with test messages." : r === "headless" ? "" : "The browser did not open (" + r + "). The address: " + b.url;
            } else {
                previewUrl = b.url;
                previewInfo = "Copy this address into your browser to see it with test messages: " + b.url;
            }
        });
    }
    property string previewUrl: ""

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    // ---------- the small moving preview: the chat box of one canvas with placeholder messages ----------
    readonly property var demo: [
        { p: "YT", n: "ViewerOne", t: "that push was clean 🔥", r: "" },
        { p: "TW", n: "ModeratorOne", t: "GG everyone, keep chat friendly", r: "MOD" },
        { p: "KICK", n: "ViewerTwo", t: "what sensitivity are you on?", r: "" },
        { p: "YT", n: "MemberOne", t: "hello from the night shift 👋", r: "MEMBER" },
        { p: "KICK", n: "VipOne", t: "clutch!! 1v3 with the last mag", r: "VIP" }
    ]
    property int demoAt: 0
    Timer { interval: 1500; repeat: true; running: cl.shown && cl.loaded; onTriggered: cl.demoAt++ }

    component ChatBox: Rectangle {
        id: cb
        required property string canvas
        required property var page // this Settings page (an inline component does not see the file's ids)
        property real boxW: 200
        property real boxH: 200
        readonly property var place: cb.page.view ? cb.page.view.places[canvas] : null
        // the box at its real pixel size, scaled to fit boxW x boxH
        readonly property real realW: place ? place.width * (canvas === "h" ? 1920 : 1080) : 400
        readonly property real realH: place ? place.height * (canvas === "h" ? 1080 : 1920) : 400
        readonly property real k: Math.min(boxW / realW, boxH / realH)
        width: realW * k
        height: realH * k
        radius: Theme.radiusSmall
        color: Theme.c.bg
        border.width: 1
        border.color: Theme.c.border
        clip: true
        objectName: "chatlayerPreview:" + canvas
        readonly property var hint: cb.page.styleNow && cb.page.styleNow.preview ? cb.page.styleNow.preview : ({ plate: "#00000000", edge: "#00000000", name: "#f96d50", text: "#e9dada", radius: 0, enter: "slide" })
        readonly property int lines: Math.max(1, Math.min(12, Number(cb.page.values.lines) || 6))
        readonly property real fontPx: Math.max(6, (Number(cb.page.values.sizePx) || 22) * k)
        // placeholder messages: one more every tick; the oldest goes past `lines` (the box clips what does not fit)
        ListModel { id: msgs }
        function push(at) {
            const m = cb.page.demo[((at % cb.page.demo.length) + cb.page.demo.length) % cb.page.demo.length];
            msgs.append({ p: m.p, n: m.n, t: m.t, r: m.r });
            while (msgs.count > cb.lines) msgs.remove(0);
        }
        Connections { target: cb.page; function onDemoAtChanged() { cb.push(cb.page.demoAt + 2) } }
        onLinesChanged: { while (msgs.count > cb.lines) msgs.remove(0) }
        Component.onCompleted: { for (let i = 0; i < 3; i++) cb.push(cb.page.demoAt + i) }
        Column {
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.bottom: parent.bottom
            anchors.margins: cb.fontPx * 0.3
            spacing: cb.fontPx * 0.32
            Repeater {
                model: msgs
                delegate: Item {
                    id: ln
                    required property string p
                    required property string n
                    required property string t
                    required property string r
                    readonly property var m: ({ p: p, n: n, t: t, r: r })
                    readonly property string enter: cb.hint.enter
                    width: parent.width
                    height: plate.height
                    property real k: 0
                    // the same curve as the page's neon flicker: two dips
                    function flick(x) {
                        const at = [0, .12, .22, .38, .5, .64, 1], v = [0, .95, .35, 1, .55, 1, 1];
                        for (let i = 1; i < at.length; i++) if (x <= at[i]) return v[i - 1] + (v[i] - v[i - 1]) * (x - at[i - 1]) / (at[i] - at[i - 1]);
                        return 1;
                    }
                    NumberAnimation on k { from: 0; to: 1; duration: ln.enter === "slide" ? 220 : ln.enter === "pop" ? 420 : 520; running: true; easing.type: ln.enter === "flicker" ? Easing.Linear : Easing.OutCubic }
                    Rectangle {
                        id: plate
                        x: ln.enter === "slide" ? (1 - ln.k) * -18 * cb.k : 0
                        y: ln.enter === "rise" ? (1 - ln.k) * cb.fontPx : 0
                        width: Math.min(parent.width * (Number(cb.page.values.widthPct) || 100) / 100, row.implicitWidth + cb.fontPx * 1.2)
                        height: row.implicitHeight + cb.fontPx * 0.5
                        radius: cb.hint.radius * cb.k * 2
                        color: cb.hint.plate
                        border.width: cb.hint.edge === "#00000000" ? 0 : Math.max(1, 2 * cb.k)
                        border.color: cb.hint.edge
                        opacity: ln.enter === "flicker" ? ln.flick(ln.k) : Math.min(1, ln.k * 1.6)
                        scale: ln.enter === "pop" ? (ln.k < .6 ? .4 + ln.k / .6 * .68 : 1.08 - (ln.k - .6) / .4 * .08) : 1
                        transformOrigin: Item.BottomLeft
                        transform: Scale { origin.y: plate.height / 2; yScale: ln.enter === "scan" || ln.enter === "flip" ? Math.min(1, 0.06 + ln.k * 2.4) : 1 }
                        Item {
                            // type and wipe reveal the words from the left
                            x: cb.fontPx * 0.6
                            y: cb.fontPx * 0.25
                            width: ln.enter === "type" || ln.enter === "wipe" ? row.width * ln.k : row.width
                            height: row.height
                            clip: true
                            Text {
                                id: row
                                width: plate.parent.width * (Number(cb.page.values.widthPct) || 100) / 100 - cb.fontPx * 1.2
                                wrapMode: Text.Wrap
                                textFormat: Text.PlainText
                                font.pixelSize: cb.fontPx
                                font.family: ln.enter === "type" ? "monospace" : Theme.family
                                color: cb.hint.text
                                style: cb.hint.plate === "#00000000" ? Text.Outline : Text.Normal
                                styleColor: "#0a0102"
                                text: (cb.page.values.showPlatform === false ? "" : "[" + ln.m.p + "] ") + (cb.page.values.highlightRoles !== false && ln.m.r ? ln.m.r + " " : "") + (ln.enter === "type" ? "> " : "") + ln.m.n + "  " + ln.m.t
                            }
                        }
                        Rectangle { // the scan line
                            visible: ln.enter === "scan" && ln.k < 1
                            width: parent.width; height: 2
                            y: parent.height * ln.k
                            color: cb.hint.edge
                        }
                    }
                }
            }
        }
    }

    UCard {
        objectName: "chatlayerCard"
        title: "CHAT LAYER"
        FeatureSwitch {
            box: cl.box; fid: "chat-layer"
            text: "Show live chat on stream as a layer"
            hint: "Messages from YouTube, Twitch and Kick appear in the Chat H and Chat V layers in the style you pick below. Chat is shown as plain text only: no links and no pictures."
        }
        Text {
            objectName: "chatlayerInfo"
            width: parent.width
            wrapMode: Text.Wrap
            text: cl.info
            visible: text !== ""
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }

    UCard {
        objectName: "chatlayerStyleCard"
        title: "STYLE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Pick how chat looks and moves. The boxes show the chat layer on the wide (H) and tall (V) screen with test messages." }
            Row {
                spacing: Theme.sp.l
                Column {
                    spacing: Theme.sp.xs
                    Text { text: "Wide (H)"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.caption }
                    ChatBox { page: cl; canvas: "h"; boxW: 240; boxH: 250 }
                }
                Column {
                    spacing: Theme.sp.xs
                    Text { text: "Tall (V)"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.caption }
                    ChatBox { page: cl; canvas: "v"; boxW: 330; boxH: 250 }
                }
            }
            Flow {
                objectName: "chatlayerStyles"
                width: parent.width
                spacing: Theme.sp.s
                Repeater {
                    model: cl.styles
                    delegate: Rectangle {
                        id: card
                        required property var modelData
                        readonly property bool inUse: cl.values.style === modelData.id
                        objectName: "chatlayerStyle:" + modelData.id
                        width: 230
                        height: col.implicitHeight + Theme.sp.m * 2
                        radius: Theme.radiusMedium
                        color: Theme.c.field
                        border.width: inUse ? 2 : 1
                        border.color: inUse ? Theme.c.accent : Theme.c.border
                        Accessible.role: Accessible.Button
                        Accessible.name: modelData.name + (inUse ? ", in use" : "")
                        Column {
                            id: col
                            x: Theme.sp.m; y: Theme.sp.m
                            width: parent.width - Theme.sp.m * 2
                            spacing: Theme.sp.xs
                            Text { text: card.modelData.name + (card.inUse ? "  (in use)" : ""); color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; font.bold: true; width: parent.width; elide: Text.ElideRight }
                            Text { text: card.modelData.blurb; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.small; width: parent.width; wrapMode: Text.Wrap }
                        }
                        MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; enabled: cl.loaded && !card.inUse; onClicked: cl.save({ style: card.modelData.id }) }
                    }
                }
            }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                UButton { objectName: "chatlayerPlayH"; text: "Play it in the browser (wide)"; enabled: cl.loaded; onClicked: cl.playInBrowser("h") }
                UButton { objectName: "chatlayerPlayV"; text: "Play it in the browser (tall)"; enabled: cl.loaded; onClicked: cl.playInBrowser("v") }
                UButton { objectName: "chatlayerCopy"; text: "Copy the address"; visible: cl.previewUrl !== ""; onClicked: Api.copyText(cl.previewUrl) }
            }
            Quiet { objectName: "chatlayerPreviewInfo"; visible: text !== ""; text: cl.previewInfo }
        }
    }

    UCard {
        objectName: "chatlayerOptionsCard"
        title: "OPTIONS"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Repeater {
                model: cl.loaded ? [cl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: cl.optionControls
                    values: cl.values
                    defaults: cl.view.defaults
                    overridden: cl.view.overridden
                    onChanged: (key, value) => { const p = {}; p[key] = value; cl.save(p) }
                    onReset: cl.reset()
                }
            }
        }
    }

    UCard {
        objectName: "chatlayerScenesCard"
        title: "SCENES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "Tick the scenes that show chat, then click Add. Each gets a Chat H and a Chat V layer at the bottom-left; move or resize them in the Layers panel like any layer. Scenes do not change while live: add them before you go live." }
            Quiet { visible: cl.loaded && !cl.scenes.length; text: "No project is open." }
            Repeater {
                model: cl.scenes
                delegate: UCheckbox {
                    required property var modelData
                    objectName: "chatlayerScene:" + modelData.name
                    text: modelData.name + (modelData.has.H && modelData.has.V ? " (has the chat layer)" : modelData.has.H ? " (has Chat H)" : modelData.has.V ? " (has Chat V)" : "")
                    checked: cl.ticked[modelData.id] === true
                    onClicked: { cl.setTick(modelData.id, checked); checked = Qt.binding(() => cl.ticked[modelData.id] === true) }
                }
            }
            UButton {
                objectName: "chatlayerAdd"
                text: cl.adding ? "Adding..." : "Add the chat layer to the ticked scenes"
                enabled: cl.loaded && !cl.adding && cl.tickedIds().length > 0
                onClicked: cl.addLayers()
            }
            Quiet { objectName: "chatlayerSceneInfo"; visible: text !== ""; text: cl.sceneInfo }
        }
    }

    function probe() {
        return { loaded: loaded, info: info, style: values.style || "", values: values, styles: styles.map(s => s.id),
            scenes: scenes.map(s => ({ name: s.name, ticked: ticked[s.id] === true, has: s.has })), sceneInfo: sceneInfo, previewInfo: previewInfo };
    }
    // settings-chatlayer-style:<id> | -set:<key>:<json> | -reset | -tick:<scene name>:on|off | -add | -play:h|v
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        switch (verb) {
        case "settings-chatlayer-style": save({ style: arg }); return true;
        case "settings-chatlayer-set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } const p = {}; p[arg.slice(0, j)] = v; save(p); return true }
        case "settings-chatlayer-reset": reset(); return true;
        case "settings-chatlayer-tick": { const j = arg.lastIndexOf(":"); const s = scenes.find(x => x.name === arg.slice(0, j)); if (!s) return false; setTick(s.id, arg.slice(j + 1) === "on"); return true }
        case "settings-chatlayer-add": return addLayers();
        case "settings-chatlayer-play": playInBrowser(arg === "v" ? "v" : "h"); return true;
        }
        return false;
    }
}
