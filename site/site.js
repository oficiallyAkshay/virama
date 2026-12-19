(function () {
  'use strict';
  var D = window.VR; if (!D) return;
  var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var Z = window.VSIZE, X0 = 140, X1 = 990, CY0 = 190, CH = 170, AG0 = 226, AGG = 22, LANE0 = 306, LANEG = 21, GY = 512;
  var sx = function (t) { return X0 + (X1 - X0) * t / D.end; };
  var sy = function (c) { return CY0 - c / 100 * CH; };
  var mmss = function (s) { return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  var $ = function (id) { return document.getElementById(id); };
  function seen(el, fn, th) {
    if (!('IntersectionObserver' in window)) { fn(true); return; }
    new IntersectionObserver(function (es) { es.forEach(function (e) { fn(e.isIntersecting); }); }, { threshold: th || .4 }).observe(el);
  }
  function tween(ms, step, done) {
    var t0 = performance.now(), id = { stop: false };
    (function f(now) { if (id.stop) return; var k = Math.min(1, (now - t0) / ms); step(k); if (k < 1) requestAnimationFrame(f); else if (done) done(); })(t0);
    return id;
  }

  /* 1. Hero: the real watch screen in a real window, one fixed size, scaled as one picture; cropped when too narrow. */
  var fit = $('fit'), frame = fit.querySelector('.frame');
  function scale() { var f = Z.heroFit(fit.clientWidth); fit.classList.toggle('crop', f.crop); frame.style.transform = f.crop ? '' : 'scale(' + f.scale + ')'; }
  if ('ResizeObserver' in window) new ResizeObserver(scale).observe(fit); else addEventListener('resize', scale);
  scale();
  var FG = { 1: '#ff6b6b', 9: '#ff6b6b', 2: '#5fd68a', 10: '#5fd68a', 3: '#f2c14e', 11: '#f2c14e', 8: '#8d929b', 7: '#8d929b' };
  var scr = $('screen'), ROWS = 20;
  function drawScreen(k) {
    scr.textContent = '';
    var rows = window.VRS[k].slice(0, ROWS);
    for (var i = 0; i < ROWS; i++) {
      var line = document.createElement('div'); line.className = 'r';
      (rows[i] || []).forEach(function (c) { var s = document.createElement(c.b ? 'b' : 'span'); s.textContent = c.t; if (FG[c.fg]) s.style.color = FG[c.fg]; line.appendChild(s); });
      scr.appendChild(line);
    }
  }
  var cur = 'hot'; drawScreen(cur);
  setInterval(function () { cur = cur === 'hot' ? 'clear' : 'hot'; drawScreen(cur); }, 4800);

  /* 2. The chart, drawn up to time T. */
  var WORST = { d: -1 };
  D.off.agents.forEach(function (ag, i) { ag.turns.forEach(function (tn) { if (tn.to - tn.from > WORST.d) WORST = { i: i, from: tn.from, to: tn.to, d: tn.to - tn.from }; }); });
  function path(cpu, T) {
    var d = '';
    for (var t = 0; t <= Math.min(T, cpu.length - 1); t++) d += (t ? 'L' : 'M') + sx(t).toFixed(1) + ' ' + sy(cpu[t]).toFixed(1);
    return d;
  }
  function overPaths(cpu, T) {
    var out = '', open = false;
    for (var t = 0; t <= Math.min(T, cpu.length - 1); t++) {
      if (cpu[t] >= D.high) { out += (open ? 'L' : 'M') + sx(t).toFixed(1) + ' ' + sy(cpu[t]).toFixed(1); open = true; } else open = false;
    }
    return out;
  }
  // Up to 1100 px wide, every chart font grows so its smallest label shows at 11 px, and the label column widens to fit.
  var narrow = matchMedia('(max-width: 1100px)'), LONGEST = 0;
  D.off.runs.concat(D.on.runs, D.off.agents).forEach(function (r) { LONGEST = Math.max(LONGEST, r.name.length); });
  function draw(svg, mode, T, focus) {
    svg.last = [mode, T, focus];
    var r = svg.getBoundingClientRect(), k = Z.chartFactor(r.width, r.height, narrow.matches);
    var fs = function (n) { return Math.ceil(n * k * 100) / 100; };
    X0 = k > 1 ? Math.max(140, Math.ceil(LONGEST * .6 * fs(12)) + 16) : 140;
    // Larger notes cross the curves on a narrow chart: a white edge keeps them readable.
    var halo = k > 1 ? 'stroke="#fff" stroke-width="4" paint-order="stroke" ' : '';
    var S = D[mode], h = [];
    h.push('<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="3" height="6" fill="#e5372e"/></pattern></defs>');
    // axes and marks
    for (var g = 0; g <= D.end; g += 60) {
      h.push('<line x1="' + sx(g) + '" x2="' + sx(g) + '" y1="20" y2="' + GY + '" stroke="#efefec"/>');
      h.push('<text x="' + sx(g) + '" y="572" font-size="' + fs(12) + '" fill="#6b6b6b" text-anchor="' + (g === D.end ? 'end' : g === 0 ? 'start' : 'middle') + '">' + mmss(g) + '</text>');
    }
    h.push('<text x="' + (X0 - 12) + '" y="' + (sy(50) + 4) + '" font-size="' + fs(13) + '" fill="#0d0d0d" text-anchor="end">CPU</text>');
    h.push('<line x1="' + X0 + '" x2="' + X1 + '" y1="' + sy(100) + '" y2="' + sy(100) + '" stroke="#e4e4e1"/>');
    h.push('<line x1="' + X0 + '" x2="' + X1 + '" y1="' + CY0 + '" y2="' + CY0 + '" stroke="#0d0d0d"/>');
    h.push('<line x1="' + X0 + '" x2="' + X1 + '" y1="' + sy(D.high) + '" y2="' + sy(D.high) + '" stroke="#e5372e" stroke-width="1.2"/>');
    h.push('<text x="' + (X1 - 4) + '" y="' + (sy(D.high) - 6) + '" font-size="' + fs(11) + '" fill="#d42e26" text-anchor="end">high mark ' + D.high + '%</text>');
    h.push('<line x1="' + X0 + '" x2="' + X1 + '" y1="' + sy(D.low) + '" y2="' + sy(D.low) + '" stroke="#6b6b6b" stroke-dasharray="4 4"/>');
    h.push('<text x="' + (X1 - 4) + '" y="' + (sy(D.low) + 3 + fs(11)) + '" font-size="' + fs(11) + '" fill="#6b6b6b" text-anchor="end">low mark ' + D.low + '%</text>');
    // the curve without Virama stays as a ghost once Virama is on
    if (mode === 'on') {
      // Between the two curves: where Virama holds work back (green), and where that work runs later, in quiet time (grey).
      var upTo = Math.min(T, S.cpu.length - 1), held = '', later = '';
      for (var t = 0; t < upTo; t++) {
        var a = D.off.cpu[t], b = S.cpu[t], a2 = D.off.cpu[t + 1], b2 = S.cpu[t + 1];
        var quad = 'M' + sx(t) + ' ' + sy(a) + 'L' + sx(t + 1) + ' ' + sy(a2) + 'L' + sx(t + 1) + ' ' + sy(b2) + 'L' + sx(t) + ' ' + sy(b) + 'Z';
        if (a > b) held += quad; else if (b > a) later += quad;
      }
      h.push('<path d="' + held + '" fill="rgba(29,138,69,.28)"/>');
      h.push('<path d="' + later + '" fill="rgba(13,13,13,.10)"/>');
      h.push('<path d="' + path(D.off.cpu, D.end) + '" fill="none" stroke="#e5372e" stroke-opacity=".55" stroke-width="2" stroke-dasharray="5 4"/>');
      h.push('<text x="' + sx(176) + '" y="' + (sy(100) - 7) + '" font-size="' + fs(12) + '" fill="#d42e26" ' + halo + 'text-anchor="end">without Virama</text>');
      if (T > 150) h.push('<text x="' + sx(150) + '" y="' + sy(84) + '" font-size="' + fs(14) + '" font-weight="700" fill="#18803f" ' + halo + 'text-anchor="middle">held back</text>');
      if (T > 260) h.push('<text x="' + sx(268) + '" y="' + sy(30) + '" font-size="' + fs(12) + '" fill="#444" ' + halo + 'text-anchor="middle">bulk work runs later, in quiet time</text>');
    }
    var d = path(S.cpu, T);
    if (mode === 'off') h.push('<path d="' + d + 'L' + sx(Math.min(T, S.cpu.length - 1)) + ' ' + CY0 + 'L' + X0 + ' ' + CY0 + 'Z" fill="rgba(13,13,13,.05)"/>');
    h.push('<path d="' + d + '" fill="none" stroke="#0d0d0d" stroke-width="2.2" stroke-linejoin="round"/>');
    h.push('<path d="' + overPaths(S.cpu, T) + '" fill="none" stroke="#e5372e" stroke-width="3.2" stroke-linejoin="round"/>');
    // step-in marker
    var lowerAt = null;
    if (mode === 'on') D.feed.forEach(function (f) { if (lowerAt === null && /step 3/.test(f.tag + f.text)) lowerAt = f.t; });
    if (lowerAt !== null && T >= lowerAt) {
      // At the top, beside the notes there; with larger fonts it would cover them, so it sits at the foot of the CPU area.
      var by = k > 1 ? CY0 - fs(12) - 14 : 8;
      h.push('<line x1="' + sx(lowerAt) + '" x2="' + sx(lowerAt) + '" y1="14" y2="' + GY + '" stroke="#1d8a45" stroke-width="1.4" stroke-dasharray="3 3"/>');
      h.push('<rect x="' + (sx(lowerAt) + 6) + '" y="' + by + '" width="' + (Math.ceil(15 * .6 * fs(12)) + 20) + '" height="' + (fs(12) + 8) + '" fill="#18803f"/><text x="' + (sx(lowerAt) + 14) + '" y="' + (by + fs(12) + 2) + '" font-size="' + fs(12) + '" fill="#fff">Virama steps in</text>');
    }
    // lanes
    var slowAt = D.facts.turn * 1.25;
    S.agents.forEach(function (ag, i) {
      var y = AG0 + AGG * i;
      h.push('<text x="' + (X0 - 12) + '" y="' + (y + 9 + (fs(12) - 12) * .35) + '" font-size="' + fs(12) + '" fill="#1f5eff" text-anchor="end">' + esc(ag.name) + '</text>');
      var prev = i * 3;
      ag.turns.concat([{ from: null }]).forEach(function (tn) {
        var from = tn.from === null ? prev : tn.from, to = tn.from === null ? D.end : tn.to;
        if (from > T) return;
        if (tn.from !== null) prev = tn.to;
        var end = Math.min(to, T), slow = to - from > slowAt && tn.from !== null || (tn.from === null && T - from > slowAt);
        var x = sx(from) + 1, w = Math.max(0, sx(end) - sx(from) - 2);
        h.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="12" fill="' + (slow ? '#e5372e' : '#1f5eff') + '" opacity="' + (slow ? .9 : .85) + '"/>');
      });
    });
    // The slowest turn, marked the moment it ends: the Mac is still over the high mark then.
    if (mode === 'off' && T >= WORST.to) {
      var said = 'this turn takes ' + D.facts.off.worst + ' s, not ' + D.facts.turn + ' s', bw = Math.round(said.length * .6 * fs(13)) + 20, e = (fs(13) - 13) / 2;
      var wy = AG0 + AGG * WORST.i, wx = Math.min(sx(WORST.to) + 10, X1 - bw - 4);
      h.push('<rect x="' + (sx(WORST.from) - 1) + '" y="' + (wy - 3) + '" width="' + (sx(WORST.to) - sx(WORST.from) + 2) + '" height="18" fill="none" stroke="#e5372e" stroke-width="1.6"/>');
      h.push('<rect x="' + wx + '" y="' + (wy - 6 - e) + '" width="' + bw + '" height="' + (24 + 2 * e) + '" fill="#d42e26"/>');
      h.push('<text x="' + (wx + 10) + '" y="' + (wy + 10 + e) + '" font-size="' + fs(13) + '" font-weight="700" fill="#fff">' + said + '</text>');
    }
    S.runs.forEach(function (r, i) {
      var yy = LANE0 + LANEG * i, op = 1;
      var started = r.segs.length && r.segs[0].from <= T;
      h.push('<text x="' + (X0 - 12) + '" y="' + (yy + 8 + (fs(12) - 12) * .35) + '" font-size="' + fs(12) + '" fill="' + (started ? '#0d0d0d' : '#6b6b6b') + '" text-anchor="end" opacity="' + op + '">' + esc(r.name) + '</text>');
      r.segs.forEach(function (s) {
        if (s.from > T) return;
        var x = sx(s.from), w = sx(Math.min(s.to, T)) - x;
        if (s.kind === 'run') h.push('<rect x="' + x + '" y="' + yy + '" width="' + w + '" height="10" fill="#0d0d0d" opacity="' + op + '"/>');
        else if (s.kind === 'low') h.push('<rect x="' + x + '" y="' + (yy + 2) + '" width="' + w + '" height="6" fill="#9a9a96" opacity="' + op + '"/>');
        else h.push('<rect x="' + (x + .5) + '" y="' + (yy + .5) + '" width="' + Math.max(0, w - 1) + '" height="9" fill="none" stroke="#c27c00" stroke-dasharray="3 2" opacity="' + op + '"/>');
      });
    });
    // legend
    var ly = GY + 26, L = [['#1f5eff', 'agent turn'], ['#e5372e', 'slow turn'], ['#0d0d0d', 'run'], ['#9a9a96', 'lowered'], [null, 'paused']], lx = X0, g2 = [];
    L.forEach(function (l) {
      g2.push(l[0] ? '<rect x="' + lx + '" y="' + (ly - 8) + '" width="16" height="8" fill="' + l[0] + '"/>' : '<rect x="' + lx + '" y="' + (ly - 8) + '" width="16" height="8" fill="none" stroke="#c27c00" stroke-dasharray="3 2"/>');
      g2.push('<text x="' + (lx + 22) + '" y="' + ly + '">' + l[1] + '</text>'); lx += 22 + l[1].length * 7.2 * fs(11) / 11 + 26;
    });
    h.push('<g font-size="' + fs(11) + '" fill="#6b6b6b">' + g2.join('') + '</g>');
    // playhead
    if (T < D.end) h.push('<line x1="' + sx(T) + '" x2="' + sx(T) + '" y1="14" y2="' + GY + '" stroke="#0d0d0d" stroke-width="1"/><text x="' + (sx(T) + 6) + '" y="' + (sy(S.cpu[Math.min(T, S.cpu.length - 1)]) - 8) + '" font-size="' + fs(13) + '" font-weight="700" fill="#0d0d0d">' + S.cpu[Math.min(T, S.cpu.length - 1)] + '%</text>');
    svg.innerHTML = h.join('');
  }


  /* 3. The beats. Each plays when it comes into view. */
  [].forEach.call(document.querySelectorAll('.beat .head, .plot, .turns, .lanes, .chain, .score'), function (el) {
    el.classList.add('rv'); seen(el, function (on) { if (on) el.classList.add('in'); }, .15);
  });
  function beatChart(sec, svg, mode, a, b, ms, focus, extra) {
    var anim = null;
    if ('ResizeObserver' in window) new ResizeObserver(function () { if (svg.last) draw(svg, svg.last[0], svg.last[1], svg.last[2]); }).observe(svg);
    draw(svg, mode, reduce ? b : a, focus);
    if (extra) extra(reduce ? b : a);
    if (reduce) return;
    seen(sec, function (on) {
      if (anim) anim.stop = true;
      if (!on) return;
      anim = tween(ms, function (k) { var T = Math.round(a + (b - a) * k); draw(svg, mode, T, focus && k === 1); if (extra) extra(T); });
    }, .45);
  }
  beatChart($('b1'), $('c1'), 'off', 0, 220, 5200, true);

  // Beat 3: one turn, then the same turn in the pile-up, at a tenth of real time.
  var F = D.facts;
  var tFast = $('tFast'), tSlow = $('tSlow'), vFast = $('vFast'), vSlow = $('vSlow');
  vFast.textContent = F.turn + ' s'; vSlow.textContent = F.off.worst + ' s'; $('slowN').textContent = F.off.slow + ' s';
  function turns() {
    tween(F.off.worst * 100, function (k) {
      var t = k * F.off.worst;
      tFast.style.width = (Math.min(t, F.turn) / F.off.worst * 100) + '%';
      tSlow.style.width = (k * 100) + '%';
      vFast.textContent = Math.round(Math.min(t, F.turn)) + ' s'; vSlow.textContent = Math.round(t) + ' s';
    });
  }
  var counted3 = false;
  if (reduce) { tFast.style.width = (F.turn / F.off.worst * 100) + '%'; tSlow.style.width = '100%'; }
  else seen($('b3'), function (on) { if (on && !counted3) { counted3 = true; turns(); } }, .4);

  // Beat 4: the chart with Virama on, and Virama's own lines in its own window.
  var feed = $('feed');
  var feedRows = D.feed.map(function (f, i) {
    var r = document.createElement('div'); r.className = 'r';
    var corner = i === 0 ? '┌' : i === D.feed.length - 1 ? '└' : '│';
    r.innerHTML = '<span class="c-gray">' + corner + '</span> <span class="t">' + esc(f.time) + '</span>  <span class="c-' + f.color + '">' + esc(f.icon) + ' ' + (f.tag ? '<b>' + esc(f.tag.padEnd(5)) + '</b> ' : '') + '</span>' + esc(f.text.trim());
    feed.appendChild(r); return r;
  });
  beatChart($('b4'), $('c4'), 'on', 46, D.end, 7000, false, function (T) { feedRows.forEach(function (r, i) { r.classList.toggle('on', D.feed[i].t <= T); }); });

  // The score, under the chart.
  $('score').innerHTML = '<p class="h"></p><p class="h" style="text-align:right">off</p><p class="h" style="text-align:right">on</p>' +
    row('Agent turns in 3:40', F.off.turns, F.on.turns) +
    row('Agent time in slow turns', F.off.slow + ' s', F.on.slow + ' s') +
    row('Over the high mark', F.off.over + ' s', F.on.over + ' s') +
    '<dt>Runs lost</dt><dd class="even">0</dd><dd class="even">0</dd>' +
    '<dt>Bulk work done</dt><dd class="even">' + mmss(F.off.finish) + '</dd><dd class="even">' + mmss(F.on.finish) + '</dd>';
  function row(a, b, c) { return '<dt>' + a + '</dt><dd class="off">' + b + '</dd><dd class="on">' + c + '</dd>'; }

  /* 4. What it does to each process: a tree of checks, lit in turn. */
  var steps = [].slice.call(document.querySelectorAll('.vtree li, .vtree .tstep')), T4 = [];
  if (reduce) steps.forEach(function (n) { n.classList.add('lit'); });
  else seen($('who'), function (on) {
    T4.forEach(clearTimeout); T4 = [];
    steps.forEach(function (n, k) { if (!on) n.classList.remove('lit'); else T4.push(setTimeout(function () { n.classList.add('lit'); }, 300 + k * 420)); });
  }, .3);

  /* 5. The numbers: Footfall's file when there is one, its floors until then. */
  var REPO = 'oficiallyAkshay/virama';
  fetch('https://raw.githubusercontent.com/' + REPO + '/footfall/footfall.numbers.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
    if (!j || !j.metrics) return;
    Object.keys(j.metrics).forEach(function (k) {
      var m = j.metrics[k]; if (!m || typeof m.display !== 'string') return;
      [].forEach.call(document.querySelectorAll('[data-ff="' + k + '"]'), function (e) { e.textContent = m.display; });
    });
    tight();
  }).catch(function () {});
  function tight() { [].forEach.call(document.querySelectorAll('[data-ff]'), function (e) { e.textContent = e.textContent.replace(/^<\s*/, '<\u2009'); }); }
  tight();
})();
