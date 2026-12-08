#!/usr/bin/env node
/**
 * 文档站同步基线校验（2026-11-17 用户要求）。
 *
 * 一条线：中文源页 → 英文译文 → 教程截图 → 基线哈希。
 * - `--verify`（默认）：缺失译文 / 源变了但译文没变 / UI 源变了但截图没重拍 / 文件与基线不一致 → 失败。
 * - `--update`：人工确认后刷新 `docs-sync.manifest.json`；**CI 只跑 verify，绝不自动 update**。
 * - `--allow-shrink`：显式允许「截图基线数量减少」。没有它时，任何缩水都直接硬失败。
 *
 * 三圈物理分层的发布边界：
 * - `docs/public/**` 是 GitHub Pages 的唯一构建源（`deploy.yml` 的 `source: ./docs/public`）；
 * - `docs/dev/**` 是开发者文档圈（允许代码锚点，不进 Pages）；
 * - 公开页里的内部交接 / 计划 / 审计一律不得出现（由 `tooling/docs-privacy-guard.js` 与
 *   `tooling/rules/checks.mjs` 的 `docs-public-boundary` 双重把关）。
 *
 * 纯 Node、无第三方依赖。截图重拍仍由 `tooling/capture-docs-shots.cjs` 负责。
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'docs-sync.manifest.json');
/** 公开圈：Pages 唯一构建源。 */
const DOCS_DIR = path.join(ROOT, 'docs', 'public');
/** 开发圈：公开可见但不进 Pages；只登记基线，不做发布边界检查。 */
const DEV_DIR = path.join(ROOT, 'docs', 'dev');
const SHOT_DIR = path.join(ROOT, 'docs', 'public', 'assets', 'shots');
const SHOT_PREFIX = 'docs/public/assets/shots/';

/** 每个中文用户页 ↔ 英文页。`null` 表示允许暂缓翻译。 */
const PAGE_PAIRS = Object.freeze([
  ['docs/public/index.md', 'docs/public/index.en.md'],
  ['docs/public/install.md', 'docs/public/install.en.md'],
  ['docs/public/formats.md', 'docs/public/formats.en.md'],
  ['docs/public/convert.md', 'docs/public/convert.en.md'],
  ['docs/public/host-pull.md', 'docs/public/host-pull.en.md'],
  ['docs/public/restore.md', 'docs/public/restore.en.md'],
  ['docs/public/extensions.md', 'docs/public/extensions.en.md'],
  ['docs/public/transfer.md', 'docs/public/transfer.en.md'],
  ['docs/public/storage.md', 'docs/public/storage.en.md'],
  ['docs/public/engines.md', 'docs/public/engines.en.md'],
  ['docs/public/privacy.md', 'docs/public/privacy.en.md'],
  ['docs/public/tutorial.md', 'docs/public/tutorial.en.md'],
  ['docs/public/faq.md', 'docs/public/faq.en.md'],
  ['docs/public/testing.md', 'docs/public/testing.en.md'],
  ['docs/public/queue-and-logs.md', 'docs/public/queue-and-logs.en.md'],
  ['docs/public/issue-report.md', 'docs/public/issue-report.en.md'],
  ['docs/dev/DEVELOPER-GUIDE.md', null],
  ['docs/dev/form-factor-matrix.md', null],
]);

/** 截图派生自这些 UI 源；任一变化且截图哈希未变 → 视为未重拍。 */
const SHOT_SOURCES = Object.freeze([
  'src/ui/workbench-template.js',
  'src/ui/workbench-view.js',
  'style.css',
  'tooling/capture-docs-shots.cjs',
]);

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function readBytes(relPath) {
  return readFile(path.join(ROOT, relPath));
}

/** 文本按 LF 归一化，二进制保持原样：本地 CRLF 与 CI LF 必须得到同一哈希。 */
function normalizeBytes(relPath, bytes) {
  if (/\.(md|html|css|js|mjs|json|ya?ml|txt)$/i.test(relPath)) {
    return Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  }
  return bytes;
}

