'use strict';
/**
 * market.js — market data access layer.
 *
 * Primary source: Binance public market-data endpoints (read-only, no key),
 * served through the public mirror `data-api.binance.vision`, which is
 * reachable from networks where `api.binance.com` is blocked.
 *
 * Fallback source: a deterministic synthetic OHLCV generator so the app keeps
 * working offline / behind a firewall. Every response reports its `source` so
 * the UI can be honest about what the user is looking at.
 */

/**
 * Upstream hosts in priority order. The public mirror comes first because
 * `api.binance.com` is unreachable from many networks: probing it first
 * costs a full timeout before the mirror is even tried.
 */
const UPSTREAMS = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
  'https://api-gcp.binance.com',
];

/** Timeouts: the symbol catalogue is huge, so it gets a tighter budget. */
const TIMEOUT = {
  default: 9000,
  probe: 4000,
};

const INTERVALS = new Set([
  '1m', '3m', '5m', '15m', '30m',
  '1h', '2h', '4h', '6h', '8h', '12h',
  '1d', '3d', '1w',
]);

const DEFAULT_SYMBOLS = [
  { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' },
  { symbol: 'ETHUSDT', base: 'ETH', quote: 'USDT' },
  { symbol: 'BNBUSDT', base: 'BNB', quote: 'USDT' },
  { symbol: 'SOLUSDT', base: 'SOL', quote: 'USDT' },
  { symbol: 'XRPUSDT', base: 'XRP', quote: 'USDT' },
  { symbol: 'ADAUSDT', base: 'ADA', quote: 'USDT' },
  { symbol: 'DOGEUSDT', base: 'DOGE', quote: 'USDT' },
  { symbol: 'AVAXUSDT', base: 'AVAX', quote: 'USDT' },
  { symbol: 'LINKUSDT', base: 'LINK', quote: 'USDT' },
  { symbol: 'MATICUSDT', base: 'MATIC', quote: 'USDT' },
  { symbol: 'DOTUSDT', base: 'DOT', quote: 'USDT' },
  { symbol: 'LTCUSDT', base: 'LTC', quote: 'USDT' },
];

const cache = new Map();          // key -> { at, value }
const inflight = new Map();       // key -> Promise (de-duplicates concurrent calls)

const TTL = {
  candles: 10 * 1000,
  ticker: 20 * 1000,
  symbols: 10 * 60 * 1000,
};

function cacheGet(key, ttl) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  return null;
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Fetch JSON with a timeout; returns null on any failure (no throw). */
async function fetchJson(url, timeoutMs = TIMEOUT.default) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: { accept: 'application/json', 'user-agent': 'candle-lab/1.0' },
    });
    if (!res.ok) return null;
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Try each upstream host until one answers. */
async function upstreamGet(path) {
  for (const base of UPSTREAMS) {
    const data = await fetchJson(base + path);
    if (data != null) return { data, base };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Symbol helpers                                                      */
/* ------------------------------------------------------------------ */

function normalizeSymbol(input) {
  const s = String(input || '').trim().toUpperCase().replace(/[\s/-]/g, '');
  if (!s) return null;
  if (s.includes(':')) s = s.split(':')[0];        // BTCUSDT -> Binance futures alias
  if (s.endsWith('USDT')) return s;
  if (s.endsWith('USDC')) return s;
  if (s.endsWith('BTC')) return s;
  return null;
}

async function listSymbols() {
  const key = 'symbols';
  const cached = cacheGet(key, TTL.symbols);
  if (cached) return cached;

  const hit = inflight.get(key);
  if (hit) return hit;

  const p = (async () => {
    for (const base of UPSTREAMS) {
      const data = await fetchJson(`${base}/api/v3/exchangeInfo?permissions=SPOT`, TIMEOUT.probe);
      if (data && Array.isArray(data.symbols)) {
        const out = [];
        for (const s of data.symbols) {
          if (s.status !== 'TRADING' || !s.isSpotTradingAllowed) continue;
          if (!['USDT', 'USDC'].includes(s.quoteAsset)) continue;
          out.push({ symbol: s.symbol, base: s.baseAsset, quote: s.quoteAsset });
          if (out.length >= 400) break;
        }
        if (out.length) return cacheSet(key, { source: 'binance', symbols: out });
      }
    }
    return cacheSet(key, { source: 'fallback', symbols: DEFAULT_SYMBOLS });
  })();

  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

/* ------------------------------------------------------------------ */
/* Synthetic fallback generator                                        */
/* ------------------------------------------------------------------ */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic pseudo-random OHLCV series, shaped so that the usual
 * candlestick patterns actually occur (trends, pullbacks, doji-ish bars).
 */
function syntheticCandles(symbol, interval, limit) {
  const rnd = mulberry32(hashString(`${symbol}|${interval}`));
  const stepMs = intervalToMs(interval);
  // Align to the interval bucket, exactly like Binance does: a candle's
  // timestamp is the start of its bucket, and the series must not shift on
  // every request (otherwise the time axis jitters on each refresh).
  const end = Math.floor(Date.now() / stepMs) * stepMs;
  const out = [];
  let price = 100 + rnd() * 900;
  const drift = (rnd() - 0.45) * 0.004;
  let momentum = 0;

  for (let i = limit; i > 0; i--) {
    momentum = momentum * 0.92 + (rnd() - 0.5) * 0.012;
    const trend = drift + momentum;
    const open = price;
    let close = open * (1 + trend);
    const body = Math.abs(close - open) / open;
    const range = open * (0.0012 + rnd() * 0.006 + body * 0.6);
    const high = Math.max(open, close) + range * rnd();
    const low = Math.min(open, close) - range * rnd();
    const volume = 1000 + rnd() * 9000 + Math.abs(trend) * 400000;
    out.push({
      t: end - (i - 1) * stepMs,
      o: +open.toFixed(4),
      h: +high.toFixed(4),
      l: +low.toFixed(4),
      c: +close.toFixed(4),
      v: +volume.toFixed(2),
    });
    price = close;
  }
  return out;
}

/**
 * Synthetic 24h ticker.
 *
 * The live endpoint reports a rolling 24h change, so the offline fallback
 * must measure the very same window: the last 24 hourly bars, from the open
 * of the oldest one to the close of the newest.
 */
function syntheticTicker(symbol) {
  const candles = syntheticCandles(symbol, '1h', 48);
  const window24 = candles.slice(-24);
  const last = window24[window24.length - 1].c;
  const first = window24[0].o;
  return {
    last,
    changePct: +(((last - first) / first) * 100).toFixed(2),
    high: Math.max(...window24.map((c) => c.h)),
    low: Math.min(...window24.map((c) => c.l)),
    quoteVolume: 0,
    baseVolume: window24.reduce((a, c) => a + c.v, 0),
  };
}

function intervalToMs(interval) {
  const m = /^(\d+)(m|h|d|w)$/.exec(interval);
  if (!m) return 3600_000;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === 'm') return n * 60_000;
  if (unit === 'h') return n * 3600_000;
  if (unit === 'd') return n * 86_400_000;
  return n * 604_800_000;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Historical candles (oldest -> newest).
 * @returns {{symbol:string,interval:string,candles:Array,source:string}}
 */
async function getCandles(symbol, interval, limit = 300) {
  const sym = normalizeSymbol(symbol);
  const iv = INTERVALS.has(interval) ? interval : '1h';
  const lim = Math.max(20, Math.min(1000, Number(limit) || 300));
  const key = `candles:${sym}:${iv}:${lim}`;

  const cached = cacheGet(key, TTL.candles);
  if (cached) return cached;

  const hit = inflight.get(key);
  if (hit) return hit;

  const p = (async () => {
    const res = await upstreamGet(`/api/v3/klines?symbol=${sym}&interval=${iv}&limit=${lim}`);
    if (res && Array.isArray(res.data) && res.data.length) {
      const candles = res.data.map((k) => ({
        t: Number(k[0]),
        o: Number(k[1]),
        h: Number(k[2]),
        l: Number(k[3]),
        c: Number(k[4]),
        v: Number(k[5]),
      }));
      return cacheSet(key, { symbol: sym, interval: iv, candles, source: 'binance' });
    }
    return cacheSet(key, {
      symbol: sym,
      interval: iv,
      candles: syntheticCandles(sym, iv, lim),
      source: 'synthetic',
    });
  })();

  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

/**
 * 24h rolling stats.
 * @returns {{symbol:string,source:string,ticker:object|null}}
 */
async function getTicker(symbol) {
  const sym = normalizeSymbol(symbol);
  const key = `ticker:${sym}`;
  const cached = cacheGet(key, TTL.ticker);
  if (cached) return cached;

  const hit = inflight.get(key);
  if (hit) return hit;

  const p = (async () => {
    const res = await upstreamGet(`/api/v3/ticker/24hr?symbol=${sym}`);
    if (res && res.data && res.data.lastPrice) {
      return cacheSet(key, {
        symbol: sym,
        source: 'binance',
        ticker: {
          last: Number(res.data.lastPrice),
          changePct: Number(res.data.priceChangePercent),
          high: Number(res.data.highPrice),
          low: Number(res.data.lowPrice),
          quoteVolume: Number(res.data.quoteVolume),
          baseVolume: Number(res.data.volume),
        },
      });
    }
    // The ticker contract is a 24h change, so the synthetic fallback must
    // measure the same window instead of the full 48h series.
    return cacheSet(key, {
      symbol: sym,
      source: 'synthetic',
      ticker: syntheticTicker(sym),
    });
  })();

  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

module.exports = {
  getCandles,
  getTicker,
  listSymbols,
  normalizeSymbol,
  intervalToMs,
  syntheticCandles,
  syntheticTicker,
  INTERVALS: Array.from(INTERVALS),
  INTERVAL_SET: INTERVALS,
  DEFAULT_SYMBOLS,
};
