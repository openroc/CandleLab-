'use strict';
/**
 * engine.test.js — unit tests for the shared pattern/probability engine.
 * Run with: npm test  (node --test)
 */
const test = require('node:test');
const assert = require('node:assert');
const engine = require('../public/js/engine.js');

function series(closes, spread = 0.002) {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    const high = Math.max(o, c) * (1 + spread);
    const low = Math.min(o, c) * (1 - spread);
    return { t: 1700000000000 + i * 3600000, o, h: high, l: low, c, v: 1000 + i };
  });
}

test('pattern catalog is well formed', () => {
  assert.ok(engine.PATTERNS.length >= 15);
  const ids = new Set();
  for (const p of engine.PATTERNS) {
    assert.ok(!ids.has(p.id), `duplicate pattern id ${p.id}`);
    ids.add(p.id);
    assert.ok(p.bars.length === 1 || p.bars.length === 3, `${p.id}: unexpected bar count`);
    for (const b of p.bars) {
      assert.ok(b.bodyTop >= 0 && b.bodyBottom <= 1, `${p.id}: body out of range`);
      assert.ok(b.bodyTop <= b.bodyBottom, `${p.id}: bodyTop must be <= bodyBottom`);
      assert.ok(b.wickTop <= b.bodyTop, `${p.id}: wickTop must be <= bodyTop`);
      assert.ok(b.wickBottom >= b.bodyBottom, `${p.id}: wickBottom must be >= bodyBottom`);
    }
  }
});

test('detects a doji', () => {
  const candles = series([100, 101, 100.5]);
  candles[2].o = 100.5;
  candles[2].c = 100.5001;
  candles[2].h = 101;
  candles[2].l = 100;
  const found = engine.detectPatterns(candles);
  assert.ok(found.some((d) => d.id === 'doji'));
});

test('detects bullish engulfing', () => {
  const candles = series([100, 100, 100]);
  candles[1].o = 101; candles[1].c = 99; candles[1].h = 101.2; candles[1].l = 98.8;
  candles[2].o = 98.9; candles[2].c = 101.1; candles[2].h = 101.3; candles[2].l = 98.7;
  const found = engine.detectPatterns(candles);
  assert.ok(found.some((d) => d.id === 'bullish_engulfing'));
});

test('probabilities always sum to 100', () => {
  const candles = series(Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 3) * 5 + i * 0.1));
  const res = engine.computeProbabilities(candles, []);
  assert.ok(Math.abs(res.up + res.down + res.flat - 100) < 0.001);
  assert.ok(res.up >= 0 && res.down >= 0 && res.flat >= 0);
});

test('a bullish prediction raises the UP probability', () => {
  const candles = series(Array.from({ length: 60 }, (_, i) => 100 + Math.cos(i / 4) * 3));
  const base = engine.computeProbabilities(candles, []);
  const hammer = engine.PATTERN_BY_ID.get('hammer');
  const bull = engine.computeProbabilities(candles, [{
    id: 'x', patternId: 'hammer', direction: 'bull', price: 95,
    bars: hammer.bars,
  }]);
  assert.ok(bull.up > base.up, `expected UP to increase (${bull.up} vs ${base.up})`);
  assert.ok(bull.down < base.down);
});

test('a bearish prediction lowers the UP probability', () => {
  const candles = series(Array.from({ length: 60 }, (_, i) => 100 + Math.cos(i / 4) * 3));
  const base = engine.computeProbabilities(candles, []);
  const star = engine.PATTERN_BY_ID.get('shooting_star');
  const bear = engine.computeProbabilities(candles, [{
    id: 'y', patternId: 'shooting_star', direction: 'bear', price: 105,
    bars: star.bars,
  }]);
  assert.ok(bear.down > base.down);
  assert.ok(bear.up < base.up);
});

test('engine tolerates short or missing series', () => {
  const res = engine.computeProbabilities([], []);
  assert.ok(Math.abs(res.up + res.down + res.flat - 100) < 0.001);
});

test('detection runs over a long noisy series without throwing', () => {
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  let price = 100;
  const closes = [];
  for (let i = 0; i < 260; i++) {
    price *= 1 + (rnd() - 0.5) * 0.03;
    closes.push(price);
  }
  const candles = series(closes);
  const found = engine.detectPatterns(candles);
  assert.ok(Array.isArray(found));
  for (const d of found) {
    assert.ok(typeof d.id === 'string');
    assert.ok(d.index >= 0 && d.index < candles.length);
  }
});

test('effectiveBars applies the user scale settings', () => {
  const tpl = engine.PATTERN_BY_ID.get('hammer');
  const base = tpl.bars[0];
  const pred = {
    patternId: 'hammer',
    bodyScale: 2,
    wickScale: 0.5,
    templateBars: JSON.parse(JSON.stringify(tpl.bars)),
  };
  const bars = engine.effectiveBars(pred);
  assert.equal(bars.length, 1);
  const mid = (base.bodyTop + base.bodyBottom) / 2;
  const half = Math.abs(base.bodyBottom - base.bodyTop) / 2 * 2;
  assert.ok(Math.abs(bars[0].bodyTop - (mid + half)) < 1e-12);
  assert.ok(Math.abs(bars[0].bodyBottom - (mid - half)) < 1e-12);
  const upper = Math.max(0, base.bodyTop - base.wickTop) * 0.5;
  assert.ok(Math.abs(bars[0].wickTop - (bars[0].bodyTop - upper)) < 1e-12);
});

test('buildPayload prices every prediction through the resolver', () => {
  const tpl = engine.PATTERN_BY_ID.get('hammer');
  const pred = {
    id: 'x', patternId: 'hammer', direction: 'bull', price: 12345,
    bodyScale: 1, wickScale: 1,
    templateBars: JSON.parse(JSON.stringify(tpl.bars)),
  };
  const payload = engine.buildPayload([pred], () => 999);
  assert.equal(payload.length, 1);
  assert.equal(payload[0].price, 999, 'the resolved (drawn) price must win over the raw anchor');
  assert.deepEqual(payload[0].bars, engine.effectiveBars(pred));
});

test('the browser payload and the server payload describe the same prediction', () => {
  // Regression guard: the probability panel and the "server check" button used
  // to disagree, because one of them priced the prediction by its raw anchor
  // and the other by the price the prediction is actually drawn at.
  const candles = series(Array.from({ length: 60 }, (_, i) => 100 + Math.cos(i / 4) * 3));
  const tpl = engine.PATTERN_BY_ID.get('hammer');
  const pred = {
    id: 'x', patternId: 'hammer', direction: 'bull', price: 95,
    bodyScale: 1, wickScale: 1,
    templateBars: JSON.parse(JSON.stringify(tpl.bars)),
  };
  const drawnPrice = 96.5;
  const panel = engine.buildPayload([pred], () => drawnPrice);
  const server = [{
    id: 'x', patternId: 'hammer', direction: 'bull', price: drawnPrice,
    bars: engine.effectiveBars(pred),
  }];
  assert.deepEqual(panel, server);
  const a = engine.computeProbabilities(candles, panel);
  const b = engine.computeProbabilities(candles, server);
  assert.equal(a.up, b.up);
  assert.equal(a.down, b.down);
  assert.equal(a.flat, b.flat);
  assert.equal(a.score, b.score);
});
