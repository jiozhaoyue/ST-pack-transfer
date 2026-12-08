#!/usr/bin/env node
/**
 * 文档站渲染守卫：构建产物里不得残留任何未解析的 Markdown 语法。
 *
 * 为什么需要它：`docs/public` 走 Jekyll 发布，但站点的可读性判据从来只有"构建没崩"，
 * 没有任何一条检查"读者看到的正文是不是真 HTML"。于是出现过两类线上事故：
 *   1. `> [!NOTE]` 这类 GitHub 专有 Callout 语法被 kramdown 原样输出成 `[!NOTE]` 文本；
 *   2. 有人绕开 Jekyll 直接预览源 `.md`，把未解析的 Markdown 误认为渲染缺陷，反复误判。
 *
 * 本守卫只认产物、只判"读者能看到的东西"，因此对上面两类都成立：
 *   · 只看 `<article class="doc-body">` 里的正文，布局头尾的脚本不算；
 *   · 只判必须由 Markdown 转换器消化的语法（标题井号、表格分隔行、Callout 标记、
 *     未成对的强调符、行首列表符），不判代码块（`<code>` / `<pre>`）里的正常内容。
 *
 * 用法：
 *   node tooling/check-docs-render.mjs            扫描 dist/docs
 *   node tooling/check-docs-render.mjs <dir>      扫描指定产物目录
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const target = path.resolve(process.argv[2] || 'dist/docs');

if (!existsSync(target)) {
  console.error(`渲染守卫失败：产物目录不存在：${target}（先跑 npm run docs:build）`);
  process.exit(1);
}

function collectHtml(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('_')) continue;
      out.push(...collectHtml(full));
    } else if (entry.name.endsWith('.html')) {
      out.push(full);
    }
  }
  return out;
}

/** 只取正文容器：导航、页脚、脚本里的字符串不该判。 */
function docBody(html) {
  const start = html.indexOf('<article class="doc-body">');
  if (start < 0) return '';
  const end = html.indexOf('</article>', start);
  return end < 0 ? html.slice(start) : html.slice(start, end);
}

/** 去掉代码块与行内代码：里面出现 `#` 或 `|` 是正常内容。 */
function stripCode(body) {
  return body
    .replace(/<pre[\s\S]*?<\/pre>/g, ' ')
    .replace(/<code[\s\S]*?<\/code>/g, ' ');
}

/**
 * 每条规则都必须同时满足：只在"未被转换"时命中，正常 HTML 里绝不误报。
 * 因此全部按行首/固定标记判定，不做宽松的全局符号搜索。
 */
const RULES = [
  { name: '标题未解析', re: /^\s{0,3}#{1,6}\s+\S/ },
  { name: '表格分隔行未解析', re: /^\s*\|?[\s:|-]*\|[\s:|-]*-{3,}[\s:|-]*\|?\s*$/ },
  { name: 'GitHub Callout 未解析', re: /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/ },
  { name: '粗斜体未解析', re: /\*\*[^*\s][^*]*\*\*/ },
  { name: '列表符未解析', re: /^\s*(?:[-*+]|\d+\.)\s+\S/ },
  { name: '引用符未解析', re: /^\s{0,3}>\s+\S/ },
  { name: 'Liquid 标签泄漏', re: /\{%\s*[a-z]/i },
];

const htmlFiles = collectHtml(target);
if (htmlFiles.length === 0) {
  console.error(`渲染守卫失败：${target} 里没有任何 html`);
  process.exit(1);
}

const problems = [];
for (const file of htmlFiles) {
  const body = stripCode(docBody(readFileSync(file, 'utf8')));
  if (!body.trim()) continue;
  const lines = body.split('\n');
  for (const rule of RULES) {
    lines.forEach((line, index) => {
      if (!rule.re.test(line)) return;
      problems.push(
        `${path.relative(process.cwd(), file)}:${index + 1} ${rule.name} → ${line.trim().slice(0, 80)}`,
      );
    });
  }
}

if (problems.length) {
  console.error(`渲染守卫失败：${problems.length} 处未解析 Markdown 会直接展示给读者：`);
  for (const item of problems.slice(0, 40)) console.error(`  - ${item}`);
  if (problems.length > 40) console.error(`  … 其余 ${problems.length - 40} 处省略`);
  console.error('修复源 md（例如把 `> [!NOTE]` 改写为显式 callout 块）后重新构建。');
  process.exit(1);
}

console.log(`渲染守卫通过：${htmlFiles.length} 个页面正文零未解析 Markdown。`);
