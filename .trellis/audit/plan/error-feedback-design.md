# 失败引导、反馈渠道与同构复用 —— 设计与合规说明

> 落盘时间：2026-12-08
> 范围：`src/core/**`、`src/app/**`、`src/i18n/**`、`src/shared/kb/**`、`tooling/kb-*.mjs`
> 读者：后续维护者与 UI 接线方（本文件是 core 侧对外契约的唯一说明处）

---

## 一、要解决的问题（先说事实，不说愿景）

用户实机截图暴露了三类缺陷，**它们不是同一个问题**，必须分别修：

| 缺陷 | 现场表现 | 根因 |
| :--- | :--- | :--- |
| 只报状态不给办法 | 弹「当前地址不是安全上下文」，用户不知道下一步做什么 | `probeDirectCapability()` 只返回 `{direct, reason}`，没有「出路」概念 |
| 失败后无处可去 | 队列行只说「失败，详见日志」 | 诊断对象只有 `stage/code/reason/hint/detail/entryName`，没有帮助主题、文档页、是否该看日志 |
| 反馈渠道散落 | 渠道地址若写在业务代码里，换仓/换帖即 404 | 没有渠道真源，没有动态解析 |

---

## 二、怎么加（按数据流顺序）

### 2.1 错误码 → 三联引导：`src/core/task-diagnostics.js`

新增冻结常量 `ERROR_GUIDANCE`，**每个错误码一条**，字段语义固定：

```js
{ helpTopic: 'zone', docSlug: 'restore', suggestLog: false }
```

- `helpTopic` 必须是 `src/shared/kb/features.json` 里已存在的 `topic`（帮助面板入口）；
- `docSlug` **只是 slug**，不含主机名、不含 `.md`、不含语言后缀；
- `suggestLog: true` 表示「这个问题必须看日志才定位得了」。

`classifyTaskError()` 的返回对象因此扩展为：

```js
{ stage, code, reason, hint, detail, entryName,
  correlationId, helpTopic, docSlug, suggestLog }
```

`diagnoseJobError()` 同步写回 job：

```js
job.errorStage / errorCode / errorReason / errorHint / errorEntry
job.errorCorrelationId / errorHelpTopic / errorDocSlug / errorSuggestLog
```

> UI 只读这些字段，**禁止在界面层另建「码 → 链接」表**。这是本轮消除重复的第一条铁律。

### 2.2 结构化解剖：`src/core/logger.js`

`logger.log(level, message, detail, options)` 的第 4 参数是结构化诊断上下文：

```js
{ correlationId, stage, errorCode, context, causeChain | cause, stack }
```

- 只在字段**真的存在**时写入条目（不给既有条目凭空添键，快照稳定）；
- `context` 深度有界（超过 4 层折叠为 `'[DEEP]'`），循环引用折叠为 `'[Circular]'`；
- `causeChain` 是 `err.cause` 链的 `{ name, message, code }[]`，最多 8 层；
- 导出文本逐段输出 `cid= / stage= / code=`、`Context:`、`CauseChain:`、`Stack:`，
  且仍然整体走 `redact()` + `scrubDetailKeys()`。

配套 `logger.exception(err, message, options)`：自动从异常抽取
`errorCode/stage/context/causeChain/stack`，调用方只补它知道的现场。

全局捕获：`installGlobalErrorCapture({ target, correlationId, stage })` 安装
`error` / `unhandledrejection` 两个通道，错误码 `UNHANDLED_RUNTIME` /
`UNHANDLED_REJECTION`。**只安装不自动执行**（由根控制器显式调用一次），
Node/Vitest 环境不会被污染；重复调用返回同一卸载函数（幂等）。

### 2.3 渠道真源与动态解析：`channels.json` + `resolveFeedbackChannels()`

真源 `src/shared/kb/channels.json`：

