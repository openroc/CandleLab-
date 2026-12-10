'use strict';
/**
 * chart-drag.test.js — interaction tests for the canvas chart.
 *
 * chart.js is browser-only, so the DOM surface it touches (canvas 2d context,
 * listeners, ResizeObserver, rAF) is stubbed here. Rendering is never
 * scheduled (requestAnimationFrame is a no-op), which keeps the test focused
 * on the drag math in price space.
 *
 * The bug this guards against: dragging a prediction up/down moved the
 * pattern the opposite way, because the price delta was computed with an
 * inverted sign (canvas y grows downward, price grows upward).
 */
const test = require('node:test');
const assert = require('node:assert');

/* ---------------- DOM stub ---------------- */

const windowListeners = {};

globalThis.window = globalThis;
globalThis.addEventListener = (type, fn) => {
  (windowListeners[type] || (windowListeners[type] = [])).push(fn);
};
globalThis.removeEventListener = () => {};
// Never fire the frame callback: the tests assert on geometry, not pixels.
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

require('../public/js/chart.js');
const CandleChart = globalThis.CandleChart;
const engine = require('../public/js/engine.js');

const W = 800;
const H = 500;

function makeCanvas() {
  const listeners = {};
  const ctx = new Proxy({}, { get: () => () => {} });
  return {
    clientWidth: W,
    clientHeight: H,
    width: W,
    height: H,
    getContext: () => ctx,
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: W, bottom: H, width: W, height: H }),
    addEventListener: (type, fn) => {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    listeners,
    parentElement: null,
  };
}

function fire(target, type, evt) {
  const fns = target.listeners ? target.listeners[type] : windowListeners[type];
  for (const fn of fns || []) fn(evt);
}

function series(n = 120, start = 100, step = 0.5) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = start + i * step;
    out.push({ t: 1700000000000 + i * 3600000, o: c - step / 2, h: c + 0.3, l: c - 0.3, c, v: 1000 + i });
  }
  return out;
}

/**
 * Build a chart with one prediction dropped in the middle of a rising series.
 * `unit` is forced so the pattern is big enough to grab handle-wise.
 */
function setup(patternId) {
  const canvas = makeCanvas();
  const chart = new CandleChart(canvas, {});
  chart.setCandles(series());
  chart.unit = 20;

  const tpl = engine.PATTERN_BY_ID.get(patternId);
  const pred = {
    id: 'p1',
    patternId,
    index: 60,
    price: 130,
    direction: 'bull',
    bodyScale: 1,
    wickScale: 1,
    sizeScale: 1,
    templateBars: JSON.parse(JSON.stringify(tpl.bars)),
  };
  chart.setPredictions([pred]);
  return { chart, canvas, pred };
}

/** Press at (x, y) and drag by (dx, dy) canvas pixels, then release. */
function drag(chart, canvas, x, y, dx, dy) {
  fire(canvas, 'mousedown', { clientX: x, clientY: y, preventDefault() {} });
  fire(globalThis, 'mousemove', { clientX: x + dx, clientY: y + dy });
  fire(globalThis, 'mouseup', { clientX: x + dx, clientY: y + dy });
}

function bodyCenterY(chart, pred, bar = 0) {
  const geo = chart.predictionGeometry(pred);
  const b = geo.bars[bar];
  return (chart.priceToY(b.bodyTop) + chart.priceToY(b.bodyBottom)) / 2;
}

/* ---------------- tests ---------------- */

test('dragging a prediction down lowers its price (direction follows the mouse)', () => {
  const { chart, canvas, pred } = setup('hammer');
  const x = chart.indexToX(pred.index);
  const y = bodyCenterY(chart, pred);
  const price0 = pred.price;

  drag(chart, canvas, x, y, 0, 30);

  assert.ok(pred.price < price0, `mouse down must lower the price, got ${pred.price} vs ${price0}`);

  // The pattern must also travel down the screen, not up.
  const geo = chart.predictionGeometry(pred);
  const yNow = chart.priceToY(geo.bars[0].bodyTop);
  const yBefore = chart.priceToY(price0 + (geo.bars[0].bodyTop - price0));
  assert.ok(yNow > yBefore - 1, 'the pattern must move down together with the cursor');
});

test('dragging a prediction up raises its price', () => {
  const { chart, canvas, pred } = setup('hammer');
  const x = chart.indexToX(pred.index);
  const y = bodyCenterY(chart, pred);
  const price0 = pred.price;

  drag(chart, canvas, x, y, 0, -30);

  assert.ok(pred.price > price0, `mouse up must raise the price, got ${pred.price} vs ${price0}`);
});

test('the body top handle follows the cursor and keeps the bottom edge fixed', () => {
  const { chart, canvas, pred } = setup('hammer');
  const geo0 = chart.predictionGeometry(pred);
  const x = chart.indexToX(pred.index);
  const y = chart.priceToY(geo0.bars[0].bodyTop);

  drag(chart, canvas, x, y, 0, 20);

  const geo1 = chart.predictionGeometry(pred);
  const b0 = geo0.bars[0];
  const b1 = geo1.bars[0];
  assert.ok(b1.bodyTop < b0.bodyTop, 'the body top must follow the cursor down');
  assert.ok(Math.abs(b1.bodyBottom - b0.bodyBottom) < 1e-6, 'the body bottom must stay put');

  // The edge must land on the cursor price.
  const expected = chart.yToPrice(y + 20);
  const tol = (chart.priceRange().hi - chart.priceRange().lo) * 0.01;
  assert.ok(Math.abs(b1.bodyTop - expected) < tol, 'the body top must sit under the cursor');
});

