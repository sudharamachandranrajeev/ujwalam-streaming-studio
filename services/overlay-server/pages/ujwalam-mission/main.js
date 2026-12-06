// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Mission overlay page (D495): wiring. One browser layer per canvas (index.html?canvas=h|v).
//
// Where things draw (data/overlays/mission-theme.json, fractions of the canvas):
//   corner  briefing card, chat vote, prediction, exfil window, round plate, enlistment slip, intel drop,
//           commendation, SITREP line (D500); between them one always-on card at a time (clock, service record,
//           radio log, roster)
//   game    mission stamp and after-action report or exit status, tango down, operator down, UAV sweep, T-minus,
//           the feed frame
//   compass compass tape;  camera  helmet-cam frame (the camera box the host reports, else the theme's box)
//
// What plays: the server's mission state lists every mission effect that passed the effect guards (fx: name ->
// { kind, n, callsign, atMs }). The page plays each one once, when its atMs is new. A bus frame (effect, game, brake)
// only makes the page read the state at once; without the feed the page still reads it every second.
'use strict';
(function () {
  const P = LAB.params(location.search);
  const body = document.body;
  body.classList.add('cv-' + P.canvas);
  LAB.noise();

  const POLL_MS = 1000;
  const ROTATE_MS = 12000;
  const DEBRIEF_GAP_MS = 5400; // B1 stamp, then the report

  let st = null; // stages
  const C = {}; // ctx by def id
  const seen = {}; // effect name -> last atMs played
  let placed = '';

  function rectOf(place, data) {
    if (!place) return null;
    return { game: place.game, corner: data.alt && place.cornerAlt ? place.cornerAlt : place.corner, compass: place.compass, camera: place.camera };
  }
  function build(data) {
    const r = rectOf(data.place, data);
    st = { game: LAB.stage('game', r.game), compass: LAB.stage('compass', r.compass), camera: LAB.stage('camera', r.camera), corner: LAB.stage('corner', r.corner) };
    const on = (id, zone) => { C[id] = LAB.ctx(LAB.defs[id], st[zone]); };
    on('E4', 'game'); for (const id of ['C2', 'E5', 'E6', 'F4']) on(id, 'game');
    on('E2', 'compass'); on('E1', 'camera');
    for (const id of ['C1', 'B5', 'E3', 'F1R']) on(id, 'corner');
    // D495 review: the debrief (stamp B1, then report B2 or exit status B4) is a corner card like the briefing
    for (const id of ['BRIEF', 'F2', 'F5', 'C3', 'C4', 'F1', 'F3', 'B3', 'B1', 'B2', 'B4', 'SR']) on(id, 'corner'); // SR: D500 SITREP line
    placed = JSON.stringify(r);
  }
  function replace(data) {
    const r = rectOf(data.place, data);
    const key = JSON.stringify(r);
    if (key === placed) return;
    placed = key;
    LAB.place(st.game, r.game); LAB.place(st.compass, r.compass); LAB.place(st.corner, r.corner);
    if (!camFromHost) LAB.place(st.camera, r.camera);
  }

  // ---------- the camera box: the host's camera rect when it reports one ----------
  let camFromHost = false;
  let camPops = false;
  function readCamera() {
    return fetch('/_ujwalam/campop.json?canvas=' + P.canvas, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        camPops = !!(j && j.on); // the camera pops in and out: no frame around an empty box
        const rc = j && Array.isArray(j.rect) && Array.isArray(j.canvas) ? j.rect : null;
        if (rc && rc.every(Number.isFinite) && j.canvas[0] > 0 && j.canvas[1] > 0) {
          camFromHost = true;
          LAB.place(st.camera, [rc[0] / j.canvas[0], rc[1] / j.canvas[1], rc[2] / j.canvas[0], rc[3] / j.canvas[1]]);
        }
      })
      .catch(() => {});
  }

  // ---------- looks and switches ----------
  function applyLook(d) {
    body.classList.toggle('on', d.on === true);
    for (const c of Array.from(body.classList)) if (/^(tone|pal)-/.test(c)) body.classList.remove(c);
    if (d.look) { body.classList.add('tone-' + String(d.look.tone).replace(/[^a-z]/g, '')); body.classList.add('pal-' + String(d.look.palette).replace(/[^a-z]/g, '')); }
    const sh = d.show || {};
    st.compass.stage.classList.toggle('off', !sh.compass);
    st.camera.stage.classList.toggle('off', !sh.helmet || camPops);
    C.E4.keep.style.display = sh.frame ? '' : 'none';
  }

  // ---------- the corner: transients first, one always-on card at a time between them ----------
  let busyUntil = 0, busyTimer = 0;
  function cornerBusy(ms) {
    busyUntil = Math.max(busyUntil, performance.now() + ms);
    st.corner.stage.classList.add('busy');
    clearTimeout(busyTimer);
    busyTimer = setTimeout(() => st.corner.stage.classList.remove('busy'), busyUntil - performance.now());
  }
  let rot = 0;
  function rotate() {
    const d = LAB.data || {};
    const sh = d.show || {};
    const list = [sh.clock && 'C1', sh.record && 'B5', sh.chat && 'E3', sh.chat && 'F1R'].filter(Boolean);
    for (const id of ['C1', 'B5', 'E3', 'F1R']) { const el = C[id].keep.firstElementChild; if (el) el.classList.remove('on'); }
    if (!list.length) return;
    const el = C[list[rot++ % list.length]].keep.firstElementChild;
    if (el) el.classList.add('on');
  }

  // ---------- effects ----------
  let debriefTimer = 0;
  const CORNER = { 'mil-briefing': 'BRIEF', 'mil-opvote': 'F2', 'mil-predict': 'F5', 'mil-exfil': 'C3', 'mil-round': 'C4', 'mil-enlist': 'F1', 'mil-intel': 'F3', 'mil-medal': 'B3', 'mil-sitrep': 'SR' };
  const GAME = { 'mil-tango': 'E6', 'mil-down': 'E5', 'mil-uav': 'F4', 'mil-tminus': 'C2' };
  function play(name, fx) {
    const kind = fx && fx.kind ? fx.kind : null;
    if (CORNER[name]) { const c = C[CORNER[name]]; cornerBusy(c.def.dur); c.fire(kind || undefined); return; }
    if (GAME[name]) { C[GAME[name]].fire(kind || undefined); return; }
    if (name === 'mil-debrief') {
      const k = kind === 'win' || kind === 'loss' ? kind : 'manual';
      const br = ((LAB.data || {}).aar || {}).mode === 'br';
      // the corner card goes first: the cards the guards cut fade out (stop) as the stamp comes in
      cornerBusy(DEBRIEF_GAP_MS + (br ? C.B4.def.dur : C.B2.def.dur));
      C.B1.fire(k);
      clearTimeout(debriefTimer);
      debriefTimer = setTimeout(() => (br ? C.B4.fire(k) : C.B2.fire(k)), DEBRIEF_GAP_MS);
    }
  }
  // the guards cut a running effect for a higher one (fx[name].stopAtMs): fade it out (380 ms at most) so the two
  // never stack
  const stopped = {};
  function stop(name) {
    const ids = name === 'mil-debrief' ? ['B1', 'B2', 'B4'] : [CORNER[name] || GAME[name]];
    if (!ids[0]) return;
    if (name === 'mil-debrief') clearTimeout(debriefTimer);
    for (const id of ids) C[id].cut(340);
    if (CORNER[name] || name === 'mil-debrief') { busyUntil = 0; clearTimeout(busyTimer); st.corner.stage.classList.remove('busy'); }
  }
  function playNew(d, first) {
    const fx = d.fx || {};
    for (const name of Object.keys(fx)) {
      const s = Number(fx[name] && fx[name].stopAtMs) || 0;
      if (!s || stopped[name] === s) continue;
      stopped[name] = s;
      if (!first && seen[name] === (Number(fx[name].atMs) || 0)) stop(name);
    }
    for (const name of Object.keys(fx)) {
      const at = Number(fx[name] && fx[name].atMs) || 0;
      if (seen[name] === at) continue;
      seen[name] = at;
      if (fx[name].stopAtMs) continue; // cut before this page drew it
      // on the first read the page only learns what already played; a fresh effect (< 5 s) still plays
      if (!first || (Number(d.nowMs) || 0) - at < 5000) play(name, fx[name]);
    }
  }

  // ---------- data ----------
  let reading = false, again = false;
  function read() {
    if (reading) { again = true; return Promise.resolve(); }
    reading = true;
    return LAB.load(P.canvas, true).then((d) => {
      reading = false;
      if (!d) return;
      replace(d);
      applyLook(d);
      for (const ctx of LAB.ctxs) ctx.update();
      playNew(d, false);
      if (again) { again = false; read(); }
    });
  }

  LAB.load(P.canvas, true).then((d) => {
    d = d || { on: false, place: null };
    if (!d.place) { setTimeout(() => location.reload(), 5000); return; }
    build(d);
    applyLook(d);
    for (const ctx of LAB.ctxs) ctx.update();
    playNew(d, true);
    readCamera();
    rotate();
    setInterval(rotate, ROTATE_MS);
    setInterval(read, POLL_MS);
    setInterval(readCamera, 15000);
    LAB.start();
    LAB.connect(P.feed, (type, data) => {
      if (type === 'brake' && Number.isInteger(data.level)) LAB.brake = data.level;
      if (type === 'effect' || type === 'game' || type === 'brake') read();
    });
    // headless test hook (fx test, screenshots): ?fire=<mission effect> plays it once from the current state
    if (P.fire) play(P.fire, (d.fx || {})[P.fire] || null);
  });
})();
