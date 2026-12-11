// SPDX-License-Identifier: GPL-3.0-or-later
// BRB highlights page logic (D511). Plain script, no CDN, safe DOM (textContent only). Loaded by index.html as a global
// (UjwBrb); tests run the pure parts in a vm context.
// The overlay server decides which clip plays (/_ujwalam/brb.json: the seeded pool, no repeat of the last few); the page
// plays it muted, asks for the next one when it ends (after=<token>), and rotates the socials one at a time.
// Fades are opacity only (page.fadeInMs < 600, page.fadeOutMs < 400): nothing flashes.
// Inside OBS the page starts paused and plays only while its scene is on program (obsSourceActiveChanged), so an off-air
// BRB layer decodes no video; the maxClipSec limit runs only while a clip plays.
(function (root) {
  'use strict';

  var CANVASES = ['h', 'v'];
  var NAMES = { youtube: 'YouTube', twitch: 'Twitch', kick: 'Kick', instagram: 'Instagram', tiktok: 'TikTok', x: 'X', facebook: 'Facebook', discord: 'Discord' };
  var TOKEN = /^[a-f0-9]{16}$/;
  var TEXT_MAX = 60;

  function parseParams(search) {
    var c = String(new URLSearchParams(search || '').get('canvas') || '').toLowerCase();
    return CANVASES.indexOf(c) < 0 ? null : { canvas: c };
  }

  function str(v) { return typeof v === 'string' ? v.trim().slice(0, TEXT_MAX) : ''; }
  function num(v, min, max, d) { return typeof v === 'number' && isFinite(v) ? Math.min(max, Math.max(min, v)) : d; }

  // A /_ujwalam/brb.json answer -> what to show, or null (show nothing): flag off, not read yet, or junk. The clip src
  // is only ever the server's own token path.
  function view(json) {
    if (!json || json.on !== true) return null;
    var c = json.clip;
    var clip = c && typeof c === 'object' && TOKEN.test(String(c.token)) && c.src === '/_ujwalam/brb-clip/' + c.token
      ? { src: c.src, token: c.token, shape: c.shape === 'h' ? 'h' : 'v' } : null;
    var t = json.text || {};
    var p = json.page || {};
    var socials = (Array.isArray(json.socials) ? json.socials : []).filter(function (s) {
      return s && typeof s.platform === 'string' && Object.prototype.hasOwnProperty.call(NAMES, s.platform) && str(s.handle);
    }).map(function (s) { return { platform: s.platform, name: NAMES[s.platform], handle: str(s.handle) }; });
    return {
      clip: clip,
      title: str(t.title), subtitle: str(t.subtitle), ask: str(t.ask),
      socials: socials,
      page: { pollMs: num(p.pollMs, 500, 60000, 2000), fadeInMs: num(p.fadeInMs, 0, 599, 500), fadeOutMs: num(p.fadeOutMs, 0, 399, 300),
        socialRotateSec: num(p.socialRotateSec, 2, 120, 6), maxClipSec: num(p.maxClipSec, 10, 1800, 120) },
    };
  }

  // The brb.json URL for one canvas; after = the token of the clip that just ended.
  function jsonUrl(canvas, after) {
    return '/_ujwalam/brb.json?canvas=' + canvas + (after && TOKEN.test(after) ? '&after=' + after : '');
  }

  function nextIndex(i, n) { return n > 0 ? (i + 1) % n : 0; }

  function setText(el, v) { if (el && el.textContent !== v) el.textContent = v; }

  function run(p, doc, win) {
    var stage = doc.getElementById('stage');
    var video = doc.getElementById('clip');
    var box = doc.getElementById('brb');
    var els = { title: doc.getElementById('title'), subtitle: doc.getElementById('subtitle'), ask: doc.getElementById('ask'),
      sname: doc.getElementById('sname'), shandle: doc.getElementById('shandle'), social: doc.getElementById('social') };
    var cur = null;       // the view shown
    var playing = null;   // token of the clip in the video element
    var ended = null;     // token that ended; sent once as after=
    // Browser layers load with the project and keep running while their scene is off air (shutdown false), so inside
    // OBS the clip plays only while the BRB scene is on program (obsSourceActiveChanged). Outside OBS (a plain browser
    // preview) there is no such event: it plays while the tab is shown.
    var onProgram = !win.obsstudio;
    var socialAt = 0;
    var socialIdx = 0;
    var clipTimer = 0;
    var pollTimer = 0;
    var swapTimer = 0;

    box.style.transition = 'opacity 500ms ease-out';
    video.muted = true; // a browser layer's sound reaches the desktop, not the stream: never play it
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = 'none'; // nothing is fetched or decoded before the clip plays

    function canPlay() { return onProgram && !doc.hidden; }
    function fade(el, on, ms) { el.style.transition = 'opacity ' + ms + 'ms ' + (on ? 'ease-out' : 'ease-in'); el.style.opacity = on ? '1' : '0'; }

    // Play the clip in the video element while the scene is on program; the maxClipSec limit runs only while it plays.
    function start() {
      win.clearTimeout(clipTimer);
      if (!playing || !cur || !canPlay()) return;
      var token = playing;
      var pr = video.play();
      if (pr && pr.catch) pr.catch(function () { finish(token); });
      clipTimer = win.setTimeout(function () { finish(token); }, cur.page.maxClipSec * 1000);
    }
    function stop() { win.clearTimeout(clipTimer); if (playing) video.pause(); }

    function finish(token) {
      if (token !== playing || ended === token) return;
      ended = token;
      win.clearTimeout(clipTimer);
      poll();
    }

    function swap(v) {
      var clip = v.clip;
      win.clearTimeout(swapTimer);
      if (!clip) { win.clearTimeout(clipTimer); playing = null; fade(stage, false, v.page.fadeOutMs); video.removeAttribute('src'); video.load(); return; }
      if (clip.token === playing) return;
      win.clearTimeout(clipTimer);
      fade(stage, false, v.page.fadeOutMs);
      swapTimer = win.setTimeout(function () {
        playing = clip.token;
        stage.className = 'stage ' + clip.shape;
        video.src = clip.src;
        start();
        fade(stage, true, v.page.fadeInMs);
      }, v.page.fadeOutMs);
    }

    function render(v) {
      if (!v) {
        win.clearTimeout(swapTimer); win.clearTimeout(clipTimer);
        cur = null; fade(box, false, 300);
        if (playing) { playing = null; video.pause(); video.removeAttribute('src'); video.load(); }
        return;
      }
      var first = !cur;
      cur = v;
      setText(els.title, v.title);
      setText(els.subtitle, v.subtitle);
      setText(els.ask, v.ask);
      els.social.style.display = v.socials.length ? '' : 'none';
      showSocial(false);
      if (first) fade(box, true, v.page.fadeInMs);
      swap(v);
    }

    function showSocial(advance) {
      if (!cur || !cur.socials.length) return;
      if (advance) socialIdx = nextIndex(socialIdx, cur.socials.length);
      if (socialIdx >= cur.socials.length) socialIdx = 0;
      var s = cur.socials[socialIdx];
      setText(els.sname, s.name);
      setText(els.shandle, s.handle);
      els.social.setAttribute('data-platform', s.platform);
    }

    function poll() {
      win.clearTimeout(pollTimer);
      var after = ended;
      win.fetch(jsonUrl(p.canvas, after), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (after && after === ended) ended = null; render(view(j)); })
        .catch(function () { /* keep what is shown */ })
        .then(function () { pollTimer = win.setTimeout(poll, cur ? cur.page.pollMs : 2000); });
    }

    function changed() { if (canPlay()) start(); else stop(); }

    video.addEventListener('ended', function () { finish(playing); });
    video.addEventListener('error', function () { if (playing) finish(playing); });
    doc.addEventListener('visibilitychange', changed);
    win.addEventListener('obsSourceActiveChanged', function (e) { onProgram = !!(e && e.detail && e.detail.active); changed(); });
    win.setInterval(function () {
      if (!cur || !canPlay()) return;
      socialAt += 1;
      if (socialAt >= cur.page.socialRotateSec) { socialAt = 0; showSocial(true); }
    }, 1000);
    poll();
  }

  root.UjwBrb = { parseParams: parseParams, view: view, jsonUrl: jsonUrl, nextIndex: nextIndex, NAMES: NAMES, run: run };
})(typeof window !== 'undefined' ? window : globalThis);
