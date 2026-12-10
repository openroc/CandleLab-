# Candle Lab 深度 Code Review 报告

- 评审对象：`CandleLab-`（零依赖 Node 服务 + 自研 Canvas K 线引擎 + 前后端共享概率引擎）
- 评审范围：`server/server.js`、`server/market.js`、`public/js/{app,chart,engine}.js`、`public/{index.html,styles.css}`、`test/*.test.js`
- 评审基线：远程 `main` = `8304931`
- 评审日期：2026-12-09
- 评审方法：逐文件通读 + 逻辑推演 + 关键路径实测（服务端接口、拖拽解算、DOM 行为）
- 修复状态：**P0（3 项）、P1（6 项）、P2（6 项）已全部修复并通过验收**（详见第五、六节）；改动尚未提交与推送

---

## 一、总体评价

| 维度 | 评价 |
| --- | --- |
| 架构 | 清晰。前后端共用 `public/js/engine.js`（UMD），服务端复核与浏览器计算走同一份算法，避免双实现漂移，这个决策是对的 |
| 依赖 | 零运行时依赖、无构建步骤，符合项目约束；自研 Canvas 引擎的取舍合理 |
| 可解释性 | 概率引擎是显式加权规则而非黑盒模型，`contributions`/`notes` 能逐条回溯，方向正确 |
| 工程质量 | 有测试、有 MANIFEST 登记、有浏览器自动化验证，33 个用例通过 |
| 主要风险 | **输入校验与边界处理偏弱**（静态文件路径、请求体规模）、**同一语义存在两处实现**（前端面板 vs 服务端复核）、**交互存在自反馈**（拖拽时价格区间随预测变化） |

结论：整体可维护，无「必须重写」级别的问题；风险集中在 **P0（3 项）、P1（6 项）与 P2（6 项）**，均为局部可修的确定性缺陷，不涉及概率模型重设计。

---

## 二、问题清单总览

| 编号 | 级别 | 位置 | 摘要 |
| --- | --- | --- | --- |
| P0-1 | P0 | `server/server.js:46-52` | 静态文件越界防护用字符串前缀比较，可被同名前缀兄弟目录绕过 |
| P0-2 | P0 | `public/js/app.js:330` / `app.js:559` | 「服务端复核」与前端概率面板使用不同价格基准，复核结果与界面不一致 |
| P0-3 | P0 | `server/server.js:67-91,134-140` | `/api/predict` 无数组规模限制；请求体超限时 `req.destroy()` 后仍写响应 |
| P1-1 | P1 | `public/js/chart.js:193-241,833-888` | 拖拽期间价格区间包含被拖预测 → 光标↔价格映射自反馈，抓边漂移 |
| P1-2 | P1 | `public/js/app.js:220`、`chart.js:844` | 多 K 线形态索引未按形态长度夹紧 → 后半段画到画布右侧之外 |
| P1-3 | P1 | `public/js/app.js:586-603` | 键盘快捷键在输入框/滑块聚焦时仍生效 → 调滑块时同时移动预测 |
| P1-4 | P1 | `public/js/app.js:423-428,471-479` | 切换交易对/周期不清预测 → 用新 K 线评估旧价格的预测 |
| P1-5 | P1 | `server/market.js:25-29,112-139` | 交易对探测把不可达主机排首位 → 首次搜索卡顿约 9s |
| P1-6 | P1 | `server/market.js:168-198` | 合成行情时间戳不按周期对齐且随请求漂移 |
| P2-1 ~ P2-6 | P2 | 见第五章 | 健壮性 / 一致性 / 可维护性建议 6 项，已全部修复 |

---

## 三、P0 问题详述

### P0-1 静态文件越界防护可被同名前缀兄弟目录绕过

**位置**：`server/server.js:46-52`

```js
const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
const filePath = path.join(PUBLIC_DIR, rel);
if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403).end('Forbidden'); return; }
```

