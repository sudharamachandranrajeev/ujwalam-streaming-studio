// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Mission scene page (D495, lab section D): scene.html?id=d1..d6&canvas=h|v, the whole canvas.
//   d1 command centre (Starting soon)   d2 uplink lost (Be right back)   d3 drone feed debrief (Ending)
//   d4 ops board (Lobby)                d5 night ops (intermission)      d6 radar room (Just chatting)
// A scene is a layout the user picked, so it shows whether or not the live mission effects are switched on; it takes
// the stream's look (tone, palette) and its numbers from the mission state, read every 2 s.
'use strict';
(function () {
  const P = LAB.params(location.search);
  const IDS = { d1: 'D1', d2: 'D2', d3: 'D3', d4: 'D4', d5: 'D5', d6: 'D6' };
  const id = IDS[P.id] || 'D1';
  const body = document.body;
  body.classList.add('scene', 'on', 'cv-' + P.canvas);
  if (P.canvas === 'v') body.classList.add('v'); // the lab's 9:16 scene layouts
  LAB.noise();

  function look(d) {
    for (const c of Array.from(body.classList)) if (/^(tone|pal)-/.test(c)) body.classList.remove(c);
    if (d && d.look) { body.classList.add('tone-' + String(d.look.tone).replace(/[^a-z]/g, '')); body.classList.add('pal-' + String(d.look.palette).replace(/[^a-z]/g, '')); }
  }
  LAB.load(P.canvas).then((d) => {
    look(d);
    const ctx = LAB.ctx(LAB.defs[id], LAB.stage('scene', [0, 0, 1, 1]));
    ctx.update();
    const beat = ctx.def.beat || [20000, 35000];
    const next = () => setTimeout(() => { ctx.fire(); next(); }, beat[0] + Math.random() * (beat[1] - beat[0]));
    next();
    setInterval(() => LAB.load(P.canvas).then((x) => { look(x); ctx.update(); }), 2000);
    LAB.start();
    if (P.fire) ctx.fire();
  });
})();
