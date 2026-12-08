# 第三方来源声明

本文件逐项列明本仓库使用、移植或内联的**全部第三方代码与设计来源**，包含具体文件路径与许可条款。

这不是「致谢页」。凡本仓代码出自他处，都必须在这里点名到**文件级**，以便复核与追溯。

本仓整体许可见 [LICENSE](LICENSE)：**AGPL-3.0-or-later**。

---

## 一、从 Luker 移植的代码

### 1.1 更新中心（三档版本通道 / 状态机 / 领先落后对比）

| 项 | 内容 |
|---|---|
| 上游项目 | **Luker** |
| 上游地址 | https://github.com/funnycups/Luker |
| 上游版权 | Copyright (C) 2026 FunnyCups |
| 上游许可 | AGPL-3.0-or-later |
| 本仓许可 | AGPL-3.0-or-later（兼容） |

**移植落点：`src/core/update-check.js`**

| 本仓实现 | 移植自上游 | 说明 |
|---|---|---|
| `parseSemverLikeVersion()` | `public/scripts/semver.js` 同名函数 | 解析 `v` 前缀、多段核心、pre-release、build metadata |
| `compareSemver()` | `public/scripts/semver.js` 同名函数 | 含 semver 2.0.0 第 11 条 pre-release 比较规则 |
| `isPrerelease()` | 上游 `parseSemverLikeVersion` 的 `prerelease` 判定 | 抽出为独立函数 |
| `UPDATE_RINGS`（`release`/`prerelease`/`dev`） | `public/scripts/update-center.js` 的 `VALID_RINGS` | 集合完全一致 |
| `ACTIONABLE_STATUSES` | 同上，同名常量 | 集合完全一致 |
| `normalizeRing()` | 同上，同名函数 | 非法值返回 null |
| `buildTransition()` | 同上 `buildTransitionPill()` | dev 通道比较 sha，其他比较版本号 |
| `headerDescriptor()` | 同上 `getHeaderDescriptor()` | 状态 → 标题 + 语义色 |
| `secondaryActionLabel()` | 同上 `renderFooter()` 的 `isActionable ? 'Later' : 'Close'` | 「稍后」与「关闭」严格区分 |
| `footerLinkMeta()` | 同上 `getFooterLinkMeta()` | dev→看提交对比，其他→看发布页 |
| 三档通道命名（Stable / Pre-release / Dev） | 上游 ring 选择器 `selectInput([...])` | 文案语义对齐 |

**未移植部分（并说明原因）**：上游更新中心还包含桌面端下载安装、Android APK 分发、Docker 拉取指令、启动时自动弹窗等能力。本仓是**纯前端插件**，没有可执行安装器的宿主权限，因此只移植判定与展示逻辑；更新动作一律走宿主原生扩展管理器（见 §1.3）。

### 1.2 更新检查的触发口径

| 本仓实现 | 移植自上游 | 说明 |
|---|---|---|
| 检查结果聚合展示的交互形态 | `public/scripts/extensions.js` 的 `checkForExtensionUpdates()` | 上游是有更新则提示；本仓在其上加了领先/落后明细 |
| `includePrerelease` 语义 | `src/updater.js` 的 `fetchLatestRelease({ includePrerelease })` | 上游「是否让预发布参与版本比较」的开关，本仓展开为三档通道 |

### 1.3 「一个分支分版本」的机制来源

上游结论（本仓照此实现，未复制代码，属机制借鉴）：

- Luker 长驻分支只有 `release` 一条，**版本由 Git tag 表达**，不为每个版本开分支；
- 落后判定用 `git rev-list --left-right --count HEAD...@{u}`（`src/updater.js`），**ahead 与 behind 分开计**；
- 本仓是纯前端，不执行 git，改用宿主原生 `/api/extensions/version` 的 `currentCommitHash` / `remoteCommitHash` 与本地/云端提交快照做集合差，**语义与上游 ahead/behind 一致，公式不是硬编码**。

---

