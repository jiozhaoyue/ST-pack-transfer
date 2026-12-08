# 会话交接 · 2026-12-06（v1.0.0 第 2 阶段五路实施全面收口 · 待第 3 阶段独立验收与红队审计）

> 交接时间：2026-12-06 21:04
> 阶段定位：**第 2 阶段（5 路独占实施蜂群）全部交付完毕**；第 3 阶段（独立全量集成验收、`nitpicker` 红队审计、重拍 24 图、四宿主 CDP 实机截图终审、发版 `v1.0.0`）**尚未执行**（严格遵守铁律 55 与 57：免费验证模型 `opencodego/subq-savant-1.4-free` 因上游 Responses schema 400 硬故障不可用，既不越界由主代理代劳也不硬烧付费模型，在途子代理全员收口后立即沉淀交接）。

---

## 一、第 2 阶段五路实施真实交付与子代理自报实测数据

> 注意：下列单测与守卫数据均为各实施子代理在各自合流前后独立复跑汇报的真实输出；合流后的统一全量集成验收与红队审计仍需在下一轮第 3 阶段独立执行。

1. **`impl-core-isolation`（核心去环、PT 无损、TT 私有保护、隔离判据、ST 计划）**
   - `src/core/host-capabilities.js`：落地 `HOST_MATRIX`（ST/Luker/TT/PT）与 `getHostCapabilities`、`toKbHostEntry`（与 KB `hosts.json` 双向对齐）。
   - `src/core/st-restore-plan.js`（新建）：`buildStRestorePlan` 生成有序 `RestoreOp[]` + `skipped` + `counts`，跨族零写入、settings 先读再写、依赖排序与路径安全。
   - `src/core/pt-archive.js`：未知 module / 孤儿记录旁路至 `_pt_private/<path>`，修复 `totalEntries` 虚报，新增 `planPtNativeArchive` / `writePtNativeArchive`。
   - `src/core/transform.js` + `plan-preview.js`：新增 `isTtAppPrivateHubPath` 保护 `tauritavern-settings.json`、`user/lan-sync/**`、`_tauritavern/**` 至 `_compat/tt/`；修复 `ACTION_TOKENS.UNKNOWN` 语义反转。
   - `src/core/restore-compat.js` + `migration-evidence.js`：细分 `sameFamily/hostMatch`、`needsSameFamilyConfirmation`、`assessDeltaPackage`。
   - **静态循环清零**：`categories.js` 下沉纯函数，`inspect.js` 移除对 `plan-preview` 静态导入改为 `opts.generatePlan` DI 注入，`entry-planner.js` 改从 `categories.js` 导入；新增 `test/no-core-cycles.test.js`（9 项，扫描 132 文件/>50 边断言零环）。
   - `src/core/delta.js`：补齐 `target / baseSha256 / targetSha256`；`toHex` 统一至 `codec-utils.js`。
   - `test/ui-fmt-size.test.js`：改直接 import `chart-model.js` `fmtMB`（9/9 passed）。
   - 子代理自报 11 个核心测试文件：**249 passed / 0 failed**。

2. **`impl-transfer-auto`（含 `update-author` / `bp-author` / `lan-author` / `cloud-author` / `cloud-author2`）**
   - `src/core/backup-plans.js`、`src/app/backup-plan-runner.js`（新建）与 `src/storage/db.js`（DB_VERSION 2→3，`backups` store）：实现可见期 60s 心跳、宿主事件 60s 去重触发、错失补跑、3 次退避重试、`isBusy` 跳过与 `ONLY_WHILE_PAGE_OPEN_NOTE`。`test/backup-plans.test.js` **36 passed**、`db` 回归 **26 passed**。
   - `src/app/auto-update-scheduler.js`（新建）与 `src/ui/git-remote.js`：总开关首行断路、`lastAt` 持久化、ETag 304 / `commits?per_page=1` 省流、`Retry-After`/`X-RateLimit-Reset` 解析、私有仓读权二次校验。`test/auto-update-scheduler.test.js` **43 passed**、`test/git-remote.test.js` **7 passed**。
   - `src/core/{backup-set,s3-client,webdav-client,transfer-target,transfer-prune}.js` 与 `src/app/{transfer-runner,backup-set-runner}.js`：`.delta.zip` 名称+内容双层硬拒、`pool()` 失败即时 abort 在途请求、加密 `cipherSha256` 逐片校验、`s3-client` 分页不截断 + >4 GiB multipart 自动切分、`webdav` + `backup-set-runner`（`commitWithLock` 单一真源涵盖 `commitIndex` / `updateSetRegistry` / `removeSnapshotFromSet`）、`transfer-prune` 遇 `truncated:true` 返回 `code:'list-truncated'` 零误删、S3 明示 `proxySupported:false`。`test/transfer-hardening.test.js` **50 passed**（原 14→50），8 个相关文件 **195 passed**。
   - `src/core/lan-transfer.js` + `src/ui/lan-transfer-panel.js`：peer SHA-256 校验（超 512 MB 明示 `digest:''` 不假成功、`q_done` 错则丢弃并回 `q_err:digest-mismatch`）、`startReceive rejected` 处理为 `q_busy` 重排、`failed` 附 `lan.err.iceAdvice`（二层网段/关 AP 隔离）、`resumeFrom` 与半成品扫描继续/丢弃、去除无条件 100ms 轮询。LAN 4 测试文件 **60 passed**。

