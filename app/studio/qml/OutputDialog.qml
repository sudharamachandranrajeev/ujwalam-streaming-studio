// SPDX-License-Identifier: GPL-3.0-or-later
// Add / Edit output (the widget's OutputDialog, D327/D377): platform, name, canvas and, for a main-canvas output, its own
// bitrate. Bitrate and Resolution show what the output really sends: its own values when "Its own bitrate" is on, else the
// canvas encoder it shares (greyed out) with a line that says so. OK hands the output to the Stream page (draft); Save in
// Settings writes it.
// D453 (release 1.0 phase 3): Facebook and Instagram are set up here. Facebook: "Connect with Facebook" (the Meta sign-in
// of Settings > Posting & growth) and a Page picker; the live video is made at each Go live, no key. Instagram: "Stream
// URL" and "Stream key" (both hidden like passwords: the studio may be on the stream), "Open Instagram Live" and "Save"
// (stored in Windows Credential Manager at once; OK also saves what is typed). Neither has a bitrate of its own.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: od
    objectName: "outputBox"
    required property var stream          // SettingsStream
    // Hidden test mode (never on screen): drawn inside the never-shown window, not as a window of its own.
    popupType: studioHidden ? Popup.Item : Popup.Window
    modal: true
    anchors.centerIn: parent
    implicitWidth: 540
    title: adding ? "Add output" : "Edit output"
    closePolicy: Popup.CloseOnEscape

    property bool adding: true
    property int index: -1
    property var out: ({})
    property var conn: ({ on: false })
    property bool multi: false
    property var shared: ({})             // the canvas encoders this output uses unless it has its own: {kbps, pkbps, output}
    property string platformId: ""
    property string canvasId: "H"
    property string nameText: ""
    property bool own: false
    property int mineKbps: 0
    property string mineRes: ""
    // D453: Facebook / Instagram set-up (status from GET ui/api/golive/extras; nothing secret ever comes back)
    property var fb: ({})
    property var ig: ({})
    property var fbPages: []
    property string igUrl: ""
    property string igKey: ""
    property string extraMsg: ""
    property bool fbConnecting: false
    property bool igSaving: false
    onClosed: { igUrlField.clear(); igKeyField.clear(); igUrl = ""; igKey = "" } // nothing typed stays after the window closes

    readonly property var options: stream.options
    readonly property var platforms: options.platforms || []
    readonly property var platform: platforms.find(p => p.id === platformId) || ({})
    readonly property bool h: canvasId === "H"
    readonly property bool mine: h && own
    readonly property int sharedKbps: (h ? shared.kbps : shared.pkbps) || 0
    readonly property bool connectOn: conn.on === true
    readonly property bool hasRow: !!conn.row && Object.keys(conn.row).length > 0
    readonly property var kb: stream.kb
    readonly property bool isFb: platformId === "facebook"
    readonly property bool isIg: platformId === "instagram"
    readonly property bool addon: platform.sharedStream === true // Facebook / Instagram: no bitrate of its own
    // A platform that takes one output (Facebook, Instagram) is not offered again once the list has it.
    readonly property var platformModel: platforms.filter(p => !adding || p.single !== true || !(stream.setup.outputs || []).some(o => o.platform === p.id))
        .map(p => ({ value: p.id, text: p.label }))
    readonly property var canvasModel: (platform.canvases || []).map(c => ({ value: c,
        text: c === "V" ? "Portrait canvas (9:16)" + (multi ? "" : ", needs Main + portrait") : "Main canvas (16:9)" }))
    readonly property var resModel: stream.resModel
    readonly property string bitrateNote: mine ? "This output gets its own encoder at this bitrate (one more encoder session while live)."
        : h ? "Sends the main canvas stream: " + sharedKbps + " kbps, set under VIDEO (Main canvas bitrate). Tick \"Its own bitrate\" to give this output a different one."
        : "Sends the portrait canvas stream: " + sharedKbps + " kbps, set under VIDEO (Portrait canvas bitrate)."
    readonly property string connectLabel: box().flagLabel("platform-connect")
    readonly property string connectTip: !connectOn ? "Switch on " + connectLabel + " (Settings > Connections) to sign in or paste the stream key from Ujwalam."
        : !hasRow ? "Save this output first (click OK, then Save in Settings), then open it again to connect it."
        : "Sign in to the platform, or paste the stream key, for this output."
    readonly property string connectStatus: !connectOn
        ? "Sign-in and connection status need " + connectLabel + " (Settings > Connections). The stream key is kept in Windows Credential Manager under the name shown below."
        : !hasRow ? "Not connected. Save this output first (click OK, then Save in Settings), then open it again to connect it."
        : stream.stateText(conn.row)

    component Words: Text {
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.body
    }
    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    function box() { return stream.box }

    function ask(i, c) {
        const outs = stream.setup.outputs || [];
        index = i;
        adding = i < 0;
        out = adding ? {} : outs[i];
        conn = c;
        multi = stream.multi;
        const v = stream.video;
        shared = { kbps: v.bitrateKbps, pkbps: v.portraitBitrateKbps, output: v.output };
        const ov = out.video || {};
        own = Object.keys(ov).length > 0;
        // Its own values when it has them; otherwise the shared ones are where ticking the box starts (never a made-up
        // default: the box once showed 6000 for an output that streams at the main canvas bitrate).
        mineKbps = typeof ov.bitrateKbps === "number" ? ov.bitrateKbps : (typeof shared.kbps === "number" ? shared.kbps : 6000);
        mineRes = ov.output || shared.output || "1080p";
        platformId = out.platform || (platforms.length ? platforms[0].id : "");
        canvasId = out.canvas || "H";
        fixCanvas();
        nameText = out.name !== undefined && out.name !== "" ? out.name : (platform.label || "");
        fbPages = []; igUrlField.clear(); igKeyField.clear(); igUrl = ""; igKey = ""; extraMsg = ""; fbConnecting = false; igSaving = false;
        if (platformModel.length && !platformModel.some(m => m.value === platformId)) setPlatform(platformModel[0].value);
        loadExtras();
        open();
    }

    function fixCanvas() {
        const list = platform.canvases || [];
        if (!list.includes(canvasId)) canvasId = list.length ? list[0] : "H";
    }
    function setPlatform(id) {
        platformId = id;
        fixCanvas();
        nameText = platform.label || ""; // only a new output can change its platform: the name follows it
        if (addon) own = false;
        extraMsg = "";
        loadExtras();
    }
    function choosePlatform(id) {
        if (!visible || !adding || !platformModel.some(m => m.value === id)) return false;
        setPlatform(id);
        return true;
    }

    // ---- D453: Facebook and Instagram ----
    function extrasText(b, err) { return b && typeof b.text === "string" && b.text !== "" ? b.text : "That did not work (" + String(err || "error") + ")." }
    function loadExtras() {
        Api.get("ui/api/golive/extras?for=" + (isFb ? "facebook" : isIg ? "instagram" : ""), (ok, b) => { if (ok && b && typeof b === "object") { fb = b.facebook || {}; ig = b.instagram || {} } });
    }
    function fbConnect() {
        if (!visible || !isFb) return false;
        extraMsg = "";
        Api.post("ui/api/posts/instagram/connect", {}, (ok, b, err) => {
            if (!ok) { extraMsg = extrasText(b, err); return }
            if (b && b.hasApp === false) { extraMsg = "Save the App ID and App Secret in Settings > Posting & growth > Instagram first, then click Connect with Facebook."; return }
            fbConnecting = true;
            extraMsg = "Finish the sign-in in your browser. Tick your Page and allow everything Facebook asks for.";
        });
        return true;
    }
    function fbPoll() {
        Api.get("ui/api/posts/instagram", (ok, b) => {
            if (!ok || !b || b.connecting === true) return;
            fbConnecting = false;
            extraMsg = typeof b.lastError === "string" && b.lastError !== "" ? b.lastError : "";
            loadExtras();
        });
    }
    function fbLoadPages() {
        if (!visible || !isFb) return false;
        Api.get("ui/api/golive/facebook/pages", (ok, b, err) => {
            if (ok && b && Array.isArray(b.pages)) { fbPages = b.pages; extraMsg = b.pages.length ? "" : "Facebook shared no Page with Ujwalam. Click Connect with Facebook and tick your Page." }
            else extraMsg = extrasText(b, err);
        });
        return true;
    }
    function fbPick(id) {
        if (!visible || !fbPages.some(p => String(p.id) === String(id) && p.canLive === true)) return false;
        Api.post("ui/api/golive/facebook/page", { pageId: String(id) }, (ok, b, err) => { if (ok) { fbPages = []; extraMsg = ""; loadExtras() } else extraMsg = extrasText(b, err) });
        return true;
    }
    function igOpen() {
        if (!visible || !isIg) return false;
        Api.post("ui/api/golive/instagram/open", {}, (ok, b, err) => {
            if (!ok) extraMsg = extrasText(b, err);
            else if (b && b.opened === false) extraMsg = "Open instagram.com in your browser, then click + (Create) and Live.";
            else extraMsg = "On instagram.com click + (Create), then Live. Copy the stream URL and the stream key into the two boxes here.";
        });
        return true;
    }
    function igType(which, t) {
        if (!visible || !isIg) return false;
        if (which === "url") igUrlField.text = t; else igKeyField.text = t;
        return true;
    }
    // The boxes are emptied before the request leaves; the server never sends the URL or the key back.
    function igSave() {
        if (!visible || !isIg || igUrl.trim() === "") return false;
        const body = { server: igUrl.trim(), key: igKey.trim() };
        igUrlField.clear(); igKeyField.clear(); igUrl = ""; igKey = "";
        igSaving = true;
        Api.post("ui/api/golive/instagram/paste", body, (ok, b, err) => {
            igSaving = false;
            if (ok && b) { ig = b.instagram || ig; extraMsg = "" } else extraMsg = extrasText(b, err);
        });
        return true;
    }

    // The output as the setup holds it; id stays for an edit, a new one gets one from the page.
    function value() {
        const o = Object.assign({}, out);
        o.platform = platformId;
        const nm = nameText.trim();
        o.name = nm === "" ? (platform.label || platformId) : nm.slice(0, 60);
        o.canvas = canvasId;
        if (o.enabled === undefined) o.enabled = true;
        if (own && canvasId === "H" && !addon) o.video = { output: mineRes, bitrateKbps: mineKbps };
        else delete o.video;
        return o;
    }
    function commit() {
        const o = value();
        if (isIg && igUrl.trim() !== "") igSave(); // typed but not saved yet: OK saves it too
        close();
        stream.applyOutput(index, o);
    }

    // Connect: the sign-in flow is in Settings > Connections, showing only this output.
    function connectClick() {
        if (!visible || !connectButton.enabled) return false;
        close();
        box().connectOutput(out.id || "");
        return true;
    }
    function setOwn(on) {
        if (!visible || !ownSwitch.enabled) return false;
        own = on;
        return true;
    }
    function probe() {
        if (!visible) return {};
        return {
            connectButton: { enabled: connectButton.enabled, tooltip: connectButton.tip, status: connectStatusText.text },
            outputBitrate: { kbps: bitrate.value, enabled: bitrate.enabled, own: ownSwitch.checked, note: bitrateNoteText.text },
            outputEditor: { platform: platformId, platforms: platformModel.map(m => m.value), canvas: canvasId, message: extraMsg,
                facebook: isFb ? { status: fbStatus.text, connectShown: fbConnectButton.visible, pagesShown: fbPagesButton.visible,
                    pages: fbPages.map(p => ({ id: String(p.id), name: String(p.name || ""), canLive: p.canLive === true })), connecting: fbConnecting } : null,
                instagram: isIg ? { status: igStatus.text, urlHidden: igUrlField.echoMode === TextInput.Password, keyHidden: igKeyField.echoMode === TextInput.Password,
                    urlEmpty: igUrlField.text.length === 0, keyEmpty: igKeyField.text.length === 0, saveEnabled: igSaveButton.enabled, ready: ig.ready === true } : null }
        };
    }

    background: Rectangle {
        color: Theme.c.panel
        radius: Theme.radiusLarge
        border.width: 1
        border.color: Theme.c.border
    }
    header: Text {
        text: od.title
        padding: Theme.sp.l
        bottomPadding: Theme.sp.s
        color: Theme.c.text
        font.family: Theme.ty.displayFamily
        font.pixelSize: Theme.ty.subtitle
        font.weight: Font.DemiBold
    }
    contentItem: Column {
        spacing: Theme.sp.s
        Words { text: "Platform" }
        UCombo {
            objectName: "outputPlatform"
            width: parent.width
            label: "Platform"
            enabled: od.adding // the output's id and its stored key follow the platform: a new output for another one
            model: od.platformModel
            currentIndex: Math.max(0, od.platformModel.findIndex(m => m.value === od.platformId))
            onChose: (v) => od.setPlatform(v)
        }
        Words { text: "Name" }
        UField {
            objectName: "outputName"
            width: parent.width
            label: "Name"
            maximumLength: 60
            text: od.nameText
            onTextEdited: od.nameText = text
        }
        Words { visible: !od.addon; text: "Canvas" }
        UCombo {
            objectName: "outputCanvas"
            visible: !od.addon
            width: parent.width
            label: "Canvas"
            model: od.canvasModel
            currentIndex: Math.max(0, od.canvasModel.findIndex(m => m.value === od.canvasId))
            onChose: (v) => od.canvasId = v
        }
        USwitch {
            id: ownSwitch
            objectName: "outputOwnBitrate"
            width: parent.width
            text: "Its own bitrate (an extra encoder, from the main canvas)"
            visible: !od.addon
            enabled: od.h
            checked: od.own
            onToggled: od.own = checked
        }
        Words { visible: od.h && !od.addon; text: "Resolution" }
        UCombo {
            objectName: "outputResolution"
            visible: od.h && !od.addon // the portrait canvas has its own size; this list holds the main canvas sizes
            width: parent.width
            label: "Resolution"
            enabled: od.mine
            model: od.resModel
            currentIndex: Math.max(0, od.resModel.findIndex(m => m.value === (od.mine ? od.mineRes : (od.shared.output || od.mineRes))))
            onChose: (v) => { if (od.mine) od.mineRes = v }
        }
        Words { visible: !od.addon; text: "Bitrate" }
        USpin {
            id: bitrate
            objectName: "outputBitrate"
            visible: !od.addon
            label: "Bitrate"
            suffix: " kbps"
            enabled: od.mine
            from: od.kb.min
            to: od.kb.max
            stepSize: od.kb.step
            value: od.mine ? od.mineKbps : od.sharedKbps
            onValueModified: { if (od.mine) od.mineKbps = value }
        }
        Quiet { id: bitrateNoteText; objectName: "outputBitrateNote"; visible: !od.addon; text: od.bitrateNote }

        // ---- D453: Facebook ----
        Quiet {
            objectName: "outputSharedNote"
            visible: od.addon
            text: od.isFb ? ((od.stream.setup.outputs || []).some(o => o.platform === "twitch" || o.platform === "kick")
                    ? "Sends the landscape stream that Twitch and Kick use." : "Adds one more video encode (no Twitch or Kick output to share).")
                    + " There is no key to paste: Ujwalam makes the live video on your Page at each Go live."
                : "Sends the portrait canvas. Instagram gives a new stream URL and key for every live, so paste them here before each stream."
        }
        Column {
            objectName: "outputFacebook"
            visible: od.isFb
            width: parent.width
            spacing: Theme.sp.s
            Words { text: "FACEBOOK"; font.pixelSize: Theme.ty.caption; font.weight: Font.Bold; font.letterSpacing: 1; color: Theme.c.muted; topPadding: Theme.sp.s }
            Quiet { id: fbStatus; objectName: "outputFacebookStatus"; text: String(od.fb.text || "Checking Facebook...") }
            Flow {
                width: parent.width
                spacing: Theme.sp.s
                UButton {
                    id: fbConnectButton
                    objectName: "outputFacebookConnect"
                    visible: od.fb.connected !== true || od.fb.scopesOk === false
                    enabled: !od.fbConnecting
                    text: "Connect with Facebook"
                    kind: "primary"
                    onClicked: od.fbConnect()
                }
                UButton {
                    id: fbPagesButton
                    objectName: "outputFacebookPages"
                    visible: od.fb.connected === true && od.fb.scopesOk !== false
                    text: od.fb.page ? "Change Page" : "Pick your Page"
                    onClicked: od.fbLoadPages()
                }
            }
            Repeater {
                model: od.fbPages
                delegate: UButton {
                    required property var modelData
                    objectName: "outputFacebookPage:" + modelData.id
                    width: parent ? parent.width : 0
                    enabled: modelData.canLive === true
                    text: String(modelData.name || "").replace(/</g, "‹") + (modelData.canLive === true ? "" : " (you cannot post on this Page)")
                    onClicked: od.fbPick(modelData.id)
                }
            }
        }
        Timer { interval: 2000; repeat: true; running: od.fbConnecting && od.visible; onTriggered: od.fbPoll() }

        // ---- D453: Instagram ----
        Column {
            objectName: "outputInstagram"
            visible: od.isIg
            width: parent.width
            spacing: Theme.sp.s
            Words { text: "INSTAGRAM"; font.pixelSize: Theme.ty.caption; font.weight: Font.Bold; font.letterSpacing: 1; color: Theme.c.muted; topPadding: Theme.sp.s }
            Quiet { id: igStatus; objectName: "outputInstagramStatus"; text: String(od.ig.text || "") }
            UButton { objectName: "outputInstagramOpen"; text: "Open Instagram Live"; onClicked: od.igOpen() }
            Words { text: "Stream URL" }
            Item {
                objectName: "outputInstagramUrlBox" // the field itself is not named: the probe tree never lists its text
                width: parent.width
                height: 36
                UField {
                    id: igUrlField
                    anchors.fill: parent
                    label: "Stream URL"
                    echoMode: TextInput.Password // hidden: the studio window may be on the stream
                    inputMethodHints: Qt.ImhHiddenText | Qt.ImhSensitiveData | Qt.ImhNoPredictiveText | Qt.ImhNoAutoUppercase
                    placeholderText: "rtmps://... (the whole URL with the key on its end also works)"
                    onTextChanged: od.igUrl = text
                }
            }
            Words { text: "Stream key" }
            Item {
                objectName: "outputInstagramKeyBox"
                width: parent.width
                height: 36
                UField {
                    id: igKeyField
                    anchors.fill: parent
                    label: "Stream key"
                    echoMode: TextInput.Password
                    inputMethodHints: Qt.ImhHiddenText | Qt.ImhSensitiveData | Qt.ImhNoPredictiveText | Qt.ImhNoAutoUppercase
                    placeholderText: "Paste the stream key"
                    onTextChanged: od.igKey = text
                }
            }
            UButton {
                id: igSaveButton
                objectName: "outputInstagramSave"
                text: "Save"
                kind: "primary"
                enabled: od.igUrl.trim() !== "" && !od.igSaving
                onClicked: od.igSave()
            }
        }
        Text {
            objectName: "outputExtraMessage"
            visible: od.extraMsg !== ""
            width: parent.width
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            text: od.extraMsg
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }

        Words { visible: !od.addon; text: "ACCOUNT" ; font.pixelSize: Theme.ty.caption; font.weight: Font.Bold; font.letterSpacing: 1; color: Theme.c.muted; topPadding: Theme.sp.s }
        Row {
            visible: !od.addon
            width: parent.width
            spacing: Theme.sp.m
            UButton {
                id: connectButton
                objectName: "outputConnect"
                anchors.verticalCenter: parent.verticalCenter
                text: "Connect"
                enabled: od.connectOn && od.hasRow
                tip: od.connectTip
                onClicked: od.connectClick()
            }
            Quiet {
                id: connectStatusText
                objectName: "outputConnectStatus"
                width: parent.width - connectButton.width - parent.spacing
                anchors.verticalCenter: parent.verticalCenter
                text: od.connectStatus
            }
        }
        Quiet { visible: !od.addon; text: "Key name: Ujwalam/stream/" + (od.out.id !== undefined ? od.out.id : "(new)") }
    }
    footer: Item {
        implicitHeight: 64
        Row {
            anchors { right: parent.right; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.m
            UButton { objectName: "outputCancel"; text: "Cancel"; onClicked: od.close() }
            UButton { objectName: "outputOk"; text: "OK"; kind: "primary"; onClicked: od.commit() }
        }
    }
}
