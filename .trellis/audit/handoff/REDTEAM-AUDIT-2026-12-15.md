# 红队只读审计报告（2026-12-15）

范围：摄像头扫码链路（`src/ui/qr.js`、`src/ui/lan-scan-controller.js`、`src/ui/workbench-view.js`、扫码层模板与样式）、全仓文档漂移/测试缺口/CI 门禁。
约束：只读，未修改任何源码、配置、文档或现有测试；未修改 `dist`；未执行 git add/commit/push。
短实机探测：**未运行**（时间预算优先静态审计，且未确认无头 Chromium 可在 20 秒内完成 `scan-camera-cdp-check.cjs` 全场景；如需由主代理执行 `node tooling/scan-camera-cdp-check.cjs`）。

## Findings（按严重度排序）

### 1. [medium] 视图销毁/HMR 卸载不释放扫码媒体流与会话
- where：`src/ui/workbench-view.js:114-136`（闭包状态 `src/ui/workbench-view.js:7471-7488`、`7552-7573`；调用点 `index.js:4627`）
- what：`destroyViewObservers()` 只断开 observer 并移除 resize/keydown 监听，不调用 `finishLanScan()` / `lanScanCtl.stop()`；卸载或 HMR 时摄像头轨道、rAF 解码循环和 `#lan-scan` 遮罩残留。
- evidence：`workbench-view.js:114-136` 无 `finishLanScan`/`lanScanCtl.stop`/`releaseScanVideo` 调用；`let stopLanScan/lanScanAbortCtrl/lanScanCtl` 位于 `createWorkbenchView` 闭包（`workbench-view.js:7471-7488`），模块级 `destroyViewObservers` 无法触达；`index.js:4627` 的 `disposeMain` 只调用 `destroyViewObservers?.()`。
- status：verified（静态路径确认，未做实机卸载探测）

### 2. [medium] `downscaleStreamTracks` 无界等待且不响应 AbortSignal，取消后轨道仍可能 live
- where：`src/ui/qr.js:599`（定义 `src/ui/qr.js:269-279`；控制器 `src/ui/lan-scan-controller.js:331-362,410-425`）
- what：`scan()` 在挂流前 `await downscaleStreamTracks(stream)` 没有超时、不监听 `signal`；若 `track.applyConstraints()` 永不 settle，`scan()` 永不返回，控制器拿不到 `stopScan`，用户关层后已获取的摄像头轨道无法停止。
- evidence：`qr.js:269-279` 只 `await track.applyConstraints(...)` 无 `waitWithCancel`；`qr.js:599` 直接 await，`signal?.aborted` 检查（`600`）在 await 之后；`lan-scan-controller.js:332-362` 在 `await api.scan(...)` 返回后才赋值 `stopScan`，`stop()`（`410-425`）只能清理 `video.srcObject`，而该赋值在 `qr.js:609` 尚未发生。
- status：verified（静态路径确认，未在真实设备触发 hanging `applyConstraints`）

### 3. [medium] `check:scan-camera` 实机守卫未接入 CI；规则门禁当前未通过且旧 `scripts/rules` 已断线
- where：`.github/workflows/checks.yml:38-104`（对照 `package.json:60`、`docs/dev/DEVELOPER-GUIDE.md:528`、`.trellis/spec/frontend/camera-qr-scan.md` §4）
- what：新守卫只在 `package.json` 定义，CI 没有执行；规范与指南宣称的 26/26 保障在 CI 中不生效。另 `scripts/rules/run.mjs` + `registry.mjs`（5 条规则）已无任何 npm script 引用，`verify:rules` 仅执行 `tooling/rules/run.mjs`。
- evidence：`checks.yml` steps 仅有 `npm test`(39)、`check:no-bundler-only`(42)、`check:dom-refs`(49)、`verify:rules`(54)、`check:docs-privacy`(61)、`docs:verify`(67)、KB/search(71/74)、Jekyll/links(79-92)、`check:ui-tokens`(98)、`check:download-html`(101)、`build`(104)，无 `check:scan-camera`；实测 `node tooling/rules/run.mjs --only=tests-tracked,spec-tracked` 输出 2 项 MUST 失败：`test/qr-camera-session.test.js`、`test/core-audit-compare-reason.test.js`、`test/ui-audit-plugin-data.test.js` 未入库，`.trellis/spec/frontend/camera-qr-scan.md` 未入库（后两项属当前未追踪工作区状态）。
- status：verified