test('the body bottom handle follows the cursor and keeps the top edge fixed', () => {
  const { chart, canvas, pred } = setup('hammer');
  const geo0 = chart.predictionGeometry(pred);
  const x = chart.indexToX(pred.index);
  const y = chart.priceToY(geo0.bars[0].bodyBottom);

  drag(chart, canvas, x, y, 0, -20);

  const geo1 = chart.predictionGeometry(pred);
  const b0 = geo0.bars[0];
  const b1 = geo1.bars[0];
  assert.ok(b1.bodyBottom > b0.bodyBottom, 'the body bottom must follow the cursor up');
  assert.ok(Math.abs(b1.bodyTop - b0.bodyTop) < 1e-6, 'the body top must stay put');
});

test('dragging the top wick up lengthens it instead of collapsing it', () => {
  const { chart, canvas, pred } = setup('inverted_hammer');
  const geo0 = chart.predictionGeometry(pred);
  const x = chart.indexToX(pred.index);
  const y = chart.priceToY(geo0.bars[0].wickTop);
  const len0 = geo0.bars[0].wickTop - geo0.bars[0].bodyTop;

  drag(chart, canvas, x, y, 0, -20);

  const geo1 = chart.predictionGeometry(pred);
  const b1 = geo1.bars[0];
  const len1 = b1.wickTop - b1.bodyTop;
  assert.ok(len1 > len0, `the upper wick must grow, got ${len1} vs ${len0}`);
  assert.ok(pred.wickScale > 1, `wickScale must grow, got ${pred.wickScale}`);
});

test('dragging the bottom wick down lengthens it instead of collapsing it', () => {
  const { chart, canvas, pred } = setup('hammer');
  const geo0 = chart.predictionGeometry(pred);
  const x = chart.indexToX(pred.index);
  const y = chart.priceToY(geo0.bars[0].wickBottom);
  const len0 = geo0.bars[0].bodyBottom - geo0.bars[0].wickBottom;

  drag(chart, canvas, x, y, 0, 20);

  const geo1 = chart.predictionGeometry(pred);
  const b1 = geo1.bars[0];
  const len1 = b1.bodyBottom - b1.wickBottom;
  assert.ok(len1 > len0, `the lower wick must grow, got ${len1} vs ${len0}`);
  assert.ok(pred.wickScale > 1, `wickScale must grow, got ${pred.wickScale}`);
});

test('the price scale stays put while dragging and the edge tracks the cursor exactly', () => {
  const { chart, canvas, pred } = setup('hammer');
  const x = chart.indexToX(pred.index);
  const geo0 = chart.predictionGeometry(pred);
  const y = chart.priceToY(geo0.bars[0].bodyTop);

  fire(canvas, 'mousedown', { clientX: x, clientY: y, preventDefault() {} });
  const range = chart.priceRange();
  const cursorY = y + 10;
  const expected = chart.yToPrice(cursorY);      // cursor price on the frozen scale

  fire(globalThis, 'mousemove', { clientX: x, clientY: cursorY });

  const geo1 = chart.predictionGeometry(pred);
  assert.ok(
    Math.abs(geo1.bars[0].bodyTop - expected) < 1e-6,
    `the grabbed edge must sit exactly on the cursor price (${geo1.bars[0].bodyTop} vs ${expected})`,
  );
  assert.deepEqual(chart.priceRange(), range, 'the price scale must not move during a drag');

  fire(globalThis, 'mouseup', { clientX: x, clientY: cursorY });
});

test('adding a prediction does not rescale the price axis', () => {
  const { chart, pred } = setup('hammer');
  const before = chart.priceRange();
  const far = Object.assign({}, pred, { price: pred.price * 3 });
  chart.setPredictions([far]);
  assert.deepEqual(chart.priceRange(), before, 'the scale is candle-derived and must ignore predictions');
});

test('a multi-bar pattern cannot be dragged past the end of the series', () => {
  const { chart, canvas, pred } = setup('morning_star');
  const x = chart.indexToX(pred.index);
  const y = bodyCenterY(chart, pred, 0);

  drag(chart, canvas, x, y, 600, 0);

  const span = pred.templateBars.length;
  assert.equal(pred.index, chart.candles.length - span, 'the pattern must stop at the last candle');
  assert.ok(pred.index + span <= chart.candles.length, 'every bar must stay inside the series');
});

test('the crosshair hover is dropped when the pointer leaves the canvas', () => {
  const { chart } = setup('hammer');

  fire(globalThis, 'mousemove', { clientX: 200, clientY: 120 });
  assert.ok(chart.hover, 'hover must be tracked while the pointer is over the canvas');

  // The canvas stub spans 0..W horizontally; anything beyond its right edge
  // is outside, so the crosshair state must be dropped instead of lingering.
  fire(globalThis, 'mousemove', { clientX: W + 50, clientY: 120 });
  assert.equal(chart.hover, null, 'hover must be cleared once the pointer leaves the canvas');
});
