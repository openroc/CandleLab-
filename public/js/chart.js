/* eslint-disable no-undef */
/**
 * chart.js — canvas candlestick renderer + interaction layer.
 *
 * Design notes
 *  - One canvas, device-pixel-ratio aware, redraw is scheduled through
 *    requestAnimationFrame with a dirty flag (no layout thrash, no
 *    redundant paints while dragging).
 *  - Only candles inside the viewport are drawn (culling), and the time axis
 *    label density adapts to the visible span, so a 1000-bar series stays
 *    at 60fps.
 *  - Predictions are rendered as ghost candles built from the pattern
 *    templates in engine.js; every one of them is draggable and has resize
 *    handles (body top/bottom, wick top/bottom).
 */
(function (global) {
  'use strict';

  const COLORS = {
    dark: {
      bg: '#0d1117',
      grid: 'rgba(148, 163, 184, 0.10)',
      gridStrong: 'rgba(148, 163, 184, 0.20)',
      text: '#94a3b8',
      textStrong: '#e2e8f0',
      bull: '#26a69a',
      bullFill: '#26a69a',
      bear: '#ef5350',
      bearFill: '#ef5350',
      upProb: '#26a69a',
      downProb: '#ef5350',
      flatProb: '#94a3b8',
      crosshair: 'rgba(226,232,240,0.45)',
      prediction: '#f5b642',
      predictionFill: 'rgba(245,182,66,0.28)',
      axis: 'rgba(148,163,184,0.35)',
      marker: '#8b5cf6',
    },
    light: {
      bg: '#ffffff',
      grid: 'rgba(15, 23, 42, 0.08)',
      gridStrong: 'rgba(15, 23, 42, 0.16)',
      text: '#475569',
      textStrong: '#0f172a',
      bull: '#0f9d76',
      bullFill: 'rgba(15,157,118,0.85)',
      bear: '#dc3f3f',
      bearFill: 'rgba(220,63,63,0.85)',
      upProb: '#0f9d76',
      downProb: '#dc3f3f',
      flatProb: '#64748b',
      crosshair: 'rgba(15,23,42,0.45)',
      prediction: '#c2760a',
      predictionFill: 'rgba(242,169,60,0.32)',
      axis: 'rgba(15,23,42,0.30)',
      marker: '#7c3aed',
    },
  };

  const PAD = { top: 12, right: 66, bottom: 26, left: 10 };
  const VOLUME_RATIO = 0.22;

  class CandleChart {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({
        theme: 'dark',
        showGrid: true,
        showVolume: true,
        showCrosshair: true,
        showDetections: true,
        hollowBull: false,
        candleWidthRatio: 0.7,
        maxCandleWidth: 16,
        minBarsVisible: 25,
        maxBarsVisible: 400,
      }, options || {});

      this.candles = [];
      this.predictions = [];
      this.detections = [];
      this.selectedId = null;
      this.hover = null;          // {x, y, index, price}
      this.unit = 1;              // price unit used to size predictions

      this.view = { offset: 0, bars: 120 };   // offset = index of the leftmost visible bar
      this._dirty = true;
      this._raf = 0;
      this._drag = null;
      this._frozenRange = null;   // price range held still while dragging

      this._onFrame = this._onFrame.bind(this);
      this._bindEvents();
      this._resize();
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(canvas.parentElement || canvas);
    }

    /* ---------------- public API ---------------- */

    setCandles(candles, keepView) {
      const prevLen = this.candles.length;
      this.candles = candles || [];
      if (!keepView || prevLen === 0) {
        this.view.bars = Math.min(this.view.bars, this.candles.length || 120);
        this.view.offset = Math.max(0, this.candles.length - this.view.bars);
      } else {
        // Keep the right edge pinned when new data arrives.
        const delta = this.candles.length - prevLen;
        this.view.offset = Math.max(0, Math.min(this.candles.length - this.view.bars, this.view.offset + delta));
      }
      this._recomputeUnit();
      this.invalidate();
    }

    setPredictions(list) {
      this.predictions = list || [];
      this.invalidate();
    }

    setDetections(list) {
      this.detections = list || [];
      this.invalidate();
    }

    /** Live preview of a pattern template while dragging it over the chart. */
    setPreview(preview) {
      this.preview = preview || null;
      this.invalidate();
    }

    select(id) {
      this.selectedId = id;
      this.invalidate();
    }

    setOption(key, value) {
      this.opts[key] = value;
      this.invalidate();
    }

    invalidate() {
      this._dirty = true;
      if (!this._raf) this._raf = requestAnimationFrame(this._onFrame);
    }

    fit() {
      this.view.bars = Math.max(this.opts.minBarsVisible, Math.min(this.candles.length, 140));
      this.view.offset = Math.max(0, this.candles.length - this.view.bars);
      this.invalidate();
    }

    scrollToEnd() {
      this.view.offset = Math.max(0, this.candles.length - this.view.bars);
      this.invalidate();
    }

    get colors() { return COLORS[this.opts.theme] || COLORS.dark; }

    /* ---------------- geometry helpers ---------------- */

    _recomputeUnit() {
      const tail = this.candles.slice(-60);
      if (!tail.length) { this.unit = 1; return; }
      const ranges = tail.map((c) => c.h - c.l);
      const avg = ranges.reduce((a, b) => a + b, 0) / ranges.length;
      // Predictions are sized from the instrument's own volatility, with a
      // 2x multiplier so a template stays readable on a dense chart.
      this.unit = (avg > 0 ? avg : Math.max(1e-6, tail[tail.length - 1].c * 0.002)) * 2;
    }

    _metrics() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = this.canvas.clientWidth;
      const h = this.canvas.clientHeight;
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
      }
      const plotW = Math.max(10, w - PAD.left - PAD.right);
      const plotH = Math.max(10, h - PAD.top - PAD.bottom);
      const volH = this.opts.showVolume ? Math.round(plotH * VOLUME_RATIO) : 0;
      const priceH = plotH - volH - (volH ? 10 : 0);
      return { dpr, w, h, plotW, plotH, volH, priceH };
    }

    visibleRange() {
      const start = Math.max(0, Math.floor(this.view.offset));
      const end = Math.min(this.candles.length, Math.ceil(this.view.offset + this.view.bars));
      return { start, end: Math.max(start + 1, end) };
    }

    priceRange() {
      // The scale is derived from the visible candles only. It deliberately
      // ignores the predictions: if predictions took part in the range, then
      // dragging one would move the cursor→price mapping while the very
      // thing being solved for is moving, and the grabbed edge would drift
      // away from the cursor. The range is additionally frozen for the
      // duration of a drag so a data refresh cannot shift it mid-gesture.
      if (this._frozenRange) return this._frozenRange;
      const { start, end } = this.visibleRange();
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = start; i < end; i++) {
        const c = this.candles[i];
        if (!c) continue;
        if (c.l < lo) lo = c.l;
        if (c.h > hi) hi = c.h;
      }
      if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
      if (hi === lo) { hi = lo + Math.abs(lo || 1) * 0.01; }
      const pad = (hi - lo) * 0.08;
      return { lo: lo - pad, hi: hi + pad };
    }

    indexToX(index) {
      const m = this._metrics();
      const { start } = this.visibleRange();
      const step = m.plotW / this.view.bars;
      return PAD.left + (index - start + 0.5) * step;
    }

    xToIndex(x) {
      const m = this._metrics();
      const { start } = this.visibleRange();
      const step = m.plotW / this.view.bars;
      return Math.round((x - PAD.left) / step - 0.5) + start;
    }

    priceToY(price) {
      const m = this._metrics();
      const r = this.priceRange();
      const t = (price - r.lo) / Math.max(1e-12, r.hi - r.lo);
      return PAD.top + (1 - t) * m.priceH;
    }

    yToPrice(y) {
      const m = this._metrics();
      const r = this.priceRange();
      const t = (1 - (y - PAD.top) / Math.max(1, m.priceH));
      return r.lo + t * (r.hi - r.lo);
    }

    volumeTop() { const m = this._metrics(); return PAD.top + m.priceH + 10; }

    /* ---------------- prediction geometry ---------------- */

    /**
     * Build price-space geometry for a prediction.
     * @returns {{bars:Array, low:number, high:number, anchor:number}|null}
     */
    predictionGeometry(pred) {
      const tpl = (global.Engine && global.Engine.PATTERN_BY_ID.get(pred.patternId)) || null;
      const template = pred.templateBars || (tpl ? tpl.bars : null);
      if (!template || !template.length) return null;

      const bodyScale = pred.bodyScale == null ? 1 : pred.bodyScale;
      const wickScale = pred.wickScale == null ? 1 : pred.wickScale;
      const unit = this.unit * (pred.sizeScale == null ? 1 : pred.sizeScale);
      const anchor = pred.price;

      const bars = template.map((tplBar, k) => {
        const bodyMid = (tplBar.bodyTop + tplBar.bodyBottom) / 2;
        const bodyHalf = Math.abs(tplBar.bodyBottom - tplBar.bodyTop) / 2;
        const upperLen = Math.max(0, tplBar.bodyTop - tplBar.wickTop);
        const lowerLen = Math.max(0, tplBar.wickBottom - tplBar.bodyBottom);

        // Per-bar offsets let multi-bar patterns keep their relative shape.
        const barAnchor = anchor + (bodyMid - 0.5) * unit * bodyScale + (k - (template.length - 1) / 2) * unit * 0.55 * bodyScale;

        const half = bodyHalf * bodyScale * unit;
        const bodyTopP = barAnchor + half;
        const bodyBottomP = barAnchor - half;
        const wickTopP = bodyTopP + upperLen * wickScale * unit;
        const wickBottomP = bodyBottomP - lowerLen * wickScale * unit;

        return {
          index: pred.index + k,
          bodyTop: bodyTopP,
          bodyBottom: bodyBottomP,
          wickTop: wickTopP,
          wickBottom: wickBottomP,
          open: pred.direction === 'bear' ? bodyTopP : bodyBottomP,
          close: pred.direction === 'bear' ? bodyBottomP : bodyTopP,
        };
      });

      let low = Infinity;
      let high = -Infinity;
      for (const b of bars) {
        low = Math.min(low, b.wickBottom, b.bodyBottom);
        high = Math.max(high, b.wickTop, b.bodyTop);
      }
      return { bars, low, high, anchor };
    }

    predictionHitTest(x, y) {
      let best = null;
      for (const pred of this.predictions) {
        const geo = this.predictionGeometry(pred);
        if (!geo) continue;
        const w = this._candleWidth();
        for (let i = 0; i < geo.bars.length; i++) {
          const b = geo.bars[i];
          const cx = this.indexToX(b.index);
          const yTop = this.priceToY(b.bodyTop);
          const yBot = this.priceToY(b.bodyBottom);
          const yWickTop = this.priceToY(b.wickTop);
          const yWickBottom = this.priceToY(b.wickBottom);
          const half = Math.max(2, w / 2);
          if (Math.abs(x - cx) > half + 4) continue;

          // Candidate handles: nearest edge wins, so a thin body is still
          // grabbable without the handle zones swallowing the body itself.
          const candidates = [
            { handle: 'bodyTop', dist: Math.abs(y - yTop) },
            { handle: 'bodyBottom', dist: Math.abs(y - yBot) },
            { handle: 'wickTop', dist: Math.abs(y - yWickTop) },
            { handle: 'wickBottom', dist: Math.abs(y - yWickBottom) },
          ].filter((c) => c.dist <= 6);
          candidates.sort((a, c) => a.dist - c.dist);

          const bodyHeight = Math.abs(yBot - yTop);
          const insideBody = y >= Math.min(yTop, yBot) && y <= Math.max(yTop, yBot);

          let handle = 'move';
          if (candidates.length) {
            const nearest = candidates[0];
            // A tall body keeps its own interior; a thin one yields to the
            // nearest handle so the user can still resize it.
            if (!(insideBody && bodyHeight > 10 && nearest.dist > 3)) {
              handle = nearest.handle;
            }
          }
          const dist = handle === 'move' ? 0 : (candidates[0] ? candidates[0].dist : 99);
          if (!best || dist < best.dist) {
            best = { pred, bar: i, handle, dist };
          }
        }
      }
      return best;
    }

    _candleWidth() {
      const m = this._metrics();
      const step = m.plotW / this.view.bars;
      return Math.max(1, Math.min(this.opts.maxCandleWidth, step * this.opts.candleWidthRatio));
    }

    /* ---------------- rendering ---------------- */

    _onFrame() {
      this._raf = 0;
      if (!this._dirty) return;
      this._dirty = false;
      this.draw();
    }

    draw() {
      const m = this._metrics();
      const ctx = this.ctx;
      const C = this.colors;

      ctx.save();
      ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
      ctx.clearRect(0, 0, m.w, m.h);
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, m.w, m.h);

      const r = this.priceRange();
      const { start, end } = this.visibleRange();

      if (this.opts.showGrid) this._drawGrid(ctx, m, r);
      if (this.opts.showVolume) this._drawVolume(ctx, m, start, end);
      this._drawCandles(ctx, m, start, end);
      if (this.opts.showDetections) this._drawDetections(ctx, m);
      this._drawPredictions(ctx, m);
      this._drawPriceAxis(ctx, m, r);
      this._drawTimeAxis(ctx, m, start, end);
      if (this.opts.showCrosshair && this.hover) this._drawCrosshair(ctx, m);

      ctx.restore();
    }

    _niceStep(range, target) {
      const raw = range / Math.max(1, target);
      const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
      const norm = raw / mag;
      let mult;
      if (norm <= 1) mult = 1;
      else if (norm <= 2) mult = 2;
      else if (norm <= 2.5) mult = 2.5;
      else if (norm <= 5) mult = 5;
      else mult = 10;
      return mult * mag;
    }

    _drawGrid(ctx, m, r) {
      const C = this.colors;
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      const step = this._niceStep(r.hi - r.lo, 6);
      ctx.beginPath();
      for (let p = Math.ceil(r.lo / step) * step; p <= r.hi; p += step) {
        const y = Math.round(this.priceToY(p)) + 0.5;
        ctx.moveTo(PAD.left, y);
        ctx.lineTo(m.w - PAD.right, y);
      }
      ctx.stroke();
    }

    _drawVolume(ctx, m, start, end) {
      const C = this.colors;
      let maxVol = 0;
      for (let i = start; i < end; i++) {
        const c = this.candles[i];
        if (c && c.v > maxVol) maxVol = c.v;
      }
      if (maxVol <= 0) return;
      const w = Math.max(1, Math.min(this.opts.maxCandleWidth, (m.plotW / this.view.bars) * this.opts.candleWidthRatio));
      const top = this.volumeTop();
      const height = m.volH;
      ctx.globalAlpha = 0.5;
      for (let i = start; i < end; i++) {
        const c = this.candles[i];
        if (!c) continue;
        const x = this.indexToX(i);
        const bh = (c.v / maxVol) * height;
        ctx.fillStyle = c.c >= c.o ? C.bull : C.bear;
        ctx.fillRect(x - w / 2, top + height - bh, w, bh);
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = C.gridStrong;
      ctx.beginPath();
      ctx.moveTo(PAD.left, Math.round(top + height) + 0.5);
      ctx.lineTo(m.w - PAD.right, Math.round(top + height) + 0.5);
      ctx.stroke();
    }

    _drawCandles(ctx, m, start, end) {
      const C = this.colors;
      const w = Math.max(1, Math.min(this.opts.maxCandleWidth, (m.plotW / this.view.bars) * this.opts.candleWidthRatio));
      ctx.lineWidth = Math.max(1, Math.min(2, w * 0.14));
      ctx.beginPath();
      for (let i = start; i < end; i++) {
        const c = this.candles[i];
        if (!c) continue;
        const x = this.indexToX(i);
        const yH = this.priceToY(c.h);
        const yL = this.priceToY(c.l);
        const yO = this.priceToY(c.o);
        const yC = this.priceToY(c.c);
        ctx.moveTo(Math.round(x) + 0.5, yH);
        ctx.lineTo(Math.round(x) + 0.5, yL);
      }
      ctx.strokeStyle = C.text;
      ctx.globalAlpha = 0.85;
      ctx.stroke();
      ctx.globalAlpha = 1;

      for (let i = start; i < end; i++) {
        const c = this.candles[i];
        if (!c) continue;
        const x = this.indexToX(i);
        const yO = this.priceToY(c.o);
        const yC = this.priceToY(c.c);
        const top = Math.min(yO, yC);
        const h = Math.max(1, Math.abs(yC - yO));
        const bull = c.c >= c.o;
        ctx.fillStyle = bull ? C.bullFill : C.bearFill;
        if (bull && this.opts.hollowBull) {
          ctx.strokeStyle = C.bull;
          ctx.lineWidth = 1.4;
          ctx.strokeRect(x - w / 2 + 0.5, top + 0.5, Math.max(1, w - 1), Math.max(1, h - 1));
        } else {
          ctx.fillRect(x - w / 2, top, Math.max(1, w), h);
        }
      }
    }

    _drawDetections(ctx, m) {
      const C = this.colors;
      const { start, end } = this.visibleRange();
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      const drawn = [];        // avoid overlapping labels
      let count = 0;
      for (const d of this.detections) {
        if (count >= 30) break;
        if (d.index < start || d.index >= end) continue;
        const c = this.candles[d.index];
        if (!c) continue;
        const x = this.indexToX(d.index);
        if (drawn.some((px) => Math.abs(px - x) < 34)) continue;
        drawn.push(x);
        count++;
        const y = this.priceToY(c.l) + 14;
        const label = (global.Engine.PATTERN_BY_ID.get(d.id) || {}).zh || d.id;
        const wpx = ctx.measureText(label).width + 8;
        ctx.fillStyle = 'rgba(139,92,246,0.85)';
        ctx.fillRect(x - wpx / 2, y - 9, wpx, 12);
        ctx.fillStyle = '#fff';
        ctx.fillText(label, x, y);
      }
      ctx.textAlign = 'left';
    }

    _drawPredictions(ctx, m) {
      const C = this.colors;
      const w = Math.max(2, Math.min(this.opts.maxCandleWidth, (m.plotW / this.view.bars) * this.opts.candleWidthRatio));

      if (this.preview && this.preview.patternId) {
        const geo = this.predictionGeometry({
          patternId: this.preview.patternId,
          index: this.preview.index,
          price: this.preview.price,
          direction: 'bull',
          bodyScale: 1,
          wickScale: 1,
          sizeScale: 1,
        });
        if (geo) {
          ctx.globalAlpha = 0.45;
          ctx.setLineDash([4, 3]);
          for (const b of geo.bars) {
            const x = this.indexToX(b.index);
            const yTop = this.priceToY(b.bodyTop);
            const yBot = this.priceToY(b.bodyBottom);
            ctx.strokeStyle = C.prediction;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(Math.round(x) + 0.5, this.priceToY(b.wickTop));
            ctx.lineTo(Math.round(x) + 0.5, this.priceToY(b.wickBottom));
            ctx.stroke();
            ctx.strokeRect(x - w / 2, Math.min(yTop, yBot), w, Math.max(2, Math.abs(yBot - yTop)));
          }
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }

      for (const pred of this.predictions) {
        const geo = this.predictionGeometry(pred);
        if (!geo) continue;
        const selected = pred.id === this.selectedId;
        const bull = pred.direction !== 'bear';
        const stroke = selected ? C.prediction : (bull ? C.bull : C.bear);

        geo.bars.forEach((b, k) => {
          const x = this.indexToX(b.index);
          const yTop = this.priceToY(b.bodyTop);
          const yBot = this.priceToY(b.bodyBottom);
          const yWickTop = this.priceToY(b.wickTop);
          const yWickBottom = this.priceToY(b.wickBottom);

          ctx.strokeStyle = stroke;
          ctx.lineWidth = selected ? 2 : 1.4;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, yWickTop);
          ctx.lineTo(Math.round(x) + 0.5, yWickBottom);
          ctx.stroke();

          ctx.fillStyle = bull ? 'rgba(38,166,154,0.28)' : 'rgba(239,83,80,0.28)';
          if (selected) ctx.fillStyle = 'rgba(245,182,66,0.30)';
          const top = Math.min(yTop, yBot);
          const h = Math.max(2, Math.abs(yBot - yTop));
          ctx.fillRect(x - w / 2, top, w, h);
          ctx.strokeRect(x - w / 2 + 0.5, top + 0.5, Math.max(1, w - 1), Math.max(1, h - 1));

          if (selected) {
            ctx.fillStyle = C.prediction;
            for (const hy of [yWickTop, yTop, yBot, yWickBottom]) {
              ctx.fillRect(x - 3.5, hy - 1.5, 7, 3);
            }
          }
          if (k === 0) {
            const tpl = global.Engine.PATTERN_BY_ID.get(pred.patternId);
            const label = (tpl ? tpl.zh : pred.patternId) + (bull ? ' 看涨' : ' 看跌');
            ctx.font = '11px system-ui, sans-serif';
            const wpx = ctx.measureText(label).width + 10;
            const ly = Math.min(yWickTop, this.priceToY(geo.high)) - 16;
            ctx.fillStyle = 'rgba(15,23,42,0.75)';
            ctx.fillRect(x - wpx / 2, ly, wpx, 16);
            ctx.fillStyle = C.prediction;
            ctx.textAlign = 'center';
            ctx.fillText(label, x, ly + 11.5);
            ctx.textAlign = 'left';
          }
        });
      }
    }

    _drawPriceAxis(ctx, m, r) {
      const C = this.colors;
      const x = m.w - PAD.right;
      ctx.strokeStyle = C.axis;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, PAD.top);
      ctx.lineTo(Math.round(x) + 0.5, PAD.top + m.priceH + (m.volH ? m.volH + 10 : 0));
      ctx.stroke();

      ctx.fillStyle = C.text;
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'left';
      const step = this._niceStep(r.hi - r.lo, 6);
      for (let p = Math.ceil(r.lo / step) * step; p <= r.hi; p += step) {
        const y = this.priceToY(p);
        if (y < PAD.top - 2 || y > PAD.top + m.priceH + 2) continue;
        ctx.fillText(this._formatPrice(p), x + 6, y + 3.5);
      }
      if (this.opts.showVolume) {
        ctx.fillStyle = C.text;
        ctx.fillText('成交量', x + 6, this.volumeTop() + 10);
      }
    }

    _formatPrice(p) {
      const abs = Math.abs(p);
      if (abs >= 1000) return p.toFixed(1);
      if (abs >= 1) return p.toFixed(3);
      return p.toFixed(5);
    }

    _drawTimeAxis(ctx, m, start, end) {
      const C = this.colors;
      const y = m.h - PAD.bottom + 14;
      ctx.strokeStyle = C.axis;
      ctx.beginPath();
      ctx.moveTo(PAD.left, Math.round(m.h - PAD.bottom) + 0.5);
      ctx.lineTo(m.w - PAD.right, Math.round(m.h - PAD.bottom) + 0.5);
      ctx.stroke();

      const count = end - start;
      const targetLabels = Math.max(2, Math.floor((m.plotW) / 92));
      const step = Math.max(1, Math.ceil(count / targetLabels));
      ctx.fillStyle = C.text;
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      for (let i = start; i < end; i += step) {
        const c = this.candles[i];
        if (!c) continue;
        const x = this.indexToX(i);
        if (x < PAD.left + 12 || x > m.w - PAD.right - 12) continue;
        ctx.fillText(this._formatTime(c.t), x, y);
      }
      ctx.textAlign = 'left';
    }

    _formatTime(ts) {
      const d = new Date(ts);
      const p = (v) => String(v).padStart(2, '0');
      const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
      return `${day} ${hm}`;
    }

    _drawCrosshair(ctx, m) {
      const C = this.colors;
      const { x, y } = this.hover;
      ctx.strokeStyle = C.crosshair;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD.left, Math.round(y) + 0.5);
      ctx.lineTo(m.w - PAD.right, Math.round(y) + 0.5);
      ctx.moveTo(Math.round(x) + 0.5, PAD.top);
      ctx.lineTo(Math.round(x) + 0.5, m.h - PAD.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      // price label on the axis
      const price = this.yToPrice(y);
      const label = this._formatPrice(price);
      ctx.font = '11px system-ui, sans-serif';
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = C.textStrong;
      ctx.fillRect(m.w - PAD.right + 2, y - 8, w, 16);
      ctx.fillStyle = C.bg;
      ctx.textAlign = 'left';
      ctx.fillText(label, m.w - PAD.right + 7, y + 3.5);

      // time label
      const idx = this.xToIndex(x);
      const c = this.candles[idx];
      if (c) {
        const tlabel = this._formatTime(c.t);
        const tw = ctx.measureText(tlabel).width + 12;
        ctx.fillStyle = C.textStrong;
        ctx.fillRect(x - tw / 2, m.h - PAD.bottom + 2, tw, 16);
        ctx.fillStyle = C.bg;
        ctx.textAlign = 'center';
        ctx.fillText(tlabel, x, m.h - PAD.bottom + 13.5);
        ctx.textAlign = 'left';
      }
    }

    /* ---------------- interaction ---------------- */

    _resize() {
      this.invalidate();
    }

    _localPoint(evt) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
    }

    _bindEvents() {
      const canvas = this.canvas;

      canvas.addEventListener('mousedown', (e) => {
        const p = this._localPoint(e);
        const hit = this.predictionHitTest(p.x, p.y);
        if (hit) {
          // Freeze the price scale for the duration of this drag.
          this._frozenRange = this.priceRange();
          this.select(hit.pred.id);
          const geo = this.predictionGeometry(hit.pred);
          const bar = geo.bars[hit.bar];
          this._drag = {
            mode: hit.handle,
            predId: hit.pred.id,
            startX: p.x,
            startY: p.y,
            startPrice: hit.pred.price,
            startIndex: hit.pred.index,
            startBodyScale: hit.pred.bodyScale,
            startWickScale: hit.pred.wickScale,
            startTemplate: JSON.parse(JSON.stringify(hit.pred.templateBars || [])),
            startBar: hit.bar,
            startBarTop: bar.bodyTop,
            startBarBottom: bar.bodyBottom,
            startBarWickTop: bar.wickTop,
            startBarWickBottom: bar.wickBottom,
          };
          e.preventDefault();
        } else {
          this._drag = { mode: 'pan', startX: p.x, startOffset: this.view.offset };
          canvas.style.cursor = 'grabbing';
        }
      });

      window.addEventListener('mousemove', (e) => {
        const p = this._localPoint(e);
        if (this._drag && this._drag.mode !== 'pan') {
          this._applyDrag(e);
        } else if (this._drag && this._drag.mode === 'pan') {
          const m = this._metrics();
          const step = m.plotW / this.view.bars;
          const dx = p.x - this._drag.startX;
          this.view.offset = this._drag.startOffset - dx / step;
          this._clampView();
          this.invalidate();
          if (this.opts.onViewChange) this.opts.onViewChange(this.view);
        } else {
          // The crosshair follows the pointer only while it is over the
          // canvas; outside of it the hover state is dropped so the crosshair
          // does not linger at a stale position.
          const rect = this.canvas.getBoundingClientRect();
          const inside = e.clientX >= rect.left && e.clientX <= rect.left + rect.width
            && e.clientY >= rect.top && e.clientY <= rect.top + rect.height;
          this.hover = inside
            ? { x: p.x, y: p.y, index: this.xToIndex(p.x), price: this.yToPrice(p.y) }
            : null;
          const hit = inside ? this.predictionHitTest(p.x, p.y) : null;
          canvas.style.cursor = hit ? (hit.handle === 'move' ? 'move' : 'ns-resize') : 'crosshair';
        }
        this.invalidate();
      });

      window.addEventListener('mouseup', () => {
        if (this._drag && this._drag.mode !== 'pan' && this.opts.onPredictionChange) {
          this.opts.onPredictionChange(this._drag.predId);
        }
        this._drag = null;
        this._frozenRange = null;   // release the frozen price scale
        this.invalidate();
        canvas.style.cursor = 'crosshair';
      });

      canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const p = this._localPoint(e);
        const anchorIndex = this.xToIndex(p.x);
        const factor = e.deltaY > 0 ? 1.12 : 1 / 1.12;
        const newBars = Math.max(this.opts.minBarsVisible, Math.min(this.opts.maxBarsVisible, this.view.bars * factor));
        const ratio = (anchorIndex - this.view.offset) / this.view.bars;
        this.view.bars = newBars;
        this.view.offset = anchorIndex - ratio * newBars;
        this._clampView();
        this.invalidate();
        if (this.opts.onViewChange) this.opts.onViewChange(this.view);
      }, { passive: false });

      canvas.addEventListener('dblclick', () => { this.fit(); });

      // Drag & drop from the pattern library
      canvas.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      });
      canvas.addEventListener('drop', (e) => {
        e.preventDefault();
        const patternId = e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('application/x-pattern');
        if (!patternId) return;
        const p = this._localPoint(e);
        if (this.opts.onDropPattern) {
          this.opts.onDropPattern(patternId, {
            index: this.xToIndex(p.x),
            price: this.yToPrice(p.y),
          });
        }
      });

      canvas.addEventListener('mouseleave', () => {
        this.hover = null;
        this.invalidate();
      });
    }

    _clampView() {
      const maxOffset = Math.max(0, this.candles.length - 1);
      this.view.offset = Math.max(-this.view.bars * 0.25, Math.min(maxOffset, this.view.offset));
    }

    /**
     * Apply a drag to a prediction.
     *
     * Everything here works in *price* space, not pixels: canvas y grows
     * downward while price grows upward, so a cursor moving down (p.y grows)
     * must lower the price. The rendered geometry of one template bar is
     *
     *   barAnchor = pred.price + spread * unit * bodyScale
     *   half      = bodyHalf * bodyScale * unit
     *   bodyTop   = barAnchor + half      (higher price)
     *   bodyBottom= barAnchor - half      (lower price)
     *
     * so a handle drag is solved by picking the wanted edge price, deriving
     * half/mid from it, then inverting the formula for pred.price. That keeps
     * the grabbed edge glued to the cursor instead of drifting.
     */
    _applyDrag(e) {
      const drag = this._drag;
      const pred = this.predictions.find((p) => p.id === drag.predId);
      if (!pred) return;
      const p = this._localPoint(e);
      const m = this._metrics();
      const step = m.plotW / this.view.bars;
      // The scale is candle-derived, so an unconstrained target could drag the
      // prediction out of the visible band and out of reach.
      const r = this.priceRange();
      const target = Math.max(r.lo, Math.min(r.hi, this.yToPrice(p.y)));

      if (drag.mode === 'move') {
        const dIndex = Math.round((p.x - drag.startX) / step);
        // Keep every bar of the pattern inside the loaded series.
        const span = Math.max(1, (pred.templateBars && pred.templateBars.length) || 1);
        const maxIndex = Math.max(0, this.candles.length - span);
        pred.index = Math.max(0, Math.min(maxIndex, drag.startIndex + dIndex));
        // Down on screen = lower price: the sign must follow the cursor.
        pred.price = drag.startPrice + (target - this.yToPrice(drag.startY));
        this._afterDrag(pred);
        return;
      }

      const tplBar = drag.startTemplate[drag.startBar];
      if (!tplBar) return;
      const unit = this.unit * (pred.sizeScale == null ? 1 : pred.sizeScale);
      const bodyMidN = (tplBar.bodyTop + tplBar.bodyBottom) / 2;
      const bodyHalfN = Math.abs(tplBar.bodyBottom - tplBar.bodyTop) / 2;
      const upperN = Math.max(0, tplBar.bodyTop - tplBar.wickTop);
      const lowerN = Math.max(0, tplBar.wickBottom - tplBar.bodyBottom);
      const spread = (bodyMidN - 0.5)
        + (drag.startBar - (drag.startTemplate.length - 1) / 2) * 0.55;

      if (drag.mode === 'bodyTop' || drag.mode === 'bodyBottom') {
        const minHalf = unit * 0.005;
        let bodyTop;
        let bodyBottom;
        if (drag.mode === 'bodyTop') {
          bodyBottom = drag.startBarBottom;          // opposite edge stays put
          bodyTop = Math.max(target, bodyBottom + minHalf * 2);
        } else {
          bodyTop = drag.startBarTop;
          bodyBottom = Math.min(target, bodyTop - minHalf * 2);
        }
        const half = Math.max(minHalf, (bodyTop - bodyBottom) / 2);
        const mid = (bodyTop + bodyBottom) / 2;
        const raw = bodyHalfN > 0 ? half / (bodyHalfN * unit) : drag.startBodyScale;
        const newScale = Math.max(0.05, Math.min(2.5, raw));
        pred.bodyScale = newScale;
        // Invert barAnchor so the dragged bar lands exactly on the cursor.
        pred.price = mid - spread * unit * newScale;
      } else if (drag.mode === 'wickTop' || drag.mode === 'wickBottom') {
        const base = drag.mode === 'wickTop' ? drag.startBarTop : drag.startBarBottom;
        const want = drag.mode === 'wickTop' ? (target - base) : (base - target);
        const origLen = (drag.mode === 'wickTop' ? upperN : lowerN) * drag.startWickScale * unit;
        const len = Math.max(0, want);
        const scale = origLen > 0 ? len / origLen : 0;
        pred.wickScale = Math.max(0, Math.min(2.5, drag.startWickScale * scale));
      }
      this._afterDrag(pred);
    }

    _afterDrag(pred) {
      this.invalidate();
      if (this.opts.onPredictionChange) this.opts.onPredictionChange(pred.id, true);
    }

    /**
     * The pattern template is stored raw in `pred.templateBars`; the user's
     * bodyScale / wickScale / sizeScale are applied at render time in
     * predictionGeometry(), so no template rewriting is needed.
     */
  }

  global.CandleChart = CandleChart;
  global.CHART_COLORS = COLORS;
})(window);
