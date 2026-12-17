// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M2 posting dashboard page. Plain script, no CDN, safe DOM only (createElement + textContent; never innerHTML).
// Reads /api/state (poller.js: at most every 5 s, paused while the tab is hidden). Buttons act only on the user's click
// (D332, no confirm); the monitor refuses them while a stream is live where the posting chain forbids it.
(function () {
  'use strict';
  var VIEWS = ['now', 'queue', 'posted', 'errors', 'analytics'];

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function when(isoText) {
    if (!isoText) return 'no time yet';
    var d = new Date(isoText);
    if (isNaN(d.getTime())) return 'no time yet';
    var now = new Date();
    var hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    var day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var dd = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var diff = Math.round((dd - day) / 86400000);
    if (diff === 0) return 'today ' + hm;
    if (diff === 1) return 'tomorrow ' + hm;
    if (diff === -1) return 'yesterday ' + hm;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + hm;
  }
  function minutes(msLeft) {
    if (typeof msLeft !== 'number') return 'working out the time left';
    var m = Math.max(1, Math.round(msLeft / 60000));
    return 'about ' + m + ' min left';
  }
  var PLATFORM = { youtube: 'YouTube', instagram: 'Instagram' };

  function card(title) {
    var c = el('div', 'card');
    if (title) c.appendChild(el('h2', null, title));
    return c;
  }
  function line(parent, text, cls) { if (text) parent.appendChild(el('p', cls || 'line', text)); }
  function empty(parent, text) { parent.appendChild(el('p', 'empty', text)); }

  function rowOf(item, metaText) {
    var r = el('li', 'row');
    var main = el('div', 'row-main');
    main.appendChild(el('span', 'tag tag-' + item.platform, PLATFORM[item.platform] || item.platform));
    main.appendChild(el('span', 'title', item.title || item.id));
    r.appendChild(main);
    if (metaText) r.appendChild(el('span', 'meta', metaText));
    return r;
  }

  function renderNow(s) {
    var v = document.getElementById('view-now'); clear(v);
    var n = s.now;
    var c = card('What the posting monitor is doing');
    var off = n.headline.state === 'off';
    var big = el('p', off || n.held ? 'state held' : 'state on', off ? 'Posting is off' : n.paused ? 'Paused' : n.held ? 'Waiting' : 'Posting is on');
    c.appendChild(big);
    line(c, off ? 'Nothing is posted until you turn Posting on in Ujwalam Settings > Features.' : n.paused ? 'Nothing is posted until you click Resume posting on the Ujwalam posting icon in the taskbar tray.' : n.held ? 'Held: ' + n.doing.replace(/^waiting, /, '') + '.' : 'Posts go out on time, also while Ujwalam is closed.');
    if (!n.autoPostOn) line(c, 'Auto post is off (Ujwalam Settings > Features), so nothing is scheduled by itself.', 'line warn');
    v.appendChild(c);
    var grid = el('div', 'grid');
    var y = card('YouTube');
    if (n.youtube) { line(y, n.youtube.line, 'line strong'); line(y, n.youtube.source); line(y, n.youtube.read); } else empty(y, 'Not readable right now.');
    grid.appendChild(y);
    var i = card('Instagram');
    if (n.instagram) { line(i, n.instagram.line, 'line strong'); line(i, n.instagram.today); } else empty(i, 'Not readable right now.');
    grid.appendChild(i);
    v.appendChild(grid);
    var u = card('Uploading now');
    if (!n.uploads.length) empty(u, 'Nothing is uploading right now.');
    n.uploads.forEach(function (t) {
      var box = el('div', 'upload');
      box.appendChild(el('p', 'line strong', t.title));
      var bar = el('div', 'bar'); var fill = el('div', 'fill');
      fill.style.width = (t.progress === null ? 0 : Math.round(t.progress * 100)) + '%';
      bar.appendChild(fill); box.appendChild(bar);
      line(box, (t.note ? t.note + ' · ' : '') + (t.progress === null ? 'starting' : Math.round(t.progress * 100) + '% · ' + minutes(t.etaMs)));
      u.appendChild(box);
    });
    v.appendChild(u);
  }

  function renderQueue(s) {
    var v = document.getElementById('view-queue'); clear(v);
    var grid = el('div', 'grid');
    ['youtube', 'instagram'].forEach(function (p) {
      var c = card(PLATFORM[p] + ' · ' + s.queue[p].length + ' left');
      if (!s.queue[p].length) empty(c, 'Nothing waiting for ' + PLATFORM[p] + '.');
      var ul = el('ul', 'list');
      s.queue[p].forEach(function (it) {
        var meta = (it.state === 'uploading' || it.state === 'posting' ? 'sending now' : when(it.at)) + (it.reason ? ' · ' + it.reason : '');
        ul.appendChild(rowOf(it, meta));
      });
      c.appendChild(ul);
      grid.appendChild(c);
    });
    v.appendChild(grid);
  }

  function renderPosted(s) {
    var v = document.getElementById('view-posted'); clear(v);
    var c = card('Recent posts');
    if (!s.posted.length) empty(c, 'Nothing posted yet.');
    var ul = el('ul', 'list');
    s.posted.forEach(function (it) {
      var r = rowOf(it, when(it.at));
      if (it.url && /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]+$/.test(it.url)) {
        var a = el('a', 'link', 'Open'); a.href = it.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        r.appendChild(a);
      }
      ul.appendChild(r);
    });
    c.appendChild(ul);
    v.appendChild(c);
  }

  function renderErrors(s) {
    var v = document.getElementById('view-errors'); clear(v);
    var c = card('Posts that failed');
    if (!s.errors.length) empty(c, 'Nothing failed.');
    var stop = s.now.blocked;
    var off = stop && stop.code === 'posting-off'; // posting off: Clear is refused too; live or unknown: Clear works
    if (stop && s.errors.length) line(c, off ? 'Retry and Clear are off: ' + stop.text : 'Retry is off: ' + stop.text + ' Clear still works.', 'line warn');
    var ul = el('ul', 'list');
    s.errors.forEach(function (it) {
      var r = rowOf(it, when(it.at));
      r.appendChild(el('p', 'reason', it.text));
      var btns = el('div', 'row-actions');
      var retry = el('button', 'small primary', 'Retry'); retry.type = 'button';
      if (stop) { retry.disabled = true; retry.title = stop.text; }
      retry.addEventListener('click', function () { act('/api/retry', { platform: it.platform, id: it.id }, retry, 'Retrying...'); });
      var clr = el('button', 'small', 'Clear'); clr.type = 'button';
      clr.title = 'Takes this post out of its queue. Nothing is deleted.';
      if (off) { clr.disabled = true; clr.title = stop.text; }
      clr.addEventListener('click', function () { act('/api/clear', { platform: it.platform, id: it.id }, clr, 'Clearing...'); });
      btns.appendChild(retry); btns.appendChild(clr);
      r.appendChild(btns);
      ul.appendChild(r);
    });
    c.appendChild(ul);
    v.appendChild(c);
  }

  // D540 M3 + M4: growth charts, rule-based insights, top posts and per-platform status.
  var A_NAME = { youtube: 'YouTube', instagram: 'Instagram', facebook: 'Facebook', twitch: 'Twitch', kick: 'Kick', tiktok: 'TikTok' };
  var M_NAME = { subscribers: 'Subscribers', followers: 'Followers', views: 'Channel views', videos: 'Videos', views28d: 'Views, last 28 days',
    watchMinutes28d: 'Watch minutes, last 28 days', subscribersGained28d: 'New subscribers, last 28 days', reachDay: 'Reach, one day' };
  var RANGES = [
    { days: 7, label: '7d' },
    { days: 30, label: '30d' },
    { days: 90, label: '90d' },
    { days: 365, label: '1y' },
    { days: 0, label: 'All' },
  ];
  var growthDays = 30;
  var growthSeq = 0;
  var lastAnalytics = null;
  var lastGrowth = null;
  var lastAnalyticsSig = null;

  function kpiCard(label, valueText, subText, subCls) {
    var k = el('div', 'kpi');
    k.appendChild(el('p', 'kpi-label', label));
    k.appendChild(el('p', 'kpi-val', valueText));
    if (subText) k.appendChild(el('p', 'kpi-sub' + (subCls ? ' ' + subCls : ''), subText));
    return k;
  }

  function renderAnalytics(a, g) {
    lastAnalytics = a;
    if (g !== undefined) lastGrowth = g;
    var stableG = lastGrowth ? Object.assign({}, lastGrowth, { generatedAt: null }) : null;
    var sig = JSON.stringify([a, stableG, growthDays]);
    if (sig === lastAnalyticsSig) return;
    lastAnalyticsSig = sig;
    var v = document.getElementById('view-analytics'); clear(v);
    if (!a) { empty(v, 'Analytics is not running in the posting monitor.'); return; }

    // Range bar
    var bar = el('div', 'growth-bar');
    bar.appendChild(el('h2', null, 'Growth & insights'));
    var rg = el('div', 'range-group');
    rg.setAttribute('role', 'group');
    rg.setAttribute('aria-label', 'Date range');
    RANGES.forEach(function (opt) {
      var b = el('button', opt.days === growthDays ? 'on' : '', opt.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', opt.days === growthDays ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (growthDays === opt.days && lastGrowth !== null) return;
        growthDays = opt.days;
        loadGrowth();
      });
      rg.appendChild(b);
    });
    bar.appendChild(rg);
    v.appendChild(bar);

    var charts = window.UjwalamCharts;
    if (lastGrowth) {
      var sum = lastGrowth.summary || {};
      var kpis = el('div', 'kpi-grid');
      var audText = typeof sum.totalAudience === 'number' ? sum.totalAudience.toLocaleString() : '—';
      var deltaSub = 'Waiting for 2+ days';
      var deltaCls = '';
      if (typeof sum.totalDelta === 'number') {
        deltaSub = (sum.totalDelta > 0 ? '+' : '') + sum.totalDelta.toLocaleString() + (lastGrowth.days ? ' in last ' + lastGrowth.days + 'd' : ' all time');
        deltaCls = sum.totalDelta > 0 ? 'up' : sum.totalDelta < 0 ? 'down' : '';
      }
      kpis.appendChild(kpiCard('Combined audience', audText, deltaSub, deltaCls));
      kpis.appendChild(kpiCard('YouTube views (28d)', typeof sum.youtubeViews28d === 'number' ? sum.youtubeViews28d.toLocaleString() : '—', 'Last 28 days'));
      kpis.appendChild(kpiCard('YouTube watch min (28d)', typeof sum.youtubeWatchMinutes28d === 'number' ? Math.round(sum.youtubeWatchMinutes28d).toLocaleString() : '—', 'Last 28 days'));
      kpis.appendChild(kpiCard('Instagram daily reach', typeof sum.instagramReachDay === 'number' ? sum.instagramReachDay.toLocaleString() : '—', sum.postsTracked ? sum.postsTracked + ' post(s) tracked' : 'Latest reading'));
      v.appendChild(kpis);

      // Rule-based insights
      var insCard = card('Insights');
      var insList = Array.isArray(lastGrowth.insights) ? lastGrowth.insights : [];
      if (!insList.length) {
        empty(insCard, 'No insights yet.');
      } else {
        var ulIns = el('ul', 'insights');
        insList.forEach(function (it) {
          var li = el('li', 'insight');
          var kind = it.kind === 'ok' || it.kind === 'warn' || it.kind === 'info' ? it.kind : 'info';
          li.appendChild(el('span', 'insight-dot ' + kind));
          li.appendChild(el('span', null, it.text));
          ulIns.appendChild(li);
        });
        insCard.appendChild(ulIns);
      }
      v.appendChild(insCard);

      // Charts
      if (charts) {
        var audCard = card('Audience over time');
        charts.renderLineChart(audCard, {
          title: 'Audience over time',
          series: lastGrowth.audienceSeries || [],
          emptyText: 'No daily audience history in this range yet.',
        });
        v.appendChild(audCard);

        if (Array.isArray(lastGrowth.engagementSeries) && lastGrowth.engagementSeries.length) {
          var engCard = card('Views & reach trend');
          charts.renderLineChart(engCard, {
            title: 'Views and reach trend',
            series: lastGrowth.engagementSeries,
            emptyText: 'No engagement history in this range yet.',
          });
          v.appendChild(engCard);
        }

        var topCard = card('Top posts');
        var posts = (lastGrowth.topPosts || []).map(function (pt) {
          var parts = [];
          if (typeof pt.views === 'number') parts.push(pt.views.toLocaleString() + ' views');
          if (typeof pt.likes === 'number') parts.push(pt.likes.toLocaleString() + ' likes');
          if (typeof pt.engagementPct === 'number' && pt.views >= 10) parts.push(pt.engagementPct + '% eng');
          return {
            title: pt.title,
            platform: pt.platform,
            platformLabel: A_NAME[pt.platform] || pt.platform,
            value: typeof pt.views === 'number' ? pt.views : 0,
            meta: parts.join(' · ') || 'no views yet',
            url: pt.url,
          };
        });
        charts.renderBarChart(topCard, { items: posts, emptyText: 'No post statistics recorded in this range yet.' });
        v.appendChild(topCard);
      }
    }

    // M3 per-platform status cards
    var grid = el('div', 'grid');
    a.platforms.forEach(function (p) {
      var c = card(A_NAME[p.platform] || p.platform);
      line(c, p.stateText, p.state === 'ok' ? 'line strong' : p.state === 'needs-reconnect' || p.state === 'error' ? 'line warn' : 'line');
      line(c, 'Last read: ' + (p.lastFetchedAt ? when(p.lastFetchedAt) : 'never'));
      if (p.nextAt) line(c, 'Next read: ' + when(p.nextAt));
      var keys = Object.keys(p.totals || {});
      if (keys.length) {
        var ul = el('ul', 'list');
        keys.forEach(function (k) {
          var r = el('li', 'row');
          r.appendChild(el('span', 'title', M_NAME[k] || k));
          r.appendChild(el('span', 'meta', Number(p.totals[k]).toLocaleString()));
          ul.appendChild(r);
        });
        c.appendChild(ul);
      }
      if (p.postsTracked) line(c, p.postsTracked + ' post(s) tracked');
      grid.appendChild(c);
    });
    v.appendChild(grid);
    line(v, 'Read every ' + a.everyHours + ' hours, never while a stream is live. Numbers come from your local analytics database.', 'line');
  }

  function loadGrowth() {
    var reqDays = growthDays;
    var seq = ++growthSeq;
    return fetch('/api/analytics/growth?days=' + encodeURIComponent(String(reqDays)), { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (g) {
        if (seq !== growthSeq || reqDays !== growthDays) return;
        if (g !== null) renderAnalytics(lastAnalytics, g);
      }, function () { /* keep previous charts on transient error */ });
  }

  function render(s) {
    document.getElementById('doing').textContent = s.now.headline.text;
    document.getElementById('doing').className = 'doing ' + (s.now.headline.state === 'on' ? 'on' : 'held');
    var ec = document.getElementById('errorCount');
    ec.textContent = s.errors.length ? String(s.errors.length) : '';
    renderNow(s); renderQueue(s); renderPosted(s); renderErrors(s);
    // Write buttons are off, with the reason as text, while the chain would refuse them (live, unknown, posting off).
    var stop = s.now.blocked;
    var snWhy = stop ? stop.text : s.now.autoPostOn ? '' : 'Auto post is off (Ujwalam Settings > Features).';
    gate(sn, snWhy); gate(rf, stop ? stop.text : '');
    var b = document.getElementById('blocked');
    b.textContent = !stop ? '' : stop.code === 'posting-off' ? 'Schedule now, Retry and Clear are off: ' + stop.text : 'Schedule now and Retry are off: ' + stop.text;
    b.hidden = !stop;
    document.getElementById('updated').textContent = 'Updated ' + new Date(s.at).toLocaleTimeString() + ' · refreshes every ' + Math.round(s.pollMs / 1000) + ' s while this tab is open';
  }

  function showResult(text, bad) {
    var r = document.getElementById('result');
    r.textContent = text || '';
    r.className = 'result' + (bad ? ' bad' : text ? ' ok' : '');
  }

  function load() {
    return fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { showResult('This page is no longer signed in. Open the dashboard again from the Ujwalam posting icon or Ujwalam Settings.', true); poller.stop(); return null; }
      if (!r.ok) throw new Error('status ' + r.status);
      return r.json();
    }).then(function (s) {
      if (!s) return null;
      render(s);
      return fetch('/api/analytics', { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (a) {
          if (!a) { renderAnalytics(null, null); return null; }
          var reqDays = growthDays;
          var seq = ++growthSeq;
          return fetch('/api/analytics/growth?days=' + encodeURIComponent(String(reqDays)), { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (g) {
              if (seq !== growthSeq || reqDays !== growthDays) return;
              renderAnalytics(a, g !== null ? g : undefined);
            }, function () {
              if (seq !== growthSeq || reqDays !== growthDays) return;
              renderAnalytics(a, undefined);
            });
        }, function () { renderAnalytics(null, null); });
    }).catch(function () {
      document.getElementById('updated').textContent = 'Could not reach the posting monitor; trying again.';
    });
  }

  function gate(button, why) {
    button.setAttribute('data-why', why);
    if (button.getAttribute('data-busy') !== '1') button.disabled = !!why;
    button.title = why || button.getAttribute('data-title') || button.title;
  }

  function act(path, body, button, busyText) {
    if (button.disabled) return;
    var label = button.textContent;
    button.setAttribute('data-busy', '1');
    button.disabled = true; button.textContent = busyText;
    fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-ujwalam-dash': '1' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { return { ok: r.ok, b: b }; }); })
      .then(function (x) { showResult(x.b && x.b.text ? x.b.text : x.ok ? 'Done.' : 'Not done: ' + ((x.b && x.b.error) || 'no answer') + '.', !x.ok); })
      .catch(function () { showResult('Not done: the posting monitor did not answer. Click again to retry.', true); })
      .then(function () { button.removeAttribute('data-busy'); button.disabled = !!button.getAttribute('data-why'); button.textContent = label; return load(); });
  }

  function show(view) {
    if (VIEWS.indexOf(view) < 0) view = 'now';
    VIEWS.forEach(function (n) {
      document.getElementById('view-' + n).hidden = n !== view;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) {
      var on = b.getAttribute('data-view') === view;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.className = on ? 'on' : '';
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) {
    b.addEventListener('click', function () { var v = b.getAttribute('data-view'); history.replaceState(null, '', '#' + v); show(v); });
  });
  var sn = document.getElementById('scheduleNow');
  sn.addEventListener('click', function () { act('/api/schedule-now', {}, sn, 'Scheduling...'); });
  var rf = document.getElementById('retryFailed');
  sn.setAttribute('data-title', sn.title); rf.setAttribute('data-title', rf.title);
  rf.addEventListener('click', function () { act('/api/retry-failed', {}, rf, 'Retrying...'); });

  var poller = createPoller({
    load: load, every: 5000, hidden: function () { return document.hidden; },
    setTimer: function (fn, ms) { return window.setTimeout(fn, ms); }, clearTimer: function (t) { window.clearTimeout(t); },
  });
  document.addEventListener('visibilitychange', function () { poller.visibility(); });
  show(location.hash.slice(1));
  poller.start();
})();