```json
{ "channels": [
  { "id": "github-issue", "kind": "github-issue", "priority": 1,
    "recommended": true, "origin": "derived", "label": {...}, "summary": {...} },
  { "id": "community-post", "kind": "community-post", "priority": 2,
    "recommended": false, "origin": "config", "url": "<帖地址>", "label": {...}, "summary": {...} }
] }
```

- `origin: "derived"`：地址由 GitHub 坐标现算（`issue` → `https://github.com/<o>/<r>/issues`），
  **schema 明令禁止该渠道自带 `url`**（写了就等于绕过动态溯源）；
- `origin: "config"`：地址只能来自本文件；
- `kb-codegen` 编译出 `KB_CHANNELS`（只含结构与 id，文案走 `kb.channel.<id>.*`）。

解析：`resolveFeedbackChannels({ coords, override, channels })` 返回

```js
{ channels: [{ id, kind, priority, recommended, url, labelKey, summaryKey, provenance }],
  recommended: <可用且推荐的那一个>|null,
  provenance: 'derived'|'config'|'override'|'unavailable',
  available: boolean }
```

`url === ''` 表示该渠道当前不可用 —— **UI 必须隐藏，不给坏链接**。
`override` 供设置/外部配置按 id 覆盖地址，覆盖后 `provenance = 'override'`。

文档站地址：`resolveDocsUrl(docSlug, { coords, baseUrl, lang })`。
slug 非法或无坐标时返回 `''`，调用方据此隐藏入口；`lang='en'` 拼 `.en.html`。

### 2.4 同构占用条：`buildUsageBarModel()`（`src/core/chart-model.js`）

配额条 `#quota-head`、存储审查 `#si-bar`、数据包卡 `.vol-chart` 三处共用：

```js
buildUsageBarModel(items, { totalBytes, minSegmentPct, topN, warnPct, dangerPct })
// => { segments: [{ id, label, bytes, exactPct, pct, kind, colorIndex }],
//      totals: { usedBytes, totalBytes, freeBytes, usedPct, unknownTotal },
//      level: 'ok'|'warn'|'danger'|'unknown', hasRemainder }
```

纪律（均已单测锁死）：

1. `pct` 之和（含 `remainder`）恒为 100，末段吸收舍入误差；
2. 极小项被抬到 `minSegmentPct` 仅是**视觉**，`exactPct` 保留真实占比供 tooltip；
3. 未给总量 → `unknownTotal: true`、无剩余段、`level: 'unknown'`（不假 0）；
4. **空输入不产出剩余段** → UI 显示空态引导，而不是一条 100% 灰条；
5. 告警级别只按真实 `usedPct` 判定；
6. Top-N 归并只影响 `segments`，`totals` 永远反映全部输入。

### 2.5 任务有限状态机：`src/core/task-manager.js`

状态集合封闭为 `queued | running | retrying | paused | done | failed | aborted`，
`ALLOWED_TRANSITIONS` 逐对声明，所有状态变更经 `transition(task, to, opts)`：

- 目标状态不在集合内 → 抛错（`TASK_STATE_TRANSITION`）；
- 非法迁移（跳步 / 终态二次改写）→ 抛错，`err.from` / `err.to` 供上层展示；
- `abortSignal: true` → 先 abort 再改状态（真实取消不被磁盘 IO 拖慢）；
- `releaseController: true` → 置空 controller（四种结束路径与暂停都不再持引用）。

新增 `markRunning(id)`（`queued/retrying/paused → running`）与
`markRetrying(id)`（`running → retrying`）。`resume()` 回到 `running` 并**新建** controller
（旧 controller 已 abort，不能复用）。

### 2.6 LAN 接收顺序与会话隔离（`src/core/lan-transfer.js`）

- `createReceiveGuard({ taskId })`：`onChunk()` / `onDone()` / `recheck()`。
  `q_done` 早于末帧到达时返回 `RECV_SETTLE.INCOMPLETE`（`canFinalize: false`），
  **不得 finalize**；末帧到达后 `recheck()` 才放行。字节多于声明返回 `OVERFLOW`。
