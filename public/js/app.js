/* eslint-disable no-undef */
/**
 * app.js — application glue: data loading, pattern library, inspector,
 * probability panel and chart wiring.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const Engine = window.Engine;

  /**
   * Build an element and set its text.
   *
   * Every value that reaches the DOM comes from an external source (the
   * exchange symbol list, the ticker, the candle series), so it is written as
   * text content only — never as markup.
   */
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d', '3d', '1w'];

  const state = {
    symbol: 'BTCUSDT',
    interval: '1h',
    candles: [],
    predictions: [],
    selectedId: null,
    detections: [],
    seq: 0,
    loading: false,
  };

  const chart = new window.CandleChart($('chart'), {
    onDropPattern: (patternId, pos) => addPrediction(patternId, pos),
    onPredictionChange: () => {
      syncInspector();
      scheduleProbabilities();
    },
  });

  /* ------------------------------------------------------------------ */
  /* Data                                                                */
  /* ------------------------------------------------------------------ */

  async function api(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`${path} -> ${res.status}`);
    return res.json();
  }

  async function loadCandles(keepView) {
    state.loading = true;
    setStatus('加载行情…');
    try {
      const data = await api(`/api/candles?symbol=${encodeURIComponent(state.symbol)}&interval=${state.interval}&limit=400`);
      state.candles = data.candles || [];
      chart.setCandles(state.candles, keepView);
      const badge = $('sourceBadge');
      badge.textContent = data.source === 'binance' ? 'Binance 实时行情' : '离线合成数据';
      badge.className = 'badge ' + (data.source === 'binance' ? 'live' : 'offline');
      state.detections = safeDetect(state.candles);
      chart.setDetections(state.detections);
      renderDetections();
      if (!keepView) {
        chart.fit();
        chart.scrollToEnd();
      }
      const note = statusNote;
      statusNote = '';
      setStatus(`${state.candles.length} 根 K 线 · ${state.symbol} · ${state.interval}${note ? ' · ' + note : ''}`);
      updateLegend();
      scheduleProbabilities();
    } catch (err) {
      setStatus('行情加载失败：' + err.message);
    } finally {
      state.loading = false;
      loadTicker();
    }
  }

  async function loadTicker() {
    try {
      const data = await api(`/api/ticker?symbol=${encodeURIComponent(state.symbol)}`);
      const t = data.ticker;
      if (!t) return;
      $('tickerPrice').textContent = formatPrice(t.last);
      const chg = $('tickerChange');
      chg.textContent = (t.changePct >= 0 ? '+' : '') + t.changePct.toFixed(2) + '%';
      chg.className = 'ticker-change ' + (t.changePct >= 0 ? 'up' : 'down');
    } catch { /* ticker is best-effort */ }
  }

  function setStatus(text) { $('statusText').textContent = text; }

  /** Extra note appended to the next status line (e.g. "预测已清空"). */
  let statusNote = '';

  /** Detection must never break the chart; degrade to an empty list. */
  function safeDetect(candles) {
    try {
      return Engine.detectPatterns(candles) || [];
    } catch (err) {
      console.error('detectPatterns failed', err);
      return [];
    }
  }

  function formatPrice(p) {
    const abs = Math.abs(p);
    if (abs >= 1000) return p.toFixed(2);
    if (abs >= 1) return p.toFixed(4);
    return p.toFixed(6);
  }

  function updateLegend() {
    const last = state.candles[state.candles.length - 1];
    if (!last) return;
    const prev = state.candles[state.candles.length - 2] || last;
    const up = last.c >= last.o;
    const legend = $('chartLegend');
    legend.textContent = '';
    legend.appendChild(el('span', up ? 'up' : 'down', `${up ? '▲' : '▼'} ${up ? '涨' : '跌'}`));
    legend.appendChild(el('span', '', `O ${formatPrice(last.o)} · H ${formatPrice(last.h)} · L ${formatPrice(last.l)} · C ${formatPrice(last.c)}`));
    legend.appendChild(el('span', '', `量 ${last.v.toFixed(2)}`));
    legend.appendChild(el('span', '', `前收 ${formatPrice(prev.c)}`));
  }

  /* ------------------------------------------------------------------ */
  /* Pattern library                                                     */
  /* ------------------------------------------------------------------ */

  function renderPatternList(filter) {
    const ul = $('patternList');
    const q = (filter || '').trim().toLowerCase();
    const items = Engine.PATTERNS.filter((p) => {
      if (!q) return true;
      return p.name.toLowerCase().includes(q)
        || p.zh.includes(q)
        || p.id.includes(q)
        || p.desc.includes(q);
    });
    $('patternCount').textContent = `${items.length} / ${Engine.PATTERNS.length}`;
    ul.textContent = '';
    for (const p of items) {
      const li = el('li', 'pattern-item');
      li.dataset.pattern = p.id;
      const biasCls = p.bias > 0 ? 'bull' : p.bias < 0 ? 'bear' : '';
      const biasTxt = p.bias > 0 ? '偏多' : p.bias < 0 ? '偏空' : '中性';
      const nameZh = el('div', 'p-name');
      nameZh.appendChild(el('span', 'p-zh', p.zh));
      nameZh.appendChild(el('span', `p-bias ${biasCls}`, biasTxt));
      const nameEn = el('div', 'p-name');
      nameEn.appendChild(el('span', 'p-en', p.name));
      li.appendChild(nameZh);
      li.appendChild(nameEn);
      li.appendChild(el('div', 'p-desc', p.desc));
      li.addEventListener('pointerdown', (e) => startPatternDrag(e, p, li));
      li.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        const last = state.candles.length - 1;
        addPrediction(p.id, { index: last, price: last >= 0 ? state.candles[last].c : 100 });
      });
      li.tabIndex = 0;
      ul.appendChild(li);
    }
  }

  /**
   * Pointer-driven drag from the pattern library onto the chart.
   * A floating ghost follows the cursor and the chart shows a live preview
   * of the template at the hovered position.
   */
  function startPatternDrag(evt, pattern, itemEl) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    const canvas = $('chart');
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = `${pattern.zh} · ${pattern.name}`;
    document.body.appendChild(ghost);

    let overChart = false;
    let moved = false;
    const startX = evt.clientX;
    const startY = evt.clientY;
    const move = (e) => {
      if (Math.abs(e.clientX - startX) > 4 || Math.abs(e.clientY - startY) > 4) moved = true;
      ghost.style.left = (e.clientX + 14) + 'px';
      ghost.style.top = (e.clientY + 14) + 'px';
      const rect = canvas.getBoundingClientRect();
      const inside = e.clientX >= rect.left && e.clientX <= rect.right
        && e.clientY >= rect.top && e.clientY <= rect.bottom;
      overChart = inside;
      if (inside) {
        const index = chart.xToIndex(e.clientX - rect.left);
        const price = chart.yToPrice(e.clientY - rect.top);
        chart.setPreview({ patternId: pattern.id, index, price });
        ghost.classList.add('valid');
      } else {
        chart.setPreview(null);
        ghost.classList.remove('valid');
      }
    };
    const up = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      ghost.remove();
      chart.setPreview(null);
      itemEl.classList.remove('dragging');
      if (!moved) {
        // A plain click: place the pattern on the newest candle.
        const last = state.candles.length - 1;
        addPrediction(pattern.id, { index: last, price: last >= 0 ? state.candles[last].c : 100 });
        return;
      }
      if (!overChart) return;
      const rect = canvas.getBoundingClientRect();
      const index = chart.xToIndex(e.clientX - rect.left);
      const price = chart.yToPrice(e.clientY - rect.top);
      addPrediction(pattern.id, { index, price });
    };
    itemEl.classList.add('dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    move(evt);
  }

  /* ------------------------------------------------------------------ */
  /* Predictions                                                         */
  /* ------------------------------------------------------------------ */

  function addPrediction(patternId, pos) {
    const tpl = Engine.PATTERN_BY_ID.get(patternId);
    if (!tpl) return null;
    // Multi-bar patterns must fit inside the loaded series, otherwise their
    // later bars are drawn past the right edge of the canvas (invisible and
    // impossible to grab).
    const span = Math.max(1, tpl.bars.length);
    const maxIndex = Math.max(0, state.candles.length - span);
    const index = Math.max(0, Math.min(maxIndex, Math.round(pos.index)));
    const price = pos.price != null ? pos.price : (state.candles[index] ? state.candles[index].c : 100);
    const pred = {
      id: 'p' + (++state.seq),
      patternId,
      index,
      price,
      direction: tpl.bias >= 0 ? 'bull' : 'bear',
      bodyScale: 1,
      wickScale: 1,
      sizeScale: 1,
      templateBars: JSON.parse(JSON.stringify(tpl.bars)),
    };
    state.predictions.push(pred);
    state.selectedId = pred.id;
    chart.setPredictions(state.predictions);
    chart.select(pred.id);
    syncInspector();
    scheduleProbabilities();
    return pred;
  }

  function removePrediction(id) {
    state.predictions = state.predictions.filter((p) => p.id !== id);
    if (state.selectedId === id) state.selectedId = state.predictions.length ? state.predictions[state.predictions.length - 1].id : null;
    chart.setPredictions(state.predictions);
    chart.select(state.selectedId);
    syncInspector();
    scheduleProbabilities();
  }

  function selectedPrediction() {
    return state.predictions.find((p) => p.id === state.selectedId) || null;
  }

  /** Normalized (0..1) bars with the user's scale settings applied. */
  function effectiveBars(pred) {
    return Engine.effectiveBars(pred);
  }

  /**
   * The price a prediction is actually drawn at: the body midpoint of its
   * first bar. The probability panel and the server cross-check MUST use
   * this value — using the raw anchor instead makes the two disagree.
   */
  function predictionPrice(pred) {
    const geo = chart.predictionGeometry(pred);
    if (!geo || !geo.bars.length) return pred.price;
    const b = geo.bars[0];
    return (b.bodyTop + b.bodyBottom) / 2;
  }

  /** One payload builder for the panel and for the server check. */
  function predictionPayload() {
    return Engine.buildPayload(state.predictions, predictionPrice);
  }

  /** Number of bars a pattern occupies on the chart. */
  function patternSpan(pred) {
    const tpl = Engine.PATTERN_BY_ID.get(pred.patternId);
    return Math.max(1, tpl ? tpl.bars.length : 1);
  }

  /** Clear every prediction (used by the button and by symbol/interval switches). */
  function clearPredictions() {
    state.predictions = [];
    state.selectedId = null;
    chart.setPredictions(state.predictions);
    chart.select(null);
    syncInspector();
    scheduleProbabilities();
  }

  /* ------------------------------------------------------------------ */
  /* Inspector                                                           */
  /* ------------------------------------------------------------------ */

  function syncInspector() {
    const pred = selectedPrediction();
    const nameEl = $('selectedName');
    const subEl = $('selectedSub');
    if (!pred) {
      nameEl.textContent = '未选中';
      subEl.textContent = '从左侧形态库拖一个形态到图表上';
      ['bodyScale', 'wickScale', 'sizeScale', 'timeIndex'].forEach((id) => { $(id).disabled = true; });
      document.querySelectorAll('#directionToggle button').forEach((b) => { b.disabled = true; });
      return;
    }
    const tpl = Engine.PATTERN_BY_ID.get(pred.patternId);
    nameEl.textContent = `${tpl.zh} · ${tpl.name}`;
    const c = state.candles[pred.index];
    subEl.textContent = c
      ? `位置 ${new Date(c.t).toLocaleString('zh-CN', { hour12: false })} · 锚定价 ${formatPrice(pred.price)}`
      : `锚定价 ${formatPrice(pred.price)}`;
    ['bodyScale', 'wickScale', 'sizeScale', 'timeIndex'].forEach((id) => { $(id).disabled = false; });
    document.querySelectorAll('#directionToggle button').forEach((b) => { b.disabled = false; });

    $('bodyScale').value = pred.bodyScale;
    $('wickScale').value = pred.wickScale;
    $('sizeScale').value = pred.sizeScale;
    $('bodyScaleVal').textContent = Number(pred.bodyScale).toFixed(2) + '×';
    $('wickScaleVal').textContent = Number(pred.wickScale).toFixed(2) + '×';
    $('sizeScaleVal').textContent = Number(pred.sizeScale).toFixed(2) + '×';

    // The whole pattern has to stay inside the loaded series.
    const max = Math.max(0, state.candles.length - patternSpan(pred));
    $('timeIndex').max = String(max);
    $('timeIndex').value = String(Math.min(max, pred.index));
    $('timeIndexVal').textContent = c ? new Date(c.t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '--';

    document.querySelectorAll('#directionToggle button').forEach((b) => {
      b.classList.toggle('active', b.dataset.dir === pred.direction);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Probabilities                                                       */
  /* ------------------------------------------------------------------ */

  let probTimer = 0;
  function scheduleProbabilities() {
    if (probTimer) cancelAnimationFrame(probTimer);
    probTimer = requestAnimationFrame(() => {
      probTimer = 0;
      renderProbabilities();
    });
  }

  function renderProbabilities() {
    const payload = predictionPayload();

    const result = Engine.computeProbabilities(state.candles, payload);
    $('probUpFill').style.width = result.up + '%';
    $('probDownFill').style.width = result.down + '%';
    $('probFlatFill').style.width = result.flat + '%';
    $('probUpVal').textContent = result.up.toFixed(1) + '%';
    $('probDownVal').textContent = result.down.toFixed(1) + '%';
    $('probFlatVal').textContent = result.flat.toFixed(1) + '%';
    $('scoreVal').textContent = (result.score >= 0 ? '+' : '') + result.score.toFixed(2);

    const verdict = $('verdict');
    if (!state.predictions.length) {
      verdict.textContent = '未放置预测';
      verdict.style.color = 'var(--text-dim)';
    } else if (result.score > 0.15) {
      verdict.textContent = '偏多';
      verdict.style.color = 'var(--bull)';
    } else if (result.score < -0.15) {
      verdict.textContent = '偏空';
      verdict.style.color = 'var(--bear)';
    } else {
      verdict.textContent = '中性 / 横盘';
      verdict.style.color = 'var(--flat)';
    }

    const list = $('explainList');
    list.textContent = '';
    if (result.state) {
      const s = result.state;
      const li = el('li');
      li.appendChild(document.createTextNode('市场状态：趋势斜率 '));
      li.appendChild(el('b', '', s.slope.toFixed(3)));
      li.appendChild(document.createTextNode(
        ` · RSI ${s.rsi14.toFixed(0)} · 区间位置 ${(s.position * 100).toFixed(0)}% · 量比 ${s.volRatio.toFixed(2)}`,
      ));
      list.appendChild(li);
    }
    for (const c of result.contributions) {
      const li = el('li');
      const sign = c.contribution >= 0 ? '+' : '';
      li.appendChild(el('span', 'c-title', c.label));
      li.appendChild(el('span', c.contribution >= 0 ? 'c-pos' : 'c-neg', `${sign}${c.contribution.toFixed(2)}`));
      if (c.notes.length) li.appendChild(el('div', '', c.notes.join('；')));
      list.appendChild(li);
    }
    if (!result.contributions.length) {
      const li = document.createElement('li');
      li.textContent = '放置预测 K 线后，这里会给出每条预测对方向的贡献与原因。';
      list.appendChild(li);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Detections                                                          */
  /* ------------------------------------------------------------------ */

  function renderDetections() {
    const ul = $('detectList');
    $('detectCount').textContent = state.detections.length;
    ul.textContent = '';
    const recent = state.detections.slice(-60).reverse();
    for (const d of recent) {
      const tpl = Engine.PATTERN_BY_ID.get(d.id);
      const li = el('li');
      const dirTxt = d.dir > 0 ? '看涨' : d.dir < 0 ? '看跌' : '中性';
      const cls = d.dir > 0 ? 'c-pos' : d.dir < 0 ? 'c-neg' : '';
      li.appendChild(el('span', '', tpl ? tpl.zh : d.id));
      li.appendChild(el('span', `d-dir ${cls}`, dirTxt));
      li.addEventListener('click', () => {
        chart.view.offset = Math.max(0, d.index - Math.floor(chart.view.bars / 2));
        chart.invalidate();
      });
      ul.appendChild(li);
    }
    if (!recent.length) {
      const li = document.createElement('li');
      li.textContent = '未检测到经典形态。';
      ul.appendChild(li);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Top bar                                                             */
  /* ------------------------------------------------------------------ */

  function renderIntervalTabs() {
    const wrap = $('intervalTabs');
    wrap.textContent = '';
    for (const iv of INTERVALS) {
      const b = document.createElement('button');
      b.textContent = iv;
      b.className = iv === state.interval ? 'active' : '';
      b.addEventListener('click', () => {
        if (iv === state.interval) return;
        state.interval = iv;
        renderIntervalTabs();
        // Predictions are priced in the old series' currency; keeping them
        // would evaluate stale prices against the new candles.
        clearPredictions();
        statusNote = '预测已清空';
        loadCandles(false);
      });
      wrap.appendChild(b);
    }
  }

  let symbolCache = [];
  async function searchSymbols(q) {
    try {
      const data = await api('/api/symbols?q=' + encodeURIComponent(q || ''));
      symbolCache = data.symbols || [];
      renderSymbolDropdown();
    } catch {
      symbolCache = [];
    }
  }

  function renderSymbolDropdown() {
    const dd = $('symbolDropdown');
    if (!symbolCache.length) { dd.hidden = true; return; }
    dd.hidden = false;
    dd.textContent = '';
    for (const s of symbolCache) {
      const row = el('div');
      row.appendChild(el('span', 'sym', s.symbol));
      row.appendChild(el('span', 'meta', `${s.base}/${s.quote}`));
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (s.symbol === state.symbol) { dd.hidden = true; return; }
        state.symbol = s.symbol;
        $('symbolInput').value = s.symbol;
        dd.hidden = true;
        clearPredictions();
        statusNote = '预测已清空';
        loadCandles(false);
      });
      dd.appendChild(row);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Controls                                                            */
  /* ------------------------------------------------------------------ */

  function bindControls() {
    $('patternSearch').addEventListener('input', (e) => renderPatternList(e.target.value));

    $('symbolInput').addEventListener('focus', () => searchSymbols($('symbolInput').value.trim()));
    $('symbolInput').addEventListener('input', (e) => searchSymbols(e.target.value.trim()));
    $('symbolInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const v = $('symbolInput').value.trim().toUpperCase();
        if (v) {
          const changed = v !== state.symbol;
          state.symbol = v;
          $('symbolDropdown').hidden = true;
          if (changed) {
            clearPredictions();
            statusNote = '预测已清空';
          }
          loadCandles(false);
        }
      }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.symbol-search')) $('symbolDropdown').hidden = true;
    });

    $('refreshBtn').addEventListener('click', () => loadCandles(false));
    $('fitBtn').addEventListener('click', () => chart.fit());
    $('endBtn').addEventListener('click', () => chart.scrollToEnd());
    $('clearBtn').addEventListener('click', () => {
      clearPredictions();
    });

    document.querySelectorAll('[data-layer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const layer = btn.dataset.layer;
        const map = { grid: 'showGrid', volume: 'showVolume', crosshair: 'showCrosshair', detections: 'showDetections' };
        const key = map[layer];
        chart.setOption(key, !chart.opts[key]);
        btn.classList.toggle('active', chart.opts[key]);
      });
    });

    document.querySelectorAll('#directionToggle button').forEach((b) => {
      b.addEventListener('click', () => {
        const pred = selectedPrediction();
        if (!pred) return;
        pred.direction = b.dataset.dir;
        chart.setPredictions(state.predictions);
        syncInspector();
        scheduleProbabilities();
      });
    });

    const bindScale = (id, outId, key) => {
      $(id).addEventListener('input', (e) => {
        const pred = selectedPrediction();
        const v = Number(e.target.value);
        $(outId).textContent = v.toFixed(2) + (key === 'sizeScale' ? '×' : '×');
        if (pred) {
          pred[key] = v;
          chart.setPredictions(state.predictions);
          scheduleProbabilities();
        }
      });
    };
    bindScale('bodyScale', 'bodyScaleVal', 'bodyScale');
    bindScale('wickScale', 'wickScaleVal', 'wickScale');
    bindScale('sizeScale', 'sizeScaleVal', 'sizeScale');

    $('timeIndex').addEventListener('input', (e) => {
      const pred = selectedPrediction();
      if (!pred) return;
      pred.index = Number(e.target.value);
      chart.setPredictions(state.predictions);
      syncInspector();
      scheduleProbabilities();
    });

    $('candleWidth').addEventListener('input', (e) => {
      chart.setOption('candleWidthRatio', Number(e.target.value));
      $('candleWidthVal').textContent = Number(e.target.value).toFixed(2);
    });

    $('themeSelect').addEventListener('change', (e) => chart.setOption('theme', e.target.value));
    $('hollowBull').addEventListener('change', (e) => chart.setOption('hollowBull', e.target.checked));

    $('serverCheck').addEventListener('click', async () => {
      const btn = $('serverCheck');
      btn.disabled = true;
      btn.textContent = '复核中…';
      try {
        const payload = predictionPayload();
        const res = await fetch('/api/predict', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ candles: state.candles, predictions: payload }),
        });
        const data = await res.json();
        const r = data.result;
        $('probUpVal').textContent = r.up.toFixed(1) + '%';
        $('probDownVal').textContent = r.down.toFixed(1) + '%';
        $('probFlatVal').textContent = r.flat.toFixed(1) + '%';
        $('scoreVal').textContent = (r.score >= 0 ? '+' : '') + r.score.toFixed(2);
        btn.textContent = '服务端复核 ✓';
      } catch (err) {
        btn.textContent = '复核失败';
      } finally {
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = '服务端复核';
        }, 1600);
      }
    });

    // keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      // Never hijack keys while a form control has focus: arrow keys belong
      // to the focused slider/select, not to the selected prediction.
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const pred = selectedPrediction();
      if (!pred) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        removePrediction(pred.id);
      } else if (e.key === 'ArrowLeft') {
        pred.index = Math.max(0, pred.index - 1);
        chart.setPredictions(state.predictions); syncInspector(); scheduleProbabilities();
      } else if (e.key === 'ArrowRight') {
        const maxIndex = Math.max(0, state.candles.length - patternSpan(pred));
        pred.index = Math.min(maxIndex, pred.index + 1);
        chart.setPredictions(state.predictions); syncInspector(); scheduleProbabilities();
      } else if (e.key === 'ArrowUp') {
        pred.price *= 1.002; chart.setPredictions(state.predictions); syncInspector(); scheduleProbabilities();
      } else if (e.key === 'ArrowDown') {
        pred.price *= 0.998; chart.setPredictions(state.predictions); syncInspector(); scheduleProbabilities();
      }
    });

    // tooltip
    const canvas = $('chart');
    const tip = $('tooltip');
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      // The index is derived from the event itself: chart.hover is refreshed
      // by a window-level listener that runs after this one, so reading it
      // here would show the tooltip one event behind the cursor.
      const index = chart.xToIndex(x);
      const c = state.candles[index];
      if (!c) { tip.hidden = true; return; }
      const change = c.o ? ((c.c - c.o) / c.o) * 100 : 0;
      tip.textContent = '';
      const head = el('div');
      head.appendChild(el('b', '', new Date(c.t).toLocaleString('zh-CN', { hour12: false })));
      tip.appendChild(head);
      tip.appendChild(el('div', '', `开 ${formatPrice(c.o)} 高 ${formatPrice(c.h)}`));
      tip.appendChild(el('div', '', `低 ${formatPrice(c.l)} 收 ${formatPrice(c.c)}`));
      tip.appendChild(el('div', '', `涨跌 ${change >= 0 ? '+' : ''}${change.toFixed(2)}% · 量 ${c.v.toFixed(2)}`));
      tip.hidden = false;
      const tw = tip.offsetWidth;
      const th = tip.offsetHeight;
      tip.style.left = Math.min(rect.width - tw - 8, x + 16) + 'px';
      tip.style.top = Math.max(4, y - th - 12) + 'px';
    });
    canvas.addEventListener('mouseleave', () => { tip.hidden = true; });
  }

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  async function boot() {
    renderPatternList('');
    renderIntervalTabs();
    bindControls();
    syncInspector();
    await loadCandles(false);

    // live refresh
    setInterval(() => { if (!state.loading) loadCandles(true); }, 10000);
    setInterval(loadTicker, 20000);
  }

  document.addEventListener('DOMContentLoaded', boot);

  /**
   * Debug / automation hook. Exposes the live state and the chart instance so
   * the app can be driven from tests or the browser console.
   */
  window.__candleLab = {
    state,
    chart,
    addPrediction,
    removePrediction,
    loadCandles,
    get predictions() { return state.predictions; },
  };
})();
