/**
 * 双向 DOM 契约守卫（2026-12-06）—— `npm run check:dom-refs`
 *
 * 背景：`#st-converter-modal-overlay`、`#changelog-sort-toggle` 这类节点只在运行时由 JS 字符串
 * 拼出来，`document.getElementById('...')` 读它时**永远返回 null**，但 `?.` 可选链把空值吃掉，
 * 界面因此静默丢按钮 / 丢排序 / 丢整块面板 —— 没有异常、没有日志，只有「功能不见了」。
 * 反向的幽灵同样毒：模板里留一个无人引用的 id，CSS 与点击行为却按它写，改名时无人报警。
 *
 * 判据：
 *  1. **正向（硬失败）**：JS 里静态字面量 `getElementById('x')` 与 `querySelector('…')` 里的每个
 *     `#id` 片段，必须能被解析到「模板 id ∪ 运行时动态创建的 id ∪ 宿主自有 id ∪ index.html 骨架 id」。
 *     解析不到即为幽灵引用，直接 exit 1。
 *  2. **反向（硬失败）**：模板 `id="x"` 必须在模板之外的**生产源码**（`src/` + `index.js` + `style.css`）
 *     里至少出现一次（JS 读、CSS 选、i18n 挂载、脚本注入皆算）。零消费者的节点是死骨架，直接 exit 1。
 *     刻意**不收** `scripts/` 与 `tooling/`：验证脚本会按 id 抓页面元素做实测，把它们算作消费者，
 *     等于让「只有测试脚本碰得到、界面里根本走不到」的死骨架通过守卫（2026-12-06 收窄的根因）。
 *
 * 只认**静态字面量**：`getElementById('view-' + p)`、`getElementById(fillId)`、模板插值选择器一律跳过。
 *
 * **复合选择器**（2026-12-06 扩面）：`querySelector` 的接收者可以是任意表达式
 * （`modalBox.querySelector('#ext-btn-start')` 才是本仓主流写法），因此不再限定
 * `document.querySelector`；选择器串内的每个 `#id` 片段都会被提取，
 * `'#app .app-title h1'`、`'.dialogue_popup, .popup, #view-settings'` 不再漏检。
 * `:visible` 之类只存在于测试框架的选择器语法不会被本守卫扫描（它只扫生产源码）。
 *
 * 退出码：1 = 有违规；0 = 通过。输出沿用 `css-scope.js` / `dom-injection-guard.js` 的 `文件:行号` 约定。
 */
import { readFile } from 'node:fs/promises';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * 常量：扫描范围与白名单
 * ------------------------------------------------------------------ */

/** 模板唯一真源：工作台骨架 id 全部在这里 */
export const TEMPLATE_FILE = 'src/ui/workbench-template.js';

/** 独立态骨架：只允许承载 #app 等容器 id */
export const SHELL_HTML = 'index.html';

/** 静态引用扫描目标：会读 DOM id 的模块（新增模块时同步加进来） */
export const DEFAULT_TARGETS = [
  'index.js',
  'src/ui/workbench-view.js',
  'src/ui/host-bridge.js',
  'src/ui/settings-panel.js',
  'src/ui/lan-transfer-panel.js',
  'src/ui/lan-scan-controller.js',
  'src/ui/export-queue.js',
  'src/ui/chat-store-bridge.js',
  // 2026-12-06 扩面：此前不在扫描表里，幽灵引用可以整模块溜过去。
  'src/ui/issue-report.js',
  'src/ui/storage-inspector-browser.js',
  'src/ui/chat-store-inject.js',
  'src/ui/inspect-view.js',
  'src/ui/qr.js',
  'src/ui/vue/mount.js',
];

/**
 * 宿主自有 DOM id —— 不是我们的节点，是酒馆本体的节点。
 * `host-bridge.js` 必须以 null 值探测它们（版本差异、缺失即降级），因此不在模板里。
 * 新增条目必须写清「是哪个宿主的哪个官方节点」。
 */
