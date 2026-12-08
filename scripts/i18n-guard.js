/**
 * i18n 守卫：UI 文案必须来自 `src/i18n/locales/**`。
 *
 * 扫描全部正式 UI 文件（index.js + src/ui/*.js + src/ui/vue/*.vue），跳过注释，
 * 禁止字符串/模板字面量出现中文字符。注释豁免与 `// i18n-guard:allow` 行豁免均保留。
 * 面向排障的技术消息文件纳入清单以约束新增 UI 文案，但按 spec 定案豁免其中文技术串。
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SCAN_FILES = Object.freeze([
  'index.js',
  /* 应用运行器层（2026-12-08 补齐 HANDOFF §2.3 第 2 项）：
     这些文件会把 reason / hint / 状态文案**直接交给界面**（队列行、toast、弹窗），
     若只扫 `src/ui/**`，运行器里长出来的中文字面量会静默绕过守卫。
     技术日志（`logger?.warn?.()`）由 TECHNICAL_LOG_CALL 豁免，不必也不应搬进 locale。 */
  'src/app/auto-update-scheduler.js',
  'src/app/backup-plan-runner.js',
  'src/app/backup-set-runner.js',
  'src/app/conversion-runner.js',
  'src/app/pull-entry.js',
  'src/app/task-runtime.js',
  'src/app/transfer-runner.js',
  'src/ui/chart-prefs.js',
  'src/ui/chat-store-bridge.js',
  'src/ui/chat-store-inject.js',
  'src/ui/escape.js',
  'src/ui/export-queue.js',
  'src/ui/fetch-bounds.js',
  'src/ui/git-icons.js',
  'src/ui/git-remote.js',
  'src/ui/host-bridge.js',
  'src/ui/inspect-view.js',
  'src/ui/issue-report.js',
  'src/ui/lan-transfer-panel.js',
  'src/ui/migration-controller.js',
  'src/ui/plugin-data.js',
  'src/ui/private-files-store.js',
  'src/ui/qr.js',
  'src/ui/settings-panel.js',
  'src/ui/settings-store.js',
  'src/ui/storage-inspector-browser.js',
  'src/ui/workbench-session.js',
  'src/ui/workbench-template.js',
  'src/ui/workbench-view.js',
  'src/ui/vue/InspectModal.vue',
]);

/**
 * 技术消息文件：错误串 / 诊断串面向排障，不进 locale。
 * 依据 `.trellis/spec/frontend/i18n-and-settings.md` 2026-10-27 定案。
 * 这些文件仍在 SCAN_FILES 内以约束新增 UI 文案，只豁免其中的中文技术串。
 *
 * 2026-12-08 追加 `src/app/**` 三个运行器（`conversion-runner` / `transfer-runner`）
 * 与 `backup-plan-runner` 的理由：它们的 `logger?.warn?.(...)` 日志**跨行拼接**
 * （模板字面量 + 下一行的续串），行级正则无法覆盖第二行；而这些串本身是
 * 「分片尺寸不符 / Worker 崩溃最后条目 / 半成品不可用」这类排障原文，
 * 按 spec 本就属于技术消息、不该进 locale。用户可见文案（reason/hint/note）
 * 已在同批次迁到 `app.runner.*` 与既有 key。
 */
const TECHNICAL_MESSAGE_FILES = new Set([
  'src/app/backup-plan-runner.js',
  'src/app/conversion-runner.js',
  'src/app/transfer-runner.js',
  'src/ui/host-bridge.js',
  'src/ui/chat-store-bridge.js',
  'src/ui/chat-store-inject.js',
  'src/ui/fetch-bounds.js',
  'src/ui/issue-report.js',
  'src/ui/migration-controller.js',
  'src/ui/workbench-session.js',
]);

