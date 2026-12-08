# TODO 计划：全域 UI 实机审计修复与 v1.0.0 终审发布

> 创建时间：2026-12-09
> 原则：不跳过任何正常使用场景，不靠静态演示图自嗨；先用全场景多视口 CDP 几何审计把所有隐藏缺陷挖出，全部修到零告警、逐张看图确认后，再跑全套测试、守卫、文档与发版。

## 一、已确诊问题清单（必须全部根治）

- [x] **UI-01 移除占用条下重复颜色图例（`.vc-legend` / `volLegendHtml`）**
  - 根因：`b18f4a4` 在 `.vol-card` 的 `.vol-chart` 下方加入了 `volLegendHtml()`，与紧邻的 `.chart-tree` 一级行（已带 `.tree-dot` 彩色圆点 + 类目名 + 精确体积）用途完全重复；同时 `其他 6 2 MB` 无分隔符导致数字粘连歧义。
  - 修复：移除 `.vol-card` 占用条下方的 `volLegendHtml()` 输出与重复图例（颜色只在下方树形列表 `.tree-dot` 解释）；保留 `#si-legend`（存储审查行无 `.tree-dot`）；修正 `usageLegendHtml` 中 `others` 计数与体积的分隔符；同步核对并更新相关单测。

- [x] **UI-02 修复手机端 `.tree-row` 折行竖排与「一行三个对勾」撞车**
  - 根因：`style.css:2112` 将手机端 `.tree-row` 强行设成 `"main size extra"` 单行，390px 下把展开箭 + 20px 复选框 + 色点 + 图标 + 名称 + 建议绿圈 `(✓)` + 体积 + 三联按钮 `✓ ✕ ⇄` 全挤进一行，名称被压成 35px 宽导致「聊天记录」「角色卡」折成竖排两行；同时 `.tree-pill` 退化成圆圈 `(✓)`，与红色复选框 `✓` 和全选按钮 `✓` 一行三个勾撞车。
  - 修复：手机端 `.tree-row` 改为清晰两行排布（第一行 `main size`：折叠箭 + 复选框 + 色点 + 图标 + 充裕宽度的类目名 + 右对齐体积；第二行：状态胶囊短文字标签在左 + `.tree-extra` 动作按钮在右，无额外内容时不占高度）；取消手机端 `(✓)` 圆形勾符号，改用清晰短文字，避免三个对勾混杂。

- [x] **UI-03 消除手机端多层嵌套边框（右边缘 3 道竖线）**
  - 根因：`.panel.chart-card` + `.chart-stack` + `.vol-card` 层层带边框和内边距，在 390px 下叠出 3 条紧贴竖线并吃掉横向宽度。
  - 修复：手机端收紧 `.chart-stack` 与 `.vol-card` 外框嵌套，消除多层并排竖线边框，释放有效横向空间。

- [x] **UI-04 修复手机端扩展管理顶栏主/副导航碰撞遮挡**
  - 根因：`workbench-template.js` 的 `#extension-view` 未像 `#transfer-view` 那样做主/副导航分离，导致 390px 下 `#extmgr-tabs`（`宿主 | 包内 | 开发者`）直接叠压在主栏第四个 `[数据包]` 按钮上。
  - 修复：将 `#extmgr-tabs` 移至独立的 `.ext-subbar` 槽位（放在 `.panel-head` 正下方，与 `.transfer-subbar` 同构），主栏 `.panel-head--switch` 只保留 `.view-switch` 与 `?` 按钮。

- [x] **UI-05 修复手机端开发者设置开关提示文字右边界裁切**
  - 根因：`style.css:1058` `.ext-ref-switch .esr-hint` 强制 `white-space: nowrap`，长说明文本在 390px 下刺穿 `.ext-settings-card` 右边框被截断。
  - 修复：手机/窄宽下 `.ext-ref-switch` 启用 `flex-wrap: wrap`，`.esr-hint` 缩进落到第二行且 `white-space: normal` 完整显示；同时检查同页面账号区块的提示与按钮换行对齐。

- [x] **UI-06 修复窄屏数据包工具栏 `.zone-toolbar` 右侧控件溢出裁切**
  - 根因：`style.css:903` `.zone-toolbar` 设 `flex-wrap: nowrap`，`320px` 下「格式 + 覆盖/增量 + 全选/反选/取消 + 排序」挤出 `#zone-body` 右边界（实测 `right=303 > 288`）。
  - 修复：允许 `.zone-toolbar` 在窄容器/手机态 `flex-wrap: wrap` 与合理折行，确保所有按钮与排序下拉全部位于 `#zone-body` 内。

- [x] **UI-07 修复存储审查 `#si-bar` 与 `#si-legend` 类目颜色丢失（全显示粉色）**
  - 根因：`buildUsageBarModel()` 剥离了输入项上的 `categoryKey` / `key` / `entry`，导致 `workbench-view.js` 的 `colorOf(seg)` 调用 `categoryColorClass(seg.categoryKey||seg.key)` 恒得 `undefined` 而全数回落第 12 色（粉色）。
  - 修复：在 `renderStorageInspector` 中用 `Map` 按 `seg.id` 还原原始 entry 的 `categoryKey || key`，使堆叠条与图例圆点颜色与下方列表图标严格一致。

- [x] **UI-08 完善全场景 CDP 审计脚本闭环**
  - 修复退出教程后异步弹出的更新日志弹窗与生成后弹出的转换报告弹窗对后续场景的遮挡；修正 WebDAV 子页签选择器 `[data-cloud-provider="webdav"]`；在存在顶层 `dialog[open]` 时仅审计弹窗内部滚动容器唯一性。

