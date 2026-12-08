<!-- RULES-POINTER v1 -->
本仓工程规则唯一真源位于 `.trellis/spec/guides/`：`.trellis/spec/guides/rule-catalog.md`（30 条判据）、`.trellis/spec/guides/rule-details.md`（细则）、`.trellis/spec/guides/iron-rules.md`（会话注入铁律）、`.trellis/spec/guides/rule-triggers.md`（触发索引）。动手前先读，收尾前跑 `npm run verify:rules`（用法见 `.trellis/spec/guides/rule-catalog.md`）。
本文件只放指针、不复述真源条文；冲突以真源为准。

<!-- IRON-RULE:REPORT-ALL-WRITES v1 (2026-11-11 用户铁律，禁止删除) -->
# 铁律 0：任何配置写入与工具调用，必须全程出声（不可静默）

1. **禁止静默工具调用**：只要使用工具，同一条回复必须包含可读文本——说明“正在做什么、看到什么、下一步”，不得只发工具调用。
2. **写任何 AGENTS.md / GEMINI.md / harness 配置前**：必须先文字报备**绝对路径**、要改的内容、原因。
3. **写完必须立刻文字汇报**：实际写入结果、关键 diff 摘要，并**读回校验**（grep 到标记）。
4. 适用范围：pi / Codex / Gemini / Cursor / Copilot / OpenCode / DeepSeek 等全部 harness 指令文件；
   不含 Claude 类（CLAUDE.md / ~/.claude/**）。
5. 违反本条视为任务未完成；宁可不改，也不静默改。
<!-- /IRON-RULE:REPORT-ALL-WRITES -->

<!-- TRELLIS:START -->
# mini-trellis

This project uses mini-trellis as a memory layer. Working knowledge lives under `.trellis/`:

- `.trellis/spec/` — durable contracts (short markdown; read `index.md` first)
- `.trellis/research/` — topic inbox (`<topic>.md`; `README.md` is not a topic)
- `.trellis/workspace/` — per-developer journals

Record a session with `/mini-trellis:remember` (Claude/OpenCode), `/mini-trellis-remember` (Pi), or `$mini-trellis-remember` (Codex). When earlier decisions or relevant project rules are needed, use `mini-trellis mem recall "<topic or path>"`; expand evidence with `mini-trellis mem read "<ref>"`. No search is required for unrelated work. Promote lasting boundaries into spec with `mini-trellis-update-spec`.

Record only confirmed decisions, reusable research findings, or the session/compact handoff. Skip ordinary turns and unconfirmed guesses. New installs write notes without an automatic git commit; use `mini-trellis doctor` to check host wiring and `mini-trellis refresh --dry-run` before refreshing assets.

Keep confirmed rules short and faithful. Unconfirmed scope, exceptions, and implementation choices stay open or are labeled as inference, not added to the contract.

For a confirmed update, follow this short order: read the existing topic; edit that file; read it back and check the new rule, limits, and negations; run `python3 ./.trellis/scripts/add_session.py --title "..." --summary "..." --topic <actual-topic-path>`; read the journal and check its topic link. Journal-only success is not topic success; report partial writes accurately. New notes follow the requested or discussion language; updates preserve the document language.

When recall excerpts already answer the question with source and qualifiers, cite them and stop. Expand only missing context; do not repeat a lookup or fall back to dialogue-only `search` merely to reconfirm sufficient evidence.

mini-trellis does not create or drive tasks.

Managed by mini-trellis. Edits outside this block are preserved.
<!-- TRELLIS:END -->

<!-- TAVERN-RULES:START v3.6.0 -->
<!-- 本块由 tavern-harness/scripts/modules/rules_sync.py 自动生成，请勿手动编辑 -->
<!-- 真源: tavern-harness · registry/rules.json · 类别 dev · v3.6.0 -->
<!-- 同步时间: 2026-12-08T18:24:36Z -->
<!-- 内容哈希: sha256:70227f4298a1bd211907b18cc32544a3ebd83e17c60d8dc3394a0d9f9a0842ac（仅覆盖规则正文，不含头部与项目覆盖） -->
# 统一开发规则（v3.6.0 · 酒馆开发）

> 本块由 tavern-harness 生成，请勿手改正文。
> 规范全文在 `.trellis/spec/`；项目特例写文末「项目覆盖」。

## 通用红线

- **G-01** 需要用户决策时用问答工具，一次聚合多个问题；重大设计多轮问答。
- **G-02** 任何工具调用前先输出可见短汇报；禁止无文本直接调工具。
- **G-03** 多项改动先落计划文件；验收标准不得 TBD；执行中实时勾选。
- **G-04** 用文件实时记录进度与交接；丢弃 AI IDE 上下文后可续跑。
- **G-05** 独立任务并行发起；命令非阻塞；禁止空等与轮询。
- **G-05b** 绝对禁止一切阻塞式等待（全 agent 全域）：`TaskOutput(block=true)` 及其全部变体（`block: true`/`"true"`/`1`/省略默认值/带超时阻塞读取）一律禁用，只允许 `block=false` 一次性快照；前台命令、`run_in_background=false`、>10 秒 `timeout`、`sleep`/`Start-Sleep`/`tail -f`、while 轮询、同步子代理派发、串行接力同样禁止。长任务后台启动即返回，完成通知驱动。穷举清单见 `.trellis/spec/guides/iron-rules.md` 第 47 条。
- **G-06** 子代理任务自包含；模型与并发由用户裁定；阻塞宿主不开子代理。
- **G-07** 删除、覆盖、装依赖、大重构、对外写操作前必须显式授权。
- **G-08** 删除一律走回收站或归档；禁止用命令直接删除。
- **G-09** 变更用 diff 与块级编辑；禁整文件覆盖与 shell 重定向写源码。
- **G-10** Git 只用显式 pathspec；提交前校验暂存区；完成即推 origin。
- **G-11** 交付物零凭据、零隐私、零真实数据、零本机绝对路径。
- **G-12** 先检索复用；UI 复用设计系统；DB 复用 schema 与迁移；不自造。
- **G-13** 运行时零 CDN 与网络引用；无法本地化须说明并隔离。
- **G-14** 脚本禁硬编码业务数据；路径、端口、URL、阈值一律读配置。
- **G-15** 一仓一份脚本目录；模块登记；中控统一派发；禁一次性脚本。
- **G-16** UI 文案短；禁长句、合并连词、分隔符、括号说明、说明性副标题。
- **G-17** UI 布局紧凑；禁大间隔、大空白、横竖颠倒；改动必须截图检查。
- **G-18** UI 区域用阴影或色差区分；禁线条分割、边框滥用、卡片套卡片、中控台风格。
- **G-19** 异步等待必须有界；Worker 终止后置空；高频 DOM 更新用 rAF 合帧。
- **G-20** 耗时操作有进度与结果；失败不静默、不整体中断。
- **G-21** 发版前测试全绿、零回归；未验证项不得写成已验证。
- **G-22** 改前读 spec；复杂功能先写设计再写代码。
- **G-23** 文档、注释、回复用中文；代码标识符与专有名词除外。
- **G-24** 工作流改动覆盖 skills、MCP、agent、配置文件与 TDD，并留验证证据。
- **G-25** 单一真源；禁散落规则与副本；规范入 spec，注入只留短摘要。
- **G-26** 任何完成声明必须有可复现证据；未验证项如实标注。
- **G-27** 多事项物理分行；禁连词、分隔符、括号合并；单项断言独立成行。
- **G-28** 对话正文不贴完整文件内容；落地文件，只给可点击路径。
- **G-29** opencode/workbuddy 会话必须用子代理多并行推进；禁止主代理单干。
- **G-30** 子代理必须使用免费模型；调用前实时查询注册表并确认 cost 输入输出均为 0；禁止误用付费模型。
- **G-31** 输出与工具调用禁止简写；禁止把用户简写直接当作具体模型、工具、仓库或路径名。
- **G-32** 禁用 checkout --/restore/reset --hard/clean -fd 回滚未提交改动；回滚前先 stash 或备份并报备路径。（来源 ST-pack-transfer/iron-rules#40）
- **G-33** dev server 等长驻服务用系统命令起独立进程（Start-Process/nohup/setsid），禁用 agent 内置后台 shell。（来源 ST-pack-transfer/iron-rules#38）
- **G-34** 读数/体积/进度同源实时可复核；读不到显示「未提供」，禁假 0/假缓存/假成功。（来源 ST-pack-transfer/iron-rules#5）
- **G-35** 禁重复造轮子：通用算法/格式/API 封装优先用三方库或仓内去重，自写仅限业务逻辑。（来源 ST-pack-transfer/quality-guidelines 三方库规范）
- **G-36** 主代理只兜底：全局调配、仲裁、进度勘察、多模态复核；子代理不可用时才亲自实现。（来源 ST-pack-transfer/subagent-collaboration#G-8）
- **G-37** 派发角色按内置→仓内专用→主代理亲自三级顺序选，不跳级；亲自做须记降级原因。（来源 ST-pack-transfer/subagent-collaboration#G-10）
- **G-38** 仓内专用角色统一入库（.zcode/agents/*.md）、纳入 git、随时可调用；禁散落临时目录。（来源 ST-pack-transfer/subagent-collaboration#G-11）
- **G-39** 每个子代理独占产出文件；同一文件同一时刻只有一个写者；只读角色只给读工具。（来源 ST-pack-transfer/subagent-collaboration#G-12）
- **G-40** 一轮并发派发多角色子代理成蜂群，主代理同轮推进自身工作；禁串行接力、禁 wait/轮询空等。（来源 ST-pack-transfer/subagent-collaboration#G-9）

## 酒馆开发红线

- **D-01** 宿主差异只进单一 host-bridge；业务层禁宿主名判断。
- **D-02** 注入样式双前缀；禁全局选择器；配色继承宿主变量。
- **D-03** 纯前端主路径闭环；后端只作可选增强，适配器加特性检测加静默降级。
- **D-04** 跨宿主插件禁用宿主补丁桥；只用可移植子集并标注可用性。
- **D-05** API 事实以官方文档为准；禁翻宿主源码找内部 API。
- **D-06** UI 落点只认官方文档；设置页只放设置；复杂 UI 用官方 Popup 与 RENDERED。
- **D-07** 安装后即可用；第三方库本地 vendor；不得要求用户构建。
- **D-08** 插件可独立运行；无后端、离线、卸载后仍可用。
- **D-09** 发版前跑项目测试与产物校验；E2E 只对 Dev 实例。
- **D-10** 开源基线：零隐私、零凭据、真实数据隔离；提交用隐私邮箱。
- **D-11** 扩展目录按宿主约定；Luker 用户扩展平铺，禁嵌套 third-party。
- **D-12** 前端性能有预算；交互反馈、首屏、拉取时间在 Dev 复测并留数字。
- **D-13** 动手前先盘点宿主原生能力（拉取/上传/下载/扩展管理/存储/通知），原生已实现的不在插件内重造，并发时宿主优先。（来源 ST-pack-transfer/iron-rules#28）
- **D-14** 同一作者/仓库只允许一个安装 URL；禁本地链接，一律 remote link；私有仓提示需登录。（来源 ST-pack-transfer/iron-rules#32）
- **D-15** 主人说「基石」= ST-Delegation-of-authority 仓（Authority 后端，D:/Repo/Tavern-repo/Myfork/ST-Delegation-of-authority）；禁止猜成 tavern-harness/Harness-repo；向基石贡献走其上游 issue+PR。（来源 ST-pack-transfer 2026-11-22 主人明令）
- **D-16** 全宿主恢复事实：ST 无整包恢复端点、纯前端插件无法恢复、原生增量仅 Luker+PT 支持、插件层四宿主全无增量恢复；所有未实现能力必须全盘写入文档，禁止只留在代码里。（来源 ST-pack-transfer 2026-11-22 审计主人明令）
- **D-17** 发现即修复到底，禁止遗留（行为+输出双层面，唯一定义=全部干完）：①「没有遗留」的唯一标准是把任务清单全部干完，直到客观上没有任何事情可推进为止——核心工程（如增量恢复接线与后端联动）必须当场实施，严禁标「下一阶段/已规划」收尾；②行为层——任何未完成项、任何停止都不被允许，一律当场完成或当场派发实施工作流闭环；③输出层——严禁出现「遗留、待办、未完成、待裁定、TBD、暂停、挂起、后续再、下一阶段再做」及近似语义字眼；④修复引入回归必须修到全量全绿。（来源 ST-pack-transfer 2026-11-22 主人明令，永久遵守）
- **D-18** CI 部署策略：所有 action 每一次推送都重跑重部署并留下记录（Pages 部署 cancel-in-progress 必须为 false）；只有 release（v* tag）时才打 tag、分发 offline HTML、清理历史并置 active deployment。（来源 ST-pack-transfer 2026-11-22 主人明令）
- **D-19** 日常被动汇报与发版强验真二分法：日常普通 push 结束写回 .github/run-report/（[skip ci]），本地 pull 被动接收，禁止自造轮询；发版（v* tag / Release / 交接）必须复用原生 gh run watch 实时流式回传云端日志到本地并取得 checks/release/deploy 全绿、Release 资产与双 Pages HTTP 200 实证后方准交接。
- **D-20** 一切工作走 CreateWorkflow 工作流：任何修复/勘察/文档/铁律落地一律 CreateWorkflow 派发执行；主代理只协调、派发、汇总、仲裁、进度勘察；只有主人明确说「主代理干」时主代理才亲自动手；禁裸 Agent/普通子代理/主代理默认亲干。（来源 ST-pack-transfer 2026-11-22 主人明令）
- **D-21** 铁律 hook 注入频率：zcode 环境每 3 条用户消息插入一次铁律（原 5 改 3），会话启动强制注入不变；注入源唯一 .trellis/spec/guides/iron-rules.md，新铁律必须同步写入该文件才会被注入。（来源 ST-pack-transfer 2026-11-22 主人明令）

## 规范入口

- `.trellis/spec/tavern-dev/index.md`

## 技能策略

- 允许 pack：dev, upstream
- 禁止 pack：card, infra

## 项目覆盖
（本仓自有内容，同步器保留；无则留空。）

- 规范入口覆盖：基石「规范入口」指向的 spec 根在本仓未随基石同步落地；本仓实际分层规范索引为
  `.trellis/spec/frontend/index.md` / `.trellis/spec/backend/index.md`，规则判据为 `.trellis/spec/guides/rule-catalog.md`。

<!-- TAVERN-RULES:END -->

## 项目入口与边界（项目级通用）

SillyTavern / Luker / TauriTavern / PureTavern 纯前端数据包转运工具（Authority 服务端为可选增强层，静默降级）。

- **架构与规范唯一入口**：
  - 开发指南与模块说明：[docs/dev/DEVELOPER-GUIDE.md](docs/dev/DEVELOPER-GUIDE.md)
  - 前端与 UI 规范：`.trellis/spec/frontend/index.md`（CSS 必须挂在 `#app.app-container` 或三个覆盖层根之下；模板唯一源于 `src/ui/workbench-template.js`）
  - 核心与同构规范：`.trellis/spec/backend/index.md`（`src/core/` 禁止 DOM 依赖；平台码 `st|luker|standalone` 与布局码 `st|l|tt|pt` 经 `src/ui/host-bridge.js` 的 `hostLayoutCode()` 归一）
  - 工程规则与细则：`.trellis/spec/guides/rule-catalog.md`、`.trellis/spec/guides/iron-rules.md`
- **常用命令**：`npm test`（全量单测）、`npm run build` / `npm run build:offline`（双态构建）、`npm run preview`（本地唯一端口 `3040`）、`npm run verify:rules`（全套静态与规则守卫）、`npm run docs:verify`（文档基线校验）。
- **硬性边界**：禁止向本地酒馆实例目录直接写入或复制文件（实例更新仅走 Git）；第三方本地库 `src/vendor/` 勿改动；功能/行为变更须同提交更新 `docs/dev/DEVELOPER-GUIDE.md` 与 `README.md`。
