# CLAUDE.md

<!-- RULES-POINTER v1 -->
本仓工程规则唯一真源位于 `.trellis/spec/guides/`：`.trellis/spec/guides/rule-catalog.md`（31 条判据）、`.trellis/spec/guides/rule-details.md`（细则）、`.trellis/spec/guides/iron-rules.md`（会话注入铁律）、`.trellis/spec/guides/rule-triggers.md`（触发索引）。动手前先读，收尾前跑 `npm run verify:rules`（用法见 `.trellis/spec/guides/rule-catalog.md`）。
本文件只放指针、不复述真源条文；冲突以真源为准。

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目定位

四酒馆（SillyTavern / Luker / TauriTavern / PureTavern）数据包互转工作站。**纯前端为主、Authority 服务端为可选增强层**——核心功能在纯浏览器环境完整闭环，Authority 可用时自动增强（产物持久化/断点托管），不可用时静默降级，绝不阻塞主路径。

## 常用命令

```bash
npm test                          # Vitest 全量（当前 934 passed / 2 skipped / 95 文件）
npx vitest run test/xxx.test.js   # 单文件
npx vitest run -t "用例名"         # 单条用例
npm run dev                       # 开发热重载（仅开发；**UI 验收不用它**），本地端口 3040
npm run build && npm run preview  # UI 验收：本地静态服务器托管 dist（同一端口 3040）
npm run build                     # vite build --base=./（产出 GitHub Pages 静态站点）
npm run e2e                       # 实例侧 E2E（需要 Dev 实例在跑；只许连 Dev，见 e2e/lib/guard.cjs）
npm run e2e:web                   # 独立 Web / 云子路径形态 E2E（**不需要实例**；自己起静态服务器）
npm run e2e:web -- --rebuild      # 同上，强制重建 dist（mtime 判据看不见"删了源码文件"）
npm run check:css-scope           # CSS 双前缀铁律守卫（PostCSS AST）
npm run check:dom-injection       # DOM 注入守卫（innerHTML 未转义插值）
npm run check:template-source     # 单一模板源守卫（index.html 只许骨架）
npm run check:dom-scope           # 宿主 DOM 写入作用域守卫（锚点白名单）
npm run check:control-consumer    # 控件消费点守卫（拦"死控件"）
npm run gen-fixtures              # 重新生成测试固件 fixtures/
```

无独立 lint/typecheck 命令——类型契约靠 JSDoc + 运行时目标守卫，质量门槛就是 `npm test` 全绿。

**UI 验收只走** `npm run build && npm run preview`（本地静态服务器 3040，与 dev 共用唯一端口）；禁止 `file://` 或 `npm run dev` 作为验收入口（2026-11-09 用户裁定）。按用户禁令，不得跑全量/大内存测试，只跑目标小测试。

**改端口**：只改 `vite.config.js` 的 `LOCAL_PORT`（默认 `3040`），或启动时设置环境变量 `PORT`；dev / preview / 本地静态服务共用这一处，不另开第二端口。

## 高层架构（跨文件才能看懂的部分）

### 三形态入口，同构核心

同一份 `src/core/` 代码跑在三种环境，入口分别是：

1. **独立 Web**：`index.html` 仅为空骨架（`#app.app-container`），`bootstrap()` 检测到 `#app` 为空时注入 `getWorkbenchHtml()`（**已无参数**）——与插件态共用同一模板函数。
2. **酒馆扩展插件**：`index.js` 检测宿主后向扩展列表注入行按钮，点击经 `openConverterModal()` 打开 `#st-converter-modal-overlay` 全屏模态（与独立态同一份模板）；并按宿主向原生备份 UI 注入入口按钮。抽屉注入（`mountSettingsDrawer`）已于 2026-10-15 删除。
3. **Node/Vitest**：`worker-client.js` 检测无 `Worker` 时自动主线程降级，转换逻辑零改动可测。

### 分层边界（硬性）

