# v1.0.0 全面架构升级与发版计划（PLAN-v1.0.0-upgrade）

> 状态：第 2 阶段契约已定稿（已获主人 4 项架构决策授权），待下一轮 DeepSeek 子代理按严格 RPM 节流错峰执行（主代理严禁越界代写业务代码）。
> 目标：清零五路审计全部 P0/P1/P2 缺陷，落地 ST 纯前端分项回灌、舒适多图表网格、Docs↔运行态离线同构真源、导入导出严格隔离、四宿主私有件无损保留、LAN/云端/增量/自动化/扩展高频更新强化、三圈公私物理分层与 SmartTheme 图文 Docs 站，完成红队质检、全量守卫、四宿主实机 CDP 截图终审（正文内嵌附图）并发布 `v1.0.0`。

---

## 一、冻结工程契约（跨并发子代理共享接口，严禁擅改字段名）

### 1.1 `src/shared/kb/` 离线同构真源契约
- `src/shared/kb/schema.json`：JSON Schema 校验规范
- `src/shared/kb/hosts.json`：四宿主（`st` / `luker` / `tt` / `pt`）统一能力矩阵，含 `bulkRestore`, `itemRestore`, `granularity`, `backupSelection`, `accountWindow`, `storagePage`, `serverTransfer`, `userFiles`, `storageEngines`, `excludedCategories[]`, `notes.{zh,en}`
- `src/shared/kb/features.json`：功能与 `?` 帮助条目数组，每项 `{ id, topic, visibility: "public"|"ui-only", docSlug, title: {zh,en}, summary: {zh,en}, points: [{id, zh, en}] }`
- `src/shared/kb/errors.json`：错误码诊断字典 `{ [code]: { reason: {zh,en}, hint: {zh,en} } }`
- `src/shared/kb/limits.json`：配额/分卷/分片阈值常量 `{ splitMinMb, splitMaxMb, inlineBytesMaxMiB, lanDigestMaxMiB, demoCount, demoMinSize, demoMaxSize }`
- `src/shared/kb/i18n/zh-CN.json` & `en-US.json`：派生映射索引
- **消费方式**：
  1. `tooling/kb-codegen.mjs` 构建期生成 `src/i18n/locales/*.js` 中的 `// AUTO-GENERATED:KB:START` .. `// AUTO-GENERATED:KB:END` 区块（保持零打包器与 `file://` 运行态兼容）；
  2. `docs/public/_includes/kb-block.html` / `capability-matrix.html` 与 `tooling/docs-sync.mjs` 读取同一批 JSON 渲染或注入并校验一致，禁止两套手写。

### 1.2 `HOST_MATRIX` 与 ST 分项回灌契约
- `src/core/host-capabilities.js` 导出 `HOST_MATRIX` 与 `getHostCapabilities(platform)`，返回 `{ bulkRestore, itemRestore, granularity, backupSelection, accountWindow, storagePage, serverTransfer, userFiles, storageEngines, nativeExportTrigger, nativeBusyProbe, excluded }`。
- `src/core/st-restore-plan.js` 导出 `buildStRestorePlan(entries, options)`，生成有序 `RestoreOp[]`（`{ category, endpoint, method, kind, path, dataKind, dependsOn }`）与 `{ ops, skipped, counts }`。
- `src/ui/st-item-restore.js` 导出 `executeStItemRestore(plan, { fetchFn, csrfToken, onProgress, signal })`，执行：GET `/api/settings/get` → 深合并 → POST `/api/settings/save`，其余类目串行调用 ST 原生端点，输出 `{ restored, skipped, failed, byCategory }`。

### 1.3 备份计划与调度器契约
- `src/core/backup-plans.js` 导出 `normalizeBackupPlan`, `DEFAULT_DROP_PREFIXES = ['backups/', 'user/']`, `PROTECTED_PREFIXES = ['chats/', 'characters/', 'worlds/', 'group chats/']`, `isPlanDue(plan, now)`。
- `src/app/backup-plan-runner.js` 导出 `createBackupPlanRunner({ listPlans, savePlan, executePlan, isBusy, onState })`，提供可见期心跳定时器、宿主事件触发入口、错失补跑与指数退避重试（3 次），并硬声明「仅在酒馆页面打开期间生效」。
- `src/app/auto-update-scheduler.js` 导出 `createAutoUpdateScheduler(...)`，首行检查 `extAutoToolsOn` 总开关，关闭即停定时器并清理状态，持久化 `lastAt`。

---

## 二、第 2 批高并发 DeepSeek 实施蜂群独占分工矩阵（零写冲突）

