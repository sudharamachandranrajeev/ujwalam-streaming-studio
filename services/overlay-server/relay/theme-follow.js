// SPDX-License-Identifier: GPL-3.0-or-later
// Theme packs TP4: an overlay page follows the live overlay theme. Plain script, no network beyond this server.
// A page opened with ?theme=<id> keeps that theme (the scene builder's fixed pick). Otherwise the page reads
// /_ujwalam/theme.json every 2 s (every 5 s while the page is hidden; at once when it shows again) and sets data-theme
// on <html>; null removes it (the brand theme). The colours come from /_ujwalam/overlay-themes.css, which the page
// links after brand/tokens.css. A theme id that no loaded sheet knows (a pack added or switched on after the page
// loaded) re-links overlay-themes.css once with a cache-buster, so the new colours arrive without a page reload.
(function () {
  'use strict';
  var ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  var SHOWN_MS = 2000;
  var HIDDEN_MS = 5000;
  var SHEET = '/_ujwalam/overlay-themes.css';
  var root = document.documentElement;
  var fixed = new URLSearchParams(location.search).get('theme');
  if (fixed && ID_RE.test(fixed)) { root.setAttribute('data-theme', fixed); return; }
  var rev = -1;
  var relinked = {}; // theme id -> true once the sheet was fetched again for it (never more than once per id)

  function hasRule(rules, sel, depth) {
    if (!rules || depth > 3) return false;
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      if (typeof r.selectorText === 'string' && r.selectorText.indexOf(sel) >= 0) return true;
      if (r.cssRules && hasRule(r.cssRules, sel, depth + 1)) return true;
    }
    return false;
  }
  /** true / false when every sheet has loaded; null while one is still loading (check again on the next poll). */
  function known(id) {
    var sel = '[data-theme="' + id + '"]';
    var sheets = document.styleSheets;
    for (var i = 0; i < sheets.length; i++) {
      var rules = null;
      try { rules = sheets[i].cssRules; } catch (e) { rules = null; }
      if (hasRule(rules, sel, 0)) return true;
    }
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    for (var j = 0; j < links.length; j++) if (!links[j].sheet) return null;
    return false;
  }
  function relink(id) {
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || '';
      if (href.split('?')[0] !== SHEET) continue;
      relinked[id] = true;
      var next = document.createElement('link');
      next.rel = 'stylesheet';
      next.href = SHEET + '?v=' + encodeURIComponent(String(rev)) + '-' + Date.now();
      var old = links[i];
      next.onload = function () { if (old.parentNode) old.parentNode.removeChild(old); };
      old.parentNode.insertBefore(next, old.nextSibling); // the old sheet stays until the new one has loaded: no flash
      return;
    }
  }
  function checkSheet(id) {
    if (relinked[id] || known(id) !== false) return;
    relink(id);
  }
  var want = null;
  function apply(j) {
    if (j && typeof j.rev === 'number' && j.rev !== rev) {
      rev = j.rev;
      want = typeof j.theme === 'string' && ID_RE.test(j.theme) ? j.theme : null;
      if (want) root.setAttribute('data-theme', want);
      else root.removeAttribute('data-theme');
    }
    if (want) checkSheet(want);
  }
  var timer = null;
  var busy = false;
  function later() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, document.hidden ? HIDDEN_MS : SHOWN_MS);
  }
  function tick() {
    timer = null;
    if (busy) return;
    busy = true;
    fetch('/_ujwalam/theme.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(apply)
      .catch(function () { /* server restarting: keep the current theme */ })
      .then(function () { busy = false; later(); });
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !busy) { if (timer) clearTimeout(timer); tick(); }
  });
  tick();
})();