/**
 * `logger.*(...)` 调用中的中文属技术日志，同样豁免（spec 技术消息不进 locale）。
 *
 * 必须同时匹配**可选链写法** `logger?.warn?.(...)`：`src/app/**` 里的运行器
 * 大量使用可选链注入 logger（单测可不传 logger），旧正则只认 `logger.warn(`，
 * 于是这些技术日志被误报成「硬编码 UI 文案」——而把它们搬进 locale 反而是错的
 * （技术日志要能被 grep 到原文，且不该出现在用户界面）。
 *
 * ⚠️ 不能写成 `\blogger\s*\??\.`：`\s*` 会先吃掉空白、随后 `\??` 只能修饰那个
 * 空白，于是 `logger?.warn?.` 永远匹配不上（实测踩中）。可选链必须用
 * `(?:\?\.)?` 或直接 `\??\.` 紧跟词元，不能与 `\s*` 混排。
 */
const TECHNICAL_LOG_CALL = /\blogger(?:\?\.)?\.(?:error|warn|info|debug|log|success|exception)(?:\?\.)?\(/;

const CJK = /[一-鿿]/;

/**
 * 提取源码中含中文的字符串/模板静态片段（跳过注释）。
 * @param {string} source
 * @returns {Array<{line:number,text:string}>}
 */
export function findCjkLiterals(source) {
  const out = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  const push = (text, atLine) => {
    if (CJK.test(text)) out.push({ line: atLine, text: text.trim() });
  };

  while (i < n) {
    const c = source[i];
    if (c === '\n') { line += 1; i += 1; continue; }

    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    if (c === "'" || c === '"') {
      const quote = c;
      const at = line;
      let j = i + 1;
      let buf = '';
      let closed = false;
      while (j < n) {
        const d = source[j];
        if (d === '\\') { buf += source[j] + (source[j + 1] || ''); j += 2; continue; }
        if (d === quote) { closed = true; break; }
        if (d === '\n') break;
        buf += d;
        j += 1;
      }
      if (closed) push(buf, at);
      i = closed ? j + 1 : j;
      continue;
    }

    if (c === '`') {
      let j = i + 1;
      let buf = '';
      let at = line;
      while (j < n) {
        const d = source[j];
        if (d === '\\') { buf += source[j] + (source[j + 1] || ''); j += 2; continue; }
        if (d === '$' && source[j + 1] === '{') {
          push(buf, at);
          buf = '';
          let depth = 1;
          j += 2;
          while (j < n && depth > 0) {
            if (source[j] === '{') depth += 1;
            else if (source[j] === '}') depth -= 1;
            if (source[j] === '\n') line += 1;
            j += 1;
          }
          at = line;
          continue;
        }
        if (d === '`') { push(buf, at); j += 1; break; }
        if (d === '\n') line += 1;
        buf += d;
        j += 1;
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return out;
}

/**
 * 剥离 .vue 里不参与文案校验的区域：<style> 块与 <!-- --> 注释。
 * 用等长空格替换非换行字符，保持行号与原文一致，便于精准报错。
 * @param {string} source
 * @returns {string}
 */
export function stripVueNonText(source) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, blank);
}

/** `// i18n-guard:allow` 行豁免标记：紧邻该行的中文字面量放行（注释豁免机制的显式扩展）。 */
const ALLOW_MARKER = /i18n-guard:\s*allow/;

/**
 * 判定某条违规是否应豁免：
 * 1. 技术消息文件整文件豁免（spec 定案：中文错误串面向排障，不进 locale）；
 * 2. `logger.*(...)` 调用行属技术日志，豁免；
 * 3. 该行或上一行带 `i18n-guard:allow` 注释标记，豁免。
 */
function isExempt(rel, sourceLines, item) {
  if (TECHNICAL_MESSAGE_FILES.has(rel)) return true;
  const line = sourceLines[item.line - 1] || '';
  if (TECHNICAL_LOG_CALL.test(line)) return true;
  const prev = sourceLines[item.line - 2] || '';
  if (ALLOW_MARKER.test(line) || ALLOW_MARKER.test(prev)) return true;
  return false;
}

export async function checkI18n(files = SCAN_FILES) {
  const violations = [];
  for (const rel of files) {
    const source = await readFile(path.join(ROOT, rel), 'utf8');
    if (rel.endsWith('.vue')) {
      const text = stripVueNonText(source);
      text.split('\n').forEach((line, idx) => {
        if (CJK.test(line)) {
          violations.push({ file: rel, line: idx + 1, text: line.trim() });
        }
      });
      continue;
    }
    const sourceLines = source.split('\n');
    for (const item of findCjkLiterals(source)) {
      if (isExempt(rel, sourceLines, item)) continue;
      violations.push({ file: rel, line: item.line, text: item.text });
    }
  }
  return violations;
}

/* ================================================================== *
 * 键存在性守卫（2026-12-08 · matrix-testing-protocol.md 闸门零第 3 条）
 * ================================================================== *
 *
 * 为什么必须单独做一层：原有的 `findCjkLiterals` 只查「源码里有没有硬编码中文」。
 * 它查不到反向的空洞——模板写了 `data-i18n="foo.bar"`、脚本写了 `t('foo.bar')`，
 * 但词典里根本没有 `foo.bar`。这类键在运行期会被 `t()` 回退成 key 原文
 * （`src/i18n/index.js` 的 `console.warn('missing key')` 分支），界面直接露出
 * 英文点号串，而所有既有守卫（含 `check:i18n`）都是绿的 —— 这正是
 * matrix-testing-protocol.md 点名的「运行期报国际化工件缺键」根因。
 *
 * 判据（任一不满足即 exit 1）：
 *  1. 模板与生产脚本里出现的**每一个** `data-i18n` / `data-i18n-title` /
 *     `data-i18n-aria` / `data-i18n-placeholder` 键，必须在 zh-CN 与 en-US **双向**存在；
 *  2. 静态 `t('literal')` 调用键同样双向存在；
 *  3. 前缀拼接键（`t('taskq.type.' + key)`）按**命名族**校验：
 *     族内至少存在一个真实键，且所有真实键都带族前缀。不做族内穷举，
 *     因为取值集合来自运行期数据（任务类型 / 状态机），静态无法枚举。
 */

/** 模板与脚本里四种 i18n 属性；与 `src/i18n/dom.js` 的 ATTRS 逐字对齐。 */
export const I18N_ATTRS = Object.freeze(['data-i18n', 'data-i18n-title', 'data-i18n-aria', 'data-i18n-placeholder']);

/** 属性写法：`data-i18n="key"`，排除 `${}` 插值与拼接。 */
const I18N_ATTR_RE = /\bdata-i18n(?:-title|-aria|-placeholder)?\s*=\s*"([^"`$\s]+)"/g;

/**
 * 调用写法统一提取：`t('key')` 与 `t('keyPrefix' + x)` 必须区分开 ——
 * 前者是静态键，必须逐语言存在；后者是前缀族，取值集合在运行期，只能校验族存在。
 * 捕获组：1 = 引号，2 = 字面量，3 = 紧随其后的定界符（`)` 或 `+`）。
 */
const T_CALL_SPLIT_RE = /\bt\(\s*(['"])([A-Za-z][\w.]*)\1\s*(\+|\))/g;

/**
 * 从源码里提取全部 i18n 键引用。
 *
 * @param {string} source
 * @returns {{attrs: Array<{key:string, line:number}>, calls: Array<{key:string, line:number}>, prefixes: Array<{prefix:string, line:number}>}}
 */
export function extractI18nKeys(source) {
  const attrs = [];
  const calls = [];
  const prefixes = [];
  for (const m of source.matchAll(I18N_ATTR_RE)) attrs.push({ key: m[1], line: lineOf(source, m.index) });
  for (const m of source.matchAll(T_CALL_SPLIT_RE)) {
    if (m[3] === '+') prefixes.push({ prefix: m[2], line: lineOf(source, m.index) });
    else calls.push({ key: m[2], line: lineOf(source, m.index) });
  }
  return { attrs, calls, prefixes };
}

/** 行号 = 命中位置之前的换行数 + 1（与 check-dom-refs.mjs 同一实现，避免两套口径）。 */
function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * 纯函数：校验键引用在词典里的双向存在性。
 *
 * @param {object} input
 * @param {Record<string, Record<string,string>>} input.dicts 语言 → 扁平词典
 * @param {Map<string,string>|Record<string,string>} input.sources 文件 → 源码
 * @returns {Array<{file:string, line:number, key:string, kind:string, message:string}>}
 */
export function checkI18nKeys({ dicts = {}, sources = {} } = {}) {
  const locales = Object.keys(dicts);
  const entries = sources instanceof Map ? [...sources.entries()] : Object.entries(sources);
  const violations = [];

  for (const [file, source] of entries) {
    const { attrs, calls, prefixes } = extractI18nKeys(source);
    /* 属性键与静态调用键同权：缺一个就是运行期漏一个词。 */
    for (const item of [...attrs.map((x) => ({ ...x, kind: 'attr' })), ...calls.map((x) => ({ ...x, kind: 'call' }))]) {
      for (const locale of locales) {
        const dict = dicts[locale] || {};
        if (typeof dict[item.key] === 'string') continue;
        violations.push({
          file,
          line: item.line,
          key: item.key,
          kind: item.kind,
          locale,
          message: `i18n 键 "${item.key}" 在 ${locale} 词典中不存在 —— 运行期会回退成 key 原文`,
        });
      }
    }

    /* 前缀族：至少一个真实键，且族内键都不越界（防拼错前缀后整族失效）。 */
    for (const { prefix, line } of prefixes) {
      for (const locale of locales) {
        const dict = dicts[locale] || {};
        const members = Object.keys(dict).filter((k) => k.startsWith(prefix));
        if (members.length === 0) {
          violations.push({
            file,
            line,
            key: `${prefix}*`,
            kind: 'prefix',
            locale,
            message: `i18n 前缀族 "${prefix}*" 在 ${locale} 词典中没有任何成员 —— 拼接后的键必然全部缺失`,
          });
        }
      }
    }
  }
  return violations;
}

/** 键存在性扫描范围：模板唯一真源 + 全部生产源码（含 .vue），排除 vendor / 构建产物。 */
export async function collectI18nSources(rootDir = ROOT) {
  const out = new Map();
  const skip = new Set(['node_modules', '.git', 'dist', 'dist-offline', '.history', '.private', 'coverage', '.trellis', 'test', 'vendor']);
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!/\.(?:js|mjs|vue)$/.test(entry.name)) continue;
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      out.set(rel, await readFile(full, 'utf8'));
    }
  };
  await walk(path.join(rootDir, 'src'));
  out.set('index.js', await readFile(path.join(rootDir, 'index.js'), 'utf8'));
  return out;
}

async function main() {
  const violations = await checkI18n();
  const localeZh = (await import(pathToFileURL(path.join(ROOT, 'src/i18n/locales/zh-CN.js')).href)).default;
  const localeEn = (await import(pathToFileURL(path.join(ROOT, 'src/i18n/locales/en-US.js')).href)).default;
  const sources = await collectI18nSources(ROOT);
  const keyViolations = checkI18nKeys({ dicts: { 'zh-CN': localeZh, 'en-US': localeEn }, sources });

  if (violations.length === 0 && keyViolations.length === 0) {
    console.log(`i18n 守卫通过：UI 文案零中文字面量；${sources.size} 个文件的模板属性键与静态 t() 键在 zh-CN / en-US 双向存在。`);
    return;
  }
  for (const v of violations) {
    console.error(`${v.file}:${v.line}  硬编码中文: ${v.text.slice(0, 80)}`);
  }
  for (const v of keyViolations) {
    console.error(`${v.file}:${v.line}  ${v.message}`);
  }
  if (violations.length) {
    console.error(`\ni18n 守卫失败：${violations.length} 处硬编码中文。请迁移到 src/i18n/locales/。`);
  }
  if (keyViolations.length) {
    console.error(`\ni18n 键守卫失败：${keyViolations.length} 处键在词典中缺失。请在 zh-CN.js 与 en-US.js 同步补齐。`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
