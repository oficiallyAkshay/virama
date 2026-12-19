// How big the two scaled pictures draw their text. The text a reader sees is its font size times the picture's
// scale, and it is never under 11 px. site.js draws with these; test/site-text.test.mjs checks them at 390 and 768.
(function (root) {
  'use strict';
  var MIN = 11;
  // The terminal picture: a 720 px window with 11.6 px text, scaled to its column. When the scale would take the
  // text under 11 px, it is not scaled: it shows at full size with 11 px text, cut at the right, and scrolls sideways.
  function heroFit(width) {
    var s = width / 720;
    return s * 11.6 >= MIN ? { scale: s, crop: false, text: 11.6 * s } : { scale: 1, crop: true, text: MIN };
  }
  // A story chart: drawn in 1000 x 580 units, its smallest label 11 units. Every font grows by this factor so that
  // label shows at 11 px. Only up to 1100 px wide: the wide layout keeps its sizes.
  function chartFactor(width, height, narrow) {
    var s = Math.min(width / 1000, height / 580);
    return narrow && s > 0 && s < 1 ? 1 / s : 1;
  }
  root.VSIZE = { MIN: MIN, heroFit: heroFit, chartFactor: chartFactor };
})(window);
