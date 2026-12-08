# 会话交接 · 2026-12-07（规则与 AGY Lab Hook 落盘 + 行业最佳实践归档 + v1.0.0 第 3 阶段全面重启蓝图）

> 交接时间：2026-12-07 18:36
> 交接性质：纯文档交接（遵守铁律 1 / 铁律 79：本交接阶段零执行、零测试运行、零业务代码修改）。
> 工作区代码基线：继承自 `HANDOFF-2026-12-06-v1-stage2.md` 的第 2 阶段 5 路实施工作区全部改动（已跟踪改动 + 未跟踪新文件）**完整保留、零修改、零回滚**。

---

## 一、本轮已完成落盘 vs 尚未执行项（实事求是，严禁混淆）

### 1.1 已真实落盘的规则、Hook 与同步脚本（仅写盘，待新会话验证/执行）

| 文件绝对路径 | 变更类型 | 实际内容与用途 |
|---|---|---|
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/iron-rules.md` | 追加（铁律 102–106） | 新增：102（免费 `-response` 模型优先与派前确认）、103（浏览器后台无头 CDP、禁内置 browser）、104（持久服务必须系统级进程、禁 `IsDaemon`）、105（强制对齐所属 Harness 仓库 Spec）、106（AGY Lab 绝对加载真源与 Hook）。当前实测 `md5sum`：`f9b7d2c12ea38b287cac3580b7b9594e`（105 条，最大编号 106）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/dispatch.py` | 新建 | 跨客户端统一铁律 Hook 调度器（铁律 99），支持 `--client=agy --event=SessionStart\|PreToolUse\|Stop`。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/rules/block_builtin_browser.py` | 新建 | 硬拦截 AGY `browser_*` 工具与 `invoke_subagent(TypeName="browser")`（铁律 103）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/rules/block_agent_daemon.py` | 新建 | 硬拦截 `run_command(IsDaemon=true)` 启动持久服务（铁律 104）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/rules/check_subagent_dispatch.py` | 新建 | 校验 `swarm(action="add\|model")` 必须显式指定经核验模型且拒绝无 `-response` 坏路由；`invoke_subagent` 强制 `force_ask` 审批（铁律 96/97/102）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/rules/session_sync_check.py` | 新建 | `SessionStart` 核验 `~/.gemini/GEMINI.md` 是否包含真源最新 md5 及提示 `tavern-harness` 约束（铁律 105/106）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/.agents/hooks/rules/stop_smart_guard.py` | 新建 | 智能三态五层 `Stop` Hook（跳过外部 worker 与 `ERROR`/已延续回合，防止死循环；正常收尾动态注入 `<!-- stop-class -->` 与五层提醒，要求完成或调用 `ask_question`）（铁律 100/101）。 |
| `/home/jiozhaoyue/.config/AGY Lab/gemini/config/hooks.json` | 修改 | 保留 `deepseek-rate-guard`，新增 `iron-rules-guard` 挂载 `dispatch.py`（`SessionStart`、`PreToolUse`、`Stop`）。 |
| `/home/jiozhaoyue/Repo/Harness-repo/scripts/render-iron-rules.py` | 新建 | 从真源自动渲染 `iron-rules-index.md`、`agent-global-template.md`、`~/.gemini/GEMINI.md`（同步供 AGY Lab 加载）与 `~/.zcode/AGENTS.md`。 |
| `/home/jiozhaoyue/Repo/Harness-repo/scripts/verify-iron-rules.sh` | 修改 | 新增 `check_agy`（检查 `~/.config/AGY Lab/gemini/GEMINI.md` 哈希与 `hooks.json` 挂载 `dispatch.py`）。 |
| `/home/jiozhaoyue/Repo/Github-repo/ST-pack-transfer/.trellis/spec/guides/iron-rules.md` | 追加（58–60 条） | 补充本仓第 58–60 条（强制对齐 `tavern-harness`、后台无头 CDP + 有意义实况图、系统级持久服务与全免费 Swarm 优先），无日期字样以兼容 `no-dates-in-rules`。 |

> 上述 `dispatch.py` 四个关键测试场景（`invoke_subagent(TypeName="browser")`、`run_command(IsDaemon=true)`、`swarm(action="add")` 缺 model、`SessionStart` 哈希漂移提示）已于本轮实测输出正确 JSON 拦截/注入结果。

### 1.2 尚未执行的动作（必须由下一新会话第一批完成）

1. **`render-iron-rules.py` 与 `verify-iron-rules.sh` 尚未运行**：因为接到交接指令立即停手禁止执行，`~/.gemini/GEMINI.md`、`~/.zcode/AGENTS.md`、`iron-rules-index.md` 与 `agent-global-template.md` 当前仍为旧哈希（`974ed2779ec892f1624ee8297941e460`，87 条）。新会话第一步必须先运行渲染并校验！
2. **本地 `3040` 开发服务器当前未运行**：本轮先起过临时进程与 `IsDaemon`（均已彻底清理杀死，端口 `3040` 当前空闲）。新会话必须用**系统级 `systemd-run --user`** 拉起 `npm run dev`（端口 `3040`），绝不再用 `IsDaemon: true`。
3. **内置 `browser` 子代理已彻底禁止并清理**：`baf07afd-aff7-4d27-8f77-b36514c8197c` 已终止，所有后续页面打开与截图必须走**后台无头 Chromium + Node 原生 CDP**。

---

## 二、新会话启动顺序（严格顺序，不得跳步）

### 步骤 1：保证 AGY Lab 绝对加载最新真源（铁律 106）
1. 执行渲染与校验：
   ```bash
   python3 ~/Repo/Harness-repo/scripts/render-iron-rules.py
   bash ~/Repo/Harness-repo/scripts/verify-iron-rules.sh --hash
   ```
2. 运行 `bash ~/Repo/Harness-repo/scripts/verify-iron-rules.sh` 检查 `AGY Lab 绝对加载校验` 全 `[OK]`，并验证 `~/.gemini/GEMINI.md` 已包含最新真源 md5 `f9b7d2c12ea38b287cac3580b7b9594e` 与全部 105 条（编号 1–106）索引；如会话 `<RULE[user_global]>` 仍旧快照，提示用户新开一轮会话确保 100% 绝对加载。

### 步骤 2：系统级启动本地服务（铁律 104）
使用系统级用户单元拉起 `3040` 本地服务（完全脱离 agent IDE 进程树）：
```bash
systemd-run --user --unit=st-pack-transfer-dev --working-directory=/home/jiozhaoyue/Repo/Github-repo/ST-pack-transfer --property=StandardOutput=file:/tmp/st-pack-transfer-dev.log --property=StandardError=file:/tmp/st-pack-transfer-dev.log npm run dev
```
启动后通过 `systemctl --user is-active st-pack-transfer-dev` 与 `ss -tlnp | grep 3040` 核验服务存活与端口监听，向用户报告 `http://localhost:3040/` 已就绪及停止命令（`systemctl --user stop st-pack-transfer-dev`）。

