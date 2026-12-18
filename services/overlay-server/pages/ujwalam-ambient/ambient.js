// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam ambient page (D523 TP3 clips): the live theme pack's ambient loops, full canvas. Reads
// /_ujwalam/theme-pack.json every 2 s. The page address names its scene template (?scene=brb); the loops play only when
// the pack lists that scene in ambientScenes, which never holds a scene with the game or a shared screen (checked on
// the server against data/scene-templates). No scene, an unlisted scene, flag theme-pack-clips off or a colour-only
// theme: nothing is shown. Plain script, no network but the overlay server, DOM built with createElement only.
(function (root) {
  'use strict';
  var PACK_PATH = '/_ujwalam/theme-pack.json';
  var POLL_MS = 2000;
  // a theme change cross-fades (never a flash), inside the overlay limits: entrance under 600 ms, exit under 400 ms
  var FADE_IN_MAX = 550;
  var FADE_OUT_MAX = 350;
  var FADE_MIN = 100;
  var MAX_LOOPS = 3;
  var URL_RE = /^\/_ujwalam\/theme-pack-clip\/[a-z0-9-]{1,40}\/[a-z0-9][a-z0-9._-]{0,90}\.webm$/;

  var SCENE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  /** The scene template id from the page query (?scene=brb), else null. Pure. */
  function parseScene(search) {
    var s = String(new URLSearchParams(search || '').get('scene') || '').toLowerCase();
    return s.length <= 40 && SCENE_RE.test(s) ? s : null;
  }

  /** The fades from the page address (?fadeMs=, the preset's value): { inMs, outMs }, each clamped to its limit. Pure. */
  function parseFade(search) {
    var raw = new URLSearchParams(search || '').get('fadeMs');
    var n = raw === null || raw === '' ? NaN : Number(raw);
    var ms = isFinite(n) ? Math.round(n) : FADE_IN_MAX;
    return { inMs: clampTo(ms, FADE_IN_MAX), outMs: clampTo(ms, FADE_OUT_MAX) };
  }

  /** A fade in ms held between FADE_MIN and max. Pure. */
  function clampTo(ms, max) { return Math.min(max, Math.max(FADE_MIN, Math.round(ms))); }

  /** The loops a pack document asks for in this scene: [{ url, opacity }] (checked, at most 3). Pure. */
  function loopsOf(json, scene) {
    if (!json || json.on !== true || !Array.isArray(json.ambient)) return [];
    if (!scene || !Array.isArray(json.ambientScenes) || json.ambientScenes.indexOf(scene) === -1) return [];
    var out = [];
    json.ambient.forEach(function (a) {
      if (out.length >= MAX_LOOPS || !a || typeof a.url !== 'string' || !URL_RE.test(a.url)) return;
      var o = typeof a.opacity === 'number' && isFinite(a.opacity) ? Math.min(1, Math.max(0.05, a.opacity)) : 0.5;
      out.push({ url: a.url, opacity: o });
    });
    return out;
  }

  function loopNode(doc, l) {
    var v = doc.createElement('video');
    v.className = 'loop';
    v.muted = true;
    v.loop = true;
    v.setAttribute('muted', '');
    v.setAttribute('loop', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('autoplay', '');
    v.setAttribute('preload', 'auto');
    v.setAttribute('src', l.url);
    v.style.setProperty('--loop-opacity', String(l.opacity));
    return v;
  }

  /** Keeps the stage in step with the pack: a new set fades in over the old one, the old one fades out and goes. */
  function createAmbient(stage, doc, win, scene, fade) {
    // a fade handed in by the caller is held to the same limits as one from the page address
    var f = fade && isFinite(fade.inMs) && isFinite(fade.outMs)
      ? { inMs: clampTo(fade.inMs, FADE_IN_MAX), outMs: clampTo(fade.outMs, FADE_OUT_MAX) }
      : parseFade('');
    var key = '[]';
    var layer = null;
    function apply(json) {
      var loops = loopsOf(json, scene);
      var k = JSON.stringify(loops);
      if (k === key) return false;
      key = k;
      var old = layer;
      layer = null;
      if (old) {
        old.style.transitionDuration = f.outMs + 'ms';
        old.classList.remove('is-in');
        win.setTimeout(function () { if (old.parentNode) old.parentNode.removeChild(old); }, f.outMs + 100);
      }
      if (!loops.length) return true;
      var l = doc.createElement('div');
      l.className = 'set';
      l.style.transitionDuration = f.inMs + 'ms';
      loops.forEach(function (x) {
        var v = loopNode(doc, x);
        l.appendChild(v);
        var p = typeof v.play === 'function' ? v.play() : null;
        if (p && typeof p.catch === 'function') p.catch(function () { /* autoplay refused: stays clear */ });
      });
      stage.appendChild(l);
      void l.offsetWidth;
      l.classList.add('is-in');
      layer = l;
      return true;
    }
    return { apply: apply, count: function () { return layer ? layer.childNodes.length : 0; } };
  }

  function run(stage, doc, win, scene, fade) {
    var a = createAmbient(stage, doc, win, scene, fade);
    function tick() {
      win.fetch(PACK_PATH, { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (j) { if (j) a.apply(j); })
        .catch(function () { /* keep what is shown */ });
    }
    tick();
    return { ambient: a, timer: win.setInterval(tick, POLL_MS) };
  }

  root.UjwAmbient = { PACK_PATH: PACK_PATH, POLL_MS: POLL_MS, FADE_IN_MAX: FADE_IN_MAX, FADE_OUT_MAX: FADE_OUT_MAX, parseScene: parseScene, parseFade: parseFade, loopsOf: loopsOf, createAmbient: createAmbient, run: run };
})(typeof window !== 'undefined' ? window : globalThis);