`path.join` 会归一化 `..`，但 `startsWith` 是**字符串前缀**判断而非**路径包含**判断。设 `PUBLIC_DIR = H:\ws\public`，请求：

```
GET /../public-backup/secrets.txt
```

归一化后 `filePath = H:\ws\public-backup\secrets.txt`，`startsWith('H:\ws\public')` 为 **true** → 越界检查通过，文件被读出并返回。凡是工作区里存在以 `public` 开头的兄弟目录（`public-backup`、`public_old`、`public2`…）即可读取；Windows 下路径大小写不敏感，绕过面进一步放大。

此外 `pathname` 未做 URL 解码，`%2e%2e` 形式的编码穿越与解码后穿越行为不一致（`%2e%2e` 不会被 `path.join` 识别为 `..`，但会被 `decodeURIComponent` 识别，取决于后续是否解码，当前无解码 → 侥幸不中，但语义混乱）。

**影响**：本地服务虽默认绑定 `127.0.0.1`，但 `HOST` 环境变量可改为 `0.0.0.0` 暴露到局域网；一旦暴露即为任意本地文件读取。

**修复方案**
1. 新增 `server/static-path.js`，导出 `resolveStaticPath(root, pathname)`：
   - `decodeURIComponent` 解码，拦截 `\0`
   - 反斜杠归一为 `/`
   - `path.resolve` 归一化后用 `path.relative(rootAbs, target)` 判断是否越界（`rel === ''` / `rel.startsWith('..')` / `path.isAbsolute(rel)` → 拒绝）
2. `server.js` 改用 `resolveStaticPath`，命中越界返回 403、解析失败返回 400
3. 顺带把已废弃的 `url.parse` 换成 WHATWG `new URL(req.url, 'http://localhost')`（`url.parse` 在 Node 24 仍带 deprecation 警告，且不做路径归一化）
4. 新增单元测试锁定行为

---

### P0-2 「服务端复核」与前端概率面板使用不同价格基准

**位置**：`public/js/app.js:329-335`（面板）vs `public/js/app.js:556-562`（复核）

```js
// 面板：price 取「画出来的第 0 根实体中点」
const geoPrice = (pred) => {
  const geo = chart.predictionGeometry(pred);
  const b = geo.bars[0];
  return (b.bodyTop + b.bodyBottom) / 2;
};

// 复核：price 取「锚定价」
price: pred.price,
```

两者送进 `Engine.computeProbabilities` 的 `pred.price` 不同。引擎用它算区间相对位置：

```js
const rel = (pred.price - state.rangeLow) / span;
if (dir > 0 && rel < 0.3) ctx = 1.35;   // 区间下沿 → 放大
else if (dir > 0 && rel > 0.7) ctx = 0.7; // 区间上沿 → 抑制
```

而 `chart.predictionGeometry` 的锚点关系是

```
barAnchor = pred.price + (bodyMidN - 0.5) * unit * bodyScale + (k - (n-1)/2) * unit * 0.55 * bodyScale
```

即画出来的实体中点与 `pred.price` 相差 `(bodyMidN - 0.5) * unit * bodyScale`。以 `hammer` 为例 `bodyMidN = 0.325`，`unit` 取自近 60 根 K 线平均波幅×2（BTC 1h 约 800~1200），偏差可达 **100~200 个价格点**；在 60 根 K 线区间跨度（约 2000~4000）上，`rel` 偏移 0.03~0.08，足以跨过 0.3 / 0.7 阈值 → `ctx` 从 1.35 变成 1.0 或 0.7 → 贡献值与最终三向概率**明显不同**。

多 K 线形态偏差更大（还叠加了 `(k-(n-1)/2)*0.55` 的逐根偏移）。

**影响**：该按钮的语义是「用后端引擎复核同一组预测」，但当前实现复核的是**另一组输入**。用户在界面上看到的是 A，点「服务端复核」后看到的是 B，两者不一致却无法解释 —— 这直接摧毁了产品的核心可信度链路（也使「前后端共用引擎」的设计收益被抵消）。

