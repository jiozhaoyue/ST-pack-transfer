# 响应式与美观铁律

> 来源：用户 2026-11-12 指令——「任何响应式的绝对不允许任何不美观的响应，绝对优先保持美观，
> 不为任何屏幕要塞下而硬做，也不能显示不全」。

## 1. 判据（违反即返工）

1. **不压扁**：任何控件不得被 `flex-shrink` 压到文字不可读、图标变形。控件的尺寸是 `flex:0 0 auto`
   或 `min-width:max-content`；宁可让容器换行/堆叠/滚动。
2. **不裁切**：功能性文字（按钮、下拉选中项、状态、读数）不得被 `overflow:hidden` 截断。
   内容型长文本（文件名、路径、URL）优先换行多行；确需单行时**必须** `text-overflow:ellipsis`
   且同一元素可读到完整值（`title`/详情区）。
3. **不塞**：放不下就**少显示**，不是压小。允许的退让顺序：
   ① 换行 / 堆叠 / 容器滚动 → ② 整块隐藏次要信息 → ③ 纯图标（带 `aria-label` + `title`）。
   **禁止** ①`line-clamp` 裁掉功能性文案 ②缩小字号硬塞 ③把两列压成一列细条。
4. **不出现半截**：隐藏/切换必须整块生效；不得出现半个字符、半个按钮、被盖住的 0 高度面板。
5. **唯一滚动容器**：手机形态只有 `.app-main` 滚动；内部面板 `overflow:visible`，避免「第二个滚动条」。

## 2. 现有实现落点

| 场景 | 做法 | 落点 |
| --- | --- | --- |
| 底部视图切换行 | 行内 `flex-wrap:nowrap`；溢出即整行退化为纯图标（保留可读标签） | `.view-switch.is-icon-only`、`applySwitchDensity()` |
| 图表卡片空间不足 | 优先隐藏占用可视化，标题与勾选保留 | `.vol-card.is-tight .vol-chart`、`initChartTight()` |
| 图表控制行 | 容器 `flex-wrap:wrap`，控件 `flex:0 0 auto` | `.chart-controls` |
| 教程按钮行 | `flex-wrap:wrap`，按钮不缩 | `.tutorial-card .acts` |
| 手机左右切换条 | 标签 `min-width:max-content`，绝不省略号 | `.mobile-switch .msw` |
| 手机空态文案 | 完整多行，不 `line-clamp` | `[data-view="mobile"] .empty-guide-card .guide-desc` |
| 手机下拉 | 可占满整行，不限制到截断 | `[data-view="mobile"] .field select{max-width:100%}` |

## 3. 已知不受本条约束的例外

- 列表行里的**单个超长标识**（包名、路径、URL、提交信息）使用单行省略号是刻意选择：
  行高与对齐必须稳定；但必须能通过详情区/`title` 读到完整值。
- `#app.app-container[data-view="mobile"]` 的**布局切换**（例如视图切换整行换到面板头第一行）
  属于容器级重排，不是「控件内文字换行」。

## 4. 禁止整块实色填充（2026-11-17 用户裁定）

**判据**：任何大面积可交互块（按钮、胶囊、徽章条、注入宿主的入口）都**不得**用品牌色/强调色整块铺底。
强调靠「浅染底 + 1px 品牌描边 + 品牌色文字 + 图标/色条」，不靠铺满。

- 允许：浅染 `*-soft`（约 14%–32% 透明度）、描边 `*-ring`、左侧 2px 色条、顶部内高光。
- 允许的微指示（不受本条约束）：≤16px 圆点/计数徽章、勾选标记、进度条填充、图表色块。
- 禁止：`background:var(--brand-*)`、`background:var(--accent)`、`background:var(--drop)` 直接铺在按钮/行/胶囊上。
- 对比度：强调控件文字与底色的实测对比度必须 ≥ 4.5:1（大字或粗体大字 ≥ 3:1）。

落点：`.btn.accent`、`.picker-btn[data-host]`、`.picker-item[aria-selected]`、`.mini:hover`、
危险操作按钮（`workbench-view.js` 的 `openModal` 分支）、教程主按钮。
自动守卫：`test/ui-solid-fill-guard.test.js`。

## 5. 手机端滚动与触控（2026-11-17 增补）

1. **唯一纵向滚动容器**：手机形态只有 `.app-main` 承担页面纵向滚动。
   仅当视图自带内部滚动（传输 `.transfer-body`、扩展 `.extension-body`）时，才允许对 `.app-main` 禁外滚；
   **禁止**把 `overflow-y:hidden` 写成全局规则，否则设置/数据包内容会被裁掉且滚不到。
2. **触屏桌面布局**：平板横屏、Duo 展开、触控笔记本走桌面布局时，折叠箭头 ≥24px，
   紧凑文字按钮 ≥28px（`@media (pointer: coarse)` 兜底）。
3. 验证方式：13 视口矩阵 `node tooling/ui-audit/matrix.cjs`，产出截图 + `probe.json`；
   重点看 `phone-320x568`、`fold-280x653`、`duo-unfolded-1114x705`。

## 6. 防维护地狱与紧凑设计原则（架构升级新增）

1. **图表微缩色带原则**：禁止因卡片高度或宽度偏小而把 `.vol-chart` 整块 `display:none` 隐藏。
   空间受限时通过 `.is-tight` / `.is-band` 降级：条形占用图最小可拖至 **`12px` 单条色带**（隐藏内边距与装饰，保留各分类色彩比例与 tooltip 可读性）。
2. **主/副导航槽位物理分离**：一级主导航 `.view-switch`（4 个视图按钮）与 `.help-btn` 必须独占顶栏 `.panel-head--switch` 安全宽度；
   二级分段（如 `#transfer-tabs`）独立落在面板内次级槽位 `.transfer-subbar`，严禁在窄屏挤压裁掉主按钮；`.help-btn` 采用 `inline-flex` 双轴居中。
3. **单一数据包列表投影**：全站只维持唯一的数据包工作区列表，所有转换、合并、局域网互传、云端备份与扩展扫描均投影自同一源集合，禁止在子面板重复堆叠第二个文件列表。
4. **队列无腰斩与结构化错误直显**：纵向队列 `.lq-list` 内每一行 `.lq-row` 必须 `flex: 0 0 auto`（禁止 flex 垂直压缩裁字）；
   失败条目自动展开 `.lq-error-box`，由 `src/core/task-diagnostics.js` 输出 `{ stage, code, reason, hint, entryName }`，禁止只给「失败，详见日志」。
5. **双向 DOM 零幽灵原则**：静态守卫 `tooling/check-dom-refs.mjs`（`npm run check:dom-refs`）双向校验 JS 静态 `getElementById`/`querySelector('#...')` 必须存在且模板 ID 不留死骨架。
6. **三形态双引擎 + 拍照扫码闭环**：扫码控制器 `src/ui/lan-scan-controller.js` 优先调用原生 `BarcodeDetector`，回退 `jsQR`；
   `.scan-overlay` 层级（`z-index: 10050`）高于插件模态遮罩（`10000`）；非 HTTPS 局域网或权限受限时**禁止静默关闭扫码层**，一律切 `fallback` 态提供系统相机拍照/相册选图离线解码。
