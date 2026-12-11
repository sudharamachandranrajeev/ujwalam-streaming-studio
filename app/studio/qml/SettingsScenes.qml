// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Scenes (MV1, D515): "Move layers between scenes". The switch is a feature (flag move-layers, on by default;
// Save applies it, also while live). While it is on and the Move plugin runs, every scene switch glides the layers two
// scenes share to their new place. The state line says whether it runs, or why not (not installed, did not load,
// switched off). Length, easing, curve and zoom come from the plugin's own settings (their lists and ranges) and save
// on their own click (ui/api/move-layers, services/studio-ui/move-layers.mjs); the next switch uses them.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: sc
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    property bool loaded: false
    property int gen: 0
    property var view: null          // GET ui/api/move-layers
    property string info: ""
    // the switch as applied (the server's answer, read when the window opens), and as drawn (applies on Save)
    readonly property bool appliedOn: !!view && view.on === true
    readonly property bool switchOn: box.flagDraft["move-layers"] === true
    readonly property bool available: !!view && view.available === true
    readonly property var settings: view && Array.isArray(view.settings) ? view.settings : []
    function field(id) { return settings.find(s => s.field === id) || null }
    function valueOf(id) {
        const f = field(id);
        if (!f) return undefined;
        return view.values && view.values[id] !== undefined ? view.values[id] : f.default;
    }

    function load() {
        const g = ++gen;
        Api.get("ui/api/move-layers", (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Move layers not available: " + err; return }
            view = b;
            info = "";
            loaded = true;
        });
    }
    // one value saved on its own click; null puts the default back
    function setValue(k, v) {
        if (!loaded || !available) return false;
        if (k === "durationMs") { if (v !== null && !(Number.isInteger(v) && v >= view.durationRange[0] && v <= view.durationRange[1])) return false }
        else {
            const f = field(k);
            if (!f) return false;
            if (v !== null && (f.kind === "choice" ? !f.choices.some(c => c.id === v) : !(typeof v === "number" && v >= f.min && v <= f.max))) return false;
        }
        const g = gen, body = {};
        body[k] = v;
        Api.post("ui/api/move-layers/settings", body, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Not saved: " + ((b && b.text) ? b.text : err); return }
            view = b;
            info = "Saved. The next scene switch uses it.";
        });
        return true;
    }

    readonly property string stateText: {
        if (!view) return "";
        if (!available) return view.reason || "";
        // MV1 review: the state as applied, never the unsaved switch
        const now = appliedOn ? "Running: when you switch scenes, the layers both scenes have glide to their new place; the rest fades."
                              : "Off: your scene transition runs.";
        if (switchOn === appliedOn) return appliedOn ? now : now + " Switch it on and click Save to use Move.";
        return now + (switchOn ? " Click Save to switch Move on." : " Click Save to switch Move off.");
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    component Pick: UCombo {
        id: pk
        property int want: 0
        Binding { target: pk; property: "currentIndex"; value: pk.want }
    }
    component Labelled: Row {
        property alias label: lt.text
        spacing: Theme.sp.m
        Text {
            id: lt
            width: 200
            anchors.verticalCenter: parent.verticalCenter
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
    }

    UCard {
        title: "MOVE LAYERS BETWEEN SCENES"
        objectName: "moveLayersCard"
        FeatureSwitch {
            box: sc.box; fid: "move-layers"
            text: "Move layers between scenes"
            hint: "On: when you switch scenes, a layer both scenes have (your camera, the chat, a frame) glides from its old place to its new one instead of fading, on the main and the portrait canvas. Needs the Move plugin (Settings > Transitions). A scene with its own transition keeps it. Changes when you click Save."
        }
        Quiet { objectName: "moveLayersState"; visible: text !== ""; text: sc.stateText }
        Quiet { objectName: "moveLayersInfo"; visible: text !== ""; text: sc.info }
    }

    UCard {
        title: "HOW LAYERS MOVE"
        objectName: "moveLayersSettings"
        visible: sc.available
        Quiet { text: "These come from the Move plugin and save at once; the next scene switch uses them." }
        Labelled {
            label: "Length"
            UValueSlider {
                objectName: "moveLayersLength"
                width: 320
                label: "Length of the move"
                from: sc.view ? sc.view.durationRange[0] / 1000 : 0.1
                to: sc.view ? sc.view.durationRange[1] / 1000 : 5
                stepSize: 0.1; decimals: 1; unit: " s"
                value: sc.view ? sc.view.durationMs / 1000 : 1
                onCommitted: (v) => { if (!sc.setValue("durationMs", Math.round(v * 1000))) value = sc.view.durationMs / 1000 }
            }
        }
        Labelled {
            label: "Speed curve"
            visible: !!sc.field("moveEasing")
            Pick {
                objectName: "moveLayersEasing"
                width: 260
                label: "Speed curve"
                model: sc.field("moveEasing") ? sc.field("moveEasing").choices.map(c => ({ value: c.id, text: c.label })) : []
                want: Math.max(0, model.findIndex(x => x.value === sc.valueOf("moveEasing")))
                onChose: (v) => sc.setValue("moveEasing", v)
            }
        }
        Labelled {
            label: "Curve shape"
            visible: !!sc.field("moveFunction")
            Pick {
                objectName: "moveLayersFunction"
                width: 260
                label: "Curve shape"
                model: sc.field("moveFunction") ? sc.field("moveFunction").choices.map(c => ({ value: c.id, text: c.label })) : []
                want: Math.max(0, model.findIndex(x => x.value === sc.valueOf("moveFunction")))
                onChose: (v) => sc.setValue("moveFunction", v)
            }
        }
        Labelled {
            label: "Path bend"
            visible: !!sc.field("curve")
            UValueSlider {
                objectName: "moveLayersCurve"
                width: 320
                label: "Path bend (0 is a straight line)"
                from: sc.field("curve") ? sc.field("curve").min : -2
                to: sc.field("curve") ? sc.field("curve").max : 2
                stepSize: 0.1; decimals: 1
                value: sc.field("curve") ? sc.valueOf("curve") : 0
                onCommitted: (v) => { if (!sc.setValue("curve", v)) value = sc.valueOf("curve") }
            }
        }
        Labelled {
            label: "Zoom of layers that come or go"
            visible: !!sc.field("zoom")
            UValueSlider {
                objectName: "moveLayersZoom"
                width: 320
                label: "Zoom of layers that appear or disappear (0 is none)"
                from: sc.field("zoom") ? sc.field("zoom").min : 0
                to: sc.field("zoom") ? sc.field("zoom").max : 200
                stepSize: 1; decimals: 0
                value: sc.field("zoom") ? sc.valueOf("zoom") : 0
                onCommitted: (v) => { if (!sc.setValue("zoom", v)) value = sc.valueOf("zoom") }
            }
        }
    }

    // ---- probe (tests): settings-move-<field>:<value> sets one value as a click does
    function probe() {
        return { loaded: loaded, available: available, why: view ? view.why : null, on: switchOn, applied: appliedOn, state: stateText, info: info,
                 values: view ? view.values : null, durationMs: view ? view.durationMs : null, fields: settings.map(s => s.field) };
    }
    function probeAction(p) {
        const map = { "settings-move-ms": "durationMs", "settings-move-easing": "moveEasing", "settings-move-function": "moveFunction",
                      "settings-move-curve": "curve", "settings-move-zoom": "zoom" };
        const k = map[p[0]];
        if (!k) return false;
        const raw = p.slice(1).join(":");
        const num = k === "durationMs" || k === "curve" || k === "zoom";
        const v = raw === "default" ? null : num ? Number(raw) : raw;
        if (num && v !== null && !isFinite(v)) return false;
        return setValue(k, k === "durationMs" && v !== null ? Math.round(v) : v);
    }
}
