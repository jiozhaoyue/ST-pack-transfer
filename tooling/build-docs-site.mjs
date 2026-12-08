#!/usr/bin/env node
/**
 * 文档站本地构建（与 CI 同源、可复跑、产物可审）。
 *
 * 为什么需要它：文档站的唯一发布路径是 `deploy.yml` 的 `actions/jekyll-build-pages@v1`
 * （`source: ./docs/public` → `dist/docs/`）。本地没有任何等价入口，于是出现了三类事故：
 *   1. 本地 3040 挂的是 Vite 的 `dist/`，里面根本没有 `docs/`，预览文档站必然 404；
 *   2. 绕开 Jekyll 直接打开 `.md` 会看到未解析的 Markdown（曾被当成「渲染缺陷」误判）；
 *   3. `jekyll-relative-links` 只存在于 GitHub Pages 镜像，本机 `jekyll build` 直接崩，
 *      链接修复（`a.md` → `a.html`）无法在本地验证。
 *
 * 本脚本按 CI 的同一契约在本机构建：
 *   · 源目录恒为 `docs/public`（三圈物理分层，见 `tooling/docs-privacy-guard.js`）；
 *   · 依赖的 Jekyll 插件从 `tooling/jekyll-plugins/` 显式 `--plugins` 加载（仓库自带，零联网安装）；
 *   · 产物默认写 `dist/docs`，与 `deploy.yml` 落点一致，后续 `check-docs-links.mjs` 可直接复用；
 *   · 构建前若产物目录已存在，先整体改名归档再重建，绝不就地覆盖半套产物。
 *
 * 用法：
 *   node tooling/build-docs-site.mjs                 构建到 dist/docs
 *   node tooling/build-docs-site.mjs --out /tmp/x    构建到指定目录
 *   node tooling/build-docs-site.mjs --strict        额外校验 front matter 严格可解析
 */

import { existsSync, renameSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'docs', 'public');
const PLUGINS = path.join(ROOT, 'tooling', 'jekyll-plugins');
/** 项目页子路径，与 `deploy.yml` 的链接改写保持同一个常量。 */
const REPO_PREFIX = '/ST-pack-transfer';
/** 本机实际能加载的插件（仓库内置副本），不是 `_config.yml` 里声明的那份列表。 */
const LOCAL_PLUGINS = Object.freeze(['jekyll-relative-links']);
/** `_config.yml` 里声明的是 gem 名；本机没有该 gem 时由仓库内同名目录顶替。 */
const EXPECTED_PLUGINS = Object.freeze(['jekyll-relative-links']);

const argv = process.argv.slice(2);
const outIndex = argv.indexOf('--out');
const OUT = outIndex >= 0 && argv[outIndex + 1]
  ? path.resolve(argv[outIndex + 1])
  : path.join(ROOT, 'dist', 'docs');
const strict = argv.includes('--strict');

function fail(message) {
  console.error(`文档站构建失败：${message}`);
  process.exit(1);
}

/* 前置检查：任何一项缺失都在启动 Jekyll 前报清楚，不留半截产物。 */
if (!existsSync(SOURCE)) fail(`构建源不存在：${SOURCE}`);
if (!existsSync(path.join(SOURCE, '_config.yml'))) fail(`站点配置缺失：${SOURCE}/_config.yml`);
for (const name of EXPECTED_PLUGINS) {
  /* 仓库内置副本是单文件（见该文件头部说明），按 `<name>.rb` 与 `<name>/` 两种形态都认。 */
  const asFile = path.join(PLUGINS, `${name}.rb`);
  if (!existsSync(asFile) && !existsSync(path.join(PLUGINS, name))) {
    fail(`本地插件缺失：tooling/jekyll-plugins/${name}.rb`);
  }
  if (!existsSync(asFile)) {
    fail(`本地插件必须打成单文件：tooling/jekyll-plugins/${name}.rb（多文件会被 Jekyll 按文件名乱序加载，见文件头注释）`);
  }
}

const jekyll = spawnSync('jekyll', ['--version'], { encoding: 'utf8' });
if (jekyll.status !== 0) {
  fail('本机没有 jekyll 命令。安装：sudo pacman -S --needed jekyll ruby-kramdown ruby-kramdown-parser-gfm ruby-rouge ruby-jekyll-seo-tag ruby-minima');
}

