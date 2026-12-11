// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Show (D511, show presets S1+S2): automatic scenes. The switches are features (Save applies them, also
// while live); the scene roles, Pause / Resume and the pause minutes act on their own click
// (ui/api/auto-scenes, services/studio-ui/auto-scenes.mjs). Mirrors SettingsCamera.qml.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: show
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    property bool loaded: false
    property int gen: 0
    property var scenes: []          // [{ id, name, role, from, guess }]
    property var view: null          // { state, paused, userPaused, pausedUntilMs, onAirRole, endingStopsAtMs }
    property int pauseMinutes: 5
    property var pauseRange: ({ min: 1, max: 60 })
    property int endingHoldSec: 20
    property string info: ""
    readonly property var roleNames: ({ "starting": "Starting soon", "lobby": "Lobby", "gameplay": "Gameplay", "brb": "Be right back", "ending": "Ending" })
    readonly property var stateNames: ({ "off-air": "off air", "starting": "starting", "lobby": "in the lobby", "match": "in a match", "post-match": "after a match", "brb": "away (BRB)", "ending": "ending" })

    function load() {
        const g = ++gen;
        Api.get("ui/api/auto-scenes", (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Automatic scenes not available: " + err; return }
            scenes = Array.isArray(b.scenes) ? b.scenes : [];
            view = b.view || null;
            pauseMinutes = typeof b.pauseMinutes === "number" ? b.pauseMinutes : 5;
            if (b.pauseRange) pauseRange = b.pauseRange;
            endingHoldSec = typeof b.endingHoldSec === "number" ? b.endingHoldSec : 20;
            info = "";
            loaded = true;
        });
    }
    function setRole(scene, role) {
        if (!loaded) return false;
        const g = gen;
        Api.post("ui/api/auto-scenes/role", { scene: scene, role: role }, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Role not saved: " + err; return }
            if (Array.isArray(b.scenes)) scenes = b.scenes;
            info = "";
        });
        return true;
    }
    function pauseOrResume() {
        if (!loaded) return false;
        const paused = view && view.paused === true;
        Api.post(paused ? "ui/api/auto-scenes/resume" : "ui/api/auto-scenes/pause", {}, (ok, b, err) => {
            if (!ok) { info = (paused ? "Not resumed: " : "Not paused: ") + err; return }
            view = b.view || view;
            info = "";
        });
        return true;
    }
    function setPauseMinutes(m) {
        if (!loaded) return false;
        Api.post("ui/api/auto-scenes/settings", { pauseMinutes: m }, (ok, b, err) => {
            if (!ok) { info = "Pause time not saved: " + err; return }
            pauseMinutes = b.pauseMinutes;
            info = "";
        });
        return true;
    }
    function roleChoices(s) {
        const guess = s.guess ? roleNames[s.guess] : "none";
        return [{ value: "auto", text: "Guess (" + guess + ")" }, { value: "", text: "No role" }]
            .concat(Object.keys(roleNames).map(r => ({ value: r, text: roleNames[r] })));
    }
    function roleIndex(s) {
        if (s.from !== "user") return 0;
        if (s.role === null) return 1;
        return Math.max(0, Object.keys(roleNames).indexOf(s.role) + 2);
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    // a box that follows the page's value even after the user picked one (a picked value breaks a plain binding)
    component PickBox: UCombo {
        id: pb
        property int want: 0
        Binding { target: pb; property: "currentIndex"; value: pb.want }
    }

    UCard {
        title: "AUTOMATIC SCENES"
        objectName: "autoScenesCard"
        FeatureSwitch {
            box: show.box; fid: "auto-scenes"
            text: "Switch scenes by themselves while live"
            hint: "Ujwalam follows your stream and your game and puts the scene with the right role on air, with its transition. A scene you click wins: switching then waits " + show.pauseMinutes + " minutes. It never switches while a camera pop, a SITREP card or a kill chain is on screen."
        }
        FeatureSwitch {
            box: show.box; fid: "auto-scenes-starting"
            text: "Starting soon when you go live"
            hint: "Your Starting soon scene goes on air when the stream starts, then the lobby or gameplay scene follows after about 2 minutes."
        }
        FeatureSwitch {
            box: show.box; fid: "auto-scenes-match"
            text: "Lobby and gameplay follow the game"
            hint: "Your first kill or death in a match brings the gameplay scene; a win, loss or MVP brings the lobby scene back after the result."
        }
        FeatureSwitch {
            box: show.box; fid: "auto-scenes-brb"
            text: "Be right back when you step away"
            hint: "Your BRB scene when the game picture stays still and your mic stays quiet for a few minutes, back when you return. The quiet mic level is measured on your next stream first, so it does not switch for now."
        }
        FeatureSwitch {
            box: show.box; fid: "brb-highlights"
            text: "Highlights on the BRB scene"
            hint: "The BRB highlights scene plays your own highlight reels one after another, with a follow ask and your socials. Add the scene from the scene templates."
        }
        FeatureSwitch {
            box: show.box; fid: "auto-scenes-ending"
            text: "Ending scene when you end the stream"
            hint: "Stop puts your Ending scene on air and the stream stops " + show.endingHoldSec + " seconds later. Click Stop again to stop at once."
        }
        Row {
            spacing: Theme.sp.s
            UButton {
                objectName: "autoScenesPause"
                text: show.view && show.view.paused ? "Resume automatic scenes" : "Pause automatic scenes"
                enabled: show.loaded
                tip: "Pause: no automatic switch until you click Resume or the stream ends. Resume also ends the wait after a scene click."
                onClicked: show.pauseOrResume()
            }
            PickBox {
                objectName: "autoScenesPauseMinutes"
                width: 220
                label: "Wait after a scene click"
                enabled: show.loaded
                model: [1, 2, 3, 5, 10, 15, 30, 60].filter(m => m >= show.pauseRange.min && m <= show.pauseRange.max)
                    .map(m => ({ value: m, text: "Wait " + m + " min after a click" }))
                want: Math.max(0, model.findIndex(x => x.value === show.pauseMinutes))
                onChose: (v) => show.setPauseMinutes(v)
            }
        }
        Quiet {
            objectName: "autoScenesState"
            text: !show.view ? "" : "Now: " + (show.stateNames[show.view.state] || show.view.state) +
                (show.view.userPaused ? ". Paused until you click Resume." : show.view.paused ? ". Waiting after your scene click." : ".")
        }
        Quiet { objectName: "autoScenesInfo"; visible: text !== ""; text: show.info }
    }

    UCard {
        title: "SCENE ROLES"
        objectName: "autoScenesRoles"
        Quiet { text: "Which scene plays which part of your show. Scenes made from a template know their role; others are guessed from their name. Pick a role to change it; it saves at once." }
        Repeater {
            model: show.scenes
            delegate: Row {
                required property var modelData
                spacing: Theme.sp.m
                Text {
                    width: 260
                    anchors.verticalCenter: parent.verticalCenter
                    text: modelData.name
                    elide: Text.ElideRight
                    color: Theme.c.text
                    font.family: Theme.family
                    font.pixelSize: Theme.ty.body
                }
                PickBox {
                    objectName: "autoScenesRole:" + modelData.id
                    width: 260
                    label: "Role of " + modelData.name
                    enabled: show.loaded
                    model: show.roleChoices(modelData)
                    want: show.roleIndex(modelData)
                    onChose: (v) => show.setRole(modelData.id, v === "" ? null : v)
                }
            }
        }
        Quiet { visible: show.loaded && show.scenes.length === 0; text: "No scenes in this project yet." }
    }
}
