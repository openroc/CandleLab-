/* eslint-disable no-undef */
/**
 * engine.js — shared domain logic (UMD: usable in the browser and in Node).
 *
 * Contains:
 *   1. PATTERNS  — catalog of candlestick patterns with normalized template
 *                  geometry used for the draggable "predicted candle" shapes.
 *   2. detectPatterns() — finds classical patterns inside a real candle series.
 *   3. computeProbabilities() — turns market state + user predictions into
 *                  UP / DOWN / FLAT probabilities with an explanation trail.
 *
 * Normalized geometry convention (per bar, 0..1 inside the template box):
 *   y = 0 is the TOP (highest price), y = 1 is the BOTTOM (lowest price).
 *   bodyTop/bodyBottom  -> the candle body edges
 *   wickTop/wickBottom  -> the wick extremes
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ================================================================== */
  /* 1. Pattern catalog                                                  */
  /* ================================================================== */

  const BAR = (bodyTop, bodyBottom, wickTop, wickBottom) => ({
    bodyTop, bodyBottom, wickTop, wickBottom,
  });

  const PATTERNS = [
    {
      id: 'doji', name: 'Doji', zh: '十字星', group: 'single', bias: 0,
      desc: '开盘价与收盘价几乎相同，多空力量均衡，常见于趋势末端。',
      bars: [BAR(0.48, 0.52, 0.12, 0.88)],
    },
    {
      id: 'hammer', name: 'Hammer', zh: '锤子', group: 'single', bias: 1,
      desc: '下影线长、上影线短，实体位于上部，下方承接力度强。',
      bars: [BAR(0.20, 0.45, 0.15, 0.98)],
    },
    {
      id: 'hanging_man', name: 'Hanging Man', zh: '上吊线', group: 'single', bias: -1,
      desc: '外形与锤子相同，但出现在上涨趋势末端，提示顶部风险。',
      bars: [BAR(0.20, 0.45, 0.15, 0.98)],
    },
    {
      id: 'inverted_hammer', name: 'Inverted Hammer', zh: '倒锤子', group: 'single', bias: 1,
      desc: '上影线长，实体位于下部，试探上方压力后仍有承接。',
      bars: [BAR(0.55, 0.80, 0.02, 0.85)],
    },
    {
      id: 'shooting_star', name: 'Shooting Star', zh: '射击之星', group: 'single', bias: -1,
      desc: '上影线长，实体位于下部，上方抛压明显。',
      bars: [BAR(0.55, 0.80, 0.02, 0.85)],
    },
    {
      id: 'spinning_top', name: 'Spinning Top', zh: '纺锤线', group: 'single', bias: 0,
      desc: '实体较小、上下影线均衡，方向未定。',
      bars: [BAR(0.40, 0.60, 0.20, 0.80)],
    },
    {
      id: 'marubozu', name: 'Marubozu', zh: '光头光脚', group: 'single', bias: 0,
      desc: '几乎无影线的长实体，方向由颜色决定，代表单边强力推动。',
      bars: [BAR(0.12, 0.88, 0.12, 0.88)],
    },
    {
      id: 'bullish_engulfing', name: 'Bullish Engulfing', zh: '看涨吞没', group: 'single', bias: 1,
      desc: '阳线实体完全吞没前一根阴线实体，反转信号。',
      bars: [BAR(0.18, 0.82, 0.10, 0.90)],
    },
    {
      id: 'bearish_engulfing', name: 'Bearish Engulfing', zh: '看跌吞没', group: 'single', bias: -1,
      desc: '阴线实体完全吞没前一根阳线实体，反转信号。',
      bars: [BAR(0.18, 0.82, 0.10, 0.90)],
    },
    {
      id: 'harami', name: 'Harami', zh: '孕线', group: 'single', bias: 0,
      desc: '小实体被前一根大实体包裹，波动收敛，等待方向选择。',
      bars: [BAR(0.35, 0.65, 0.18, 0.82)],
    },
    {
      id: 'piercing_line', name: 'Piercing Line', zh: '贯穿线', group: 'single', bias: 1,
      desc: '阳线收盘价深入前一根阴线实体一半以上，看涨反转。',
      bars: [BAR(0.58, 0.85, 0.45, 0.95)],
    },
    {
      id: 'dark_cloud_cover', name: 'Dark Cloud Cover', zh: '乌云盖顶', group: 'single', bias: -1,
      desc: '阴线收盘价深入前一根阳线实体一半以下，看跌反转。',
      bars: [BAR(0.15, 0.42, 0.05, 0.55)],
    },
    {
      id: 'tweezer_tops', name: 'Tweezer Tops', zh: '平顶', group: 'single', bias: 0,
      desc: '两根 K 线高点几乎相同，双顶雏形。',
      bars: [BAR(0.45, 0.75, 0.04, 0.96)],
    },
    {
      id: 'tweezer_bottoms', name: 'Tweezer Bottoms', zh: '平底', group: 'single', bias: 0,
      desc: '两根 K 线低点几乎相同，双底雏形。',
      bars: [BAR(0.25, 0.55, 0.04, 0.96)],
    },
    {
      id: 'morning_star', name: 'Morning Star', zh: '早晨之星', group: 'triple', bias: 1,
      desc: '大阴线 + 小实体 + 大阳线，三段式底部反转。',
      bars: [BAR(0.18, 0.48, 0.10, 0.56), BAR(0.50, 0.58, 0.42, 0.66), BAR(0.30, 0.70, 0.24, 0.78)],
    },
    {
      id: 'evening_star', name: 'Evening Star', zh: '黄昏之星', group: 'triple', bias: -1,
      desc: '大阳线 + 小实体 + 大阴线，三段式顶部反转。',
      bars: [BAR(0.52, 0.82, 0.44, 0.90), BAR(0.42, 0.50, 0.34, 0.58), BAR(0.30, 0.70, 0.22, 0.76)],
    },
    {
      id: 'three_white_soldiers', name: 'Three White Soldiers', zh: '红三兵', group: 'triple', bias: 1,
      desc: '三根连续阳线逐级抬高，买盘持续进场。',
      bars: [BAR(0.70, 0.92, 0.62, 0.98), BAR(0.46, 0.68, 0.38, 0.74), BAR(0.20, 0.44, 0.12, 0.50)],
    },
    {
      id: 'three_black_crows', name: 'Three Black Crows', zh: '三只乌鸦', group: 'triple', bias: -1,
      desc: '三根连续阴线逐级走低，卖压持续释放。',
      bars: [BAR(0.16, 0.38, 0.06, 0.46), BAR(0.42, 0.64, 0.32, 0.72), BAR(0.68, 0.90, 0.56, 0.96)],
    },
    {
      id: 'rising_three_methods', name: 'Rising Three Methods', zh: '上升三法', group: 'triple', bias: 1,
      desc: '上升趋势中的一次小幅回调整理，趋势延续。',
      bars: [BAR(0.62, 0.86, 0.54, 0.92), BAR(0.50, 0.66, 0.42, 0.72), BAR(0.20, 0.46, 0.12, 0.54)],
    },
    {
      id: 'falling_three_methods', name: 'Falling Three Methods', zh: '下降三法', group: 'triple', bias: -1,
      desc: '下降趋势中的一次小幅反弹整理，趋势延续。',
      bars: [BAR(0.14, 0.38, 0.08, 0.48), BAR(0.34, 0.50, 0.28, 0.58), BAR(0.54, 0.80, 0.46, 0.88)],
    },
  ];

  const PATTERN_BY_ID = new Map(PATTERNS.map((p) => [p.id, p]));

  /* ================================================================== */
  /* 2. Indicator helpers                                                */
  /* ================================================================== */

  function sma(values, period) {
    const out = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  function ema(values, period) {
    const out = new Array(values.length).fill(null);
    if (!values.length) return out;
    const k = 2 / (period + 1);
    let prev = values[0];
    out[0] = prev;
    for (let i = 1; i < values.length; i++) {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  function trueRanges(candles) {
    const tr = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (i === 0) {
        tr.push(c.h - c.l);
        continue;
      }
      const prev = candles[i - 1].c;
      tr.push(Math.max(c.h - c.l, Math.abs(c.h - prev), Math.abs(c.l - prev)));
    }
    return tr;
  }

  function atr(candles, period = 14) {
    const tr = trueRanges(candles);
    return sma(tr, Math.min(period, tr.length)).filter((v) => v != null);
  }

  function rsi(closes, period = 14) {
    if (closes.length < 2) return 50;
    let gain = 0;
    let loss = 0;
    const n = Math.min(period, closes.length - 1);
    for (let i = closes.length - n; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      if (d >= 0) gain += d; else loss -= d;
    }
    if (loss === 0) return 100;
    const rs = gain / n / (loss / n);
    return 100 - 100 / (1 + rs);
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function percentileRank(arr, value) {
    if (!arr.length) return 0.5;
    let below = 0;
    for (const v of arr) if (v < value) below++;
    return below / arr.length;
  }

  /* ================================================================== */
  /* 3. Pattern detection on real candles                                */
  /* ================================================================== */

  const bodyTop = (c) => Math.max(c.o, c.c);
  const bodyBottom = (c) => Math.min(c.o, c.c);
  const bodySize = (c) => Math.abs(c.o - c.c);
  const range = (c) => Math.max(c.h - c.l, 1e-12);
  const upperWick = (c) => c.h - bodyTop(c);
  const lowerWick = (c) => bodyBottom(c) - c.l;

  function detectPatterns(candles) {
    const found = [];
    const n = candles.length;
    if (n < 3) return found;

    const avgBody = candles.slice(Math.max(0, n - 20)).map(bodySize);
    const meanBody = avgBody.reduce((a, b) => a + b, 0) / (avgBody.length || 1);

    for (let i = 1; i < n; i++) {
      const c = candles[i];
      const p = candles[i - 1];
      const bs = bodySize(c);
      const rs = range(c);
      const uw = upperWick(c);
      const lw = lowerWick(c);
      const isBull = c.c > c.o;
      const isBear = c.c < c.o;
      const pBull = p.c > p.o;
      const pBear = p.c < p.o;

      // Doji / spinning top
      if (bs <= rs * 0.08 && rs > 0) {
        found.push({ index: i, id: 'doji', dir: 0 });
      } else if (bs <= rs * 0.25 && uw > bs && lw > bs) {
        found.push({ index: i, id: 'spinning_top', dir: 0 });
      }

      // Hammer / hanging man / inverted hammer / shooting star
      if (lw >= 2 * bs && uw <= bs * 0.6 && bs > 0) {
        const uptrend = i > 20 && candles[i - 20].c < candles[i - 2].c;
        found.push({ index: i, id: uptrend ? 'hanging_man' : 'hammer', dir: uptrend ? -1 : 1 });
      }
      if (uw >= 2 * bs && lw <= bs * 0.6 && bs > 0) {
        const uptrend = i > 20 && candles[i - 20].c < candles[i - 2].c;
        found.push({ index: i, id: uptrend ? 'shooting_star' : 'inverted_hammer', dir: uptrend ? -1 : 1 });
      }

      // Marubozu
      if (bs > rs * 0.9 && bs > meanBody * 1.6) {
        found.push({ index: i, id: 'marubozu', dir: isBull ? 1 : -1 });
      }

      // Engulfing / harami / piercing / dark cloud
      if (pBear && isBull && bodyTop(c) >= bodyTop(p) && bodyBottom(c) <= bodyBottom(p) && bs > bodySize(p)) {
        found.push({ index: i, id: 'bullish_engulfing', dir: 1 });
      }
      if (pBull && isBear && bodyTop(c) >= bodyTop(p) && bodyBottom(c) <= bodyBottom(p) && bs > bodySize(p)) {
        found.push({ index: i, id: 'bearish_engulfing', dir: -1 });
      }
      if (pBull && isBear && bodyTop(c) <= bodyTop(p) && bodyBottom(c) >= bodyBottom(p) && bs < bodySize(p)) {
        found.push({ index: i, id: 'harami', dir: 0 });
      }
      if (pBear && isBull && c.c > p.o && c.c < bodyTop(p) && c.o < bodyBottom(p)) {
        found.push({ index: i, id: 'piercing_line', dir: 1 });
      }
      if (pBull && isBear && c.c < p.o && c.c > bodyBottom(p) && c.o > bodyTop(p)) {
        found.push({ index: i, id: 'dark_cloud_cover', dir: -1 });
      }

      // Tweezers
      if (Math.abs(c.h - p.h) <= rs * 0.05 && bodySize(p) > rs * 0.1) {
        found.push({ index: i, id: 'tweezer_tops', dir: 0 });
      }
      if (Math.abs(c.l - p.l) <= rs * 0.05 && bodySize(p) > rs * 0.1) {
        found.push({ index: i, id: 'tweezer_bottoms', dir: 0 });
      }
    }

    // Triple patterns
    for (let i = 2; i < n; i++) {
      const a = candles[i - 2];
      const b = candles[i - 1];
      const c = candles[i];
      const aBear = a.c < a.o;
      const aBull = a.c > a.o;
      const bBear = b.c < b.o;
      const bBull = b.c > b.o;
      const cBull = c.c > c.o;
      const cBear = c.c < c.o;
      const smallMiddle = bodySize(b) < bodySize(a) * 0.45 && bodySize(b) < bodySize(c) * 0.45;
      const solid = (x) => bodySize(x) > range(x) * 0.5 && bodySize(x) > meanBody * 0.8;

      if (aBear && smallMiddle && cBull && c.c > (a.o + a.c) / 2 && bodySize(c) > bodySize(a)) {
        found.push({ index: i, id: 'morning_star', dir: 1 });
      }
      if (aBull && smallMiddle && cBear && c.c < (a.o + a.c) / 2 && bodySize(c) > bodySize(a)) {
        found.push({ index: i, id: 'evening_star', dir: -1 });
      }
      // Soldiers / crows need three solid bodies with a clean staircase of closes.
      if (aBull && bBull && cBull && solid(a) && solid(b) && solid(c)
        && c.c > b.c && b.c > a.c
        && b.o <= a.c && c.o <= b.c) {
        found.push({ index: i, id: 'three_white_soldiers', dir: 1 });
      }
      if (aBear && bBear && cBear && solid(a) && solid(b) && solid(c)
        && c.c < b.c && b.c < a.c
        && b.o >= a.c && c.o >= b.c) {
        found.push({ index: i, id: 'three_black_crows', dir: -1 });
      }
    }

    return found.filter(Boolean);
  }

  /* ================================================================== */
  /* 4. Probability engine                                               */
  /* ================================================================== */

  /**
   * Market state features derived from the candle series.
   */
  function computeState(candles) {
    const closes = candles.map((c) => c.c);
    const last = candles[candles.length - 1];
    const emaFast = ema(closes, 12);
    const emaSlow = ema(closes, 26);
    const atrSeries = atr(candles, 14);
    const atrLast = atrSeries[atrSeries.length - 1] || 1e-9;
    const volRank = percentileRank(atrSeries, atrLast);

    const fast = emaFast[emaFast.length - 1];
    const slow = emaSlow[emaSlow.length - 1];
    const slope = (fast - slow) / atrLast;

    const rsi14 = rsi(closes, 14);

    const lookback = candles.slice(Math.max(0, candles.length - 60));
    const hi = Math.max(...lookback.map((c) => c.h));
    const lo = Math.min(...lookback.map((c) => c.l));
    const position = (last.c - lo) / Math.max(hi - lo, 1e-9);

    const volAvg20 = candles.slice(Math.max(0, candles.length - 20)).reduce((a, c) => a + c.v, 0) /
      Math.min(20, candles.length);
    const volAvg5 = candles.slice(Math.max(0, candles.length - 5)).reduce((a, c) => a + c.v, 0) /
      Math.min(5, candles.length);
    const volRatio = volAvg20 > 0 ? volAvg5 / volAvg20 : 1;

    const base =
      0.45 * Math.tanh(slope * 1.6) +
      -0.22 * Math.tanh((rsi14 - 50) / 11) +
      0.20 * (0.5 - position) * 2 * 0.5 +
      0.13 * Math.tanh((volRatio - 1) * 1.4) * Math.tanh(slope * 2);

    return {
      slope, rsi14, position, volRatio, volRank, atr: atrLast,
      emaFast: fast, emaSlow: slow, base: clamp(base, -1, 1),
      rangeHigh: hi, rangeLow: lo,
    };
  }

  /**
   * Score a single user prediction.
   * @param {object} pred  {id, patternId, direction, bars:[{bodyTop,bodyBottom,wickTop,wickBottom,scale}], price, index}
   * @param {object} state from computeState()
   */
  function scorePrediction(pred, state) {
    const template = PATTERN_BY_ID.get(pred.patternId);
    const dir = pred.direction === 'bear' ? -1 : 1;
    const notes = [];

    // Shape: derived from the *user-adjusted* geometry, not just the template.
    let shape = 0;
    let upper = 0;
    let lower = 0;
    let body = 0;
    for (const bar of pred.bars || []) {
      const h = Math.abs(bar.bodyBottom - bar.bodyTop);
      const uw = Math.max(0, bar.bodyTop - bar.wickTop);
      const lw = Math.max(0, bar.wickBottom - bar.bodyBottom);
      body += h;
      upper += uw;
      lower += lw;
    }
    const bars = (pred.bars || []).length || 1;
    body /= bars; upper /= bars; lower /= bars;

    shape += (lower - upper) * 2.4;                       // long lower wick = buying
    shape += dir * body * 1.6;                            // direction of the body
    if (body < 0.06) { shape *= 0.55; notes.push('实体接近零（十字形）→ 信号减弱'); }
    if (upper < 0.02 && lower < 0.02 && body > 0.5) notes.push('光头光脚 → 趋势延续型信号');

    // Template semantics vs. the user-chosen direction.
    if (template && template.bias !== 0) {
      if (Math.sign(template.bias) !== dir) {
        shape *= 0.75;
        notes.push(`形态「${template.zh}」本义偏${template.bias > 0 ? '多' : '空'}，与所选方向冲突 → 权重下调`);
      } else {
        shape *= 1.15;
        notes.push(`形态「${template.zh}」与所选方向一致 → 权重上调`);
      }
    }

    // Context: where in the recent range is the prediction placed?
    const span = Math.max(state.rangeHigh - state.rangeLow, 1e-9);
    const rel = (pred.price - state.rangeLow) / span;
    let ctx = 1;
    if (dir > 0 && rel < 0.3) { ctx = 1.35; notes.push('预测出现在区间下沿 → 反弹概率放大'); }
    else if (dir > 0 && rel > 0.7) { ctx = 0.7; notes.push('预测出现在区间上沿 → 追涨概率下调'); }
    else if (dir < 0 && rel > 0.7) { ctx = 1.35; notes.push('预测出现在区间上沿 → 回落概率放大'); }
    else if (dir < 0 && rel < 0.3) { ctx = 0.7; notes.push('预测出现在区间下沿 → 杀跌概率下调'); }

    const contribution = clamp(shape * ctx, -1.6, 1.6);
    return { contribution, notes, shape, ctx, rel };
  }

  /**
   * Full probability computation.
   * @returns {{up:number,down:number,flat:number,score:number,state:object,contributions:Array}}
   */
  function computeProbabilities(candles, predictions) {
    const list = (predictions || []).filter(Boolean);
    if (!candles || candles.length < 5) {
      return { up: 33.3, down: 33.3, flat: 33.4, score: 0, state: null, contributions: [] };
    }
    const state = computeState(candles);

    let total = 0;
    const contributions = list.map((pred) => {
      const s = scorePrediction(pred, state);
      total += s.contribution;
      return {
        id: pred.id,
        patternId: pred.patternId,
        label: (PATTERN_BY_ID.get(pred.patternId) || {}).zh || pred.patternId,
        direction: pred.direction,
        contribution: s.contribution,
        notes: s.notes,
      };
    });

    // The score sums the individual contributions and clamps the sum, so a
    // single prediction can never dominate. (An earlier `consensus` average
    // was computed here but never fed into the score — it was dead weight
    // and has been removed rather than silently changing the model.)
    const bounded = clamp(total, -2.2, 2.2);
    const score = Math.tanh(0.55 * state.base + 0.62 * bounded);

    const k = 3.1;
    const rawUp = 1 / (1 + Math.exp(-score * k));
    const flatMass = clamp(
      0.46 - 0.52 * Math.abs(score) + 0.10 * state.volRank + (list.length ? 0 : 0.14),
      0.04, 0.78,
    );
    let up = (1 - flatMass) * rawUp;
    let down = (1 - flatMass) * (1 - rawUp);
    let flat = flatMass;

    // Round while keeping the total at 100.
    up = Math.round(up * 1000) / 10;
    down = Math.round(down * 1000) / 10;
    flat = Math.round((100 - up - down) * 10) / 10;

    return {
      up, down, flat,
      score,
      state: {
        slope: state.slope,
        rsi14: state.rsi14,
        position: state.position,
        volRatio: state.volRatio,
        volRank: state.volRank,
        base: state.base,
      },
      contributions,
    };
  }

  /* ================================================================== */
  /* 5. Shared payload helpers                                           */
  /* ================================================================== */

  /**
   * Normalized (0..1) bars with the user's scale settings applied.
   *
   * Lives in the shared engine (not in the browser glue) so the panel and
   * the server-side cross-check can never disagree about what a prediction
   * looks like.
   */
  function effectiveBars(pred) {
    if (!pred || !Array.isArray(pred.templateBars)) return [];
    const bodyScale = pred.bodyScale == null ? 1 : pred.bodyScale;
    const wickScale = pred.wickScale == null ? 1 : pred.wickScale;
    return pred.templateBars.map((b) => {
      const mid = (b.bodyTop + b.bodyBottom) / 2;
      const half = Math.abs(b.bodyBottom - b.bodyTop) / 2 * bodyScale;
      const bodyTop = mid + half;
      const bodyBottom = mid - half;
      const upper = Math.max(0, b.bodyTop - b.wickTop) * wickScale;
      const lower = Math.max(0, b.wickBottom - b.bodyBottom) * wickScale;
      return { bodyTop, bodyBottom, wickTop: bodyTop - upper, wickBottom: bodyBottom + lower };
    });
  }

  /**
   * Build the payload consumed by computeProbabilities().
   *
   * `priceOf` resolves the price a prediction is anchored at. The browser
   * passes the *drawn* price (the body midpoint of the first bar), so the
   * probability panel and the "server check" button evaluate exactly the
   * same numbers instead of two different interpretations of one prediction.
   */
  function buildPayload(predictions, priceOf) {
    return (predictions || []).filter(Boolean).map((pred) => ({
      id: pred.id,
      patternId: pred.patternId,
      direction: pred.direction,
      price: priceOf ? priceOf(pred) : Number(pred.price),
      bars: effectiveBars(pred),
    }));
  }

  return {
    PATTERNS,
    PATTERN_BY_ID,
    detectPatterns,
    computeProbabilities,
    computeState,
    scorePrediction,
    effectiveBars,
    buildPayload,
  };
});
