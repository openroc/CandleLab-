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
