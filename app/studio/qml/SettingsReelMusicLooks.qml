// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Reel looks and Settings > Music (D517, L5): one page per pageId (services/looks/reels.mjs through
// ui/api/look-settings/reels-music). Reel looks: transition sets and their join sounds, 2D and 3D name looks, K.O. cards,
// captions, the hook, BeatDrop effects and titles, long-video themes. Music: the clip music modes and sources, and the
// music of the Starting, BRB and Ending scenes from an imported track. Which one: the Clips page switches, "Only the
// selected one", "Random from the ticked" or "Random from all". A change saves at once (D332) and is used from the next reel. A preview loop is drawn
// by the clip maker only when Show preview is clicked, never on air. Listen plays a short part of a track, off air only.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Column {
    id: rl
    required property var box
    required property string pageId          // "reel-looks" | "music"
    width: parent ? parent.width : 0
    spacing: Theme.sp.m

    readonly property string api: "ui/api/look-settings/reels-music"
    readonly property string tag: pageId === "music" ? "musiclook" : "reellook"
    readonly property string title: pageId === "music" ? "Music" : "Reel looks"
    property bool loaded: false
    property int gen: 0
    property var view: null
    property var detail: null
    property string sel: ""
    property var previews: ({})
    property var want: ({})
    property string info: ""
    property int editGen: 0
    property string listening: ""
    readonly property bool shown: box.page === title && box.opened
    onShownChanged: { if (shown) load(); else stopListen() }

    readonly property var reelGroups: [
        { g: "transitions", t: "TRANSITION SETS", h: "How the clips of a reel are joined." },
        { g: "sfx", t: "JOIN SOUNDS", h: "The short sounds on the joins. Their loudness: Join sound level below." },
        { g: "name", t: "NAME LOOKS (2D)", h: "How your name shows on a reel." },
        { g: "name3d", t: "NAME LOOKS (3D)", h: "The 3D name drawn for a reel." },
        { g: "ko", t: "K.O. CARDS", h: "The card on a knock-out." },
        { g: "captions", t: "CAPTIONS", h: "The words on a reel." },
        { g: "hook", t: "HOOK", h: "How a reel opens. Turning the hook on or off stays on the Clips page." },
        { g: "title3d", t: "BEATDROP TITLES", h: "The 3D title of a BeatDrop reel." },
        { g: "extrude", t: "BEATDROP TITLE DEPTH", h: "The depth look of the BeatDrop title." },
        { g: "theme", t: "LONG VIDEO THEMES", h: "The look of the long highlights video." }
    ]
    readonly property var musicGroups: [
        { g: "mode", t: "CLIP MUSIC: HOW IT PLAYS", h: "How the music sits under a reel." },
        { g: "source", t: "CLIP MUSIC: WHERE IT COMES FROM", h: "Where reel music is taken from." }
    ]
    readonly property var uses: [
        { g: "start", t: "STARTING SCENE MUSIC", words: ["start", "starting", "intro"] },
        { g: "brb", t: "BRB SCENE MUSIC", words: ["brb", "be right back", "break"] },
        { g: "end", t: "ENDING SCENE MUSIC", words: ["end", "ending", "outro"] }
    ]
    readonly property var tracks: view && view.tracks ? view.tracks : []

    function groupItems(g) { return view && view.groups && view.groups[g] ? view.groups[g] : [] }
    function choiceOf(group) { return view && view.choices ? view.choices[group] : null }
    function modeOf(group) { if (want[group]) return "random"; const c = choiceOf(group); return c ? c.mode : "switches" }
    function tickedOf(group) { const c = choiceOf(group); return c ? c.ticked : [] }
    function volumeOf(use) { const v = view && view.volumes ? view.volumes.find(x => x.use === use) : null; return v ? v.volumeDb : -20 }
    function errText(b, err) {
        if (b && b.problems && b.problems.length) return b.problems.join("; ");
        return b && b.text ? b.text : (b && b.error ? b.error : err);
    }
    function load() {
        const g = ++gen;
        Api.get(api + "?page=" + pageId, (ok, b, err) => {
            if (g !== gen) return;
            if (!ok) { info = title + " is not available: " + errText(b, err); return }
            view = b;
            loaded = true;
            if (sel !== "") open(sel);
        });
    }
    function setPreview(id, p) { const m = Object.assign({}, previews); m[id] = p; previews = m }
    function askPreview(id) { Api.post(api + "/preview", { page: pageId, id: id }, (ok, b, err) => setPreview(id, ok ? b : { state: "failed", text: errText(b, err) })) }
    function pending() { for (const id in previews) if (["queued", "rendering", "after-stream"].indexOf(previews[id].state) >= 0) return true; return false }
    function open(id) {
        sel = id;
        const g = gen;
        Api.get(api + "/item?page=" + pageId + "&id=" + encodeURIComponent(id), (ok, b, err) => {
            if (g !== gen || id !== sel) return;
            if (!ok) { info = "Could not open it: " + errText(b, err); return }
            detail = b;
            editGen++;
        });
    }
    function choose(group, body, done, after) {
        info = "";
        Api.post(api + "/choice", Object.assign({ page: pageId, group: group }, body), (ok, b, err) => {
            if (!ok) { info = "Not saved: " + errText(b, err); load(); return }
            const ch = Object.assign({}, view.choices); ch[group] = b.choice;
            view = Object.assign({}, view, { choices: ch });
            const w = Object.assign({}, want); delete w[group]; want = w;
            info = done;
            if (after) after(b);
        });
    }
    function setMode(group, m) {
        if (m === "all") { tickAll(group); return }
        if (m === "switches") { choose(group, { mode: "switches" }, "Saved. The switches on the Clips page decide again."); return }
        const t = tickedOf(group);
        if (m === "fixed") {
            if (t.length) { choose(group, { mode: "fixed", ticked: [t[0]] }, "Saved. It is used from the next reel."); return }
            info = "Click Select on the one you want."; return
        }
        if (t.length) { choose(group, { mode: "random", ticked: t }, "Saved. One of the ticked is used for each reel."); return }
        const w = Object.assign({}, want); w[group] = true; want = w;
        info = "Tick at least one below. One of them is then used at random.";
    }
    function use(group, id) { choose(group, { mode: "fixed", ticked: [id] }, "Saved. It is used from the next reel.") }
    function tick(group, id, on) {
        const t = tickedOf(group).filter(x => x !== id);
        if (on) t.push(id);
        if (!t.length) { info = "Keep at least one ticked, or pick another choice above."; load(); return }
        choose(group, { mode: "random", ticked: t }, "Saved.");
    }
    function setValue(key, value) { const p = {}; p[key] = value; save({ op: "save", params: p }) }
    function save(body) {
        if (sel === "") return;
        const id = sel;
        info = "";
        Api.post(api + "/item", Object.assign({ page: pageId, id: id }, body), (ok, b, err) => {
            if (id !== sel) return;
            if (!ok) { info = "Not saved: " + errText(b, err); open(id); return }
            detail = b;
            if (body.op === "reset") editGen++;
            info = "Saved. It is used from the next reel.";
            load();
        });
    }
    // Music for a scene: the track is made ready, then set on every scene whose name fits the part (Starting, BRB, Ending).
    function useTrack(useId, trackId) {
        info = "Making the track ready...";
        choose(useId, { mode: "fixed", ticked: [trackId] }, "", b => setScenes(useId, { on: true, mood: b.mood, volumeDb: volumeOf(useId) }));
    }
    function sceneOwn(useId) { choose(useId, { mode: "switches" }, "Saved. The scenes keep the music they have. Change it in the scene's Music settings.") }
    function setScenes(useId, music) {
        const u = uses.find(x => x.g === useId);
        Api.get("ui/api/music", (ok, b, err) => {
            if (!ok) { info = "Saved, but the scenes could not be read: " + errText(b, err); return }
            const fits = (b.scenes || []).filter(s => u.words.some(w => String(s.name).toLowerCase().indexOf(w) >= 0));
            if (!fits.length) { info = "Saved. No scene has \"" + u.words[0] + "\" in its name yet, so no scene plays it."; return }
            let left = fits.length, bad = "";
            for (const s of fits) Api.post("ui/api/music", { op: "scene", scene: s.id, music: music }, (ok2, b2, err2) => {
                if (!ok2) bad = errText(b2, err2);
                if (--left === 0) info = bad ? "Not saved on every scene: " + bad : "Saved. " + fits.map(x => x.name).join(", ") + " now play" + (fits.length === 1 ? "s" : "") + " this track.";
            });
        });
    }
    function listen(trackId) {
        stopListen();
        info = "Making the track ready...";
        Api.post(api + "/preview", { page: pageId, id: trackId }, (ok, b, err) => {
            if (!ok) { info = errText(b, err); return }
            Api.post("ui/api/music", { op: "preview", mood: b.mood }, (ok2, b2, err2) => {
                if (!ok2) { info = errText(b2, err2); return }
                listening = trackId;
                info = "Playing a short part on your headphones (not on air).";
                listenStop.restart();
            });
        });
    }
    function stopListen() { if (listening === "") return; listening = ""; listenStop.stop(); Api.post("ui/api/music", { op: "preview", mood: null }, () => {}) }
    Timer { id: listenStop; interval: 10000; onTriggered: { rl.stopListen(); rl.info = "" } }
    Timer { // a preview on its way: ask again every few seconds while the page is shown
        interval: 3000
        repeat: true
        running: rl.shown && rl.pending()
        onTriggered: { for (const id in rl.previews) if (["queued", "rendering", "after-stream"].indexOf(rl.previews[id].state) >= 0) rl.askPreview(id) }
    }

    component Quiet: Text {
        width: parent ? parent.width : 0
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        color: Theme.c.muted
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }
    readonly property var nouns: ({ transitions: "transition set", sfx: "join sound", name: "name look", name3d: "3D name look", ko: "K.O. card", captions: "caption look",
        hook: "hook", title3d: "title look", extrude: "depth look", theme: "theme", mode: "music mode", source: "music source" })
    function nounOf(g) { return nouns[g] || "look" }
    function nameOf(group, id) { for (const i of groupItems(group)) if (i.id === id) return i.name; return "" }
    function tickAll(group) { const t = groupItems(group).map(i => i.id); if (t.length) choose(group, { mode: "random", ticked: t }, "Saved. Everything is ticked.") }
    function untickAll(group) { const t = tickedOf(group); if (t.length > 1) choose(group, { mode: "random", ticked: [t[0]] }, "Saved. One stays ticked: random needs at least one.") }
    component ModeRow: PlayModePicker {
        id: mr
        required property string group
        idPrefix: rl.tag + "Mode:" + group + ":"
        textName: rl.tag + "ModeText:" + group
        loaded: rl.loaded
        mode: rl.modeOf(group)
        wantRandom: !!rl.want[group]
        hasSwitches: true
        switchesLabel: "Follow the Clips page switches"
        switchesSentence: "The switches on the Clips page decide, as before."
        selectedName: rl.modeOf(group) === "fixed" && rl.tickedOf(group).length ? rl.nameOf(group, rl.tickedOf(group)[0]) : ""
        tickedCount: rl.tickedOf(group).length
        totalCount: rl.groupItems(group).length
        where: "Every reel"
        verb: "uses"
        noun: rl.nounOf(group)
        onPick: m => rl.setMode(group, m)
        onTickAll: rl.tickAll(group)
        onUntickAll: rl.untickAll(group)
    }
    component ItemCard: LookPreviewCard {
        id: ic
        required property var modelData
        property string group: ""
        readonly property bool pickable: group !== ""
        readonly property bool inUse: pickable && rl.modeOf(group) === "fixed" && rl.tickedOf(group).indexOf(modelData.id) >= 0
        name: modelData.name
        preview: rl.previews[modelData.id] || { state: "none", text: modelData.preview === "clip" ? "Click Show preview to see it." : (modelData.help || "") }
        selected: rl.sel === modelData.id || inUse
        Quiet { text: ic.inUse ? "Selected" : (ic.modelData.changed ? "Changed" : "As shipped") }
        UButton { objectName: rl.tag + "Show:" + ic.modelData.id; visible: ic.modelData.preview === "clip"; text: "Show preview"; onClicked: rl.askPreview(ic.modelData.id) }
        UButton {
            objectName: rl.tag + "Use:" + ic.modelData.id
            visible: ic.pickable && rl.modeOf(ic.group) !== "random"
            text: ic.inUse ? "Selected" : "Select"
            enabled: !ic.inUse
            onClicked: rl.use(ic.group, ic.modelData.id)
        }
        UCheckbox {
            objectName: rl.tag + "Tick:" + ic.modelData.id
            visible: ic.pickable && rl.modeOf(ic.group) === "random"
            text: "In the random mix"
            checked: rl.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0
            onClicked: { rl.tick(ic.group, ic.modelData.id, checked); checked = Qt.binding(() => rl.tickedOf(ic.group).indexOf(ic.modelData.id) >= 0) }
        }
        UButton { objectName: rl.tag + "Edit:" + ic.modelData.id; visible: ic.modelData.editable !== false; text: rl.sel === ic.modelData.id ? "Changing below" : "Change"; onClicked: rl.open(ic.modelData.id) }
    }

    Text {
        objectName: rl.tag + "Info"
        width: parent.width
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        text: rl.info
        visible: text !== ""
        color: Theme.c.text
        font.family: Theme.family
        font.pixelSize: Theme.ty.small
    }

    Repeater { // the picked groups
        model: rl.pageId === "music" ? rl.musicGroups : rl.reelGroups
        delegate: UCard {
            id: gcard
            required property var modelData
            objectName: rl.tag + "Group:" + modelData.g
            title: modelData.t
            Column {
                width: parent.width
                spacing: Theme.sp.s
                ModeRow { group: gcard.modelData.g }
                Quiet { text: gcard.modelData.h }
                Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: rl.groupItems(gcard.modelData.g); delegate: ItemCard { group: gcard.modelData.g } } }
            }
        }
    }
    UCard {
        objectName: rl.tag + "Effects"
        visible: rl.pageId === "reel-looks"
        title: "BEATDROP EFFECTS AND MORE"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "The effects on the beats of a BeatDrop reel, the reel thumbnail and the join sound level. Click Change to set one. Flashes, glow and brightness only go calmer than shipped." }
            Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: rl.view && rl.view.extras ? rl.view.extras : []; delegate: ItemCard {} } }
            Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: rl.view && rl.view.effects ? rl.view.effects : []; delegate: ItemCard {} } }
        }
    }
    Repeater { // music for the Starting, BRB and Ending scenes
        model: rl.pageId === "music" ? rl.uses : []
        delegate: UCard {
            id: uc
            required property var modelData
            objectName: rl.tag + "Use:" + modelData.g
            title: modelData.t
            readonly property string picked: rl.modeOf(modelData.g) === "fixed" ? rl.tickedOf(modelData.g)[0] : ""
            Column {
                width: parent.width
                spacing: Theme.sp.s
                UToggle { objectName: rl.tag + "Own:" + uc.modelData.g; text: "Use the scene's own setting"; enabled: rl.loaded; checked: uc.picked === ""; onClicked: { rl.sceneOwn(uc.modelData.g); checked = Qt.binding(() => uc.picked === "") } }
                Quiet { text: rl.tracks.length ? "Or pick an imported track. It plays on every scene with \"" + uc.modelData.words[0] + "\" in its name. Volume: " + rl.volumeOf(uc.modelData.g) + " dB (Change it under Volumes)." : "No imported tracks yet. Put songs in Settings > Imported elements and set their category to Music." }
                Repeater {
                    model: rl.tracks
                    delegate: Flow {
                        id: tr
                        required property var modelData
                        width: parent ? parent.width : 0
                        spacing: Theme.sp.s
                        Text { text: tr.modelData.name; textFormat: Text.PlainText; color: Theme.c.text; font.family: Theme.family; font.pixelSize: Theme.ty.body; width: Math.min(implicitWidth, 260); elide: Text.ElideRight }
                        UButton { objectName: rl.tag + "Track:" + uc.modelData.g + ":" + tr.modelData.id; text: uc.picked === tr.modelData.id ? "Selected" : "Select"; enabled: uc.picked !== tr.modelData.id; onClicked: rl.useTrack(uc.modelData.g, tr.modelData.id) }
                        UButton { objectName: rl.tag + "Listen:" + uc.modelData.g + ":" + tr.modelData.id; text: rl.listening === tr.modelData.id ? "Stop" : "Listen"; onClicked: rl.listening === tr.modelData.id ? rl.stopListen() : rl.listen(tr.modelData.id) }
                    }
                }
            }
        }
    }
    UCard {
        objectName: rl.tag + "Volumes"
        visible: rl.pageId === "music"
        title: "VOLUMES"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { text: "How loud each scene's track plays, from -40 dB (quiet) to 0 dB. Used the next time you click Select." }
            Flow { width: parent.width; spacing: Theme.sp.m; Repeater { model: rl.view && rl.view.volumes ? rl.view.volumes : []; delegate: ItemCard {} } }
        }
    }

    UCard {
        objectName: rl.tag + "EditCard"
        title: rl.detail ? "CHANGE: " + String(rl.detail.name).toUpperCase() : "CHANGE A LOOK"
        Column {
            width: parent.width
            spacing: Theme.sp.s
            Quiet { visible: !rl.detail; text: "Click Change on a card." }
            Quiet { visible: !!rl.detail && !!rl.detail.note; text: rl.detail && rl.detail.note ? rl.detail.note : "" }
            Quiet { visible: !!rl.detail && rl.detail.controls.length === 0; text: "This one has nothing to change. Pick it above." }
            Repeater {
                model: rl.detail && rl.detail.controls.length > 0 ? [rl.editGen] : []
                delegate: LookControls {
                    width: parent ? parent.width : 0
                    controls: rl.detail.controls
                    values: rl.detail.values
                    defaults: rl.detail.defaults
                    overridden: rl.detail.overridden
                    onChanged: (key, value) => rl.setValue(key, value)
                    onReset: rl.save({ op: "reset" })
                }
            }
        }
    }

    function probe() {
        const gs = (pageId === "music" ? musicGroups.concat(uses) : reelGroups).map(x => x.g);
        const modes = {}, ticked = {}, items = {};
        for (const g of gs) { modes[g] = modeOf(g); ticked[g] = tickedOf(g); items[g] = groupItems(g).map(e => e.id) }
        return { loaded: loaded, info: info, modes: modes, ticked: ticked, items: items, tracks: tracks.map(t => t.id), listening: listening,
            previews: Object.keys(previews).map(id => ({ id: id, state: previews[id].state })),
            edit: detail ? { id: detail.id, group: detail.group, keys: detail.controls.map(c => c.key), values: detail.values, overridden: detail.overridden, note: detail.note || "" } : null };
    }
    // settings-<tag>-mode:<group>:<switches|fixed|random> | -use:<group>:<id> | -tick:<group>:<id>:on|off | -edit:<id>
    // | -set:<key>:<json> | -reset | -preview:<id> | -track:<use>:<id> | -own:<use> | -listen:<id> | -stop
    function probeAction(a) {
        const i = a.indexOf(":");
        const verb = i < 0 ? a : a.slice(0, i), arg = i < 0 ? "" : decodeURIComponent(a.slice(i + 1));
        const parts = arg.split(":");
        const p = "settings-" + tag + "-";
        if (!verb.startsWith(p)) return false;
        switch (verb.slice(p.length)) {
        case "mode": if (["switches", "fixed", "random", "all"].indexOf(parts[1]) < 0) return false; setMode(parts[0], parts[1]); return true;
        case "use": use(parts[0], parts[1]); return true;
        case "tick": tick(parts[0], parts[1], parts[2] === "on"); return true;
        case "edit": open(arg); return true;
        case "set": { const j = arg.indexOf(":"); let v; try { v = JSON.parse(arg.slice(j + 1)) } catch (e) { return false } setValue(arg.slice(0, j), v); return true }
        case "reset": save({ op: "reset" }); return true;
        case "preview": askPreview(arg); return true;
        case "track": if (pageId !== "music") return false; useTrack(parts[0], parts[1]); return true;
        case "own": if (pageId !== "music") return false; sceneOwn(arg); return true;
        case "listen": if (pageId !== "music") return false; listen(arg); return true;
        case "stop": stopListen(); return true;
        }
        return false;
    }
}