- `src/core/` — 纯逻辑，**禁止 DOM 依赖**。`transform.js`（911 行，convert 主入口）、`plan-preview.js`、`delta.js`、`splitter.js`、`zip-io.js`（vendor zip.js 封装）、`pt-archive.js`（PT 原生归档 → hub 重建，`D-23`）、`pack-inject.js`（聊天库注入判定，纯决策）、`zip-augment.js`（源包增强，纯 IO）、`asset-list.js`（官方资产列表）、`transfer-plan.js`（分片台账）、`webdav-client.js`、`transfer-target.js`、`host-capabilities.js`。
- `src/app/` — 应用层（只被根 `index.js` 使用）。`task-runtime.js`（半成品持久化 / 断点节流 / 批量续传判定）、`conversion-runner.js`（转换接线：`TaskManager` + 暂停 / 继续 / 中止 / 真增量续传）、`transfer-runner.js`（分片上传/下载/断点）、`pull-entry.js`（从宿主拉取的顺序编排）。
- `src/ui/` — 可 DOM。`workbench-template.js` 是 HTML 模板唯一来源，`host-bridge.js`（1202 行）负责宿主嗅探/CSRF/拉取/恢复/注入；`chat-store-bridge.js` 是**与外部聊天库打交道的唯一落点**（特性检测 + 有界等待 + 静默降级），`chat-store-inject.js` 负责三个方向的编排（打包并入 / 从库导出 / 还原后入库）。
- `src/storage/` — `db.js`（IndexedDB，DB_VERSION 2，files store 带 `origin` 字段区分 upload/host-export/converted/delta/split-part）、`authority-store.js`（可选后端适配器）。
- `public/` — Vite 的 publicDir（构建时摊平到 `dist/` 根）。当前只有 `file-protocol-notice.js`：`file://` 双击时给一句说明（模块脚本在 `file://` 下必被 CORS 拒，不提示就只剩白屏）。
- `index.js` — 根控制器，串起 detectHost → 视图装配 → `conversionRunner`（暂停 / 续传）→ 产物落地。
- `src/vendor/` — zip.js / fzstd / fontawesome 本地副本，**勿升级改动**，只用其已有 API。

### 关键机制（需读多文件才懂）

**平台代码双轨制**：宿主检测返回 `st|luker|standalone`（平台码），转换器只认 `st|l|tt|pt`（布局码）。凡把宿主平台传给 `convert()` / 文件名模板，必须经 `host-bridge.js` 的 `hostLayoutCode()` 归一（`luker→l`）。`/api/users/backup` 等端点调用则用平台码（ST 不支持 selection、Luker 支持）。

**Worker 并发管线**：`worker-client.js` 把 plan/convert 任务投给 `converter-worker.js`；pause/abort 先 `worker.terminate()` 再重建（见 `034b7ab` 修复——terminate 后必须重置 `workerInstance`）。Node 环境整个 Worker 路径降级为主线程同步执行。

**TaskManager 断点续传**：`task-manager.js` 是纯状态机（running/paused/aborted/done/failed），副作用经 adapter 注入（OPFS checkpoint 或 Authority KV）。`transform.js` 的 `options.signal`/`resumeCrcMap`/`onEntryDone` 三参数与其对接——crc 命中即跳过并计 `resumedCount`。

**Authority 适配器降级链**：`authority-store.js` 探测 `window.STAuthority.AuthoritySDK`，不可用时所有接口返回 `null/false`，调用方无需分支。`createCheckpointAdapter()` 实现与 TaskManager 持久化 adapter 相同的 `{save,load,remove}` 接缝。blob 按 4MB 分块落盘 + KV 存清单。

**宿主 UI 注入**：`host-bridge.js` 用共享 `watchHostDom` MutationObserver（200ms 去抖）统一四个注入点（扩展抽屉/菜单/账号弹层/管理面板行/Luker 备份管理器），幂等 + `dataset.stZipInjected` 防重，宿主重渲染自动自愈。注入元素复用宿主原生类（`menu_button` 等），零新增 CSS。

### 产物统一出口

所有转换/宿主拉取产物进待导出区（`export-queue.js`），**不自动下载**；临时条目在下载/存工作区时才入 IndexedDB。ExportQueue 渲染走 rAF 合帧防批量转换时整表高频重建。

