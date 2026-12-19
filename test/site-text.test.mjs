// The landing page's terminal picture and story charts are scaled pictures. The text a reader sees there is its font
// size times the scale; at 390 and 768 px wide it must be 11 px or more. This reads the stylesheet and the chart code,
// lays out the two widths, and computes the smallest visible text with site/sizes.js, the rules the page draws with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const site = new URL('../site/', import.meta.url);
const css = fs.readFileSync(new URL('style.css', site), 'utf8');
const js = fs.readFileSync(new URL('site.js', site), 'utf8');
const html = fs.readFileSync(new URL('index.html', site), 'utf8');
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('sizes.js', site), 'utf8'), ctx);
const Z = ctx.window.VSIZE;

// The rule block for a selector: the top-level one, or the one inside the max-width media query.
function rule(sel, media) {
  let src = css;
  if (media) {
    const at = css.indexOf(`@media (max-width: ${media}px) {`);
    assert.ok(at >= 0, `no media query for ${media}px`);
    src = css.slice(at, css.indexOf('\n}\n', at));
  }
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|[\\n,}]\\s*)${esc}\\s*\\{([^}]*)\\}`).exec(src);
  return m ? m[1] : '';
}
const px = (block, prop) => { const m = new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+)`).exec(block); return m ? m[1].trim() : null; };
const narrow = (w) => w <= 760;

// The hero column: the page width less the section's side padding (one column up to 1100 px).
function heroWidth(w) {
  const pad = narrow(w) ? 20 : 40;
  assert.ok(narrow(w) ? /\.hero, \.beat, \.wall, footer \{ padding-left: 20px; padding-right: 20px;/.test(css) : /\.hero \{[^}]*padding: 108px 40px 56px/.test(css));
  return w - 2 * pad;
}
// The chart's drawn width: the beat less its padding, the figure's 16 px padding and 1 px border; 820 px on a phone.
function chartBox(w) {
  if (narrow(w)) return { width: parseFloat(px(rule('.plot svg', 760), 'width')), height: 820 * 580 / 1000 };
  assert.match(rule('.plot'), /padding: 14px 16px 10px/);
  const width = w - 2 * 40 - 2 * 16 - 2;
  return { width, height: width * 580 / 1000 };
}

test('the terminal picture draws at the size sizes.js assumes', () => {
  assert.match(rule('.frame'), /width: 720px/);
  assert.match(px(rule('.screen'), 'font'), /^11\.6px\//);
  assert.match(rule('.fit.crop .screen'), /font-size: 11px/);
  assert.match(rule('.fit.crop .screen'), /overflow-x: auto/);
  assert.match(js, /Z\.heroFit\(fit\.clientWidth\)/);
  assert.ok(html.indexOf('sizes.js') > 0 && html.indexOf('sizes.js') < html.indexOf('site.js'), 'sizes.js loads before site.js');
});

test('every chart font goes through the growth factor, and the smallest is 11 units', () => {
  assert.doesNotMatch(js, /font-size="\d/, 'a chart font set as a fixed number skips the growth factor');
  const sizes = [...js.matchAll(/fs\((\d+(?:\.\d+)?)\)/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 10);
  assert.equal(Math.min(...sizes), 11);
  assert.match(js, /Z\.chartFactor\(r\.width, r\.height, narrow\.matches\)/);
  assert.match(js, /matchMedia\('\(max-width: 1100px\)'\)/);
});

for (const w of [390, 768]) {
  test(`at ${w} px the smallest visible text in the terminal picture and the charts is 11 px or more`, () => {
    const hero = Z.heroFit(heroWidth(w));
    assert.ok(hero.text >= 11, `terminal text ${hero.text.toFixed(2)} px`);
    if (!hero.crop) assert.ok(12 * hero.scale >= 11, 'the window title');
    const box = chartBox(w), s = Math.min(box.width / 1000, box.height / 580);
    const k = Z.chartFactor(box.width, box.height, true);
    const smallest = Math.ceil(11 * k * 100) / 100 * s;
    assert.ok(smallest >= 11 - 1e-9, `chart label ${smallest.toFixed(2)} px`);
  });
}

test('the wide layout keeps its sizes', () => {
  assert.equal(Z.chartFactor(1166, 520, false), 1);
  assert.deepEqual({ ...Z.heroFit(560) }, { scale: 1, crop: true, text: 11 });
  assert.equal(Z.heroFit(720).crop, false);
  assert.equal(Z.heroFit(720).scale, 1);
});
