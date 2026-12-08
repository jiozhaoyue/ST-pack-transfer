/**
 * docs 隐私守卫：公开文档站只允许面向外人的说明文档。
 *
 * 硬规则（用户裁定 + 三圈物理分层）：
 * - **只允许 `docs/public/**` 被 GitHub Pages 构建**（`deploy.yml` 的 `source: ./docs/public`）；
 *   因此本守卫的「发布面」= `docs/public/**`，其余 `docs/` 内容不构成泄露面。
 * - `docs/` 根下只允许 `public/` 与 `dev/` 两个目录；出现 `HANDOFF-*` / `PLAN-*` / `*-audit`
 *   一律失败（历史事故：4 个 HANDOFF 曾被 Pages 原样发布）。
 * - `docs/public/**` 不得出现：日期、Trellis/计划/交接/研究引用、内部规则编号（`D-xx` / `R-xx` / `G-xx`）、
 *   源码行号锚点（`src/x.js:123` / `index.js:123`）、本机绝对路径、实例目录、环回地址、本机端口、邮箱、凭据。
 * - 文件名与文件内容都检查，避免「改个名字藏进去」。
 *
 * 白名单已整条删除（审计判定「留例外就会被利用」）：交接文档不再入库 `docs/`，无豁免对象。
 */
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const DOCS = join(ROOT, 'docs');
const PUBLIC = join(DOCS, 'public');
const DEV = join(DOCS, 'dev');
const TEXT_EXT = new Set(['.md', '.markdown', '.yml', '.yaml', '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.json', '.txt', '.svg']);

/** `docs/` 根下只允许这两个目录。 */
const ALLOWED_TOP = new Set(['public', 'dev']);

const FORBIDDEN_NAMES = [
  /^plan[\s._-]/i,
  /^.*[\s._-]plan[\s._-]?/i,
  /^handoff/i,
  /^todo/i,
  /^wip/i,
  /^research/i,
  /^tasks?$/i,
  /^\.[\w-]*audit/i,
  /^\.[\w-]*private/i,
  /\.audit\.md$/i,
  /-audit\.md$/i,
];

const CONTENT_RULES = [
  {
    id: '日期',
    re: /\b(?:19|20)\d{2}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b/g,
    message: '绝对日期（年-月-日 / 年/月/日 / 年.月.日）',
  },
  {
    id: '日期',
    re: /\b(?:19|20)\d{2}年(?:\d{1,2}月(?:\d{1,2}日)?)?/g,
    message: '中文日期（年/月/日）',
  },
  {
    id: '相对日期',
    re: /(今天|昨天|明天|本周|上周|下周|最后更新|更新时间|更新日期|近期更新)/g,
    message: '相对日期或更新时间表述',
  },
  {
    id: 'Trellis / 内部流程',
    // PLAN- 仅在「PLAN-数字」形态命中（PLAN-2026-… 计划文档引用），
    // 避免误伤合法模块名 plan-preview（2026-11-22 质量会战实测误报）。
    re: /(\.trellis\b|\bTrellis\b|\bHANDOFF-|PLAN-(?=[0-9])|superpowers|\bPRD\b|\.spec\/)/gi,
    message: 'Trellis、计划、交接、研究或内部规范引用',
  },
  {
    id: '内部规则编号',
    // D-01 / R-33 / G-14：规则真源编号只允许留在 .trellis/spec，公开页出现即视为内部信息外泄。
    // 用「前一个字符不是字母数字或连字符」防止误伤 S3-D-01 这类产品型号；尾随边界避免匹配到 D-0123。
    re: /(?<![A-Za-z0-9-])(?:[DRG]-\d{2})(?!\d)/g,
    message: '内部规则编号（D-xx / R-xx / G-xx）',
  },
  {
    id: '源码行号锚点',
    // src/ui/x.js:123 / index.js:1234 —— 实现锚点属于圈 2 开发者文档，公开页一律禁止。
    re: /\b(?:[\w./-]+\.(?:js|mjs|cjs|css|json)):(\d+)\b/g,
    message: '源码文件行号锚点',
  },
  {
    id: '本机绝对路径',
    re: /\b[A-Za-z]:[\\/]/g,
    message: 'Windows 盘符绝对路径',
  },
  {
    id: '本机绝对路径',
    re: /(?:^|[\s(])\/(?:home|Users|root|mnt|Volumes)\/[\w.-]+/g,
    message: 'Unix 本机绝对路径',
  },
  {
    id: '本机实例',
    re: /(Instance\/(?:Dev|Real)|\b127\.0\.0\.1\b|\blocalhost\b)/gi,
    message: '本机实例目录、环回地址或 localhost',
  },
  {
    id: '本机端口',
    re: /:(?:3000|3040|4173|800[1-4]|8233|6080|9223)\b/g,
    message: '本机实例或调试端口',
  },
  {
    id: '邮箱',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    message: '邮箱地址',
  },
  {
    id: '凭据',
    re: /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})/g,
    message: '真实凭据形态',
  },
];

const hits = [];

/**
 * 公开文档站的真实发布口径 = `docs/public/**`（deploy.yml 的 source）。
 * 被 `.gitignore` 忽略的文件不在 CI 检出树里，本地不应因它们报假失败。
 * 失败方向必须收紧：git 不可用时返回空集合，等于「一个都不跳过」，全量检查。
 */
