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

## 项目覆盖
- 规范入口覆盖：本仓实际分层规范索引为 `.trellis/spec/frontend/index.md` / `.trellis/spec/backend/index.md`，规则判据为 `.trellis/spec/guides/rule-catalog.md`。

## 项目入口与边界（项目级通用）

SillyTavern / Luker / TauriTavern / PureTavern 纯前端数据包转运工具（Authority 服务端为可选增强层，静默降级）。

- **架构与规范唯一入口**：
  - 开发指南与模块说明：[docs/dev/DEVELOPER-GUIDE.md](docs/dev/DEVELOPER-GUIDE.md)
  - 前端与 UI 规范：`.trellis/spec/frontend/index.md`（CSS 必须挂在 `#app.app-container` 或三个覆盖层根之下；模板唯一源于 `src/ui/workbench-template.js`）
  - 核心与同构规范：`.trellis/spec/backend/index.md`（`src/core/` 禁止 DOM 依赖；平台码 `st|luker|standalone` 与布局码 `st|l|tt|pt` 经 `src/ui/host-bridge.js` 的 `hostLayoutCode()` 归一）
  - 工程规则与细则：`.trellis/spec/guides/rule-catalog.md`、`.trellis/spec/guides/iron-rules.md`
- **常用命令**：`npm test`（全量单测）、`npm run build` / `npm run build:offline`（双态构建）、`npm run preview`（本地唯一端口 `3040`）、`npm run verify:rules`（全套静态与规则守卫）、`npm run docs:verify`（文档基线校验）。
- **硬性边界**：禁止向本地酒馆实例目录直接写入或复制文件（实例更新仅走 Git）；第三方本地库 `src/vendor/` 勿改动；功能/行为变更须同提交更新 `docs/dev/DEVELOPER-GUIDE.md` 与 `README.md`。