### 步骤 3：核查可用模型 + 编写/更新规划 + `ask_question` 审批 Swarm 方案（铁律 102/105）
1. 实时调用 `swarm(action="models", all=true)` 核验模型（本会话 `18:26` 实测可用免费路由为 `agy-ext-4c41609e8fea` = `opencodego-response/subq-savant-1.4-free · 127.0.0.1:8317`，100% 配额；备选实施模型为 `agy-ext-6f90dda0ce06-high/max` = `opencodego/deepseek-v4.1-flash`，100% 配额）。
2. 先读齐 `tavern-harness` 规范（`~/Repo/Github-repo/tavern-harness/specs/tavern-dev/tavern-dev/` 与 `~/Repo/Github-repo/tavern-harness/docs/designs/st-pack-transfer/`），更新或新建本轮规划文件（`PLAN-v1.0.0-upgrade.md` 补充节或新计划文件，验收标准零 `TBD`）。
3. **主代理绝不自己编写业务代码或跑业务代劳**。通过 `ask_question` 一次性向用户呈报完整 Swarm 方案并等待审批：
   - 先用 1 路轻量探针测试 `agy-ext-4c41609e8fea`（`opencodego-response/subq-savant-1.4-free`）工具调用回环是否健康（此前旧 ID `agy-ext-76d1baf3a723` 无 `-response` 后缀曾报 Responses 400）；
   - 确认高并发最高并发数（≤5，推荐 3–5 路错峰间隔 10–12 秒防 8317 网关 429）；
   - 若核心复杂修改需 DeepSeek 协同，需在 `ask_question` 中明确征求用户同意后再混编，否则全高并发交由免费模型推进。