**修复方案**
1. 把「归一化 bars」与「payload 构造」下沉到共享层 `engine.js`：
   - `Engine.effectiveBars(pred)`（原 `app.js` 私有函数）
   - `Engine.buildPayload(predictions, priceResolver)`
2. `app.js` 的面板渲染与「服务端复核」**共用同一份 payload 构造函数**，价格一律取 `chart.predictionGeometry()` 的实体中点 → 结构上不可能再分叉
3. 补单元测试：payload 的 `price` 必须来自 resolver 而不是 `pred.price`

---

### P0-3 `/api/predict` 无请求规模限制，且超限路径下响应处理不安全

**位置**：`server/server.js:67-91`（`readBody`）、`server/server.js:134-140`（路由）

```js
function readBody(req, limitBytes = 2 * 1024 * 1024) {
  ...
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limitBytes) {
      reject(new Error('payload too large'));
      req.destroy();      // ← 立刻销毁 socket
      return;
    }
```

问题有三层：

1. **数组规模无上限**：`candles` / `predictions` 只判 `Array.isArray`，不限制长度。2MB 体积上限挡不住「50000 个极简对象」的数组，引擎会全量遍历 `candles`（`ema`/`atr`/`sma` 都是 O(n)）并对每个 prediction 跑一遍形态打分 → 单请求即可长时间占用事件循环（Node 单线程 → 全服务卡顿）。
2. **超限后仍写响应**：`req.destroy()` 之后 `readBody` 的 reject 被外层 `catch` 捕获，走 `sendJson(res, 500, …)`。此时 socket 已销毁，`res.writeHead` / `res.end` 会在已销毁的流上写入，Node 会触发 `ERR_STREAM_DESTROYED` / `ERR_STREAM_WRITE_AFTER_END` 错误事件；`res` 上**没有 `error` 监听器**，未处理错误事件在 Node 中会升级为 **uncaughtException**，可能直接终止服务进程。
3. **缺少 `clientError` 处理**：畸形 HTTP 报文由 Node 默认逻辑处理，但错误信息会以未捕获异常形式冒出（缺少显式 `server.on('clientError')`）。

另外，`candles` 中的数字字段没有任何校验：`{o:"x"}` 这类脏数据会让 `computeState` 产出 `NaN`，`JSON.stringify(NaN) → null`，前端会拿到 `null` 概率并在 `toFixed` 上抛错（`app.js:341` `result.up.toFixed(1)` → TypeError）。

**修复方案**
1. `readBody` 超限时：标记 `tooLarge`、`req.pause()`、reject 一个带 `statusCode = 413` 的错误，**不立即 destroy**；由上层在响应写完后再断开连接
2. 路由层加规模上限：`candles ≤ 2000`、`predictions ≤ 100`，超出截断并回 413
3. 对 `candles` 做数值清洗（`o/h/l/c/v` 必须是有限数，`h ≥ max(o,c)`、`l ≤ min(o,c)`），脏数据直接丢弃
4. 增加 `server.on('clientError')` 与 `res` 的 `error` 兜底监听

---

## 四、P1 问题详述

### P1-1 拖拽期间价格区间自反馈，导致抓边漂移

**位置**：`public/js/chart.js:193-213`（`priceRange`）、`chart.js:229-241`（价格↔像素）、`chart.js:833-888`（`_applyDrag`）

`priceRange()` 把**预测 K 线的高低点也算进价格区间**：

```js
for (const p of this.predictions) {
  const geo = this.predictionGeometry(p);
  lo = Math.min(lo, geo.low);
  hi = Math.max(hi, geo.high);
}
```

而 `_applyDrag` 里「光标 → 价格」正是用 `yToPrice(p.y)` 求的，`yToPrice` 又依赖 `priceRange()`。于是形成闭环：

