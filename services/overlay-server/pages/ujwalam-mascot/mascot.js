// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Mascot overlay controller (plain <script> IIFE, safe DOM only, no CDN).
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var TOKEN_RE = /^--[a-z0-9-]{1,40}$/;
  var MEDIA_PREFIX_RE = /^\/_ujwalam\/mascot-media\//;
  var POLL_MS = 500;

  function parseCanvas(search) {
    try {
      var params = new URLSearchParams(search || '');
      return String(params.get('canvas') || 'h').toLowerCase() === 'v' ? 'v' : 'h';
    } catch (_e) {
      return 'h';
    }
  }

  function makeEmblem() {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 64 64');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'mc-emblem');

    var shield = document.createElementNS(SVG_NS, 'polygon');
    shield.setAttribute('points', '32,4 56,16 52,44 32,60 12,44 8,16');
    shield.setAttribute('fill', 'none');
    shield.setAttribute('stroke', 'currentColor');
    shield.setAttribute('stroke-width', '3');
    svg.appendChild(shield);

    var crest = document.createElementNS(SVG_NS, 'polygon');
    crest.setAttribute('points', '32,16 44,32 32,48 20,32');
    crest.setAttribute('fill', 'currentColor');
    crest.setAttribute('opacity', '0.28');
    svg.appendChild(crest);

    return svg;
  }

  function buildDom(root) {
    var stage = document.createElement('div');
    stage.className = 'mc-stage';

    var bubble = document.createElement('div');
    bubble.className = 'mc-bubble';

    var viewer = document.createElement('div');
    viewer.className = 'mc-viewer';

    var line = document.createElement('div');
    line.className = 'mc-line';

    bubble.appendChild(viewer);
    bubble.appendChild(line);

    var figure = document.createElement('div');
    figure.className = 'mc-figure';

    var video = document.createElement('video');
    video.className = 'mc-video';
    video.autoplay = true;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;

    var badge = document.createElement('div');
    badge.className = 'mc-badge';

    var nameEl = document.createElement('div');
    nameEl.className = 'mc-name';

    var moodEl = document.createElement('div');
    moodEl.className = 'mc-mood';

    var pillEl = document.createElement('div');
    pillEl.className = 'mc-pill';

    badge.appendChild(makeEmblem());
    badge.appendChild(nameEl);
    badge.appendChild(moodEl);
    badge.appendChild(pillEl);

    figure.appendChild(video);
    figure.appendChild(badge);

    stage.appendChild(bubble);
    stage.appendChild(figure);
    root.appendChild(stage);

    return { stage: stage, bubble: bubble, viewer: viewer, line: line, video: video, badge: badge, nameEl: nameEl, moodEl: moodEl, pillEl: pillEl };
  }

  function applyPalette(stage, palette) {
    if (!palette || typeof palette !== 'object') return;
    if (TOKEN_RE.test(palette.accent || '')) stage.style.setProperty('--mc-accent', 'var(' + palette.accent + ')');
    if (TOKEN_RE.test(palette.glow || '')) stage.style.setProperty('--mc-glow', 'var(' + palette.glow + ')');
    if (TOKEN_RE.test(palette.ink || '')) stage.style.setProperty('--mc-ink', 'var(' + palette.ink + ')');
  }

  function applyPlacement(stage, placement) {
    if (!placement || typeof placement !== 'object') return;
    stage.style.left = (placement.x * 100).toFixed(2) + '%';
    stage.style.top = (placement.y * 100).toFixed(2) + '%';
    stage.style.width = (placement.width * 100).toFixed(2) + '%';
    stage.style.height = (placement.height * 100).toFixed(2) + '%';
  }

  function start() {
    var root = document.getElementById('mc-root');
    if (!root) return;
    var canvas = parseCanvas(window.location.search);
    var ui = buildDom(root);
    var currentSrc = '';
    var videoFailed = false;

    ui.video.addEventListener('error', function () {
      videoFailed = true;
      ui.video.classList.remove('is-live');
      ui.badge.classList.remove('is-hidden');
    });

    function render(data) {
      if (!data || data.on !== true || !data.active) {
        ui.stage.classList.remove('is-on');
        ui.stage.classList.add('is-leaving');
        ui.bubble.classList.remove('is-on');
        ui.bubble.classList.add('is-leaving');
        return;
      }

      var active = data.active;
      applyPalette(ui.stage, active.palette);
      applyPlacement(ui.stage, active.placement);
      ui.stage.classList.remove('is-leaving');
      ui.stage.classList.add('is-on');

      ui.nameEl.textContent = String(active.name || '');
      ui.moodEl.textContent = String(active.mood || '');
      ui.pillEl.textContent = String(active.state || 'idle');

      var loops = active.loops || {};
      var rawUrl = loops[active.state] || loops.idle || '';
      var wantedUrl = typeof rawUrl === 'string' && MEDIA_PREFIX_RE.test(rawUrl) ? rawUrl : '';
      if (wantedUrl && wantedUrl !== currentSrc) {
        currentSrc = wantedUrl;
        videoFailed = false;
        ui.video.src = wantedUrl;
        var playAttempt = ui.video.play();
        if (playAttempt && typeof playAttempt.catch === 'function') playAttempt.catch(function () {});
      } else if (!wantedUrl && currentSrc) {
        currentSrc = '';
        ui.video.removeAttribute('src');
        ui.video.load();
      }

      if (wantedUrl && !videoFailed) {
        ui.video.classList.add('is-live');
        ui.badge.classList.add('is-hidden');
      } else {
        ui.video.classList.remove('is-live');
        ui.badge.classList.remove('is-hidden');
      }

      if (data.bubble && typeof data.bubble.text === 'string' && data.bubble.text) {
        if (typeof data.bubble.viewer === 'string' && data.bubble.viewer) {
          ui.viewer.textContent = data.bubble.viewer;
          ui.viewer.style.display = 'inline-block';
        } else {
          ui.viewer.textContent = '';
          ui.viewer.style.display = 'none';
        }
        ui.line.textContent = data.bubble.text;
        ui.bubble.classList.remove('is-leaving');
        ui.bubble.classList.add('is-on');
      } else {
        ui.bubble.classList.remove('is-on');
        ui.bubble.classList.add('is-leaving');
      }
    }

    function poll() {
      window.fetch('/_ujwalam/mascots.json?canvas=' + encodeURIComponent(canvas), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) { if (d) render(d); })
        .catch(function () {});
    }

    poll();
    window.setInterval(poll, POLL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
