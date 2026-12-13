// SPDX-License-Identifier: GPL-3.0-or-later
// Theme packs TP4: an overlay page follows the live overlay theme. Plain script, no network beyond this server.
// A page opened with ?theme=<id> keeps that theme (the scene builder's fixed pick). Otherwise the page reads
// /_ujwalam/theme.json every 2 s and sets data-theme on <html>; null removes it (the brand theme). The colours come
// from /_ujwalam/overlay-themes.css, which the page links after brand/tokens.css.
(function () {
  'use strict';
  var ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  var root = document.documentElement;
  var fixed = new URLSearchParams(location.search).get('theme');
  if (fixed && ID_RE.test(fixed)) { root.setAttribute('data-theme', fixed); return; }
  var rev = -1;
  function apply(j) {
    if (!j || typeof j.rev !== 'number' || j.rev === rev) return;
    rev = j.rev;
    if (typeof j.theme === 'string' && ID_RE.test(j.theme)) root.setAttribute('data-theme', j.theme);
    else root.removeAttribute('data-theme');
  }
  function tick() {
    fetch('/_ujwalam/theme.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(apply)
      .catch(function () { /* server restarting: keep the current theme */ })
      .then(function () { setTimeout(tick, 2000); });
  }
  tick();
})();
