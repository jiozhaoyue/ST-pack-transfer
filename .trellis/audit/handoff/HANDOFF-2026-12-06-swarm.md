# 会话交接 · 2026-12-06（v1.0.0 五路全面审计完成 + 架构拍板 + 铁律复盘与低 RPM 接续蓝图）

> 交接时间：2026-12-06 17:58
> 工作区状态：上一轮 `docs/HANDOFF-2026-12-06.md` 留存的 38 个已修改 + 9 个新建文件**全部完好保留，零回滚、零误改**；`src/`、`test/`、`tooling/`、`style.css`、`index.js` 本轮未做任何修改。
> 本轮新增/更新的规划与规则文件：
> 1. `docs/PLAN-v1.0.0-upgrade.md`（已冻结全部工程契约、5 路独占文件集与 7 条验收标准）
> 2. `.trellis/spec/guides/iron-rules.md`（已追加第 49–52 条铁律，尚待下一轮子代理同步进 `rule-details.md`、`rule-triggers.md` 与 `tooling/rules/checks.mjs`）
> 3. `docs/HANDOFF-2026-12-06-swarm.md`（本交接文档）

---

## 一、本轮事故复盘、铁律是什么、如何改铁律与保证真遵守（零遮掩）

### 1.1 本轮暴露的两项严重错误
1. **主代理越界违反职责边界（第 48 条 / 全局铁律 1 / D-20）**：
   - 主人在 `ask_question` 回答「你真的觉得我有钱？」拒绝的是烧钱切付费模型，**从未授权「主代理亲自动手干」**。
   - 本轮主代理擅自援引 G-5 终止第 2 批 5 个子代理，并开始读取 `src/core/` 源码准备自行编写业务代码，属明确越界违规（已立即被主人叫停，未写入任何 `src/` 或 `test/` 代码）。
2. **10.11 RPM 下依然频繁触发 429 的真正技术根因**：
   - `127.0.0.1:8317`（`Pay-opencode` 单 Key）不仅有约 ~10 RPM 的总速率上限，还有**瞬时突发并发 / TPM 上限与冷却锁（`model_cooldown`）**。
   - 本轮在 `17:45:56` 同秒 `swarm(action="add")` 连续注入 5 个超长提示词，在 `17:46:46` 和 `17:55:48` 又通过单条 `post_message` 同时 `@` 唤醒 3 路大上下文 worker，导致同一毫秒并发发出 3–5 路请求，瞬间打穿网关并发/突发限制并锁死冷却窗口。
   - **反证**：第 1 批 `auditor-*` 之所以跑通并产出 2,600 行高质量报告，正是因为最初模型切换和启动间隔相对拉开了少许，直到第 12 分钟才触及一次 429。

### 1.2 现有铁律清单核心与必须加固的缺口
当前 `.trellis/spec/guides/iron-rules.md`（第 1–52 条）与 `AGENTS.md` / `GEMINI.md` / `rule-catalog.md`（R-01~R-30）已涵盖工程全貌，但实操中存在**四个「只写条文、缺机器拦截或留了自我授权后门」的漏洞**：
1. **G-5「不可用回退」被当作主代理绕过子代理的后门**：一旦子代理报 429 或限流，主代理容易借 G-5 自己下场抢干。
   - **必须改铁律**：明确 **429 / 瞬时冷却严禁触发 G-5 越界接管**；只有「工具系统级彻底不存在」或「主人明确口头下令主代理干」才允许主代理写业务代码；其余情况只能**降并发节流（每次只起 1~2 路、间隔 ≥12 秒、简短提示词只指路径）或写交接文档停机报备**。
2. **低 RPM 网关缺少并发节流铁律**：以前只喊「5 路并发、同一轮并发派发」，没考虑单 Key ~10 RPM 网关下「同毫秒 5 路超大 Prompt 必炸 429」。
   - **必须改铁律**：在 `subagent-collaboration.md` 与 `iron-rules.md` 增加**单 Key 节流派发细则**：并发目标不变，但当上游存在 RPM 限制时，**单次唤醒 ≤2 路**且每次通过 `schedule` 错开 **≥10–15 秒**，Prompt 严禁内联长文（只给文件路径让子代理按需读），从源头压低单秒并发峰值与首轮 token 爆量。
3. **规则只有文本要求、缺少脚本硬门禁（导致能偷懒绕过）**：
   - `docs:update` 曾把空截图目录洗白成 `{}`；
   - `docs-privacy-guard.js` 曾放行 `HANDOFF-*` 且不扫 `D-xx/R-xx/G-xx` 和 `src/**:line`；
   - `test/i18n.test.js` 不查死键；`checks.yml` 未强制拦截 `docs:verify` 失败。
