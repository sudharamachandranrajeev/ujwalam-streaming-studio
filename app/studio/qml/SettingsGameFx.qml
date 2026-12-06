// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Game effects (D493, gameplay live-fx plan 2026-12-06, wave 1): the live game effects. The switches are
// features (Save applies them, also while live). LOOKS: the matched colour sets; with more than one on, the studio picks
// one at random per stream (or per moment). "Add game effects to this scene" acts on its own click: it puts the
// "Live FX H" and "Live FX V" layers on top of the active scene (not while live).
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: gfx
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    property bool lfLoaded: false
    property int lfGen: 0
    property bool lfH: false               // the active scene has the Live FX H layer
    property bool lfV: false
    property bool lfAdding: false
    property string lfInfo: ""

    function load() {
        const g = ++lfGen;
        Api.get("ui/api/livefx", (ok, b, err) => {
            if (g !== lfGen) return;
            if (!ok) { lfInfo = "Game effects not available: " + err; return }
            lfH = b.canvases && b.canvases.H === true;
            lfV = b.canvases && b.canvases.V === true;
            lfLoaded = true;
        });
    }
    function addLayers() {
        if (lfAdding) return false;
        lfAdding = true;
        const g = lfGen;
        Api.post("ui/api/livefx/add-layers", {}, (ok, b, err) => {
            lfAdding = false;
            if (g !== lfGen) return;
            if (!ok) { lfInfo = "Layers not added: " + err; return }
            lfInfo = typeof b.note === "string" ? b.note : (b.added > 0 ? "Added." : "");
            load();
        });
        return true;
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    UCard {
        title: "GAME EFFECTS"
        objectName: "livefxCard"
        FeatureSwitch {
            box: gfx.box; fid: "live-fx"
            text: "Effects that react to your game while live"
            hint: "When the studio saves a kill chain, the screen reacts: the hype meter rises, a big moment gets the takeover, any other chain a short burst, then its replay. Your voice callout words land as big letters. Effects take turns and never stack."
        }
        Flow {
            width: parent.width
            spacing: Theme.sp.l
            UButton {
                objectName: "livefxAdd"
                text: gfx.lfAdding ? "Adding..." : "Add game effects to this scene"
                enabled: gfx.lfLoaded && !gfx.lfAdding && !(gfx.lfH && gfx.lfV)
                tip: "Puts the Live FX H and Live FX V layers on top of the scene that is on now. The effects draw only on these layers. Scenes do not change while live: add them before you go live."
                onClicked: gfx.addLayers()
            }
        }
        Quiet {
            objectName: "livefxState"
            visible: gfx.lfLoaded
            text: gfx.lfH && gfx.lfV ? "This scene has the game effects layers (H and V)."
                : gfx.lfH || gfx.lfV ? "This scene has the game effects layer on " + (gfx.lfH ? "H" : "V") + " only. Click Add to put it on both."
                : "This scene has no game effects layer yet: click Add game effects to this scene."
        }
        Quiet { objectName: "livefxInfo"; visible: text !== ""; text: gfx.lfInfo }
    }

    UCard {
        title: "EFFECTS"
        objectName: "livefxFxCard"
        Quiet { text: "Each effect has its own switch. They all wait for the studio's kill-chain save, about 12 to 15 seconds after the last kill." }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-takeover"
            text: "Big-moment takeover"
            hint: "A chain with a Fury Kill or bigger medal: cinema bars slide in, the medal name fills with colour and speed lines rush past for about 2 seconds. One soft flash. Your camera stays clear."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-replay"
            text: "Instant replay"
            hint: "The saved replay plays without sound at half speed in a framed box for 4 seconds, from just before the kill. Live play goes on around it."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-voice-word"
            text: "Voice callout word"
            hint: "When you say one of your callout words, the word lands as big moving letters for about 2 seconds. Only the word is shown, never what else you said."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-hype"
            text: "Hype meter"
            hint: "A bar at the bottom fills with chat messages and kill chains and slowly cools down. When it is full the stream levels up with sparks and one soft flash. Chat is counted, never read."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-fountain"
            text: "Emote fountain"
            hint: "Emoji and short reactions like GG burst up from the bottom of the screen and fall away. Nothing is downloaded from chat."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-arcs"
            text: "Edge arcs"
            hint: "Electric arcs crawl along the edges of the screen for under a second. No flash."
        }
    }

    UCard {
        title: "LOOKS"
        objectName: "livefxLookCard"
        Quiet { text: "Matched colours for all game effects, from your theme. One on: that look. More on: one is picked at random. All off: Esports." }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-look-esports"
            text: "Esports"
            hint: "Your theme's bright accent and light text with cool blue arcs."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-look-neon"
            text: "Neon"
            hint: "Your theme's cool blue with a hot accent."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-look-fire"
            text: "Fire"
            hint: "Your theme's ember and flare colours."
        }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-look-per-moment"
            text: "New look for every moment"
            hint: "Off: one look for the whole stream. On: each moment picks a new look (never the same one twice in a row)."
        }
    }

    // ---- probe (tests) ----
    function probe() { return { livefxLoaded: lfLoaded, livefxH: lfH, livefxV: lfV, livefxAdding: lfAdding, livefxInfo: lfInfo } }
    // livefx-add
    function probeAction(p) {
        if (p[0] === "livefx-add") return addLayers();
        return false;
    }
}