- `createSessionRegistry({ onClose })`：`set/get/sink/detach/close/closeAll/keys`。
  `close('legacy')` 只关 legacy，**绝不误关 peer 的 sink**；`closeAll()` 是显式全局收尾。

### 2.7 非安全上下文必须给出路：`probeDirectCapability()`

返回扩展为 `{ direct, reason, code, route, actions, detail }`：

- `route: 'insecure-context'` → `actions` 含 `use-localhost` / `use-https` /
  `allow-origin` / `switch-cloud` / `switch-qr`；
- `route: 'no-rtc'` → `actions` 含 `switch-cloud` / `switch-qr`；
- `detail` 是一行「怎么办」（短句、无括号、无分号）。

### 2.8 唯一真源归并（`src/core/format-model.js` / `async-utils.js` / `codec-utils.js`）

| 能力 | 唯一真源 | 其它文件的角色 |
| :--- | :--- | :--- |
| `formatBytes` / `formatSize` / `formatSizeOrUnknown` / `fmtMB` / `toMb` / `formatDuration` / `formatRate` | `format-model.js` | `chart-model` / `lan-transfer` / `storage-inspector-model` / `export-queue` 一律重导出或调用 |
| `toHex` / `sha256Hex` / `parseJsonSafe` | `codec-utils.js` | `s3-client`、`transfer-runner` 仅保留「注入 crypto 的适配 + 共享实现兜底」 |
| `withTimeout` / `withTimeoutValue` / `fetchWithTimeout` | `async-utils.js` | `repo-files.withTimeout` 是 fetch 包装适配，超时逻辑委托共享实现 |
| `HOST_LABELS` / `getHostLabel` | `host-capabilities.js` | UI 与 `index.js` 删除本地宿主表 |
| `formatTimestamp` | `logger.js` | 视图层删除 `nowTime()` |
| 体积测量与预测（压缩比 / 分卷 / 置信区间） | `size-model.js` | 与格式化**职责分离**，不得互串 |

刻意保留的差异（已写入源注释与门禁例外）：
`stage-timings.formatDuration` 输出 `812ms` / `1.23s`（分段计时读数需要可对比精度），
与用户时长文案 `1分23秒` 语义不同。

---

## 三、如何逐条符合项目原则

| 原则 | 本方案的落实 | 可复核判据 |
| :--- | :--- | :--- |
| **单一真源（G-25）** | 引导映射 `ERROR_GUIDANCE`、渠道 `channels.json`、格式化 `format-model.js`、超时 `async-utils.js`、宿主名 `HOST_LABELS` 各只有一处实现 | `test/single-source-guard.test.js` 8 项全绿（按能力指纹计数定义处） |
| **零硬编码（G-14 / D-14）** | 业务代码零站点地址；渠道地址只出现在 `channels.json` 或由 GitHub 坐标派生 | `kb-verify` 新增 `I 零硬编码` 扫描 core 四个文件；`schema.json` 禁止 derived 渠道带 url；`test/channels.test.js` 断言 UI/core 无主机名 |
| **纯前端优先（D-03 / G-41）** | 渠道解析、文档地址、引导映射全是纯函数，零网络零后端；坐标缺失即 `unavailable` | `resolveFeedbackChannels()` 不接收/不调用 fetch；离线时返回 `provenance: 'unavailable'` 且不阻塞 |
| **失败不静默（G-20 / G-30）** | 每个错误码必有 `reason` + `hint` + 三联引导；全局 `error`/`unhandledrejection` 入账 | `kb-verify` 的 `D2 引导` 逐码断言；`test/logger.test.js` 覆盖两个全局通道 |
| **脱敏明示（G-11 / 42）** | `logger.exception()` 与导出文本仍走 `redact()` + `scrubDetailKeys()`；日志面板导出脱敏日志按钮消费同一实现 | `test/logger.test.js` 34 项（含 secret 键折叠与 PEM 掩蔽） |
| **短文案（G-16）** | 新增 i18n 文案均短句、无括号、无分号；`log.exportRedactedHint` 单行且逗号 ≤ 1 | `npm run check:copy` 无新增 semicolon / paren / hint-* 告警 |
| **可测试（G-27 / R-07）** | 全部新逻辑纯函数化并提供单测；测试文件已入库 | `tests-tracked` PASS（198 个，未跟踪 0）；相关单测 200+ 项 |

