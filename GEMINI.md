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

---

项目通用工程规则与 `tavern-harness` 统一开发红线见同目录 `AGENTS.md` 与 `.trellis/spec/guides/`；AGY Lab 全局行为准则与通用调度协议见 `~/.gemini/GEMINI.md`。本文件仅承载 **AGY Lab 在本项目的专属约定**。

<!-- AGY-PROJECT-PROTOCOL:START -->
## AGY Lab 本项目专属约定（ST-pack-transfer）

1. **Swarm 角色与独占边界映射**（按 `.trellis/spec/guides/subagent-collaboration.md` 执行）：
   - `auditor`：只读普查相关代码、规范与界面清单。
   - `packmod`：弹窗与核心模块实施，独占各自声明的目标文件。
   - `reporter`：更新中心、报告、日志与队列界面优化。
   - `nitpicker`：独立红队质检，审查 `git diff`、极端小屏溢出、CSS 双前缀作用域、跨模块断链与超时风险。
2. **宿主与独立 Web 扩展更新二分法**：宿主环境经 `src/ui/host-bridge.js` 调用宿主原生扩展安装/更新端点；独立 Web 模式走内置纯前端 `src/core/repo-files.js`（`downloadRepoFiles`）递归树抓取。操作按钮文案 ≤ 4 字短名，补充说明收敛至 tooltip。
3. **本仓 AGY 收尾实机门禁**：多路合流后先跑通全仓 `npm test`、`npm run verify:rules` 与双态构建，再在本地唯一端口 `3040` 通过后台无头 CDP 探针验证并截图经 Coordinator 多模态终审。
<!-- AGY-PROJECT-PROTOCOL:END -->