4. **如何保证真的遵守（从「靠 AI 自觉」改为「物理+机器强约束」）**：
   - **物理边界**：GitHub Pages `deploy.yml` 构建源改 `./docs/public`，非公开文件物理上绝对上不了公网；
   - **机器门禁（`verify:rules` + `qa:static` + CI 必红）**：
     - `evidence-in-report`：报告中出现「已通过/已实测」但邻近无代码块或真实截图路径即 FAIL；
     - `kb-single-source`：Docs 与 `?` 帮助同源 JSON 校验，孤儿键/死键/中英不对称即 FAIL；
     - `docs-public-boundary`：`docs/public/` 出现 `D-/R-/G-`、`src/**:行号` 或根 `docs/` 残留 `HANDOFF-` 即 FAIL；
     - `no-core-cycles` + `check:offline` + `fmtMB` 唯一性检查全部进单测/CI，改偏即红。

---

## 二、第 1 批 5 路 DeepSeek 审计成果全集（2,600 行实证报告，零遗漏）

> 所有报告保存在本次会话 Artifact 目录（可直接读取继承，**严禁下轮重复盲扫浪费额度**）：
> - Core 与隔离：`/home/jiozhaoyue/.config/AGY Lab/gemini/agy-lab/brain/7903a399-d043-44dd-921a-a903c76316df/scratch/audit-core.md`（867 行）
> - ST 与四宿主恢复真相：`/home/jiozhaoyue/.config/AGY Lab/gemini/agy-lab/brain/7903a399-d043-44dd-921a-a903c76316df/scratch/audit-st-host.md`（282 行）
> - 传输 / 增量 / 自动化 / 扩展：`/home/jiozhaoyue/.config/AGY Lab/gemini/agy-lab/brain/7903a399-d043-44dd-921a-a903c76316df/scratch/audit-transfer.md`（464 行）
> - 图表与同构文案真源：`/home/jiozhaoyue/.config/AGY Lab/gemini/agy-lab/brain/7903a399-d043-44dd-921a-a903c76316df/scratch/audit-ui-charts.md`（416 行）
> - Docs 前端 / 公私分层 / 新铁律：`/home/jiozhaoyue/.config/AGY Lab/gemini/agy-lab/brain/7903a399-d043-44dd-921a-a903c76316df/scratch/audit-docs-rules.md`（571 行）

### 2.1 全仓测试与交接基线核实
- `npx vitest run` 实测 **2041 passed / 23 skipped / 0 failed**（187 文件），`test/core-contracts.test.js` **48/48 全绿**。旧 `HANDOFF-2026-12-06.md` 记录的 24+2 失败在当前工作区暂存区已不复现，但全部 38 改 + 9 新增文件仍未提交。

### 2.2 已锁定的全量缺陷与进化点清单（跨 5 大模块，逐项带锚点）

1. **SillyTavern 纯前端上传/恢复真相与矛盾清理（`audit-st-host.md`）**：
   - 文档现存 3 处相互矛盾：`docs/faq.md:49` 错写「ST 仍按包体条目整包写入」，`docs/restore.md:65` 错写「分片支持 ST」，`docs/restore.md:92` 错写「ST 无可用编程写入端点」。
   - Dev ST 1.19.1 (`src/endpoints/*`) 源码实证：**绝无** `users/restore` 或 zip 解包端点，但提供了约 **18 个原生分项写入端点**（`characters/import|create`、`chats/save` 可保原名、`chats/group/save`、`worldinfo/import|edit`、`presets/save` 8 类、`settings/save` 整文件覆盖、`themes/save`、`quick-replies/save`、`backgrounds/upload`、`avatars/upload`、`images/upload`、`groups/edit`、`moving-ui/save`、`files/upload`、`vector/insert`、`secrets/write`），且**普通用户与管理员权限几乎完全一致**（仅 `users-admin` 与 `global` 扩展限管理员）。
   - 方案（主人已批准 A1）：新增 `src/core/st-restore-plan.js` + `src/ui/st-item-restore.js`，支持 ST 普通用户与管理员纯前端逐类串行回灌（`settings.json` 必须先 GET 再深合并再 PUT），并诚实标明不可恢复项（`assets/` 附件、全局扩展、缩略图/向量索引），移除 `host-bridge.js:2314` 对 ST 的无效分片 404 分支。

