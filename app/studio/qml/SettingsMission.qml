// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Mission (D495): the military mission theme. Every part is a feature switch (Save applies it, also while
// live). The overlay itself is a browser layer the Mission scene options add (overlay ujwalam-mission/index.html); the
// briefing plays on the top bar's Briefing button, the control page or Ctrl+Alt+B. Looks: the studio picks one tone
// and one colour set per stream from the switched-on ones (none on = all).
import QtQuick
import Ujwalam.Core

Column {
    id: mp
    required property var box
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    // ---- D500 SITREP radio voice: the Speaker.bot voice name for SITREP lines (spoken chat settings, key sitrepVoice).
    // Saved on Enter or when the field loses focus; applies while live (the event core reads it within a quarter second).
    property bool radioLoaded: false
    property string radioVoice: ""
    property string radioInfo: ""
    function loadRadio() {
        Api.get("ui/api/spoken-chat", (ok, b, err) => {
            if (!ok) { radioInfo = "Radio voice not available: " + err; return }
            const v = b.value || ({});
            radioVoice = typeof v.sitrepVoice === "string" ? v.sitrepVoice : "";
            radioInfo = "";
            radioLoaded = true;
        });
    }
    function setRadioVoice(v) {
        if (!radioLoaded) return false;
        radioVoice = String(v).trim();
        Api.post("ui/api/spoken-chat", { value: { sitrepVoice: radioVoice } }, (ok, b, err) => {
            radioInfo = ok ? "Radio voice saved." : "Radio voice not saved: " + err;
            if (!ok) loadRadio();
        });
        return true;
    }

    UButton { // L4 (D517): tone, palette, SITREP lines and mascot looks
        objectName: "missionLooksLink"
        text: "Customise look"
        onClicked: mp.box.page = "Mission and mascot looks"
    }
    UCard {
        title: "MISSION THEME"
        objectName: "missionCard"
        FeatureSwitch {
            box: mp.box; fid: "mission"
            text: "Military mission overlays"
            hint: "Turns the whole theme on or off. Off: the Mission overlay draws nothing. The overlay sits in a free corner and never covers the game's map, score, kill feed or buttons."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-briefing"
            text: "Briefing card"
            hint: "About 19 seconds in the corner: map lock, operation name, orders, your squad from chat, a radio call and an APPROVED stamp. Play it with the Briefing button at the top or Ctrl+Alt+B."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-briefing-first-kill"
            text: "Brief on the first kill of a match"
            hint: "When a match had no briefing, your first kill plays it."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-debrief"
            text: "Debrief after each match"
            hint: "After a win or loss: MISSION ACCOMPLISHED or FAILED, then a report with your kills, deaths, K/D and best streak from that match."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-clock"
            text: "Mission clock"
            hint: "A small clock in the corner of the time since you went live."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-record"
            text: "Service record"
            hint: "Tonight's won and lost operations, taking turns with the clock in the corner."
        }
    }

    UCard {
        title: "SITREP"
        objectName: "sitrepCard"
        FeatureSwitch {
            box: mp.box; fid: "mission-sitrep"
            text: "SITREP lines on game moments"
            hint: "When something happens in your game (first kill, streaks, medals, deaths, MVP, win or loss) a short military radio line shows in the corner for about 5 seconds. Quiet when nothing happens. It waits for the briefing and debrief cards and never covers them."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-sitrep-voice"
            text: "Read SITREP lines aloud"
            hint: "Your Speaker.bot reads the line (the port from Settings > Chat & bots). At most one line every 20 seconds, and nothing while Mute speech is on. Ujwalam never sends a late line, but Speaker.bot's own queue (for example Streamer.bot alerts) can still delay it. Plain kills are shown but not read."
        }
        Column {
            width: parent ? parent.width : 0
            spacing: Theme.sp.xs
            Text {
                text: "Radio voice (the voice name you use in Speaker.bot; empty: Speaker.bot picks its own voice):"
                width: parent.width
                wrapMode: Text.Wrap
                color: Theme.c.text
                font.family: Theme.family
                font.pixelSize: Theme.ty.body
            }
            UField {
                objectName: "sitrepRadioVoice"
                width: Math.min(parent.width, 330)
                label: "Radio voice"
                enabled: mp.radioLoaded
                text: mp.radioVoice
                onEditingFinished: if (text.trim() !== mp.radioVoice) mp.setRadioVoice(text)
            }
            Quiet { objectName: "sitrepRadioInfo"; text: mp.radioInfo; visible: text !== "" }
        }
    }

    UCard {
        title: "HUD FRAMES AND CALLOUTS"
        FeatureSwitch {
            box: mp.box; fid: "mission-helmet"
            text: "Helmet-cam frame on your camera"
            hint: "Corner brackets and small labels on the edges of your camera. The middle of the picture stays clear."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-compass"
            text: "Compass tape"
            hint: "A thin compass in the gap between the game's score and map. It is decoration: it does not read your real heading."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-feed-frame"
            text: "Tactical feed frame"
            hint: "Thin corner brackets around the game and a feed label in its bottom-left corner."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-kill-fx"
            text: "TANGO DOWN on your kills"
            hint: "Lock brackets and TANGO DOWN with the match kill count, about 2 seconds."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-death-fx"
            text: "OPERATOR DOWN on your deaths"
            hint: "A thermal wash and a flatline for about 4 seconds. Skipped when the stream needs its power."
        }
    }

    UCard {
        title: "CHAT"
        FeatureSwitch {
            box: mp.box; fid: "mission-chat"
            text: "Chat joins the mission"
            hint: "Viewers type !enlist for a callsign, !op 1, 2 or 3 to name the next operation, !intel with a short tip, and !yes or !no on a prediction. Only these commands are read."
        }
        FeatureSwitch {
            box: mp.box; fid: "mission-keep-callsigns"
            text: "Keep callsigns for the next stream"
            hint: "Off: the roster starts empty each stream. On: it is kept on this PC."
        }
    }

    UCard {
        title: "LOOKS"
        Quiet { text: "The studio picks one look and one colour set for each stream from the ones switched on here." }
        FeatureSwitch { box: mp.box; fid: "mission-tone-cinematic"; text: "Look: cinematic"; hint: "Bold briefings and stamps with glow." }
        FeatureSwitch { box: mp.box; fid: "mission-tone-realistic"; text: "Look: realistic"; hint: "Small type, thin lines, no glow." }
        FeatureSwitch { box: mp.box; fid: "mission-tone-arcade"; text: "Look: arcade"; hint: "Big chunky panels and hazard stripes." }
        FeatureSwitch { box: mp.box; fid: "mission-palette-olive"; text: "Colours: olive and amber"; hint: "Olive panels with amber accents." }
        FeatureSwitch { box: mp.box; fid: "mission-palette-nvg"; text: "Colours: night-vision green"; hint: "Dark panels with green accents." }
        FeatureSwitch { box: mp.box; fid: "mission-palette-blue"; text: "Colours: blue tactical"; hint: "Navy panels with cyan accents." }
    }
}