---

## 三、v1.0.0 核心升级目标（在 `HANDOFF-2026-12-06-v1-stage2.md` 基础上叠加用户最新硬要求）

### 3.1 规范化日志系统（i18n 小白日志 + 真正可查出问题的全链路诊断，拒绝本末倒置）
综合本轮检索的浏览器结构化日志优秀实践（OpenTelemetry/Structured Error Payload/Two-Tier Error UX）与 `tavern-harness/docs/designs/st-pack-transfer/log-taskqueue-design.md`、`issue-report-design.md`：
1. **双层并重，严禁只留小白黑话丢技术现场**：
   - **表层（用户可见）**：继续保留 `i18n` 小白友好摘要与可操作引导（`hint`），让普通用户看得懂发生了什么、下一步怎么做；
   - **底层（排障真源，绝不丢失）**：每条关键日志/错误条目必须携带完整结构化诊断负载：
     `{ id, timestamp, timeMs, level, stage, errorCode, correlationId, context, causeChain, stack, detail }`
     （仅对凭据/密钥键名走 `scrubDetailKeys` + `redact` 脱敏，**绝不吞掉** HTTP status、请求方法/脱敏路径、ZIP 条目名 `entryName`、目标平台/宿主类型、分片索引 `partIndex/partTotal`、阶段耗时 `durationMs`、原始 `err.name / err.code / err.message / err.cause`）。
2. **全边界捕获，做到「什么问题都能抓得到」**：
   - 注册全局 `window.onerror` 与 `window.onunhandledrejection` 接入 `logger.error`（带 `errorCode: 'UNHANDLED_RUNTIME' / 'UNHANDLED_REJECTION'` 与堆栈）；
   - 打通 `converter-worker.js` ↔ `worker-client.js` ↔ `task-diagnostics.js` ↔ `index.js` ↔ `.lq-error-box` 结构化错误透传（补齐 `PLAN-arch-stabilization.md` 提到的 `IO_WRITE_FAILED` / `ENTRY_FAILED` / `SYNTHESIZE_FAILED` 等）；
   - 覆盖 IndexedDB/OPFS 读写异常、S3/WebDAV/Git HTTP 4xx/5xx/CORS/超时、WebRTC/LAN ICE 失败与校验不匹配、`st-item-restore` 逐项失败、宿主 `/api/*` 异常，全部带 `correlationId`（按任务/请求生成）可跨队列行与日志面板一键关联过滤/复制导出；
   - 遵循 `log-taskqueue-design.md`：采集层全级别无损入账（含 `DEBUG`），展示层默认 `WARN/ERROR` 可按级别切换且按钮计数反映全量分布；修正模板初始 `active` 态与 `state.logLevels` 不一致的首帧闪烁问题；确保 `scripts/i18n-guard.js` 扫描覆盖 `src/app/**`。