3. **`impl-st-host-index`（ST 分项回灌执行器与宿主接线）**
   - `src/ui/st-item-restore.js`（新建）：`executeStItemRestore` 对齐 ST 1.19.1 真实载荷（`POST /api/settings/get` 深合并再 `save`、读不到拒写、原型污染防线、10 类分项串行、单条失败不中断、附件/全局扩展诚实跳过）。`test/st-item-restore.test.js` **46 passed**（已 `git add`）。
   - `src/ui/host-bridge.js`：移除 ST 无效分片恢复分支，接入 `HOST_MATRIX` 与 `restoreStItemsToHost()`（O(n) 懒读索引）、`restoreToHostInner` 入口布局隔离。
   - `index.js`：接线 `resolveActiveDropPrefixes`、`createBackupPlanRunner`、`createAutoUpdateScheduler`、`inspectPackage(..., { generatePlan, actions: ACTIONS })`、`restoreEligibility`/`gotoImportZone`、set 模式 `.delta.zip` 双层拦截与 `t('cloud.deltaNotAllowedInSet')`。
   - `src/ui/settings-panel.js`：`normalizeUpdateRules` 保留 `lastAt/knownSha/etag`。
   - `impl-st-host-index` 自报最终全量 `npx vitest run`：**2310 passed / 0 failed / 23 skipped（191 files）**，`npm run check:i18n` **PASS**。

4. **`impl-ui-charts-kb`（KB 同构真源、多图网格、? 帮助、导出区 UI、备份计划 UI）**
   - `src/shared/kb/{schema,hosts,features,errors,limits}.json` + `generated.js` + `i18n/{zh-CN,en-US}.json` + `tooling/kb-codegen.mjs` + `tooling/kb-verify.mjs` + `test/kb-sync.test.js`（已 `git add`）：4 宿主 / 37 功能 / 10 错误码 / 233 i18n 键，`file://` 离线兼容。
   - `src/ui/workbench-view.js` + `workbench-template.js` + `style.css`：恢复 2–4 图舒适网格（n=3 为 1×3 无空洞）、`@container (max-width:560px)` 单列折叠、12px 色带高度对齐、折叠树 Top3 内联图例、`.chart-split-x` z-index 与移动端隐藏、`.si-breadcrumbs` 溢出修复、9 个 `?` 帮助主题全覆盖、清理 159 个死 `help.*` 键、`fmtMB` 唯一真源、补齐 19 个 `lan.*` + `bp.*` + `cloud.deltaNotAllowedInSet` + `restore.unsupported.stItemOnly`、备份计划卡 UI（含 `ONLY_WHILE_PAGE_OPEN_NOTE`）与导出区 `restoreEligibility`/`gotoImportZone`。`scripts/control-consumer-guard.js` 同步补齐 5 行消费登记。

5. **`impl-docs-rules`（三圈物理分层、Docs 前端、24 图恢复、规则门禁）**
   - `docs/public/`（Pages 唯一构建源，40 项）+ `docs/dev/`（2 项）+ `git mv` 归档 5 个 HANDOFF 与 7 个 PLAN 至 `.trellis/audit/{handoff,plan}/`。
   - 24 张 PNG 从 git HEAD 逐 blob 无损复原；修复 `docs-sync.mjs` 空图洗白 manifest；改造 `capture-docs-shots.cjs` 先拍 staging 全部成功后再原子替换。
   - SmartTheme 暖调重构 Docs CSS/JS：英文顶栏 9 处链接修为 `{{ suffix }}`、16 页 107 KB 离线搜索 `search.json`、SVG 架构图 `restore-flow.svg`、Callout、键盘灯箱、窄屏 TOC、`_includes/kb-block.html` 与 `capability-matrix.html`（`tooling/docs-kb-sync.mjs`）、消除 ST 恢复 3 处文档矛盾并补充 LAN 二层网段限制。
   - `npm run verify:rules`（`impl-docs-rules` #87 独立复跑）：**28 项全 PASS / 0 FAIL / 0 WARN（EXIT=0）**，含 `tests-tracked`（194/0）、`no-dates-in-rules`、`docs-sync`、`docs-public-boundary`、`kb-single-source`、`offline-self-contained` 全绿。
- `.github/workflows/{deploy,checks}.yml`、`tooling/docs-privacy-guard.js`、`tooling/check-offline-assets.mjs`、`tooling/rules/checks.mjs`（新增 `evidence-in-report`、`kb-single-source`、`docs-public-boundary`、`offline-self-contained`）与 `package.json` 脚本（版本号暂未改为 `1.0.0`）。

---

## 二、基础设施、新铁律与已知阻断/缺陷实况（绝不遮掩）