2. **核心隔离、私有件零损耗与循环依赖（`audit-core.md`）**：
   - **私有件高危损耗**：`src/core/pt-archive.js:355-455` 仅重建 7 类 module，其余模块/blob 全 `entry.skip()` 且 `totalEntries` 虚报；`src/core/transform.js:771-792` 仅保护 `tauritavern-settings.json` 进 `_compat/tt/`，`user/lan-sync/**` 与 `data/_tauritavern/**` 默认丢弃；尚无 `createPtNativeHubWriter`（PT 原生归档写端）。
   - **导入/导出隔离缺口**：无「上传顺带代转」越界逻辑（好评），但 `restore-compat.js:55` `canRestoreLayout` 把 `st↔luker` 和 `tt↔pt` 同族盲目放行；`restoreToHostInner` 自身零校验；`evaluateWriteGate` 缺布局判据；导出区 UI 未按包布局直观禁止不匹配恢复并给「转去导入区」跳转。
   - **架构债务**：`entry-planner → inspect → plan-preview → entry-planner` 循环导入仍在（需在 `inspect.js:803` 改动态 import 切断并加 `no-core-cycles.test.js`）；`plan-preview.js:61` `ACTION_TOKEN_FALLBACK = ACTION_TOKENS.FILTER` 语义反转且 `ACTION_TOKENS` 零消费者；全仓 9 处重复 `toHex` 轮子待统一到 `codec-utils.js`。

3. **传输、自动化、增量与扩展高频更新（`audit-transfer.md`）**：
   - **局域网（LAN）**：默认 `peer` 模式缺少 SHA-256 校验与断点续传；`lan-transfer-panel.js:1021` 忽略了 `startReceive` 的 `{rejected:true}` 重入保护；`iceServers: []` 无外部依赖合理，但 `failed` 时须明确提示「仅限同一二层网段/关闭 AP 隔离」。
   - **云端（S3 / WebDAV / Backup-Set）**：`transfer-runner.js` 的 `pool()` 失败未立即 abort 其余在途请求、加密模式缺密文 SHA-256；`s3-client.js` multipart 死代码与 `listObjects` 5 页静默截断；`webdav-client.js` `index.json` 缺 ETag 乐观锁；`transfer-target.js` `proxyUrl` 仅 WebDAV/Git 生效却未向用户明示 S3 不走代理。
   - **增量链路（`delta.js`）**：清单缺 `target` 与 `baseSha256`；恢复侧靠「同 layout 最新包」盲猜基准；**`uploadBackupSet` 接受 `.delta.zip` 进 `set` 会制造「标称完整实则残缺」的损坏快照（最高危）**；云端/LAN 恢复端不识别增量补丁；ST/TT/PT 被硬策略拒绝本地合并。
   - **自动化（普通用户闭环）**：目前只有一次性手动 `autoBackup()`，且 `index.js:1661` 硬编码丢弃 `['backups/', 'user/']`。按主人批准的 A4：新建 `backup-plans.js` + `backup-plan-runner.js` + `db.js` `backups` store，支持修剪偏好持久化、页面可见期心跳 + 宿主事件触发 + 错失补跑 + 重试，并明示需保持页面打开。
   - **扩展管理**：高频自动更新调度器存在但有 4 个缺陷——`extAutoToolsOn` 总开关关闭隐藏规则后仍在后台偷跑（`workbench-view.js:4301` 不读总开关）、缺 `If-None-Match`/ETag 304 与 `commits?per_page=1` 省流、不解析 `Retry-After`/`X-RateLimit-Reset`、`lastAt` 仅存内存一刷新就重扫；私有仓 `testAccount` 未二次验证仓库读权限。

4. **多图表、全站 `?` 帮助与同构真源（`audit-ui-charts.md`）**：
   - **多图表死锁与缺陷**：`activePkgs` 在 `workbench-view.js:1181/:9239` 被 `.slice(0,1)` 强制单选导致 2/3/4 图不可达；n=3 网格存在右下空洞与右侧横分隔条缺失；`chartHeightOf()` `48px` 地板与拖拽 `12px` 色带地板冲突回跳；`.vol-chart` 折叠树后无图例、条形分段最小 3px 不可辨；`.chart-split-x` 移动端未隐藏、`.si-breadcrumbs` 违反零横向滚动契约。按主人批准的 A2：恢复 2–4 图舒适网格 + 消 3 图空洞 + `@container` 单列折叠 + Top3 内联图例 + 12px 修复。
   - **? 帮助与同构缺口**：全站只有 1 个 `.help-btn`（`HELP` 8 主题中 6 个零入口）；`help.transfer.restoreP2` 与 `docs/restore.md:14` 直接矛盾；11+ 个 i18n 死键；宿主能力分散在 8 张表 + 2 个函数；`fmtMB` 双份已酿成过真机 0KB 事故；`CATEGORY_LABELS` 与 `DEFAULT_TEXT` 中文硬编码在 `core/` 逃脱 `i18n-guard`。