## 踩过的坑（违反即返工）

1. **CSS 作用域铁律**：`style.css` 所有规则必须挂在 `#app.app-container`（独立态与模态态统一根）或自有覆盖层 id（`#st-converter-modal-overlay` / `#wb-detail-overlay` / `#st-pt-tutorial-overlay`）之下；第四个根 `#st-pt-tutorial-overlay` 为教程浮层法定根，与 `scripts/css-scope.js` 白名单逐字对齐，新增覆盖层根必须同时改 `.trellis/spec/guides/iron-rules.md` 第 7 条与该白名单。`.st-converter-drawer-app` 已随抽屉注入删除（2026-10-15），出现即为陈旧描述。裸选择器（`.menu_button`/`.inline-drawer` 等酒馆全站类）会污染宿主全站 UI——2026-09 实测发生并修复，严禁回归。配色一律继承宿主 `--SmartTheme*` 变量 + `var(..., 回退值)`，禁止硬编码金色系。
2. **严禁写本地酒馆实例目录**；实例更新只走 Git（`git clone`/`git pull`/原生扩展安装器）。
3. **计划先行**：Trellis 任务 PRD 未回填不得提交代码；`implement.md` 复选框随执行实时勾选。
4. **完成即推送**：测试绿后 `git push` 到 origin，不得只提交不推送。
5. **子代理只准用自身能力 + 并行不阻塞**：只调用本 agent 平台自带的子代理功能（Copilot 即 `runSubagent`）；**禁止调用其他 agent**（`trellis channel spawn` 的 claude/codex worker、pebrel delegate、外部 CLI agent 等）。多个子代理必须**一次性并发派发**，主代理同一轮内并行推进自身工作，不串行、不空等、不轮询。
6. **✅ 暂停 → 续传后产物缺条目（2026-09-28 **已修**）**：`transform.js` 的 `onProgress` 在**投递给 writer 之前**上报 ⇒ 断点清单记的是「已读到」而非「已写入」；暂停走 `worker.terminate()` 丢掉半成品；续传按 crc **跳过**而目标 zip 是**新建空包** ⇒ 被跳过的条目**旧产物没有（已丢）、新产物也没有（被跳过）**，用户拿到**残缺包**却看到"转换成功"（实测 1500 条聊天 → 1437 条）。
   **既有测试为何没抓到**：单测 `test/convert-resume.test.js` 锁的是**机理**（`not.toContain`）、实例矩阵只断言「日志出现跳过 N 项」——没有一条问过**产物完不完整**。
   **现修法（真增量续传）**：跳过门改为「**半成品里真有它的字节**」（`transform.js` 的 `appendedNames`）；暂停改**协作式收尾**（worker `close()` 成合法 zip → 主线程落 OPFS → `setPauseCheckpoint`）；续传用 zip.js `appendZip` **原样搬运**（字节级、零重压缩）再继续写。降级链（无 OPFS/配额/收尾失败/不同源）一律回到「完整重做」且**必须留日志**。
   取证与全部读数：`.trellis/spec/frontend/state-management.md` §8、`.trellis/spec/guides/standalone-web-and-cloud-e2e.md` §4.6、E2E `npm run e2e:web -- --only pause-resume`（判据：**跳过 N > 0 且 源 == 产物**，缺一不算真增量）。