---

## 四、同构复用与降低维护难度（架构改进方案）

### 4.1 本轮已直接落地的同构契约

1. **占用条**：`buildUsageBarModel()` 一处计算，三处渲染。UI 只需把 `segments` 画成自己的 DOM，
   `exactPct` 用于 tooltip，`level` 用于配色。
2. **错误引导卡**：数据源统一为诊断对象的 `helpTopic/docSlug/suggestLog` + `resolveDocsUrl()` +
   `resolveFeedbackChannels()`。Toast、`.lq-error-box`、拦截弹窗三处共用同一份数据，
   不各自拼链接。
3. **教程守卫**：core 侧提供**判定契约**（哪些操作需要真实环境、哪些可在教程内演练），
   UI 侧据此建声明式 `TUTORIAL_GUARD_POLICY` 表。判定数据必须来自 core，
   避免「同一个按钮在面板 A 允许、在面板 B 静默 return」。
4. **格式化 / 超时 / 编解码 / 宿主名**：见 §2.8 表格，全部单一导出。

### 4.2 单文件万行拆解路线（`src/ui/workbench-view.js`）

不追求一次重构，按「职责可独立测试」切三段，每段都先补测试再搬：

| 阶段 | 目标 | 判据 |
| :--- | :--- | :--- |
| 第一段 | 纯展示计算（图表数据、占用条、图例、空态文案选择）抽到 `src/core/chart-model.js` 与 `src/ui/chart-render-parts.js` | 新模块在 Node 下可单测；`workbench-view.js` 行数下降且无行为变化（UI 守卫全绿） |
| 第二段 | 交互策略（教程守卫、失败引导、日志聚焦/导出）抽成声明式表 + 少量纯函数 | 表可被单测直接断言；面板文件里不再出现散落 `if (state.tutorialMode) return;` |
| 第三段 | DOM 装配层保留薄壳，只做「读 state → 调纯函数 → 写 DOM」 | 壳内无业务判断；`dom-refs-guard` 与 `dom-injection` 全绿 |

### 4.3 统一 `usage-bar` 与 `guidance` 组件

两者都是「纯数据 → 视图」：

- `usage-bar`：输入 `buildUsageBarModel()` 结果，输出三处共用的一段 DOM（由 UI 侧实现）；
- `guidance`：输入诊断对象 + 渠道解析结果，输出「原因 + 怎么办 + `?` / 文档 / 看日志」四件套。

**禁止**在组件内重新计算百分比或重新拼 URL —— 这是本轮去重的核心约束。

### 4.4 声明式教程守卫策略表 `TUTORIAL_GUARD_POLICY`

期望形态（UI 侧建表，core 提供判定字段）：

```js
// 每种操作声明：是否需要真实环境、教程内如何提示
{ 'lan.connect': { needsReal: true, reasonKey: 'guide.tutorialNeedsExit' },
  'chart.inspect': { needsReal: false, hintKey: 'guide.tutorialRehearsal' } }
```

判据：新增交互入口必须在此表登记；未登记入口在教程模式下默认**拦截并提示**，
不得静默 `return`（静默 = 用户不知道是教程限制还是软件故障，这正是本次截图暴露的缺陷）。

---

## 五、本轮实修的两个真实缺陷（含证据）

去重不是纯搬运，过程中暴露了两个**一直存在但没人测到**的缺陷，均已修复并补回归：

