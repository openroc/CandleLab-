'use strict';
/**
 * market.test.js — offline tests for the market data helpers.
 * Network-dependent behaviour is intentionally not asserted here.
 */
const test = require('node:test');
const assert = require('node:assert');
const market = require('../server/market.js');

test('normalizeSymbol accepts and cleans common inputs', () => {
  assert.equal(market.normalizeSymbol('btcusdt'), 'BTCUSDT');
  assert.equal(market.normalizeSymbol(' btc/usdt '), 'BTCUSDT');
  assert.equal(market.normalizeSymbol('BTCUSDT'), 'BTCUSDT');
  assert.equal(market.normalizeSymbol('ETHUSDT'), 'ETHUSDT');
});

test('normalizeSymbol rejects unsupported quotes', () => {
  assert.equal(market.normalizeSymbol('AAPL'), null);
  assert.equal(market.normalizeSymbol(''), null);
});

test('intervalToMs maps known intervals', () => {
  assert.equal(market.intervalToMs('1m'), 60000);
  assert.equal(market.intervalToMs('1h'), 3600000);
  assert.equal(market.intervalToMs('1d'), 86400000);
  assert.equal(market.intervalToMs('1w'), 604800000);
});

test('default symbol list is usable as a fallback', () => {
  assert.ok(market.DEFAULT_SYMBOLS.length >= 10);
  assert.ok(market.DEFAULT_SYMBOLS.every((s) => s.symbol.endsWith('USDT')));
});

test('synthetic candles are aligned to the interval bucket and do not drift', () => {
  const a = market.syntheticCandles('BTCUSDT', '1h', 48);
  const b = market.syntheticCandles('BTCUSDT', '1h', 48);
  assert.equal(a.length, 48);
  assert.deepEqual(a.map((c) => c.t), b.map((c) => c.t), 'the series must be reproducible');
  const step = 3600000;
  for (const c of a) assert.equal(c.t % step, 0, 'timestamps must sit on the hour');
  for (let i = 1; i < a.length; i++) {
    assert.equal(a[i].t - a[i - 1].t, step, 'consecutive candles must be one interval apart');
  }
});

test('the synthetic ticker reports a 24h change, not the full 48h series', () => {
  const candles = market.syntheticCandles('BTCUSDT', '1h', 48);
  const ticker = market.syntheticTicker('BTCUSDT');

  const window24 = candles.slice(-24);
  const expected = +(((window24[window24.length - 1].c - window24[0].o) / window24[0].o) * 100).toFixed(2);
  assert.equal(ticker.changePct, expected, 'the change must be measured over the last 24 hourly bars');

  const full48 = +(((candles[candles.length - 1].c - candles[0].o) / candles[0].o) * 100).toFixed(2);
  assert.notEqual(ticker.changePct, full48, 'the 48h figure must not leak into a 24h field');

  assert.equal(ticker.high, Math.max(...window24.map((c) => c.h)));
  assert.equal(ticker.low, Math.min(...window24.map((c) => c.l)));
  assert.equal(ticker.last, window24[window24.length - 1].c);
});