7. **`#file-input` 只在「尚无源包」时采纳新文件**：同一页面里再喂一个包**不会**换源包（只入库）。E2E 里"量第二个包"必须**另开上下文**，否则量到的是第一个包（2026-09-28 实测把 66 MB 用例量成了 12 MB 包的耗时，读数"308 MB/s"一眼假）。
8. **改 `base` 要改构建脚本，不是 vite.config**：`npm run build` 是 `vite build --base=./`，**CLI 标志覆盖**配置里的 `base` —— 只改 `vite.config.js` 对产物毫无影响（实测过一次"无效实验"）。
9. **运行器的 `dist` 新鲜度判据只看 mtime**：**看不见「删了源码文件」** ⇒ 凡涉及删/换文件的实验必须 `npm run e2e:web -- --rebuild`。
10. **`[hidden]` 压不过同特异度的 `display`（2026-10-14 实测事故）**：`style.css` 给 `.wb-gate` 写了 `display:flex`，与插件内全局兜底 `#app.app-container [hidden]` **特异度相同**，源码顺序决定胜负 ⇒ 空壳框永远可见；而 `showGate()` 全仓无调用点 ⇒ 从不触发、永远显示、内容为空。**默认隐藏的容器若被写了 `display`，必须另写一条特异度更高的 `[hidden]` 覆盖规则**。同类：空容器占位（`#category-summary-badge` 空时是个空胶囊，用 `:empty{display:none}` 治）。
11. **两个 UI 守卫按「文件源码正则」提取控件与文案** ⇒ **注释里不得出现控件标签字面量**（会被当成无 id 控件误报）；要断言**渲染结果**必须调用 `getWorkbenchHtml()`，读文件源码会把注释一并算进来（本轮「文案纪律」断言全误报过一次）。守卫只强制「声明存在」，**不验证声明为真**——死控件能通过。
12. **宿主原生入口禁止同构假设，调研必须先读宿主 `docs/**`（2026-11-04 事故）**：
    - **TT 没有** `#account_button` / `.userBackupButton`；原生导出在扩展列表的「Data Migration」→ `#data_migration_export_button`。
    - **PT 有**一方扩展「PureTavern 数据管理」→ `#pure-tavern-data-management-entry` → `dialog#pure-tavern-data-management-dialog` → `#ptdm-export`；且 PT **没有** `/api/users/backup`，它走 `POST /api/backups/archive/export`（`{moduleIds, includeSecrets}`）。
    - 曾凭「TT 是 ST 派生」+ 一次 grep 就断言 TT/PT「无原生入口」，被用户当面否决。
    - 调研顺序：宿主 `docs/**`（含子目录）→ 一方扩展的 `manifest.json` / `settings.html` → 运行实例 DOM 取证；**禁止**用 grep 源码代替调研。
    - 注意 TauriTavern 实例仓里的 docs/API/Migration.md（宿主侧文件，不在本仓）是**「从 SillyTavern 扩展适配到 TauriTavern」指南**，不是数据迁移文档。
    - 事实表见 `.trellis/spec/frontend/host-capabilities.md` 末节。

## Trellis 任务流

本项目用 Trellis 管理任务。当前任务 `python ./.trellis/scripts/task.py current`；分层规范 `.trellis/spec/backend/`（core）与 `.trellis/spec/frontend/`（ui）。更全的项目规则与统一开发规则见 [AGENTS.md](./AGENTS.md)。

## 项目细则补充（2026-11-05 追加，用户明令）

1. **文档先行 / 禁止直接读源码理解功能**（MUST）：任何功能理解先查
   `docs/dev/DEVELOPER-GUIDE.md`、`.trellis/spec/`、`mini-trellis mem recall`。文档不足时**先补文档**，
   使「只读文档即可知道怎么改」；只有进入编辑阶段才允许读目标源码片段，读完把知识回流到文档。
2. **计划先落盘**（MUST）：多项改动先写当前计划文件（`docs/PLAN-<日期>-<主题>.md`，目标 / 判据 / 改点 / 依赖 / 分工），
   执行中实时更新状态与证据，禁止凭记忆批量补记。
3. **规则注入门禁**（MUST）：`.claude/hooks/session-start.py` 每次会话启动注入 `## 铁律`；
   `user-prompt-submit.py` **每 5 条用户消息注入一次**；`search-gate.py` 作为 `PreToolUse`
   门禁，未完成 Web/GitHub 检索前拦截实现类写操作（`.trellis/`、`docs/`、`tasks/` 与只读放行，
   `TRELLIS_SEARCH_GATE=0` 紧急禁用）。规则只改 `iron-rules.md`，hook 只读文件。
4. **数据正确性优先**（MUST）：配额 / 体积 / 勾选读数必须同源、实时、可复核；读不到就如实显示
   「未提供」，禁止假 0、假缓存、假成功。
