---
title: 首页
layout: default
alt_url: index.en.html
alt_lang: en
---

# ST-pack-transfer · 数据包转运

轻松在 **SillyTavern / Luker / TauriTavern / PureTavern** 四款酒馆之间迁移、转换、备份与恢复数据包。

纯前端实现：装进酒馆就是一个便捷的功能面板；也可以作为独立网页直接打开使用，完全不需要自己单独部署后端服务。即使在纯浏览器环境下，全部转运功能也能完整运行。

[在线使用（Web 版）](https://jiozhaoyue.github.io/ST-pack-transfer/) ·
[源码仓库](https://github.com/jiozhaoyue/ST-pack-transfer)

## 功能亮点

- **完整 / 清单双选**：每个扩展目录「完整 / 清单」两个按钮可以同时点亮；双选 = 实体 + 官方清单条目。本插件、无远端、私有仓库推荐完整，公开远端推荐清单；行内建议徽标更显眼。**网络差或被 GFW 封锁时请选完整**。
- **移动端教程修复**：教程浮层改挂 `document.body` 并使用 `100dvh`，不再被宿主滚动容器带到屏幕外；卡片过高时内部滚动。
- **局域网二维码修复**：二维码编码器改为本地 ESM 直接导入，不再依赖宿主全局 `window.qrcode`，也不会被其它扩展或 CSP 静默掐掉。
- **连续任务队列**：多批生成可排队，运行中可暂停/继续/中断，排队可上移/下移/移出，最近 200 条结束任务保留展示。
- **更新日志与全量日志**：版本变化自动弹更新说明（可关闭）；设置页随时看从新到旧的完整提交日志。日志含 DEBUG，默认只显示 WARN 及以上。
- **Luker 引擎自动切换**：在 Luker 里选中数据包后，目标存储引擎自动切到该包声明的源引擎。
- **体积预测更准**：图表预估会扣除 Git 清理将剔除的 `.git` 条目。

## 它解决什么问题

平时使用酒馆时，各家（SillyTavern、Luker、TauriTavern、PureTavern）在保存用户数据（角色卡、聊天记录、世界书、预设、背景图、扩展插件等）时，各自采用了不同的目录规则和文件结构。直接把一家导出的数据包导入另一家，通常会因为目录结构对不上而无法识别。

ST-pack-transfer 专门解决这个痛点：**在任意两款酒馆的数据包之间自由互转**，自动识别并重组目录，尽量帮你完整保留所有的角色、聊天与个性化设置，让你换酒馆、换设备搬家时轻松省心。

## 文档目录

### 入门指南

- [安装与部署](install.md) —— 如何装进酒馆、在本地运行或直接在线使用
- [四酒馆数据包格式](formats.md) —— 了解各酒馆的目录结构差异与能力支持

### 核心功能

- [数据包转换](convert.md) —— 自由互转、按需勾选、提前分析、合并与智能分卷
- [从当前酒馆拉取](host-pull.md) —— 一步直接导出当前酒馆中的数据
- [恢复写回酒馆](restore.md) —— 合并更新、安全检查与大文件分片上传
- [扩展管理与打包](extensions.md) —— 扩展安装、更新、卸载、Git 提交树查看与打包
- [传输与备份](transfer.md) —— 手机电脑扫码互传、云端对象存储与 WebDAV 自动备份
- [存储审查](storage.md) —— 直观查看本地浏览器与酒馆后端的存储占用分布
- [存储引擎互转](engines.md) —— Luker 专属：文件系统与数据库（PG/MySQL/SQLite）互转
- [教程演示模式](tutorial.md) —— 在模拟数据上放心试用所有功能
- [任务队列与日志](queue-and-logs.md) —— 连续生成排队、暂停/继续/中断/排序、更新日志与全量日志
- [问题报告](issue-report.md) —— 一键采集脱敏环境报告、日志级别条数选择、预览与提交

### 参考信息

- [公开验收指南](testing.md) —— 用户自己可完成的端到端检查
- [隐私与凭据说明](privacy.md) —— 令牌安全、存储位置与纯本地隐私保护
- [常见问题解答](faq.md) —— 常见疑问与排查技巧
- [问题报告](issue-report.md) —— 一键采集脱敏环境报告并提交

### 面向开发者

- [形态能力矩阵](https://github.com/jiozhaoyue/ST-pack-transfer/blob/main/docs/dev/form-factor-matrix.md) —— 三种运行形态逐项行为与守卫锚点（含源码位置，面向开发者）
- [开发者指南](https://github.com/jiozhaoyue/ST-pack-transfer/blob/main/docs/dev/DEVELOPER-GUIDE.md) —— 运行形态、兼容性、目录结构与构建说明

## 三种使用方式

| 方式 | 如何打开 | 适合场景 |
| --- | --- | --- |
| 酒馆扩展插件 | 酒馆扩展列表 →「数据包转运」→「打开面板」 | 日常在酒馆内直接备份、恢复与管理扩展 |
| 独立网页版 | 打开在线网址或本地网页 | 纯粹做数据包格式转换与分析，无需启动酒馆 |
| 离线单文件 HTML | 从 [GitHub Release 下载](https://github.com/jiozhaoyue/ST-pack-transfer/releases/latest/download/ST-pack-transfer-offline.html) 后双击 | 无网络、纯离线环境随身携带使用 |

## 许可证

AGPL-3.0-or-later。完整条款见仓库根目录的 `LICENSE`。