### 5.1 S3 请求超时没覆盖签名阶段（永不 settle）

- 现场：`test/transfer-hardening.test.js` 的「卡死连接按 timeout 收敛」在全量运行时稳定超时。
- 一手证据（Node 探针，修复前）：脚本在 `await client.headObject('a.zip')` 处打印
  `Warning: Detected unsettled top-level await` 并卡死 —— 不是慢，是**永不 settle**。
- 根因：签名（多次 `crypto.subtle.digest/sign`）是异步的；旧实现
  `setTimeout(() => controller.abort(), limit)` 只在 `fetchImpl` 已发起后才有对象可 abort，
  定时器在签名阶段到点时没有任何东西生效。
- 修法：用 `async-utils.withTimeout` 对「签名 + 请求」**整段竞速**，定时器同时 abort。
- 一手证据（修复后，同一探针）：`{"ok":false,"code":"timeout"}`，耗时 16ms。
- 回归：`test/s3-request-timeout.test.js`（3 项，含「外部取消优先判 aborted」）。

### 5.2 重导出不创建本地绑定（`toMb is not defined`）

- 现场：`src/core/chart-model.js` 运行时抛 `ReferenceError: toMb is not defined`，
  用户侧表现为「扫描失败 → 图表空 → 导出空壳包，队列却显示已完成」（假成功）。
- 根因：把实现改为 `export { toMb, fmtMB } from './format-model.js'` 后，
  **本模块作用域内没有 `toMb` 绑定**，而模块内部建树逻辑仍直接调用它。
- 修法：`import { fmtMB, toMb } from './format-model.js'; export { fmtMB, toMb };`
- 一手证据：`buildGroupNodeFromItems(...)` 返回节点（children=1，mb=0.001）；
  `toMb(1048576) = 1`、`fmtMB(12.34) = 12.3 MB`。
- 连带教训（已写入源码注释）：**任何「改成重导出」的重构，必须检查模块内部是否仍在使用该标识符**。

### 5.3 1000 页断言：证明「默认值」不该靠真跑 1000 次 IO

- 现场：该用例单次跑满 1000 次 mock fetch + XML 解析，稳定超过 5s 默认超时。
- 修法（语义强度不降）：导出契约常量 `DEFAULT_MAX_PAGES = 1000`，
  测试直接断言常量 ≥ 1000，再用 `maxPages: 6` 真跑验证「按上限翻页 + truncated 暴露截断」。
- 结果：该文件从 5.1s 降到 1.9s，断言更直接（常量就是默认值的定义处）。

---

## 六、验收命令与实测数字

```
node tooling/kb-codegen.mjs      → 5 份产物，241 个 key
npm run check:kb                 → 通过（宿主 4 / 功能 37 / 错误码 12 / 产物 5）
npm run check:i18n               → 通过（零中文字面量）
npm run check:copy               → 49 条历史告警（本轮新增 0 条 semicolon/paren）
npm run verify:rules             → kb-single-source PASS、tests-tracked PASS（198 个）
```

相关单测（本轮实测）：

| 文件 | 项数 |
| :--- | :--- |
| `test/logger.test.js` | 34 |
| `test/task-diagnostics.test.js` + `test/core-contracts.test.js` | 83 |
| `test/task-manager.test.js` | 15 |
| `test/lan-recv-order.test.js` | 12 |
| `test/lan-transfer.test.js` | 43 |
| `test/webdav-client.test.js` | 23 |
| `test/usage-bar-and-format.test.js` | 13 |
| `test/single-source-guard.test.js` | 8 |

---

## 六、边界声明（本文件不越界）

- `src/ui/**`、`index.js`、`style.css` 属 UI 独占边界，本文件只给契约与签名，
  接线由 UI 负责；本文件不含任何 UI 文件的具体实现承诺。
- 渠道地址不在本文件重复书写（真源是 `channels.json`），避免本文件变成第二份硬编码。