5. **布局铁律**（MUST）：控件与自身文字不得拆行；图表用自适应网格（宽屏最多 4 列），不得压成单条并排；
   每个图表 DOM 边相互贴着、可拖拽改高宽、不留空白；默认隐藏容器必须补高特异度 `[hidden]` 规则。
6. **只认上游宿主**（MUST）：Luker 只认原上游；任何 fork 仅开发版，不得把 fork 特有行为当产品事实。
7. **宿主设置只读**（MUST）：从宿主拉取只打开原生拉取位置并弹窗提示用户自己点「从宿主拉取」；
   禁止自动点注入按钮，禁止更改宿主任何勾选/设置记忆；默认不勾选仅在拉取后的插件侧生效。
8. **文档与 README 同步**（MUST，2026-11-11 用户明令）：每次功能更新 / 行为变更，必须在
   **同一次提交内**同步更新 `docs/dev/DEVELOPER-GUIDE.md` 与 `README.md`；只改代码不改文档视为未完成。
   判据：`git diff` 中改动的 `src/` 文件必须在两份文档里有对应条目或读法更新。
9. **实例实测走 Playwright 无头后台**（MUST，2026-11-12 用户明令）：Dev 实例（尤其 Dev Luker）
   的界面实测一律用 Playwright 无头浏览器、后台运行；复用 `e2e/` 的库 API（全局解析，不新装包），
   不得弹出前台窗口、不占用前台浏览器面板。
10. **响应式美学**（MUST，2026-11-12 用户明令）：任何响应式不得出现不美观的响应；美观优先，
   不为塞下而硬做、不得显示不全。只允许「换行 / 堆叠 / 容器滚动 → 整块隐藏次要信息 →
   纯图标（带 aria-label/title）」；禁止压扁控件、缩小字号硬塞、`line-clamp` 裁掉功能性文案。
   判据：`.trellis/spec/frontend/responsive-and-aesthetics.md`。

<!-- Generated by Rulesync -->
# L2 Tavern 仓群总则（`tavern-core`）

> **适用范围**：仅当工作目录或目标路径属于 Tavern 独立项目仓（`dev` 扩展/插件仓）时激活；**实例目录（`Instance/`、`instances/`、`.instance/`）严禁作为项目级规则目标**。知识与完整 Spec 全文在 `/home/jiozhaoyue/.local/share/chezmoi/knowledge/tavern/`。

## 铁律：实例目录绝对禁入

- **实例目录只作运行环境**：`Instance/`、`instances/`、`.instance/` 下的目录不是项目仓，**严禁扫描、遍历其内部嵌套目录**，**严禁向其写入任何规则文件**；即使嵌套目录本身是 Git 仓，也不得当成项目级下发目标。
- **实例三类边界**：用 `git check-ignore` 严格区分运行数据（可改但改前必快照备份）、宿主源码（严禁修改）与穿透 symlink/junction（严禁写穿回源码仓）；真实用户数据严禁进入测试、仓库或报告。

## 子类规则索引

总则只写跨子类共性；命中具体子类时按需加载对应文件：

| 子类 | 文件 | 何时加载 |
|---|---|---|
| `dev` | `tavern-dev.md` | 扩展、插件、助手脚本（`ST-*` 前端插件仓） |
| `host` | `tavern-host.md` | 宿主 fork 与宿主侧重型工程（当前未启用项目级下发） |
| `instance` | `tavern-instance.md` | 运行实例与真实数据区（只约束，不注入） |
| `infra` | `knowledge/tavern/specs/tavern-infra/` | 规则真源与工具链（本层无独立规则文件，知识留在知识库） |
| `card` | `tavern-card.md` | 写卡、世界书、MVU（独立 profile，不进全局） |

