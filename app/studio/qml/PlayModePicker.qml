// SPDX-License-Identifier: GPL-3.0-or-later
// One shared "which one plays" menu (user 2026-12-14): the same plain choices and the same one-sentence explanation on every
// looks page. The page owns the data and the saving; this only shows the buttons, the sentence and Tick all / Untick all.
//   Only the selected one   (fixed)     always plays the one you picked with Select
//   Random from the ticked  (random)    a random one of the ticked looks
//   Random from all         (random)    random with every pickable look ticked (a view of the same stored choice: "random"
//                                       with every pickable look ticked; a look added later is not ticked, so it then reads
//                                       as "Random from the ticked")
//   Follow the on/off switches (switches), only where the page has them
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: pm
    property string idPrefix: ""          // objectName of a button = idPrefix + "switches" | "fixed" | "random" | "all"
    property string textName: ""          // objectName of the sentence
    property bool loaded: false
    property string mode: "fixed"         // the stored mode: switches | fixed | random
    property bool hasSwitches: false
    property string switchesId: "switches" // the id suffix of the button (a page may call it another name)
    property string switchesLabel: "Follow the on/off switches"
    property string switchesSentence: "The on/off switches decide, as before."
    property string selectedName: ""      // the item "Select" picked (fixed mode); "" when none
    property int tickedCount: 0
    property int totalCount: 0            // items that can be in the random mix
    property bool wantRandom: false       // "Random" clicked while nothing is ticked yet
    property string where: "Every time"   // "Every scene switch", "Each big moment" ...
    property string verb: "plays"
    property string noun: "look"          // "look", "pop", "grade", "mascot", "style", "track"
    property string extra: ""             // a page's own note, added after the sentence
    property bool forceTicked: false
    signal pick(string mode)              // switches | fixed | random | all
    signal tickAll()
    signal untickAll()

    readonly property bool allTicked: totalCount > 0 && tickedCount >= totalCount
    readonly property string shown: mode === "random" || wantRandom ? (allTicked && !forceTicked && !wantRandom ? "all" : "random") : mode
    onTickedCountChanged: forceTicked = false
    onModeChanged: forceTicked = false
    readonly property string plural: noun + "s"

    function sentence() {
        if (!loaded) return "";
        const a = where + " " + verb + " ";
        let s = "";
        if (shown === "switches") s = switchesSentence;
        else if (shown === "fixed")
            s = selectedName !== "" ? a + selectedName + ". Click Select on another " + noun + " to change it."
                                    : "Click Select on the " + noun + " you want. " + where + " then " + verb + " only that one.";
        else if (shown === "all")
            s = a + "any one of the " + totalCount + " " + plural + ", picked at random, never the same one twice in a row."
        else if (tickedCount === 0)
            s = "Tick at least one " + noun + " below. " + where + " then " + verb + " one of the ticked " + plural + " at random.";
        else
            s = a + (tickedCount === 1 ? "the one ticked " + noun : "one of the " + tickedCount + " ticked " + plural + ", picked at random, never the same one twice in a row") + ". Tick or untick " + plural + " below to change the mix.";
        return extra !== "" && shown !== "switches" ? s + " " + extra : s;
    }

    width: parent ? parent.width : 0
    spacing: Theme.sp.s

    Flow {
        width: parent.width
        spacing: Theme.sp.s
        UToggle {
            objectName: pm.idPrefix + pm.switchesId
            visible: pm.hasSwitches
            text: pm.switchesLabel
            tip: "Do not choose for me: the on/off switches on the other settings page decide, as before."
            enabled: pm.loaded; checked: pm.shown === "switches"
            onClicked: { pm.pick("switches"); checked = Qt.binding(() => pm.shown === "switches") }
        }
        UToggle {
            objectName: pm.idPrefix + "fixed"
            text: "Only the selected one"
            tip: "Always play the one " + pm.noun + " you pick with Select. Nothing is random."
            enabled: pm.loaded; checked: pm.shown === "fixed"
            onClicked: { pm.pick("fixed"); checked = Qt.binding(() => pm.shown === "fixed") }
        }
        UToggle {
            objectName: pm.idPrefix + "random"
            text: "Random from the ticked"
            tip: "Play a random one of the " + pm.plural + " you tick. Untick the ones you do not want."
            enabled: pm.loaded; checked: pm.shown === "random"
            onClicked: { if (pm.shown === "all") pm.forceTicked = true; pm.pick("random"); checked = Qt.binding(() => pm.shown === "random") }
        }
        UToggle {
            objectName: pm.idPrefix + "all"
            text: "Random from all"
            tip: "Play a random one of every " + pm.noun + " that can be in the mix. Everything is ticked for you."
            enabled: pm.loaded && pm.totalCount > 0; checked: pm.shown === "all"
            onClicked: { pm.pick("all"); checked = Qt.binding(() => pm.shown === "all") }
        }
    }
    Text {
        objectName: pm.textName
        width: parent.width
        wrapMode: Text.Wrap
        text: pm.sentence()
        textFormat: Text.PlainText
        visible: text !== ""
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    Flow {
        visible: pm.loaded && (pm.shown === "random" || pm.shown === "all") && pm.totalCount > 0
        width: parent.width
        spacing: Theme.sp.s
        UButton { objectName: pm.idPrefix + "tickAll"; text: "Tick all"; enabled: pm.tickedCount < pm.totalCount; onClicked: pm.tickAll() }
        UButton { objectName: pm.idPrefix + "untickAll"; text: "Untick all"; enabled: pm.tickedCount > 0; onClicked: pm.untickAll() }
    }
}