function ignoredInDocs() {
  const set = new Set();
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'docs'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split(/\r?\n/)) {
      const rel = line.trim().replace(/\\/g, '/');
      if (rel) set.add(rel);
    }
  } catch {
    return set;
  }
  return set;
}

const IGNORED = ignoredInDocs();
const skipped = [];

function isIgnoredDir(rel) {
  const prefix = `${rel}/`;
  for (const item of IGNORED) {
    if (item.startsWith(prefix)) return true;
  }
  return false;
}

/** 递归扫描一个目录，`prefix` 为仓库相对路径（正斜杠）。 */
function walk(dir, prefix) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    console.error(`docs 隐私守卫无法读取 ${prefix}：${error.message}`);
    process.exit(1);
  }

  for (const entry of entries) {
    const rel = `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (FORBIDDEN_NAMES.some((re) => re.test(entry.name))) {
        if (isIgnoredDir(rel)) {
          skipped.push(`${rel}/`);
          continue;
        }
        hits.push(`${rel} —— 目录名命中内部资料规则`);
        continue;
      }
      walk(full, rel);
      continue;
    }

    if (FORBIDDEN_NAMES.some((re) => re.test(entry.name))) {
      if (IGNORED.has(rel)) {
        skipped.push(rel);
        continue;
      }
      hits.push(`${rel} —— 文件名命中内部资料规则`);
      continue;
    }

    if (!TEXT_EXT.has(extname(entry.name).toLowerCase())) continue;
    if (IGNORED.has(rel)) {
      skipped.push(rel);
      continue;
    }

    const text = readFileSync(full, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of CONTENT_RULES) {
        rule.re.lastIndex = 0;
        let match;
        // while 循环抓同一行的多处违规，不再只报第一处（2026-11-22 红队修复）。
        while ((match = rule.re.exec(lines[i])) !== null) {
          hits.push(`${rel}:${i + 1} —— ${rule.message}：${match[0]}`);
          if (match[0].length === 0) rule.re.lastIndex += 1; // 防零宽匹配死循环
        }
      }
    }
  }
}

/* ---------- 1. docs/ 根必须是三圈结构：只允许 public/ 与 dev/ ---------- */
let topEntries = [];
try {
  topEntries = readdirSync(DOCS, { withFileTypes: true });
} catch (error) {
  console.error(`docs 隐私守卫无法读取 docs/：${error.message}`);
  process.exit(1);
}

for (const entry of topEntries) {
  if (!entry.isDirectory()) {
    hits.push(`docs/${entry.name} —— docs/ 根下不允许散落文件（三圈分层：公开页进 docs/public，开发文档进 docs/dev）`);
    continue;
  }
  if (!ALLOWED_TOP.has(entry.name)) {
    hits.push(`docs/${entry.name}/ —— docs/ 根下不允许该目录（只允许 public/ 与 dev/）`);
  }
}

/* ---------- 2. 公开圈内容检查 ---------- */
let publicCount = 0;
try {
  publicCount = readdirSync(PUBLIC, { withFileTypes: true }).length;
} catch {
  hits.push('docs/public/ 不存在 —— Pages 构建源为空，发布链会直接断');
}
walk(PUBLIC, 'docs/public');

/* ---------- 3. 开发圈：允许源码锚点，仍禁凭据与规则编号外泄到站点 ---------- */
let devCount = 0;
try {
  devCount = readdirSync(DEV, { withFileTypes: true }).length;
} catch {
  /* dev 圈可以暂时为空 */
}
if (devCount) {
  /* 开发圈不进 Pages，因此只查凭据（最严重的一类），不查日期/路径/行号。 */
  const credentialOnly = CONTENT_RULES.filter((rule) => rule.id === '凭据');
  const stack = [{ dir: DEV, prefix: 'docs/dev' }];
  while (stack.length) {
    const { dir, prefix } = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, prefix: rel });
        continue;
      }
      if (!TEXT_EXT.has(extname(entry.name).toLowerCase())) continue;
      const text = readFileSync(full, 'utf8');
      text.split(/\r?\n/).forEach((line, i) => {
        for (const rule of credentialOnly) {
          rule.re.lastIndex = 0;
          if (rule.re.test(line)) hits.push(`${rel}:${i + 1} —— ${rule.message}`);
        }
      });
    }
  }
}

if (hits.length) {
  console.error(`docs 隐私守卫失败：公开文档站出现 ${hits.length} 处禁止内容：`);
  for (const hit of hits.slice(0, 80)) console.error(`  - ${hit}`);
  if (hits.length > 80) console.error(`  … 另有 ${hits.length - 80} 处`);
  console.error('日期 / Trellis / 规则编号 / 源码行号 / 本机路径 / 实例端口 / 邮箱 / 凭据都不得进入 docs/public/。');
  process.exit(1);
}

console.log(
  `docs 隐私守卫通过：公开圈 ${publicCount} 项、开发圈 ${devCount} 项，docs/ 根仅 public/ 与 dev/，无日期 / 规则编号 / 源码行号 / 本机路径 / 凭据内容`,
);
if (skipped.length) {
  console.log(`按 .gitignore 跳过 ${skipped.length} 项（不进 Pages 检出树）：`);
  for (const item of skipped) console.log(`  - ${item}`);
}