```
拖动预测 → 预测几何变化 → priceRange 变化 → yToPrice 变化 → 目标价格偏离真实光标
```

以「区间下沿 100 / 上沿 200、拖动使预测下探到 80」为例：拖拽前光标处价格 150，拖拽后区间变成 80~200，同样像素位置的价格变成 140 —— 目标价格被区间自身的形变"带偏"，表现为抓边跟手但有阻尼/回弹，且偏差随拖拽幅度放大。

现有测试之所以没抓到，是因为断言里用的是**拖拽之后**重新计算的 `chart.yToPrice(y + 20)`，并放宽到区间宽度的 1%。

**修复方案**：拖拽期间**冻结价格区间**。
- `mousedown` 命中预测时：`this._frozenRange = this.priceRange()`（此刻尚未冻结，算的是真实区间）
- `priceRange()` 优先返回 `this._frozenRange`
- `mouseup` 时解冻并重绘

这样光标↔价格变成一段**线性且恒定**的映射，抓到的边严格贴住光标（浮点误差 ~1e-12），且渲染与解算使用同一把尺子。

---

### P1-2 多 K 线形态索引未按形态长度夹紧

**位置**：`public/js/app.js:220`、`public/js/chart.js:844`、`app.js:299-301`

```js
// app.js addPrediction
const index = Math.max(0, Math.min(state.candles.length - 1, Math.round(pos.index)));
```

三 K 线形态（早晨之星 / 黄昏之星 / 红三兵 / 三只乌鸦 / 上升三法 / 下降三法）的 `bars` 有 3 根，`predictionGeometry` 按 `pred.index + k` 逐根向右排布。而：

- 单击形态库的默认落点是**最新一根**（`app.js:196-199`），`index = candles.length - 1`
- 结果：第 2、3 根落在 `indexToX` 越界处，被画布右缘裁掉，**用户只看到 1/3 个形态**，且后两根既看不见也抓不到
- 拖拽移动时同样只夹紧了第一根（`chart.js:844`）

**修复方案**（语义选择：让整个形态落在已有 K 线区间内，保证完整可见可拖）
- `addPrediction`：`maxIndex = max(0, candles.length - tpl.bars.length)`
- `_applyDrag` 的 `move` 分支：同样按形态长度夹紧
- 「时间位置」滑块上界、`ArrowRight` 快捷键同步按形态长度夹紧

---

### P1-3 键盘快捷键在表单控件聚焦时仍然生效

**位置**：`public/js/app.js:586-603`

```js
document.addEventListener('keydown', (e) => {
  const pred = selectedPrediction();
  if (!pred) return;
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    removePrediction(pred.id);
  } else if (e.key === 'ArrowLeft') { pred.index -= 1; ... }
  else if (e.key === 'ArrowUp') { pred.price *= 1.002; ... }
```

只有 `Delete`/`Backspace` 做了输入框守卫，**方向键没有**。于是：

- 用户聚焦「K 线宽度」滑块按 `←` 想调窄 → 滑块变窄的同时，**被选中的预测 K 线也左移了一格**
- 聚焦「时间位置」滑块按 `→` → 滑块与预测**同时右移**，出现「双倍步进」
- 聚焦 `themeSelect`（`<select>`）按 `↑/↓` → 切换主题的同时预测价格被悄悄改了 0.2%

这类「无声副作用」比明显报错更危险：用户不会意识到预测被改动。

**修复方案**：在快捷键处理器最前面统一拦截焦点位于 `input / textarea / select / [contenteditable]` 的情况。

---

### P1-4 切换交易对/周期后残留旧预测

**位置**：`public/js/app.js:423-428`（周期切换）、`app.js:471-479`（回车换 symbol）、`app.js:485`（刷新）

切换交易对或周期时只调用 `loadCandles(false)`，**`state.predictions` 原样保留**。而旧预测携带的是**上一个品种的价格锚点**：