export const HOST_OWNED_IDS = Object.freeze({
  // SillyTavern / Luker 扩展设置抽屉（官方 API 文档中的挂载点）
  extensions_settings: 'SillyTavern 扩展设置面板容器',
  extensions_settings2: 'SillyTavern 扩展设置副容器',
  'extensions-settings-button': 'SillyTavern 扩展设置入口按钮',
  data_migration_settings: 'SillyTavern 数据迁移设置块',
  data_migration_export_button: 'SillyTavern 原生导出按钮',
  account_button: 'SillyTavern 用户账户按钮',
  // PureTavern
  'pure-tavern-data-management-dialog': 'PureTavern 数据管理对话框',
  'pure-tavern-data-management-entry': 'PureTavern 数据管理入口',
  ptdm: 'PureTavern 数据管理容器前缀',
  'ptdm-export': 'PureTavern 原生导出按钮',
  'ptdm-modules': 'PureTavern 数据管理弹层内的模块勾选容器（`#ptdm-modules input[data-module]`）',
  // 插件向宿主注入的挂载锚点（由 host-bridge 自己创建，再读回）
  'st-pack-transfer-open-btn': '本插件注入宿主的打开按钮',
  'st-pack-transfer-container': '本插件注入宿主的抽屉容器',
  'st-pack-transfer-luker-manager-btn': '本插件注入 Luker 管理页的按钮',
  'st-pack-transfer-native-btn': '本插件注入原生数据管理页的按钮',
  'st-pack-transfer-tt-btn': '本插件注入 TauriTavern 数据迁移页的按钮',
  'st-pack-transfer-pt-btn': '本插件注入 PureTavern 数据管理弹层的按钮',
});

/**
 * 显式声明「运行时动态创建」的 id 白名单。
 *
 * 只用于**无法从源码字符串里静态提取**的创建方式（例如经第三方库插桩、由宿主注入 DOM）。
 * 绝大多数动态节点应当被 `extractDynamicIds` 自动抓到，不要往这里塞 —— 塞进来就等于放弃守卫。
 * 键 = id，值 = 谁在何时创建它。
 */
export const DYNAMIC_ALLOWLIST = Object.freeze({
  'host-badge': 'host-bridge.js 按宿主探测结果注入徽标内容，容器 id 由模板持有',
  'host-badge-icon': 'host-bridge.js 运行时换图标',
  'host-badge-gh': 'host-bridge.js 运行时切换 GitHub 图标',
  'host-badge-web': 'host-bridge.js 运行时切换 Web 图标',
  'host-badge-text': 'host-bridge.js 运行时写宿主名',
  'host-badge-user': 'host-bridge.js 运行时写用户名',
});

/**
 * 动态**后缀** id 家族：读取处是静态字面量（`getElementById('base-1')`），
 * 但创建处是模板字面量拼接（``id: suffix ? `${base}-${suffix}` : base``）——
 * `extractDynamicIds` 只能看到 `base`，看不到 `base-1`。
 *
 * 只登记「同一 base + 可枚举后缀规则」的真实家族，每条必须写明谁按什么规则加后缀。
 * 不许拿它当万能豁免：后缀必须是窄正则，绝不接受 `.*`。
 */
export const DYNAMIC_SUFFIX_FAMILIES = Object.freeze([
  {
    base: 'st-pack-transfer-open-btn',
    suffix: /^\d{1,2}$/,
    reason:
      'host-bridge.js 向宿主的多个设置区各注入一份入口按钮，suffix 为设置区序号：`id: suffix ? `${base}-${suffix}` : base`；读取处按 -1 / -2 依次探测第一个仍挂载的按钮',
  },
]);

/**
 * 反向白名单：模板内仅靠 `data-i18n` 自动注水或纯粹作语义/定位锚点、
 * 不需要外部 JS `getElementById` 读取且 CSS 用类名修饰的既有节点。
 * 严禁把新增死骨架随便塞进本表；每条必须写明真实用途。
 */