### 3.2 规范化任务系统（有限状态机 + 行业最佳实践 + 对齐 `task-queue-log-panel.md`）
综合本轮检索的客户端任务队列最佳实践（FSM + AbortController + Backoff Jitter + Ring History）与 `tavern-harness` 规范：
1. **严格有限状态机（FSM）**：状态集合 `queued | running | retrying | paused | done | failed | aborted`，增加显式状态迁移守卫，禁止终态（`done/failed/aborted`）被二次改写或非法跃迁。
2. **真实取消与超界防护**：每个任务持有唯一 `id / correlationId` 与 `AbortController`，`signal` 必须透传至 Worker、压缩/解压条目边界、S3/WebDAV/LAN 网络请求与分批写入；`abort` 清理定时器/半成品/内存引用防泄漏。
3. **三态折叠与队列行故障可视（落实 `task-queue-log-panel.md`）**：
   - 严格实现进度条点击 `closed → half（队列） → full（日志/队列双切换） → closed` 三态，唯一滚动容器无双滚动条；
   - 队列行 `.lq-row` 失败时自动/一键展开 `.lq-error-box`，直接展示结构化 `{ stage, code, correlationId, reason, hint, entryName, detail }` 与「复制完整诊断」入口，禁止只输出「失败，详见日志」。
4. **解决 `HANDOFF-2026-12-06-v1-stage2.md` §2.3 全部已知隐患**：
   - 修复 `lan-transfer` 中 `q_done` 与最后一帧二进制数据的竞态及 legacy/peer 共享 `incoming/closeSession()` 误关风险；
   - 修复 `webdav-client` `W/` 弱 ETag 剥离；
   - 清理 `copy-audit` 剩余分号长句告警（`restore.unsupported.ttDelta` / `ptDelta`）；
   - 抽查第 2 阶段子代理自陈（`cloud-author`、`impl-st-host-index`、`impl-ui-charts-kb`）的 `git diff`。

### 3.3 后台无头 CDP 有意义截图、Docs 修复与四宿主实测
1. **排查并修复 Docs 站截图未解析 Markdown 问题**（见 `HANDOFF-2026-12-06-v1-stage2.md` §2.3 第 1 项），跑通 `npm run docs:shots && npm run docs:update && npm run docs:verify`。
2. **新增/完善后台无头 Chromium 原生 CDP 有意义业务实测截图脚本**：
   - 必须真实操作产生**可验证的业务状态图片**（而非空工作台首页），覆盖：
     - 独立 Web 导入测试包 → 转换生成导出包成功 + 待导出区与报告展示；
     - 本地云（`cloud:serve:s3` / `cloud:serve:webdav`）真实上传/下载**传输成功**截图；
     - 故障注入（如损坏包/断网/不兼容布局拦截）后 **日志面板（i18n 小白摘要 + 完整结构化诊断详情）与任务队列三态（半展开队列 + `.lq-error-box`）** 截图；
     - 独立 Web + Dev 四宿主（ST `8001` / Luker `https://8003` / PT `8005` / TT `1430`）遵循 `.trellis/spec/frontend/ui-verification.md` 分块截图（PC 2×2 四宫格 + 手机 390×844 上下分块）与独立多路子代理交叉读图审图，并在汇报正文内嵌最新图片。

### 3.4 第 3 阶段全量验收与 `v1.0.0` 发版
1. 全套命令全绿：
   `npm run kb:codegen && npm run check:kb && npm run verify:rules && npm run qa:static && npm run check:dom-refs && npm run check:css-scope && npm run check:dom-injection && npm run check:template-source && npm run check:i18n && npm run check:copy && npm run check:offline && npm run check:docs-privacy && npm run docs:kb -- --check && npm run docs:search -- --check && npm test && npm run build && npm run build:offline && npm run check:download-html`
2. 独立红队 `nitpicker`（多视角免费模型并发）反向审计全部 `git diff` 零 P0/P1 阻断；
3. 显式 pathspec 入库全部未跟踪源码/测试，同步更新 `package.json`、`manifest.json` 至 `1.0.0` 及 `README.md`、`README.en.md`、`docs/dev/DEVELOPER-GUIDE.md`，`git push origin main` 并打 `v1.0.0` tag 发布。