- `pred.price` 是上一个品种的价位（如 ETH 3000），放到 BTC 50000 的图上，形态会掉到图表底部甚至画布外
- 概率面板用**新的 K 线** + **旧的绝对价格**计算区间相对位置 → `rel` 完全失真，`ctx` 结论无意义
- 服务端复核同样如此

也就是说，切一次品种之后，界面上的概率结论是**无效的**，但没有任何提示。

**修复方案**：抽出 `clearPredictions()`，在切换品种、切换周期时先清空（与「清空」按钮共用同一实现），并在状态栏提示「已切换品种，预测已清空」。

---

### P1-5 交易对列表探测把不可达主机排在首位

**位置**：`server/market.js:25-29`、`market.js:112-139`

```js
const BASE_URLS = [
  'https://api.binance.com',            // ← 本机/国内网络不可达
  'https://data-api.binance.vision',    // ← 实际可用
  'https://api-gcp.binance.com',        // ← 不可达
];
```

`listSymbols` 顺序遍历 `BASE_URLS`，每个 `fetchJson` 的超时是 **9 秒**。在 `api.binance.com` 不可达的环境里，首次 `/api/symbols` 会先空等 9 秒才轮到可用镜像；`BASE_URLS` 与 `UPSTREAMS`（K 线/行情用的主机列表，顺序又相反）两处定义不一致，也让后续维护容易改错一边。

**修复方案**
1. `BASE_URLS` 与 `UPSTREAMS` 合并为**一份**主机优先级表，可用镜像排首位
2. 交易对探测使用更短的超时（4s），失败快速切换
3. 保留兜底列表（`DEFAULT_SYMBOLS`）作为最终降级

---

### P1-6 合成行情时间戳不按周期对齐且随请求漂移

**位置**：`server/market.js:168-198`

```js
const now = Date.now();
for (let i = limit; i > 0; i--) {
  out.push({ t: now - i * stepMs, ... });
}
```

两个问题：

1. **不对齐周期边界**：Binance 的 K 线时间戳是周期桶的**起始时刻**（整点/整日对齐），这里给的是「请求时刻 − i×周期」，于是每根 K 线都带一个随请求时刻漂移的随机偏移
2. **随请求漂移**：`now` 每次请求都取当前时间 → 同一个缓存键在 TTL 内的数据整体平移；10 秒自动刷新一次，**时间轴标签每次都在变**，最后一根 K 线的时间还总是「少一个周期」（`i` 从 `limit` 递减到 1，最后一根是 `now - stepMs`）

**修复方案**
```js
const stepMs = intervalToMs(interval);
const end = Math.floor(Date.now() / stepMs) * stepMs;   // 对齐到周期桶起点
// 第 i 根（i = limit..1）的时间戳 = end - (i - 1) * stepMs
```
时间轴稳定、最后一根落在当前周期桶内、与真实 K 线口径一致。

---

## 五、P2 问题与处置（已修）

> 状态：**P2 六项已全部修复**（修复日期 2026-12-10）。处置原则与 P0/P1 一致：**不改动概率模型的权重与评分公式**，只改输入构造、渲染方式与口径标注。

