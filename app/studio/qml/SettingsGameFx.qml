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
    property bool mascotByLooks: false      // D517 L4: Settings > Looks > Mission and mascots picks the mascot (fixed or random)

    function load() {
        const g = ++lfGen;
        Api.get("ui/api/livefx", (ok, b, err) => {
            if (g !== lfGen) return;
            if (!ok) { lfInfo = "Game effects not available: " + err; return }
            lfH = b.canvases && b.canvases.H === true;
            lfV = b.canvases && b.canvases.V === true;
            lfLoaded = true;
        });
        Api.get("ui/api/look-settings/mission-scenes?page=mission", (ok, b) => {
            if (g !== lfGen) return;
            const c = ok && b && b.choices ? b.choices.mascot : null;
            mascotByLooks = !!c && (c.mode === "fixed" || c.mode === "random");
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

    // Settings previews while the studio runs (D527): one effect with your values on the live effects page, opened in
    // the browser (127.0.0.1 only, never on air); the kill stinger's Listen plays one of the kill sounds there
    property string fxInfo: ""
    property string lastFxPreview: ""
    function openFx(key, cv) {
        Api.get("ui/api/overlay-preview?page=game-effects&id=" + encodeURIComponent(key) + "&canvas=" + cv, (ok, b, err) => {
            if (!ok) { lastFxPreview = b && b.error ? b.error : "failed"; fxInfo = b && b.text ? b.text : "Preview not opened: " + err; return }
            lastFxPreview = Api.openOverlayPreview(b.url);
            const fine = lastFxPreview === "opened" || lastFxPreview === "headless";
            fxInfo = !fine ? "The preview could not be opened." : key === "kill-stinger" ? "The kill sounds play in your browser every few seconds (not on air). Close the tab to stop them."
                : "Preview " + cv.toUpperCase() + " opened in your browser: it plays again every few seconds (not on air).";
        });
    }
    component FxPreview: Row {
        id: fp
        required property string fxKey
        spacing: Theme.sp.s
        visible: gfx.box.hasFeature(fp.fxKey === "voice" ? "live-fx-voice-word" : "live-fx-" + fp.fxKey)
        height: visible ? implicitHeight : 0
        UButton { objectName: "livefxPreviewH:" + fp.fxKey; visible: fp.fxKey !== "kill-stinger"; text: "Preview H"; tip: "Opens this effect with your values in your browser, horizontal. Works while the studio runs; nothing goes on air."; onClicked: gfx.openFx(fp.fxKey, "h") }
        UButton { objectName: "livefxPreviewV:" + fp.fxKey; visible: fp.fxKey !== "kill-stinger"; text: "Preview V"; tip: "Opens this effect with your values in your browser, vertical. Works while the studio runs; nothing goes on air."; onClicked: gfx.openFx(fp.fxKey, "v") }
        UButton { objectName: "livefxListen"; visible: fp.fxKey === "kill-stinger"; text: "Listen"; tip: "Plays the kill sounds (the bundled pack or your own files) in your browser at the volume set in Game effect looks. Nothing goes on air."; onClicked: gfx.openFx("kill-stinger", "h") }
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

    UCard { // D517 L4: the Looks mascot choice wins while it is fixed or random
        title: "MASCOT CHOICE"
        objectName: "livefxMascotLooks"
        visible: gfx.mascotByLooks
        Quiet { objectName: "livefxMascotNote"; text: "Set on Settings > Looks > Mission and mascots" }
        UButton { objectName: "livefxMascotLooksLink"; text: "Customise look"; onClicked: gfx.box.page = "Mission and mascot looks" }
    }

    UCard {
        title: "EFFECTS"
        objectName: "livefxFxCard"
        Quiet { text: "Each effect has its own switch. Kill, streak, death, match and frame effects react to live gameplay events in 1 to 2 seconds; big-moment takeover and instant replay use the kill-chain save." }
        Quiet { objectName: "livefxPreviewInfo"; visible: text !== ""; text: gfx.fxInfo }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-takeover"
            text: "Big-moment takeover"
            hint: "A chain with a Fury Kill or bigger medal: cinema bars slide in, the medal name fills with colour and speed lines rush past for about 2 seconds. One soft flash. Your camera stays clear."
        }
        FxPreview { fxKey: "takeover" }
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
        FxPreview { fxKey: "voice" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-hype"
            text: "Hype meter"
            hint: "A bar at the bottom fills with chat messages and kill chains and slowly cools down. When it is full the stream levels up with sparks and one soft flash. Chat is counted, never read."
        }
        FxPreview { fxKey: "hype" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-fountain"
            text: "Emote fountain"
            hint: "Emoji and short reactions like GG burst up from the bottom of the screen and fall away. Nothing is downloaded from chat."
        }
        FxPreview { fxKey: "fountain" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-arcs"
            text: "Edge arcs"
            hint: "Electric arcs crawl along the edges of the screen for under a second. No flash."
        }
        FxPreview { fxKey: "arcs" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-kill-slam"
            text: "Kill slam"
            hint: "An angled broadcast plate slams in with your kill tier and points on own kills and multi-kills."
        }
        FxPreview { fxKey: "kill-slam" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-spark-hit"
            text: "Spark hitmarker"
            hint: "A brief crosshair hitmarker, spark burst and floating points on each own kill."
        }
        FxPreview { fxKey: "spark-hit" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-medal-mirror"
            text: "Medal mirror"
            hint: "Mirrors in-game medals in bold layered type in your current look."
        }
        FxPreview { fxKey: "medal-mirror" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-flame-meter"
            text: "Flame meter"
            hint: "A streak bar builds with each consecutive kill and shatters when you go down."
        }
        FxPreview { fxKey: "flame-meter" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-streak-ring"
            text: "Streak ring badge"
            hint: "A circular milestone badge pops at 3, 5, 7, 10 and higher killstreaks."
        }
        FxPreview { fxKey: "streak-ring" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-heat-glow"
            text: "Heat glow edge"
            hint: "A soft warm glow builds along the screen edges as your streak grows."
        }
        FxPreview { fxKey: "heat-glow" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-stats-chip"
            text: "Session stats chip"
            hint: "A compact chip updates with live session kills, deaths, K/D and best streak."
        }
        FxPreview { fxKey: "stats-chip" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-death-scrim"
            text: "Death scrim + ELIMINATED"
            hint: "A brief grey wash and ELIMINATED stamp appear when you are eliminated."
        }
        FxPreview { fxKey: "death-scrim" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-revenge-plate"
            text: "Revenge plate"
            hint: "A high-contrast payback plate slams in when you score a revenge kill."
        }
        FxPreview { fxKey: "revenge-plate" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-death-counter"
            text: "Death counter + chat F"
            hint: "Counts session deaths and floats F glyphs when viewers type F right after a death."
        }
        FxPreview { fxKey: "death-counter" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-match-wipe"
            text: "Victory / defeat wipe"
            hint: "A full-width VICTORY or DEFEAT broadcast wipe plays at match end."
        }
        FxPreview { fxKey: "match-wipe" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-match-summary"
            text: "Post-match summary card"
            hint: "Shows match kills, deaths, best streak and session W-L right after the match wipe."
        }
        FxPreview { fxKey: "match-summary" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-mvp-crown"
            text: "MVP crown"
            hint: "Places a glowing MVP crown badge by your camera when MVP is detected."
        }
        FxPreview { fxKey: "mvp-crown" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-win-ribbon"
            text: "Win / loss ribbon"
            hint: "Displays your session W-L tally and recent match dots."
        }
        FxPreview { fxKey: "win-ribbon" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-reactive-border"
            text: "Reactive border"
            hint: "A running frame border pulses with your kills, deaths and victories."
        }
        FxPreview { fxKey: "reactive-border" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-ember-atmo"
            text: "Ember atmosphere"
            hint: "Warm glowing embers rise along the screen edges during streaks."
        }
        FxPreview { fxKey: "ember-atmo" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-lock-victory"
            text: "Lock-on + victory gold"
            hint: "Corner lock-on brackets snap in on kills and a gold sweep lights the frame on victory."
        }
        FxPreview { fxKey: "lock-victory" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-kill-stinger"
            text: "Kill stinger"
            hint: "Plays short sound stingers on kills, multi-kills, streaks, deaths and match results. Uses the bundled CC0 pack or your own files in data/sounds/kill-sounds/."
        }
        FxPreview { fxKey: "kill-stinger" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-chat-predict"
            text: "Chat prediction"
            hint: "Counts read-only !win and !loss votes from chat (one per viewer per match, no chat text stored or shown) and shows the result when the match ends."
        }
        FxPreview { fxKey: "chat-predict" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-bounty"
            text: "Match bounty"
            hint: "Tracks a match kill goal with read-only !bounty hype boosts from chat and pops a completion banner when you hit the target."
        }
        FxPreview { fxKey: "bounty" }
        FeatureSwitch {
            box: gfx.box; fid: "live-fx-clutch"
            text: "Clutch mode (S&D)"
            hint: "Shows a subtle 1vN clutch badge and edge glow in Search & Destroy only. Off by default until proven on real S&D footage."
        }
        FxPreview { fxKey: "clutch" }
    }

    UCard {
        title: "LOOKS"
        objectName: "livefxLookCard"
        Quiet { text: "Matched colours for all game effects, from your theme. One on: that look. More on: one is picked at random. All off: Esports." }
        UButton { // L2 (D517): colours, lengths, words and volume of each effect, and colour sets of your own
            objectName: "gfxLooksLink"
            text: "Customise look"
            onClicked: gfx.box.page = "Game effect looks"
        }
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
    function probe() { return { livefxLoaded: lfLoaded, livefxH: lfH, livefxV: lfV, livefxAdding: lfAdding, livefxInfo: lfInfo, livefxPreview: lastFxPreview, livefxPreviewInfo: fxInfo } }
    // livefx-add | livefx-preview:<effect key>:<h|v>
    function probeAction(p) {
        if (p[0] === "livefx-add") return addLayers();
        if (p[0] === "livefx-preview" && /^[a-z0-9-]{1,40}$/.test(p[1] || "") && (p[2] === "h" || p[2] === "v")) { openFx(p[1], p[2]); return true }
        return false;
    }
}
