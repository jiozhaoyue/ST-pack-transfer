# ST-pack-transfer · 数据包转运

在 **SillyTavern / Luker / TauriTavern / PureTavern** 四款酒馆之间迁移、转换、备份与恢复数据包的工具。

> 恢复能力按宿主分级：**整包恢复仅 Luker**；**SillyTavern 无整包端点，支持按类目分项回灌**；TauriTavern / PureTavern 无浏览器可达的写入端点，走宿主原生导入。详见[恢复写回酒馆](https://jiozhaoyue.github.io/ST-pack-transfer/docs/restore.html)。

纯前端实现：装进酒馆是一个功能面板，也可以直接作为独立网页使用，无需自建后端。

[在线使用](https://jiozhaoyue.github.io/ST-pack-transfer/) · [完整文档](https://jiozhaoyue.github.io/ST-pack-transfer/docs/) · [GitHub 仓库](https://github.com/jiozhaoyue/ST-pack-transfer/)

## 界面

| 桌面工作台 | 移动端 |
| :---: | :---: |
| ![桌面工作台：图表、数据包列表与配额](docs/public/assets/shots/desktop-03-workbench-demo.png) | ![移动端工作台与抽屉](docs/public/assets/shots/mobile-03-workbench-demo.png) |

| 扩展管理 | 迁移与备份 |
| :---: | :---: |
| ![扩展管理：宿主与包内扩展清单](docs/public/assets/shots/desktop-05-extension-manager.png) | ![局域网与云端迁移面板](docs/public/assets/shots/desktop-08-transfer-cloud.png) |

截图全部来自教程演示模式，不含真实数据。

## 核心功能

- **四端互转**：SillyTavern、Luker、TauriTavern、PureTavern 任意双向转换
- **私有件留存**：各端专属配置封箱到目标端沙盒，逆向转换时还原
- **Git 策略**：每扩展可选完整或清单模式，图表按策略扣除将被剔除的体积
- **Luker 引擎互转**：文件系统、PostgreSQL、MySQL、SQLite 之间转换
- **一键自动备份**：手动触发，自动完成宿主拉取、转换与云端上传，按设定份数裁剪旧快照
- **局域网互传**：对等长连接（生成互联码 / 扫码直连，保持连接不重连，双向任务队列交替调度）与传统单次模式（降级）；**仅同一二层网段可用（不依赖外部 STUN）**，两端须在同一路由器 / 同一 Wi-Fi，路由器若开启 AP 隔离则互相不可见
- **云端通道**：S3 / WebDAV 上传、列表与快照恢复；凭据持久保存，刷新不丢
- **教程演示态**：独立占位数据，零真实写入；「跳过」即退出演示态并还原真实数据
- **存储审查**：按分类查看占用，可逐层下钻
- **待导出区**：所有产物先进队列，不自动下载；支持存入工作区与文件名模板预览
- **面板帮助**：各切换面板头带 `?` 帮助入口，点开即看当前视图用法
- **失败三联引导**：任何不成功、被拦截或报错的提示都同时给出 `?` 帮助、文档站、看日志三个入口，并写明原因与下一步怎么做；日志面板可一键导出脱敏日志，反馈渠道（含类脑扩展发布帖与设置页标准 Issue 流程）由内置知识库同源渲染，不在代码里写死地址
- **脱敏分发与上传门禁**：支持一键导出个人脱敏分发包（物理剔除角色卡、保留聊天记录、AST 白名单脱敏 settings.json）；上传服务器前强制执行**纯内容级**本地硬门禁，直接扫描 ZIP 实际条目与文本内容，命中角色卡或明文凭据即阻断，不依赖任何外挂标记文件
- **双通道上游溯源**：自然支持 Fork 衍生版与本仓更新日志，同时通过 GitHub API source 派生链动态反查原始官方上游（jiozhaoyue），解析失败时回落到内置默认仓，全程不遍历 Git 历史，支持双轨 Issue 提交与直达文档
- **问题报告**：一键采集环境信息并脱敏生成报告，可复制到剪贴板或导出为本地 Markdown；无需填写仓库地址，平台与账号在下拉中直接选择；附带日志时会明确告知所采集内容；附带日志的级别与条数可自选，默认取最小安全档；报告内容超长时会提示改用复制；报告预览可在原文与渲染视图间切换；表单字段跟随 GitHub Issue 模板动态生成；提交前需确认两项前置勾选；可一键跳转本仓与上游两条线的议题列表与文档。
- **回传格式校验**：回传前自动校验数据包格式与当前宿主是否匹配，不兼容会提示先转换；分卷包按整组处理，一次只回传一个包或一组分卷。
- **纯结构识别（无文件名猜测）**：导入、局域网接收与云恢复的数据包 100% 依据包内目录与清单结构识别宿主格式（包括 TT 自定义用户目录、仅扩展子集与单层外包装目录），不依赖任何文件名规律；存量未识别记录加载时自动复检修复。

## 安装

### 装进酒馆

在酒馆「扩展管理」→「从 URL 安装」粘贴：

```text
https://github.com/jiozhaoyue/ST-pack-transfer.git
```

或克隆到 `public/scripts/extensions/third-party/`，刷新页面后在扩展列表展开「数据包转运」，点「打开面板」。

### 单文件网页

从 [GitHub Release 下载 ST-pack-transfer-offline.html](https://github.com/jiozhaoyue/ST-pack-transfer/releases/latest/download/ST-pack-transfer-offline.html) 双击即可运行，不需要 Node 与本地服务器。该文件由 Release 分发，不入库。

根目录的 `index.html` 是开发骨架，不能单独双击使用。

### 本地开发

```bash
git clone https://github.com/jiozhaoyue/ST-pack-transfer.git
cd ST-pack-transfer
npm install
npm run dev            # 开发服务器，固定 http://localhost:3040
npm run build          # 产出 dist/
npm run build:offline  # 产出单文件 HTML
npm test               # 单元测试
```

本地端口只有一处可改：`vite.config.js` 的 `LOCAL_PORT`（默认 3040），或启动前设置环境变量 `PORT`。

## 支持的宿主

| 宿主 | 布局码 | 说明 |
| --- | --- | --- |
| SillyTavern | `st` | 备份端点不支持按用户选择，插件侧过滤 |
| Luker | `l` | 支持选择式备份；多种存储引擎 |
| TauriTavern | `tt` | 使用 Tauri 侧数据布局 |
| PureTavern | `pt` | 模块化记录结构 |

## 隐私与凭据

插件没有自有服务器，凭据不会发给第三方。

默认仅保存在浏览器本机 localStorage；可在设置中改为服务端 `settings.json`（有权限者可见）。

凭据只在连接外部服务时需要，其余功能都不依赖它。

## 需要联网的功能

纯转换、分析、分卷、清单化与局域网互传（点对点直连）均可离线使用，无需联网。

- **默认自动联网**：问题报告面板打开时会调用 GitHub API 反查上游坐标、拉取 Issue 模板（仅本地无模板时），失败均静默降级，不影响主界面。
- **用户主动触发**：检查更新、逐扩展自动更新（需先配置规则）、云端提交日志、Issue 提交、教程示例列表同步、S3 / WebDAV 云端仓库与 OAuth 授权等；均需手动操作或先配置凭据。

逐项端点、触发条件与降级行为见联网功能完整清单（本地测试产物，不入库、不随文档站发布）。

## 开发与质量

```bash
npm test                    # 单元测试
npm run verify:rules        # 规则校验
npm run verify:release      # 远端 GitHub 发版实证校验（tag/workflows/Release/双 Pages HTTP 200）
npm run check:css-scope     # CSS 作用域守卫
npm run check:dom-injection # DOM 注入守卫
npm run check:dom-refs      # 双向 DOM 契约守卫
npm run check:i18n          # 硬编码文案守卫
npm run docs:verify         # 文档同步校验
npm run docs:build          # 本地构建文档站到 dist/docs（与 CI 同契约）
npm run check:docs-render   # 文档站渲染守卫（正文零未解析 Markdown）
```

### 近期体验与稳定性架构特性

- **双引擎扫码与拍照兜底**：`BarcodeDetector` 原生硬件解码优先 + `jsQR` 通用回退；取流与播放带超时保护，摄像头约束不设分辨率硬上限（4K/8K 不被拦截），权限授予后按设备 label 排除广角/微距等定焦副摄并切回后置主摄，低分辨率流仅向上协商到 1080p 级别（高分辨率流不降采样），支持时自动开启连续对焦，纯 `jsQR` 模式在固定 640×640 画布上交替做全画幅与中心 1:1 裁切以兼顾命中率与清晰度，关闭即释放全部媒体轨道；`http://192.168.x.x` 局域网 IP 下浏览器会硬禁用实时摄像头与 WebRTC，此时自动引导使用拍照 / 相册离线解码，或改用 `https://`、回环地址、APK / Tauri 原生壳与 PureTavern Pages 访问（详见 [传输与备份](docs/public/transfer.md)）。
- **转换前分卷预检与结构化失败诊断**：入队前检测已知多卷包缺卷并给出选择；转换失败在任务队列内联展示阶段、出错条目、原因与修复建议。
- **响应式槽位解耦与极简色带**：移动端主副导航物理分层不裁切；任务队列行禁止垂直压缩裁字；条形占用图可平滑缩至 `12px` 单条色带并保留颜色比例。
- **同构复用、单一实现**：占用条统一由 `buildUsageBarModel()` 一个纯函数出模型（极小切片有最小可视宽度、支持 Top-N 归并与 ok/warn/danger 分级）；体积与时间格式化只留 `format-model.js` / `logger.js` 两处导出；教程演示模式的「可演练 / 必须退出教程」由声明式策略表 `TUTORIAL_GUARD_POLICY` 统一判定，视图里不再散落判断分支。

架构与改动指引见 [docs/dev/DEVELOPER-GUIDE.md](docs/dev/DEVELOPER-GUIDE.md)。

## 文档

- [完整文档站](https://jiozhaoyue.github.io/ST-pack-transfer/docs/)
- [开发者指南](docs/dev/DEVELOPER-GUIDE.md)
- [常见问题](docs/public/faq.md)
- [English README](README.en.md)

## 许可

[AGPL-3.0-or-later](LICENSE)

## 第三方来源

本仓使用、移植或内联的全部第三方代码与设计来源，**逐项到文件级**列于
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，包含许可条款与移植落点。

要点：

- **更新中心**的三档版本通道、状态机与领先/落后对比移植自
  [Luker](https://github.com/funnycups/Luker)（AGPL-3.0-or-later，Copyright (C) 2026 FunnyCups）的
  `public/scripts/update-center.js`（`buildTransitionPill` / `getHeaderDescriptor` / `getFooterLinkMeta` /
  `VALID_RINGS` / `ACTIONABLE_STATUSES`），落点为 `src/core/update-check.js`，不含上游的桌面端/APK/Docker 安装能力；
  详细模块对照见 [开发者指南 · 更新中心模块](docs/dev/DEVELOPER-GUIDE.md)。
- **内联库**：zip.js（BSD-3-Clause）、fzstd（MIT）、jsQR（Apache-2.0）、
  qrcode-generator（MIT）、SQLite WASM（MIT）、Font Awesome（CC BY 4.0 / MIT / OFL 1.1），
  均存于 `src/vendor/`，运行时零 CDN。