| 编号 | 位置 | 原建议 | 处置 | 状态 |
| --- | --- | --- | --- | --- |
| P2-1 | `app.js` 多处 `innerHTML` | 外部数据入 DOM 应改用 `textContent` 构造 | 新增 `el(tag, cls, text)` 辅助函数，`updateLegend` / `renderPatternList` / `renderProbabilities` / `renderDetections` / `renderIntervalTabs` / `renderSymbolDropdown` / `tooltip` 全部改为 `document.createElement` + `textContent`，清空容器改用 `textContent = ''` | ✅ 已修 |
| P2-2 | `engine.js:449-452` | `consensus` 计算后从未参与 `score`，是死代码 | **删除** `avg` / `consensus` 的计算与返回字段，并在代码注释中说明「删除而非改评分」的理由；评分公式与权重一字未动 | ✅ 已修 |
| P2-3 | `engine.js:374-421` | 单形态可产出约 80% 方向概率，UI 应标注口径 | 在概率面板加注：概率为规则引擎的**参考值**（启发式加权，非统计概率），用于横向比较不同预测设置的相对强弱，不构成行情预测；**未引入置信度衰减**，概率数值与修复前完全一致 | ✅ 已修 |
| P2-4 | `market.js:285-299` | 合成 ticker 用 48h 计算却标注 24h | 抽出 `syntheticTicker(symbol)`，统一用 `syntheticCandles(symbol,'1h',48)` 的**最后 24 根**计算 `changePct/high/low/baseVolume`，`getTicker` 合成分支改用它 | ✅ 已修 |
| P2-5 | `chart.js:744-746` | 指针移出画布后 `hover` 仍按旧坐标绘制 | window 的 `mousemove` 改为先按 `getBoundingClientRect()` 判断指针是否在画布内：在内才更新 `hover` 并做命中测试，在外则 `hover = null`；拖拽分支不受影响（仍可拖出画布） | ✅ 已修 |
| P2-6 | `engine.js:321`、`app.js:628`、`chart.js` | `index_ok()`、`void cls` 等死代码 | 删除 `engine.js` 的 `index_ok()`、`app.js` 的 `const cls` / `void cls`、`chart.js` 未用的 `bodyTop` / `bodyBottom` 局部变量及其 `void` 占位 | ✅ 已修 |

### 附加发现 A（随 P2 一并修复）：tooltip 比光标慢一拍

**位置**：`public/js/app.js` tooltip 处理器

原实现读 `chart.hover`：

```js
const index = chart.hover ? chart.hover.index : chart.xToIndex(x);
```

`chart.hover` 由 `chart.js` 的 **window 级** `mousemove` 监听器更新，而 tooltip 的监听器挂在 **canvas** 上；事件冒泡顺序是 canvas（目标阶段）→ window（冒泡阶段），因此 tooltip 读到的永远是**上一个事件**的 hover —— 光标停在某根 K 线上时，tooltip 显示的是上一根。

**修复**：tooltip 直接用事件自身的坐标计算索引，不再依赖 `chart.hover`：

```js
const index = chart.xToIndex(e.clientX - rect.left);
```

> 实测定位说明：该现象最初在浏览器中持续复现，根因是**该标签页仍在运行 P2 修复之前的旧 `app.js`**（页面未刷新，浏览器内存里是旧脚本），旧代码正是读 `chart.hover` 的版本；刷新后新代码下 tooltip 与 hover 完全一致，证实修复有效。

---

## 六、修复计划与验收

> 状态：**P0、P1、P2 已全部修复**（P0/P1 修复日期 2026-12-09，P2 修复日期 2026-12-10）。下方条目均已勾选，并附实测证据。

### P0
- [x] P0-1 新增 `server/static-path.js`（`resolveStaticPath`），`server.js` 改用之并替换 `url.parse`；补 `test/server-static.test.js` 并登记 MANIFEST
- [x] P0-2 `engine.js` 增补 `effectiveBars` / `buildPayload`；`app.js` 面板与复核共用同一 payload；补引擎单测
- [x] P0-3 `readBody` 超限改为 413 + 响应后断开；`/api/predict` 增加规模上限与蜡烛数值清洗；补 `clientError` 兜底

### P1
- [x] P1-1 拖拽期间冻结价格区间；补「抓边严格贴光标」精确断言
- [x] P1-2 形态索引按形态长度夹紧（放置、拖拽、滑块、方向键四处一致）
- [x] P1-3 键盘快捷键焦点守卫
- [x] P1-4 切换品种/周期清理预测
- [x] P1-5 统一上游主机优先级表，镜像优先、探测超时缩短
- [x] P1-6 合成行情时间戳按周期对齐