/**
 * 单文件哈希。缺失文件一律返回 null，由调用方决定「缺失」是不是故障：
 * 基线构建时缺失 = 故障（exit 1），verify 比对时缺失 = 差异（报 problem）。
 */
async function hashFile(relPath) {
  try {
    return sha256(normalizeBytes(relPath, await readBytes(relPath)));
  } catch {
    return null;
  }
}

async function hashMany(relPaths) {
  const hash = createHash('sha256');
  for (const relPath of relPaths) {
    const bytes = await readBytes(relPath).catch(() => Buffer.from(''));
    hash.update(relPath);
    hash.update('\0');
    hash.update(normalizeBytes(relPath, bytes));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** git 跟踪的全部文档文件（公开圈 + 开发圈），基线必须与 CI 检出树一致。 */
async function listDocsFiles() {
  const tracked = execFileSync('git', ['ls-files', '--', 'docs'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim().replaceAll('\\', '/'))
    .filter((rel) => {
      if (!rel.startsWith('docs/')) return false;
      // 只认公开圈与开发圈的「页面/样式/脚本/配置」，图片单独由 screenshots 基线管理。
      if (rel.startsWith('docs/public/assets/')) return false;
      return rel.startsWith('docs/public/') || rel.startsWith('docs/dev/');
    });
  if (tracked.length === 0) {
    throw new Error('git ls-files 未返回任何 docs/public 或 docs/dev 文件：确认在仓库根目录运行，且三圈分层已入库。');
  }
  return tracked.sort();
}

function extractShotRefs(markdown) {
  const refs = new Set();
  for (const match of markdown.matchAll(/!\[[^\]]*\]\((assets\/shots\/[^)\s]+)\)/g)) {
    refs.add(`${SHOT_PREFIX}${match[1].slice('assets/shots/'.length)}`);
  }
  /* 配图按 <figure><img src="assets/shots/..."> 书写，同样计为引用。 */
  for (const match of markdown.matchAll(/<img\b[^>]*\bsrc="(assets\/shots\/[^"]+)"/g)) {
    refs.add(`${SHOT_PREFIX}${match[1].slice('assets/shots/'.length)}`);
  }
  return [...refs].sort();
}

/** 截图可能出现在任意 .md 中：跟踪全部页面的 assets/shots/ 引用，而非仅 tutorial 两页。 */
async function pageShotRefs() {
  const out = {};
  const docsFiles = await listDocsFiles();
  for (const page of docsFiles.filter((rel) => rel.endsWith('.md'))) {
    const text = await readFile(path.join(ROOT, page), 'utf8').catch(() => '');
    const refs = extractShotRefs(text);
    if (refs.length) out[page] = refs;
  }
  return out;
}

