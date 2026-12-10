'use strict';
/**
 * server.js — zero-dependency HTTP server for the Candle Lab.
 *
 * Routes:
 *   GET  /                       static SPA
 *   GET  /api/health             service status
 *   GET  /api/symbols?q=btc      symbol list for the search box
 *   GET  /api/candles?...        OHLCV history
 *   GET  /api/ticker?symbol=     24h stats
 *   POST /api/predict            server-side probability check (same engine as the browser)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const market = require('./market');
const engine = require('../public/js/engine.js');
const { resolveStaticPath } = require('./static-path');

const PORT = Number(process.env.PORT) || 8879;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/* Request guards: one request must not be able to pin the event loop. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CANDLES = 2000;
const MAX_PREDICTIONS = 100;
const MAX_PREDICTION_BARS = 10;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function sendJson(res, code, body, onSent) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload, onSent);
}

function serveStatic(req, res, pathname) {
  // Containment is decided on the normalized path, not on a string prefix:
  // a sibling directory named `public-backup` would pass a startsWith() check.
  const filePath = resolveStaticPath(PUBLIC_DIR, pathname);
  if (!filePath) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    res.end(data);
  });
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        // Stop reading, but keep the socket alive long enough to answer 413.
        // Destroying it here would make the error response unwritable.
        req.pause();
        settle(reject, httpError('payload too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return settle(resolve, {});
      try {
        settle(resolve, JSON.parse(raw));
      } catch {
        settle(reject, httpError('invalid JSON body', 400));
      }
    });
    req.on('error', (err) => settle(reject, err));
  });
}

/** Keep only candles the engine can actually reason about. */
function sanitizeCandles(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const c of input.slice(0, MAX_CANDLES)) {
    if (!c || typeof c !== 'object') continue;
    const o = Number(c.o);
    const h = Number(c.h);
    const l = Number(c.l);
    const close = Number(c.c);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(close)) continue;
    if (h < Math.max(o, close) || l > Math.min(o, close) || h < l) continue;
    const v = Number(c.v);
    out.push({
      t: Number.isFinite(Number(c.t)) ? Number(c.t) : 0,
      o, h, l, c: close,
      v: Number.isFinite(v) ? v : 0,
    });
  }
  return out;
}

function sanitizePrediction(p) {
  if (!p || typeof p !== 'object') return null;
  const price = Number(p.price);
  const bars = Array.isArray(p.bars)
    ? p.bars.slice(0, MAX_PREDICTION_BARS).map((b) => ({
      bodyTop: Number(b && b.bodyTop),
      bodyBottom: Number(b && b.bodyBottom),
      wickTop: Number(b && b.wickTop),
      wickBottom: Number(b && b.wickBottom),
    })).filter((b) => Number.isFinite(b.bodyTop) && Number.isFinite(b.bodyBottom)
      && Number.isFinite(b.wickTop) && Number.isFinite(b.wickBottom))
    : [];
  return {
    id: String(p.id || ''),
    patternId: String(p.patternId || ''),
    direction: p.direction === 'bear' ? 'bear' : 'bull',
    price: Number.isFinite(price) ? price : 0,
    bars,
  };
}

const server = http.createServer(async (req, res) => {
  // Writing to a socket that the peer already dropped must not become an
  // uncaught exception (see the 413 path below).
  res.on('error', () => {});

  let parsed;
  try {
    parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'bad request url' });
  }
  const pathname = parsed.pathname;
  const q = Object.fromEntries(parsed.searchParams.entries());

  try {
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'candle-lab',
          time: new Date().toISOString(),
          intervals: market.INTERVALS,
          patternCount: engine.PATTERNS.length,
        });
      }

      if (pathname === '/api/symbols') {
        const { symbols, source } = await market.listSymbols();
        const qtext = String(q.q || '').trim().toUpperCase();
        const filtered = qtext
          ? symbols.filter((s) => s.symbol.includes(qtext) || s.base.includes(qtext))
          : symbols;
        return sendJson(res, 200, { source, count: filtered.length, symbols: filtered.slice(0, 60) });
      }

      if (pathname === '/api/candles') {
        const symbol = market.normalizeSymbol(q.symbol) || 'BTCUSDT';
        const interval = market.INTERVAL_SET.has(q.interval) ? q.interval : '1h';
        const limit = Math.max(20, Math.min(1000, Number(q.limit) || 300));
        const data = await market.getCandles(symbol, interval, limit);
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/ticker') {
        const symbol = market.normalizeSymbol(q.symbol) || 'BTCUSDT';
        const data = await market.getTicker(symbol);
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/predict' && req.method === 'POST') {
        const body = await readBody(req);
        if (Array.isArray(body.candles) && body.candles.length > MAX_CANDLES) {
          throw httpError('too many candles', 413);
        }
        if (Array.isArray(body.predictions) && body.predictions.length > MAX_PREDICTIONS) {
          throw httpError('too many predictions', 413);
        }
        const candles = sanitizeCandles(body.candles);
        const predictions = (Array.isArray(body.predictions) ? body.predictions : [])
          .slice(0, MAX_PREDICTIONS)
          .map(sanitizePrediction)
          .filter(Boolean);
        const result = engine.computeProbabilities(candles, predictions);
        return sendJson(res, 200, { ok: true, result });
      }

      return sendJson(res, 404, { error: 'unknown endpoint' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    return serveStatic(req, res, pathname);
  } catch (err) {
    const code = err && err.statusCode ? err.statusCode : 500;
    const message = err && err.message ? err.message : String(err);
    if (res.headersSent) {
      res.end();
    } else if (code === 413) {
      // Answer first, then drop the connection (the client may still be sending).
      sendJson(res, 413, { error: message }, () => req.destroy());
    } else {
      sendJson(res, code, { error: message });
    }
  }
});

// Malformed HTTP must not surface as an unhandled error event.
server.on('clientError', (err, socket) => {
  if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  if (socket) socket.destroy();
});

server.listen(PORT, HOST, () => {
  /* eslint-disable no-console */
  console.log(`candle-lab listening on http://${HOST}:${PORT}`);
});
