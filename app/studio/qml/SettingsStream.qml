// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Stream (the widget's StreamPage, D327/D378; plan Q3 slice 2): canvas mode, video, audio and the outputs list
// with Add, Edit and Delete. It loads ui/api/stream/setup when Settings opens (flag stream-settings on), checks every
// change with ui/api/stream/check after 250 ms, and Save sends ui/api/stream/setup, so both studios write the same
// stream-setup.json. The Edit output window is OutputDialog.qml (sp.editor).
// D385 (bug report 2026-11-15): picking 1080p, 2K or 4K also sets the main bitrate the platform recommends for that size
// and frame rate (recommendedKbps from the server, data/platforms); 2K and 4K above the canvas are scaled up without a
// separate switch; and each YouTube output shows which of its stream keys (1080p, 2K, 4K) that size uses, with Set key.
// D486: PRESET: a list of stream presets (ui/api/stream/presets) with what each means and costs; Load preset saves its
// values (one click, never while live) and shows the checks per platform (OK, Warning, Problem), then a short local
// test encode; Run Twitch speed test is a separate click.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: sp
    required property var box
    property var editor: null            // the Edit output window
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    // ---- state ----
    property bool loaded: false
    property var setup: ({})             // the draft: what Save sends
    property var options: ({})
    property var canvases: ({})
    property var recommended: ({})       // "<resolution id><fps>" -> kbps (D385)
    property string orig: ""             // the setup as loaded, to see a change
    property string problemsLine: ""
    property string sizeKeysLine: "" // D454: a YouTube key for the size it streams at is missing (not a save blocker)
    property bool connectOn: false       // flag platform-connect: ui/api/connect answers
    property var connectRows: ({})
    property int selected: -1
    property int gen: 0                  // a newer load or reset drops older answers
    property bool started: false         // the load is on its way or done (Settings starts it as soon as the flags are known)
    // D486 stream presets
    property var presets: []
    property string presetId: ""
    property string presetInUse: ""
    property var checkRows: []
    property var computerRows: []
    property var loopRow: null
    property var speedRow: null
    property string presetBusy: ""       // what runs now, in words ("" = nothing)
    property string presetLine: ""       // the last answer in words
    readonly property var presetModel: presets.map(x => ({ value: x.id, text: x.label + (x.id === presetInUse ? " (in use)" : "") }))
    readonly property var presetNow: presets.find(x => x.id === presetId) || null
    readonly property bool hasTwitch: (setup.outputs || []).some(o => o.platform === "twitch" && o.enabled !== false)
    readonly property bool active: box.ready && box.flagOn("stream-settings")
    readonly property bool dirty: loaded && JSON.stringify(setup) !== orig
    readonly property bool blocksSave: dirty && problemsLine !== ""
    readonly property var video: setup.video || ({})
    readonly property bool multi: setup.canvasMode === "multi"
    readonly property var kb: options.videoBitrateKbps || ({ min: 500, max: 100000, step: 500 })

    readonly property var resModel: opts(options.resolutions)
    readonly property var portraitModel: opts(options.portraitResolutions)
    readonly property var qualityModel: opts(options.qualityPresets)
    readonly property var latencyModel: opts(options.latencyModes)
    readonly property var fpsModel: (options.frameRates || []).map(n => ({ value: n, text: n + " fps" }))
    readonly property var audioModel: (options.audioBitratesKbps || []).map(n => ({ value: n, text: n + " kbps" }))
    readonly property string canvasInfo: {
        const h = canvases.H || {}, v = canvases.V || {};
        if (!canvases.H) return "Set by the scene project (read-only here)";
        return "Main " + h.w + "x" + h.h + ", portrait " + v.w + "x" + v.h + " (from the scene project, read-only here)";
    }

    onActiveChanged: { if (!active) reset(); else if (!started) load() }
    visible: active
    enabled: loaded

    function opts(list) { return (list || []).map(x => ({ value: x.id, text: x.label })) }
    function idx(model, v) { return Math.max(0, model.findIndex(m => m.value === v)) }
    function problemsText(arr) { return (arr || []).map(p => p.message).join("\n") }
    function platformOf(id) { return (options.platforms || []).find(p => p.id === id) || ({}) }
    function stateText(row) {
        const key = row.key || ({});
        let t = row.state === "connected" ? "Connected" : row.state === "token-expired" ? "Sign-in expired" : "Not connected";
        if (key.present === true && key.last4 !== undefined) t += "  (key ...." + key.last4 + ")";
        return t;
    }

    function reset() {
        gen++;
        started = false;
        loaded = false;
        setup = ({});
        options = ({});
        canvases = ({});
        recommended = ({});
        orig = "";
        problemsLine = "";
        connectOn = false;
        connectRows = ({});
        selected = -1;
        presets = [];
        presetId = "";
        presetInUse = "";
        checkRows = [];
        computerRows = [];
        loopRow = null;
        speedRow = null;
        presetBusy = "";
        presetLine = "";
    }

    // A value the page's boxes could not show is what the boxes would show (the widget loads through its boxes).
    function pickId(list, cur) { return list.some(x => x.id === cur) ? cur : (list.length ? list[0].id : cur) }
    function clampKbps(n) { return Math.max(kb.min, Math.min(kb.max, typeof n === "number" ? n : 0)) }
    function normalize(s) {
        const o = Object.assign({}, s), v = Object.assign({}, s.video || {});
        v.output = pickId(options.resolutions || [], v.output);
        if ((options.portraitResolutions || []).length) v.portraitOutput = pickId(options.portraitResolutions, v.portraitOutput);
        const fr = options.frameRates || [];
        v.fps = fr.includes(v.fps) ? v.fps : (fr.length ? fr[0] : v.fps);
        v.quality = pickId(options.qualityPresets || [], v.quality);
        const ab = options.audioBitratesKbps || [];
        v.audioKbps = ab.includes(v.audioKbps) ? v.audioKbps : (ab.length ? ab[0] : v.audioKbps);
        v.bitrateKbps = clampKbps(v.bitrateKbps);
        v.portraitBitrateKbps = clampKbps(v.portraitBitrateKbps);
        v.hardware = v.hardware !== false;
        o.video = v;
        return o;
    }

    function load() {
        const g = ++gen;
        started = true;
        Api.get("ui/api/stream/setup", (ok, b, err) => {
            if (g !== gen) return; // closed, or opened again, before the answer came
            if (!ok) { problemsLine = "Stream settings not available: " + err; return }
            options = b.options || {};
            canvases = b.canvases || {};
            recommended = b.recommendedKbps || {};
            setup = normalize(b.setup || {});
            orig = JSON.stringify(setup);
            loaded = true;
            problemsLine = problemsText(b.problems);
            refreshConnect();
            loadPresets();
            box.store.loadPlatforms();
        });
    }
    // D520: a switch flipped anywhere (panel, Go live window, this page): the draft takes the saved value, so it is not a
    // change to Save and can never be saved back over the switch.
    Connections {
        target: sp.box.store
        function onPlatformsChanged() {
            if (!sp.loaded) return;
            const on = {};
            for (const r of sp.box.store.platformRows) on[r.id] = r.enabled === true;
            const fix = (s) => Object.assign({}, s, { outputs: (s.outputs || []).map(o => on[o.id] !== undefined ? Object.assign({}, o, { enabled: on[o.id] }) : o) });
            const o = JSON.parse(sp.orig);
            sp.orig = JSON.stringify(fix(o));
            sp.setup = fix(sp.setup);
        }
    }

    // ---- D486 stream presets ----
    function loadPresets() {
        const g = gen;
        Api.get("ui/api/stream/presets", (ok, b) => {
            if (g !== gen || !ok) return;
            presets = b.presets || [];
            presetInUse = b.inUse || "";
            if (presetId === "" || !presets.some(x => x.id === presetId)) presetId = presetInUse !== "" ? presetInUse : (presets.length ? presets[0].id : "");
        });
    }
    function takeChecks(c) {
        checkRows = c ? (c.rows || []) : [];
        computerRows = c ? (c.computer || []) : [];
    }
    function errText(b, err) { return b && b.message ? b.message : err }
    // One click: the preset is saved (the server refuses while live) and checked, then the test encode runs.
    function loadPreset() {
        if (presetId === "" || presetBusy !== "" || dirty) return;
        const g = gen;
        presetBusy = "Loading the preset and checking every platform...";
        loopRow = null;
        speedRow = null;
        Api.post("ui/api/stream/presets/load", { id: presetId }, (ok, b, err) => {
            if (g !== gen) return;
            presetBusy = "";
            if (!ok) { presetLine = "Preset not loaded: " + (b && b.problems ? problemsText(b.problems) : errText(b, err)); return }
            presetInUse = b.inUse || "";
            takeChecks(b.checks);
            presetLine = b.appliesAt === "now" ? "Preset loaded and in use now." : "Preset loaded. It is used from the next Go live.";
            box.store.say(presetLine);
            reloadSetup();
            runLoopback();
        });
    }
    // the page shows the saved setup again (the preset changed it); the checks stay
    function reloadSetup() {
        const g = gen;
        Api.get("ui/api/stream/setup", (ok, b) => {
            if (g !== gen || !ok) return;
            setup = normalize(b.setup || {});
            orig = JSON.stringify(setup);
            problemsLine = problemsText(b.problems);
            refreshConnect();
        });
    }
    function recheck() {
        if (presetBusy !== "") return;
        const g = gen;
        presetBusy = "Checking every platform...";
        Api.post("ui/api/stream/presets/check", {}, (ok, b, err) => {
            if (g !== gen) return;
            presetBusy = "";
            if (!ok) { presetLine = "Not checked: " + errText(b, err); return }
            takeChecks(b.checks);
            presetLine = "Checked.";
        });
    }
    function runLoopback() {
        const g = gen;
        presetBusy = "Running a short test encode on this computer (about 30 seconds)...";
        Api.post("ui/api/stream/presets/loopback", {}, (ok, b, err) => {
            if (g !== gen) return;
            presetBusy = "";
            loopRow = ok ? b.row : { label: "Test encode on this computer", status: "warning", word: "Warning", text: "Not run: " + errText(b, err) };
        });
    }
    function runSpeedTest() {
        if (presetBusy !== "" || !hasTwitch) return;
        const g = gen;
        presetBusy = "Twitch speed test running (about 30 seconds)...";
        Api.post("ui/api/stream/presets/twitch-speed-test", {}, (ok, b, err) => {
            if (g !== gen) return;
            presetBusy = "";
            speedRow = ok ? b.row : { label: "Twitch speed test", status: "warning", word: "Warning", text: "Not run: " + errText(b, err) };
        });
    }
    function statusColor(st) { return st === "problem" ? Theme.c.danger : st === "warning" ? Theme.c.warn : Theme.c.ok }

    // The connection state per output (flag platform-connect: the route answers 404 while it is off; then nothing about
    // connections is shown). Rows hold presence and at most the last 4 characters of a key, never a key.
    function takeConnect(ok, b) {
        const rows = {};
        if (ok) for (const x of (b.outputs || [])) rows[x.id] = x;
        connectOn = ok;
        connectRows = rows;
        sizeKeysLine = ok && b.sizeKeys ? b.sizeKeys.join(" ") : "";
        return rows;
    }
    function refreshConnect() {
        const g = gen;
        Api.get("ui/api/connect", (ok, b) => { if (g === gen) takeConnect(ok, b) });
    }

    // ---- changes ----
    function changed() { if (loaded) checkTimer.restart() }
    function setVideo(k, v) {
        const s = Object.assign({}, setup), vv = Object.assign({}, s.video);
        vv[k] = v;
        // a new size or frame rate takes the bitrate the platform recommends for it (still editable after)
        if (k === "output" || k === "fps") {
            const r = recommended[vv.output + vv.fps];
            if (typeof r === "number") vv.bitrateKbps = clampKbps(r);
        }
        s.video = vv;
        setup = s;
        changed();
    }
    function setKbps(k, n) { setVideo(k, clampKbps(n)) }
    function setMode(id) {
        const s = Object.assign({}, setup);
        s.canvasMode = id;
        setup = s;
        changed();
    }
    function setOutputs(list) {
        const s = Object.assign({}, setup);
        s.outputs = list;
        setup = s;
        if (selected >= list.length) selected = -1;
    }

    function check() {
        const g = gen;
        Api.post("ui/api/stream/check", { setup: setup }, (ok, b, err) => {
            if (g !== gen) return;
            problemsLine = ok ? problemsText(b.problems) : err;
        });
    }

    function newId(outs, platform) {
        const used = ["record"].concat(outs.map(o => o.id));
        if (!used.includes(platform)) return platform;
        for (let n = 2; n < 100; n++) if (!used.includes(platform + "-" + n)) return platform + "-" + n;
        return "";
    }

    // Fresh connection state first (it may have changed in Settings > Connections), then the window.
    function openEditor(index) {
        const outs = setup.outputs || [];
        if (index >= outs.length || !editor) return;
        Api.get("ui/api/connect", (ok, b) => {
            if (!loaded) return;
            const rows = takeConnect(ok, b);
            const conn = { on: ok };
            if (index >= 0 && index < outs.length) conn.row = rows[outs[index].id] || {};
            editor.ask(index, conn);
        });
    }

    function applyOutput(index, o) {
        const outs = (setup.outputs || []).slice();
        if (index < 0) {
            const id = newId(outs, o.platform);
            if (id === "") return;
            o.id = id;
            outs.push(o);
        } else {
            outs[index] = o;
        }
        setOutputs(outs);
        check();
    }

    // The click acts (the draft changes; Save writes it). The stored key is left alone.
    function deleteOutput(index) {
        const outs = (setup.outputs || []).slice();
        if (index < 0 || index >= outs.length) return;
        outs.splice(index, 1);
        setOutputs(outs);
        check();
    }

    // What Save sends: nothing when the page did not change.
    function save() {
        if (!loaded || !dirty) return;
        Api.post("ui/api/stream/setup", { setup: setup }, (ok, b, err) => {
            // D387: applied at once while nothing is live; else the answer says when (detail: plain words from the server).
            if (ok) return box.store.say(b && b.appliesAt === "now" ? "Stream settings saved and in use now."
                : "Stream settings saved. " + (b && b.detail ? b.detail : "Close and open Ujwalam to stream with them."));
            const why = problemsText(b ? b.problems : []);
            box.store.say("Stream settings not saved: " + (why !== "" ? why : err));
        });
    }

    function rowSub(o) {
        const v = o.video || {};
        const kbps = o.canvas === "V" ? video.portraitBitrateKbps : (typeof v.bitrateKbps === "number" ? v.bitrateKbps : video.bitrateKbps);
        let t = kbps + " kbps" + (o.enabled !== false ? "" : " · switched off");
        if (connectOn && connectRows[o.id]) t += " - " + stateText(connectRows[o.id]);
        return t;
    }

    // ---- D385: which stream key each per-resolution output (YouTube) uses at the chosen size ----
    function sizeOf(o) {
        if (o.canvas === "V") return (options.portraitResolutions || []).find(r => r.id === video.portraitOutput) || options.portrait || null;
        return (options.resolutions || []).find(r => r.id === ((o.video || {}).output || video.output)) || null;
    }
    function qualityOf(sz) {
        if (!sz) return null;
        const side = Math.min(sz.w, sz.h);
        const qs = (options.qualityKeys || []).slice().sort((a, b) => b.minShortSide - a.minShortSide);
        return qs.find(q => side >= q.minShortSide) || null;
    }
    readonly property var keyLines: {
        const out = [];
        for (const o of (setup.outputs || [])) {
            if (!platformOf(o.platform).keyPerQuality || (o.canvas === "V" && !multi)) continue;
            const q = qualityOf(sizeOf(o));
            const rowId = q ? o.id + "-" + q.id : o.id;
            const row = connectRows[rowId] || null;
            const which = q ? q.label + " key" : "1080p key";
            const state = !connectOn ? "" : !row ? "not known yet" : row.state === "connected" ? stateText(row) : "missing: set it before you go live";
            out.push({ output: o.id, rowId: rowId, text: o.name + ": uses the " + which + (state !== "" ? " - " + state : ""), ok: !!row && row.state === "connected" });
        }
        return out;
    }

    Timer { id: checkTimer; interval: 250; repeat: false; onTriggered: sp.check() }
    // back from Settings > Connections (Set key...): the key lines show the new state
    Connections {
        target: sp.box
        function onPageChanged() { if (sp.loaded && sp.box.page === "Stream") sp.refreshConnect() }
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
    // a label over its control; a Flow puts as many of them in a row as fit, so the page never needs sideways room
    component Field: Column {
        property string label: ""
        width: 250
        spacing: Theme.sp.xs
        Words { text: parent.label }
    }
    component ModeCard: Button {
        id: mc
        property string heading: ""
        property string words: ""
        property bool current: false
        checkable: false
        checked: current
        hoverEnabled: true
        focusPolicy: Qt.StrongFocus
        padding: Theme.sp.m
        Accessible.name: heading + ". " + words
        contentItem: Column {
            spacing: 2
            Text {
                width: mc.availableWidth
                text: mc.heading
                wrapMode: Text.Wrap
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.body
                font.weight: Font.DemiBold
            }
            Text {
                width: mc.availableWidth
                text: mc.words
                wrapMode: Text.Wrap
                color: Theme.c.muted
                font.family: Theme.family
                font.pixelSize: Theme.ty.small
            }
        }
        background: Rectangle {
            radius: Theme.radiusMedium
            color: mc.current ? Theme.c.field : "transparent"
            border.width: mc.current || mc.visualFocus ? 2 : 1
            border.color: mc.current ? Theme.c.accent : mc.visualFocus ? Theme.c.accentHi : Theme.c.border
        }
    }

    // one check result: the word (OK, Warning, Problem), what was checked, and the plain sentence
    component CheckRow: Row {
        id: cr
        property var r: ({})
        width: parent ? parent.width : 0
        spacing: Theme.sp.m
        Text {
            width: 70
            text: cr.r.word || ""
            color: sp.statusColor(cr.r.status)
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
            font.weight: Font.DemiBold
        }
        Text {
            width: 150
            text: cr.r.label || ""
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
        Text {
            width: cr.width - 220 - 2 * cr.spacing
            text: cr.r.text || ""
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
    }

    UCard {
        title: "PRESET"
        visible: sp.presets.length > 0
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Preset"
                UCombo {
                    objectName: "streamPreset"
                    width: parent.width
                    label: "Preset"
                    model: sp.presetModel
                    currentIndex: sp.idx(sp.presetModel, sp.presetId)
                    onChose: (v) => sp.presetId = v
                }
            }
            UButton {
                objectName: "streamPresetLoad"
                text: "Load preset"
                kind: "primary"
                enabled: sp.presetId !== "" && sp.presetBusy === "" && !sp.dirty
                onClicked: sp.loadPreset()
            }
            UButton {
                objectName: "streamPresetCheck"
                text: "Check again"
                enabled: sp.presetBusy === ""
                onClicked: sp.recheck()
            }
        }
        Quiet { objectName: "streamPresetExplain"; text: sp.presetNow ? sp.presetNow.explain : "" }
        Quiet { objectName: "streamPresetCost"; text: sp.presetNow ? "Cost: " + sp.presetNow.cost : "" }
        Quiet { visible: sp.presetNow !== null && (sp.presetNow.notes || []).length > 0; text: sp.presetNow ? (sp.presetNow.notes || []).join(" ") : "" }
        Quiet { text: sp.dirty ? "Save or undo your changes on this page first; then load a preset." : "Loading changes the stream settings below with one click (never while live) and then checks every platform. Nothing goes live." }
        Quiet { objectName: "streamPresetStatus"; text: sp.presetBusy !== "" ? sp.presetBusy : sp.presetLine }
        Column {
            objectName: "streamPresetResults"
            width: parent.width
            spacing: Theme.sp.s
            visible: sp.checkRows.length > 0
            Repeater { model: sp.checkRows; delegate: CheckRow { required property var modelData; r: modelData } }
            Repeater { model: sp.computerRows; delegate: CheckRow { required property var modelData; r: modelData } }
            CheckRow { visible: sp.loopRow !== null; r: sp.loopRow || ({}) }
            CheckRow { visible: sp.speedRow !== null; r: sp.speedRow || ({}) }
        }
        Row {
            width: parent.width
            spacing: Theme.sp.m
            visible: sp.hasTwitch
            UButton {
                id: speedBtn
                objectName: "streamTwitchSpeed"
                text: "Run Twitch speed test"
                enabled: sp.presetBusy === ""
                onClicked: sp.runSpeedTest()
            }
            Quiet {
                width: parent.width - speedBtn.width - parent.spacing
                anchors.verticalCenter: parent.verticalCenter
                text: "Sends a 20-second real test stream to Twitch that viewers do not see, to measure your connection. It runs only when you click it, never while live."
            }
        }
    }

    UCard {
        title: "CANVAS"
        Row {
            width: parent.width
            spacing: Theme.sp.m
            ModeCard {
                objectName: "streamMode:main"
                width: (parent.width - parent.spacing) / 2
                heading: "Main canvas only"
                words: "One 16:9 picture for every platform"
                current: sp.setup.canvasMode === "main"
                onClicked: sp.setMode("main")
            }
            ModeCard {
                objectName: "streamMode:multi"
                width: (parent.width - parent.spacing) / 2
                heading: "Main + portrait canvas"
                words: "16:9 and a separate 9:16 for portrait outputs"
                current: sp.multi
                onClicked: sp.setMode("multi")
            }
        }
    }

    UCard {
        title: "VIDEO"
        Text {
            objectName: "streamCanvasInfo"
            width: parent.width
            text: "Canvas resolution: " + sp.canvasInfo
            wrapMode: Text.Wrap
            color: Theme.c.muted
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            Field {
                label: "Output resolution"
                UCombo {
                    objectName: "streamResolution"
                    width: parent.width
                    label: "Output resolution"
                    model: sp.resModel
                    currentIndex: sp.idx(sp.resModel, sp.video.output)
                    onChose: (v) => sp.setVideo("output", v)
                }
            }
            Field {
                label: "Portrait output resolution"
                UCombo {
                    objectName: "streamPortraitOutput"
                    width: parent.width
                    label: "Portrait output resolution"
                    enabled: sp.portraitModel.length > 0
                    model: sp.portraitModel
                    currentIndex: sp.idx(sp.portraitModel, sp.video.portraitOutput)
                    onChose: (v) => sp.setVideo("portraitOutput", v)
                }
            }
            Field {
                label: "Frame rate"
                UCombo {
                    objectName: "streamFps"
                    width: parent.width
                    label: "Frame rate"
                    model: sp.fpsModel
                    currentIndex: sp.idx(sp.fpsModel, sp.video.fps)
                    onChose: (v) => sp.setVideo("fps", v)
                }
            }
            Field {
                label: "Quality"
                UCombo {
                    objectName: "streamQuality"
                    width: parent.width
                    label: "Quality"
                    model: sp.qualityModel
                    currentIndex: sp.idx(sp.qualityModel, sp.video.quality)
                    onChose: (v) => sp.setVideo("quality", v)
                }
            }
            Field {
                label: "Stream latency (delay to viewers)"
                UCombo {
                    objectName: "streamLatency"
                    width: parent.width
                    label: "Stream latency (delay to viewers)"
                    enabled: sp.latencyModel.length > 0
                    model: sp.latencyModel
                    // Not set yet = Normal (what every event got before this setting); written only when chosen.
                    currentIndex: sp.idx(sp.latencyModel, sp.video.latency || "normal")
                    onChose: (v) => sp.setVideo("latency", v)
                }
            }
            Field {
                label: "Main canvas bitrate"
                USpin {
                    objectName: "streamKbps"
                    label: "Main canvas bitrate"
                    suffix: " kbps"
                    from: sp.kb.min
                    to: sp.kb.max
                    stepSize: sp.kb.step
                    value: sp.loaded ? sp.video.bitrateKbps : from
                    onValueModified: sp.setKbps("bitrateKbps", value)
                }
            }
            Field {
                label: "Portrait canvas bitrate"
                USpin {
                    objectName: "streamPortraitKbps"
                    label: "Portrait canvas bitrate"
                    suffix: " kbps"
                    enabled: sp.multi
                    from: sp.kb.min
                    to: sp.kb.max
                    stepSize: sp.kb.step
                    value: sp.loaded ? sp.video.portraitBitrateKbps : from
                    onValueModified: sp.setKbps("portraitBitrateKbps", value)
                }
            }
        }
        USwitch {
            objectName: "streamHardware"
            width: parent.width
            text: "Hardware encoder (NVIDIA)"
            hint: "Off: the processor (x264) makes the video instead."
            checked: sp.video.hardware !== false
            onToggled: sp.setVideo("hardware", checked)
        }
        // D488 d: the video engine at Above Normal while live or recording (settings.json features, switchable while live)
        FeatureSwitch {
            box: sp.box; fid: "host-priority-live"
            text: "Give the studio priority while live or recording"
            hint: "While you stream or record, Windows gives the studio's video engine more processor time than your other programs, so a download or a virus scan cannot make the stream stutter. The clip maker and the AI helpers stay at low priority. Off: the engine runs at normal priority."
        }
    }

    UCard {
        objectName: "streamKeys"
        title: "STREAM KEYS"
        visible: sp.keyLines.length > 0
        Quiet {
            text: "YouTube gives one stream key per quality: make the 1080p, 2K and 4K keys in YouTube Studio (or let Sign in with "
                + "YouTube make them), then store each one here once. The size you pick above chooses the key."
        }
        Repeater {
            model: sp.keyLines
            delegate: Item {
                id: kl
                required property var modelData
                width: parent.width
                height: Math.max(klText.implicitHeight, klSet.implicitHeight)
                Text {
                    id: klText
                    objectName: "streamKey:" + kl.modelData.output
                    anchors { left: parent.left; right: klSet.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                    wrapMode: Text.Wrap
                    textFormat: Text.PlainText
                    text: kl.modelData.text
                    color: kl.modelData.ok || !sp.connectOn ? Theme.c.text : Theme.c.danger
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.small
                }
                UButton {
                    id: klSet
                    objectName: "streamKeySet:" + kl.modelData.output
                    anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                    visible: sp.connectOn
                    text: "Set key..."
                    onClicked: sp.box.connectOutput(kl.modelData.rowId)
                }
            }
        }
    }

    UCard {
        title: "AUDIO"
        Field {
            label: "Audio bitrate"
            UCombo {
                objectName: "streamAudio"
                width: parent.width
                label: "Audio bitrate"
                model: sp.audioModel
                currentIndex: sp.idx(sp.audioModel, sp.video.audioKbps)
                onChose: (v) => sp.setVideo("audioKbps", v)
            }
        }
    }

    UCard {
        title: "OUTPUTS"
        Quiet {
            objectName: "streamNoOutputs"
            visible: (sp.setup.outputs || []).length === 0
            text: "No outputs yet. Click Add output to choose where to stream."
        }
        Repeater {
            model: sp.setup.outputs || []
            delegate: Rectangle {
                id: orow
                required property var modelData
                required property int index
                objectName: "streamOutput:" + modelData.id
                width: parent.width
                height: 52
                radius: Theme.radiusSmall
                color: sp.selected === index ? Theme.c.field : "transparent"
                border.width: 1
                border.color: sp.selected === index ? Theme.c.accent : Theme.c.border
                MouseArea {
                    anchors.fill: parent
                    onClicked: sp.selected = orow.index
                    onDoubleClicked: { sp.selected = orow.index; sp.openEditor(orow.index) }
                }
                Row {
                    anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: Theme.sp.s }
                    spacing: Theme.sp.m
                    Rectangle {
                        width: 30
                        height: 22
                        radius: Theme.radiusSmall
                        anchors.verticalCenter: parent.verticalCenter
                        color: Theme.c.accent
                        Text {
                            anchors.centerIn: parent
                            text: sp.platformOf(orow.modelData.platform).badge || String(orow.modelData.platform).slice(0, 2).toUpperCase()
                            color: Theme.c.onAccent
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.caption
                            font.weight: Font.DemiBold
                        }
                    }
                    Column {
                        width: parent.width - 40 - rowSwitch.width - Theme.sp.m
                        anchors.verticalCenter: parent.verticalCenter
                        Text {
                            width: parent.width
                            text: orow.modelData.name + "  " + (orow.modelData.canvas === "V" ? "Portrait" : "Main")
                            textFormat: Text.PlainText
                            elide: Text.ElideRight
                            color: Theme.c.text
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.body
                            font.weight: Font.DemiBold
                        }
                        Text {
                            objectName: "outputRowText:" + orow.modelData.id
                            width: parent.width
                            text: sp.rowSub(orow.modelData)
                            elide: Text.ElideRight
                            color: Theme.c.muted
                            font.family: Theme.family
                            font.pixelSize: Theme.ty.small
                        }
                    }
                }
                // D520: the same "Go live here" switch as the Outputs panel and the Go live window (one state,
                // store.setPlatformOn, saved at once; Save never changes it). A destination with no connection is greyed
                // with the reason and its Add the key / Connect button.
                readonly property var prow: sp.box.store.platformRow(modelData.id)
                USwitch {
                    id: rowSwitch
                    objectName: "streamOn:" + orow.modelData.id
                    anchors { right: parent.right; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                    wrap: false
                    text: "Go live here"
                    visible: !!orow.prow
                    checked: !!orow.prow && orow.prow.on === true
                    enabled: !!orow.prow && (orow.prow.connect.ok === true || orow.prow.on === true)
                    hoverEnabled: true
                    ToolTip.visible: hovered && !!orow.prow && orow.prow.connect.ok !== true
                    ToolTip.text: orow.prow ? orow.prow.connect.reason + (orow.prow.connect.action === "key" ? " (Settings > Connections: Add the key)" : orow.prow.connect.action === "connect" ? " (Edit output: Connect)" : "") : ""
                    onToggled: { sp.box.store.setPlatformOn(orow.modelData.id, checked); checked = Qt.binding(() => !!orow.prow && orow.prow.on === true) }
                }
            }
        }
        Row {
            spacing: Theme.sp.s
            UButton { objectName: "streamAdd"; text: "Add output"; onClicked: sp.openEditor(-1) }
            UButton { objectName: "streamEdit"; text: "Edit"; enabled: sp.selected >= 0; onClicked: sp.openEditor(sp.selected) }
            UButton { objectName: "streamDelete"; text: "Delete"; enabled: sp.selected >= 0; onClicked: sp.deleteOutput(sp.selected) }
        }
    }

    Text {
        objectName: "streamProblems"
        visible: sp.problemsLine !== ""
        width: parent.width
        wrapMode: Text.Wrap
        text: sp.problemsLine
        textFormat: Text.PlainText
        color: Theme.c.danger
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    Text {
        objectName: "streamSizeKeys"
        visible: sp.sizeKeysLine !== ""
        width: parent.width
        wrapMode: Text.Wrap
        text: sp.sizeKeysLine
        textFormat: Text.PlainText
        color: Theme.c.danger
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    Quiet { text: "Saved changes are used at once while nothing is live; during a stream or recording, at the next Go live. Values over a platform's limit are refused with the limit shown." }

    // ---- probe (tests): the same names and values as the widget page's probe ----
    function probe() {
        const outs = setup.outputs || [];
        const o = { loaded: loaded, setup: setup, outputs: outs.map(x => x.id), problems: problemsLine, connectOn: connectOn,
            rowStatus: outs.filter(x => connectOn && connectRows[x.id]).map(x => x.name + "  " + (x.canvas === "V" ? "Portrait" : "Main") + " " + rowSub(x)),
            portraitOutput: { choices: portraitModel.map(m => m.value), value: video.portraitOutput, enabled: portraitModel.length > 0 },
            keyLines: keyLines.map(k => ({ output: k.output, row: k.rowId, text: k.text })),
            presets: { ids: presets.map(x => x.id), chosen: presetId, inUse: presetInUse, explain: presetNow ? presetNow.explain : "", cost: presetNow ? presetNow.cost : "",
                busy: presetBusy, line: presetLine, rows: checkRows.map(r => ({ id: r.id, word: r.word, text: r.text })),
                computer: computerRows.map(r => ({ id: r.id, word: r.word, text: r.text })), loopback: loopRow, speed: speedRow, speedButton: hasTwitch } };
        if (editor) Object.assign(o, editor.probe());
        return o;
    }

    function probeAction(p) {
        if (!loaded) return false;
        const n = parseInt(p[1], 10);
        switch (p[0]) {
        case "stream-mode": if (p[1] !== "main" && p[1] !== "multi") return false; setMode(p[1]); return true;
        case "stream-kbps": setKbps("bitrateKbps", n); return video.bitrateKbps === n;
        case "stream-pkbps": setKbps("portraitBitrateKbps", n); return video.portraitBitrateKbps === n;
        case "stream-res": if (!resModel.some(m => m.value === p[1])) return false; setVideo("output", p[1]); return true;
        case "stream-portrait": if (!portraitModel.some(m => m.value === p[1])) return false; setVideo("portraitOutput", p[1]); return true;
        case "stream-fps": if (!fpsModel.some(m => m.value === n)) return false; setVideo("fps", n); return true;
        case "stream-quality": if (!qualityModel.some(m => m.value === p[1])) return false; setVideo("quality", p[1]); return true;
        case "stream-audio": if (!audioModel.some(m => m.value === n)) return false; setVideo("audioKbps", n); return true;
        case "stream-latency": if (!latencyModel.some(m => m.value === p[1])) return false; setVideo("latency", p[1]); return true;
        case "stream-hardware": setVideo("hardware", p[1] === "on" || p[1] === "1"); return true;
        case "stream-output-delete-now": // Delete (it asks nothing: the draft changes, Save writes it)
            if (n < 0 || n >= (setup.outputs || []).length) return false;
            deleteOutput(n);
            return true;
        case "stream-output-add": openEditor(-1); return true;
        case "stream-output-edit":
            if (n < 0 || n >= (setup.outputs || []).length) return false;
            selected = n;
            openEditor(n);
            return true;
        case "stream-output-connect": return !!editor && editor.connectClick();
        case "stream-output-own": return !!editor && editor.setOwn(p[1] === "1");
        // D453: the Edit output window for Facebook and Instagram (stream-ig-url / stream-ig-key are listed without their
        // text in the probe line: main.cpp shownProbeAction)
        case "stream-output-platform": return !!editor && editor.choosePlatform(p[1]);
        case "stream-output-ok": if (!editor || !editor.visible) return false; editor.commit(); return true;
        case "stream-fb-connect": return !!editor && editor.fbConnect();
        case "stream-fb-pages": return !!editor && editor.fbLoadPages();
        case "stream-fb-page": return !!editor && editor.fbPick(p.slice(1).join(":"));
        case "stream-ig-open": return !!editor && editor.igOpen();
        case "stream-ig-url": return !!editor && editor.igType("url", p.slice(1).join(":"));
        case "stream-ig-key": return !!editor && editor.igType("key", p.slice(1).join(":"));
        case "stream-ig-save": return !!editor && editor.igSave();
        case "stream-preset": if (!presets.some(x => x.id === p[1])) return false; presetId = p[1]; return true; // D486
        case "stream-preset-load": if (presetId === "" || presetBusy !== "" || dirty) return false; loadPreset(); return true;
        case "stream-preset-check": if (presetBusy !== "") return false; recheck(); return true;
        case "stream-preset-speed": if (presetBusy !== "" || !hasTwitch) return false; runSpeedTest(); return true;
        case "stream-key-set": { const k = keyLines.find(x => x.output === p[1]); if (!k || !connectOn) return false; box.connectOutput(k.rowId); return true }
        }
        return false;
    }
}
