// SPDX-License-Identifier: GPL-3.0-or-later
// Settings in the QML studio (plan Q3; the widget's openSettings, D284/D290/D293/D327/D332). One window: a search box and
// the pages in groups on the left (GENERAL, LIVE, STUDIO, CLIPS, then Advanced), the page on the right. Every page is a
// draft: Save applies it (flags included, on and off alike; the click is the decision, no phrase, D332). Cancel or Escape
// with changes asks Save changes / Discard / Cancel. A theme or effects level is tried live; Cancel puts the old one back.
// Same routes and the same rules for what is sent as the widget window, so both write the same settings.json.
// RareUI slice 2 (D384; design after RareUI, MIT, Swapnil Kalambe, Animated Tab): with the pack's components.tabs = "slide" the
// page list gets one pill that slides to the chosen page (a spring in "full", a jump in "calm") and a faint pill under the
// pointer; "plain" (on air, High performance) and the flag off keep today's list.
import QtQuick
import QtQuick.Controls.Basic
import Ujwalam.Core

Dialog {
    id: dlg
    objectName: "settingsBox"
    required property var store
    // Hidden test mode (never on screen): drawn inside the never-shown window, not as a window of its own.
    popupType: studioHidden ? Popup.Item : Popup.Window
    modal: true
    anchors.centerIn: parent
    // implicit sizes: a window popup (Qt 6.8) takes its height from implicitHeight, not from height
    implicitWidth: Math.min(940, parent ? parent.width - 40 : 940)
    implicitHeight: Math.min(780, parent ? parent.height - 30 : 780)
    padding: 0
    title: "Settings"
    closePolicy: Popup.NoAutoClose // Escape asks first when something changed (the Shortcut below)

    // ---- the pages, in the nav's order; words = more words the search box finds the page by ----
    readonly property bool probeBusy: postPg.reconnectWait // a page still following a job (Main.qml probeBusy)
    readonly property var groups: [
        { heading: "GENERAL", pages: ["Appearance", "Help & tips"] },
        { heading: "LIVE", pages: ["Stream", "Show", "Scenes", "Camera", "Game effects", "Mission", "Transitions", "Connections", "Chat & bots", "Chat layer"] }, // Camera: D491, Game effects: D493, Mission: D495, Show: D511, Scenes: MV1 (D515), Chat layer: D535
        { heading: "STUDIO", pages: ["Editing", "Preview"] },
        { heading: "CLIPS", pages: ["Clips", "Posting & growth", "Folders", "Storage", "Downloads"] },
        { heading: "LOOKS", pages: dlg.looksPages }, // D517: one page per category (data/look-settings/categories.json); App themes stay in Appearance
        { heading: "", pages: ["Advanced"] }
    ]
    readonly property var pageIds: ({ "Appearance": "appearance", "Help & tips": "", "Stream": "stream", "Transitions": "transitions",
        "Show": "show", "Scenes": "scenes", "Camera": "camera", "Game effects": "livefx", "Mission": "mission", "Connections": "connections", "Chat & bots": "chat", "Chat layer": "chat-layer", "Editing": "editing", "Preview": "preview", "Clips": "clips",
        "Posting & growth": "posting", "Folders": "", "Storage": "", "Downloads": "", "Advanced": "advanced" })
    readonly property var pageWords: ({
        "Appearance": "theme colours colors look dark light effects reduce high performance animations motion",
        "Help & tips": "help tips tour welcome don't show again",
        "Stream": "stream bitrate resolution quality youtube twitch kick output encoder",
        "Show": "show automatic scenes auto switch starting soon lobby gameplay brb be right back ending roles pause resume",
        "Scenes": "scenes move layers glide slide switch move plugin transition easing curve zoom",
        "Camera": "camera pops facecam webcam pop in grow zoom punch shake flip swing neon glow frame voice talk always visible",
        "Mission": "mission military theme briefing debrief after action report clock helmet cam compass tango down operator down enlist callsign vote intel prediction tactical",
        "Game effects": "game effects live fx kill chain takeover replay hype meter emote fountain edge arcs voice word looks esports neon fire",
        "Transitions": "transitions scene change fade cut stinger",
        "Connections": "connections sign in account key youtube twitch kick",
        "Chat & bots": "chat bots streamer.bot speaker.bot integrations spoken chat speech voice read aloud spotlight highlight pin",
        "Chat layer": "chat layer list on stream messages overlay style theme neon glass terminal comic tactical card hologram commands bots hide mods members",
        "Editing": "editing scenes layers effects mixer",
        "Preview": "preview snap drag mouse move layers",
        "Clips": "clips reels record live matches top 3 kills length opening teaser transition speed quality",
        "Posting & growth": "posting posts auto-post schedule growth",
        "Folders": "folders recordings replays clips reels beatdrop long videos highlights post packages covers open where files saved",
        "Storage": "storage disk space free up delete remove old versions cache logs tidy clean",
        "Downloads": "downloads download models speech captions whisper face ai background pause resume cancel",
        "Advanced": "advanced developer"
    })
    // Looks (D517): titles and search words as in data/look-settings/categories.json; the pages not built yet say so plainly
    readonly property var looksPages: ["Transition looks", "Game effect looks", "Camera pop looks", "Chat effect looks", "Overlay and alert looks",
        "Mission and mascot looks", "Scene looks", "Reel looks", "Music", "Imported elements"]
    readonly property var looksSoon: looksPages.filter(t => ["Imported elements", "Transition looks", "Game effect looks", "Camera pop looks", "Chat effect looks", "Overlay and alert looks", "Mission and mascot looks", "Scene looks", "Reel looks", "Music"].indexOf(t) < 0)
    readonly property var looksWords: ({
        "Transition looks": "looks scene transition wipe luma stinger easing length direction shader",
        "Game effect looks": "looks kill slam spark streak words colours volume cooldown esports neon fire",
        "Camera pop looks": "looks pop effects frames grow punch",
        "Chat effect looks": "looks chat storm spotlight styles charge",
        "Overlay and alert looks": "looks overlay elements alerts follow sub raid banner ticker badge card starting ending",
        "Mission and mascot looks": "looks mascot tone palette sitrep lines",
        "Scene looks": "looks grade realism filter colour grade",
        "Reel looks": "looks reel sfx name 3d ko card captions thumbnail beatdrop long video theme",
        "Music": "looks music tracks songs bed brb start end clip music",
        "Imported elements": "looks imported import drop folder green screen assets graphics stinger webm png library"
    })
    readonly property var knownPages: ["clips", "posting", "stream", "camera", "livefx", "mission", "transitions", "connections", "chat", "editing", "preview", "appearance", "advanced", "show", "scenes", "chat-layer"]
    readonly property var modes: [
        { value: "ask", rec: "Ask me each time I stop recording", live: "Ask me each time a stream ends" },
        { value: "after", rec: "Make clips automatically when I stop recording", live: "Make clips automatically when the stream ends" },
        { value: "while", rec: "Find the best moments while I record, then edit them into clips", live: "Find the best moments while I'm live, then edit them into clips" },
        { value: "off", rec: "Don't make clips", live: "Don't make clips" }
    ]
    readonly property var motionChoices: [{ value: "system", text: "Follow Windows" }, { value: "on", text: "Always on" }, { value: "off", text: "Off" }]

    // ---- loaded and draft state ----
    property bool ready: false
    property bool busy: false        // the settings are on their way: one open at a time
    property var info: ({})          // GET ui/api/settings: {settings, clips, reelLengths, reelHooks, reelTransition, look}
    property var flagList: []        // GET ui/api/flags
    property var start: ({})
    property var draft: ({})
    property var flagStart: ({})
    property var flagDraft: ({})
    property var guide: ({ tips: true, dismissed: 0, tourDone: false })
    // Transition looks (L1) changed the project transition: Settings > Transitions shows it again unless it has its own change
    function transitionsChanged() { if (transPg.active && !transPg.dirty) transPg.load() }
    property string page: "Clips"
    property string query: ""
    property bool saving: false      // closed by Save: no revert

    readonly property bool dirty: ready && isDirty()
    readonly property string reelError: ready ? reelProblems() : ""

    function set(k, v) { const d = Object.assign({}, draft); d[k] = v; draft = d }
    function setIn(k, id, field, v) {
        const d = Object.assign({}, draft), m = Object.assign({}, d[k]);
        m[id] = Object.assign({}, m[id]);
        m[id][field] = v;
        d[k] = m;
        draft = d;
    }
    function setFlagDraft(id, on) { const f = Object.assign({}, flagDraft); f[id] = on; flagDraft = f }

    // The flags of one page, A-Z by plain name (a flag with a page this window does not know goes to Advanced).
    // A finished feature ("setting": true in data/flags.json, 2026-11-26) is not in the FEATURES card: it has its own
    // toggle with plain words in its section (FeatureSwitch), saved to settings.json; settingRows lists them for search.
    function flagRows(pageId) { return pageRows(pageId, false) }
    function settingRows(pageId) { return pageRows(pageId, true) }
    function pageRows(pageId, setting) {
        const rows = [];
        for (const f of flagList) {
            if ((f.setting === true) !== setting) continue;
            const pg = knownPages.includes(f.page) ? f.page : "advanced";
            if (pg === pageId) rows.push({ id: f.id, label: f.label || f.id, summary: f.summary || "", page: pg });
        }
        rows.sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()));
        return rows;
    }
    function hasFeature(id) { return flagList.some(f => f.id === id) }
    function flagLabel(id) { const f = flagList.find(x => x.id === id); return f && f.label ? f.label : id }
    function flagOn(id) { return flagStart[id] === true }

    // ---- search: a page shows when its title, its words or one of its feature rows matches every typed word ----
    function pageText(t) {
        let s = t + " " + (pageWords[t] || looksWords[t] || "");
        const pid = pageIds[t];
        if (pid) for (const r of flagRows(pid).concat(settingRows(pid))) s += " " + r.label + " " + r.summary;
        return s.toLowerCase();
    }
    function matches(t) {
        const q = query.trim().toLowerCase();
        if (q === "") return true;
        const text = pageText(t);
        return q.split(/\s+/).every(w => text.includes(w));
    }
    readonly property string tabLook: Theme.rareui && Theme.fx !== "plain" && Theme.tabsStyle === "slide" ? "slide" : ""
    readonly property bool tabFull: Theme.fx === "full" && Theme.motion
    readonly property var shownPages: {
        const out = [];
        for (const g of groups) for (const t of g.pages) if (matches(t)) out.push(t);
        return out;
    }
    onShownPagesChanged: if (shownPages.length && !shownPages.includes(page)) page = shownPages[0]

    // ---- open ----
    property var loadedPages: ({})
    function ensurePageLoaded(p) {
        if (!opened || !p || loadedPages[p]) return;
        const next = Object.assign({}, loadedPages);
        next[p] = true;
        loadedPages = next;
        if (p === "Posting & growth" && store.flags["posting"] === true && !postPg.started) postPg.load();
        else if (p === "Chat & bots") {
            if (store.flags["integrations"] === true && !chatPg.started) chatPg.load();
            chatPg.loadSpoken(); // D450: Spoken chat is not behind the integrations flag
            chatPg.loadSpotlight(); // D507: Chat Spotlight live prefs and layer presence
            chatPg.loadWordSlam(); // D522: Chat Word Slam layer presence
            chatPg.loadLuckyDraw(); // D526: CODM lucky draw layer presence
        } else if (p === "Camera") camPg.loadCamPop(); // D487: Camera pops (own page since D491)
        else if (p === "Show") showPg.load(); // D511: automatic scenes
        else if (p === "Scenes") scenesPg.load(); // MV1 (D515): Move layers between scenes
        else if (p === "Game effects") gfxPg.load(); // D493: Game effects
        else if (p === "Mission") missionPg.loadRadio(); // D500: the SITREP radio voice name
        else if (p === "Stream" && store.flags["stream-settings"] === true && !streamPg.started) streamPg.load();
        else if (p === "Transitions" && store.flags["stream-settings"] === true && store.flags["transitions"] === true && !transPg.started) transPg.load();
    }
    onPageChanged: ensurePageLoaded(page)

    function openAt(startPage) {
        if (opened) { if (startPage) page = startPage; return }
        if (busy) return;
        busy = true;
        loadedPages = ({});
        streamPg.reset();
        transPg.reset();
        postPg.reset();
        chatPg.reset();
        connPg.reset();
        Api.get("ui/api/flags", (fok, fb, ferr) => {
            if (fok && Array.isArray(fb.flags)) store.takeFlags(fb.flags);
            else if (!fok) store.say("Feature switches could not be refreshed: " + ferr);
            Api.get("ui/api/settings", (ok, b, err) => {
                busy = false;
                if (!ok) return store.say("Settings not available: " + err);
                fill(b);
                page = startPage || "Clips";
                query = "";
                saving = false;
                open();
                ensurePageLoaded(page);
                if (wantOnly !== "") { const w = wantOnly; wantOnly = ""; connectOutput(w) }
            });
        });
    }

    function fill(b) {
        info = b || {};
        flagList = store.flagList;
        const fs = {};
        for (const f of flagList) fs[f.id] = f.on === true;
        flagStart = fs;
        flagDraft = Object.assign({}, fs);
        const st = info.settings || {}, c = st.clips || {}, f = st.folders || {}, ui = st.ui || {};
        const gate = c.matchGate || {};
        const kills = typeof gate.minKills === "number" ? gate.minKills : -1;
        const reel = {};
        for (const t of ((info.reelLengths || {}).types || [])) reel[t.id] = { lo: Math.round(t.minSec), hi: Math.round(t.maxSec) };
        const hooks = {};
        for (const t of ((info.reelHooks || {}).types || [])) hooks[t.id] = { on: t.on !== false, sec: typeof t.teaserSec === "number" ? t.teaserSec : 2 };
        const tr = info.reelTransition || {};
        const s = {
            recording: modes.some(m => m.value === c.recording) ? c.recording : "ask",
            live: modes.some(m => m.value === c.live) ? c.live : "ask",
            hadRecordLive: c.recordLive !== undefined,
            recordLive: c.recordLive !== false,
            hadCleanGameplay: c.cleanGameplay !== undefined, // D413 clean gameplay recording: on unless set off
            cleanGameplay: c.cleanGameplay !== false,
            hadCleanPause: c.cleanGameplayPauseLive !== undefined, // D488 b: paused while streaming unless set off
            cleanPause: c.cleanGameplayPauseLive !== false,
            hadGoEasy: c.goEasy !== undefined, // job pacing (2026-11-27): on unless set off
            goEasy: c.goEasy !== false,
            // universal clip speed & video quality (D502 Part 2): absent = Balanced / High
            speed: typeof c.speed === "string" ? c.speed : ((info.speed || {}).defaultStage || "balanced"),
            quality: typeof c.quality === "string" ? c.quality : "high",
            hadGate: c.matchGate !== undefined,
            top3: gate.top3 !== undefined ? gate.top3 === true : true,
            killsN: kills > 0 ? kills : -1,
            killsOn: kills > 0,
            kills: kills > 0 ? kills : 5,
            reel: reel,
            hooks: hooks,
            transKind: tr.kind || "",
            transMs: typeof tr.ms === "number" ? tr.ms : 0,
            look: info.look && info.look.look ? JSON.parse(JSON.stringify(info.look.look)) : null, // FX (D411) clip look
            reelStyles: c.reelStyles ? JSON.parse(JSON.stringify(c.reelStyles)) : null, // RS3 (D412) style per reel type, mix
            realismLooks: realismStart(c.realismLooks), // RL4 (D445) realism look per edit type (D459 defaults)
            slowMotion: slowStart(), // D459 slow motion per edit type
            montageMusic: info.montageMusic && info.montageMusic.value ? JSON.parse(JSON.stringify(info.montageMusic.value)) : null, // D414 NCS library
            recDir: f.recordings || "",
            hadReplays: f.replays !== undefined && f.replays !== null && f.replays !== "",
            replaysDir: f.replays || "",
            clipDir: f.clips || "",
            hadBeatdrop: f.beatdrop !== undefined && f.beatdrop !== null && f.beatdrop !== "",
            beatdropDir: f.beatdrop || "",
            hadLongVideos: f.longVideos !== undefined && f.longVideos !== null && f.longVideos !== "",
            longVideosDir: f.longVideos || "",
            hadPostPackages: f.postPackages !== undefined && f.postPackages !== null && f.postPackages !== "",
            postPackagesDir: f.postPackages || "",
            theme: Theme.id,
            effects: Theme.effects(),
            reduceBefore: Theme.effects() === "reduced",
            motion: ["system", "on", "off"].includes(ui.motion) ? ui.motion : "system",
            snap: ui.snap === true
        };
        start = s;
        draft = Object.assign({}, s);
        const g = ui.guide || {};
        guide = { tips: g.tips !== false, dismissed: Array.isArray(g.dismissed) ? g.dismissed.length : 0, tourDone: g.tourDone === true };
        ready = true;
    }

    // ---- the reel transition kinds: the length box follows the kind (its range, or none for Cut) ----
    function transKinds() { return ((info.reelTransition || {}).kinds) || [] }
    function kindRange(k) { const x = transKinds().find(t => t.id === k); return x && x.ms ? x.ms : null }
    function pickKind(k) {
        const r = kindRange(k);
        const d = Object.assign({}, draft);
        d.transKind = k;
        if (r) d.transMs = typeof r.default === "number" ? r.default : r.min;
        draft = d;
    }

    // ---- the clip look (FX1-FX4, D411): ticks per group, randomise, locks and tunables, all in the draft ----
    function lookGroup(g) { return ((info.look || {}).groups || {})[g] || { ticks: "", options: [] } }
    function setLook(g, k, v) {
        const d = Object.assign({}, draft), l = JSON.parse(JSON.stringify(d.look || {}));
        if (g === "") l[k] = v; else l[g][k] = v;
        d.look = l;
        draft = d;
    }
    function tickLook(g, id, on) { // keeps the order of the options; an unticked lock is cleared
        const tk = lookGroup(g).ticks, cur = (draft.look[g] || {})[tk] || [];
        const next = lookGroup(g).options.map(o => o.id).filter(x => x === id ? on : cur.includes(x));
        setLook(g, tk, next);
        if (!on && draft.look[g].lock === id) setLook(g, "lock", null);
    }

    // ---- reel styles (RS3, D412): the style per reel type and the styles that join the mix, in the draft ----
    function setReelStyle(t, id) {
        const d = Object.assign({}, draft), r = JSON.parse(JSON.stringify(d.reelStyles || {}));
        r.byType = Object.assign({}, r.byType || {}); r.byType[t] = id === "" ? null : id;
        d.reelStyles = r; draft = d;
    }
    function poolReelStyle(id, on) {
        const d = Object.assign({}, draft), r = JSON.parse(JSON.stringify(d.reelStyles || {})), cur = r.pool || [];
        r.pool = on ? cur.filter(x => x !== id).concat([id]) : cur.filter(x => x !== id);
        d.reelStyles = r; draft = d;
    }

    // ---- realism looks (RL4, D445): per reel type off, one look, or random from the ticked looks, in the draft ----
    function realismTypes() { return ((info.realismLooks || {}).types) || ["reel", "impact", "montage", "beatdrop", "countdown", "long"] }
    // D459: what a type with nothing saved gets (data/clip/reel-edit-defaults.json, from the server)
    function realismDefault() { return JSON.parse(JSON.stringify((info.realismLooks || {}).defaults || { mode: "random", look: null, ticks: ["filmic", "cinematic", "dark-cinematic", "gritty-war"] })) }
    // RL5: the studio's look list (read again after a look of the user's own is made, renamed or deleted), else the
    // one Settings read when it opened
    readonly property var realismLooks: (store.looks && store.looks.length) ? store.looks : (((info.realismLooks || {}).looks) || [])
    function realismStart(v) {
        const by = (v && v.byType) || {}, out = { byType: {} };
        for (const t of realismTypes()) {
            const x = by[t];
            out.byType[t] = (x && ["off", "one", "random"].includes(x.mode))
                ? { mode: x.mode, look: x.look || null, ticks: Array.isArray(x.ticks) ? x.ticks.slice() : [] } : realismDefault();
        }
        return out;
    }
    function setRealism(t, mode, look) { // mode off | one (with look) | random; the ticks are kept for later
        const d = Object.assign({}, draft), r = JSON.parse(JSON.stringify(d.realismLooks || realismStart(null)));
        const x = r.byType[t] || realismDefault();
        x.mode = mode;
        if (mode === "one") x.look = look;
        r.byType[t] = x; d.realismLooks = r; draft = d;
    }
    function tickRealism(t, id, on) { // keeps the library order
        const d = Object.assign({}, draft), r = JSON.parse(JSON.stringify(d.realismLooks || realismStart(null)));
        const x = r.byType[t] || realismDefault(), ids = realismLooks.map(l => l.id);
        x.ticks = ids.filter(i => i === id ? on : x.ticks.includes(i));
        r.byType[t] = x; d.realismLooks = r; draft = d;
    }

    // ---- slow motion (D459): per edit type on/off and the slow part's speed, in the draft ----
    function slowInfo() { return info.slowMotion || { types: ["reel", "impact", "montage", "beatdrop", "long"], defaults: { on: true, factor: 0.5 }, range: { min: 0.5, max: 0.9, step: 0.05 }, value: { byType: {} } } }
    function slowStart() {
        const si = slowInfo(), by = (si.value && si.value.byType) || {}, out = { byType: {} };
        for (const t of si.types) {
            const x = by[t] || {};
            out.byType[t] = { on: typeof x.on === "boolean" ? x.on : si.defaults.on, factor: typeof x.factor === "number" ? x.factor : si.defaults.factor };
        }
        return out;
    }
    function setSlow(t, k, v) { // k: "on" | "factor"
        const d = Object.assign({}, draft), r = JSON.parse(JSON.stringify(d.slowMotion || slowStart()));
        r.byType[t] = Object.assign({}, r.byType[t] || slowInfo().defaults);
        r.byType[t][k] = k === "factor" ? Math.round(v * 100) / 100 : v;
        d.slowMotion = r; draft = d;
    }

    // ---- checks, changes and the body Save sends ----
    function reelProblems() {
        let bad = "";
        for (const t of ((info.reelLengths || {}).types || [])) {
            const r = draft.reel ? draft.reel[t.id] : null;
            if (r && r.lo > r.hi) bad += (bad ? " " : "") + t.id + ": the shortest (" + r.lo + " s) is longer than the longest (" + r.hi + " s).";
        }
        return bad;
    }
    function same(a, b) { return JSON.stringify(a) === JSON.stringify(b) }
    function transMsNow(d) { return kindRange(d.transKind) ? d.transMs : 0 }
    function isDirty() {
        const d = draft, s = start;
        for (const k of ["recording", "live", "recordLive", "cleanGameplay", "cleanPause", "goEasy", "speed", "quality", "top3", "theme", "effects", "motion", "snap", "transKind"])
            if (d[k] !== s[k]) return true;
        if ((d.killsOn ? d.kills : -1) !== s.killsN) return true;
        if (!same(d.reel, s.reel) || !same(d.hooks, s.hooks) || !same(d.look, s.look) || !same(d.reelStyles, s.reelStyles) || !same(d.montageMusic, s.montageMusic) || !same(d.realismLooks, s.realismLooks) || !same(d.slowMotion, s.slowMotion)) return true;
        if (transMsNow(d) !== (kindRange(d.transKind) ? s.transMs : 0)) return true;
        for (const k of ["recDir", "replaysDir", "clipDir", "beatdropDir", "longVideosDir", "postPackagesDir"])
            if (String(d[k] || "").trim() !== String(s[k] || "").trim()) return true;
        for (const id in flagDraft) if ((flagStart[id] === true) !== flagDraft[id]) return true;
        return streamPg.dirty || transPg.dirty || postPg.dirty || chatPg.dirty;
    }
    function body() {
        const d = draft, s = start, out = {};
        const clips = { recording: d.recording, live: d.live };
        const kills = d.killsOn ? d.kills : -1;
        // each newer key is sent only when it matters: an older server refuses a key it does not know
        if (s.hadGate || d.top3 !== s.top3 || kills !== s.killsN) clips.matchGate = { top3: d.top3, minKills: kills > 0 ? kills : null };
        if (s.hadRecordLive || d.recordLive !== s.recordLive) clips.recordLive = d.recordLive;
        if (s.hadCleanGameplay || d.cleanGameplay !== s.cleanGameplay) clips.cleanGameplay = d.cleanGameplay; // D413
        if (s.hadCleanPause || d.cleanPause !== s.cleanPause) clips.cleanGameplayPauseLive = d.cleanPause; // D488 b
        if (s.hadGoEasy || d.goEasy !== s.goEasy) clips.goEasy = d.goEasy;
        if (d.speed !== s.speed) clips.speed = d.speed; // universal speed (D502 Part 2)
        if (d.quality !== s.quality) clips.quality = d.quality; // video quality (D502 Part 2)
        const reel = {};
        for (const id in d.reel) if (!same(d.reel[id], s.reel[id])) reel[id] = { minSec: d.reel[id].lo, maxSec: d.reel[id].hi };
        if (Object.keys(reel).length) clips.reelLengths = reel;
        const hooks = {};
        for (const id in d.hooks) if (!same(d.hooks[id], s.hooks[id])) hooks[id] = { on: d.hooks[id].on, teaserSec: d.hooks[id].sec };
        if (Object.keys(hooks).length) clips.reelHooks = hooks;
        if (transKinds().length) {
            const ms = transMsNow(d);
            if (d.transKind !== s.transKind || ms !== (kindRange(d.transKind) ? s.transMs : 0)) clips.reelTransition = { kind: d.transKind, ms: ms };
        }
        if (d.look && !same(d.look, s.look)) clips.look = d.look; // clip look: sent whole, only when changed
        if (d.reelStyles && !same(d.reelStyles, s.reelStyles)) clips.reelStyles = d.reelStyles; // RS3: only when changed
        if (d.realismLooks && !same(d.realismLooks, s.realismLooks)) { // RL4: only the changed reel types
            const by = {};
            for (const t in d.realismLooks.byType) if (!same(d.realismLooks.byType[t], s.realismLooks.byType[t])) by[t] = d.realismLooks.byType[t];
            clips.realismLooks = { byType: by };
        }
        if (d.slowMotion && !same(d.slowMotion, s.slowMotion)) { // D459: only the changed edit types
            const by = {};
            for (const t in d.slowMotion.byType) if (!same(d.slowMotion.byType[t], s.slowMotion.byType[t])) by[t] = d.slowMotion.byType[t];
            clips.slowMotion = { byType: by };
        }
        if (d.montageMusic && !same(d.montageMusic, s.montageMusic)) { // D414: only the changed parts
            const mm = {};
            for (const k in d.montageMusic) if (!same(d.montageMusic[k], (s.montageMusic || {})[k])) mm[k] = d.montageMusic[k];
            clips.montageMusic = mm;
        }
        out.clips = clips;
        const folders = { recordings: d.recDir.trim() || null, clips: d.clipDir.trim() || null };
        if (s.hadReplays || d.replaysDir.trim() !== s.replaysDir.trim()) folders.replays = d.replaysDir.trim() || null;
        if (s.hadBeatdrop || d.beatdropDir.trim() !== s.beatdropDir.trim()) folders.beatdrop = d.beatdropDir.trim() || null;
        if (s.hadLongVideos || d.longVideosDir.trim() !== s.longVideosDir.trim()) folders.longVideos = d.longVideosDir.trim() || null;
        if (s.hadPostPackages || d.postPackagesDir.trim() !== s.postPackagesDir.trim()) folders.postPackages = d.postPackagesDir.trim() || null;
        out.folders = folders;
        const ui = {};
        if (d.motion !== s.motion) ui.motion = d.motion;
        if (d.theme !== s.theme) ui.theme = d.theme;
        if (d.effects !== s.effects) ui.effects = d.effects;
        if (d.snap !== s.snap) ui.snap = d.snap;
        if (Object.keys(ui).length) out.ui = ui;
        return out;
    }

    // ---- Save, Cancel, the unsaved question ----
    function save() {
        if (!opened) return false;
        if (reelError) {
            page = "Clips";
            store.say("Not saved: Settings > Clips has a reel whose shortest length is longer than its longest.");
            return false;
        }
        if (streamPg.blocksSave) { // a Stream value over a platform limit keeps Settings open on that page (the limit is shown there)
            page = "Stream";
            store.say("Not saved: Settings > Stream has a value over a platform limit (shown in red).");
            return false;
        }
        if (postPg.blocksSave) { // no kind of clip chosen: keeps Settings open on that page (the note is shown there)
            page = "Posting & growth";
            store.say("Not saved: Settings > Posting & growth > Auto-post needs at least one kind of clip.");
            return false;
        }
        const b = body(), d = draft, s = start;
        const flagChanges = [];
        for (const id in flagDraft) if ((flagStart[id] === true) !== flagDraft[id]) flagChanges.push([id, flagDraft[id], flagLabel(id)]);
        transPg.save(); // its own routes, like the Stream page
        postPg.save(); // its own route, only when the card changed
        chatPg.save(); // its own route, only when a port or the remote choice changed
        streamPg.save(); // its own route; the server checks every value again (before the window closes: closing resets the page)
        saving = true;
        unsaved.close();
        close();
        store.saveSettings(b);
        if (d.motion !== s.motion) Theme.setMotionMode(d.motion);
        // the flag switches apply now, on and off alike (D332: the Save click is the decision)
        for (const [id, on, label] of flagChanges) store.setFlag(id, on, label);
        return true;
    }
    function cancel() {
        if (!opened) return false;
        if (dirty) { unsaved.open(); return true }
        close();
        return true;
    }
    function discard() { unsaved.close(); close() }
    onClosed: {
        if (!saving && ready) { // a theme or effects level tried on the cards goes back
            if (Theme.id !== start.theme) Theme.setCurrent(start.theme);
            if (Theme.effects() !== start.effects) Theme.setEffects(start.effects);
        }
        ready = false;
    }

    // The Go live chooser's "Add the key": Settings > Connections with only that output (its quality keys too).
    property string wantOnly: ""
    function openConnections(id) {
        if (opened) return connectOutput(id);
        wantOnly = id;
        openAt("Connections");
    }
    // Edit output > Connect: Settings > Connections with only that output (the widget opens the same page for it in a
    // window of its own); "Show all outputs" brings the others back.
    function connectOutput(id) {
        query = "";
        page = "Connections";
        connPg.showOnly(id);
    }

    // theme and effects are tried live while Settings is open
    function pickTheme(id) { set("theme", id); Theme.setCurrent(id) }
    function setPerformance(on) {
        const d = Object.assign({}, draft);
        if (on) { d.reduceBefore = d.effects === "reduced"; d.effects = "performance" }
        else d.effects = d.reduceBefore ? "reduced" : "full";
        draft = d;
        Theme.setEffects(d.effects);
    }
    function setReduce(on) {
        if (draft.effects === "performance") return;
        set("effects", on ? "reduced" : "full");
        Theme.setEffects(draft.effects);
    }

    // ---- Help & tips: these act at once, as on the widget page ----
    function guideSave(part, then) {
        Api.post("ui/api/settings", { ui: { guide: part } }, (ok, b, err) => {
            if (!ok) return store.say("Not saved: " + err);
            if (then) then();
        });
    }
    function setTips(on) { guideSave({ tips: on }, () => { guide = Object.assign({}, guide, { tips: on }); guideSaved({ tips: on }) }) }
    function resetTips() { guideSave({ dismissed: [], tourDone: false }, () => { guide = Object.assign({}, guide, { dismissed: 0, tourDone: false }); guideSaved({ dismissed: [], tourDone: false }) }) }
    signal guideSaved(var part)  // the main window's tips follow at once
    signal replayTour()          // Replay the welcome tour: Settings closes (nothing saved), then the tour starts
    // The main window changed its tips (a "Don't show again", a finished tour): the page shows it.
    function guideFrom(g) { guide = { tips: g.tips, dismissed: g.dismissed.length, tourDone: g.tourDone } }
    function replayGuide() { discard(); replayTour() }
    // Probe (tests): guide-settings:<tips-on|tips-off|reset|replay>, on the real controls of Settings > Help & tips.
    function guideProbe(x) {
        if (!opened) return false;
        if (x === "tips-on" || x === "tips-off") { guideTipsSwitch.checked = x === "tips-on"; guideTipsSwitch.toggled(); return true }
        if (x === "reset") { guideResetBtn.clicked(); return true }
        if (x === "replay") { guideReplayBtn.clicked(); return true }
        return false;
    }

    Shortcut {
        sequence: "Escape"
        enabled: dlg.opened && !unsaved.opened && !outDlg.opened
        onActivated: dlg.cancel()
    }

    background: Rectangle {
        color: Theme.c.bg
        radius: Theme.radiusLarge
        border.width: 1
        border.color: Theme.c.border
    }

    contentItem: Item {
        // the nav: search box and the pages in groups
        Rectangle {
            id: navBox
            objectName: "settingsNav"
            anchors { left: parent.left; top: parent.top; bottom: parent.bottom; margins: Theme.sp.l; bottomMargin: 0 }
            width: 210
            color: Theme.c.panel
            radius: Theme.radiusMedium
            border.width: 1
            border.color: Theme.c.border
            property Item current: null // the button of the chosen page (slide look)
            property Item hoverBtn: null
            UField {
                id: search
                objectName: "settingsSearch"
                anchors { left: parent.left; right: parent.right; top: parent.top; margins: Theme.sp.m }
                label: "Search settings"
                placeholderText: "Search settings"
                text: dlg.query
                onTextChanged: if (text !== dlg.query) dlg.query = text
            }
            Flickable {
                anchors { left: parent.left; right: parent.right; top: search.bottom; bottom: parent.bottom; margins: Theme.sp.s; topMargin: Theme.sp.s }
                contentHeight: navCol.height
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                Item { // read by the probe (tab look, no loop)
                    objectName: "tabLook:settings"
                    readonly property string look: dlg.tabLook
                    readonly property bool loop: false
                }
                Loader { // the sliding pill and the hover pill sit behind the page buttons (a Flickable child, not in the column)
                    active: dlg.tabLook === "slide"
                    sourceComponent: Item {
                        NavPill {
                            id: slidePill
                            host: navCol
                            target: navBox.current
                            animate: dlg.tabFull
                            fill: Theme.c.field
                            radius: Theme.radiusSmall
                            stiffness: 320
                            damping: 32
                            mass: 0.9
                        }
                        NavPill {
                            host: navCol
                            target: navBox.hoverBtn !== navBox.current ? navBox.hoverBtn : null
                            animate: false // the plan's hover fade: 150 ms, no slide
                            fill: Theme.c.text
                            fillOpacity: 0.06
                            radius: Theme.radiusSmall
                        }
                    }
                }
                Column {
                    id: navCol
                    width: parent.width
                    spacing: 2
                    Repeater {
                        model: dlg.groups
                        delegate: Column {
                            id: grp
                            required property var modelData
                            width: navCol.width
                            readonly property var shown: modelData.pages.filter(t => dlg.shownPages.includes(t))
                            visible: shown.length > 0
                            Text {
                                objectName: "navGroup:" + grp.modelData.heading
                                visible: grp.modelData.heading !== ""
                                height: 30
                                leftPadding: Theme.sp.m
                                verticalAlignment: Text.AlignBottom
                                bottomPadding: Theme.sp.xs
                                text: grp.modelData.heading
                                color: Theme.c.muted
                                font.family: Theme.family
                                font.pixelSize: Theme.ty.caption
                                font.weight: Font.Bold
                                font.letterSpacing: 1.2
                            }
                            Item { visible: grp.modelData.heading === ""; width: 1; height: 12 }
                            Repeater {
                                model: grp.shown
                                delegate: Button {
                                    id: navBtn
                                    required property string modelData
                                    objectName: "nav:" + modelData
                                    width: navCol.width
                                    height: 32
                                    text: modelData
                                    checkable: false
                                    hoverEnabled: true
                                    focusPolicy: Qt.StrongFocus
                                    Accessible.name: modelData
                                    readonly property bool current: dlg.page === modelData
                                    readonly property bool slide: dlg.tabLook === "slide"
                                    onClicked: dlg.page = modelData
                                    onCurrentChanged: if (current) navBox.current = navBtn
                                    Component.onCompleted: if (current) navBox.current = navBtn
                                    Component.onDestruction: { if (navBox.current === navBtn) navBox.current = null; if (navBox.hoverBtn === navBtn) navBox.hoverBtn = null }
                                    onHoveredChanged: if (hovered) navBox.hoverBtn = navBtn; else if (navBox.hoverBtn === navBtn) navBox.hoverBtn = null
                                    scale: slide && dlg.tabFull && down ? 0.95 : 1
                                    Behavior on scale { enabled: navBtn.slide && dlg.tabFull; NumberAnimation { duration: 120 } }
                                    contentItem: Text {
                                        leftPadding: Theme.sp.xs
                                        text: navBtn.text
                                        color: navBtn.current || (navBtn.slide && navBtn.hovered) ? Theme.c.text : Theme.c.muted
                                        font.family: Theme.family
                                        font.pixelSize: Theme.ty.body
                                        font.weight: navBtn.current ? Font.DemiBold : Font.Normal
                                        verticalAlignment: Text.AlignVCenter
                                        elide: Text.ElideRight
                                    }
                                    background: Rectangle {
                                        radius: Theme.radiusSmall
                                        color: navBtn.slide ? "transparent" : navBtn.current ? Theme.c.field : navBtn.hovered ? Qt.lighter(Theme.c.panel, 1.15) : "transparent"
                                        border.width: navBtn.visualFocus ? 1 : 0
                                        border.color: Theme.c.accentHi
                                        Rectangle {
                                            visible: navBtn.current && !navBtn.slide
                                            width: 3
                                            height: parent.height - 12
                                            anchors.verticalCenter: parent.verticalCenter
                                            radius: 1.5
                                            color: Theme.c.accent
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Text {
                        objectName: "settingsNothing"
                        visible: dlg.shownPages.length === 0
                        width: navCol.width
                        padding: Theme.sp.m
                        wrapMode: Text.Wrap
                        text: "Nothing found for \"" + dlg.query.trim() + "\"."
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                }
            }
        }

        // the pages
        Item {
            id: pages
            anchors { left: navBox.right; right: parent.right; top: parent.top; bottom: parent.bottom; leftMargin: Theme.sp.l; rightMargin: Theme.sp.l; topMargin: Theme.sp.l }
            visible: dlg.ready && dlg.shownPages.length > 0

            // Looks (D517): the pages of the later parts (L1-L5) say so; no controls until they are real
            Repeater {
                model: dlg.looksSoon
                delegate: SettingsPage {
                    required property string modelData
                    box: dlg
                    width: pages.width
                    height: pages.height
                    title: modelData
                    pageId: ""
                    lead: "Coming in a later update."
                }
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Transition looks"
                pageId: ""
                lead: "How each scene transition looks, per canvas: one that always plays, or a random one from those you tick. Changes save at once."
                SettingsTransitionLooks { id: trLooksPg; box: dlg } // L1 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Game effect looks"
                pageId: ""
                lead: "How each game effect looks: its colours, length, words and volume, and which look or burst plays. Changes save at once and play from the next effect, also while live."
                SettingsGameFxLooks { id: gfxLooksPg; box: dlg } // L2 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Camera pop looks"
                pageId: ""
                lead: "How each camera pop looks: its speed, size and strength, and which pop plays. Changes save at once and the next pop uses them, also while live."
                SettingsCameraPopLooks { id: popLooksPg; box: dlg } // L2 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Chat effect looks"
                pageId: ""
                lead: "How each chat effect looks: the spotlight styles, the chat storms and Chat Charge, and which one plays. Changes save at once: the spotlight uses them from its next card, storms and the charge when their page next loads, also while live."
                SettingsChatLooks { id: chatLooksPg; box: dlg } // L3 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Overlay and alert looks"
                pageId: ""
                lead: "How your overlay elements and viewer alerts look: the style of each element type, a graphic from your imports with the live words under or beside it, and the alerts. Changes save at once and show from the next update, also while live."
                SettingsOverlayLooks { id: ovLooksPg; box: dlg } // L3 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Mission and mascot looks"
                pageId: ""
                lead: "How the Mission page and the mascots look: tone, colours, the SITREP lines per game moment and which mascot shows. Changes save at once and show from the next update or game moment, also while live."
                SettingsMissionLooks { id: missionLooksPg; box: dlg } // L4 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Reel looks"
                pageId: ""
                lead: "How your reels look: the joins and their sounds, your name, K.O. cards, captions, the hook, BeatDrop effects and titles, and the long video themes. Changes save at once and are used from the next reel."
                SettingsReelMusicLooks { id: reelLooksPg; box: dlg; pageId: "reel-looks" } // L5 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Music"
                pageId: ""
                lead: "Music for your reels and for the Starting, BRB and Ending scenes, from your imported tracks. Changes save at once."
                SettingsReelMusicLooks { id: musicLooksPg; box: dlg; pageId: "music" } // L5 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Scene looks"
                pageId: ""
                lead: "The colour grades for the game picture of a scene and the starting values of the layer filters. Changes save at once and are used the next time a grade is applied or a filter is switched on."
                SettingsSceneLooks { id: sceneLooksPg; box: dlg } // L4 (D517)
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Imported elements"
                pageId: ""
                lead: "Graphics, clips and music you drop in your elements folder. Ujwalam removes green screens once, offline, and never changes your files. Pick what each one is for."
                SettingsLooks { id: looksPg; box: dlg }
            }
            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Appearance"
                pageId: "appearance"
                body: Component { SettingsAppearance { box: dlg } } // made on first show (D432)
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Help & tips"
                UCard {
                    title: "TIPS FOR NEW USERS"
                    USwitch {
                        id: guideTipsSwitch
                        objectName: "guideTips"
                        width: parent.width
                        text: "Show tips for new users"
                        checked: dlg.guide.tips
                        onToggled: dlg.setTips(checked)
                    }
                    Text {
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: "Tips are small cards that explain what Ujwalam is doing, in front of and behind the scenes. These buttons act at once. The ? button in the top bar always opens Help."
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Text {
                        objectName: "guideStatus"
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: dlg.guide.dismissed + " tip(s) hidden with \"Don't show again\". The welcome tour is " +
                              (dlg.guide.tourDone ? "done or hidden." : "not hidden.")
                        color: Theme.c.text
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                    Row {
                        spacing: Theme.sp.s
                        UButton {
                            id: guideResetBtn
                            objectName: "guideReset"
                            text: "Reset all \"Don't show again\""
                            onClicked: dlg.resetTips()
                        }
                        UButton {
                            id: guideReplayBtn
                            objectName: "guideReplay"
                            text: "Replay the welcome tour"
                            onClicked: dlg.replayGuide()
                        }
                    }
                }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Stream"
                pageId: "stream"
                lead: !dlg.flagOn("stream-settings") ? "Switch on " + dlg.flagLabel("stream-settings") + " below and click Save to use these settings." : ""
                SettingsStream { id: streamPg; box: dlg; editor: outDlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Show"
                pageId: "show"
                lead: "Automatic scenes: while live, Ujwalam puts your Starting soon, lobby, gameplay, BRB and Ending scenes on air by itself, following your stream and your game."
                SettingsShow { id: showPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Scenes"
                pageId: "scenes"
                lead: "How scene switches look. With Move, the layers two scenes share glide to their new place."
                SettingsScenes { id: scenesPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Camera"
                pageId: "camera"
                lead: "Your camera can stay hidden and pop in when you talk, when chat is busy or now and then. Pick how it comes in under Pop effects."
                SettingsCamera { id: camPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Game effects"
                pageId: "livefx"
                lead: "Effects that react to your game while live: kill-chain moments, replays, a hype meter and your voice callout words. Add the layers to your scene once, then pick what plays."
                SettingsGameFx { id: gfxPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Mission"
                pageId: "mission"
                lead: "Military mission overlays for your game: a briefing before a match, a debrief after it, SITREP radio lines on game moments, HUD frames and chat play. Add the Mission overlay with a Mission scene option (Add scene) or as an overlay layer."
                SettingsMission { id: missionPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Transitions"
                pageId: "transitions"
                lead: !dlg.flagOn("transitions") ? "Switch on " + dlg.flagLabel("transitions") + " below and click Save to use these settings."
                    : !dlg.flagOn("stream-settings") ? "These settings also need " + dlg.flagLabel("stream-settings") + ": switch it on in Settings > Stream and click Save."
                    : ""
                SettingsTransitions { id: transPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Connections"
                pageId: "connections"
                lead: !dlg.flagOn("platform-connect") ? "Switch on " + dlg.flagLabel("platform-connect") + " below and click Save to connect platforms here." : ""
                SettingsConnections { id: connPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Chat layer"
                pageId: "chat-layer"
                lead: "Live chat from YouTube, Twitch and Kick on stream, as a layer you can move and resize. Pick a style, set the options and add it to your scenes. Changes save at once and show within a few seconds, also while live."
                SettingsChatLayer { id: chatLayerPg; box: dlg } // D535
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Chat & bots"
                pageId: "chat"
                lead: !dlg.flagOn("integrations") ? "Switch on " + dlg.flagLabel("integrations") + " below and click Save to use the bot ports and remote connections." : ""
                SettingsChat { id: chatPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Editing"
                pageId: "editing"
                UCard {
                    // finished features with their own toggle (2026-11-26; stored in settings.json)
                    title: "SCENES AND CAMERA"
                    FeatureSwitch {
                        box: dlg; fid: "scene-edit"
                        text: "Add and remove scenes and layers"
                        hint: "Lets you add and delete scenes and layers (a copy of a layer, a colour, a text, a device or an overlay). Not while live."
                    }
                    FeatureSwitch {
                        box: dlg; fid: "realism-look"
                        text: "Realism looks"
                        hint: "Adds \"Look\" to the scene menu: it puts a realism look (colour grade and light effects) on that scene's game capture. Pick \"No look\" to take it off again."
                    }
                    UButton { objectName: "sceneLooksLink"; text: "Customise look"; onClicked: dlg.page = "Scene looks" } // L4 (D517): grade strengths, layer filters

                    FeatureSwitch {
                        box: dlg; fid: "face-ai"
                        text: "Face AI on the camera"
                        hint: "Background removal, a camera that follows your face, and face stickers. Runs a face model on the GPU while it is on; off: the camera layer shows the plain camera. It also starts and stops the character voice: with a character picked (Audio mixer > Character), your mic has that voice only while this is on."
                    }
                }
                UCard {
                    // D536: how the character voice follows the roleplay (the controls are in the mixer heading)
                    title: "CHARACTER VOICE (ROLEPLAY)"
                    Text {
                        objectName: "voiceSettingsHow"
                        width: parent.width
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                        text: "How it works: in the Audio mixer heading, click Character and pick the character you play. While \"Face AI on the camera\" (above) is on, your mic gets that character's voice; it is your own voice, changed on this PC. Pick \"Character: None\" and your plain voice comes back at once; switch Face AI off and it comes back within 5 seconds. Both work while live. While a voice is on, the mixer shows a coloured \"Voice: <name>\" chip. To try a voice privately, put on headphones and click \"Hear myself (CUE)\" in the same window. More help: press F1 and search \"character voice\"."
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                }
                UCard {
                    title: "FACE AI MODELS"
                    visible: faceOffer.visible
                    DownloadsList { id: faceOffer; objectName: "faceOffer"; only: "face-ai-models" }
                }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Preview"
                pageId: "preview"
                UCard {
                    title: "MOVING LAYERS WITH THE MOUSE"
                    USwitch {
                        objectName: "settingsSnap"
                        width: parent.width
                        text: "Snap to preview edges and other layers"
                        hint: "On: a layer you drag or resize on the preview jumps into line when it comes close to an edge or the middle of the canvas, " +
                              "or to the edges and middle of another layer; a pink line shows where. Hold Alt while dragging to place it freely. " +
                              "Off: layers go exactly where you drop them. Changes when you click Save."
                        checked: dlg.draft.snap === true
                        onToggled: dlg.set("snap", checked)
                    }
                }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Clips"
                pageId: "clips"
                body: Component { SettingsClips { box: dlg } } // made on first show (D432)
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Posting & growth"
                pageId: "posting"
                lead: "Posts are reviewed in the Posts window, in the More menu, once Posts window is switched on below."
                SettingsPosting { id: postPg; box: dlg }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Folders"
                UCard {
                    title: "WHERE FILES ARE SAVED"
                    Repeater {
                        model: [
                            { kind: "recordings", key: "recDir", name: "Recordings", label: "Recordings" },
                            { kind: "replays", key: "replaysDir", name: "Replays", label: "Replays" },
                            { kind: "clips", key: "clipDir", name: "Clips", label: "Short clips & Reels" },
                            { kind: "beatdrop", key: "beatdropDir", name: "BeatDrop", label: "BeatDrop videos" },
                            { kind: "longVideos", key: "longVideosDir", name: "LongVideos", label: "Long videos / Highlights" },
                            { kind: "postPackages", key: "postPackagesDir", name: "PostPackages", label: "Post packages & covers" }
                        ]
                        delegate: Column {
                            id: fr
                            required property var modelData
                            readonly property string defaultHint: dlg.folderDefaultHint(fr.modelData.kind)
                            readonly property string activePath: dlg.folderActivePath(fr.modelData.kind, fr.modelData.key)
                            width: parent.width
                            spacing: Theme.sp.xs
                            Text {
                                text: fr.modelData.label + ":"
                                color: Theme.c.text
                                font.family: Theme.family
                                font.pixelSize: Theme.ty.body
                            }
                            Item {
                                width: parent.width
                                height: 36
                                UField {
                                    objectName: "folder" + fr.modelData.name
                                    anchors { left: parent.left; right: pick.left; rightMargin: Theme.sp.s; verticalCenter: parent.verticalCenter }
                                    label: fr.modelData.label
                                    placeholderText: "Default: " + fr.defaultHint
                                    text: dlg.draft[fr.modelData.key] || ""
                                    onTextChanged: if (dlg.ready && text !== dlg.draft[fr.modelData.key]) dlg.set(fr.modelData.key, text)
                                }
                                UButton {
                                    id: pick
                                    objectName: "folderPick" + fr.modelData.name
                                    anchors { right: reset.left; rightMargin: Theme.sp.xs; verticalCenter: parent.verticalCenter }
                                    text: "Browse"
                                    tip: "Choose a custom folder."
                                    onClicked: {
                                        const d = Api.chooseFolder("Choose a folder", dlg.draft[fr.modelData.key] || fr.activePath || "");
                                        if (d !== "") dlg.set(fr.modelData.key, d.replace(/\//g, "\\"));
                                    }
                                }
                                UButton {
                                    id: reset
                                    objectName: "folderDefault" + fr.modelData.name
                                    anchors { right: openBtn.left; rightMargin: Theme.sp.xs; verticalCenter: parent.verticalCenter }
                                    enabled: String(dlg.draft[fr.modelData.key] || "").trim() !== ""
                                    text: "Reset"
                                    tip: "Use the default folder."
                                    onClicked: dlg.set(fr.modelData.key, "")
                                }
                                UButton {
                                    id: openBtn
                                    objectName: "folderOpen" + fr.modelData.name
                                    anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                                    text: "Open folder"
                                    tip: "Open this folder in File Explorer."
                                    onClicked: dlg.openFolder(fr.modelData.kind)
                                }
                            }
                            Text {
                                objectName: "folderHint" + fr.modelData.name
                                width: parent.width
                                elide: Text.ElideMiddle
                                textFormat: Text.PlainText
                                text: String(dlg.draft[fr.modelData.key] || "").trim() !== ""
                                    ? ("Default: " + fr.defaultHint)
                                    : ("Active default: " + fr.defaultHint)
                                color: Theme.c.muted
                                font.family: Theme.family
                                font.pixelSize: Theme.ty.small
                                HoverHandler { id: fh }
                                ToolTip.visible: fh.hovered && fr.defaultHint !== ""
                                ToolTip.text: fr.defaultHint
                                ToolTip.delay: 400
                            }
                        }
                    }
                    Text {
                        width: parent.width
                        wrapMode: Text.Wrap
                        text: "Recordings and replays folders apply from the next time you start Ujwalam. Clip, BeatDrop, long video and post package folders apply to new jobs."
                        color: Theme.c.muted
                        font.family: Theme.family
                        font.pixelSize: Theme.ty.small
                    }
                }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Storage"
                lead: "How much room Ujwalam's data takes on this PC. Each button removes only what is safe, for good, and never while you are live or recording."
                body: Component { SettingsStorage { objectName: "settingsStorage"; box: dlg } } // made on first show (D432)
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Downloads"
                lead: "Ujwalam's setup carries everything to stream, record and make clips. These optional models are downloaded only when you click, never while you are live or recording, and each file is checked before it is used."
                body: Component { // made on first show (D432)
                    UCard {
                        title: "OPTIONAL MODELS"
                        DownloadsList { objectName: "downloadsList" }
                    }
                }
            }

            SettingsPage {
                box: dlg
                anchors.fill: parent
                title: "Advanced"
                pageId: "advanced"
                note: dlg.flagList.length ? "Every other feature switch is on its page. A switch changes when you click Save."
                                          : "The features are not loaded yet. Open Settings again in a moment."
            }
        }
    }

    footer: Item {
        implicitHeight: 64
        Text {
            objectName: "settingsError"
            anchors { left: parent.left; leftMargin: Theme.sp.l; right: buttons.left; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            visible: dlg.reelError !== ""
            text: "Not saved yet: a reel's shortest length is longer than its longest (Clips)."
            elide: Text.ElideRight
            color: Theme.c.danger
            font.family: Theme.family
            font.pixelSize: Theme.ty.small
        }
        Row {
            id: buttons
            anchors { right: parent.right; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
            spacing: Theme.sp.m
            UButton {
                objectName: "settingsCancel"
                text: "Cancel"
                onClicked: dlg.cancel()
            }
            UButton {
                objectName: "settingsSave"
                text: "Save"
                kind: "primary"
                onClicked: dlg.save()
            }
        }
    }

    // Unsaved changes (D332): Save changes / Discard / Cancel. Cancel keeps Settings open with the edits.
    Dialog {
        id: unsaved
        objectName: "settingsUnsaved"
        popupType: studioHidden ? Popup.Item : Popup.Window
        modal: true
        anchors.centerIn: parent
        width: 440
        title: "Unsaved changes"
        closePolicy: Popup.CloseOnEscape
        background: Rectangle {
            color: Theme.c.panel
            radius: Theme.radiusLarge
            border.width: 1
            border.color: Theme.c.border
        }
        header: Text {
            text: unsaved.title
            padding: Theme.sp.l
            bottomPadding: Theme.sp.s
            color: Theme.c.text
            font.family: Theme.ty.displayFamily
            font.pixelSize: Theme.ty.subtitle
            font.weight: Font.DemiBold
        }
        contentItem: Text {
            text: "Some settings were changed but not saved."
            wrapMode: Text.Wrap
            color: Theme.c.text
            font.family: Theme.family
            font.pixelSize: Theme.ty.body
        }
        footer: Item {
            implicitHeight: 64
            Row {
                anchors { right: parent.right; rightMargin: Theme.sp.l; verticalCenter: parent.verticalCenter }
                spacing: Theme.sp.m
                UButton { objectName: "unsavedCancel"; text: "Cancel"; onClicked: unsaved.close() }
                UButton { objectName: "unsavedDiscard"; text: "Discard"; onClicked: dlg.discard() }
                UButton { objectName: "unsavedSave"; text: "Save changes"; kind: "primary"; onClicked: dlg.save() }
            }
        }
    }

    // Add / Edit output (opened from Settings > Stream)
    OutputDialog { id: outDlg; stream: streamPg }

    // ---- probe (tests): the same names as the widget studio's probe ----
    function probe() {
        const sections = [], heads = [];
        for (const g of groups) { if (g.heading) heads.push(g.heading); for (const t of g.pages) sections.push(t) }
        const rows = [];
        for (const pid of knownPages) for (const r of flagRows(pid))
            rows.push({ id: r.id, label: r.label, summary: r.summary, page: r.page, on: flagDraft[r.id] === true, visible: page === pageTitle(pid) });
        const reelRows = {};
        for (const t of ((info.reelLengths || {}).types || []))
            reelRows[t.id] = { min: draft.reel[t.id].lo, max: draft.reel[t.id].hi, maxLimit: (info.reelLengths || {}).limitMaxSec || 60 };
        const hooks = {}, hi = info.reelHooks || {};
        for (const t of (hi.types || []))
            hooks[t.id] = { on: draft.hooks[t.id].on, teaserSec: draft.hooks[t.id].sec, teaserEnabled: draft.hooks[t.id].on, min: hi.teaserMin || 1, max: hi.teaserMax || 3 };
        const k = transKinds().find(x => x.id === draft.transKind), r = kindRange(draft.transKind);
        return {
            open: opened, page: page, query: query, shownPages: shownPages, sections: sections, navGroups: heads,
            motion: draft.motion, motionChoices: motionChoices.length, dirty: dirty, theme: draft.theme, effects: draft.effects,
            flagRows: rows, reelLengths: { rows: reelRows, error: reelError }, reelHooks: hooks,
            look: draft.look, // FX (D411)
            montageMusic: draft.montageMusic, // D414
            realismLooks: { value: draft.realismLooks, looks: realismLooks.map(l => l.id), own: realismLooks.filter(l => l.own === true).map(l => ({ id: l.id, name: l.name })) }, // RL4, RL5 own
            slowMotion: { value: draft.slowMotion }, // D459
            reelTransition: k ? { kind: k.id, label: k.label, ms: transMsNow(draft), msEnabled: !!r, min: r ? r.min : 0, max: r ? r.max : 0 } : null,
            recordLive: { on: draft.recordLive, text: "Record while live", visible: page === "Clips",
                hint: "Records the stream (H and V) to your recordings folder so reels can be made after it ends. Uses about 10 GB per hour." },
            cleanGameplay: { on: draft.cleanGameplay, text: "Also record the game alone", visible: page === "Clips",
                hint: (info.cleanGameplay || {}).hint || "" }, // D413
            cleanPause: { on: draft.cleanPause, text: "Pause the clean gameplay recording while streaming", visible: page === "Clips" }, // D488 b
            speed: { value: draft.speed, visible: page === "Clips" && ((info.speed || {}).stages || []).length > 0,
                stages: ((info.speed || {}).stages || []).filter(s => s.pickable).map(s => s.name + (s.estimate ? ": " + s.estimate : "")) }, // D502 Part 2
            quality: { value: draft.quality, visible: page === "Clips" }, // D502 Part 2
            snap: draft.snap, unsavedOpen: unsaved.opened, guide: guide,
            folders: { recordings: draft.recDir, replays: draft.replaysDir, clips: draft.clipDir, beatdrop: draft.beatdropDir, longVideos: draft.longVideosDir, postPackages: draft.postPackagesDir },
            streamPage: streamPg.active ? streamPg.probe() : null,
            transitionsPage: transPg.active ? transPg.probe() : null,
            postingPage: postPg.active ? postPg.probe() : null,
            integrationsPage: chatPg.active ? chatPg.probe() : null,
            spokenChat: chatPg.probe(), // D450: the Spoken chat card (always shown)
            cameraPage: camPg.probe(), // D491: Settings > Camera (camera pops)
            gameFxPage: gfxPg.probe(), // D493: Settings > Game effects
            chatLayerPage: chatLayerPg.probe(), // D535: Settings > Chat layer
            scenesPage: scenesPg.probe(), // MV1 (D515): Settings > Scenes
            looksPage: looksPg.probe(), // D517: Settings > Imported elements
            transitionLooks: trLooksPg.probe(), // D517 L1: Settings > Transition looks
            gameFxLooks: gfxLooksPg.probe(), // D517 L2: Settings > Game effect looks
            cameraPopLooks: popLooksPg.probe(), // D517 L2: Settings > Camera pop looks
            chatLooks: chatLooksPg.probe(), // D517 L3: Settings > Chat effect looks
            missionLooks: missionLooksPg.probe(), // D517 L4: Settings > Mission and mascot looks
            reelLooks: reelLooksPg.probe(), // D517 L5: Settings > Reel looks
            musicLooks: musicLooksPg.probe(), // D517 L5: Settings > Music
            sceneLooks: sceneLooksPg.probe(), // D517 L4: Settings > Scene looks
            overlayLooks: ovLooksPg.probe(), // D517 L3: Settings > Overlay and alert looks
            showPage: showPg.probe(), // D519: Settings > Show, gameplay rotation
            connectionsPage: connPg.active ? connPg.probe() : null,
            size: [width, height]
        };
    }
    // montage music (D414): the NCS library switch, folder, random or fixed track, in the draft
    function setMontage(k, v) {
        const d = Object.assign({}, draft), m = JSON.parse(JSON.stringify(d.montageMusic || {}));
        m[k] = v;
        if (k === "mode" && v === "random") m.fixedTrack = null;
        d.montageMusic = m; draft = d;
    }
    function joinFolder(base, child) {
        if (!base) return child;
        const sep = base.indexOf("\\") >= 0 ? "\\" : "/";
        return (base.endsWith("\\") || base.endsWith("/")) ? (base + child) : (base + sep + child);
    }
    function folderDefaultHint(kind) {
        const f = dlg.info.folders || {};
        const defs = f.defaults || {};
        const recDraft = String(dlg.draft.recDir || "").trim();
        const clipDraft = String(dlg.draft.clipDir || "").trim();
        if (kind === "recordings") return defs.recordings || "Default (Ujwalam's data folder)";
        if (kind === "replays") return recDraft !== "" ? joinFolder(recDraft, "replay") : (defs.replays || "Recordings\\replay");
        if (kind === "clips") return defs.clips || ((dlg.info.clips || {}).folder || "Default");
        if (kind === "beatdrop" || kind === "longVideos") return clipDraft !== "" ? clipDraft : (defs.clips || ((dlg.info.clips || {}).folder || "Same as Short clips & Reels"));
        if (kind === "postPackages") return defs.postPackages || "Default (Ujwalam's data folder)";
        return "Default";
    }
    function folderActivePath(kind, key) {
        const cur = String(dlg.draft[key] || "").trim();
        return cur !== "" ? cur : folderDefaultHint(kind);
    }
    function openFolder(kind) {
        Api.post("ui/api/folders/open", { kind: kind }, (ok, b, err) => {
            if (!ok) dlg.store.say("Could not open folder: " + ((b && b.detail) ? String(b.detail) : err));
        });
        return true;
    }
    function pageTitle(pid) { for (const t in pageIds) if (pageIds[t] === pid) return t; return "" }

    // settings-* probe actions, named as on the widget studio (probe actions run every 700 ms; the open waits for its
    // two answers, so the next action finds the window open).
    function probeAction(a) {
        const p = a.split(":");
        const on = (v) => v === "on" || v === "1";
        switch (p[0]) {
        case "settings-open": openAt(p[1] || ""); return true;
        case "settings-section":
        case "settings-page": { // the name may be percent-encoded (the "&" of "Posting & growth", as on the widget studio's probe)
            const name = decodeURIComponent(p[1]);
            if (!opened || !shownPages.includes(name)) return false;
            page = name;
            return true;
        }
        case "settings-search": if (!opened) return false; query = a.slice(a.indexOf(":") + 1); return true;
        case "settings-save": return save();
        case "settings-cancel": return cancel();
        case "settings-unsaved":
            if (!unsaved.opened) return false;
            if (p[1] === "save") return save();
            if (p[1] === "discard") { discard(); return true }
            unsaved.close();
            return true;
        }
        if (!opened) return false;
        if (p[0].startsWith("looks-")) return looksPg.probeAction(a); // D517
        if (p[0] === "settings-trlook-open") { page = "Transition looks"; return true } // the link on Settings > Transitions
        if (p[0].startsWith("settings-trlook-")) return trLooksPg.probeAction(a); // D517 L1
        if (p[0].startsWith("settings-gfxlook-")) return gfxLooksPg.probeAction(a); // D517 L2
        if (p[0].startsWith("settings-poplook-")) return popLooksPg.probeAction(a); // D517 L2
        if (p[0].startsWith("settings-chatlook-")) return chatLooksPg.probeAction(a); // D517 L3
        if (p[0].startsWith("settings-ovlook-")) return ovLooksPg.probeAction(a); // D517 L3
        if (p[0].startsWith("settings-missionlook-")) return missionLooksPg.probeAction(a); // D517 L4
        if (p[0].startsWith("settings-reellook-")) return reelLooksPg.probeAction(a); // D517 L5
        if (p[0].startsWith("settings-musiclook-")) return musicLooksPg.probeAction(a); // D517 L5
        if (p[0].startsWith("settings-scenelook-")) return sceneLooksPg.probeAction(a); // D517 L4
        if (p[0].startsWith("stream-")) return streamPg.active && streamPg.probeAction(p);
        if (p[0].startsWith("tr-")) return transPg.active && transPg.probeAction(p);
        if (p[0].startsWith("ap-")) return postPg.active && postPg.probeAction(p);
        if (p[0].startsWith("campop-")) return camPg.probeAction(p); // D491: Settings > Camera
        if (p[0].startsWith("livefx-")) return gfxPg.probeAction(p); // D493: Settings > Game effects
        if (p[0].startsWith("settings-chatlayer-")) return chatLayerPg.probeAction(a); // D535: Settings > Chat layer
        if (p[0].startsWith("settings-move-")) return scenesPg.probeAction(p); // MV1 (D515): Settings > Scenes
        if (p[0].startsWith("settings-rot-")) return showPg.probeAction(p); // D519: Settings > Show, gameplay rotation
        if (p[0].startsWith("int-spoken")) return chatPg.probeAction(p); // D450: not behind the integrations flag
        if (p[0].startsWith("int-")) return chatPg.active && chatPg.probeAction(p);
        if (p[0].startsWith("conn-")) return connPg.active && connPg.probeAction(p);
        switch (p[0]) {
        case "settings-shot": { // settings-shot:<png path>: a picture of the Settings window (it is its own window)
            const file = a.slice("settings-shot:".length);
            return contentItem.parent.grabToImage((r) => Api.log("settings shot: " + (r.saveToFile(file) ? "saved" : "failed")));
        }
        case "settings-flag": if (!flagList.some(f => f.id === p[1])) return false; setFlagDraft(p[1], on(p[2])); return true;
        case "settings-motion": if (!motionChoices.some(m => m.value === p[1])) return false; set("motion", p[1]); return true;
        case "settings-record-live": set("recordLive", on(p[1])); return true;
        case "settings-clean-gameplay": set("cleanGameplay", on(p[1])); return true; // D413
        case "settings-clean-pause": set("cleanPause", on(p[1])); return true; // D488 b
        case "settings-go-easy": set("goEasy", on(p[1])); return true;
        case "settings-speed": // universal clip speed (D502 Part 2): settings-speed:<stage id>
            if (!((info.speed || {}).stages || []).some(s => s.pickable && s.id === p[1])) return false;
            set("speed", p[1]); return true;
        case "settings-quality": // video quality (D502 Part 2): settings-quality:<standard|high|best>
            if (["standard", "high", "best"].indexOf(p[1]) < 0) return false;
            set("quality", p[1]); return true;
        case "settings-snap": set("snap", on(p[1])); return true;
        case "settings-theme": if (!Theme.themes().some(t => t.id === p[1])) return false; pickTheme(p[1]); return true;
        case "settings-reduce-effects": if (draft.effects === "performance") return false; setReduce(on(p[1])); return true;
        case "settings-performance": setPerformance(on(p[1])); return true;
        case "settings-reel":
            if (!draft.reel[p[1]]) return false;
            setIn("reel", p[1], "lo", parseInt(p[2], 10));
            setIn("reel", p[1], "hi", parseInt(p[3], 10));
            return true;
        case "settings-hook":
            if (!draft.hooks[p[1]]) return false;
            setIn("hooks", p[1], "on", on(p[2]));
            setIn("hooks", p[1], "sec", parseInt(p[3], 10));
            return true;
        case "settings-look-tick": // settings-look-tick:<group>:<id>:on|off
            if (!draft.look || !lookGroup(p[1]).options.some(o => o.id === p[2])) return false;
            tickLook(p[1], p[2], on(p[3]));
            return true;
        case "settings-look-random": if (!draft.look) return false; setLook("", "randomise", on(p[1])); return true;
        case "settings-look-music": // settings-look-music:<levelDb|underGameDb|voiceDuckDb|fadeInSec|fadeOutSec|fadeCurve|loudnessLufs>:<value> (D437, D440: loudnessLufs off = null)
            if (!draft.look || !["levelDb", "underGameDb", "voiceDuckDb", "fadeInSec", "fadeOutSec", "fadeCurve", "loudnessLufs"].includes(p[1])) return false;
            setLook("music", p[1], p[1] === "fadeCurve" ? p[2] : p[1] === "loudnessLufs" && p[2] === "off" ? null : parseFloat(p[2]));
            return true;
        case "settings-montage": // settings-montage:<on|mode|avoidLast|fixedTrack>:<value> (D414; the folder is typed, not probed)
            if (!draft.montageMusic) return false;
            if (p[1] === "on") { setMontage("on", on(p[2])); return true }
            if (p[1] === "mode" && ["random", "fixed"].includes(p[2])) { setMontage("mode", p[2]); return true }
            if (p[1] === "avoidLast") { setMontage("avoidLast", parseInt(p[2], 10)); return true }
            if (p[1] === "fixedTrack" && /^[0-9a-f]{16}$/.test(p[2])) { setMontage("fixedTrack", p[2]); return true }
            return false;
        case "settings-reel-style": // settings-reel-style:<reel|impact|montage>:<style id or none>
            if (!["reel", "impact", "montage"].includes(p[1]) || !p[2]) return false;
            setReelStyle(p[1], p[2] === "none" ? "" : p[2]);
            return true;
        case "settings-slow": // settings-slow:<edit type>:<on|off> (D459)
            if (!slowInfo().types.includes(p[1])) return false;
            setSlow(p[1], "on", on(p[2]));
            return true;
        case "settings-slow-speed": // settings-slow-speed:<edit type>:<0.5..0.9> (D459)
            if (!slowInfo().types.includes(p[1]) || !(Number(p[2]) >= slowInfo().range.min && Number(p[2]) <= slowInfo().range.max)) return false;
            setSlow(p[1], "factor", Number(p[2]));
            return true;
        case "settings-realism": // settings-realism:<edit type>:<off|random|one>[:<look id>] (RL4, D459 types)
            if (!realismTypes().includes(p[1]) || !["off", "random", "one"].includes(p[2])) return false;
            if (p[2] === "one" && !(((info.realismLooks || {}).looks) || []).some(l => l.id === p[3])) return false;
            setRealism(p[1], p[2], p[2] === "one" ? p[3] : null);
            return true;
        case "settings-realism-tick": // settings-realism-tick:<reel|impact|montage>:<look id>:<on|off> (RL4)
            if (!realismTypes().includes(p[1]) || !(((info.realismLooks || {}).looks) || []).some(l => l.id === p[2])) return false;
            tickRealism(p[1], p[2], on(p[3]));
            return true;
        case "settings-reel-style-pool": // settings-reel-style-pool:<style id>:<on|off>
            if (!p[1]) return false;
            poolReelStyle(p[1], on(p[2]));
            return true;
        case "settings-look-lock": // settings-look-lock:<group>:<id or none>
            if (!draft.look || !(p[2] === "none" || lookGroup(p[1]).options.some(o => o.id === p[2]))) return false;
            setLook(p[1], "lock", p[2] === "none" ? null : p[2]);
            return true;
        case "settings-transition":
            if (!transKinds().some(t => t.id === p[1])) return false;
            pickKind(p[1]);
            if (kindRange(p[1])) set("transMs", parseInt(p[2], 10));
            return true;
        case "settings-folder-open":
            if (!["recordings", "replays", "clips", "beatdrop", "longVideos", "postPackages"].includes(p[1])) return false;
            return openFolder(p[1]);
        }
        return false;
    }
}
