// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Chat & bots (the widget's streampages::IntegrationsPage, flag integrations; plan Q3 slice 5): the ports of
// Streamer.bot and Speaker.bot with a Test button each, and Allow remote connections with its network address and a
// pairing code for the clipboard. It loads ui/api/integrations when Settings opens (flag on); Save sends the value only when
// something changed (the server checks every value again). The ports and the remote choice apply at the next start.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: ch
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    // ---- state ----
    property bool loaded: false
    property bool started: false          // the load is on its way or done (Settings starts it as soon as the flags are known)
    property int gen: 0                   // a newer load or reset drops older answers
    property var orig: ({})               // the value as loaded: what Save compares with and builds on
    property bool existed: false
    property int sbPort: 0
    property int spPort: 0
    property bool remote: false
    property string address: ""           // "" = automatic
    property var lan: []
    property bool running: false
    property string sbStatus: "Not tested"
    property string spStatus: "Not tested"
    property string info: ""

    // ---- Spoken chat (D450): not behind the integrations flag; each change is sent on the click (applies while live) ----
    property bool spLoaded: false
    property int spGen: 0
    property bool spOn: false
    property bool spMuted: false
    property bool spNameSays: false
    property string spVoice: ""
    property string spWords: ""            // the word list as typed: comma separated
    property var spStrip: null             // true | false | null (no project)
    property string spInfo: ""
    property string spStatusLine: ""       // the event core's status (R1 phase 5): "Spoken chat: listening on ...", "Speaker.bot not reachable"

    // ---- Camera pops (D487): the switches are features (Save applies them, also while live); the camera layer and
    // "Set from my voice" act on their own click ----
    property bool cpLoaded: false
    property int cpGen: 0
    property var cpChoices: []             // [{id, name, scene}] capture and duplicate layers of the project
    property string cpChosen: ""           // "" = the scene's own camera layer
    property int cpLayers: 0               // how many layers the pop moves now
    property string cpFrom: "none"         // choice | preset | none
    property var cpLevel: null             // the saved voice level, or null
    property var cpDefault: null
    property int cpSampleMs: 10000
    property bool cpListening: false
    property string cpInfo: ""

    function loadCamPop() {
        const g = ++cpGen;
        Api.get("ui/api/campop", (ok, b, err) => {
            if (g !== cpGen) return;
            if (!ok) { cpInfo = "Camera pops not available: " + err; return }
            cpChoices = Array.isArray(b.choices) ? b.choices : [];
            cpChosen = Array.isArray(b.chosen) && b.chosen.length ? String(b.chosen[0]) : "";
            cpLayers = Array.isArray(b.layers) ? b.layers.length : 0;
            cpFrom = typeof b.from === "string" ? b.from : "none";
            cpLevel = typeof b.spikeLevel === "number" ? b.spikeLevel : null;
            cpDefault = typeof b.defaultSpikeLevel === "number" ? b.defaultSpikeLevel : null;
            cpSampleMs = typeof b.sampleMs === "number" ? b.sampleMs : 10000;
            cpListening = b.calibrating === true;
            cpInfo = typeof b.error === "string" && b.error !== "" ? "The studio did not take the camera pop settings: " + b.error : "";
            cpLoaded = true;
        });
    }
    function setCamLayer(id) {
        if (!cpLoaded) return false;
        const g = cpGen;
        Api.post("ui/api/campop/layer", { layer: id === "" ? null : id }, (ok, b, err) => {
            if (g !== cpGen) return;
            if (!ok) { cpInfo = "Camera layer not saved: " + err; return }
            cpInfo = "";
            loadCamPop();
        });
        return true;
    }
    function setFromVoice() {
        if (!cpLoaded || cpListening) return false;
        cpListening = true;
        cpInfo = "Listening for " + Math.round(cpSampleMs / 1000) + " seconds: talk the way you normally do on stream.";
        const g = cpGen;
        Api.post("ui/api/campop/voice", {}, (ok, b, err) => {
            if (g !== cpGen) return;
            cpListening = false;
            if (ok) { cpLevel = b.spikeLevel; cpInfo = "Saved. Talking at about this level now pops the camera."; return }
            const e = b && b.error;
            cpInfo = e === "too-quiet" ? "Your mic was too quiet. Check the Mic in the mixer, then try again while talking."
                : e === "too-few-samples" || e === "no-mic-feed" ? "The studio did not hear the Mic. Check that the Mic is in the mixer and not muted, then try again."
                : e === "busy" ? "Already listening." : "Not set: " + (e || err);
        }, cpSampleMs + 15000);
        return true;
    }

    function loadSpoken() {
        const g = ++spGen;
        Api.get("ui/api/spoken-chat", (ok, b, err) => {
            if (g !== spGen) return;
            if (!ok) { spInfo = "Spoken chat not available: " + err; return }
            const v = b.value || ({});
            spOn = v.enabled === true;
            spMuted = v.muted === true;
            spNameSays = v.nameSays === true;
            spVoice = typeof v.voice === "string" ? v.voice : "";
            spWords = Array.isArray(v.words) ? v.words.join(", ") : "";
            spStrip = b.strip === true ? true : b.strip === false ? false : null;
            spInfo = b.corrupt === true ? "The saved spoken chat file could not be read; the defaults are used." : "";
            spStatusLine = (b.status && typeof b.status.line === "string") ? b.status.line : "";
            spLoaded = true;
        });
    }
    function sendSpoken(value, done) {
        if (!spLoaded) return false;
        const g = spGen;
        Api.post("ui/api/spoken-chat", { value: value }, (ok, b, err) => {
            if (g !== spGen) return;
            if (!ok) { spInfo = "Not saved: " + (problemsText(b && b.problems) || err); loadSpoken(); return }
            if (b.strip === "added") { spStrip = true; spInfo = "The Spoken chat strip was added to the mixer." }
            else if (b.strip === "there") spStrip = true;
            else if (b.strip === "not-added") spInfo = "Start Speaker.bot, then click Add Spoken chat strip so viewers hear it.";
            if (done) done(b);
        });
        return true;
    }
    function setSpokenOn(on) { if (!spLoaded) return false; spOn = on; if (on) spInfo = ""; return sendSpoken({ enabled: on }) }
    function setNameSays(on) { if (!spLoaded) return false; spNameSays = on; return sendSpoken({ nameSays: on }) }
    function setVoice(v) { if (!spLoaded) return false; spVoice = String(v).trim(); return sendSpoken({ voice: spVoice }) }
    function setWords(txt) {
        if (!spLoaded) return false;
        const list = String(txt).split(",").map(s => s.trim()).filter(s => s !== "");
        spWords = list.join(", ");
        return sendSpoken({ words: list });
    }
    function setSpeechMuted(on) {
        if (!spLoaded) return false;
        spMuted = on;
        Api.post("ui/api/spoken-chat/mute", { on: on }, (ok, b, err) => { if (!ok) { spInfo = "Mute speech not done: " + err; loadSpoken() } });
        return true;
    }
    function skipSpeech() {
        if (!spLoaded) return false;
        Api.post("ui/api/spoken-chat/skip", {}, (ok, b, err) => { if (!ok) spInfo = "Skip not done: " + err });
        return true;
    }
    // Test spoken chat (R1 phase 5): one click, Speaker.bot says a fixed test sentence (works while spoken chat is off)
    function testSpeech() {
        if (!spLoaded) return false;
        spInfo = "Test sentence sent to Speaker.bot. If you hear nothing, check the status line above.";
        Api.post("ui/api/spoken-chat/test", {}, (ok, b, err) => { if (!ok) spInfo = "Test not done: " + err });
        Qt.callLater(ch.refreshStatus);   // not restart(): that would break the running binding (review 2026-11-29)
        return true;
    }
    function refreshStatus() {
        const g = spGen;
        Api.get("ui/api/spoken-chat", (ok, b) => { if (ok && g === spGen && b.status && typeof b.status.line === "string") spStatusLine = b.status.line });
    }
    Timer { id: statusRefresh; interval: 3000; repeat: true; running: ch.visible && ch.spLoaded; onTriggered: ch.refreshStatus() }
    function addStrip() {
        if (!spLoaded) return false;
        const g = spGen;
        Api.post("ui/api/spoken-chat/strip", {}, (ok, b, err) => {
            if (g !== spGen) return;
            if (!ok) { spInfo = (b && b.text) ? b.text : "Strip not added: " + err; return }
            spStrip = true;
            spInfo = b.existed === true ? "The Spoken chat strip is in the mixer already." : "The Spoken chat strip was added to the mixer.";
        });
        return true;
    }
    readonly property bool active: box.ready && box.flagOn("integrations")
    readonly property var addrModel: {
        const m = [{ value: "", text: "Automatic (first home network address)" }];
        for (const a of lan) m.push({ value: a, text: a });
        if (address !== "" && !lan.includes(address)) m.push({ value: address, text: address }); // a saved address this PC no longer has
        return m;
    }
    readonly property bool dirty: {
        if (!loaded) return false;
        const b = orig.bots || ({}), r = orig.remote || ({});
        const port = (id) => ((b[id] || ({})).port);
        const oa = typeof r.address === "string" && r.address !== "" ? r.address : "";
        return sbPort !== port("streamerbot") || spPort !== port("speakerbot") || remote !== (r.enabled === true) || address !== oa;
    }

    onActiveChanged: { if (!active) reset(); else if (!started) load() }

    function problemsText(arr) { return (arr || []).map(p => p.text).join("; ") }
    function clampPort(n) { return Math.max(1024, Math.min(65535, typeof n === "number" && !isNaN(n) ? Math.round(n) : 1024)) }

    function reset() {
        gen++;
        started = false;
        loaded = false;
        orig = ({});
        existed = false;
        sbPort = 0;
        spPort = 0;
        remote = false;
        address = "";
        lan = [];
        running = false;
        sbStatus = "Not tested";
        spStatus = "Not tested";
        info = "";
    }

    function load() {
        const g = ++gen;
        started = true;
        Api.get("ui/api/integrations", (ok, b, err) => {
            if (g !== gen) return; // closed, or opened again, before the answer came
            if (!ok) { info = "Integrations not available: " + err; return }
            const val = b.value || ({}), bots = val.bots || ({}), rem = val.remote || ({}), run = b.remote || ({});
            orig = JSON.parse(JSON.stringify(val));
            existed = b.exists === true;
            sbPort = clampPort((bots.streamerbot || ({})).port);
            spPort = clampPort((bots.speakerbot || ({})).port);
            lan = Array.isArray(run.lan) ? run.lan.map(String) : [];
            remote = rem.enabled === true;
            address = typeof rem.address === "string" ? rem.address : "";
            running = run.running === true;
            info = running ? "Listening on " + run.address + ":" + run.port + " (home network only)."
                : lan.length === 0 ? "Not running. No home network address found on this PC." : "Not running.";
            if (b.corrupt === true) info = "The saved integrations file could not be read; defaults are shown (remote connections off).";
            loaded = true;
        });
    }

    // ---- changes ----
    function setPort(id, n) {
        if (!loaded) return false;
        if (id === "streamerbot") sbPort = clampPort(n); else spPort = clampPort(n);
        return true;
    }
    function setRemote(on) {
        if (!loaded) return false;
        remote = on;
        return true;
    }

    function test(bot) {
        if (!loaded) return false;
        const g = gen, sb = bot === "streamerbot", port = sb ? sbPort : spPort;
        const say = (t) => { if (sb) sbStatus = t; else spStatus = t };
        say("Testing...");
        Api.post("ui/api/integrations/test", { bot: bot, port: port }, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) return say("Test failed: " + err);
            say(b.answered === true ? "Connected (127.0.0.1:" + port + " answers)"
                : "Not reachable on 127.0.0.1:" + port + ". Is it running, with its WebSocket server on?");
        });
        return true;
    }

    // What Save sends: nothing when nothing changed. The page goes with the Settings window right after Save, so the
    // answer only needs the store.
    function save() {
        if (!dirty) return;
        const val = JSON.parse(JSON.stringify(orig));
        val.bots = { streamerbot: { port: sbPort }, speakerbot: { port: spPort } };
        val.remote = { enabled: remote, address: address === "" ? null : address };
        const store = box.store, g = gen;
        Api.post("ui/api/integrations", { value: val }, (ok, b, err) => {
            if (ok) {
                if (g === gen) { orig = val; existed = true }
                return store.say("Integrations saved; they apply at the next start.");
            }
            const why = problemsText(b && b.problems);
            store.say("Integrations not saved: " + (why !== "" ? why : err));
        });
    }

    function copyCode() {
        const g = gen;
        Api.post("ui/api/integrations/remote-token", {}, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "No pairing code: " + err; return }
            Api.copyText(String(b.token || "")); // the code is never kept or shown here
            info = "Pairing code copied. Paste it on the other device only.";
        });
    }

    component Words: Text {
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.body
    }
    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    component Field: Column {
        property string label: ""
        width: 250
        spacing: Theme.sp.xs
        Words { text: parent.label }
    }
    // a box that follows the page's value even after the user picked one (a picked value breaks a plain binding)
    component PickBox: UCombo {
        id: pb
        property int want: 0
        Binding { target: pb; property: "currentIndex"; value: pb.want }
    }
    component PortBox: USpin {
        id: sb
        property int want: 0
        from: 1024
        to: 65535
        Binding { target: sb; property: "value"; value: sb.want }
    }

    UCard {
        title: "SPOKEN CHAT"
        enabled: ch.spLoaded
        USwitch {
            id: spSw
            objectName: "spokenChat"
            width: parent.width
            text: ch.spOn ? "Spoken chat: on" : "Spoken chat: off"
            checked: ch.spOn
            onToggled: ch.setSpokenOn(checked)
            Binding { target: spSw; property: "checked"; value: ch.spOn }
        }
        Quiet {
            text: "Reads every chat message from YouTube, Twitch, Kick and Facebook out loud through your Speaker.bot, one at a time. "
                + "Links, !commands, bot accounts, repeats and floods are skipped, long messages are cut, and emails, phone numbers "
                + "and codes are never read. When chat is fast the oldest waiting messages are dropped, so speech never runs behind. "
                + "Speaker.bot must be running with its WebSocket server on (port in the Speaker.bot card). Works while live."
        }
        Words { objectName: "spokenStatus"; visible: text !== ""; width: parent.width; wrapMode: Text.Wrap; text: ch.spStatusLine }
        Row {
            spacing: Theme.sp.m
            UButton { objectName: "spokenSkip"; text: "Skip"; enabled: ch.spOn; tip: "Stop the message being read now and go to the next one. This stops whatever Speaker.bot is saying at that moment."; onClicked: ch.skipSpeech() }
            UButton { objectName: "spokenTest"; text: "Test spoken chat"; tip: "Speaker.bot says one fixed test sentence, so you can check the voice and the mixer strip. Works while spoken chat is off."; onClicked: ch.testSpeech() }
            UToggle { objectName: "spokenMute"; text: checked ? "Speech muted" : "Mute speech"; enabled: ch.spOn; checked: ch.spMuted; tip: "Stop reading chat out loud. If a chat message is still being read, this stops whatever Speaker.bot is saying."; onClicked: ch.setSpeechMuted(checked) }
        }
        USwitch {
            id: nsSw
            objectName: "spokenNameSays"
            width: parent.width
            text: ch.spNameSays ? "Say the name first (\"name says: message\"): on" : "Say the name first (\"name says: message\"): off"
            checked: ch.spNameSays
            onToggled: ch.setNameSays(checked)
            Binding { target: nsSw; property: "checked"; value: ch.spNameSays }
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Speaker.bot voice name (the one you use in Speaker.bot; Speaker.bot may stay silent without it):"
                width: 330
                UField { objectName: "spokenVoice"; width: parent.width; label: "Voice name"; text: ch.spVoice; onEditingFinished: if (text.trim() !== ch.spVoice) ch.setVoice(text) }
            }
            Field {
                label: "Words to skip (comma separated):"
                width: 330
                UField { objectName: "spokenWords"; width: parent.width; label: "Words to skip"; text: ch.spWords; onEditingFinished: if (text !== ch.spWords) ch.setWords(text) }
            }
        }
        Row {
            spacing: Theme.sp.m
            UButton { objectName: "spokenStrip"; text: "Add Spoken chat strip"; enabled: ch.spStrip !== true; onClicked: ch.addStrip() }
            Words {
                objectName: "spokenStripState"
                anchors.verticalCenter: parent.verticalCenter
                text: ch.spStrip === true ? "In the mixer: viewers hear the voice." : ch.spStrip === false ? "Not in the mixer yet: viewers do not hear it." : "No project open."
            }
        }
        Quiet { objectName: "spokenInfo"; visible: text !== ""; text: ch.spInfo }
    }

    UCard {
        title: "CAMERA POPS"
        objectName: "campopCard"
        FeatureSwitch {
            box: ch.box; fid: "campop"
            text: "Camera pops in when you talk or chat is busy"
            hint: "Hides your camera until something happens, then grows it in, keeps it up 5 seconds and shrinks it away. Each new trigger keeps it up 5 seconds longer."
        }
        FeatureSwitch {
            box: ch.box; fid: "campop-voice"
            text: "Pop when I talk"
            hint: "Your voice above your voice level pops the camera. Only the mic level is read; nothing is recorded."
        }
        FeatureSwitch {
            box: ch.box; fid: "campop-chat-message"
            text: "Pop on each chat message"
            hint: "Every chat message on any platform pops the camera. The message text is never read."
        }
        FeatureSwitch {
            box: ch.box; fid: "campop-chat-burst"
            text: "Pop when chat is busy"
            hint: "5 chat messages inside 10 seconds pop the camera."
        }
        FeatureSwitch {
            box: ch.box; fid: "campop-random"
            text: "Pop now and then"
            hint: "Pops the camera at random, about once every 12 minutes, so a quiet stream still shows you."
        }
        FeatureSwitch {
            box: ch.box; fid: "campop-always-visible"
            text: "Camera always visible"
            hint: "Keeps your camera on screen at full size and stops every pop. Use it when the pops get in the way."
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Camera layer:"
                width: 330
                PickBox {
                    objectName: "campopLayer"
                    width: parent.width
                    label: "Camera layer"
                    enabled: ch.cpLoaded
                    model: [{ value: "", text: ch.cpFrom === "preset" || ch.cpChosen !== "" ? "The scene's own camera layer" : "None found: pick your camera" }]
                        .concat(ch.cpChoices.map(c => ({ value: c.id, text: c.name + " (" + c.scene + ")" })))
                    want: Math.max(0, ch.cpChoices.findIndex(c => c.id === ch.cpChosen) + 1)
                    onChose: (v) => ch.setCamLayer(v)
                }
            }
            Field {
                label: "Voice level: " + (ch.cpLevel !== null ? "set from your voice (" + ch.cpLevel + ")" : "standard (" + (ch.cpDefault !== null ? ch.cpDefault : "?") + ")")
                width: 330
                UButton {
                    objectName: "campopVoice"
                    text: ch.cpListening ? "Listening..." : "Set from my voice"
                    enabled: ch.cpLoaded && !ch.cpListening
                    tip: "Listens to your Mic for " + Math.round(ch.cpSampleMs / 1000) + " seconds while you talk normally, then sets the level that pops the camera. Only the level is measured; no sound is kept."
                    onClicked: ch.setFromVoice()
                }
            }
        }
        Quiet {
            objectName: "campopState"
            text: ch.cpLayers > 0 ? "The pop moves " + ch.cpLayers + (ch.cpLayers === 1 ? " camera layer." : " camera layers (one per canvas).")
                : "No camera layer found in this project: pick your camera layer above."
        }
        Quiet { objectName: "campopInfo"; visible: text !== ""; text: ch.cpInfo }
    }

    UCard {
        title: "VOICE CALLOUTS"
        objectName: "voiceCalloutCard"
        FeatureSwitch {
            box: ch.box; fid: "voice-callout"
            text: "Voice callouts"
            hint: "Voice callouts: uses what you say (from Streamer.bot) to show callouts. Your words are never saved."
        }
        FeatureSwitch {
            box: ch.box; fid: "voice-callout-dictation"
            text: "Also listen to everything you say (chat read aloud by Speaker.bot may trigger callouts)"
            hint: "Off: only your Streamer.bot speech commands trigger callouts. On: anything you say can, and so can chat that Speaker.bot reads aloud if your mic hears it."
        }
        Quiet {
            objectName: "voiceCalloutHelp"
            text: "Voice callouts: uses what you say (from Streamer.bot) to show callouts. Your words are never saved. To use them, turn on Speech To Text in Streamer.bot and add your trigger words there."
        }
    }

    UCard {
        title: "STREAMER.BOT"
        visible: ch.active
        enabled: ch.loaded
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Address:"
                UField { objectName: "streamerbotAddress"; width: parent.width; label: "Address"; text: "127.0.0.1"; readOnly: true }
            }
            Field {
                label: "Port:"
                PortBox { objectName: "streamerbotPort"; label: "Streamer.bot port"; want: ch.sbPort; onValueModified: ch.setPort("streamerbot", value) }
            }
        }
        Row {
            spacing: Theme.sp.m
            UButton { objectName: "streamerbotTest"; text: "Test"; onClicked: ch.test("streamerbot") }
            Words { objectName: "streamerbotStatus"; anchors.verticalCenter: parent.verticalCenter; text: ch.sbStatus }
        }
        Quiet { text: "Ujwalam only reads from Streamer.bot (chat and events); it never sends it actions. A new port is used from the next start." }
    }

    UCard {
        title: "SPEAKER.BOT"
        visible: ch.active
        enabled: ch.loaded
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Address:"
                UField { objectName: "speakerbotAddress"; width: parent.width; label: "Address"; text: "127.0.0.1"; readOnly: true }
            }
            Field {
                label: "Port:"
                PortBox { objectName: "speakerbotPort"; label: "Speaker.bot port"; want: ch.spPort; onValueModified: ch.setPort("speakerbot", value) }
            }
        }
        Row {
            spacing: Theme.sp.m
            UButton { objectName: "speakerbotTest"; text: "Test"; onClicked: ch.test("speakerbot") }
            Words { objectName: "speakerbotStatus"; anchors.verticalCenter: parent.verticalCenter; text: ch.spStatus }
        }
        Quiet { text: "Used for the pre-stream check. A new port is used from the next start." }
    }

    UCard {
        title: "REMOTE CONNECTIONS"
        visible: ch.active
        enabled: ch.loaded
        USwitch {
            id: remSw
            objectName: "integrationsRemote"
            width: parent.width
            text: "Allow remote connections"
            checked: ch.remote
            onToggled: ch.setRemote(checked)
            Binding { target: remSw; property: "checked"; value: ch.remote }
        }
        Quiet {
            text: "Off by default. When on, devices on your home network (the same Wi-Fi or cable network) can read Ujwalam's status and send requests, "
                + "after pairing with a code from this page. It never listens on the internet, and it cannot change scenes or start a stream by itself. "
                + "Turn it off when you do not use it. It starts with the next start of Ujwalam."
        }
        Field {
            label: "Network address:"
            width: 330
            PickBox {
                objectName: "integrationsAddress"
                width: parent.width
                label: "Network address"
                enabled: ch.remote
                model: ch.addrModel
                want: Math.max(0, ch.addrModel.findIndex(m => m.value === ch.address))
                onChose: (v) => { if (ch.loaded) ch.address = v }
            }
        }
        Quiet { objectName: "integrationsInfo"; text: ch.info }
        UButton { objectName: "integrationsCopy"; text: "Copy pairing code"; enabled: ch.running; onClicked: ch.copyCode() }
    }

    // ---- probe (tests): the same names and values as the widget page's probe ----
    function probe() {
        return { loaded: loaded, streamerbotPort: sbPort, speakerbotPort: spPort, streamerbotStatus: sbStatus, speakerbotStatus: spStatus,
            remote: remote, remoteInfo: info, address: address, dirty: dirty,
            spokenLoaded: spLoaded, spokenOn: spOn, spokenMuted: spMuted, spokenNameSays: spNameSays, spokenStrip: spStrip, spokenInfo: spInfo, spokenStatus: spStatusLine,
            campopLoaded: cpLoaded, campopLayers: cpLayers, campopFrom: cpFrom, campopLevel: cpLevel, campopListening: cpListening, campopInfo: cpInfo };
    }

    // int-test:<streamerbot|speakerbot> | int-remote:<on|off>   (the widget's names; int-port is new, for the range)
    // int-spoken:<on|off> | int-spoken-mute:<on|off> | int-spoken-skip | int-spoken-strip | int-spoken-test (D450, R1 phase 5; not behind the integrations flag)
    function probeAction(p) {
        const a = p[0], arg = p[1];
        if (a === "int-spoken" && (arg === "on" || arg === "off")) return setSpokenOn(arg === "on");
        if (a === "int-spoken-mute" && (arg === "on" || arg === "off")) return setSpeechMuted(arg === "on");
        if (a === "int-spoken-skip") return skipSpeech();
        if (a === "int-spoken-strip") return addStrip();
        if (a === "int-spoken-test") return testSpeech();
        if (a === "campop-voice") return setFromVoice();      // D487
        if (a === "campop-layer") return setCamLayer(arg || "");
        if (!loaded) return false;
        if (a === "int-test" && (arg === "streamerbot" || arg === "speakerbot")) return test(arg);
        if (a === "int-remote" && (arg === "on" || arg === "off")) return setRemote(arg === "on");
        if (a === "int-port" && p.length === 3 && (arg === "streamerbot" || arg === "speakerbot")) {
            const n = parseInt(p[2], 10);
            return !isNaN(n) && setPort(arg, n);
        }
        return false;
    }
}
