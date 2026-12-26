#!/usr/bin/env node
/**
 * 上游资产分类真源同步 & 漂移校验器
 *
 * 用法：
 *   node tooling/sync-upstream-taxonomy.mjs --check [--upstream /path/to/src/constants.js]
 *   node tooling/sync-upstream-taxonomy.mjs --write [--upstream /path/to/src/constants.js]
 *
 * 设计目标：
 * 1. 以 src/shared/upstream-taxonomy.json 为声明式真源，自动生成 src/core/categories.js
 *    中的冻结查找表 UPSTREAM_TAXONOMY（保持 categories.js 零 import，绝不引入循环依赖）。
 * 2. 若提供 --upstream <constants.js>（SillyTavern 或 Luker 的 src/constants.js），
 *    自动解析 USER_DIRECTORY_TEMPLATE 并校验所有上游目录均已登记在 upstream-taxonomy.json，
 *    上游新增目录时第一时间红灯提示，杜绝手工维护 if-else 漏配与错配。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAXONOMY_PATH = path.join(ROOT, 'src/shared/upstream-taxonomy.json');
const CATEGORIES_PATH = path.join(ROOT, 'src/core/categories.js');

const BEGIN_MARK = '// BEGIN GENERATED UPSTREAM_TAXONOMY (do not edit manually; run npm run taxonomy:sync)';
const END_MARK = '// END GENERATED UPSTREAM_TAXONOMY';

export function loadTaxonomy() {
  return JSON.parse(readFileSync(TAXONOMY_PATH, 'utf8'));
}

export function extractUpstreamDirsFromConstants(source) {
  const m = source.match(/USER_DIRECTORY_TEMPLATE\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
  if (!m) return [];
  const dirs = [];
  const re = /:\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = re.exec(m[1])) !== null) {
    const val = match[1].trim();
    if (val) dirs.push(val);
  }
  return [...new Set(dirs)];
}

export function renderGeneratedBlock(taxonomy) {
  const exactEntries = Object.entries(taxonomy.exactFiles || {})
    .sort(([a], [b]) => a.localeCompare(b));
  // 前缀按路径深度降序排列（更具体的如 extensions/third-party 必须优先于 extensions）
  const mergedPrefixes = {
    ...(taxonomy.upstreamDirectories || {}),
    ...(taxonomy.extraPrefixes || {}),
  };
  const prefixEntries = Object.entries(mergedPrefixes)
    .sort(([a], [b]) => (b.length - a.length) || a.localeCompare(b));

  const exactLines = exactEntries
    .map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
    .join('\n');
  const prefixLines = prefixEntries
    .map(([k, v]) => `    Object.freeze([${JSON.stringify(k)}, ${JSON.stringify(v)}]),`)
    .join('\n');

  return [
    BEGIN_MARK,
    'export const UPSTREAM_TAXONOMY = Object.freeze({',
    '  exactFiles: Object.freeze({',
    exactLines,
    '  }),',
    '  dirPrefixes: Object.freeze([',
    prefixLines,
    '  ]),',
    '});',
    END_MARK,
  ].join('\n');
}

export function syncCategoriesFile({ write = false, upstreamPath = '' } = {}) {
  const taxonomy = loadTaxonomy();
  const missingUpstream = [];
  if (upstreamPath) {
    const src = readFileSync(upstreamPath, 'utf8');
    const dirs = extractUpstreamDirsFromConstants(src);
    const known = new Set([
      ...Object.keys(taxonomy.upstreamDirectories || {}),
      ...Object.keys(taxonomy.extraPrefixes || {}),
    ]);
    for (const d of dirs) {
      if (!known.has(d)) missingUpstream.push(d);
    }
  }

  const block = renderGeneratedBlock(taxonomy);
  const current = readFileSync(CATEGORIES_PATH, 'utf8');
  const beginIdx = current.indexOf(BEGIN_MARK);
  const endIdx = current.indexOf(END_MARK);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    throw new Error('src/core/categories.js is missing GENERATED UPSTREAM_TAXONOMY markers');
  }
  const existingBlock = current.slice(beginIdx, endIdx + END_MARK.length);
  const inSync = existingBlock === block;

  if (write && !inSync) {
    const updated = current.slice(0, beginIdx) + block + current.slice(endIdx + END_MARK.length);
    writeFileSync(CATEGORIES_PATH, updated, 'utf8');
  }

  return { inSync, missingUpstream };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const upIdx = args.indexOf('--upstream');
  const upstreamPath = upIdx >= 0 ? (args[upIdx + 1] || '') : '';
  const { inSync, missingUpstream } = syncCategoriesFile({ write, upstreamPath });
  if (missingUpstream.length) {
    console.error('Upstream USER_DIRECTORY_TEMPLATE directories missing from src/shared/upstream-taxonomy.json:', missingUpstream);
    process.exit(1);
  }
  if (!write && !inSync) {
    console.error('src/core/categories.js is out of sync with src/shared/upstream-taxonomy.json. Run: npm run taxonomy:sync');
    process.exit(1);
  }
  console.log(write ? 'Synced src/core/categories.js from src/shared/upstream-taxonomy.json' : 'UPSTREAM_TAXONOMY is in sync');
}
