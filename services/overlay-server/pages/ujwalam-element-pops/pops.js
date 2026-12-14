// SPDX-License-Identifier: GPL-3.0-or-later
// Element pops page (D521): plays the imported clips the overlay server admitted (/_ujwalam/element-pops.json), each
// in its own box of the canvas (normalised x, y, w, h). Safe DOM only; the clip url is a server token path.
(function (root) {
  'use strict';
  var ENTER_MS = 280; // < 600 ms
  var EXIT_MS = 240; // < 400 ms
  var URL_RE = /^\/_ujwalam\/element-pop\/[a-f0-9]{16}$/;

  function parseParams(search) {
    var q = new URLSearchParams(search || '');
    var poll = Number(q.get('poll'));
    return { canvas: q.get('canvas') === 'v' ? 'v' : 'h', poll: poll >= 50 && poll <= 1000 ? poll : 250 };
  }
  /** Keep the seen list in step with the server: a new start id (the overlay server restarted, so its seq numbers
   *  start again at 1) clears it; then it keeps only the seq numbers still in this reply, so it never grows. */
  function syncSeen(snap, st) {
    if (!snap || typeof snap !== 'object') return st.seen;
    var start = typeof snap.start === 'string' ? snap.start : null;
    if (start !== st.start) { st.seen = {}; st.start = start; }
    if (!Array.isArray(snap.plays)) return st.seen;
    var keep = {};
    snap.plays.forEach(function (p) { if (p && Number.isInteger(p.seq) && st.seen[p.seq]) keep[p.seq] = true; });
    st.seen = keep;
    return keep;
  }
  function okRect(r) {
    return Array.isArray(r) && r.length === 4 && r.every(function (n) { return typeof n === 'number' && isFinite(n) && n >= 0 && n <= 1; }) && r[2] > 0 && r[3] > 0;
  }
  /** The plays to start from a snapshot: new seq numbers with a valid url, box and time. */
  function newPlays(snap, seen) {
    if (!snap || snap.on !== true || !Array.isArray(snap.plays)) return [];
    return snap.plays.filter(function (p) {
      return p && Number.isInteger(p.seq) && !seen[p.seq] && typeof p.url === 'string' && URL_RE.test(p.url) && okRect(p.rect)
        && typeof p.ms === 'number' && p.ms > 0 && p.ms <= 10000 && !(p.elapsedMs > p.ms - EXIT_MS);
    });
  }

  function run(p, doc, win) {
    var st = { seen: {}, start: undefined };
    function show(play) {
      st.seen[play.seq] = true;
      var box = doc.createElement('div');
      box.className = 'ep ' + (play.use === 'mode-title' ? 'ep-full' : 'ep-pop');
      box.style.left = (play.rect[0] * 100) + '%';
      box.style.top = (play.rect[1] * 100) + '%';
      box.style.width = (play.rect[2] * 100) + '%';
      box.style.height = (play.rect[3] * 100) + '%';
      var v = doc.createElement('video');
      v.muted = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
      v.setAttribute('src', play.url);
      box.appendChild(v);
      doc.body.appendChild(box);
      win.requestAnimationFrame(function () { box.classList.add('in'); });
      var left = Math.max(EXIT_MS, play.ms - (play.elapsedMs || 0));
      win.setTimeout(function () { box.classList.remove('in'); box.classList.add('out'); }, left - EXIT_MS);
      win.setTimeout(function () { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* gone */ } box.remove(); }, left);
      try { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); } catch (e) { /* autoplay refused: the box fades out */ }
    }
    var busy = false; // one request at a time: a slow answer skips polls instead of stacking them
    function poll() {
      if (busy) return;
      busy = true;
      win.fetch('/_ujwalam/element-pops.json?canvas=' + p.canvas, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (s) { newPlays(s, syncSeen(s, st)).forEach(show); })
        .catch(function () { /* the server is restarting */ })
        .then(function () { busy = false; }, function () { busy = false; });
    }
    poll();
    return win.setInterval(poll, p.poll);
  }

  var api = { parseParams: parseParams, newPlays: newPlays, syncSeen: syncSeen, run: run, ENTER_MS: ENTER_MS, EXIT_MS: EXIT_MS };
  root.ElementPops = api;
})(typeof window !== 'undefined' ? window : globalThis);