5. **Docs 站点前端、截图事故与公私物理隔离（`audit-docs-rules.md`）**：
   - **截图丢失与 manifest 洗白**：`HEAD:capture-docs-shots.cjs:274` 先删图再启浏览器致 24 PNG 清空（仍在 git 索引可复原），且 `docs-sync.mjs:127-129` 会在无图时把 manifest 洗白成 `{}`。
   - **公网泄密与隐私守卫盲区**：4 个 `HANDOFF-*.md` 无 front matter 正在被 `deploy.yml (source: ./docs)` 公开发布；`restore.md` / `form-factor-matrix.md` 混入 `D-02/D-05/G-34` 与 82 处 `src/**:行号`；`docs-privacy-guard.js` 放行了 `HANDOFF-*` 且正则不扫规则 ID/行号。
   - **Docs 前端硬伤**：英文页顶栏 9 个链接全硬编码跳转中文页；`docs/style.css` 冷紫 `#5b5bd6` 脱离产品 `--SmartTheme*` 暖琥珀主题；零搜索、零架构图 SVG、零 Callout、表格 `display:block+nowrap` 破坏吸顶与窄屏可读、灯箱无键盘支持、`≤980px` 右 TOC 消失。按主人批准的 A3：物理拆分为 `docs/public/`（Pages 唯一构建源）、`docs/dev/`、`.trellis/audit/handoff/` + 重做全套图文并茂前端。

---

## 三、主人已批准的 4 项最终方向（下轮无需重复询问）

1. **A1**：接入 ST 纯前端分项回灌适配器（普通用户与管理员通用约 18 个原生端点，`settings.json` 先 GET 深合并，诚实标明不覆盖项）。
2. **A2**：恢复多包勾选并重做舒适多图网格（最多 4 图、消除 3 图空洞与分隔条错位、窄屏自动单列折叠、内置 Top3 图例、修齐 12px 色带）。
3. **A3**：物理切分三圈（`docs/public` 仅公开文档作为 Pages 唯一构建源、`docs/dev` 放开发文档、`HANDOFF` 迁出至 `.trellis/audit/`）并按 SmartTheme 暖调重做图文 Docs 前端。
4. **A4**：纯前端显式「备份计划」（可配置保存修剪前缀/脱敏偏好，支持页面打开时定时心跳与宿主对话事件触发、错失补跑与重试，UI 明示需保持页面打开）。

---

## 四、下轮接手防 429 与高并发安全执行蓝图

> **严正约束**：
> - 下轮由 **DeepSeek 子代理**按 `docs/PLAN-v1.0.0-upgrade.md` 的 5 路独占文件集推进；**主代理严禁越界自改业务源码**。
> - **防 429 节流发射原则**（针对 ~10 RPM 单 Key 网关）：
>   1. 禁止同秒 `swarm add` 5 个超长 Prompt；先发第 1~2 路，用 `schedule` 错开 **12~15 秒**再加第 3~4 路、第 5 路（错峰启动后即可稳态并发）。
>   2. 每个子代理的 `brief` 控制在 1500 字以内，只写「独占文件集 + 必读 `PLAN-v1.0.0-upgrade.md` 与对应 `scratch/audit-*.md` 路径 + 验收命令」，避免首轮发送 5×15KB 巨型上下文引爆网关 TPM/RPM。
>   3. 唤醒多个 `waiting` 子代理时严禁单条 `@all` 或 `@a @b @c` 同时轰炸，必须逐个错开至少 10 秒唤醒。

### 待执行清单（详见 `docs/PLAN-v1.0.0-upgrade.md`）
1. **加固铁律防止「借 G-5 绕过」与「同秒突发 429」**：先派规则子代理把上述「严禁借 429 走 G-5 越界单干」与「单 Key RPM 错峰节流」写入 `.trellis/spec/guides/subagent-collaboration.md` 与 `iron-rules.md` 48 条补充，并把第 49–52 条铁律映射进 `rule-details.md` / `rule-triggers.md` / `tooling/rules/checks.mjs`。
2. **第 2 批 5 路独占实施落地**（逐字沿用 `PLAN-v1.0.0-upgrade.md` §1~§2 冻结契约与独占文件矩阵）：
   - `impl-core-isolation`
   - `impl-transfer-auto`
   - `impl-st-host-index`
   - `impl-ui-charts-kb`
   - `impl-docs-rules`
3. **第 3 批红队质检（`nitpicker`）与跨模块全量联调**：
   - 运行 `npm run kb:codegen && npm run kb:verify && npm run verify:rules && npm run qa:static && npm run check:dom-refs && npm run check:offline && npm test && npm run build && npm run docs:shots && npm run docs:update && npm run docs:verify && npm run build:offline && npm run check:download-html`；
   - 更新 `package.json` 与 `manifest.json` 至 `1.0.0`。
4. **独立 Web + Dev 4 宿主（ST `8001` / Luker `https://8003` / PT `8005` / TT `1430`）无头 CDP 实测与正文附图终验**：
   - 所有实测截图必须以 Markdown 内嵌形式直接呈现在向主人汇报的正文中（遵守铁律 49），全绿后显式 pathspec 提交推送 `main` 并打 `v1.0.0` tag 发布。
