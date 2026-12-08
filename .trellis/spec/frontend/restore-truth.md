# 恢复写回实现真源（restore-truth）

> 归属：内部开发文档（圈 3）。**禁止**把本文件任何内容搬进 `docs/public/**`。
> 公开页只讲「用户能做什么、边界是什么、怎么操作」；实现锚点、规则编号、内部代号一律留在本文件。
> 本文件是 `docs/public/restore.md` 的实现侧真源：公开页出现行为与本文不一致时，以本文为准并改公开页。

## 1. 四宿主恢复能力三态（唯一口径）

来源：`src/core/host-capabilities.js :: HOST_MATRIX`（与 `src/shared/kb/hosts.json` 逐字段一致，由 `tooling/kb-verify.mjs` 校验）。

| 宿主 | `bulkRestore`（整包端点） | `itemRestore`（分项端点） | `granularity` | `backupSelection` |
| --- | --- | --- | --- | --- |
| `st` | `false` | `true` | `category` | `full-only` |
| `luker` | `true` | `true` | `file` | `selective` |
| `tt` | `false` | `false` | `none` | `none` |
| `pt` | `false` | `false` | `none` | `none` |

三条不可混淆的事实：

1. **SillyTavern 没有整包解压端点**。历史上一度把它写成「完全没有编程写入端点」，这是错的：
   ST 有覆盖 10 类数据的**当前用户分项写入端点**，普通用户即可调用。
2. **TT / PT 没有任何浏览器可达的写入端点**。TT 是桌面 WebView2 工程，PT 的原生归档是内部模块模型；
   两者只能走宿主原生数据迁移 / 数据管理面板人工导入。
3. **只有 Luker 的整包恢复经实测确认**（`/api/users/restore-backup`，merge / overwrite 均 200）。

## 2. ST 分项回灌的实现边界

分项回灌的实现位置与顺序约束：

- 规划层：`src/core/st-restore-plan.js :: buildStRestorePlan(entries, options)`，产出有序 `RestoreOp[]`
  （`{ category, endpoint, method, kind, path, dataKind, dependsOn }`）与 `{ ops, skipped, counts }`。
- 执行层：`src/ui/st-item-restore.js :: executeStItemRestore(plan, { fetchFn, csrfToken, onProgress, signal })`。
- `settings.json` 是**整文件覆盖**端点，回灌必须「GET `/api/settings/get` → 深合并 → POST `/api/settings/save`」，
  否则会把用户现有设置清空。这是分项回灌里唯一需要读改写三步的类目。
- 其余类目按 `dependsOn` 串行，输出 `{ restored, skipped, failed, byCategory }`。

**明确不覆盖**（写进公开文档，不许省略）：`assets/`、`user/files/`、`thumbnails/`、`vectors/`、
`extensions/`、`public/scripts/extensions/`、`backups/`。

## 3. 主链路分流与门禁（历史实现，逐行锚点）

> 以下锚点取自 `index.js` / `src/ui/host-bridge.js` 当前快照，仅内部可读。
> 公开页一律不写行号，只写行为结论。

- 入口链：`restore:enqueueRestore` → `enqueueRestore`（`index.js:1610`）→ `restoreSelected`（`index.js:1211`，
  带 `host.isPlugin` 守卫，独立 Web 在此被拦下）→ `restoreSelectedConfirmed`（`index.js:1261`）。
- 平台分流（`index.js:1303-1305`）：Luker 走 `restoreToLuker`（`src/ui/host-bridge.js:2962`，即 `restoreToHost` 别名）；
  ST / TT / PT 走 `restoreToHost(sane.blob, { mode: 'merge', platform })` —— `mode` 写死 `merge`，
  「完全覆盖 overwrite」**界面不可达**，仅端点层支持。
- 三道门禁（`index.js:1211-1258`）：
  1. 宿主能力门禁 `hostRestoreCapability(platform)`（`index.js:1214`、`src/ui/host-bridge.js:344-352`）；
  2. 布局兼容门禁 `canRestoreLayout(host.platform, layout)`（`src/core/restore-compat.js:53`）；
  3. 单选门禁 `splitGroupKeyOf()`（`index.js:1205-1209`），仅 `groups.size === 1` 放行。
- 布局两族：flat（`st` / `l`）由 `src/core/transform.js:1107` / `:1112` 的 `targetEntryPath()` 直返 `hubPath`；
  prefixed（`tt` / `pt`）写 `data/default-user/${hubPath}`（`src/core/transform.js:1109-1110`）。
- 写入实现：`restoreToHost`（`src/ui/host-bridge.js:1983`）→ `restoreToHostInner`（`:2237`）。
  分片分支原为「仅 Luker / ST」（`:2250-2251`），**ST 已移除**：ST 无分片端点，进去只会白跑两次 404。
  整包 FormData 字段：`avatar` / `handle` / `mode` / `incremental` / `selection`（`:2264-2274`）。
- 端点候选表 `RESTORE_ENDPOINT_CANDIDATES` 只有 `luker` 与 `st` 两个键（`src/ui/host-bridge.js:93-96`）；
  无平台键（TT / PT）回退 ST 候选（`:179`）；只有 404 / 405 才换下一个，全失败置 `unsupported` 并抛 `RESTORE_UNSUPPORTED`。
- 增量补丁：`detectDeltaArchive()` 探测包内 `_delta_manifest.json`，`incrementalMergeArchives()` 合并；
  基准包取「同目标布局最近入库的完整产物」；无基准时降级为整包写入并明示，不静默造空合并。

## 4. 取证边界（防止结论被误当绝对事实）

1. `GET 404` **不等于**端点不存在：ST 路由多为 POST-only，方法不匹配也返回 404，且全部端点均无 405 证据。
2. `/api/presets/restore` 是「取默认预设内容」，返回 `{ isDefault, preset }`，**不写盘**。
3. `/api/settings/restore-snapshot` 只接受带 `getSettingsBackupFilePrefix(handle)` 前缀的**本机快照**，
   外部包文件名不匹配即 400，不能当导入口。
4. `/api/data-maid/*` 的 `report` / `view` / `delete` / `finalize` 只做清理与查看，**无写入恢复**。
5. `/api/backups/chat/*` 只有 `get` / `delete` / `download`，**无 upload / restore**。
6. `/api/assets/download` 是 `fetch(url)` 后落盘，URL 必须命中 `whitelistImportDomains`，**不能上传本地字节**。
7. `extensions/move` 需要 admin（`src/endpoints/extensions.js:341` 无条件 403 非管理员）。

## 5. 公开页面的表述红线

`docs/public/restore.md` / `restore.en.md` / `faq.md` / `README*` 必须同时满足：

- 不得出现「ST 完全没有编程写入端点」——改成「ST 无整包端点，支持分项回灌」。
- 不得出现「ST 支持分片恢复」——分片仅 Luker。
- 不得出现「ST / TT / PT 仍按包体条目整包写入」——ST 走分项回灌，TT / PT 需要宿主原生导入。
- 不得出现 `src/**:行号`、`D-xx` / `R-xx` / `G-xx`、内部代号 `F3` / `F4` / `F5`。

以上四条由 `tooling/rules/checks.mjs :: docs-public-boundary` 与 `tooling/docs-privacy-guard.js` 机器拦截。
