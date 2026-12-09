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
const url = require('url');
const market = require('./market');
const engine = require('../public/js/engine.js');

const PORT = Number(process.env.PORT) || 8879;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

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

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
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

function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  try {
    if (pathname.startsWith('/api/')) {
      const q = parsed.query;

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
        const candles = Array.isArray(body.candles) ? body.candles : [];
        const predictions = Array.isArray(body.predictions) ? body.predictions : [];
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
    return sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
  }
});

server.listen(PORT, HOST, () => {
  /* eslint-disable no-console */
  console.log(`candle-lab listening on http://${HOST}:${PORT}`);
});