export const REVERSE_ALLOWLIST = Object.freeze({
  'lan-peer-status-label': '通过 data-i18n="lan.peer.statusConnected" 自动填充文案',
  'cloud-picked-wrap': '包裹 #cloud-picked 的徽标语义容器，样式走 .cloud-picked-badge',
  'cloud-unified-guide': '通过 data-i18n="cloud.unifiedPackHint" 自动填充文案',
  'webdav-guide-card': '通过 data-i18n="webdav.tutorialGuide" 自动填充文案',
  'lan-scan-frame': '扫码层内的识别框视觉锚点，样式走 .scan-frame',
  'tutorial-doc-text': '通过 data-i18n="tutorial.openDoc" 自动填充文档按钮文案',

  /* —— 以下两条是 `applyPaneVisibility()` 的动态拼接消费 ——
   * `['settings','help'].forEach(p => document.getElementById('view-'+p))`
   * 静态提取器原理上看不到 `'view-' + p`，故此处显式登记。id 命名必须保持 `view-<pane>` 形态，
   * 与 `PANES` 常量一一对应；新增 pane 时同步检查。 */
  'view-help': '由 applyPaneVisibility() 的 `getElementById("view-" + p)` 动态消费（p ∈ settings/help）',

  /* —— 以下两条是**仅验证脚本按 id 定位**的布局锚点（生产 JS/CSS 均按类名消费）——
   * 用途：`scripts/ui-verify-cloud.cjs` / `scripts/ui-shot-zone-demo.cjs` 用 `#cloud-mode-row`
   * `#zone-mode-row` 断言子控件的几何与可点性；样式分别走 `.cloud-strategy-card` / `.zone-delta-row`。
   * 之所以留在模板：验证脚本按 id 定位比按类名稳定（同类名多实例）。
   * 若将来 UI 侧把验证脚本改成类名+序号定位，应同时删除这两个 id 与本条登记。 */
  'cloud-mode-row': '布局验证锚点：scripts/ui-verify-cloud.cjs 按 id 定位备份策略卡，样式走 .cloud-strategy-card',
  'zone-mode-row': '布局验证锚点：scripts/ui-shot-zone-demo.cjs 按 id 定位增量开关行，样式走 .zone-delta-row',
});