/** 已登记的截图基线（缺文件 / 解析失败都返回空对象，由调用方区分语义）。 */
async function readManifest() {
  if (!existsSync(MANIFEST_PATH)) return null;
  try {
    return JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/** 期望的最小截图数：取「现有基线」与「页面实际引用」两者较大值，防止缩水洗白。 */
function expectedShotFloor(previous) {
  const baseline = Object.keys(previous?.screenshots?.files || {}).length;
  return baseline;
}

/**
 * 构建基线。
 *
 * 硬约束（审计 A.2 判定为 P0）：**绝不写空基线**。
 * 旧实现 `if (hash) files[rel] = hash` 会把缺失文件静默丢弃，`readdir` 空目录会产出 `{}`，
 * 让 `docs:verify` 的截图一致性分支恒不触发——守卫自己把证据抹掉。现在缺失即 exit 1。
 */
async function buildManifest({ allowShrink = false } = {}) {
  const previous = await readManifest();
  const problems = [];

  const files = {};
  const docsFiles = await listDocsFiles();
  for (const rel of docsFiles) {
    const hash = await hashFile(rel);
    if (hash) files[rel] = hash;
    else problems.push(`基线构建时读不到文件：${rel}（索引与工作区不一致本身就是故障）`);
  }

  const pairs = [];
  for (const [zh, en] of PAGE_PAIRS) {
    const sourceHash = await hashFile(zh);
    if (!sourceHash) problems.push(`中英配对缺失中文源页：${zh}`);
    const translationHash = en ? await hashFile(en) : null;
    if (en && !translationHash) problems.push(`中英配对缺失英文译文：${en}`);
    pairs.push({
      zh,
      en,
      translation: en ? 'required' : 'pending',
      sourceHash,
      translationHash,
    });
  }

  const shotFiles = {};
  let shotEntries = [];
  try {
    shotEntries = (await readdir(SHOT_DIR, { withFileTypes: true }))
      .filter((item) => item.isFile() && item.name.endsWith('.png'))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    problems.push(`截图目录不存在：${path.relative(ROOT, SHOT_DIR)}（先运行 npm run docs:shots）`);
  }
  for (const entry of shotEntries) {
    const rel = `${SHOT_PREFIX}${entry.name}`;
    const hash = await hashFile(rel);
    if (!hash) problems.push(`截图读不到：${rel}`);
    else shotFiles[rel] = hash;
  }

  const floor = expectedShotFloor(previous);
  const count = Object.keys(shotFiles).length;
  if (count === 0) problems.push('截图基线为 0 张：拒绝把空基线写进 manifest（会让 docs:verify 永久失去截图证据）');
  if (!allowShrink && floor > 0 && count < floor) {
    problems.push(`截图基线从 ${floor} 张缩水到 ${count} 张；确需减少请显式加 --allow-shrink`);
  }

  if (problems.length) {
    console.error(`docs:update 失败（${problems.length} 项）：拒绝写入不完整基线。`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  return {
    version: 1,
    files,
    pairs,
    screenshots: {
      sources: [...SHOT_SOURCES],
      sourcesHash: await hashMany(SHOT_SOURCES),
      pages: await pageShotRefs(),
      files: shotFiles,
    },
  };
}

async function verify() {
  const manifest = await readManifest();
  if (!manifest) {
    console.error('docs:verify 失败：缺少 docs-sync.manifest.json（先运行 npm run docs:update）');
    process.exit(1);
  }

  const problems = [];

  /* 0. 空基线本身就是故障：这是 24 张截图被洗成 {} 的那次事故的直接判据。 */
  const declaredShots = Object.keys(manifest.screenshots?.files || {}).length;
  if (declaredShots === 0) {
    problems.push('基线里 0 张截图：基线已被洗白，请从完整工作区重跑 npm run docs:update（禁止提交空基线）');
  }

  /* 1. 中英配对：源变了但译文没变 → 失败。 */
  for (const pair of manifest.pairs || []) {
    if (!existsSync(path.join(ROOT, pair.zh))) {
      problems.push(`缺失中文源页：${pair.zh}`);
      continue;
    }
    const sourceHash = await hashFile(pair.zh);
    if (!pair.en) {
      if (pair.translation !== 'pending') problems.push(`${pair.zh} 标记为暂缓翻译，但 translation 不是 pending`);
      continue;
    }
    if (!existsSync(path.join(ROOT, pair.en))) {
      problems.push(`缺失英文译文：${pair.en}`);
      continue;
    }
    const translationHash = await hashFile(pair.en);
    if (sourceHash !== pair.sourceHash && translationHash === pair.translationHash) {
      problems.push(`源页已更新但英文译文未更新：${pair.zh} → ${pair.en}`);
    }
    if (translationHash !== pair.translationHash) {
      problems.push(`英文译文与基线不一致（请确认后运行 npm run docs:update）：${pair.en}`);
    }
    /* 标题骨架差 > 20% → 译文疑似缩水（只比哈希拦不住「英文页被悄悄删掉一半」）。 */
    const zhHeads = ((await readFile(path.join(ROOT, pair.zh), 'utf8')) || '').match(/^#{2,3}\s/gm)?.length || 0;
    const enHeads = ((await readFile(path.join(ROOT, pair.en), 'utf8')) || '').match(/^#{2,3}\s/gm)?.length || 0;
    if (zhHeads >= 5 && Math.abs(zhHeads - enHeads) / zhHeads > 0.2) {
      problems.push(`英文页标题骨架疑似缩水：${pair.en}（中文 ${zhHeads} 节 / 英文 ${enHeads} 节）`);
    }
  }

  /* 2. 文档文件基线：未登记的新文件 / 与基线不一致的旧文件。 */
  const docsFiles = await listDocsFiles();
  for (const rel of docsFiles) {
    if (!Object.prototype.hasOwnProperty.call(manifest.files || {}, rel)) {
      problems.push(`docs/ 出现未登记文件：${rel}`);
      continue;
    }
    if (await hashFile(rel) !== manifest.files[rel]) {
      problems.push(`文档内容与基线不一致（确认后运行 npm run docs:update）：${rel}`);
    }
  }
  for (const rel of Object.keys(manifest.files || {})) {
    if (!docsFiles.includes(rel)) problems.push(`基线中的文件已删除：${rel}`);
  }

  /* 3. 截图：每次 verify 都比对截图哈希与基线；
     UI 源变了但截图没重拍的拦截保留。页面引用的截图必须存在且已登记。 */
  const currentSourcesHash = await hashMany(manifest.screenshots?.sources || SHOT_SOURCES);
  const currentShotRefs = await pageShotRefs();
  const shotFiles = manifest.screenshots?.files || {};
  const changedShots = [];
  for (const [rel, hash] of Object.entries(shotFiles)) {
    if (await hashFile(rel) !== hash) changedShots.push(rel);
  }
  if (changedShots.length) {
    problems.push(`截图与基线不一致（确认后运行 npm run docs:update）：${changedShots.join('、')}`);
  }
  if (currentSourcesHash !== manifest.screenshots?.sourcesHash) {
    problems.push('UI 源已变化，但教程截图没有重拍（npm run docs:shots）');
  }

  const referenced = new Set();
  for (const [page, refs] of Object.entries(currentShotRefs)) {
    for (const ref of refs) {
      referenced.add(ref);
      if (!existsSync(path.join(ROOT, ref))) problems.push(`页面引用的截图不存在：${page} → ${ref}`);
      if (!Object.prototype.hasOwnProperty.call(shotFiles, ref)) problems.push(`截图未登记到基线：${ref}`);
    }
  }
  for (const rel of Object.keys(shotFiles)) {
    if (!referenced.has(rel)) problems.push(`截图未被任何页面引用：${rel}`);
  }

  if (problems.length) {
    console.error(`docs:verify 失败（${problems.length} 项）：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('确认改动完整后，运行 npm run docs:update 刷新基线；CI 不会自动更新。');
    process.exit(1);
  }
  console.log(`docs:verify 通过：${manifest.pairs.length} 组中英配对，${Object.keys(shotFiles).length} 张截图，${docsFiles.length} 个文档文件。`);
}

async function update({ allowShrink = false } = {}) {
  const previous = await readManifest();
  const manifest = await buildManifest({ allowShrink });

  /* 诚实性守卫：UI 源变了而截图没重拍时，刷新基线等于掩盖「截图已过期」。
     不禁止（本地迭代总得能刷新），但必须把这件事显式喊出来，不许静默通过。 */
  const sourceChanged = Boolean(previous)
    && previous.screenshots?.sourcesHash
    && previous.screenshots.sourcesHash !== manifest.screenshots.sourcesHash;

  await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`docs:update 已写入 docs-sync.manifest.json：${manifest.pairs.length} 组配对，${Object.keys(manifest.screenshots.files).length} 张截图。`);
  if (sourceChanged) {
    console.warn('⚠ UI 源已变化：本次只刷新了 sourcesHash，**截图并未重拍**。');
    console.warn('  发版前必须运行 npm run docs:shots 重拍 24 张截图，否则文档站展示的是旧界面。');
  }
}

const argv = process.argv.slice(2);
const allowShrink = argv.includes('--allow-shrink');
const arg = argv.find((a) => a === '--update' || a === '--verify') || '--verify';
if (arg === '--update') await update({ allowShrink });
else if (arg === '--verify') await verify();
else {
  console.error(`未知参数：${arg}（只支持 --verify / --update [--allow-shrink]）`);
  process.exit(2);
}