## 二、全域正常业务场景 + 多视口实机审计（必须覆盖全部真实界面）

- [x] **AUDIT-01 编写原生无头 CDP 全域审计脚本 `tooling/ui-full-audit-cdp.cjs`**
  - 视口矩阵：`1440×900`（桌面）、`900×700`（临界窄桌面）、`390×844`（标准手机）、`320×568`（极窄手机）。
  - 真实业务场景覆盖（全部进入**非教程正常模式**）：
    1. 正常工作台空态（主面板 + 数据包列表）
    2. 导入真实测试包 `fixtures/fixture-st.zip` → 图表与树展开态（展开二级树节点 + 选中包）
    3. 多包对比网格（同时勾选多个包，检查宫格与树行不折行不重叠）
    4. 生成导出包 → 导出区列表 & 打开文件审查弹窗 `InspectModal`
    5. 数据包抽屉/侧栏切换 Git 标签（`#zone-side-git`）
    6. 迁移与备份：LAN 对等/传统态、扫码浮层降级态 `.scan-overlay`、S3 云端 + 备份计划、WebDAV 云端
    7. 扩展管理：`宿主`（含注入模拟列表与操作按钮）、`包内`（已选包后列表 + 展开安装区）、`开发者`（开关 + Git 账号 + OAuth）
    8. 存储审查：浏览器存储主页 + 下钻 `localStorage` 明细
    9. 任务队列（含失败 `.lq-error-box`）与日志全展开态
    10. 设置面板 + 更新中心弹窗（切换本地/云端 Git + 通道）
  - 机器自动几何断言（每个场景 × 每个视口均跑）：
    - 横向滚动溢出（`doc.scrollWidth <= vw + 1`、`#app.scrollWidth <= #app.clientWidth + 1`）
    - 同层可视兄弟元素矩形碰撞重叠（交集面积 > 4px² 即报警）
    - 元素出界/被裁剪容器截断（`rect.right > clipParent.right + 1` 或 `scrollWidth > clientWidth + 1`）
    - 功能性文本与一级 `.tree-label` 意外竖折检测
    - 手机端纵向滚动容器唯一性校验
    - `pageerror === 0`、`missingKeyCount === 0`

- [x] **AUDIT-02 先跑一轮基线审计并把新挖出的全部 UI 缺陷追加到本清单逐一修复**

- [x] **AUDIT-03 修复后重跑全域审计至 0 FAIL，并对产出的全部关键桌面/手机截图多模态逐张复核**

## 三、全量构建、文档同步、测试守卫与 v1.0.0 发版

- [x] **REL-01 双态构建 `npm run build` 与 `npm run build:offline`**
- [x] **REL-02 重拍 24 张文档站截图 `npm run docs:shots`（0 pageerror）并更新/校验 `docs:update`、`docs:verify`、`docs:build`、`check:docs-render`**
- [x] **REL-03 运行全部静态/规则守卫：`npm run qa:static`、`npm run verify:rules`、`npm run check:kb`、`npm run check:download-html`、`npm run check:login-state`、`npm run check:offline`**
- [x] **REL-04 运行双 locale 全量单测（`zh-CN` 与 `en-US`）及业务/离线/更新面板 CDP 探针全部全绿**
- [x] **REL-05 补留 `mini-trellis` 交接记录，按显式 pathspec 提交全部更改、更新 `v1.0.0` tag 并推送至 `origin`**

## 四、CI 发布阻断修复（待下一会话执行）

> 2026-12-09 推送 `85ea23c` 与 `v1.0.0` 后，`checks.yml`（Run ID `48124314245`）因以下两项本地假绿问题失败，导致 `release.yml` 与 `deploy.yml` 门禁拦截发布：

- [x] **CI-01 修复 `.trellis/spec/guides/rule-details.md:6` 指向被忽略目录 `.private/rules-audit/claude-user-messages.md` 的 `rule-paths-resolve` 断联报错**
- [x] **CI-02 修复 `README.en.md:49` 指向被忽略目录 `test-results/network-functions-list.md` 的 `docs-md-links` 断链报错**
- [x] **CI-03 加固 `tooling/rules/checks.mjs`（`rule-paths-resolve` 与 `docs-md-links`）拦截指向 `.gitignore` 忽略路径的本地假绿**
- [x] **CI-04-FLOW 固化「验证 GitHub 发版成功才能交接」全域铁律 115 + Stop Hook + `tavern-harness` + `npm run verify:release` 流程化门禁**
- [x] **CI-04 重跑全量校验与测试并提交推送 `main` 与 `v1.0.0` tag，确认 GitHub Release 与双 GitHub Pages 实际发布成功**
  - 远端发版实证（`npm run verify:release -- --tag v1.0.0 --wait`，退出码 0，报告 `.trellis/audit/release-verify-v1.0.0.json`）：
    - `58e4111` 上 `checks.yml`（`48132800990`）、`release.yml`（`48132801045`）、`deploy.yml`（`48132800578`）全部 `completed / success`；
    - GitHub Release `v1.0.0` 非草稿正式发布，离线资产 `ST-pack-transfer-offline.html` 实测 `4320818` 字节（下载链 HTTP 302）；
    - 双 Pages environment `github-pages`（`#8387927548`）与 `github-pages-docs`（`#8387933039`）各恰有 1 条 `success` deployment，线上根页与 `/docs/` 均返回 HTTP 200（`2879` / `13352` 字节）。
  - 本机收尾校验：`npm run verify:rules` 29 项全绿 PASS，`npm test` 203 passed | 2 skipped（2543 passed | 23 skipped），退出码 0。