### P2
- [x] P2-1 `app.js` 全面改用 `createElement` + `textContent` 构造 DOM，文件内不再出现 `innerHTML`
- [x] P2-2 `engine.js` 删除死代码 `avg` / `consensus`（评分权重未变）
- [x] P2-3 概率面板加注「参考值 / 非统计概率」（概率数值未变）
- [x] P2-4 `market.js` 抽出 `syntheticTicker()`，统一 24h 口径
- [x] P2-5 `chart.js` 指针移出画布即清空 `hover`
- [x] P2-6 清理 `index_ok()` / `void cls` / 未用局部变量
- [x] 附加发现 A tooltip 滞后一拍：改为直接用事件坐标计算索引

### 验收方式与实测结果

**1）单元/集成回归**：`node test/run-all.js` → **tests 33 / pass 33 / fail 0**（约 213ms）

新增用例（均已登记进 `test/run-all.js` 的 MANIFEST）：

| 文件 | 新增内容 |
| --- | --- |
| `test/server-static.test.js`（新建，6 例） | 首页可访问、正常路径可访问、**同名前缀兄弟目录绕过被拒**、编码穿越被拒、畸形输入被拒、编码文件名可访问 |
| `test/engine.test.js`（+3 例） | `effectiveBars` 缩放正确、`buildPayload` 走 price resolver、**浏览器侧 payload 与服务端 payload 完全等价** |
| `test/chart-drag.test.js`（+4 例） | 拖拽中价格标尺冻结且边缘精确贴光标（1e-6）、加预测不改变标尺、多 K 线形态拖不到序列末尾之外、**指针移出画布后 `hover` 被清空** |
| `test/market.test.js`（+3 例） | 合成 K 线按周期桶对齐且可复现、**合成 ticker 为 24h 口径**（与 48h 值不相等）、ticker 的 high/low/last 与 24h 窗口一致 |

**2）浏览器实测**（内置 Browser，`http://127.0.0.1:8879/`，真实鼠标事件驱动）：

| 验收点 | 实测结果 |
| --- | --- |
| 多 K 线形态（早晨之星）放置后完整可见 | ✅ 落在 index 390–392，末根 392 ≤ 末位 K 线 399，全部在已加载序列内 |
| 加预测不改变价格标尺 | ✅ `priceRange()` 前后完全一致（lo 39878.5124 / hi 53716.6976） |
| 拖拽边缘严格跟手不漂移 | ✅ 抓边拖拽 50px 后边缘与光标偏差 **1.7e-13 px**；拖拽期间标尺冻结且与拖拽前一致 |
| 拖拽时标尺冻结 | ✅ `_frozenRange` 在拖拽中为真、松手后释放，区间值不变 |
| 多 K 线形态拖不到序列末尾之外 | ✅ 向右拖到视口右缘，索引夹紧在 397，末根 K 线索引 399 = 序列末位 |
| 切换品种清空预测并提示 | ✅ 输入 `ETHUSDT` 回车 → 预测数 1→0，状态栏「400 根 K 线 · ETHUSDT · 1h · **预测已清空**」 |
| 切换周期清空预测并提示 | ✅ 切到 `4h` → 预测数 1→0，状态栏「400 根 K 线 · ETHUSDT · 4h · **预测已清空**」 |
| 快捷键焦点守卫 | ✅ 焦点在 `#symbolInput` 时按 ArrowRight，预测索引与滑块均不变（388→388）；失焦后同一按键才生效（388→389） |
| 「服务端复核」与面板数值一致 | ✅ 本地 `Engine.computeProbabilities` = 服务端 `/api/predict` = 面板显示：涨 **42.7%** / 跌 **18.1%** / 平 **39.2%** / score +0.28，按钮显示「服务端复核 ✓」 |
| 控制台 0 error | ✅ `query(kind=console, levels=[error,warn])` 返回 0 条 |