### 2.1 全局 Hook 与铁律更新
- 已落盘全局 Hook：`/home/jiozhaoyue/.gemini/config/hooks/deepseek_rate_guard.py` + `~/.gemini/config/hooks.json` + `~/.config/AGY Lab/gemini/config/hooks.json`（DeepSeek 走跨进程文件锁 8 RPM 节流桶，`subq-savant` 豁免限流桶；两者均保留 `Stop` 遇 429/冷却/EOF 自动退避 `continue` 续接）。
- 已同步更新 4 份规则文件：`/home/jiozhaoyue/.gemini/GEMINI.md`、`GEMINI.md`、`.trellis/spec/guides/iron-rules.md`（第 48、53–57 条；已移除第 113 行静态日期避免 `no-dates-in-rules`）、`.trellis/spec/guides/subagent-collaboration.md`（G-13~G-18）。

### 2.2 `opencodego/subq-savant-1.4-free` 不可用根因（阻断第 3 阶段免费红队）
- 实测 4 次派发（`nitpicker-diff` / `nitpicker-edge` / `nitpicker-diff2` / `nitpicker-edge2` 绑定 `agy-ext-76d1baf3a723`）均在工具回传后第 2 轮遭上游 Responses 接口拒收：`HTTP 400 validation_error: input/5|6|7/output: must be string; input/5|6|7/output: must be array`。经 `nitpicker-edge2` 实证，即使工具返回 `DONE` 仍必报此错，属上游 Responses schema 适配器硬故障。

### 2.3 主代理多模态审图 + 子代理自陈问题（下轮必查修）
1. **Docs 渲染截图疑似未编译 Markdown（主代理肉眼实证）**：读取 `impl-docs-rules` 产出的 `final-desktop.png` 与 `final-mobile.png` 可见，`restore-flow.svg` 与暖调配色正常，但正文显示未解析的原始 Markdown 字符（`# 恢复写回酒馆 ... > [!NOTE] ... |---|---|---|` 合并成整段文本）。下轮必须核查是本地预览直接打开了 `.md` 文件所致，还是 Jekyll 构建页面本身存在布局/空行问题。
2. **`scripts/i18n-guard.js` 盲区**：`SCAN_FILES` 未包含 `src/app/**`（`update-author` / `bp-author` / `impl-transfer-auto` 多路均指出）。
3. **LAN 竞态与变量耦合（`lan-author` #45 标红）**：`q_done` 早于最后一帧二进制数据的竞态隐患；legacy 与 peer 共用 `incoming`/`closeSession()` 存在误关 peer sink 风险。
4. **WebDAV 弱 ETag & `copy-audit` 遗留告警**：`webdav-client` 尚未剥离 `W/` 弱校验头；`copy-audit` 仍余 `restore.unsupported.ttDelta` / `ptDelta` 分号长句历史告警。
5. **过程纪律自陈**：`cloud-author`（1 次）、`impl-st-host-index`（2 次）、`impl-ui-charts-kb`（1 次）曾在局部替换时使用脚本改源码（均自陈并经测试复跑），第 3 阶段红队需抽查其 `git diff`。

---

## 三、下一轮接续必执行清单（严守铁律 55，全部通过方准发布 `v1.0.0`）

1. **修复或选定免费验证模型后启动第 3 阶段全量独立验收与红队审计**（`subq-savant-1.4-free` 修复后或用户批准验证方案）：
   - 统一执行全套门禁：`npm run kb:codegen && npm run check:kb && npm run verify:rules && npm run qa:static && npm run check:dom-refs && npm run check:css-scope && npm run check:dom-injection && npm run check:template-source && npm run check:i18n && npm run check:offline && npm run check:docs-privacy && npm run docs:kb -- --check && npm run docs:search -- --check && npm test && npm run build`；
   - 派发独立 `nitpicker` 红队核查全部 `git diff` 与破坏性边界（含上述 §2.3 全部已知点）。
2. **修复并重拍最新 UI 截图与 Docs 构建校验**：
   - 排查 Docs 站 Jekyll 构建渲染问题（消除 `final-desktop.png` 中原始 Markdown 未解析现象）；
   - 放开命令时长运行 `npm run docs:shots && npm run docs:update && npm run docs:verify && npm run build:offline && npm run check:download-html`。
3. **补齐其余未跟踪源码文件 `git add` 与换行规范**：
   - `tests-tracked` 门禁已实测 **PASS（194/0，4 个新测试文件均已入库）**；其余未跟踪源码/工具文件（`src/app/{auto-update-scheduler,backup-plan-runner}.js`、`src/core/{backup-plans,st-restore-plan}.js`、`src/shared/**`、`src/ui/st-item-restore.js`、`tooling/{check-dom-refs,kb-codegen,kb-verify}.mjs` 等）待显式 pathspec `git add`，并处理 `.gitattributes` 引发的 CRLF→LF diff 噪音。
4. **独立 Web + Dev 四宿主实机 CDP 截图终审与发版**：
   - 实测独立 Web + Dev 四宿主（ST `8001` / Luker `https://8003` / PT `8005` / TT `1430`），最终汇报正文内嵌可看最新截图（铁律 49）；
   - 将 `package.json` 与 `manifest.json` 升级至 `1.0.0`，显式 pathspec 提交推送 `main` 并打 `v1.0.0` tag 发布。
