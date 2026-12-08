#!/usr/bin/env node
/**
 * docs-search-index —— 为离线搜索生成 `docs/public/search.json`。
 *
 * 为什么不在 Jekyll 里用 Liquid 生成：GitHub Pages 的 `jekyll-build-pages` 会拒绝
 * 含 Liquid 逻辑的 `.json` 页面之外的动态索引页（且 `site.pages` 顺序不稳定，
 * 产物每次不同会让 docs:verify 的哈希基线永远抖动）。改由本地 Node 生成、
 * 入库、CI 只校验「重新生成 == 已入库」，与其他基线同一套纪律。
 *
 * 产出条目：`{ url, title_zh, title_en, headings[], text }`
 * - `url` 用 `.html` 相对路径（站内部署在 /docs/ 子路径下，相对引用最稳）
 * - `text` 取正文纯文本（去 front matter、去代码块、去 Liquid/HTML 标签），压到 20k 字符
 *
 * 用法：
 *   node tooling/docs-search-index.mjs            写入
 *   node tooling/docs-search-index.mjs --check    只校验（不一致即 exit 1）
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'docs/public');
const OUT = path.join(PUBLIC_DIR, 'search.json');
/** 与 sidebar 的 slugs 同源：只索引真实存在的公开页。 */
const SLUGS = Object.freeze([
  'index', 'install', 'formats', 'convert', 'host-pull', 'restore', 'extensions',
  'transfer', 'storage', 'engines', 'tutorial', 'queue-and-logs', 'testing',
  'privacy', 'faq', 'issue-report',
]);
const MAX_TEXT = 20000;

const checkOnly = process.argv.includes('--check');

const stripFrontMatter = (md) => md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
const stripCode = (md) => md.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
const stripLiquid = (md) => md.replace(/\{%[\s\S]*?%\}/g, ' ').replace(/\{\{[\s\S]*?\}\}/g, ' ');
const stripHtml = (md) => md.replace(/<[^>]+>/g, ' ');
const stripMarkdown = (md) => md
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^#{1,6}\s*/gm, '')
  .replace(/^\s*\|?\s*[-:]+\s*\|/gm, ' ')
  .replace(/\|/g, ' ')
  .replace(/^\s*>\s?/gm, '')
  .replace(/\*\*|__|\*/g, '');

function readTitle(md, lang) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  const titleLine = fm && /^title:\s*(.+)$/m.exec(fm[1]);
  const raw = titleLine ? titleLine[1].trim().replace(/^["']|["']$/g, '') : '';
  if (raw) return raw;
  const h1 = /^#\s+(.+)$/m.exec(md);
  return h1 ? h1[1].trim() : (lang === 'en' ? 'Untitled' : '未命名');
}

function headingsOf(md) {
  return [...md.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1].trim());
}

function plainText(md) {
  return stripMarkdown(stripHtml(stripLiquid(stripCode(stripFrontMatter(md)))))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

const entries = [];
const problems = [];

for (const slug of SLUGS) {
  const zhPath = path.join(PUBLIC_DIR, `${slug}.md`);
  const enPath = path.join(PUBLIC_DIR, `${slug}.en.md`);

  if (!existsSync(zhPath)) {
    problems.push(`缺失中文页：docs/public/${slug}.md`);
    continue;
  }
  const zh = readFileSync(zhPath, 'utf8');

  /* 中文页正文作检索主体（英文页在英文界面下同样可命中，故合并两侧 heading）。 */
  let text = plainText(zh);
  let headings = headingsOf(zh);
  if (existsSync(enPath)) {
    const en = readFileSync(enPath, 'utf8');
    headings = [...new Set([...headings, ...headingsOf(en)])];
    text = `${text} ${plainText(en)}`.slice(0, MAX_TEXT);
  }

  entries.push({
    url: `${slug}.html`,
    title_zh: readTitle(zh, 'zh'),
    title_en: existsSync(enPath) ? readTitle(readFileSync(enPath, 'utf8'), 'en') : '',
    headings,
    text,
  });
}

if (problems.length) {
  console.error(`docs-search-index 失败（${problems.length} 项）：`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const json = `${JSON.stringify(entries)}\n`;

if (checkOnly) {
  if (!existsSync(OUT)) {
    console.error('docs-search-index 校验失败：docs/public/search.json 不存在（运行 node tooling/docs-search-index.mjs）');
    process.exit(1);
  }
  const current = readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n');
  if (current !== json) {
    console.error('docs-search-index 校验失败：search.json 与当前页面内容不一致（重新运行生成脚本）');
    process.exit(1);
  }
  console.log(`docs-search-index 校验通过：${entries.length} 页索引与正文一致。`);
} else {
  writeFileSync(OUT, json, 'utf8');
  const kb = (json.length / 1024).toFixed(1);
  console.log(`docs-search-index 已写入 docs/public/search.json：${entries.length} 页，${kb} KB。`);
}
