/* 番茄阅读器 · 液态玻璃折射引擎（Liquid Glass）
 * 参考 CurrentMusic（MIT, github.com/CurrentMusic-Team/CurrentMusic）web/src/glass.js
 * 技法来源：VII-Cae/hyalite--liquid-glass（圆角矩形 SDF 位移图 + feDisplacementMap）
 *
 * 按元素真实尺寸与圆角计算透镜位移图（R=x 位移、G=y 位移），
 * 交给 SVG feDisplacementMap，由 backdrop-filter: url(#...) 把背后画面沿边缘向内拉弯；
 * 不支持 url() 折射的内核自动回退为 blur() + 边缘高光。
 * 开关与主题变化均在模块内自处理，不侵入业务 app.js。
 */
(function () {
  'use strict';

  var KEY = 'fq.glass';
  var MAX_MAP_PX = 640 * 640;
  var built = {};
  var lastSig = {};
  var ro = null, timer = null, liteTimer = null, watchTimer = null;
  var enabled = true;

  // 仅对悬浮 chrome 做折射，正文与书封保持实体分组
  var TARGETS = [
    { sel: '.titlebar',    id: 'fqLensTitle',   radius: 0,    bevel: 14, maxd: 9 },
    { sel: '.sidebar',     id: 'fqLensSide',    radius: 'css', bevel: 20, maxd: 11 },
    { sel: '.reader-head', id: 'fqLensHead',    radius: 0,    bevel: 16, maxd: 10 },
    { sel: '.reader-pill', id: 'fqLensPill',    radius: 'css', bevel: 20, maxd: 11 },
    { sel: '.drawer',      id: 'fqLensDrawer',  radius: 0,    bevel: 18, maxd: 11 },
    { sel: '.modal-box',   id: 'fqLensModal',   radius: 16,   bevel: 20, maxd: 12 },
    { sel: '.ctx-menu',    id: 'fqLensMenu',    radius: 12,   bevel: 14, maxd: 9 },
    { sel: '.toast',       id: 'fqLensToast',   radius: 10,   bevel: 14, maxd: 9 }
  ];

  function supported() {
    try {
      return CSS.supports('backdrop-filter', 'url(#x)') ||
             CSS.supports('-webkit-backdrop-filter', 'url(#x)');
    } catch (e) { return false; }
  }

  // 圆角矩形有符号距离：内部为负、外部为正；取负得到「离边缘的深度」
  function sdOut(px, py, w, h, r) {
    var qx = Math.abs(px - w / 2) - (w / 2 - r);
    var qy = Math.abs(py - h / 2) - (h / 2 - r);
    var ax = Math.max(qx, 0), ay = Math.max(qy, 0);
    return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
  }
  function sdDepth(px, py, w, h, r) { return -sdOut(px, py, w, h, r); }

  function ensureDefs() {
    var defs = document.getElementById('fqGlassDefs');
    if (!defs) {
      defs = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      defs.setAttribute('id', 'fqGlassDefs');
      defs.setAttribute('width', '0');
      defs.setAttribute('height', '0');
      defs.style.position = 'absolute';
      defs.style.pointerEvents = 'none';
      document.body.appendChild(defs);
    }
    return defs;
  }

  function attachLens(el, id, o) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return null;

    var maxR = Math.min(r.width, r.height) / 2 - 0.5;
    var radius = Math.max(0, Math.min(o.radius != null ? o.radius : r.height / 2, maxR));
    var bevel = Math.max(0, o.bevel);
    var maxd = Math.max(0, o.maxd);
    var blur = isFinite(o.blur) ? o.blur : 1.5;

    var w = Math.round(r.width), h = Math.round(r.height);
    var k = Math.min(1, Math.sqrt(MAX_MAP_PX / (w * h)));
    var mw = Math.max(2, Math.round(w * k)), mh = Math.max(2, Math.round(h * k));
    var cv = document.createElement('canvas');
    cv.width = mw; cv.height = mh;
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(mw, mh), d = img.data;
    var rad = radius * k, bev = bevel * k, scale = 2 * maxd;

    for (var y = 0; y < mh; y++) {
      for (var x = 0; x < mw; x++) {
        var px = x + 0.5, py = y + 0.5;
        var depth = sdDepth(px, py, mw, mh, rad);
        var t = bev > 0 ? 1 - depth / bev : 0;
        var dx = 0, dy = 0, edge = 0;
        if (t > 0) {
          if (t > 1) t = 1;
          var m = t * t * maxd;
          var e = 0.75;
          var gx = sdDepth(px + e, py, mw, mh, rad) - sdDepth(px - e, py, mw, mh, rad);
          var gy = sdDepth(px, py + e, mw, mh, rad) - sdDepth(px, py - e, mw, mh, rad);
          var gl = Math.sqrt(gx * gx + gy * gy) || 1;
          dx = -gx / gl * m; dy = -gy / gl * m;
          edge = Math.round(255 * t);
        }
        var i = (y * mw + x) * 4;
        var rx = Math.round(127.5 + 127.5 * dx / maxd);
        var ry = Math.round(127.5 + 127.5 * dy / maxd);
        d[i]     = Math.max(0, Math.min(255, isFinite(rx) ? rx : 128));
        d[i + 1] = Math.max(0, Math.min(255, isFinite(ry) ? ry : 128));
        d[i + 2] = edge;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    var url = cv.toDataURL('image/png');

    var node = document.getElementById(id);
    if (!node) {
      ensureDefs().insertAdjacentHTML('beforeend', '<filter id="' + id + '"></filter>');
      node = document.getElementById(id);
    }
    node.setAttribute('filterUnits', 'userSpaceOnUse');
    node.setAttribute('primitiveUnits', 'userSpaceOnUse');
    node.setAttribute('x', '0'); node.setAttribute('y', '0');
    node.setAttribute('width', String(w)); node.setAttribute('height', String(h));
    node.setAttribute('color-interpolation-filters', 'sRGB');
    node.innerHTML =
      '<feImage x="0" y="0" width="' + w + '" height="' + h + '" preserveAspectRatio="none" result="map" ' +
        'href="' + url + '" xlink:href="' + url + '"/>' +
      '<feDisplacementMap in="SourceGraphic" in2="map" scale="' + scale.toFixed(2) + '" ' +
        'xChannelSelector="R" yChannelSelector="G"/>';

    el.style.setProperty('--fq-lens', 'url(#' + id + ') blur(' + blur + 'px)');
    built[id] = { el: el, sig: w + 'x' + h + ':' + bevel + ':' + maxd + ':' + blur, filterNode: node };
    return built[id];
  }

  function lensRadius(t, el, rect) {
    if (t.radius === 'css') {
      var raw = getComputedStyle(el).borderTopLeftRadius;
      var n = parseFloat(raw);
      if (isFinite(n) && raw.indexOf('%') < 0) return n;
      return rect.height / 2;
    }
    return t.radius != null ? t.radius : rect.height / 2;
  }

  function cleanup(activeIds) {
    Object.keys(built).forEach(function (id) {
      if (activeIds && activeIds.has(id)) return;
      var b = built[id];
      if (b && b.el) { try { b.el.style.removeProperty('--fq-lens'); } catch (e) {} }
      if (b && b.filterNode && b.filterNode.parentNode) {
        try { b.filterNode.parentNode.removeChild(b.filterNode); } catch (e) {}
      }
      delete built[id];
      delete lastSig[id];
    });
  }

  function refresh() {
    var root = document.documentElement;
    if (!supported() || !enabled || root.classList.contains('fq-no-glass')) { cleanup(); return; }
    var activeIds = new Set();
    TARGETS.forEach(function (t) {
      var hosts = document.querySelectorAll(t.sel);
      for (var i = 0; i < hosts.length && i < 2; i++) {
        var el = hosts[i];
        var r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        var id = t.id + (i ? i : '');
        activeIds.add(id);
        var rad = lensRadius(t, el, r);
        var sigKey = Math.round(r.width) + 'x' + Math.round(r.height) + ':' + Math.round(rad);
        if (lastSig[id] === sigKey && built[id] && built[id].el === el) continue;
        lastSig[id] = sigKey;
        attachLens(el, id, { radius: rad, bevel: t.bevel, maxd: t.maxd, blur: 1.5 });
      }
    });
    cleanup(activeIds);
    observe();
  }

  function observe() {
    if (typeof ResizeObserver === 'undefined') return;
    if (!ro) ro = new ResizeObserver(schedule);
    TARGETS.forEach(function (t) {
      var hosts = document.querySelectorAll(t.sel);
      for (var i = 0; i < hosts.length; i++) {
        var el = hosts[i];
        if (el.__fqLensObserved) continue;
        el.__fqLensObserved = true;
        ro.observe(el);
      }
    });
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  }

  // 滚动时降级为轻模糊，停下后恢复折射
  function onScroll() {
    if (!enabled) return;
    document.documentElement.classList.add('fq-glass-lite');
    clearTimeout(liteTimer);
    liteTimer = setTimeout(function () {
      document.documentElement.classList.remove('fq-glass-lite');
    }, 180);
  }

  function syncToggle() {
    var root = document.documentElement;
    root.classList.toggle('fq-glass-on', enabled);
    root.classList.toggle('fq-glass-fallback', !supported());
    document.querySelectorAll('#fq-glass-toggle button').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.glass === 'on') === enabled);
    });
  }

  function setEnabled(on) {
    enabled = !!on;
    try { localStorage.setItem(KEY, enabled ? '1' : '0'); } catch (e) {}
    syncToggle();
    refresh();
  }

  function init() {
    try { enabled = localStorage.getItem(KEY) !== '0'; } catch (e) {}
    syncToggle();
    var toggle = document.getElementById('fq-glass-toggle');
    if (toggle) {
      toggle.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-glass]');
        if (b) setEnabled(b.dataset.glass === 'on');
      });
    }
    if (!supported()) return;
    refresh();
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // 主题切换 / 阅读器与弹层异步显示后补建透镜
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    [250, 800, 1800].forEach(function (ms) { setTimeout(refresh, ms); });
    watchTimer = setInterval(function () {
      if (!document.hidden && enabled) refresh();
    }, 900);
  }

  window.FanqieGlass = { init: init, refresh: refresh, schedule: schedule, setEnabled: setEnabled, supported: supported };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
