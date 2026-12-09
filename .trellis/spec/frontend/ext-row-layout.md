# 扩展管理列表行 · 合理折行与空白约束

用户裁决（2026-12-09 逐字）：
「我让你不换行，不省略号……你要也要合理的换行……我没见过他们的大量空白的换行，这有什么意义」

本文件把这条裁决落成**可机检契约**与**肉眼对照标准**，避免再出现「单测全绿但界面一行变四行」。

## 判据（全部可机检）

| 判据 | 阈值 | 违反后果 |
|---|---|---|
| 行内子元素不得被 flex 散开 | 同一行所有可见子元素 `top` 极差 ≤ 8px | 复选框/作者/徽标/标签各占一行，行间大片空白 |
| 行高不得因换行膨胀 | 行高 ≤ 56px（单行 38px + 折行余量） | 一个扩展占三四行，列表被拉长数倍 |
| 禁止省略号藏内容 | 行内无 `text-overflow:ellipsis` | 长仓库名变成 `abc...`，用户看不到全名 |
| 折行只允许发生在长文本自身 | `.ext-remote-url` 等长文本容器 `overflow-wrap:anywhere` + `white-space:normal` | 长 URL 撑破整行或被迫隐藏 |

机检入口：`test/ui-ext-row-layout-contract.test.js`（5 条断言，检查 `style.css` 实际声明）。
实机入口：无头 CDP 注入同构样本行，读 `getBoundingClientRect` 与 `getComputedStyle`。

## 正确呈现（应当长这样）

```
┌──────────────────────────────────────────────────────────────────────┐
│ ☑  github · jiozhaoyue/ST-pack-transfer   [v1.0.1]  [原始]  每24h ▾ │  ← 单行，控件同一水平线
└──────────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────────┐
│ ☑  github · some-very-long-owner-name/another-long-repo-name-here    │
│     [v0.9.2]  [清单]  每24h ▾                                       │  ← 仅 URL 内部折行，其余仍同行
└──────────────────────────────────────────────────────────────────────┘
```

- 行的左边框到右边框之间没有大段竖向空白。
- 同一行内的控件垂直中心几乎重合（实测极差 4px）。
- 超长仓库名在两行内完整显示，不出现省略号。

## 错误呈现（必须判为缺陷）

```
┌──────────────────┐
│ ☑                │   ← 复选框独占一行
│ github · xxx     │   ← 作者独占一行
│ [v1.0.1]         │   ← 版本徽标独占一行
│ [原始]           │   ← 来源标签独占一行
└──────────────────┘   每行之间大片空白，一个扩展占四行
```

成因：行容器误用 `flex-wrap:wrap` 且子项未约束宽度，浏览器把每个控件都推到新行。

## 实现规则

```css
/* 行容器：禁止散开，允许子项收缩 */
#app.app-container .ext-ext-row{display:flex;flex-wrap:nowrap;min-width:0;align-items:center}

/* 长文本：禁省略号，自身内部合理折行 */
#app.app-container .ext-remote-url{flex:1 1 180px;min-width:0;overflow-wrap:anywhere;white-space:normal}
#app.app-container .ext-remote-url .ext-repo,
#app.app-container .ext-remote-url .ext-author{min-width:0;overflow-wrap:anywhere;white-space:normal}
```

## 手机态例外

`[data-view="mobile"]` 下允许 `flex-wrap:wrap`，但只允许**两行**：
第 1 行复选框 + 作者/仓库，第 2 行版本徽标 + 标签 + 更新模式。
该规则特异性高于桌面规则（多一个 `[data-view="mobile"]` 属性选择器），自带覆盖能力。

## 为什么旧测试查不出来

旧守卫各自只管一段：
- `css-scope` 只校验 `#app.app-container` 作用域前缀；
- `ui-viewport-guard` 只校验 mobile 下 `order` 顺序；
- 没有任何一条比对「行容器 flex-wrap」与「整行是否单行呈现」。

本契约补上这个缺口：CSS 声明层由 `ui-ext-row-layout-contract.test.js` 机检，
渲染层由无头 CDP 几何测量复核，两层都要过。
