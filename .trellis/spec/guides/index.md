# Thinking Guides

> **Purpose**: Expand your thinking to catch things you might not have considered.

---

## Why Thinking Guides?

**Most bugs and tech debt come from "didn't think of that"**, not from lack of skill:

- Didn't think about what happens at layer boundaries → cross-layer bugs
- Didn't think about code patterns repeating → duplicated code everywhere
- Didn't think about edge cases → runtime errors
- Didn't think about future maintainers → unreadable code

These guides help you **ask the right questions before coding**.

---

## Available Guides

| Guide | Purpose | When to Use |
|-------|---------|-------------|
| [Code Reuse Thinking Guide](./code-reuse-thinking-guide.md) | Identify patterns and reduce duplication | When you notice repeated patterns |
| [Cross-Layer Thinking Guide](./cross-layer-thinking-guide.md) | Think through data flow across layers | Features spanning multiple layers |
| [Tavern Datapack Formats](./tavern-datapack-formats.md) | 四平台包布局/导入语义/互转约定与环境教训 | 任何涉及 ST/L/TT/PT 数据搬移的任务 |
| [Instance E2E And Data Sync](./instance-e2e-and-data-sync.md) | 实例端口/协议纪律、Dev-only 端口守卫契约、四宿主导出导入通道（含 ST 无整包导入）、搬数据的语义纪律、**覆盖率判定三口径（路径 / 宿主落盘名 / 单列不判）**、**ST 角色卡拆壳与版本归并**、**写入前链接子树守卫**、**功能矩阵 E2E 的实现纪律（真实打开工作台路径 · **锚点必须锚在宿主静态 DOM 上，不得锚在会被宿主消费掉的 UI 上** · 持久化状态的增量判定 · **七种「红灯来自断言自己」（含「陈旧读数同时制造假红与假绿」「page.fill 静默不写入」）** · 放大夹具必须不可压缩）**、**PT 导入通道（页面内 fetch 补丁 · 四个坑 · best-effort 存储风险 · 路径比对不可用时的核对判据）**、**驱动宿主拉取路径（成本压缩 + 四处流程理解型假红）** | 要打开实例页面做自动化、要把数据搬进实例、要判「同步到底成没成」、要写/改 E2E 断言、或要把数据导进 PT 时 |
| [Subagent Collaboration](./subagent-collaboration.md) | 子代理来源唯一性 + 并行不阻塞 + 写权限边界 | **派发任何子代理之前**（含多链路并行审计/研究） |
> 🔴 **已超限（2026-09-28 实测）**：`instance-e2e-and-data-sync.md` = **47602 字节 > 32768** ⇒
> **该文件当前会被静默截断**。建议的拆法：把 §11.8–§11.10（宿主拉取的驱动纪律、PT 加载冒烟、
> 运行器 `--instance` / `--url` 的区别）整段搬到新文件 `host-pull-and-runner-discipline.md`，
> 并在本页登记；文内 §11.x 的交叉引用同步改名。**动它之前先拆**。

| [Plugin Driven Pack And Write Guards](./plugin-driven-pack-and-write-guards.md) | **插件驱动产包链**（九步流程 · selection 清初态 · 按目标前缀挑产物 · OPFS 残留清理 · R-20 硬门禁 · 端口纪律分层）+ **写入前三道守卫**（链接子树 / 宿主源码禁改 / `.git/objects` 只读冲突）+ 可重跑性判据（mtime 快照配对）+ 覆盖率两个口径陷阱 + 实例侧 E2E 的**视图切换**适配 | 要让**插件在实例内产包**、要把数据**搬进别的实例**、要判「同步到底成没成」、或要写/改**实例侧** E2E 断言时 |
| [Standalone Web And Cloud E2E](./standalone-web-and-cloud-e2e.md) | **独立 Web / 云子路径形态**的自动化：为何单开一套运行器（`npm run e2e:web`）、子路径为何是核心判据、四条「红灯来自断言自己」、两条已登记的既有事实（两个预设同集 · CDN 外链） | 要验无宿主形态、云/离线部署、独立形态的转换闭环，或要改 `e2e/standalone/**` 时 |
| [Instance Testing Discipline](./instance-testing-discipline.md) | **实例测试硬纪律**：任何时刻最多 2 个实例在线（默认 1 个）、只准 Dev、禁止宿主自动拉起浏览器、PT/TT 必须单独跑、收尾必停 | **每次要启动/测试任何酒馆实例之前** |
| [Public Repo Security](./public-repo-security.md) | 公开仓跟踪白名单、敏感串判定、filter-repo 历史重写与删库重建流程、发版纪律 | 公开仓发布前、任何历史清理、怀疑敏感信息入库时 |

---

## Quick Reference: Thinking Triggers

### When to Think About Cross-Layer Issues

- [ ] Feature touches 3+ layers (API, Service, Component, Database)
- [ ] Data format changes between layers
- [ ] Multiple consumers need the same data
- [ ] You're not sure where to put some logic
- [ ] You are adding an event kind, JSONL record, RPC payload, or config field
- [ ] UI / command code starts casting raw payload fields directly

