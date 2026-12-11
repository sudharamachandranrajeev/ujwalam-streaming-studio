// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Camera (D491): camera pops have their own page. They were a card low on Settings > Chat & bots (D487),
// under Spoken chat, and the user could not find them. The switches are features (Save applies them, also while live);
// the camera layer and "Set from my voice" act on their own click. POP EFFECTS: one switch per way the camera comes
// in; the studio picks one of the switched-on ones at random for each pop. BIG MOMENTS (D491 c): the spotlight and the
// vertical takeover, on a chat message or a saved kill chain at most once every 2 minutes, the freeze-zoom on a saved
// kill chain (D491 d), and the game layer they act on.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: cam
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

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
    property var cpDecider: null           // D491: false = nothing can pop the camera in now (it stays on screen)
    property string cpInfo: ""
    property var cpGameChoices: []         // D491 c: [{id, name, scene}] layers that can be the game (not the camera)
    property string cpGameChosen: ""       // "" = the known game layers (game capture device or the scene's game)
    property int cpGameLayers: 0           // how many layers the spotlight dims now (0: none known)
    property string cpGamePick: "none"     // D491 d: none | picked | camera (the pick is the camera now) | missing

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
            cpDecider = typeof b.decider === "boolean" ? b.decider : null;
            cpGameChoices = Array.isArray(b.gameChoices) ? b.gameChoices : [];
            cpGameChosen = typeof b.gameChosen === "string" ? b.gameChosen : "";
            cpGameLayers = typeof b.gameLayers === "number" ? b.gameLayers : 0;
            cpGamePick = typeof b.gamePick === "string" ? b.gamePick : "none";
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
    function setGameLayer(id) {
        if (!cpLoaded) return false;
        const g = cpGen;
        Api.post("ui/api/campop/game", { layer: id === "" ? null : id }, (ok, b, err) => {
            if (g !== cpGen) return;
            if (!ok) { cpInfo = "Game layer not saved: " + err; return }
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

    UCard {
        title: "CAMERA POPS"
        objectName: "campopCard"
        FeatureSwitch {
            box: cam.box; fid: "campop"
            text: "Camera pops in when you talk or chat is busy"
            hint: "Hides your camera until something happens, then brings it in, keeps it up 5 seconds and takes it away. Each new trigger keeps it up 5 seconds longer."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-voice"
            text: "Pop when I talk"
            hint: "Your voice above your voice level pops the camera. Only the mic level is read; nothing is recorded."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-chat-message"
            text: "Pop on each chat message"
            hint: "Every chat message on any platform pops the camera. The message text is never read."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-chat-burst"
            text: "Pop when chat is busy"
            hint: "5 chat messages inside 10 seconds pop the camera."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-random"
            text: "Pop now and then"
            hint: "Pops the camera at random, about once every 12 minutes, so a quiet stream still shows you."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-always-visible"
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
                    enabled: cam.cpLoaded
                    model: [{ value: "", text: cam.cpFrom === "preset" || cam.cpChosen !== "" ? "The scene's own camera layer" : "None found: pick your camera" }]
                        .concat(cam.cpChoices.map(c => ({ value: c.id, text: c.name + " (" + c.scene + ")" })))
                    want: Math.max(0, cam.cpChoices.findIndex(c => c.id === cam.cpChosen) + 1)
                    onChose: (v) => cam.setCamLayer(v)
                }
            }
            Field {
                label: "Voice level: " + (cam.cpLevel !== null ? "set from your voice (" + cam.cpLevel + ")" : "standard (" + (cam.cpDefault !== null ? cam.cpDefault : "?") + ")")
                width: 330
                UButton {
                    objectName: "campopVoice"
                    text: cam.cpListening ? "Listening..." : "Set from my voice"
                    enabled: cam.cpLoaded && !cam.cpListening
                    tip: "Listens to your Mic for " + Math.round(cam.cpSampleMs / 1000) + " seconds while you talk normally, then sets the level that pops the camera. Only the level is measured; no sound is kept."
                    onClicked: cam.setFromVoice()
                }
            }
        }
        Quiet {
            objectName: "campopState"
            text: cam.cpLayers > 0 ? "The pop moves " + cam.cpLayers + (cam.cpLayers === 1 ? " camera layer." : " camera layers (one per canvas).")
                : "No camera layer found in this project: pick your camera layer above."
        }
        // D491: the camera is left on screen while the studio cannot pop it (it was hidden for a whole stream once)
        Quiet {
            objectName: "campopDecider"
            visible: cam.cpDecider === false
            text: "Camera pops are paused: the overlay helper is not running, so your camera stays on screen. Restart the studio if this stays."
        }
        Quiet { objectName: "campopInfo"; visible: text !== ""; text: cam.cpInfo }
    }

    UCard {
        title: "POP EFFECTS"
        objectName: "campopFxCard"
        Quiet { text: "How your camera comes in. Each pop uses one of the effects that are on, picked at random. With all off, it grows in." }
        UButton { // L2 (D517): speed, size and strength of each pop, and which pop plays
            objectName: "popLooksLink"
            text: "Customise look"
            onClicked: cam.box.page = "Camera pop looks"
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-grow"
            text: "Grow in"
            hint: "The camera grows from a little smaller to full size in a few quick steps, then shrinks away."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-punch"
            text: "Zoom punch and shake"
            hint: "The camera punches in a little too big, settles with a short shake, then zooms out."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-flip"
            text: "Flip in and swing"
            hint: "The camera flips in like a card turning over, swings gently while it is up, then flips away."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-neon"
            text: "Neon frame and glow"
            hint: "The camera grows in with a glowing neon edge in your accent colour. The glow fades in and out once; it never flashes. Square and rectangle cameras only: a round or masked camera just grows in."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-bounce"
            text: "Voice bounce"
            hint: "The camera grows in, then gets a little bigger and lifts a little as you talk. Smooth, never jittery."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-squash"
            text: "Squash and stretch"
            hint: "The camera lands like a cartoon: squashed wide, stretched tall, then still. It leaves with a plain shrink."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-slide"
            text: "Slide in from the edge"
            hint: "The camera slides in from the nearest screen edge and back out. A camera far from every edge grows in instead."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-rim"
            text: "Voice rim"
            hint: "The camera grows in with a glowing edge that gets brighter as you talk and fainter when you are quiet. Only the mic level is read."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-tilt"
            text: "Card tilt"
            hint: "The camera turns in like a trading card, sways gently with a soft light sweep across it, then shrinks away. It stays inside its own box."
        }
    }

    UCard {
        title: "BIG MOMENTS"
        objectName: "campopSpotCard"
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-spotlight"
            text: "Spotlight on big moments"
            hint: "On a chat message or a kill chain, your camera pops and the game picture dims gently for a few seconds. Alerts, overlays and other cameras never dim. At most once every 2 minutes."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-takeover"
            text: "Camera takeover on big moments (vertical)"
            hint: "On the same big moments, your camera grows over the game on the vertical canvas for about 3 seconds, then goes back. It never covers counters, banners or other info. At most once every 2 minutes."
        }
        FeatureSwitch {
            box: cam.box; fid: "campop-fx-freeze"
            text: "Freeze and zoom on a kill chain"
            hint: "When a kill chain is saved, the game picture freezes for about 2 seconds and zooms in a little while your camera pops, then fades back to the live game. At most once every 30 seconds."
        }
        Field {
            label: "Game layer:"
            width: 330
            PickBox {
                objectName: "campopGame"
                width: parent.width
                label: "Game layer"
                enabled: cam.cpLoaded
                model: [{ value: "", text: "The game capture (found by the studio)" }]
                    .concat(cam.cpGameChoices.map(c => ({ value: c.id, text: c.name + " (" + c.scene + ")" })))
                want: Math.max(0, cam.cpGameChoices.findIndex(c => c.id === cam.cpGameChosen) + 1)
                onChose: (v) => cam.setGameLayer(v)
            }
        }
        Quiet {
            objectName: "campopGameState"
            visible: cam.cpLoaded
            text: (cam.cpGamePick === "camera" ? "The game layer you picked is your camera now, so the studio uses the game capture it found. "
                    : cam.cpGamePick === "missing" ? "The game layer you picked is gone, so the studio uses the game capture it found. " : "")
                + (cam.cpGameLayers > 0 ? "Big moments act on " + cam.cpGameLayers + (cam.cpGameLayers === 1 ? " game layer." : " game layers (one per canvas).")
                : "No game layer found: big moments leave the game alone. Pick your game layer above.")
        }
    }

    // ---- probe (tests) ----
    function probe() {
        return { campopLoaded: cpLoaded, campopLayers: cpLayers, campopFrom: cpFrom, campopLevel: cpLevel, campopListening: cpListening,
            campopDecider: cpDecider, campopInfo: cpInfo, campopGameLayers: cpGameLayers, campopGameChosen: cpGameChosen, campopGamePick: cpGamePick };
    }
    // campop-voice | campop-layer:<id> | campop-game:<id>
    function probeAction(p) {
        const a = p[0], arg = p[1];
        if (a === "campop-voice") return setFromVoice();
        if (a === "campop-layer") return setCamLayer(arg || "");
        if (a === "campop-game") return setGameLayer(arg || "");
        return false;
    }
}
