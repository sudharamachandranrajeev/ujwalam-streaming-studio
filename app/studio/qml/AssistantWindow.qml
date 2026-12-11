// SPDX-License-Identifier: GPL-3.0-or-later
// D518 Ask AI: a question to the user's own signed-in AI tool (Claude Code first, Codex, Google), the local model when
// none answers. The user ticks what the AI may see, clicks "Check what is sent" to read the exact text (and whether the
// picture goes), then Send. The answer may carry one suggested look change: it shows in plain words with an Apply
// button, which sends it to the Looks route it names (services/assistant/suggest.mjs checked it). The AI never changes,
// starts or posts anything itself. Asking runs in the background and never holds the stream (services/studio-ui/
// assistant-routes.mjs). Its own window (Popup.Window), as the other More windows.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: dlg
    objectName: "assistantDlg"
    required property var store
    property var shotTarget: null            // the studio window's content, grabbed only when the picture is ticked
    popupType: studioHidden ? Popup.Item : Popup.Window
    modal: false
    anchors.centerIn: parent
    implicitWidth: Math.min(720, parent ? parent.width - 40 : 720)
    implicitHeight: Math.min(760, parent ? parent.height - 40 : 760)
    title: "Ask AI"
    closePolicy: Popup.CloseOnEscape

    property var info: null                  // GET ui/api/assistant
    property string provider: ""
    property string sendText: ""             // the exact text the preview returned
    property string previewId: ""            // Send sends the text kept under this id on the server, byte for byte
    property string picture: "none"
    property string note: ""
    property var job: null
    property string applied: ""
    property bool checking: false
    property int gen: 0

    readonly property var choices: {
        const out = [];
        if (info) {
            for (const p of info.providers) if (p.installed) out.push({ value: p.id, text: p.name + (p.restricted === true ? "" : " (not fully tested)"), sees: p.sees });
            out.push({ value: "local", text: info.local.name, sees: info.local.sees });
        }
        return out;
    }
    readonly property string seesText: { for (const c of choices) if (c.value === provider) return c.sees; return "" }
    readonly property bool running: job !== null && job.state === "running"

    function show() {
        gen++;
        note = "Loading..."; sendText = ""; applied = "";
        open();
        const g = gen;
        Api.get("ui/api/assistant", (ok, r, err) => {
            if (g !== gen) return;
            if (!ok) { note = "Ask AI is not available: " + err; return; }
            info = r;
            if (provider === "" || !choices.some(c => c.value === provider)) provider = r["default"];
            providerBox.pick(provider);
            job = r.job;
            note = "";
            if (running) poll.start();
        });
        return true;
    }
    onClosed: { gen++; previewId = ""; Api.post("ui/api/assistant/close", {}, () => {}) } // drops kept previews and any picture

    function body() {
        return { question: question.text, provider: provider, chat: chatText.text,
                 include: { settings: tSettings.checked, state: tState.checked, logs: tLogs.checked, chat: tChat.checked, screenshot: tShot.checked } };
    }
    function resetCheck() { sendText = ""; previewId = ""; picture = "none" }
    // Check what is sent: grab the picture first when ticked (saved in the user's data folder; the server deletes it).
    function check() {
        if (checking || question.text.trim() === "") { if (question.text.trim() === "") note = "Type a question first."; return false }
        checking = true; note = "";
        const g = gen;
        const go = () => Api.post("ui/api/assistant/preview", body(), (ok, r, err) => {
            checking = false;
            if (g !== gen) return;
            if (!ok) { note = (r && r.text) || ("Could not check: " + err); return; }
            sendText = r.text; previewId = r.previewId; picture = r.picture;
        });
        if (tShot.checked && shotTarget && info && info.shotFile) {
            const grabbed = shotTarget.grabToImage((res) => { res.saveToFile(info.shotFile); go() });
            if (!grabbed) go();
        } else go();
        return true;
    }
    function send() {
        if (sendText === "" || previewId === "" || running) return false;
        const g = gen;
        applied = "";
        Api.post("ui/api/assistant/ask", { previewId: previewId }, (ok, r, err) => {
            if (g !== gen) return;
            if (!ok) { note = (r && r.text) || ("Could not ask: " + err); return; }
            job = r.job; sendText = ""; previewId = ""; poll.start();
        });
        return true;
    }
    function stop() { Api.post("ui/api/assistant/cancel", {}, () => refresh()); return running }
    function refresh() {
        const g = gen;
        Api.get("ui/api/assistant/job", (ok, r) => { if (g !== gen || !ok) return; job = r.job; if (!running) poll.stop() });
    }
    function apply() {
        if (!job || !job.suggestion) return false;
        const s = job.suggestion;
        Api.post(String(s.route).replace(/^\//, ""), s.body, (ok, r, err) => {
            applied = ok ? "Applied. It shows the next time the look plays." : "Not applied: " + ((r && r.text) || err);
        });
        return true;
    }
    function usedName(id) { if (id === "local") return "the local model"; for (const c of choices) if (c.value === id) return c.text; return id }

    Timer { id: poll; interval: 1000; repeat: true; onTriggered: dlg.refresh() }

    // ---- probe (tests): assistant-open, assistant-provider:<id>, assistant-q:<enc>, assistant-tick:<part>:<on|off>,
    // assistant-chat:<enc>, assistant-check, assistant-send, assistant-stop, assistant-apply, assistant-close ----
    function probe() {
        return { open: opened, provider: provider, choices: choices.map(c => c.value), sees: seesText, note: note, sendText: sendText, picture: picture,
                 canSend: sendBtn.enabled, state: job ? job.state : "", used: job ? (job.used || "") : "", answer: job ? (job.text || "") : "",
                 error: job ? (job.error || "") : "", suggestion: job && job.suggestion ? job.suggestion.words : "", refused: job ? (job.refused || "") : "",
                 applyShown: applyBtn.visible, applied: applied,
                 ticks: { settings: tSettings.checked, state: tState.checked, logs: tLogs.checked, chat: tChat.checked, screenshot: tShot.checked },
                 tickTexts: [tSettings.text, tState.text, tLogs.text, tChat.text, tShot.text] };
    }
    function probeAction(a) {
        if (a === "assistant-open") return show();
        if (!opened) return false;
        if (a.startsWith("assistant-provider:")) { const v = a.slice(19); if (!choices.some(c => c.value === v)) return false; provider = v; providerBox.pick(v); resetCheck(); return true }
        if (a.startsWith("assistant-q:")) { question.text = decodeURIComponent(a.slice(12)); return true }
        if (a.startsWith("assistant-chat:")) { chatText.text = decodeURIComponent(a.slice(15)); return true }
        if (a.startsWith("assistant-tick:")) {
            const p = a.slice(15).split(":");
            const box = ({ settings: tSettings, state: tState, logs: tLogs, chat: tChat, screenshot: tShot })[p[0]];
            if (!box) return false;
            box.checked = p[1] === "on"; return true;
        }
        if (a === "assistant-check") return check();
        if (a === "assistant-send") return send();
        if (a === "assistant-stop") return stop();
        if (a === "assistant-apply") return apply();
        if (a === "assistant-close") { close(); return true }
        if (a === "assistant-wait") return true // a pause for the answer poll (tests)
        return false;
    }

    background: Rectangle { color: Theme.c.panel; radius: Theme.radiusLarge; border.width: 1; border.color: Theme.c.border }
    header: Text {
        text: dlg.title; padding: 18; bottomPadding: 6
        color: Theme.c.text; font.family: Theme.family; font.pixelSize: 18; font.weight: Font.DemiBold
    }
    contentItem: ScrollView {
        id: scroller
        clip: true
        contentWidth: availableWidth
        Column {
            width: scroller.availableWidth
            spacing: 10
            Text {
                width: parent.width; wrapMode: Text.Wrap
                text: "Ask about settings, looks or anything in the app. The AI only answers: it never changes, starts or posts anything. A suggested look change waits for your Apply click."
                color: Theme.c.muted; font.family: Theme.family; font.pixelSize: 13
            }
            Row {
                spacing: 10
                Text { anchors.verticalCenter: parent.verticalCenter; text: "Ask"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: 14 }
                UCombo {
                    id: providerBox
                    objectName: "assistantProvider"
                    label: "Which AI"
                    width: 300
                    model: dlg.choices.map(c => ({ value: c.value, text: c.text }))
                    onActivated: { dlg.provider = providerBox.value; dlg.resetCheck() }
                }
            }
            Text {
                objectName: "assistantSees"
                width: parent.width; wrapMode: Text.Wrap
                text: dlg.seesText === "" ? "" : "What it sees: " + dlg.seesText
                color: Theme.c.muted; font.family: Theme.family; font.pixelSize: 13
            }
            TextArea {
                id: question
                objectName: "assistantQuestion"
                width: parent.width; height: 90
                placeholderText: "Your question (for example: how do I make the kill effect calmer?)"
                wrapMode: TextArea.Wrap
                color: Theme.c.text; placeholderTextColor: Theme.c.muted
                font.family: Theme.family; font.pixelSize: 14
                Accessible.name: "Question"
                onTextChanged: dlg.resetCheck()
                background: Rectangle { radius: Theme.radiusSmall; color: Theme.c.field; border.width: 1; border.color: question.activeFocus ? Theme.c.accentHi : Theme.c.border }
            }
            Text { text: "Let the AI see (only for this question):"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: 14 }
            UCheckbox { id: tSettings; objectName: "assistantTickSettings"; text: "My settings (keys, tokens and names removed)"; onCheckedChanged: dlg.resetCheck() }
            UCheckbox { id: tState; objectName: "assistantTickState"; text: "What the studio is doing now (numbers only)"; onCheckedChanged: dlg.resetCheck() }
            UCheckbox { id: tLogs; objectName: "assistantTickLogs"; text: "The newest log lines (names and ids removed)"; onCheckedChanged: dlg.resetCheck() }
            UCheckbox { id: tChat; objectName: "assistantTickChat"; text: "Chat text I paste below (goes to the AI you picked, marked as untrusted, names removed)"; onCheckedChanged: dlg.resetCheck() }
            TextArea {
                id: chatText
                objectName: "assistantChat"
                visible: tChat.checked
                width: parent.width; height: visible ? 70 : 0
                placeholderText: "Paste chat lines here"
                wrapMode: TextArea.Wrap
                color: Theme.c.text; placeholderTextColor: Theme.c.muted
                font.family: Theme.family; font.pixelSize: 13
                Accessible.name: "Chat text"
                onTextChanged: dlg.resetCheck()
                background: Rectangle { radius: Theme.radiusSmall; color: Theme.c.field; border.width: 1; border.color: Theme.c.border }
            }
            UCheckbox { id: tShot; objectName: "assistantTickShot"; text: "A picture of the studio window"; onCheckedChanged: dlg.resetCheck() }
            Row {
                spacing: 10
                UButton { objectName: "assistantCheck"; text: "Check what is sent"; enabled: !dlg.checking && !dlg.running; onClicked: dlg.check() }
                UButton { id: sendBtn; objectName: "assistantSend"; text: "Send"; kind: "primary"; enabled: dlg.sendText !== "" && !dlg.running; onClicked: dlg.send() }
                UButton { objectName: "assistantStop"; text: "Stop"; visible: dlg.running; onClicked: dlg.stop() }
            }
            Text {
                objectName: "assistantNote"
                visible: text !== ""
                width: parent.width; wrapMode: Text.Wrap
                text: dlg.note
                color: Theme.c.text; font.family: Theme.family; font.pixelSize: 13
            }
            Column {
                width: parent.width; spacing: 4
                visible: dlg.sendText !== ""
                Text {
                    width: parent.width; wrapMode: Text.Wrap
                    text: "This exact text goes to " + dlg.usedName(dlg.provider) + "." + (dlg.picture === "sent" ? " The studio picture goes with it." : dlg.picture === "not-sent" ? " This AI cannot take the picture, so it is not sent." : "")
                    color: Theme.c.text; font.family: Theme.family; font.pixelSize: 13
                }
                Rectangle {
                    width: parent.width; height: 160
                    radius: Theme.radiusSmall; color: Theme.c.field; border.width: 1; border.color: Theme.c.border
                    ScrollView {
                        anchors.fill: parent; anchors.margins: 6
                        TextArea { objectName: "assistantSendText"; readOnly: true; text: dlg.sendText; wrapMode: TextArea.Wrap; color: Theme.c.text; font.family: Theme.family; font.pixelSize: 12 }
                    }
                }
            }
            Text {
                visible: dlg.job !== null
                width: parent.width; wrapMode: Text.Wrap
                text: !dlg.job ? "" : dlg.job.state === "running" ? "Waiting for the answer... (the stream is not affected)"
                    : dlg.job.state === "done" ? "Answer from " + dlg.usedName(dlg.job.used) + (dlg.job.note ? ". " + dlg.job.note : "")
                    : (dlg.job.error || "")
                color: Theme.c.muted; font.family: Theme.family; font.pixelSize: 13
            }
            TextArea {
                objectName: "assistantAnswer"
                visible: dlg.job !== null && dlg.job.state === "done"
                width: parent.width
                readOnly: true; wrapMode: TextArea.Wrap
                text: dlg.job && dlg.job.text ? dlg.job.text : ""
                color: Theme.c.text; font.family: Theme.family; font.pixelSize: 14
                background: Rectangle { radius: Theme.radiusSmall; color: Theme.c.field }
            }
            Text {
                visible: text !== ""
                width: parent.width; wrapMode: Text.Wrap
                text: dlg.job && dlg.job.refused ? dlg.job.refused : ""
                color: Theme.c.muted; font.family: Theme.family; font.pixelSize: 13
            }
            Rectangle {
                visible: dlg.job !== null && !!dlg.job.suggestion
                width: parent.width; height: sugCol.implicitHeight + 20
                radius: Theme.radiusMedium; color: Theme.c.field; border.width: 1; border.color: Theme.c.accent
                Column {
                    id: sugCol
                    anchors { left: parent.left; right: parent.right; top: parent.top; margins: 10 }
                    spacing: 6
                    Text { width: parent.width; wrapMode: Text.Wrap; text: "Suggested change: " + (dlg.job && dlg.job.suggestion ? dlg.job.suggestion.title : ""); color: Theme.c.text; font.family: Theme.family; font.pixelSize: 14; font.weight: Font.DemiBold }
                    Text { width: parent.width; wrapMode: Text.Wrap; text: dlg.job && dlg.job.suggestion ? dlg.job.suggestion.words + (dlg.job.suggestion.why ? " " + dlg.job.suggestion.why : "") : ""; color: Theme.c.text; font.family: Theme.family; font.pixelSize: 13 }
                    Row {
                        spacing: 10
                        UButton { id: applyBtn; objectName: "assistantApply"; text: "Apply"; kind: "primary"; visible: dlg.job !== null && !!dlg.job.suggestion; onClicked: dlg.apply() }
                        Text { anchors.verticalCenter: parent.verticalCenter; text: dlg.applied; color: Theme.c.text; font.family: Theme.family; font.pixelSize: 13 }
                    }
                }
            }
        }
    }
    footer: Item {
        implicitHeight: 56
        UButton { objectName: "assistantClose"; anchors { right: parent.right; rightMargin: 18; verticalCenter: parent.verticalCenter }
                  text: "Close"; onClicked: dlg.close() }
    }
}