/* 旧产物整体改名归档：既能回退，又不会让新旧文件混在一起骗过死链校验。 */
if (existsSync(OUT) && readdirSync(OUT).length > 0) {
  const backup = `${OUT}.bak-${Date.now()}`;
  renameSync(OUT, backup);
  console.log(`旧产物已归档：${path.relative(ROOT, backup)}`);
}
mkdirSync(OUT, { recursive: true });

/* 本机插件覆盖：把 `plugins:` 置空，插件改由 `--plugins tooling/jekyll-plugins` 加载。
   为什么需要：`_config.yml` 里写的是 gem 名，Jekyll 会对每个名字执行 `require '<gem>'`，
   本机没装 gem 就抛 MissingDependencyException（`jekyll-seo-tag` 没有对应 pacman 包）。
   两种插件加载机制是并列的：`plugins:` 走 gem，`--plugins <dir>` 走目录里的 .rb。
   因此本机只保留目录加载，线上 `docs/public/_config.yml` 一个字不动。 */
const overridePath = path.join(os.tmpdir(), `stpt-docs-override-${process.pid}.yml`);
writeFileSync(overridePath, 'plugins: []\n', 'utf8');

const args = [
  'build',
  '--source', SOURCE,
  '--destination', OUT,
  '--config', `${path.join(SOURCE, '_config.yml')},${overridePath}`,
  '--plugins', PLUGINS,
  /* 与 GitHub Pages 同契约：`baseurl` 固定为项目页子路径，否则产出的绝对链接
     不会带 `/ST-pack-transfer`，也就无法复现线上链接形态。 */
  '--baseurl', REPO_PREFIX,
];
if (strict) args.push('--strict_front_matter');

console.log(`文档站构建：docs/public → ${path.relative(ROOT, OUT) || OUT}（baseurl=${REPO_PREFIX}）`);
const build = spawnSync('jekyll', args, { stdio: 'inherit', cwd: ROOT });
rmSync(overridePath, { force: true });
if (build.status !== 0) fail(`jekyll build 退出码 ${build.status}`);

/**
 * 与 `deploy.yml` 的「Merge docs into site」逐步等价的改写：
 *   1. Jekyll 按站点根（`/ST-pack-transfer`）生成绝对链接，而文档实际发布在
 *      `/ST-pack-transfer/docs/` 子路径下，必须整体补 `/docs` 前缀；
 *   2. 该前缀改写写在源 `.md` 的链接里过不了死链校验，所以由构建期统一施加。
 * CI 用 `sed`，这里用同一个正则，保证本地与线上产物形态一致。
 */
function rewriteDocsPrefix() {
  const files = readdirSync(OUT, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.html'));
  let touched = 0;
  for (const name of files) {
    const file = path.join(OUT, name);
    const before = readFileSync(file, 'utf8');
    const after = before
      .replaceAll(`href="${REPO_PREFIX}/`, `href="${REPO_PREFIX}/docs/`)
      .replaceAll(`href="${REPO_PREFIX}"`, `href="${REPO_PREFIX}/docs/"`)
      .replaceAll(`href='${REPO_PREFIX}/`, `href='${REPO_PREFIX}/docs/`)
      .replaceAll(`href='${REPO_PREFIX}'`, `href='${REPO_PREFIX}/docs/'`);
    if (after !== before) {
      writeFileSync(file, after, 'utf8');
      touched += 1;
    }
  }
  return touched;
}

/* 自检一：产物必须真的生成了 html。 */
const html = readdirSync(OUT).filter((name) => name.endsWith('.html'));
if (html.length === 0) fail(`${path.relative(ROOT, OUT)} 里没有任何 html，构建异常`);

const rewritten = rewriteDocsPrefix();

/* 自检二：相对链接必须已由插件从 `.md` 改写为 `.html`，否则线上站内导航全 404。
   绝对 URL（http/https/协议相对）指向 GitHub 上的开发圈原文，属于有意保留，不计入。 */
let unrewritten = 0;
for (const name of html) {
  const text = readFileSync(path.join(OUT, name), 'utf8');
  for (const m of text.matchAll(/href="([^"]*\.md)"/g)) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(m[1])) continue;
    unrewritten += 1;
  }
}
if (unrewritten > 0) {
  fail(`产物里仍有 ${unrewritten} 处 href="*.md" 未被改写：插件没有生效，站内链接会全部 404`);
}

console.log(`构建完成：${html.length} 个 html，.md 链接已全部改写为 .html，${rewritten} 个文件补了 /docs 前缀。`);
console.log(`下一步：node tooling/check-docs-links.mjs ${path.relative(ROOT, OUT)}`);