**2b）P2 专项实测**（刷新后加载新代码，真实鼠标事件驱动）：

| 验收点 | 实测结果 |
| --- | --- |
| P2-1 DOM 安全重建 | ✅ legend 4 个子节点、形态列表 20 条（每条 3 个 DIV 子节点）、检测计数徽标 305 / 列表渲染 60 条（每条 2 个 SPAN 子节点）；把 `<img src=x onerror=alert(1)>` 作为 symbol 文本渲染后，下拉中 `img` 元素数 = **0**，全页 `img` 数 = 0，文本原样显示；`fetch('/js/app.js')` 返回体中 `innerHTML` 出现次数 = 0 |
| P2-2 死代码 `consensus` 删除 | ✅ `engine.js` 不再返回 `avg` / `consensus` 字段，评分公式与权重未改；33/33 单测通过，三向概率数值与修复前一致（涨 42.7% / 跌 18.1% / 平 39.2%） |
| P2-3 概率口径标注 | ✅ 概率面板下方出现注释「概率为规则引擎的**参考值**（启发式加权，非统计概率）…不构成行情预测」，概率数值未变 |
| P2-4 合成 ticker 24h 口径 | ✅ `test/market.test.js` 断言：合成 ticker 的 `changePct` 由最后 24 根 1h 算出，与 48 根口径结果**不相等**，且 high/low/last 与 24h 窗口一致 |
| P2-5 指针移出画布清理 hover | ✅ 指针移出画布后 `chart.hover === null` 且 tooltip 隐藏；移回后 hover 与 tooltip 同时恢复 |
| P2-6 死代码清理 | ✅ `engine.js` 无 `index_ok`、`app.js` 无 `void cls`、`chart.js` 无 `void bodyTop/bodyBottom`；`node --check` 三个前端文件全部通过 |
| 附加发现 A tooltip 同步 | ✅ 刷新加载新代码后连续三次真实鼠标移动，tooltip 显示的 K 线时间与 `chart.hover.index` 对应蜡烛时间**逐次完全一致**（12/6 09:00 → 12/7 20:00 → 12/9 07:00），不再滞后一拍 |

**3）服务端安全与健壮性实测**（`curl` 直连）：

| 用例 | 结果 |
| --- | --- |
| `/` 、 `/js/engine.js` | 200 |
| `/../server/server.js` | 404（越界被挡） |
| `/%2e%2e/server/server.js` | 404 |
| `/..%2fserver%2fserver.js` | **403**（显式拒绝） |
| `/js/../../server/server.js` | 404 |
| 2.52 MB 请求体 | **413** `{"error":"payload too large"}` |
| 非法 JSON | **400** `{"error":"invalid JSON body"}` |
| 150 条预测（超 `MAX_PREDICTIONS`） | **413** `{"error":"too many predictions"}` |
| 非法蜡烛（`h < max(o,c)`） | 被 `sanitizeCandles` 过滤后按 0 根计算，不污染概率引擎 |

> 说明：规模类拒绝统一使用 413（payload too large），与超长请求体保持同一语义；非法 JSON 使用 400。

---

## 七、结论

项目整体质量良好：**架构克制、依赖为零、概率可解释、测试与自动化齐备**。本次评审发现的 15 个 P0/P1/P2 问题均为**局部确定性缺陷**，不涉及推倒重来；其中 P0-1 / P0-2 / P1-1 / P1-2 / P2-4 / P2-5 已按上文固化为回归用例，防止再次回归。

P0/P1/P2 修复已在本地完成并通过全部验收（**33/33 单测** + 浏览器实测 + 服务端边界实测）；**改动尚未提交与推送**，待人工确认后再执行 `git commit` / `git push`。

> 概率模型本身未作任何权重调整：P0/P1/P2 的修复只涉及输入构造、渲染方式、边界校验与口径标注，三向概率输出与修复前保持一致。

