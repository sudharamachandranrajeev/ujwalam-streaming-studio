// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Show (D511, show presets S1+S2): automatic scenes. The switches are features (Save applies them, also
// while live); the scene roles, Pause / Resume and the pause minutes act on their own click
// (ui/api/auto-scenes, services/studio-ui/auto-scenes.mjs). Mirrors SettingsCamera.qml.
// D519 gameplay rotation card: range, ticked scenes, fixed timers, action switches and the motion rule save on their own
// click (ui/api/auto-scenes/rotation) and apply from the next switch; "Add gameplay scenes" adds the gameplay-rotation
// scene pack (ui/api/scene-templates/pack, off air, a second click adds nothing).
// D523 STREAM THEME card (theme packs TP4): the automatic theme and pack switches save with Save; the theme pick, Keep
// this theme and Shuffle now act on their own click (ui/api/theme, services/studio-ui/auto-theme.mjs), also while live.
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
    readonly property var roleNames: ({ "starting": "Starting soon", "lobby": "Lobby", "gameplay": "Gameplay", "post-match": "After the match", "brb": "Be right back", "ending": "Ending" })
    readonly property var stateNames: ({ "off-air": "off air", "starting": "starting", "lobby": "in the lobby", "match": "in a match", "post-match": "after a match", "brb": "away (BRB)", "ending": "ending" })

    // ---- D523 stream theme ----
    property var theme: null         // GET ui/api/theme: { on, current, source, locked, role, themes: [{ id, name, dark, kind, eligible, suited }], log }
    property string themeInfo: ""
    readonly property var kindNames: ({ "pack": "theme pack", "brand": "brand", "colour": "colours" })
    function loadTheme() {
        Api.get("ui/api/theme", (ok, b, err) => {
            if (!ok) { themeInfo = "Stream theme not available: " + err; return }
            theme = b; themeInfo = "";
        });
    }
    function themePost(route, body, done) {
        Api.post("ui/api/theme/" + route, body, (ok, b, err) => {
            if (!ok) { themeInfo = done + " not done: " + err; return }
            if (b && b.theme) theme = b.theme;
            themeInfo = "";
        });
        return true;
    }
    function themeChoices() {
        const list = theme && Array.isArray(theme.themes) ? theme.themes : [];
        return [{ value: "", text: "Each overlay's own look" }].concat(list.map(t => ({ value: t.id,
            text: t.name + " (" + (kindNames[t.kind] || t.kind) + (t.dark ? "" : ", light") + (t.suited ? ", suits your game" : "") + ")" })));
    }
    // Settings previews while the studio runs (D527): the info panel in one theme, opened in the browser (127.0.0.1
    // only, never on air), without changing the stream theme
    property string lastThemePreview: ""
    function previewTheme(id, cv) {
        Api.get("ui/api/overlay-preview?page=theme&id=" + encodeURIComponent(id) + "&canvas=" + cv, (ok, b, err) => {
            if (!ok) { lastThemePreview = b && b.error ? b.error : "failed"; themeInfo = b && b.text ? b.text : "Preview not opened: " + err; return }
            lastThemePreview = Api.openOverlayPreview(b.url);
            themeInfo = lastThemePreview === "opened" || lastThemePreview === "headless" ? "Preview " + cv.toUpperCase() + " opened in your browser (not on air). The stream theme did not change." : "The preview could not be opened.";
        });
    }
    function themeIndex() {
        if (!theme || !theme.current) return 0;
        return Math.max(0, (theme.themes || []).findIndex(t => t.id === theme.current) + 1);
    }

    function load() {
        loadTheme();
        const g = ++gen;
        Api.get("ui/api/auto-scenes", (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = "Automatic scenes not available: " + err; return }
            scenes = Array.isArray(b.scenes) ? b.scenes : [];
            view = b.view || null;
            pauseMinutes = typeof b.pauseMinutes === "number" ? b.pauseMinutes : 5;
            if (b.pauseRange) pauseRange = b.pauseRange;
            endingHoldSec = typeof b.endingHoldSec === "number" ? b.endingHoldSec : 20;
            rot = b.rotation || null;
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
            hint: "Ujwalam follows your stream and your game and puts the right scene on air with its transition. If you click a scene yourself, automatic switching pauses for " + show.pauseMinutes + " minutes so your choice stays on screen (click Resume to turn it back on sooner). It never switches while a camera pop, a SITREP card or a kill chain is on screen."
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
        title: "STREAM THEME"
        objectName: "streamThemeCard"
        Quiet { text: "The colours of every Ujwalam overlay on stream, horizontal and vertical together. Pick one, or let Ujwalam change it while live." }
        FeatureSwitch {
            box: show.box; fid: "theme-auto"
            text: "Change the theme by itself while live"
            hint: "Picks a dark theme that suits your game and the colours of the game picture, never one of the last two. It waits at least 10 minutes between changes, never cuts into a camera pop or SITREP card, and in a match changes only with a scene switch. Light themes are left out of the lobby and matches."
        }
        FeatureSwitch {
            box: show.box; fid: "theme-pack-solar-obsidian"
            text: "Solar Obsidian theme"
            hint: "Obsidian glass and machined carbon with a solar-amber light and a cyan tick. Off: not offered and never picked."
        }
        FeatureSwitch {
            box: show.box; fid: "theme-pack-geiger-bunker"
            text: "Geiger Bunker theme"
            hint: "Rusted riveted steel, hazard amber, radioactive green and cyan edge light. Off: not offered and never picked."
        }
        FeatureSwitch {
            box: show.box; fid: "theme-pack-clips"
            text: "Theme pack clips"
            hint: "With a pack theme on stream, elements also play the pack's animated plates, scene switches use the pack's stinger and the Ambient page shows its background motion. Needs the pack clips made on this PC; anything missing keeps the shared look."
        }
        Quiet { // what of the live pack falls back to the shared look, and why (ui/api/theme packNotes; none while off)
            objectName: "themePackNotes"
            visible: show.theme !== null && (show.theme.packNotes || []).length > 0
            textFormat: Text.PlainText
            text: show.theme ? (show.theme.packNotes || []).join("\n") : ""
        }
        PickBox {
            objectName: "streamThemePick"
            width: Math.min(parent.width, 480)
            label: "Stream theme now"
            enabled: show.theme !== null
            model: show.themeChoices()
            want: show.themeIndex()
            onChose: (v) => show.themePost("set", { theme: v === "" ? null : v }, "Theme change")
        }
        Flow {
            objectName: "streamThemeSwatches"
            width: parent.width
            spacing: Theme.sp.m
            visible: show.theme !== null && (show.theme.themes || []).length > 0
            Repeater {
                model: show.theme ? (show.theme.themes || []) : []
                delegate: Row {
                    id: tsw
                    required property var modelData
                    spacing: Theme.sp.s
                    Rectangle { // the theme's own accent colour (data/overlay-themes), so each theme can be told apart
                        objectName: "streamThemeSwatch:" + tsw.modelData.id
                        width: 22; height: 22
                        anchors.verticalCenter: parent.verticalCenter
                        radius: Theme.radiusSmall
                        color: tsw.modelData.accent || Theme.c.field
                        border.color: Theme.c.border
                        border.width: 1
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: tsw.modelData.name
                        textFormat: Text.PlainText
                        color: Theme.c.text
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    UButton { objectName: "streamThemePreviewH:" + tsw.modelData.id; text: "Preview H"; tip: "Opens the info panel in this theme in your browser, horizontal. The stream theme does not change; nothing goes on air."; onClicked: show.previewTheme(tsw.modelData.id, "h") }
                    UButton { objectName: "streamThemePreviewV:" + tsw.modelData.id; text: "Preview V"; tip: "Opens the info panel in this theme in your browser, vertical. The stream theme does not change; nothing goes on air."; onClicked: show.previewTheme(tsw.modelData.id, "v") }
                }
            }
        }
        Row {
            spacing: Theme.sp.m
            USwitch {
                objectName: "streamThemeLock"
                wrap: false
                enabled: show.theme !== null
                text: show.theme && show.theme.locked ? "Keep this theme: on" : "Keep this theme: off"
                checked: show.theme !== null && show.theme.locked === true
                onToggled: show.themePost("lock", { locked: checked }, "Keep this theme")
            }
            UButton {
                objectName: "streamThemeShuffle"
                text: "Shuffle now"
                enabled: show.theme !== null
                tip: "Picks another theme at once, the same way the automatic change does."
                onClicked: show.themePost("shuffle", {}, "Shuffle")
            }
        }
        Quiet {
            objectName: "streamThemeState"
            textFormat: Text.PlainText
            text: !show.theme ? "" : (show.theme.current ? "Now: " + ((show.theme.themes || []).find(t => t.id === show.theme.current) || { name: show.theme.current }).name + (show.theme.source === "auto" ? ", picked automatically." : ", your pick.") : "Now: each overlay's own look.")
        }
        Quiet { objectName: "streamThemeInfo"; visible: text !== ""; text: show.themeInfo }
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

    // ---- Gameplay rotation: switches between gameplay scenes during a match; each change saves on its own click and
    // the next automatic decision uses it (no restart). The on/off switch saves with Save, like the others.
    property var rot: null           // { on, minSec, maxSec, limits, timerLimits, holdLimits, scenes, timers, actions, motion }
    property string rotInfo: ""
    property bool adding: false
    readonly property var rotScenes: rot && Array.isArray(rot.scenes) ? rot.scenes : []
    readonly property bool rotPresent: rotScenes.some(s => !!s.tag)
    readonly property var tagNames: ({ "full-game": "Full game", "face": "Face focus", "camera-big": "Camera big", "pip": "Picture in picture", "cinematic": "Cinematic" })

    function saveRot(body, what) {
        if (!loaded || !rot) return false;
        const g = gen;
        Api.post("ui/api/auto-scenes/rotation", body, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { rotInfo = (b && b.text) ? b.text : what + " not saved: " + err; load(); return }
            rot = b.rotation;
            rotInfo = what + " saved. It applies from the next switch.";
        });
        return true;
    }
    function setRange(lo, hi) { return saveRot({ minSec: lo, maxSec: hi }, "Time between switches") }
    function tick(id, on) {
        if (!rotScenes.some(s => s.id === id)) return false;
        return saveRot({ scenes: rotScenes.filter(s => s.id === id ? on : s.on).map(s => s.id) }, "Rotation scenes");
    }
    function timerList() { return rot && Array.isArray(rot.timers) ? rot.timers.map(t => ({ scene: t.scene, everySec: t.everySec, forSec: t.forSec })) : [] }
    function addTimer() {
        if (!rot || rotScenes.length === 0 || timerList().length >= rot.timerLimits.max) return false;
        const L = rot.timerLimits;
        const every = Math.min(L.everyMaxSec, Math.max(L.everyMinSec, 300));
        return saveRot({ timers: timerList().concat([{ scene: rotScenes[0].id, everySec: every, forSec: Math.min(L.forMaxSec, Math.max(L.forMinSec, 20), every - 1) }]) }, "Fixed timers");
    }
    function setTimer(i, key, v) {
        const list = timerList();
        if (i < 0 || i >= list.length) return false;
        list[i][key] = v;
        return saveRot({ timers: list }, "Fixed timers");
    }
    function removeTimer(i) {
        const list = timerList();
        if (i < 0 || i >= list.length) return false;
        list.splice(i, 1);
        return saveRot({ timers: list }, "Fixed timers");
    }
    function setAction(id, part) { const a = {}; a[id] = part; return saveRot({ actions: a }, "Action switch") }
    function sceneChoices() { return rotScenes.map(s => ({ value: s.id, text: s.name })) }
    function ruleChoices(tag) {
        const own = rotScenes.find(s => s.tag === tag);
        return [{ value: "", text: own ? "Its own scene (" + own.name + ")" : "Its own scene (add the gameplay scenes)" }].concat(sceneChoices());
    }
    function ruleIndex(r) { return r.picked ? Math.max(0, rotScenes.findIndex(s => s.id === r.scene) + 1) : 0 }
    function addScenes() {
        if (!loaded || adding) return false;
        if (box.store && box.store.live) { rotInfo = "Scenes are added off air only. End the stream first."; return false; }
        adding = true;
        rotInfo = "Adding the gameplay scenes...";
        Api.post("ui/api/scene-templates/pack", { pack: "gameplay-rotation" }, (ok, r, err) => {
            adding = false;
            if (box.store) { box.store.loadScenes(); if (box.store.edit) box.store.edit.loadEdits(); }
            if (!ok) {
                rotInfo = r && r.error === "pack-present" ? "Nothing was added: your gameplay scenes are in this project already." :
                          r && r.error === "live-locked" ? "Scenes are added off air only. End the stream first." : "Not added: " + ((r && (r.text || r.error)) || err);
                load();
                return;
            }
            const n = r.scenes ? r.scenes.length : 0;
            rotInfo = "Added " + n + " gameplay scenes next to your own. They take part in the rotation." + (r.saved ? "" : " Not saved to the project file: the change is live only.");
            load();
        });
        return true;
    }

    component Labelled: Row {
        property string label: ""
        spacing: Theme.sp.m
        Text {
            width: 220
            anchors.verticalCenter: parent.verticalCenter
            text: parent.label
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
    }
    // a number box that follows the page's value after the user typed one (as PickBox)
    component NumBox: USpin {
        id: nb
        property int want: 0
        Binding { target: nb; property: "value"; value: nb.want }
    }

    UCard {
        title: "GAMEPLAY ROTATION"
        objectName: "rotationCard"
        FeatureSwitch {
            box: show.box; fid: "auto-scenes-rotation"
            text: "Switch between gameplay scenes during a match"
            hint: "In a match the scene changes by itself at a random time to another ticked gameplay scene, never the same one twice in a row. A kill streak, a death or a win puts its own scene on for a few seconds. When the game moves a lot, the full game stays on. Pause, a scene click and the stream brake stop it as they stop the other switches."
        }
        Row {
            spacing: Theme.sp.s
            UButton {
                objectName: "rotationAddScenes"
                text: show.rotPresent ? "Gameplay scenes added" : "Add gameplay scenes"
                enabled: show.loaded && !show.adding && !show.rotPresent
                tip: "Adds five new scenes on both canvases: Full game, Face focus, Camera big, Picture in picture and Cinematic. Your own scenes stay as they are. They share their layers, so Move glides between them."
                onClicked: show.addScenes()
            }
        }
        Labelled {
            label: "Time between switches"
            NumBox {
                objectName: "rotationMin"
                label: "Shortest time between switches, in seconds"
                suffix: " s"
                from: show.rot ? show.rot.limits.minSec : 5
                to: show.rot ? show.rot.limits.maxSec : 1800
                want: show.rot ? show.rot.minSec : 30
                enabled: show.loaded && !!show.rot
                onValueModified: { if (value <= show.rot.maxSec) show.setRange(value, show.rot.maxSec); else value = show.rot.minSec }
            }
            Text { anchors.verticalCenter: parent.verticalCenter; text: "to"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.body }
            NumBox {
                objectName: "rotationMax"
                label: "Longest time between switches, in seconds"
                suffix: " s"
                from: show.rot ? show.rot.limits.minSec : 5
                to: show.rot ? show.rot.limits.maxSec : 1800
                want: show.rot ? show.rot.maxSec : 120
                enabled: show.loaded && !!show.rot
                onValueModified: { if (value >= show.rot.minSec) show.setRange(show.rot.minSec, value); else value = show.rot.maxSec }
            }
        }
        Quiet { text: "Each switch comes at a random time between these two." }

        Text { text: "Scenes in the rotation"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; font.bold: true }
        Quiet { text: "Ticked scenes take turns during a match. The added gameplay scenes are ticked at first." }
        Flow {
            width: parent ? parent.width : 0
            spacing: Theme.sp.m
            Repeater {
                model: show.rotScenes
                delegate: UCheckbox {
                    required property var modelData
                    objectName: "rotationTick:" + modelData.id
                    text: modelData.name
                    checked: modelData.on === true
                    enabled: show.loaded
                    onToggled: show.tick(modelData.id, checked)
                }
            }
        }
        Quiet { visible: show.loaded && show.rotScenes.length === 0; text: "No scenes in this project yet." }

        Text { text: "Fixed timers"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; font.bold: true }
        Quiet { text: "Show a scene for a while every so often, then the rotation goes on. For example your camera scene for 20 seconds every 5 minutes." }
        Repeater {
            model: show.rot ? show.rot.timers : []
            delegate: Flow {
                width: parent ? parent.width : 0
                required property var modelData
                required property int index
                spacing: Theme.sp.s
                PickBox {
                    objectName: "rotationTimerScene:" + index
                    width: 240
                    label: "Scene of timer " + (index + 1)
                    model: show.sceneChoices()
                    want: Math.max(0, model.findIndex(x => x.value === modelData.scene))
                    onChose: (v) => show.setTimer(index, "scene", v)
                }
                Row { spacing: Theme.sp.s
                Text { anchors.verticalCenter: parent.verticalCenter; text: "every"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.body }
                NumBox {
                    objectName: "rotationTimerEvery:" + index
                    label: "Every how many seconds"
                    suffix: " s"
                    from: show.rot.timerLimits.everyMinSec; to: show.rot.timerLimits.everyMaxSec
                    want: modelData.everySec
                    onValueModified: show.setTimer(index, "everySec", value)
                }
                }
                Row { spacing: Theme.sp.s
                Text { anchors.verticalCenter: parent.verticalCenter; text: "for"; color: Theme.c.muted; font.family: Theme.family; font.pixelSize: Theme.ty.body }
                NumBox {
                    objectName: "rotationTimerFor:" + index
                    label: "For how many seconds"
                    suffix: " s"
                    from: show.rot.timerLimits.forMinSec; to: show.rot.timerLimits.forMaxSec
                    want: modelData.forSec
                    onValueModified: show.setTimer(index, "forSec", value)
                }
                }
                UButton {
                    objectName: "rotationTimerRemove:" + index
                    text: "Remove"
                    tip: "Removes this timer."
                    onClicked: show.removeTimer(index)
                }
            }
        }
        UButton {
            objectName: "rotationTimerAdd"
            text: "Add timer"
            enabled: show.loaded && !!show.rot && show.rotScenes.length > 0 && show.rot.timers.length < show.rot.timerLimits.max
            tip: "Adds a timer: the first scene every 5 minutes for 20 seconds. Change the scene and the times in its row."
            onClicked: show.addTimer()
        }

        Text { text: "Switches on game action"; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; font.bold: true }
        Quiet { text: "When this happens in the game, its scene goes on for the set seconds, then the rotation goes on. A game action can switch a few seconds after another switch; the random switches wait longer between scenes. An action that cannot switch at once (paused, brake, a card on screen) is skipped, not shown late." }
        Repeater {
            model: show.rot ? show.rot.actions : []
            delegate: Flow {
                width: parent ? parent.width : 0
                required property var modelData
                spacing: Theme.sp.s
                UCheckbox {
                    objectName: "rotationAction:" + modelData.id
                    width: Math.min(Math.max(220, implicitWidth), parent.width)
                    text: modelData.id === "kill-streak" ? "Kill streak (" + modelData.minCount + " kills in a row)" : modelData.label
                    checked: modelData.on === true
                    enabled: show.loaded
                    onToggled: show.setAction(modelData.id, { on: checked })
                }
                PickBox {
                    objectName: "rotationActionScene:" + modelData.id
                    width: 280
                    label: "Scene for " + modelData.label
                    model: show.ruleChoices(modelData.tag)
                    want: show.ruleIndex(modelData)
                    onChose: (v) => show.setAction(modelData.id, { scene: v === "" ? null : v })
                }
                NumBox {
                    objectName: "rotationActionHold:" + modelData.id
                    label: "Seconds the scene stays on"
                    suffix: " s"
                    from: show.rot.holdLimits.minSec; to: show.rot.holdLimits.maxSec
                    want: modelData.holdSec
                    onValueModified: show.setAction(modelData.id, { holdSec: value })
                }
            }
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.s
            UCheckbox {
                objectName: "rotationMotion"
                width: Math.min(Math.max(220, implicitWidth), parent.width)
                text: "Lots of motion keeps this scene"
                checked: !!show.rot && show.rot.motion.on === true
                enabled: show.loaded && !!show.rot
                tip: "While the game picture moves a lot, this scene stays on and the timers wait. It needs live clips running, which measure the picture."
                onToggled: show.saveRot({ motion: { on: checked } }, "Motion switch")
            }
            PickBox {
                objectName: "rotationMotionScene"
                width: 280
                label: "Scene while the game moves a lot"
                enabled: show.loaded && !!show.rot
                model: show.ruleChoices(show.rot ? show.rot.motion.tag : "full-game")
                want: show.rot ? show.ruleIndex(show.rot.motion) : 0
                onChose: (v) => show.saveRot({ motion: { scene: v === "" ? null : v } }, "Motion switch")
            }
        }
        Quiet { objectName: "rotationInfo"; text: show.rotInfo !== "" ? show.rotInfo : " " }
    }

    // ---- probe (tests): settings-rot-range:<min>:<max>, settings-rot-tick:<scene>:<on|off>, settings-rot-timer-add,
    // settings-rot-timer:<i>:<scene|everySec|forSec>:<value>, settings-rot-timer-remove:<i>, settings-rot-action:<id>:<on|off>,
    // settings-rot-action-hold:<id>:<sec>, settings-rot-add-scenes
    function probe() {
        return { loaded: loaded, rot: rot, info: rotInfo, present: rotPresent, adding: adding, themePreview: lastThemePreview }
    }
    function probeAction(p) {
        const on = (v) => v === "on" || v === "1";
        switch (p[0]) {
        case "settings-rot-range": return setRange(Number(p[1]), Number(p[2]));
        case "settings-rot-tick": return tick(p[1], on(p[2]));
        case "settings-rot-timer-add": return addTimer();
        case "settings-rot-timer": return setTimer(Number(p[1]), p[2], p[2] === "scene" ? p[3] : Number(p[3]));
        case "settings-rot-timer-remove": return removeTimer(Number(p[1]));
        case "settings-rot-action": return setAction(p[1], { on: on(p[2]) });
        case "settings-rot-action-hold": return setAction(p[1], { holdSec: Number(p[2]) });
        case "settings-rot-add-scenes": return addScenes();
        }
        return false;
    }
}
