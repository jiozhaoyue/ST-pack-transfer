#!/usr/bin/env node
/**
 * docs-kb-sync —— 把 `src/shared/kb/*.json` 投影成 Jekyll 能读的 `docs/public/_data/kb/`。
 *
 * 为什么需要这一步：Jekyll 的 `site.data` 只读站点根下的 `_data/`，
 * 而真源在仓库根的 `src/shared/kb/`。不投影就只能手抄第二份，
 * 那正是审计判定的「三套并行、物理上必然漂移」。
 *
 * 产出（纯拷贝，字节级一致，不带任何加工）：
 *   docs/public/_data/kb/hosts.json
 *   docs/public/_data/kb/features.json
 *   docs/public/_data/kb/errors.json
 *   docs/public/_data/kb/limits.json
 *
 * `--check`：只比对不写入，任一副本与真源不一致即 exit 1（CI 用）。
 * 用法：
 *   node tooling/docs-kb-sync.mjs            写入
 *   node tooling/docs-kb-sync.mjs --check    只校验
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src/shared/kb');
const OUT_DIR = path.join(ROOT, 'docs/public/_data/kb');

/**
 * 只投影公开文档需要的那几份；schema / i18n / generated 不进站点数据。
 *
 * `channels.json` 的投影目的不同：反馈渠道（类脑 Discord 扩展发布帖）的地址**只许**
 * 存在于 `src/shared/kb/channels.json` 这一处，公开文档里一律经
 * `_includes/feedback-channels.html` 从站点数据渲染。若这里不投影，文档就只能手抄地址，
 * 那正是本次要消灭的「同一地址两处漂移」。
 */
const FILES = Object.freeze(['hosts.json', 'features.json', 'errors.json', 'limits.json', 'channels.json']);

const checkOnly = process.argv.includes('--check');

function normalize(buf) {
  return buf.toString('utf8').replace(/\r\n/g, '\n');
}

const problems = [];
const written = [];

for (const name of FILES) {
  const src = path.join(SRC_DIR, name);
  if (!existsSync(src)) {
    problems.push(`真源缺失：src/shared/kb/${name}`);
    continue;
  }
  const source = normalize(readFileSync(src));
  const target = path.join(OUT_DIR, name);

  if (checkOnly) {
    if (!existsSync(target)) {
      problems.push(`站点数据副本缺失：docs/public/_data/kb/${name}（运行 node tooling/docs-kb-sync.mjs）`);
      continue;
    }
    if (normalize(readFileSync(target)) !== source) {
      problems.push(`站点数据副本与真源不一致：docs/public/_data/kb/${name}`);
    }
    continue;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(target, source, 'utf8');
  written.push(`docs/public/_data/kb/${name}`);
}

if (problems.length) {
  console.error(`docs-kb-sync 失败（${problems.length} 项）：`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

if (checkOnly) {
  console.log(`docs-kb-sync 校验通过：${FILES.length} 份站点数据与 src/shared/kb 真源一致。`);
} else {
  console.log(`docs-kb-sync 已写入 ${written.length} 份：${written.join('、')}`);
}