/** `getElementById('x')` / `getElementById("x")` —— 仅单双引号、内部禁止拼接与模板插值 */
const STATIC_CALL = /\b(?:document|globalThis\.document|window\.document)\s*\.\s*getElementById\s*\(\s*(['"])([^'"`+$]{1,120})\1\s*\)/g;

/**
 * `querySelector('…')` / `querySelectorAll('…')` —— **接收者不限**。
 *
 * 本仓主流写法是 `modalBox.querySelector('#ext-btn-start')`、`container.querySelector('#…')`；
 * 只认 `document.querySelector` 会把这类全部漏掉（2026-12-06 收窄事故）。
 * 捕获第 1 组 = 接收者，第 2 组 = 引号，第 3 组 = 选择器原文。
 */
const QUERY_ANY = /\b([A-Za-z_$][\w$]*)\s*\.\s*querySelector(?:All)?\s*\(\s*(['"])((?:\\.|(?!\2)[^\\])*)\2\s*\)/g;

/** 选择器串里的 `#id` 片段（CSS 合法 id 字符集） */
const SELECTOR_ID_FRAG = /#([A-Za-z_][\w-]*)/g;

/** 模板里的静态 id 属性（排除 `${}` 插值） */
const TEMPLATE_ID_ATTR = /\bid\s*=\s*"([^"`$]+)"/g;

/** JS 字符串里拼出来的 `id="x"`（innerHTML / 模板字面量） */
const RUNTIME_ID_ATTR = /\bid=\\?["']([A-Za-z_][\w-]*)\\?["']/g;

/** `el.id = 'x'` */
const RUNTIME_ID_ASSIGN = /\.id\s*=\s*\\?['"]([A-Za-z_][\w-]*)\\?['"]/g;

/** `setAttribute('id', 'x')` */
const RUNTIME_SET_ATTR = /setAttribute\(\s*['"]id['"]\s*,\s*['"]([A-Za-z_][\w-]*)['"]\s*\)/g;

/* ------------------------------------------------------------------ *
 * 纯函数：可被单测直接调用
 * ------------------------------------------------------------------ */

/** 行号 = 命中位置之前的换行数 + 1 */
function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

/** 从模板源码提取静态 id 集合 */
export function extractTemplateIds(source) {
  const ids = new Set();
  for (const match of source.matchAll(TEMPLATE_ID_ATTR)) ids.add(match[1].trim());
  ids.delete('');
  return ids;
}

/**
 * 从任意 JS 源码里提取「运行时创建」的 id。
 * 覆盖 innerHTML 拼接、`.id =` 赋值、`setAttribute('id', …)` 三种写法。
 */
export function extractDynamicIds(source) {
  const ids = new Set();
  for (const re of [RUNTIME_ID_ATTR, RUNTIME_ID_ASSIGN, RUNTIME_SET_ATTR]) {
    for (const match of source.matchAll(re)) ids.add(match[1]);
  }
  return ids;
}

/**
 * 提取一个文件里的静态 DOM 引用。
 *
 * @param {string} source 源码
 * @param {Array<'getElementById'|'querySelector'>} [kindFilters] 只提取哪些种类
 * @returns {Array<{id: string, line: number, kind: string, raw: string}>}
 */
export function extractDomRefs(source, kindFilters = ['getElementById', 'querySelector']) {
  const refs = [];
  if (kindFilters.includes('getElementById')) {
    for (const match of source.matchAll(STATIC_CALL)) {
      refs.push({
        id: match[2].trim(),
        line: lineOf(source, match.index),
        kind: 'getElementById',
        raw: match[0],
      });
    }
  }
  if (kindFilters.includes('querySelector')) {
    for (const match of source.matchAll(QUERY_ANY)) {
      const selector = match[3];
      /* 拼接 / 模板插值选择器无法静态定值，整条跳过（与 getElementById 同一纪律） */
      if (/[+$`]/.test(selector)) continue;
      const line = lineOf(source, match.index);
      const raw = match[0].replace(/\s+/g, ' ').slice(0, 160);
      for (const frag of selector.matchAll(SELECTOR_ID_FRAG)) {
        refs.push({ id: frag[1], line, kind: 'querySelector', raw });
      }
    }
  }
  return refs.sort((a, b) => a.line - b.line);
}

/** 是否为已登记的动态后缀家族成员（`base-<suffix>`） */
export function matchesSuffixFamily(id, families = DYNAMIC_SUFFIX_FAMILIES) {
  for (const fam of families) {
    if (id === fam.base) return true;
    if (!id.startsWith(`${fam.base}-`)) continue;
    if (fam.suffix.test(id.slice(fam.base.length + 1))) return true;
  }
  return false;
}

/**
 * 正向校验：所有静态引用都必须能解析到已知 id。
 *
 * @param {object} input
 * @param {Map<string,string>|object} input.sources 文件名 → 源码
 * @param {Set<string>|Array<string>} input.templateIds
 * @param {Set<string>|Array<string>} [input.dynamicIds] 运行时动态创建
 * @param {Set<string>|Array<string>} [input.dynamicAllowlist]
 * @param {Array<object>} [input.dynamicSuffixFamilies] base + 后缀规则的动态家族
 * @param {object} [input.hostOwned]
 * @returns {Array<{file:string, line:number, id:string, kind:string, message:string}>}
 */
export function checkForwardRefs({
  sources = {},
  templateIds = new Set(),
  dynamicIds = new Set(),
  dynamicAllowlist = DYNAMIC_ALLOWLIST,
  dynamicSuffixFamilies = DYNAMIC_SUFFIX_FAMILIES,
  hostOwned = HOST_OWNED_IDS,
}) {
  const known = new Set([...templateIds, ...dynamicIds, ...Object.keys(dynamicAllowlist), ...Object.keys(hostOwned)]);
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    for (const ref of extractDomRefs(source)) {
      if (known.has(ref.id)) continue;
      if (matchesSuffixFamily(ref.id, dynamicSuffixFamilies)) continue;
      violations.push({
        file,
        line: ref.line,
        id: ref.id,
        kind: ref.kind,
        message: `${ref.kind}('${ref.id}') 在模板、运行时创建集合、宿主白名单里都不存在 —— 这是幽灵 DOM 引用，运行期只会拿到 null`,
      });
    }
  }
  return violations;
}

/**
 * 反向校验：模板 id 必须在模板之外的源码里至少出现一次。
 *
 * @param {object} input
 * @param {Set<string>|Array<string>} input.templateIds
 * @param {Map<string,string>|object} input.corpus 模板之外的源码（文件名 → 源码）
 * @param {Array<string>} [input.ignore] 明确豁免的 id（须有说明）
 * @returns {Array<{id:string, message:string}>}
 */
