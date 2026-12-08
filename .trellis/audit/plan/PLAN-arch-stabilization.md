# 架构级稳定性升级与全链路根因修复计划（PLAN-arch-stabilization）

> 状态：交接接力中（四路审计完成 + 全域铁律落盘；主人已授权全部 4 项方案，待下轮按独占分工落地实施并发布 `v1.0.0`）
> 目标：根治「手机大包转换 45% 失败无明示」「局域网无法摄像头扫码 / 进了二维码却不是摄像头 / 兜底被遮挡 / 命中不关闭」「手机端顶栏裁切与队列日志腰斩」三大核心问题，并清零四路审计发现的 P0/P1 安全/OOM/门禁隐患，完成 Dev 4 宿主实测并发布 `v1.0.0`。

---

## 一、已完成阶段（2026-12-06 首轮 + 本轮四路审计）

- [x] 支柱 A 初版：新建 `tooling/check-dom-refs.mjs` 与 `test/dom-refs-guard.test.js`（待扩面覆盖剩余 6 个 UI 模块与容器查询）。
- [x] 支柱 B 初版：新建 `src/core/task-diagnostics.js` 与 `test/task-diagnostics.test.js`（待补齐 `IO_WRITE_FAILED` 等错误码与打通 Worker/`index.js` 断链）。
- [x] 支柱 C 初版：新建 `src/ui/lan-scan-controller.js`、`src/ui/qr.js` 重构与 `test/lan-scan-controller.test.js`（待修 `<video>` 遮挡、命中关层、`jsQR` 双加载）。
- [x] 支柱 D 初版：`.transfer-subbar` 物理分层、`.lq-row` 禁腰斩、`12px` 色带基础样式（待修 `.lqe-*` 类名错配与圆环/触屏按钮细节）。
- [x] 全栈四路审计 + 独立 Web 真机 CDP 截图审图 + Dev 4 宿主只读勘察 + AGY Lab 429 根因定位。
- [x] 主代理职责边界 + 子代理模型确认报备 + AGY DeepSeek 绑定铁律写入全域规则与 `.trellis/spec/guides/iron-rules.md`。

---

## 二、下轮待实施全量清单（已按独占写者划分，可直接派发）

### 1. Core 架构契约与 P0/P1（`ds-core-arch`）
- [x] 新建 `src/core/error-codec.js`、`src/core/codec-utils.js`（含无 `crypto.subtle` 降级 SHA-256）、`src/core/entry-planner.js`（已落盘，待其余模块接线与单测）。
- [ ] 打通 `converter-worker.js` 结构化错误字段透传与并发 `activeControllers` Map。
- [ ] 修复 `worker-client.js` `postMessage` try/catch、`runPlanTask` signal/超时/settled、主线程降级 `doneEntries`。
- [ ] 对齐 `task-diagnostics.js` 错误码（`IO_WRITE_FAILED`、`ENTRY_FAILED`、`SYNTHESIZE_FAILED`）与阶段别名。
- [ ] 修复 `pt-archive.js` 双倍 `slice()`、HTTP LAN `crypto.subtle` 崩溃及 `manifest.json` 尾部乱序跳过 SHA-256。
- [ ] 修复 `sanitize-share.js` 二进制 `containsCredential` 失效、双编码路径绕过及非 PNG 根角色卡漏扫。
- [ ] 修复 `transform.js` `sanitizeShare` 保留文本 `redact()`、BOM 安全解析、外层 `try/finally` 及 `.git/*` 吞错；修复 `plan-preview.js` `scanner` 外层 `try/finally`。
- [ ] 修复 `zip-io.js` 移动端 `maxWorkers` 上限与 `abort()`、`splitter.js` `try/finally`/`AbortSignal`/分卷元信息、`delta.js` `writer.abort()`/`crc32` 缺失、`merge-packages.js` 流式防 OOM 并补全单测。