## 二、内联（vendor）的第三方库

这些库以源码副本形式存放于 `src/vendor/`，**不经打包器、运行时零网络引用**，符合「安装后即可用」要求。

| 文件 | 库 | 版本 | 许可 | 用途 | 许可副本 |
|---|---|---|---|---|---|
| `src/vendor/zip.js` | zip.js | 2.x | BSD-3-Clause | ZIP 读写（流式、分卷） | 见文件头 |
| `src/vendor/fzstd.js` | fzstd | ^0.1.1 | MIT | Zstandard 解压 | 见文件头 |
| `src/vendor/jsqr.js` | jsQR | 1.x | **Apache-2.0** | 二维码图片解码（离线） | `src/vendor/jsqr.LICENSE` |
| `src/vendor/qrcode-generator.js` | qrcode-generator | 1.x | **MIT**（Copyright (c) 2009 Kazuhiko Arase） | 二维码生成 | `src/vendor/qrcode-generator.LICENSE` |
| `src/vendor/sqljs/` | SQLite WASM（sql.js 构建） | — | **MIT** | 聊天库 SQLite 读取 | 见目录内许可 |
| `src/vendor/fontawesome/` | Font Awesome Free | 6.x | **CC BY 4.0**（图标）/ **MIT**（代码）/ **SIL OFL 1.1**（字体） | 界面图标 | 见目录内许可 |

## 三、npm 依赖

| 包 | 版本范围 | 许可 | 用途 |
|---|---|---|---|
| `@zip.js/zip.js` | ^2.9.0 | BSD-3-Clause | ZIP 读写（与 vendor 副本同源） |
| `fzstd` | ^0.1.1 | MIT | Zstandard 解压（与 vendor 副本同源） |

构建期依赖（不入运行时产物，仅开发与 CI 使用）：Vite、Vitest、`@vitejs/plugin-vue`、Vue 3 运行时（`vue.runtime.esm-bundler` 会进入构建产物，MIT 许可）。

---

## 四、设计来源（非代码）

| 来源 | 用途 | 性质 |
|---|---|---|
| SillyTavern | 宿主扩展机制、`/api/extensions/*` 端点契约、原生 CSS 类与 `--SmartTheme*` 变量 | 宿主平台契约，非复制代码 |
| Luker | 更新中心交互形态（页头状态 + 前后对比 + 主/次按钮 + 跳转链接） | 交互设计借鉴，已在 §1 列明代码落点 |
| jsQR / qrcode-generator | 扫码与生成二维码的算法能力 | 直接调用库 API |

---

## 五、许可合规说明

1. **AGPL-3.0-or-later 一致性**：本仓与 Luker 同为 AGPL-3.0-or-later，移植代码不产生额外许可冲突。移植文件保留上游版权与来源注释（见 `src/core/update-check.js` 文件头）。
2. **Apache-2.0（jsQR）**：仅在 `src/vendor/jsqr.js` 内联，未修改算法；许可全文随副本保存于 `src/vendor/jsqr.LICENSE`。
3. **MIT / BSD-3-Clause**：保留原始版权声明于各 vendor 文件头或同级 `*.LICENSE`。
4. **CC BY 4.0（Font Awesome 图标）**：图标以字体/JSON 形式随 `src/vendor/fontawesome/` 分发，归属标注保留在目录内。
5. **无第三方遥测**：以上库均不含运行时上报逻辑；本仓运行时零 CDN、零外网请求（由 `npm run check:offline` 守卫，扫描 200+ 文件零 CDN 域）。

---

## 六、复核方式

```bash
# 运行时零外网引用（含 vendor 目录）
npm run check:offline

# 文档与 README 断链（含本文件的相对链接）
npm run verify:rules -- --only=docs-md-links

# 移植代码与上游客体的对应关系
# 见 src/core/update-check.js 文件头「来源声明」段
```

如发现本文件遗漏任何第三方来源，属**缺陷**，请按 `docs/public/issue-report.md` 提交。