| 成员 | 绑定模型 | 独占写盘文件集 |
| :--- | :--- | :--- |
| `impl-core-isolation` | `agy-ext-6f90dda0ce06-max` | `src/core/plan-preview.js`, `src/core/pt-archive.js`, `src/core/transform.js`, `src/core/inspect.js`, `src/core/delta.js`, `src/core/restore-compat.js`, `src/core/migration-evidence.js`, `src/core/host-capabilities.js`, `src/core/endpoints.js`, `src/core/categories.js`, `src/core/migration-plan.js`, `src/core/selection-defaults.js`, `src/core/task-diagnostics.js`, `src/core/codec-utils.js`, `src/core/s3-crypto.js`, `src/core/git-local.js`, `src/core/git-oauth.js`, `src/core/engine-adapters/fs.js`, `src/core/st-restore-plan.js`, `test/core-contracts.test.js`, `test/pt-archive.test.js`, `test/st-restore-plan.test.js`, `test/no-core-cycles.test.js`, `test/restore-compat.test.js` |
| `impl-transfer-auto` | `agy-ext-6f90dda0ce06-max` | `src/core/backup-plans.js`, `src/app/backup-plan-runner.js`, `src/app/auto-update-scheduler.js`, `src/core/git-remote.js`, `src/core/lan-transfer.js`, `src/ui/lan-scan-controller.js`, `src/ui/lan-transfer-panel.js`, `src/core/s3-client.js`, `src/core/webdav-client.js`, `src/core/transfer-target.js`, `src/core/backup-set.js`, `src/app/backup-set-runner.js`, `src/app/transfer-runner.js`, `src/storage/db.js`, `test/transfer-hardening.test.js`, `test/lan-scan-controller.test.js`, `test/backup-plans.test.js`, `test/auto-update-scheduler.test.js` |
| `impl-st-host-index` | `agy-ext-6f90dda0ce06-max` | `src/ui/st-item-restore.js`, `src/ui/host-bridge.js`, `index.js`, `src/ui/settings-panel.js`, `test/st-item-restore.test.js`, `test/app-robustness.test.js`, `test/conversion-runner.test.js` |
| `impl-ui-charts-kb` | `agy-ext-6f90dda0ce06-max` | `src/shared/kb/**`, `tooling/kb-codegen.mjs`, `tooling/kb-verify.mjs`, `src/i18n/locales/zh-CN.js`, `src/i18n/locales/en-US.js`, `src/ui/workbench-template.js`, `src/ui/workbench-view.js`, `src/ui/action-colors.js`, `style.css`, `test/i18n.test.js`, `test/ui-solid-fill-guard.test.js`, `test/ui-qr-xss.test.js`, `test/kb-sync.test.js` |
| `impl-docs-rules` | `agy-ext-6f90dda0ce06-max` | `docs/**`（含重构 `docs/public/`、`docs/dev/`、恢复 `docs/assets/shots/`、SVG 图表、SmartTheme CSS/JS/离线搜索）, `.trellis/audit/handoff/**`, `.trellis/spec/docs/**`, `.trellis/spec/guides/rule-details.md`, `.trellis/spec/guides/rule-triggers.md`, `.trellis/spec/frontend/restore-truth.md`, `README.md`, `README.en.md`, `.github/workflows/deploy.yml`, `.github/workflows/checks.yml`, `tooling/docs-sync.mjs`, `tooling/docs-privacy-guard.js`, `tooling/check-offline-assets.mjs`, `tooling/rules/checks.mjs`, `tooling/qa-static.mjs`, `docs-sync.manifest.json`, `package.json` |

---

## 三、总验收标准（全部可机器复核，零模糊项）

- [ ] 1. 全量 `npm test` 全部通过（0 failed），含新增 ST 分项回灌、循环导入、隔离校验、备份计划、自动更新调度、KB 同步单测
- [ ] 2. `npm run verify:rules` 全部 MUST 项通过（含 `kb-single-source` 与 `docs-public-boundary`）
- [ ] 3. `npm run qa:static`、`check:dom-refs`、`check:css-scope`、`check:dom-injection`、`check:template-source`、`check:i18n`、`check:login-state`、`check:frontend-first`、`check:offline` 全绿
- [ ] 4. `docs/public/` 物理隔离生效：`docs/HANDOFF-*` 已归档至 `.trellis/audit/handoff/`；`deploy.yml` 构建源指向 `./docs/public`；`docs/public/**` 零内部规则 ID/源码行号；SmartTheme 暖调主题、离线搜索、SVG/图表、Callout、键盘灯箱、英文顶栏链接全部实测通过
- [ ] 5. `npm run build && npm run docs:shots && npm run docs:update && npm run docs:verify` 全绿（24 张最新截图真实生成并与 manifest 匹配）
- [ ] 6. 红队子代理交叉审计零 P0/P1 阻断项
- [ ] 7. 独立 Web + Dev 4 宿主（ST `8001` / Luker `https://8003` / PT `8005` / TT `1430`）无头 CDP 实测与多模态截图复核通过，最终汇报正文内嵌可看测试截图并发布 `v1.0.0`
