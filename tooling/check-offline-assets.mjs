#!/usr/bin/env node
/**
 * check-offline-assets —— 离线自包含守卫（审计 C.2「守卫 3」）。
 *
 * 为什么需要它：本插件必须能在「无网络 / 单文件 file:// / 宿主内嵌」三种形态下完整运行。
 * 一条 CDN 外链就等于把核心功能交给第三方可用性，而历史事故已经发生过一次
 * （独立 Web 形态曾从 cdnjs 外链 Font Awesome，跨源失败即整页无图标）。
 *
 * 检查项（任一失败 exit 1）：
 *   A 站点与运行时代码里不得出现 CDN 域（unpkg / jsdelivr / cdnjs / googleapis / gstatic）。
 *   B `docs/public/**` 与 `index.html` 不得出现运行期 `http(s)://` 脚本/样式/字体引用
 *     （白名单：GitHub 仓库页、Pages 自身、许可证、示例链接——只允许「可点击的超链接」，
 *      不允许 `<script src>` / `<link href>` / `@import` / `url(...)` 指向外网）。
 *   C `src/vendor/**` 必须自包含：不得含 `.css` / `.js` 里指向外网的 import。
 *
 * 用法：node tooling/check-offline-assets.mjs
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 零容忍 CDN 域：出现即失败（含出现在注释里的情况也要人工确认，故先全部报出）。 */
const CDN_HOSTS = [
  'unpkg.com',
  'cdn.jsdelivr.net',
  'cdnjs.cloudflare.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'ajax.googleapis.com',
  'code.jquery.com',
];

/** 外网资源引用形态：只认「真的会发起请求」的写法，不误伤 Markdown 普通链接。 */
const EXTERNAL_ASSET_RES = [
  /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//gi,
  /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//gi,
  /@import\s+(?:url\()?["']?https?:\/\//gi,
  /url\(\s*["']?https?:\/\//gi,
];

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.html', '.htm', '.css', '.json', '.md', '.yml', '.yaml', '.svg']);

const problems = [];

function walk(dirRel, filter) {
  const out = [];
  const abs = path.join(ROOT, dirRel);
  if (!existsSync(abs)) return out;
  const stack = [abs];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of readdirSync(cur)) {
      const full = path.join(cur, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (name === 'node_modules' || name === '.git') continue;
        stack.push(full);
      } else if (filter(name)) {
        out.push(path.relative(ROOT, full).split(path.sep).join('/'));
      }
    }
  }
  return out;
}

function readText(rel) {
  try {
    return readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
}

/* ---------- A. CDN 域扫描（站点 + 运行时代码） ---------- */
const scanRoots = ['docs/public', 'src', 'index.html'].filter((rel) => existsSync(path.join(ROOT, rel)));
const files = [];
for (const rel of scanRoots) {
  if (rel.endsWith('.html')) {
    files.push(rel);
  } else {
    files.push(...walk(rel, (n) => TEXT_EXT.has(path.extname(n).toLowerCase())));
  }
}

for (const rel of files) {
  const text = readText(rel);
  if (text === null) continue;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const host of CDN_HOSTS) {
      if (!line.includes(host)) continue;
      /* `src/vendor/**` 的 README 属「历史说明」，不是运行期引用：放行但要求注明本地化。 */
      if (rel.startsWith('src/vendor/') && rel.endsWith('.md')) continue;
      problems.push(`${rel}:${i + 1} —— 出现 CDN 域 ${host}（必须本地 vendor）`);
    }
    for (const re of EXTERNAL_ASSET_RES) {
      re.lastIndex = 0;
      if (re.test(line)) {
        problems.push(`${rel}:${i + 1} —— 外网资源引用（运行期会联网）：${line.trim().slice(0, 120)}`);
      }
    }
  });
}

/* ---------- B. vendor 自包含 ---------- */
const vendorFiles = existsSync(path.join(ROOT, 'src/vendor'))
  ? walk('src/vendor', (n) => /\.(css|js|mjs)$/i.test(n))
  : [];
for (const rel of vendorFiles) {
  const text = readText(rel);
  if (text === null) continue;
  for (const re of EXTERNAL_ASSET_RES) {
    re.lastIndex = 0;
    if (re.test(text)) {
      problems.push(`${rel} —— vendor 内出现外网资源引用（vendor 必须自包含）`);
    }
  }
}

if (problems.length) {
  console.error(`check:offline 失败（${problems.length} 项）：`);
  for (const p of problems.slice(0, 60)) console.error(`  - ${p}`);
  if (problems.length > 60) console.error(`  … 另有 ${problems.length - 60} 项`);
  console.error('runtime 必须零 CDN：第三方资源一律本地 vendor（D-07 / G-13）。');
  process.exit(1);
}

console.log(
  `check:offline 通过：扫描 ${files.length} 个站点/运行期文件与 ${vendorFiles.length} 个 vendor 文件，零 CDN 域、零外网资源引用。`,
);