### 4. [low] 规范与代码注释宣称复用同一 `ImageData` 缓冲，实际每帧新建
- where：`src/ui/qr.js:666,694-701`（对照 `.trellis/spec/frontend/camera-qr-scan.md` §2）
- what：文档/规范与实现不一致，每帧仍分配新的 640 边长 `ImageData`。
- evidence：`qr.js:666` 写“复用同一画布、同一 ImageData 缓冲”；`qr.js:694-701` 的 `readFrameImageData` 每次直接 `return frameCtx.getImageData(0, 0, fit.width, fit.height)`，无缓存变量；`camera-qr-scan.md` §2 第三条要求“并复用同一 ImageData 缓冲”。
- status：verified

### 5. [low] 实时取景时点击遮罩背景无法关闭扫码层
- where：`style.css:2681`、`src/ui/workbench-view.js:8980-8981`（对照 `docs/dev/DEVELOPER-GUIDE.md:333`）
- what：`<video>` 绝对定位覆盖整个 `.scan-overlay`，点击空白处事件目标是 `#lan-scan-video`，而关闭监听只匹配 `e.target.id === 'lan-scan'`。
- evidence：`style.css:2681` `.scan-overlay video{position:absolute;inset:0;z-index:0;...}`；`workbench-view.js:8980-8981` 仅当 `e.target.id==='lan-scan'` 调 `finishLanScan()`；指南:333 宣称“支持 AbortSignal、遮罩背景点击与 ESC 按键退出”。
- status：unconfirmed（静态层级确定性成立，未用真实点击/无头 CDP 复现）

## 其他观察（未单列 finding）
- 规则目录文档漂移：`.trellis/spec/guides/rule-catalog.md:340` 存在 `R-31 layout-contract-dual-layer`，但 `AGENTS.md:2`、`CLAUDE.md:4`、`GEMINI.md:2`、`.github/copilot-instructions.md:2`、`checks.yml:51` 仍写“30 条判据”，`rule-catalog.md:365` 规定“条数上限 30”。`tooling/rules/checks.mjs` 实测 29 条检查项，`scripts/rules/registry.mjs` 实测 5 条。
- terms 残留：活跃文件已无 `TAVERN-RULES`/`check:tavern-block` 引用（仅历史审计 `.trellis/audit/handoff/HANDOFF-2026-12-06.md:12` 与 `.trellis/audit/plan/PLAN-arch-stabilization.md:48` 保留历史叙述）；`scripts/rules/run.mjs`、`scripts/rules/registry.mjs`、`scripts/rules/checks/*` 仍在仓库且已无门禁接线。
- 构建/版本状态：`src/core/app-version.generated.js` 未提交 diff 从 `bad11a1` 变为 `96cae1e`，而当前 HEAD 为 `3794cf2`；`96cae1e` 在仓库中存在。未运行 `npm run build` / `npm test`（按任务禁令）。

## 已执行检查与结果
- `node --check src/ui/lan-scan-controller.js` → exit 0
- `node --check src/ui/workbench-view.js` → exit 0
- `node --check src/ui/qr.js` → exit 0
- `node tooling/rules/run.mjs --only=tests-tracked,spec-tracked` → exit 0（规则汇总输出 2 项 MUST FAIL，见 finding 3）
- `npm test` / `npm run build` / `npm run verify:rules` 全量：**未运行**（任务禁止全量测试/构建）
- `node tooling/scan-camera-cdp-check.cjs`：**未运行**（见开头说明）
