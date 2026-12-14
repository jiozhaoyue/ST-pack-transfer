# Frontend Development Guidelines

> 本仓前端（`src/ui/**`、根 `index.js`、`index.html`、`style.css`）的**真实**约定，不是理想设计。
> 项目形态：四酒馆（SillyTavern / Luker / TauriTavern / PureTavern）数据包转运工具，
> **纯前端为主、Authority 服务端为可选增强层**（适配器 + 特性检测 + 静默降级）。

---

## Overview (概述)

本目录收录前端开发规范。每条约定都应能在代码里指出出处（文件路径 + 符号名）。
标注「待验证」的条目表示尚未在代码中证实，其后必须写明验证方法——**禁止臆测**。

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | 三形态入口（独立 Web / 宿主插件 / Node 测试）、`src/**` 分层、构建与部署 | 就绪（2026-09-24 校正） |
| [Component Guidelines](./component-guidelines.md) | 宿主内 UI 注入（幂等 + 自愈）、注入按钮工厂、单一模板源、CSS 作用域铁律、DOM 注入防线 | 就绪（2026-09-25 刷新） |
| [Host Capabilities](./host-capabilities.md) | 宿主能力获取决策树、原生弹窗适配器契约（**含"宿主无 alert，信息提示用 `Popup.show.text`"**）、降级反例构造法、现存能力面表、**UI 控件合宪性（死控件取证）**、Luker selection 契约、**四宿主原生局域网同步边界**（导出入口事实表已拆至 `host-backup-entries.md`） | 就绪（2026-11-10 拆分后重建指针） |
| [DOM Write Scope](./dom-write-scope.md) | **宿主 DOM 写入作用域**：锚点白名单（穷举）、`check:dom-scope` 守卫、运行期归因仪器与实测读数、仪器自身的坑、跨宿主安装落点 | 就绪（2026-09-26 新建） |
| [Hook Guidelines](./hook-guidelines.md) | 宿主生命周期接入、备份/恢复端点、CSRF、全局命名空间（**仅 1 个已登记的只读探针**） | 就绪（2026-09-27 刷新） |
| [Resume Checkpoint Invariant](./resume-checkpoint-invariant.md) | **断点续传的「已完成」判据**：不变量（清单里的条目必须已写进产物）· **曾经的违反与其实测读数** · **既有两处断言为何各锁一半**（锁机理 vs 锁不变量）+ 通用判别法 · 修法 (a) 的四段实现与三处「计划被证据否决」 | ✅ 就绪（2026-09-28 **已修**；实现细节见 `state-management.md` §8） |
| [Chat Store Seam](./chat-store-seam.md) | **纯库模式（聊天收进数据库、磁盘无 jsonl）的跨插件接缝**：`ChatFilesysApi` v1 契约、消费侧降级阶梯、绑定判据与易错点、增强包为何在源包层做、未做到项 | 就绪（2026-09-27 新建；**供给侧尚未实现**） |
| [State Management](./state-management.md) | 内存 Blob 生命周期、TaskManager 断点续传、rAF 合帧 | 就绪 |
| [Quality Guidelines](./quality-guidelines.md) | 验证矩阵、守卫命令、转义层契约、10 条禁止模式、纯逻辑可单测约定 | 就绪（2026-09-26 刷新） |
| [Type Safety](./type-safety.md) | JSDoc 契约、运行时目标守卫、manifest 校验 | 就绪 |
| [迁移用户流程](./migration-user-journey.md) | 默认完整迁移、双端向导、统一计划与独立交付 | 已裁定目标契约（2026-10-01）；**计划快照 S1 / 源端三类交付 S2 / 向导默认入口 S5-2 已实现（2026-10-13）** |
| [迁移安全与证据](./migration-safety-and-evidence.md) | 目标备份、写入门、完成判定与安全重试 | 已裁定目标契约（2026-10-01）；**写入门 S3 / 核对四态 S4 已实现（2026-10-13）** |
| [迁移兼容与验收](./migration-compatibility-and-release.md) | 旧会话**强制作废**、渐进重构、真人验收与 file:// 离线交付 | **§3.1 按用户裁定 U-1 改写为硬拒绝（2026-10-13）**；§3.5 向导与离线单文件已实现 |
| [异步阶段超时/取消边界](./async-bounds.md) | **每个 `await` 的边界与取消路径**：阶段边界表（含 `file:line`）· 「总时长 vs 间隔」两种口径 · 三个**刻意不设上限**的阶段及其代价 · 停滞守卫契约 · **测量装置 `createStageRecorder`** 与**实测读数**（Dev ST：TTFB 141ms / 685MB 传输 60.1s / 块间最大间隔 651ms） | ✅ 就位（2026-10-14 新建 + **已取首批实测读数**；Luker / 慢速网络 / 上传方向仍未测） |
| [工作台单一视图与局域网互传](./workbench-single-view.md) | **迁移向导外壳已整体删除**（六步步骤条 / 向导·高级模式切换 / 不兼容门）· `[hidden]` 与 `display` 的特异度事故 · **配色只用 `--SmartTheme*`** · 文案纪律（无说明、无黑话）· 控件纪律（枚举 / 单列 / 紧凑折叠）· 宿主动态识别四宿主判据 · **WebRTC 一次性取件码互传**与必须如实告知的两跳信令限制 | ✅ 就位（2026-10-14 新建；端到端实测 300 KB 字节级一致） |
| [工作台三层架构与 CSS 铁律](./workbench-three-layer.md) | **模块/流程/外壳三层契约**（模块层唯一实现）· 阶段门控与 `hidden` 不移出 DOM 的理由 · **三条 CSS 铁律**（无外层滚动 / 浮层必锚行 / 单行不折，均带 E2E 断言）· body 级浮层的作用域根约定 · **单测夹具须与模板同构**（真实事故）· 模板字符串注释禁反引号 · 首装引导拦截点击（E2E 必读） | ✅ 就位（2026-10-24 新建；断言固化为 `e2e/standalone/specs/s1-remedies.e2e.cjs` 15/15） |
| [UI 编排铁律](./ui-orchestration-rules.md) | **工作台 UI 定型规范**：布局/控件/文案/帮助四节（每节「规则 + 判据 + 守卫」）· **按钮动词封闭集**（新增按钮先扩表再写码）· 帮助层「常驻说明为零、说明只活在引导层与「?」浮层」· `HELP_TOPICS` 键与 `data-wb-module` 防悬空 | ✅ 就位（2026-10-24 新建；动词表断言 `test/ui-verb-table.test.js`，悬空断言 `test/help-topics.test.js`） |
| [Luker 2.9 账户窗口](./luker-2.9-account-window.md) | **2.9 账户改版事实**：自绘窗口（`dw-layer` / `.dw-foot`）、`openAccountWindow({tab})`（关窗才 resolve ⇒ 必须 `void`）、备份页注入锚点、`.dw-chip` 勾选读取、存储页 `storage-kind` 跳转、忙态只认 `.busy` | ✅ 就位（2026-11-09 源码取证；单测 `test/account-window-29.test.js` 8 例） |
| [资产列表导出](./asset-list-export.md) | **只输出官方扁平 JSON 数组**（`id/type/name/description/url`），供「下载扩展和资源菜单」加载；入口只在每张图表卡与从宿主拉取；宿主 discover + manifest 取 URL；无 URL 如实提示 | ✅ 就位（2026-11-09；单测 `test/asset-list.test.js`） |
| [S3 / WebDAV 传输](./transfer-s3-webdav.md) | 共用分片/清单/断点协议；S3 HEAD/Range/multipart；WebDAV OPTIONS/PROPFIND/MKCOL 全降级；405/401/409/CORS 分类；`#transfer-view` 统一面板 | ✅ 就位（2026-11-09；小规模单测 `transfer-plan` / `transfer-runner` / `webdav-client`） |
| [宿主能力矩阵与原生复用判据](./host-capability-matrix.md) | **四宿主 × 传输/备份能力矩阵**、插件各能力来源判定（用原生 / 补位 / 自建）、**原生 LAN Sync 为何接不了插件包**（单位是类目文件不是 zip）、**三层分层裁定**、TT 可抄的设计清单 | ✅ 就位（2026-11-10 用户裁定「三层分层」） |
| [UI 实测通道：无头 Playwright](./ui-verification.md) | **禁止 Claude 预览做 UI 验证**（用户 2026-11-12 明令）· 一律 `e2e/` 库 + 后台无头 Chromium · 端口显式占用即失败 · 读数与截图落盘 · 最小脚本骨架 | ✅ 就位（2026-11-12；参考实现 `e2e/standalone/verify-ext-scope.cjs`） |
| [全维度治本矩阵测试流程](./matrix-testing-protocol.md) | **五层递进质量闸门（静态全键与漏导、全量单测、双态同源构建、三维无头 Chromium 矩阵、无遮挡分块多模态与双路红队）** | ✅ 就位 |
| [存储审查面板](./storage-inspector.md) | **浏览器 / 宿主同一个面板**：初始来源 = 点击的那一行，面板内可切换；占满 `.app-main` 内容区；只读；provider 响应契约；浏览器 L0 五类与下钻；宿主能力显式声明表；`?` 不伪造；验收脚本 `ui-verify-storage-inspector.cjs` | ✅ 就位（2026-11-11；UI 取证 26/26，桌面 1280 + 手机 380） |
| [四宿主备份入口事实表](./host-backup-entries.md) | DOM 锚点、导出端点、各宿主文档清单、插件行为边界、硬规则、Luker 2.9 窗口、实测阻塞与对应实现 | ✅ 就位（2026-11-10 从 `host-capabilities.md` 拆出） |
| [扩展管理与 Git 账号](./extension-git-manager.md) | **宿主安装契约**（URL 最后一段=目录名 ⇒ `/tree/<ref>` 必须解析成「根+ref」；`branch` 不收 commit）· URL 归一规则 · 多站点多账号与**凭据存放位置**（设置→隐私三档开关，默认全部仅浏览器，按档剥除服务端副本）· **管理员专属 UI 对非管理员完全不渲染** · 私有仓凭据注入的风险 · 站点 API 端点/鉴权 · 更新检查只读判据 | ✅ 就位（2026-11-11 P2；2026-11-16 补隐私区与管理员规则；单测 29 例 + UI 取证脚本 + Dev Luker 实测） |
| [扩展管理列表行布局：合理折行与空白约束](./ext-row-layout.md) | **用户明令：不散开换行、不省略号，但必须合理折行**。判据：行内子元素 top 极差 ≤8px、行高 ≤56px、无 `text-overflow:ellipsis`、长文本自身 `overflow-wrap:anywhere`。含正确/错误 ASCII 对照与实现片段 | ✅ 就位（2026-12-09；`test/ui-ext-row-layout-contract.test.js` 5 例 + 无头 CDP 几何实测 38px/4px/零省略号） |
| [目标平台统一 UI](./target-platform-ui.md) | **平台元数据唯一真源** `src/data/target-platforms.js` / **配色唯一真源** `src/data/target-ui.js`；统一鲜艳色 + 目标平台文字永远白色；禁止 per-target `--accent` 覆盖与本地 `TARGETS` 数组；桌面/手机同一顺序 | ✅ 就位（2026-11-17；`test/target-ui.test.js` 4/4） |
| [手机扩展包内单选与数据包收起](./mobile-extension-package.md) | **包内页签只能选一个包**：`extSelectedPackageId` 单一真源，下拉/复选框/点卡片/批量全部走 `selectPackageForExtension()`；确定性自动选第一个，不再靠安装报告重渲染“偶发修复”；手机数据包列表头常驻收起按钮 | 🟡 代码就位，待运行时验收（2026-11-17） |
| [任务队列三态](./task-queue-log-panel.md) | **任务队列不是独立页**：点日志半展开到队列 → 再点全展开日志/队列双页签 → 再点收起；禁止独立队列视图与双滚动条 | ⏳ 待实现（用户 2026-11-17 裁定） |
| [体积模型](./size-model.md) | **体积测量/预测全覆盖**：全部类目、ZIP/分卷开销、生成/剔除项、扩展模式、Git 剔除、引擎载体、差量/去重、未知项；禁止固定压缩比与假精确 | ⏳ 待实现（用户 2026-11-17 硬要求） |
| [摄像头与二维码扫描防崩溃契约](./camera-qr-scan.md) | 取流/播放有界等待与迟到流回收、轨道级降档 + 640 降采样共用画布、命中幂等、失败不关层；单测双文件 + 无头 CDP 假摄像头守卫 | ✅ 就位（2026-12-15；`tooling/scan-camera-cdp-check.cjs` 26/26） |