export function checkReverseRefs({ templateIds = new Set(), corpus = {}, ignore = Object.keys(REVERSE_ALLOWLIST) }) {
  const ignoreSet = new Set(ignore);
  const haystack = Object.values(corpus).join('\n');
  const violations = [];
  for (const id of templateIds) {
    if (ignoreSet.has(id)) continue;
    if (haystack.includes(id)) continue;
    violations.push({
      id,
      message: `模板 id="%s" 在模板之外没有任何消费者（JS 读、CSS 选、i18n、脚本均无）—— 死骨架，删除或在模板内标注用途`,
    });
  }
  return violations;
}

/* ------------------------------------------------------------------ *
 * 文件系统辅助（只在 CLI 路径使用）
 * ------------------------------------------------------------------ */

/** 递归收集指定扩展名的源码文件，跳过构建产物与备份 */
export function collectSources(roots, exts, rootDir = process.cwd()) {
  const out = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'dist-offline', '.history', '.private', 'coverage', '.trellis', 'test']);
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (exts.some((ext) => entry.name.endsWith(ext))) {
        out.push(path.relative(rootDir, full).split(path.sep).join('/'));
      }
    }
  };
  for (const root of roots) {
    const abs = path.resolve(rootDir, root);
    try {
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && exts.some((ext) => abs.endsWith(ext))) {
        out.push(path.relative(rootDir, abs).split(path.sep).join('/'));
      }
    } catch {
      /* 不存在的扫描根直接跳过：模块可能刚被删除 */
    }
  }
  return out;
}

/** 把 Map/对象统一成 [file, source] 数组 */
function toEntries(input) {
  return input instanceof Map ? [...input.entries()] : Object.entries(input);
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const templateSource = await readFile(TEMPLATE_FILE, 'utf8');
  const shellSource = await readFile(SHELL_HTML, 'utf8');

  /* 模板 id = workbench-template 的静态 id ∪ index.html 骨架 id（#app） */
  const templateIds = new Set([...extractTemplateIds(templateSource), ...extractTemplateIds(shellSource)]);

  /* 运行时创建集合：全部 JS 源码里拼出来的 id（含动态生成面板、changelog、二维码容器等） */
  const jsFiles = collectSources(['src', 'index.js', 'scripts'], ['.js', '.mjs', '.cjs']);
  const dynamicIds = new Set();
  const sources = {};
  for (const file of jsFiles) {
    const source = await readFile(file, 'utf8');
    for (const id of extractDynamicIds(source)) dynamicIds.add(id);
  }

  /* 只对 DEFAULT_TARGETS 里存在的文件做正向校验（模块可能被重命名） */
  for (const file of DEFAULT_TARGETS) {
    if (!jsFiles.includes(file)) continue;
    sources[file] = await readFile(file, 'utf8');
  }

  const forward = checkForwardRefs({ sources, templateIds, dynamicIds });

  /* 反向语料：**只收生产源码** —— src/ + index.js + style.css。
     刻意不收 `scripts/` 与 `tooling/`：验证脚本按 id 抓页面元素做实测，会被算成「消费者」，
     让界面里根本走不到的死骨架蒙混过关（2026-12-06 收窄的原因，见文件头判据 2）。 */
  const corpusFiles = collectSources(['src', 'index.js', 'style.css'], ['.js', '.mjs', '.cjs', '.css', '.vue']);
  const corpus = {};
  for (const file of corpusFiles) {
    if (file === TEMPLATE_FILE) continue;
    corpus[file] = await readFile(file, 'utf8');
  }
  const reverse = checkReverseRefs({ templateIds, corpus });

  if (forward.length || reverse.length) {
    console.error(`DOM 契约守卫失败：${forward.length} 处幽灵引用，${reverse.length} 处死骨架。`);
    for (const v of forward) console.error(`  ${v.file}:${v.line}  ${v.message}`);
    for (const v of reverse) console.error(`  ${TEMPLATE_FILE}  ${v.message.replace('%s', v.id)}`);
    process.exit(1);
  }

  console.log(
    `DOM 契约守卫通过：${Object.keys(sources).length} 个模块的静态引用全部落在 ${templateIds.size} 个模板 id / ${dynamicIds.size} 个运行时 id / ${Object.keys(HOST_OWNED_IDS).length} 个宿主 id 之内。`,
  );
  console.log('  反向：模板 id 全部有消费者（JS 读 / CSS 选 / i18n 挂载）。');
}
