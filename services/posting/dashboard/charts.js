// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M4 growth dashboard charts. Plain script, no CDN, safe DOM only (createElementNS + textContent; never innerHTML).
// Uses a colourblind-safe Okabe-Ito-inspired palette with distinct dash patterns so every series stays readable in both
// dark and light studio themes.
(function (root) {
  'use strict';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  // High-contrast, colourblind-safe palette (distinguishable across dark and light backgrounds).
  var PALETTE = {
    youtube: '#E05263',
    instagram: '#CC79A7',
    facebook: '#4F8EF7',
    twitch: '#9B72F2',
    kick: '#009E73',
    tiktok: '#56B4E9',
    default0: '#4F8EF7',
    default1: '#E69F00',
    default2: '#009E73',
    default3: '#CC79A7',
    default4: '#56B4E9',
    default5: '#D55E00',
  };
  var DASHES = ['', '6 4', '2 3', '8 3 2 3', '4 4', '10 4'];

  function svgEl(tag, attrs, text) {
    var e = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (attrs[k] !== undefined && attrs[k] !== null) e.setAttribute(k, String(attrs[k]));
      });
    }
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function compactNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '0';
    var abs = Math.abs(v);
    if (abs >= 1e6) return (v / 1e6).toFixed(abs >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (abs >= 1e3) return (v / 1e3).toFixed(abs >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }

  function shortDate(isoDate) {
    if (!isoDate || isoDate.length < 10) return String(isoDate || '');
    var parts = isoDate.slice(0, 10).split('-');
    var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    if (isNaN(d.getTime())) return isoDate;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  var METRIC_PALETTE = {
    youtube_views28d: '#E05263',
    youtube_watchMinutes28d: '#E69F00',
    instagram_reachDay: '#CC79A7',
  };
  function seriesColor(s, idx) {
    if (s && s.id && Object.prototype.hasOwnProperty.call(METRIC_PALETTE, s.id)) return METRIC_PALETTE[s.id];
    if (s && s.platform && Object.prototype.hasOwnProperty.call(PALETTE, s.platform)) return PALETTE[s.platform];
    return PALETTE['default' + (idx % 6)];
  }

  /**
   * Renders a responsive multi-series SVG line chart into container.
   * series: [{ id, platform, label, points: [{ date, value }] }]
   */
  function renderLineChart(container, opts) {
    var series = (opts && opts.series) || [];
    var emptyText = (opts && opts.emptyText) || 'No data yet.';
    var valid = series.filter(function (s) { return s && Array.isArray(s.points) && s.points.length > 0; });
    if (!valid.length) {
      container.appendChild(el('p', 'empty', emptyText));
      return;
    }

    // Collect sorted unique dates across all series
    var dateSet = {};
    var minV = Infinity;
    var maxV = -Infinity;
    valid.forEach(function (s) {
      s.points.forEach(function (pt) {
        dateSet[pt.date] = true;
        if (pt.value < minV) minV = pt.value;
        if (pt.value > maxV) maxV = pt.value;
      });
    });
    var dates = Object.keys(dateSet).sort();
    if (minV === maxV) {
      var pad = minV === 0 ? 10 : Math.max(1, Math.round(Math.abs(minV) * 0.1));
      minV = Math.max(0, minV - pad);
      maxV = maxV + pad;
    } else {
      var span = maxV - minV;
      minV = Math.max(0, minV - span * 0.08);
      maxV = maxV + span * 0.08;
    }

    var W = 680;
    var H = 220;
    var ML = 56;
    var MR = 18;
    var MT = 14;
    var MB = 32;
    var PW = W - ML - MR;
    var PH = H - MT - MB;

    var xOf = function (date) {
      if (dates.length <= 1) return ML + PW / 2;
      var i = dates.indexOf(date);
      return ML + (i / (dates.length - 1)) * PW;
    };
    var yOf = function (val) {
      return MT + PH - ((val - minV) / (maxV - minV)) * PH;
    };

    var svg = svgEl('svg', {
      class: 'chart-svg',
      viewBox: '0 0 ' + W + ' ' + H,
      role: 'img',
      'aria-label': (opts && opts.title) || 'Growth trend chart',
    });
    svg.appendChild(svgEl('title', null, (opts && opts.title) || 'Growth trend chart'));

    // Horizontal Y gridlines (4 ticks)
    for (var t = 0; t <= 3; t++) {
      var val = minV + ((maxV - minV) * t) / 3;
      var y = yOf(val);
      svg.appendChild(svgEl('line', { class: 'chart-grid', x1: ML, y1: y.toFixed(1), x2: W - MR, y2: y.toFixed(1) }));
      svg.appendChild(svgEl('text', { class: 'chart-axis', x: ML - 8, y: (y + 4).toFixed(1), 'text-anchor': 'end' }, compactNum(val)));
    }

    // X axis labels: first, middle (if >= 3), last
    var xIndices = dates.length === 1 ? [0] : dates.length === 2 ? [0, 1] : [0, Math.floor((dates.length - 1) / 2), dates.length - 1];
    xIndices.forEach(function (idx, pos) {
      var anchor = pos === 0 ? 'start' : pos === xIndices.length - 1 ? 'end' : 'middle';
      if (dates.length === 1) anchor = 'middle';
      svg.appendChild(svgEl('text', { class: 'chart-axis', x: xOf(dates[idx]).toFixed(1), y: H - 8, 'text-anchor': anchor }, shortDate(dates[idx])));
    });

    // Series polylines + points with native tooltips
    valid.forEach(function (s, sIdx) {
      var color = seriesColor(s, sIdx);
      var dash = DASHES[sIdx % DASHES.length];
      if (s.points.length >= 2) {
        var ptsStr = s.points.map(function (pt) { return xOf(pt.date).toFixed(1) + ',' + yOf(pt.value).toFixed(1); }).join(' ');
        var polyAttrs = { class: 'chart-line', fill: 'none', stroke: color, 'stroke-width': '2.5', 'stroke-linejoin': 'round', 'stroke-linecap': 'round', points: ptsStr };
        if (dash) polyAttrs['stroke-dasharray'] = dash;
        svg.appendChild(svgEl('polyline', polyAttrs));
      }
      // Show dots for <= 35 points (or first & last when dense)
      s.points.forEach(function (pt, pIdx) {
        if (s.points.length > 35 && pIdx !== 0 && pIdx !== s.points.length - 1) return;
        var dot = svgEl('circle', {
          class: 'chart-dot',
          cx: xOf(pt.date).toFixed(1),
          cy: yOf(pt.value).toFixed(1),
          r: s.points.length === 1 ? '4.5' : '3.2',
          fill: color,
        });
        dot.appendChild(svgEl('title', null, s.label + ' · ' + shortDate(pt.date) + ': ' + Number(pt.value).toLocaleString()));
        svg.appendChild(dot);
      });
    });

    container.appendChild(svg);

    // Legend
    var legend = el('div', 'chart-legend');
    valid.forEach(function (s, sIdx) {
      var item = el('span', 'legend-item');
      var sw = el('span', 'legend-swatch');
      sw.style.backgroundColor = seriesColor(s, sIdx);
      item.appendChild(sw);
      var latest = s.points[s.points.length - 1].value;
      item.appendChild(el('span', null, s.label + ': ' + Number(latest).toLocaleString()));
      legend.appendChild(item);
    });
    container.appendChild(legend);
  }

  /**
   * Renders a responsive horizontal bar list (accessible HTML + CSS bars) for top posts.
   * items: [{ title, platform, value, meta, url }]
   */
  function renderBarChart(container, opts) {
    var items = (opts && opts.items) || [];
    var emptyText = (opts && opts.emptyText) || 'No posts tracked yet.';
    if (!items.length) {
      container.appendChild(el('p', 'empty', emptyText));
      return;
    }
    var maxV = 0;
    items.forEach(function (it) { if (typeof it.value === 'number' && it.value > maxV) maxV = it.value; });
    var ul = el('ul', 'bar-list');
    items.forEach(function (it, idx) {
      var li = el('li', 'bar-row');
      var head = el('div', 'bar-head');
      var left = el('div', 'bar-left');
      left.appendChild(el('span', 'tag tag-' + it.platform, it.platformLabel || it.platform));
      left.appendChild(el('span', 'title', it.title));
      head.appendChild(left);
      var right = el('div', 'bar-right');
      right.appendChild(el('span', 'meta', it.meta || compactNum(it.value)));
      if (it.url && /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]+$/.test(it.url)) {
        var a = el('a', 'link', 'Open');
        a.href = it.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        right.appendChild(a);
      }
      head.appendChild(right);
      li.appendChild(head);
      var track = el('div', 'bar');
      var fill = el('div', 'fill');
      var pct = maxV > 0 && typeof it.value === 'number' ? Math.max(2, Math.round((it.value / maxV) * 100)) : 0;
      fill.style.width = pct + '%';
      fill.style.backgroundColor = seriesColor(it, idx);
      track.appendChild(fill);
      li.appendChild(track);
      ul.appendChild(li);
    });
    container.appendChild(ul);
  }

  var api = { renderLineChart: renderLineChart, renderBarChart: renderBarChart, compactNum: compactNum, PALETTE: PALETTE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.UjwalamCharts = api;
})(typeof window !== 'undefined' ? window : globalThis);