→ Read [Cross-Layer Thinking Guide](./cross-layer-thinking-guide.md)

### When to Think About Code Reuse

- [ ] You're writing similar code to something that exists
- [ ] You see the same pattern repeated 3+ times
- [ ] You're adding a new field to multiple places
- [ ] **You're modifying any constant or config**
- [ ] **You're creating a new utility/helper function** ← Search first!
- [ ] Two files read the same untyped payload field with local casts
- [ ] Multiple branches update the same derived state from `kind` / `action`

→ Read [Code Reuse Thinking Guide](./code-reuse-thinking-guide.md)

### When Dispatching Subagents

- [ ] 用的是**本 agent 自带的子代理功能**？（不是 `trellis channel spawn` / pebrel / 外部 CLI agent）
- [ ] 多个子代理在**同一轮并发**发起？（不是逐个 await 串行）
- [ ] 主代理同轮也并行推进了自己的工作？
- [ ] 每个子代理任务写全了 范围 / 问题 / 期望输出 / 落盘路径？
- [ ] 有没有两个写者指向同一个文件？

→ Read [Subagent Collaboration](./subagent-collaboration.md)

### When Verifying AI Cross-Review Results

- [ ] Reviewer claims "user input can be malicious" → Check the actual data source (internal manifest? user config? external API?)
- [ ] Reviewer flags "missing validation" → Is the data from a trusted internal source?
- [ ] Reviewer says "behavior change" → Read the code comments — is it intentional design?
- [ ] Reviewer identifies a "bug" in test → Mentally delete the feature being tested — does the test still pass? If yes → tautological test

**Common AI reviewer false-positive patterns**:
1. **Trust boundary confusion**: Treating internal data (bundled JSON manifests) as untrusted external input
2. **Ignoring design comments**: Flagging intentional behavior documented in code comments as bugs
3. **Variable misreading**: Not tracing a variable to its actual definition (e.g., Map keyed by path vs name)

**Verification rule**: Every CRITICAL/WARNING finding must be verified against the actual code before prioritizing. Budget ~35% false-positive rate for AI reviews.

---

## Pre-Modification Rule (CRITICAL)

> **Before changing ANY value, ALWAYS search first!**

```bash
# Search for the value you're about to change
grep -r "value_to_change" .
```

This single habit prevents most "forgot to update X" bugs.

---

## Sub-Agent Dispatch Rule (CRITICAL)

> **派发子代理前必须核验模型，未指定时必须停下询问。**

1. 子代理一律使用低能力小模型；禁用 Kimi K3 与旗舰模型。具体模型按本仓群规则 L0-8 与当前平台可用列表选定，不在本页写死模型名。
2. 派发后立即核验实际生效模型（端点回执/日志）；若被路由到其他模型，立即停止并换模型重派。
   实测事故：显式指定 `DeepSeek-V4-Flash[free]` 后上游仍路由到 `gpt-5.6-sol`（2026-09-23）。
3. 未明确指定子代理模型时，**禁止**默认继承主线程旗舰模型；必须列出当前平台可用模型清单并请用户选定。
4. 并发 ≤3（免费端点实测 6 并发熔断）；子代理任务必须自包含（范围/问题/期望输出）。

详见 `AGENTS.md` L0-8。

---

## How to Use This Directory

1. **Before coding**: Skim the relevant thinking guide
2. **During coding**: If something feels repetitive or complex, check the guides
3. **After bugs**: Add new insights to the relevant guide (learn from mistakes)

---

## 已删除符号（禁止当作现行实现引用）

以下符号**已从源码移除**。若在某份 spec 正文里看到它们被描述为现行实现，**以本表为准**，该处属于待修过时内容。

| 符号 | 状态 | 现行替代 | 仍残留引用的文件 |
| --- | --- | --- | --- |
| `.st-converter-drawer-app` | 随抽屉注入删除，`style.css` 中 0 处 | 作用域根只用 `#app.app-container` 或自有覆盖层 id | `frontend/quality-guidelines.md`、`frontend/type-safety.md`、`frontend/component-guidelines.md` |
| `registerMenuButton()` | 扩展菜单（顶栏魔方棒）已禁止注入 | `mountExtensionRowButton()` / `mountNativeBackupButton()` 等经 `watchHostDom` 的注入点 | `frontend/component-guidelines.md` |
| `#pending-exports` / `.pending-head` / `.pending-row` | 模板中不得再出现 | `ExportQueue` 的当前容器 | `frontend/directory-structure.md` |
| `src/ui/migration-wizard.js` | **文件不存在** | 迁移向导现行实现见 `src/ui/` 对应模块 | `frontend/migration-compatibility-and-release.md`、`frontend/migration-user-journey.md` |

判定方式：引用前先 `ls` 或 `grep src/` 核实；核实不到即视为已删除，不得照着 spec 旧文实现。

---

## Contributing

Found a new "didn't think of that" moment? Add it to the relevant guide.

---

**Core Principle**: 30 minutes of thinking saves 3 hours of debugging.

- [Mini-Trellis Memory Layer](./mini-memory.md)