> 上述三份“迁移”文档是经用户批准记录的**后续目标契约**，不是当前实现事实；其中拟新增签名、测试和验收均有状态标注。不得据此宣称产品已完成迁移向导或双击离线交付。

> 现行质量门槛：`npm test` 全绿（当前 **95 个测试文件 / 934 passed / 2 skipped**，零回归），
> 外加**五条**静态守卫 `npm run check:css-scope`、`npm run check:dom-injection`、
> `npm run check:template-source`、`npm run check:control-consumer` 与 `npm run check:dom-scope`
> （详见 quality-guidelines.md 与 dom-write-scope.md）。
>
> **实例 E2E（`npm run e2e`）不是发版门槛**，因为它需要实例在跑且**只许连 Dev 白名单**
> （`8001` / `8003` / `8899`，Real 端口出现即拒绝）。当前覆盖：端口守卫负例（21 项，
> D-12 域名强制——实例目标一律 `*.localhost` 命名式域名，裸 `localhost`/`127` 与域名端口
> 错配即拒）+ 加载冒烟（`8001` / `8003`）。契约与纪律见 `../guides/instance-e2e-and-data-sync.md`。
> 同一事实只允许一处权威表述；遇到冲突以本目录文档与根 `CLAUDE.md` 为准。
>
> ⚠ **单个 spec 文件不得超过 Trellis 的 `context_injection.max_file_bytes`（32768 字节）**——
> 超限会被**静默截断**，拿到半截规范的 agent 比拿不到更危险。
> 2026-09-25 因 `component-guidelines.md` 涨到 36.7 KB 而拆出 `host-capabilities.md`；
> 2026-09-26 再拆出 `dom-write-scope.md`。
> 🔴 **已超限（2026-09-28 实测）**：`component-guidelines.md` = **33789 字节 > 32768** ⇒
> **该文件当前会被静默截断**（P-2 类危险：读到半截规范的 agent 比拿不到更危险）。
> **下次动它时必须先按主题拆出新文件**。
>
> （历史记录）曾写到：
> 往该文件新增任何内容前，**先按主题拆出新文件**，不要直接追加。
> 新增内容后请 `wc -c .trellis/spec/frontend/*.md` 自查。

---

## How to Fill These Guidelines (本目录的维护约定)

1. 写**本仓真实约定**（能在代码里指出出处），不写理想设计
2. 代码示例从本仓摘取，路径与符号名逐字核对后再落笔
3. 列出**禁止项**，并写清原因（附真实事故更佳，本仓已发生多起）
4. 记录**已踩过的坑**；无法证实的结论标「待验证」并写明验证方法

目标是让 AI 助手与新人无需通读全仓，即可理解本项目实际如何运作。

---

**Language**: 文档、注释与回复**一律中文**（代码标识符、命令输出、专有名词除外）。
这是对仓群统一规则 L0-15 的落实，**有意覆盖 Trellis spec 模板的 English-only 默认**——不要按模板改回英文。