### 2. App / Transfer / Storage 健壮性（`ds-app-transfer`）
- [ ] 修复 `conversion-runner.js` `lastActive` 接线与暂停窗口中止 OPFS 竞态；修复 `task-manager.js` `_dirtyEntries` 原子交换与 `pause()` abort 顺序。
- [ ] 修复 `transfer-runner.js` 同体积分片无指纹脏复用、加密下载跳过 SHA-256、整包 `Uint8Array` OOM、`withRetry` 退避与 `signal`、强制 `requireSanitizedGuard`。
- [ ] 修复 `backup-set-runner.js` `try/finally` `writer.abort()` 与门禁接线。
- [ ] 修复 `s3-client.js`/`webdav-client.js`/`transfer-target.js`/`repo-files.js` 超时与外部 `signal`、XML 实体解码、`lan-transfer.js` `startReceive` 重入。
- [ ] 修复 `db.js` `onclose` 与 `listStoredFiles` 事务监听；`authority-store.js` 并发 `init()` 去重与 `putArtifact` 锁释放并补全单测。

### 3. UI / QR 扫码 / XSS / 宿主桥接 / 入口接线（`ds-ui-qr-fix`）
- [ ] `style.css` 修复 `.scan-overlay` `<video>` 遮挡 `.lan-scan-error`/`.lan-scan-fallback`（实拍截图 P0）、短屏裁切、`.scan-status` 换行、`.lqe-*` 对齐、`.is-band` 圆环与触屏 `.help-btn`。
- [ ] `lan-scan-controller.js` 降级隐藏 `video`、保留指引文案、`enterError`/异常解除 `hidden`；`qr.js` 强制并行可用 `jsQR` 兜底；`workbench-view.js` `handleLanScanHit()` 调用 `finishLanScan()`。
- [ ] `index.js` 接入 `diagnoseJobError`/`formatQueueErrorText`、`generateMerged(inspections)`、取消标 `'aborted'`、`runner.upload()` 接 `entriesForGuard`、`Esc` 优先级避让。
- [ ] `workbench-view.js` 封堵 5 处 XSS/`javascript:` URI、修复 `gitStorageMode()` 默认 `'browser'`、对齐 `.lqe-*`、清理 `ResizeObserver`/全局监听、修复模态 Bind 选择器。
- [ ] `host-bridge.js` 修复 ST 原生按钮后缀失配、双设置区重复 id、扩展安装器 z-index、缩小 `watchHostDom`、i18n 化；词典补 `extmgr.statusUnknown`、优化 G-16 短名按钮；`index.html` 加内联 SVG favicon 消 404 并补全单测。

### 4. 守卫 / 文档截图 / 规则 / 行尾 / 4 宿主实测与 v1.0.0 发布
- [ ] `tooling/check-dom-refs.mjs` 补全 6 个 UI 模块、容器/复合查询、宿主白名单与反向精准匹配。
- [ ] `tooling/capture-docs-shots.cjs` 先探测浏览器再删旧图，并适配 `/usr/bin/chromium` + Node 原生 CDP 重拍全部 24 张截图。
- [ ] `.github/workflows/checks.yml` 接入 `check:dom-refs` 与 `verify:rules`；`.gitattributes` 锁定 `eol=lf`；修复 `src/vendor/` 纯 CRLF/LF 变更与三份 `TAVERN-RULES`（`G-05b` + 声明哈希）。
- [ ] Dev 4 宿主（`<HOME>/Repo/Tavern-repo/Instance/Dev/`）安装 Linux 依赖 + Git 同步插件 + 错峰 CDP 实测与截图终审。
- [ ] 升级 `package.json` / `manifest.json` 至 `1.0.0`，更新 `README.md` / `README.en.md` / `docs/DEVELOPER-GUIDE.md`，`docs:update` + `docs:verify` + `verify:rules` + `qa:static` + `npm test` + `build:offline` 全绿后提交推送 `main` 并打 `v1.0.0` tag。