- **五类仓群边界**：`dev`（扩展/插件）、`host`（宿主 fork）、`card`（写卡/世界书/MVU）、`infra`（知识源与工具链）、`instance`（运行实例，仅约束不注规则）。严禁写卡规则泄漏到开发/宿主仓。
- **端口段位与 Dev/Real 隔离**：8000 禁用、3000 保留；8001–8004 实例段独占（E2E 只允许打 8001/8003 Dev 实例，禁打 Real 实例）；周边工具自 3010 起间隔 10 申请；启动即断言目标地址。
- **HostBridge 与 CSS 作用域**：SillyTavern / Luker / PureTavern / TauriTavern 宿主差异一律收口于单一 `host-bridge` 模块；跨宿主插件严禁依赖 Authority Host Bridge 补丁路径，只用可移植公开 API 子集；CSS 严禁裸全局选择器污染宿主界面，自定义类用双前缀，颜色继承 `--SmartTheme*` 语义变量。
- **Git 与 Trellis 纪律**：`.trellis/tasks/` 被 `.gitignore` 忽略，项目契约自包含落盘 `.trellis/spec/`；工作区纯净度判据用 `git status --short`（禁 `git diff --stat`）；Trellis 私有市场源只用 SSH（`git@github.com:...`）；发现规范缺口即顺手修彻底（禁遗留）。
- **Skill 分发策略**：全局只保留 `rulesync` + `persona-cat`；Tavern 自有 skill 按仓局部安装；23 个 `card` 写卡 skill（TavernWeave，PolyForm Noncommercial 1.0.0）只允许进写卡仓本地，且必须保留 `LICENSE`、`THIRD_PARTY_NOTICES.md` 与 `_provenance.json`。
- **知识与 MCP 边界**：酒馆知识资产全部留在 `knowledge/tavern/`；`tavern-surfaces` MCP 不接入全局，`.rulesync/mcp.jsonc` 保持空置。

# L2 Tavern `dev` 子类（扩展 / 插件 / 助手脚本）

> 适用范围：类别为 `dev` 的酒馆扩展与插件仓。总则见 `tavern-core.md`。

- **宿主差异单一收口**：宿主差异只允许存在于单一 `host-bridge` 模块；业务层严禁出现宿主名判断。跨宿主插件禁用宿主私有补丁桥，只用可移植公开 API 子集并标注各宿主可用性。
- **CSS 作用域**：注入样式必须双前缀，严禁裸全局选择器污染宿主界面；配色一律继承 `--SmartTheme*` 语义变量。
- **纯前端主路径**：主功能必须纯前端闭环；后端只作可选增强，且适配器必须具备特性检测与静默降级。插件须可独立运行：无后端、离线、卸载后宿主仍可用。
- **API 与 UI 事实来源**：宿主 API 以官方文档为唯一依据，严禁翻宿主源码反推内部 API。UI 落点只认官方文档；设置页只放设置；复杂 UI 走官方 Popup 与 RENDERED 生命周期。
- **安装即用**：第三方库本地 vendor，不得要求用户自行构建。同一作者/仓库只允许一个安装 URL，禁用本地链接，一律 remote link；私有仓必须提示需登录。
- **宿主原生化优先**：动手前先盘点宿主原生能力（拉取/上传/下载/扩展管理/存储/通知）。原生已实现的，不在插件内重造；并发时以宿主实现优先。
- **扩展目录约定**：按宿主约定放置。Luker 的用户扩展为平铺结构，严禁嵌套进 `third-party`。
- **性能预算**：前端必须有预算；交互反馈、首屏、拉取时间在 Dev 实例复测并留下具体数字。
- **测试与发版门**：发版前跑项目测试与产物校验；E2E 只对 Dev 实例。日常普通 push 结束写回 `.github/run-report/`（`[skip ci]`），禁止自造轮询；发版必须 `gh run watch` 取得全绿并核验 Release 资产。
- **基石口径**：说「基石」即指 `ST-Delegation-of-authority`（Authority 后端仓）。禁止猜测为规则同步器、真源仓或任何其它仓。
- **恢复能力事实**：SillyTavern 无整包恢复端点；纯前端插件无法恢复；原生增量恢复仅 Luker 与 PureTavern 支持；插件层四宿主全无增量恢复。所有未实现能力必须全盘写入文档，禁止只留在代码里。
<!-- End of Rulesync -->
