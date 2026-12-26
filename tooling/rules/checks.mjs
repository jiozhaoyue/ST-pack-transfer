/**
 * 规则目录自动校验器 —— 规则注册表
 *
 * 设计原则：
 * 1. 每条检查都是纯函数，返回 { ok, detail, items }，不修改任何文件。
 * 2. 检查 ID 与规则目录「校验矩阵」一一对应。
 * 3. 新规则必须同时在此登记检查，否则规则目录的条数上限机制失效。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/* ---------- 工具函数 ---------- */

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitSafe(args) {
  try {
    return git(args);
  } catch (err) {
    return (err.stdout || '') + (err.stderr || '');
  }
}

function trackedFiles() {
  return gitSafe(['ls-files']).split('\n').map((s) => s.trim()).filter(Boolean);
}

function toRepoRel(absPath, rootDir = ROOT) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

/**
 * 批量校验一组相对路径是否被 .gitignore 忽略。
 * git check-ignore 在没有任何路径命中时返回 exit 1，需捕获 stderr/stdout 并吞掉非零退出码。
 */
export function batchCheckGitIgnored(relPaths, rootDir = ROOT) {
  const unique = [...new Set(relPaths.filter((r) => r && !r.startsWith('../') && r !== '..'))];
  if (!unique.length) return new Set();
  try {
    const out = execFileSync('git', ['check-ignore', '--stdin'], {
      cwd: rootDir,
      input: unique.join('\n') + '\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch (err) {
    const out = err.stdout || '';
    return new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  }
}

/** 创建带单次运行缓存的 .gitignore 检查器，避免多个守卫重复拼装缓存逻辑。 */
function createIgnoreChecker(rootDir = ROOT) {
  const ignoreCache = new Map();
  return (rels) => {
    const missing = rels.filter((r) => !ignoreCache.has(r));
    if (missing.length) {
      const hit = batchCheckGitIgnored(missing, rootDir);
      for (const r of missing) ignoreCache.set(r, hit.has(r));
    }
    return new Set(rels.filter((r) => ignoreCache.get(r)));
  };
}

/**
 * 判定一组候选绝对路径在干净仓库检出（如 CI）中是否真实可达。
 * 规则：候选路径必须存在于磁盘，且「已入库跟踪」或「未被 .gitignore 忽略」才算可达；
 * 仅存在于本地磁盘但被 .gitignore 忽略的文件会在 CI 干净检出中缺失（本地假绿）。
 */
export function evaluateCandidatesReachability(candidates, { trackedSet, checkIgnored, rootDir = ROOT }) {
  const existing = candidates.filter((p) => existsSync(p));
  if (!existing.length) return { reachable: false, reason: 'missing' };
  const rels = existing.map((p) => toRepoRel(p, rootDir));
  for (const rel of rels) {
    if (trackedSet.has(rel)) return { reachable: true, reason: 'tracked' };
  }
  const ignoredSet = checkIgnored(rels);
  if (rels.some((rel) => !rel.startsWith('../') && rel !== '..' && !ignoredSet.has(rel))) {
    return { reachable: true, reason: 'unignored' };
  }
  return { reachable: false, reason: 'gitignored', ignoredPaths: rels.filter((r) => ignoredSet.has(r)) };
}

function readText(rel) {
  const abs = path.join(ROOT, rel);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8');
}

function isBinary(text) {
  return text.slice(0, 8000).includes('\u0000');
}

/** 逐行匹配，返回 [{file, line, text}] */
function grepLines(relPath, regex, opts = {}) {
  const text = readText(relPath);
  if (text === null || isBinary(text)) return [];
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (opts.skipComment && /^\s*(\/\/|\*|#|<!--)/.test(line)) return;
    const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      out.push({ file: relPath, line: i + 1, text: line.trim().slice(0, 200), raw: line, match: m[0] });
      if (!re.global) break;
    }
  });
  return out;
}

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

function runNode(scriptRel, args = [], timeout = 120000) {
  try {
    const stdout = execFileSync(process.execPath, [scriptRel, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, detail: tail(stdout) };
  } catch (err) {
    const out = ((err.stdout || '') + (err.stderr || '')).trim();
    return { ok: false, detail: tail(out) || `exit code ${err.status ?? 'unknown'}` };
  }
}

function tail(s, n = 12) {
  if (!s) return '';
  const lines = s.trim().split(/\r?\n/);
  return lines.slice(-n).join('\n');
}

/* ---------- 常量 ---------- */

const HARNESS_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.github/copilot-instructions.md',
];

/** 规则真源（唯一）：判据与校验映射 */
const RULES_FILE = '.trellis/spec/guides/rule-catalog.md';
/** 技术细则清单 */
const DETAILS_FILE = '.trellis/spec/guides/rule-details.md';
/** 注入源（hook 读取的铁律） */
const IRON_FILE = '.trellis/spec/guides/iron-rules.md';
/** 触发词索引 */
const TRIGGERS_FILE = '.trellis/spec/guides/rule-triggers.md';

const POINTER_MARK = 'RULES-POINTER v1';

/* 凭据阈值跨守卫统一为 20 位（2026-11-22 红队修复，与 tooling/docs-privacy-guard.js 的凭据规则一致）：
   同一形态在两个守卫里阈值不一致时，短 token 会被一个守卫放过。 */
const SECRET_PATTERNS = [
  [/ghp_[A-Za-z0-9]{20,}/, 'GitHub classic PAT'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'GitHub fine-grained PAT'],
  [/glpat-[A-Za-z0-9_-]{20,}/, 'GitLab PAT'],
  [/sk-[A-Za-z0-9]{20,}/, 'OpenAI 类密钥'],
  [/AKIA[0-9A-Z]{16}/, 'AWS Access Key'],
  [/xox[baprs]-[A-Za-z0-9-]{20,}/, 'Slack Token'],
];

/* ---------- 检查项 ---------- */

export const checks = [
  {
    id: 'pointer-consistency',
    rule: 'R-01',
    title: '指针协议：规则只存一份，其余文件只放指针',
    severity: 'MUST',
    run() {
      const rulesText = readText(RULES_FILE);
      if (!rulesText) return { ok: false, detail: '规则目录（rule-catalog.md）不存在' };

      const items = [];
      const cursorDir = path.join(ROOT, '.cursor/rules');
      const targets = [...HARNESS_FILES];
      if (existsSync(cursorDir)) {
        for (const f of readdirSync(cursorDir)) {
          if (f.endsWith('.mdc')) targets.push(`.cursor/rules/${f}`);
        }
      }

      for (const rel of targets) {
        const text = readText(rel);
        if (text === null) {
          items.push({ file: rel, line: 0, text: '文件不存在' });
          continue;
        }
        if (!text.includes(POINTER_MARK)) {
          items.push({ file: rel, line: 0, text: `缺少指针标记 ${POINTER_MARK}` });
        }
      }

      // 禁止复制：规则目录中的长条文不得逐字出现在其它规则文件
      const longLines = rulesText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 40 && !s.startsWith('|') && !s.startsWith('#') && !s.startsWith('```'))
        // 指针模板本身就是要求各文件逐字一致，不算「复制条文」
        .filter((s) => !/RULES-POINTER|唯一真源|不得复制 RULES\.md/.test(s));
      for (const rel of targets) {
        const text = readText(rel);
        if (!text) continue;
        for (const line of longLines) {
          if (text.includes(line)) {
            items.push({ file: rel, line: 0, text: `逐字复制了规则目录条文：${line.slice(0, 60)}…` });
            break;
          }
        }
      }

      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `${targets.length} 个规则文件指针一致，无逐字复制` : `${items.length} 处不符合指针协议`,
        items,
      };
    },
  },

  {
    id: 'rule-paths-resolve',
    rule: 'R-01',
    title: '规则引用可达：规则文件内引用的路径必须存在（禁止陈旧/断联）',
    severity: 'MUST',
    run() {
      // 扫描目标：harness 文件、规则真源四件套，以及规则目录 / 校验器目录下的文件
      const targets = [
        ...HARNESS_FILES,
        RULES_FILE,
        DETAILS_FILE,
        IRON_FILE,
        TRIGGERS_FILE,
        ...walk('.trellis/spec/guides', (n) => n.endsWith('.md')),
        ...walk('tooling/rules', (n) => /\.(mjs|cjs|js)$/.test(n)),
      ];
      // 去重，避免同一文件被重复报告
      const files = [...new Set(targets)];

      // 陈旧字面量：用拼接构造，避免校验器源码自身命中该判据
      const staleLiterals = ['RULES' + '.md', 'RULES-DETAILS' + '.md'];
      // 反引号内 token：只保留形如仓库相对路径、且带受支持扩展名的片段
      const tokenRe = /`([^`\n]+)`/g;
      const pathExtRe = /\.(md|mjs|cjs|js|json)$/;
      /* 只把「明确表达路径」的 token 当路径校验，避免把裸文件名误报成断联：
         - 含 `/` 或 `\` 的相对/绝对路径
         - 或以仓库已知顶层目录开头（src/、tooling/、.trellis/ …）
         裸文件名（如 `transform.js`、`delta.js`）是可读性写法，语义是「某个模块」而非路径，
         对它做存在性判定必然大量误报，最终会让守卫本身被忽略。 */
      const KNOWN_TOP_DIRS = [
        'src', 'tooling', 'test', 'docs', 'scripts', 'e2e', 'fixtures', 'public', 'download',
        'dist', 'dist-offline', 'out', 'zip', 'data-zip', 'tmp', '.trellis', '.github', '.cursor',
      ];
      const looksLikePath = (token) =>
        token.includes('/') || token.includes('\\')
        || KNOWN_TOP_DIRS.some((dir) => token === dir || token.startsWith(dir + '/'));
      // 仅校验「规则真源自身」的指针可达性：harness 指针块与规则四件套。
      // 其余 spec 文档里的示例路径属说明性引用，不在本检查的强制面内。
      const strictFiles = new Set([...HARNESS_FILES, RULES_FILE, DETAILS_FILE, IRON_FILE, TRIGGERS_FILE]);
      const trackedSet = new Set(trackedFiles());
      const checkIgnored = createIgnoreChecker();
      let checked = 0;

      const items = [];
      for (const rel of files) {
        const text = readText(rel);
        if (text === null || isBinary(text)) continue;
        const absFile = path.join(ROOT, rel);

        // 额外硬判：文件内出现陈旧的旧规则文件名，且仓库根无同名文件 → 陈旧路径引用
        text.split(/\r?\n/).forEach((line, i) => {
          for (const lit of staleLiterals) {
            if (line.includes(lit) && !existsSync(path.join(ROOT, lit))) {
              items.push({ file: rel, line: i + 1, text: `陈旧路径引用：${lit}（仓库根无同名文件）` });
            }
          }
        });

        // 路径可达性：仅对指针/真源文件执行；先按仓库根解析，再按当前文件目录解析
        if (!strictFiles.has(rel)) continue;
        let m;
        tokenRe.lastIndex = 0;
        while ((m = tokenRe.exec(text)) !== null) {
          const token = m[1];
          if (!pathExtRe.test(token)) continue;
          if (/[\s*…<>|]/.test(token)) continue;
          if (/^(http|~|\$)/.test(token)) continue;
          // 陈旧字面量由上面的硬判统一报告，避免同一处被重复计数
          if (staleLiterals.includes(token)) continue;
          // 裸文件名不是路径引用，跳过（避免误报）
          if (!looksLikePath(token)) continue;
          checked += 1;
          /* 解析基准（按顺序尝试，任一命中即视为可达）：
             ① 仓库根 —— `src/core/x.js` 这类全仓相对路径
             ② 当前文件所在目录 —— 同目录内的相对引用
             ③ `.trellis/spec/` —— `guides/foo.md` / `frontend/bar.md` 是 spec 内的简写，
                在 rule-triggers.md 等索引类文档里大量使用；漏掉这一基准会产生整片误报，
                误报多了守卫就会被忽略，反而失去意义。 */
          const candidates = [
            path.join(ROOT, token),
            path.resolve(path.dirname(absFile), token),
            path.join(ROOT, '.trellis/spec', token),
          ];
          const verdict = evaluateCandidatesReachability(candidates, { trackedSet, checkIgnored });
          if (!verdict.reachable) {
            const line = text.slice(0, m.index).split(/\r?\n/).length;
            const suffix = verdict.reason === 'gitignored' ? '（仅本地存在且被 .gitignore 忽略，CI 不可达）' : '';
            items.push({ file: rel, line, text: `路径断联：${token}${suffix}` });
          }
        }
      }

      return {
        ok: items.length === 0,
        detail: `扫描 ${files.length} 个文件（硬校验 ${strictFiles.size} 个指针/真源文件，校验 ${checked} 条路径引用），发现 ${items.length} 处断联`,
        items,
      };
    },
  },

  {
    id: 'deliverable-tracked',
    rule: 'R-07',
    title: '交付落点：规范与校验器必须能被 git 跟踪',
    severity: 'MUST',
    run() {
      const required = [RULES_FILE, DETAILS_FILE, IRON_FILE, TRIGGERS_FILE, 'tooling/rules/run.mjs', 'tooling/rules/checks.mjs'];
      const items = [];
      for (const rel of required) {
        if (!existsSync(path.join(ROOT, rel))) {
          items.push({ file: rel, line: 0, text: '文件不存在' });
          continue;
        }
        const ignored = gitSafe(['check-ignore', '-v', rel]).trim();
        if (ignored) items.push({ file: rel, line: 0, text: `被 gitignore 忽略（不算交付）：${ignored}` });
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `${required.length} 个交付物均未被忽略` : `${items.length} 个交付物落在忽略区`,
        items,
      };
    },
  },

  {
    id: 'no-secret-leak',
    rule: 'R-08',
    title: '零泄露：追踪文件内无凭据令牌与本地绝对路径',
    severity: 'MUST',
    run() {
      const skip = [
        /^package-lock\.json$/,
        /^node_modules\//,
        /^test\//,
        /^src\/vendor\//,
        /^download\//,
        /^dist/,
        /^out\//,
        /^_migrate-backup/,
        /\.(png|jpg|jpeg|gif|webp|zip|woff2?|ttf|ico|wasm)$/i,
      ];
      const items = [];
      for (const rel of trackedFiles()) {
        if (skip.some((re) => re.test(rel))) continue;
        let text;
        try {
          text = readText(rel);
        } catch {
          continue;
        }
        if (text === null || isBinary(text)) continue;
        for (const [re, label] of SECRET_PATTERNS) {
          const hit = grepLines(rel, re);
          if (hit.length) items.push({ file: rel, line: hit[0].line, text: `${label} 疑似泄露` });
        }
        // \\+ 同时匹配单反斜杠与双反斜杠（JSON 转义形态）的 Windows 用户目录路径。
        // 2026-11-22 红队修复：原正则只匹配双反斜杠，单反斜杠形态漏报。
        // 注意：本注释不得出现「盘符 + 反斜杠 + Users + 路径段」的字面示例，否则会被本守卫命中。
        const home = grepLines(rel, /[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+/);
        if (home.length) items.push({ file: rel, line: home[0].line, text: '本地绝对路径（Windows 用户目录）' });
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `扫描 ${trackedFiles().length} 个追踪文件，无泄露` : `${items.length} 处疑似泄露`,
        items,
      };
    },
  },

  {
    id: 'no-estimated-numbers',
    rule: 'R-05',
    title: '数值必须真实：禁止 ~ 估算与占位假数',
    severity: 'MUST',
    run() {
      const targets = [
        ...walk('src', (n) => /\.(js|mjs|cjs|css|json|html)$/.test(n)),
        ...walk('docs', (n) => /\.md$/.test(n)),
        'README.md',
      ];
      const items = [];
      for (const rel of targets) {
        const hits = grepLines(rel, /~\s*\d+(?:\.\d+)?\s*(?:[KMGT]?B)\b/);
        for (const h of hits) {
          // 跳过：代码注释（内部实测记录不算对外数值）、禁止性说明、以及已有的实测标注
          if (/^\s*(\/\/|\*|\/\*|<!--)/.test(h.text)) continue;
          if (/禁用|禁止|不得|不要|严禁/.test(h.text)) continue;
          if (/实测|约|瓶颈|吞吐|RSS|耗时|基准/.test(h.text)) continue;
          items.push(h);
        }
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `扫描 ${targets.length} 个文件，无估算数值` : `${items.length} 处使用了 ~ 估算数值`,
        items,
      };
    },
  },

  {
    id: 'no-git-add-all',
    rule: 'R-12',
    title: 'Git 纪律：脚本内禁止 git add -A / -u / .',
    severity: 'MUST',
    run() {
      const targets = walk('.', (n) => /\.(sh|bash|mjs|cjs|js|ps1)$/.test(n)).filter(
        (rel) =>
          !rel.startsWith('node_modules/') &&
          !rel.startsWith('.git/') &&
          // .zcode/ 是 zcode 机器目录（工作流草稿/运行记录），非仓内脚本，不属本检查范围
          !rel.startsWith('.zcode/') &&
          // 检查器自身与其描述文本不算违规
          !rel.startsWith('tooling/rules/') &&
          !rel.startsWith('scripts/rules/'),
      );
      const items = [];
      for (const rel of targets) {
        const hits = grepLines(rel, /git\s+add\s+(-A|--all|-u|\.)(?:\s|$)/);
        for (const h of hits) {
          // 豁免判定用完整行（h.raw）：h.text 截断 200 字符会让超长行里靠后的「禁止」丢失，产生误报
          if (/禁止|never|do not|don't|严禁|不得|未见|detail|检测|违规/i.test(h.raw ?? h.text)) continue;
          items.push(h);
        }
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `扫描 ${targets.length} 个脚本，无 git add -A` : `${items.length} 处违规 git add`,
        items,
      };
    },
  },

  {
    id: 'vendor-untouched',
    rule: 'R-23',
    title: '依赖自包含：src/vendor 不得改动',
    severity: 'MUST',
    run() {
      if (!existsSync(path.join(ROOT, 'src/vendor'))) return { ok: true, detail: '无 src/vendor 目录' };
      const out = gitSafe(['status', '--porcelain', '--', 'src/vendor']).trim();
      const items = out
        ? out.split('\n').map((s) => ({ file: s.slice(3).trim(), line: 0, text: `状态 ${s.slice(0, 2).trim()}` }))
        : [];
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? 'src/vendor 无改动' : `${items.length} 个 vendor 文件被改动`,
        items,
      };
    },
  },

  {
    id: 'port-policy',
    rule: 'R-24',
    title: '端口策略：禁 8000 / 3000，本地统一 3040',
    severity: 'MUST',
    run() {
      const targets = [
        'vite.config.js',
        ...walk('src', (n) => /\.(js|mjs|json)$/.test(n)),
        ...walk('tooling', (n) => /\.(mjs|cjs|js)$/.test(n)),
      ];
      const items = [];
      for (const rel of targets) {
        for (const h of grepLines(rel, /(?:port|PORT)\s*[:=]\s*['"]?(8000|3000)\b/)) {
          if (/禁用|禁止|保留/.test(h.text)) continue;
          items.push(h);
        }
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `扫描 ${targets.length} 个文件，无违规端口` : `${items.length} 处绑定禁用端口`,
        items,
      };
    },
  },

  {
    id: 'no-duplicate-sections',
    rule: 'R-01',
    title: '规则文件不得出现重复章节标题',
    severity: 'MUST',
    run() {
      const items = [];
      for (const rel of [...HARNESS_FILES, RULES_FILE]) {
        const text = readText(rel);
        if (text === null) continue;
        const seen = new Map();
        text.split(/\r?\n/).forEach((line, i) => {
          const m = /^##\s+(.+?)\s*$/.exec(line);
          if (!m) return;
          // 归一化：去掉括注后缀，把「项目覆盖」与「项目覆盖（…追加）」视为同名
          const title = m[1].replace(/[（(][^（()）]*[)）]\s*$/, '').trim();
          if (seen.has(title)) {
            items.push({ file: rel, line: i + 1, text: `重复标题「${title}」（首次在第 ${seen.get(title)} 行）` });
          } else {
            seen.set(title, i + 1);
          }
        });
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? '无重复章节' : `${items.length} 个重复章节标题`,
        items,
      };
    },
  },

  {
    id: 'iron-rule-refs-valid',
    rule: 'R-01',
    title: '规则引用必须存在：不得出现悬空「铁律 N」',
    severity: 'MUST',
    run() {
      const targets = [...HARNESS_FILES, ...(existsSync(path.join(ROOT, '.cursor/rules'))
        ? readdirSync(path.join(ROOT, '.cursor/rules')).filter((f) => f.endsWith('.mdc')).map((f) => `.cursor/rules/${f}`)
        : [])];
      const defined = new Set();
      const refs = [];
      for (const rel of targets) {
        const text = readText(rel);
        if (text === null) continue;
        text.split(/\r?\n/).forEach((line, i) => {
          for (const m of line.matchAll(/^\s*#{1,3}\s*铁律\s*(\d+)/g)) defined.add(m[1]);
          for (const m of line.matchAll(/铁律\s*(\d+)/g)) refs.push({ file: rel, line: i + 1, num: m[1], text: line.trim().slice(0, 120) });
        });
      }
      const items = refs
        .filter((r) => !defined.has(r.num))
        .map((r) => ({ file: r.file, line: r.line, text: `引用的「铁律 ${r.num}」无定义：${r.text}` }));
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `已定义铁律 ${[...defined].join(',') || '无'}；${refs.length} 处引用均有效` : `${items.length} 处悬空引用`,
        items,
      };
    },
  },

  {
    id: 'plan-open-items',
    rule: 'R-04',
    title: '收尾门：最新计划文件不得留有未完成项',
    severity: 'SHOULD',
    run() {
      const candidates = [
        ...walk('.private/plans', (n) => /\.md$/.test(n)),
        ...walk('docs', (n) => /^PLAN-.*\.md$/i.test(n)),
      ]
        .map((rel) => ({ rel, mtime: statSync(path.join(ROOT, rel)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (!candidates.length) return { ok: true, detail: '未找到计划文件（跳过）' };
      const latest = candidates[0].rel;
      const items = [];
      readText(latest).split(/\r?\n/).forEach((line, i) => {
        if (/^\s*[-*]\s*\[\s\]\s+/.test(line)) items.push({ file: latest, line: i + 1, text: line.trim().slice(0, 120) });
      });
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `${latest} 无未完成项` : `${latest} 尚有 ${items.length} 项未完成`,
        items,
      };
    },
  },

  {
    id: 'css-scope',
    rule: 'R-18',
    title: 'CSS 双前缀：复用现有 PostCSS AST 守卫',
    severity: 'MUST',
    run() {
      if (!existsSync(path.join(ROOT, 'scripts/css-scope.js'))) return { ok: true, detail: 'scripts/css-scope.js 不存在（跳过）' };
      const r = runNode('scripts/css-scope.js');
      return { ok: r.ok, detail: r.detail || 'css-scope 通过' };
    },
  },

  {
    id: 'dom-injection',
    rule: 'R-17',
    title: 'DOM 注入守卫：复用现有守卫脚本',
    severity: 'MUST',
    run() {
      const script = 'scripts/dom-injection-guard.js';
      if (!existsSync(path.join(ROOT, script))) return { ok: true, detail: `${script} 不存在（跳过）` };
      const r = runNode(script);
      return { ok: r.ok, detail: r.detail || 'dom-injection 通过' };
    },
  },

  {
    id: 'template-source',
    rule: 'R-22',
    title: '单一模板源：复用现有守卫脚本',
    severity: 'MUST',
    run() {
      const script = 'scripts/single-template-source.js';
      if (!existsSync(path.join(ROOT, script))) return { ok: true, detail: `${script} 不存在（跳过）` };
      const r = runNode(script);
      return { ok: r.ok, detail: r.detail || 'template-source 通过' };
    },
  },

  {
    id: 'offline-self-contained',
    rule: 'R-23',
    title: '离线自包含：运行时零 CDN、零外网资源引用',
    severity: 'MUST',
    run() {
      const script = 'tooling/check-offline-assets.mjs';
      if (!existsSync(path.join(ROOT, script))) {
        return { ok: false, detail: `${script} 不存在：离线自包含没有守卫（D-07 / G-13 要求）` };
      }
      const r = runNode(script, [], 120000);
      return { ok: r.ok, detail: r.detail || '离线自包含通过' };
    },
  },

  {
    id: 'docs-sync',
    rule: 'R-11',
    title: '文档同步：docs 与 README 一致',
    severity: 'SHOULD',
    run() {
      const script = 'tooling/docs-sync.mjs';
      if (!existsSync(path.join(ROOT, script))) return { ok: true, detail: `${script} 不存在（跳过）` };
      const r = runNode(script, ['--verify'], 180000);
      return { ok: r.ok, detail: r.detail || 'docs 同步通过' };
    },
  },

  {
    /* 2026-12-09 新增：README 图片曾指向不存在的 `docs/assets/shots/`
       （真实路径是 `docs/public/assets/shots/`），导致 GitHub 上图片全部显示不了。
       根因是 `check:docs-links` 只扫构建后的 `.html`，不扫 `.md` 源文件。
       本检查补上源文件层，覆盖入库 md 的相对图片与链接。 */
    id: 'docs-md-links',
    rule: 'R-11',
    title: '文档断链：所有 md 的相对图片与链接必须指向真实文件',
    severity: 'MUST',
    run() {
      const skipDirs = new Set([
        '.git', 'node_modules', 'dist', 'dist-offline', '.vite', 'test-results',
        'docs-screenshots', '.pw-profile', '.private', 'review-shots', '.trellis',
        '.cursor', '_migrate-backup-2026-11-04',
      ]);
      const exts = /\.(md|png|jpg|jpeg|gif|svg|html|json|yml|yaml|txt)$/i;
      const imgRe = /!\[[^\]]*\]\(([^)\s]+)/g;
      const linkRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g;
      const items = [];
      const trackedSet = new Set(trackedFiles());
      const checkIgnored = createIgnoreChecker();
      let scanned = 0;

      const walk = (dir) => {
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (skipDirs.has(entry.name)) continue;
            walk(path.join(dir, entry.name));
            continue;
          }
          if (!entry.name.endsWith('.md')) continue;
          scanned += 1;
          const file = path.join(dir, entry.name);
          let text;
          try { text = readFileSync(file, 'utf8'); } catch { continue; }
          const rel = path.relative(ROOT, file);
          for (const rx of [imgRe, linkRe]) {
            rx.lastIndex = 0;
            let m;
            while ((m = rx.exec(text)) !== null) {
              const raw = m[1];
              if (/^(https?:|mailto:|data:|#)/i.test(raw)) continue;
              const clean = raw.split('#')[0].split('?')[0];
              if (!clean || !exts.test(clean)) continue;
              const candidates = [path.resolve(dir, clean), path.join(ROOT, clean)];
              const verdict = evaluateCandidatesReachability(candidates, { trackedSet, checkIgnored });
              if (!verdict.reachable) {
                const suffix = verdict.reason === 'gitignored' ? '（仅本地存在且被 .gitignore 忽略，CI 不可达）' : '';
                items.push({ file: rel, line: 0, text: `断链 -> ${raw}${suffix}` });
              }
            }
          }
        }
      };

      walk(ROOT);
      return {
        ok: items.length === 0,
        detail: items.length === 0
          ? `${scanned} 个 md 的相对图片与链接全部可达`
          : `${items.length} 处断链（扫描 ${scanned} 个 md）`,
        items,
      };
    },
  },

  {
    id: 'docs-public-boundary',
    rule: 'R-08',
    title: '公开文档边界：docs/public 只放用户文档，零内部编号 / 源码行号 / 散落文件',
    severity: 'MUST',
    run() {
      /* 复用隐私守卫：它是「公开面」这条规则的唯一实现，避免两套判据漂移。 */
      const script = 'tooling/docs-privacy-guard.js';
      if (!existsSync(path.join(ROOT, script))) {
        return { ok: false, detail: `${script} 不存在：公开文档边界没有守卫` };
      }
      const r = runNode(script, [], 120000);

      /* 额外硬判：docs/ 根只允许 public/ 与 dev/（目录边界，物理不可绕过）。 */
      const items = [];
      const docsAbs = path.join(ROOT, 'docs');
      if (existsSync(docsAbs)) {
        for (const name of readdirSync(docsAbs)) {
          const full = path.join(docsAbs, name);
          const isDir = statSync(full).isDirectory();
          if (!isDir) {
            items.push({ file: `docs/${name}`, line: 0, text: 'docs/ 根下不允许散落文件（公开页进 docs/public，开发文档进 docs/dev）' });
            continue;
          }
          if (name !== 'public' && name !== 'dev') {
            items.push({ file: `docs/${name}/`, line: 0, text: 'docs/ 根下只允许 public/ 与 dev/' });
          }
        }
      } else {
        items.push({ file: 'docs/', line: 0, text: 'docs/ 目录不存在' });
      }

      const ok = r.ok && items.length === 0;
      return {
        ok,
        detail: ok
          ? 'docs/public 零内部编号 / 零源码行号 / 零散落文件，docs/ 根仅 public/ 与 dev/'
          : `${items.length} 处目录边界违规${r.ok ? '' : '；隐私守卫自身失败'}`,
        items,
      };
    },
  },

  {
    id: 'kb-single-source',
    rule: 'R-11',
    title: '知识库单一真源：KB ↔ 代码常量 ↔ 生成产物 ↔ 站点数据零漂移',
    severity: 'MUST',
    run() {
      const verify = 'tooling/kb-verify.mjs';
      if (!existsSync(path.join(ROOT, verify))) {
        return { ok: false, detail: `${verify} 不存在：KB 单源没有门禁` };
      }
      const r = runNode(verify, [], 240000);

      /* 站点侧副本同步（Jekyll 只能读 docs/public/_data 与 search.json）。 */
      const kbSync = 'tooling/docs-kb-sync.mjs';
      const syncOk = !existsSync(path.join(ROOT, kbSync)) ? { ok: true } : runNode(kbSync, ['--check'], 60000);
      const searchSync = 'tooling/docs-search-index.mjs';
      const searchOk = !existsSync(path.join(ROOT, searchSync)) ? { ok: true } : runNode(searchSync, ['--check'], 60000);

      const ok = r.ok && syncOk.ok && searchOk.ok;
      const fails = [
        r.ok ? '' : 'KB 校验失败',
        syncOk.ok ? '' : '站点 KB 副本漂移',
        searchOk.ok ? '' : '站点搜索索引 search.json 漂移',
      ].filter(Boolean);
      return {
        ok,
        detail: ok
          ? 'KB 真源与代码 / 生成产物 / docs 站点数据及 search.json 全部一致'
          : fails.join('；'),
        items: ok ? [] : [{ file: verify, line: 0, text: [r.detail, syncOk.detail, searchOk.detail].filter(Boolean).join(' | ').slice(0, 300) }],
      };
    },
  },

  {
    id: 'evidence-in-report',
    rule: 'R-04',
    title: '汇报内嵌证据：完成声明附近必须有命令输出或真实截图',
    severity: 'MUST',
    run() {
      /* 覆盖范围：交接类报告（`.trellis/audit/handoff/**`）。
         计划文件（PLAN-*）是「待办清单」语义，`[ ]` 行不是完成声明，故不纳入。 */
      const files = existsSync(path.join(ROOT, '.trellis/audit/handoff'))
        ? walk('.trellis/audit/handoff', (n) => n.endsWith('.md'))
        : [];

      /* 断言词：必须是**第一人称的完成断言**。
         不收「全绿」这种泛指（它大量出现在规则条文、任务名与未来步骤里，
         会制造大量假阳性，最终让守卫被忽略——这比不写守卫更糟）。 */
      const CLAIM_RE = /(已通过|已实测|已修复|已验证|全部通过|测试全绿|npm test 全绿)/;
      /* 证据形态：围栏代码块、Markdown 图片、或截图/测试输出引用。 */
      const EVIDENCE_RE = /(^```|!\[[^\]]*\]\(|<img\b|\.png\b|\.jpg\b|passed|PASS\b|exit code|→.*\d+\s*(passed|failed))/i;
      /* 非声明行：未勾选待办、需求/验收标准描述、规则条文举例、条件语句（「…后 / 要求 / 即」）。 */
      const NOT_A_CLAIM_RE = /(^\s*[-*]\s*\[\s\]|验收标准|必须|要求|判据|禁止|TODO|待办|待执行|即\s*FAIL|(?:后|之后|然后|再)\s*(?:打|推送|发布|执行|运行|提交|合入|进入)|若|如果|一旦)/;
      /* 反引号包住的规则示范（如 `evidence-in-report`：…「已通过/已实测」… 的描述）不是本仓的完成声明。 */
      const QUOTED_RULE_RE = /`[^`]*(evidence-in-report|kb-single-source|docs-public-boundary)[^`]*`/;

      const items = [];
      for (const rel of files) {
        const text = readText(rel);
        if (text === null || isBinary(text)) continue;
        const lines = text.split(/\r?\n/);
        lines.forEach((line, i) => {
          if (!CLAIM_RE.test(line)) return;
          if (NOT_A_CLAIM_RE.test(line)) return;
          if (QUOTED_RULE_RE.test(line)) return;
          const from = Math.max(0, i - 12);
          const to = Math.min(lines.length, i + 13);
          const window = lines.slice(from, to).join('\n');
          if (EVIDENCE_RE.test(window)) return;
          items.push({
            file: rel,
            line: i + 1,
            text: `完成声明附近 12 行内无命令输出或截图：${line.trim().slice(0, 100)}`,
          });
        });
      }

      return {
        ok: items.length === 0,
        detail: items.length === 0
          ? `扫描 ${files.length} 份交接报告，所有完成声明均带证据`
          : `${items.length} 处完成声明缺少可核验证据`,
        items,
      };
    },
  },

  {
    id: 'details-coverage',
    rule: 'ALL',
    title: '细则挂载完整性：每条细则必须指向存在的规则',
    severity: 'MUST',
    run() {
      const details = readText(DETAILS_FILE);
      const rules = readText(RULES_FILE);
      if (details === null) return { ok: false, detail: '细则文件（rule-details.md）不存在' };
      if (rules === null) return { ok: false, detail: '规则目录（rule-catalog.md）不存在' };

      const defined = new Set([...rules.matchAll(/^###\s+(R-\d+)/gm)].map((m) => m[1]));
      const items = [];
      const seen = new Map();

      details.split(/\r?\n/).forEach((line, i) => {
        const m = /^\|\s*(D-\d+)\s*\|\s*(R-\d+)\s*\|/.exec(line);
        if (!m) return;
        const [, did, rid] = m;
        if (seen.has(did)) {
          items.push({ file: DETAILS_FILE, line: i + 1, text: `重复细则 ID ${did}（首次在第 ${seen.get(did)} 行）` });
        } else {
          seen.set(did, i + 1);
        }
        if (!defined.has(rid)) {
          items.push({ file: DETAILS_FILE, line: i + 1, text: `细则 ${did} 指向不存在的规则 ${rid}` });
        }
      });

      return {
        ok: items.length === 0,
        detail:
          items.length === 0
            ? `${seen.size} 条细则全部挂到存在的规则（共 ${defined.size} 条规则）`
            : `${items.length} 处细则挂载异常`,
        items,
      };
    },
  },

  {
    id: 'perf-budget',
    rule: 'R-25',
    title: '性能预算：R-25 必须保留可判定的数值门槛',
    severity: 'MUST',
    run() {
      const rules = readText(RULES_FILE);
      if (rules === null) return { ok: false, detail: '规则目录（rule-catalog.md）不存在' };
      const required = ['100ms', '10s'];
      const missing = required.filter((n) => !rules.includes(n));
      return {
        ok: missing.length === 0,
        detail: missing.length === 0 ? '性能预算数值完整（100ms / 10s）' : `R-25 缺少数值门槛：${missing.join('、')}`,
      };
    },
  },

  {
    id: 'host-native-first',
    rule: 'R-26',
    title: '宿主原生优先：能力盘点必须落盘',
    severity: 'SHOULD',
    run() {
      const rel = '.trellis/spec/frontend/host-capabilities.md';
      const text = readText(rel);
      if (text === null) return { ok: false, detail: `${rel} 不存在（D-75 要求落盘能力盘点）` };
      const rows = text.split(/\r?\n/).filter((l) => /^\|/.test(l) && !/^\|\s*-+/.test(l)).length;
      return { ok: rows >= 6, detail: `能力盘点表 ${rows} 行（要求 ≥ 6 行）` };
    },
  },

  {
    id: 'layout-contract-dual-layer',
    rule: 'R-31',
    title: '列表行布局契约：必须有声明层断言 + 渲染层几何探针两层，禁止只靠肉眼',
    severity: 'MUST',
    run() {
      /* 用户 2026-12-09 明令：换行/空白类缺陷不能再靠肉眼发现。
         要求同时存在：
         1) 声明层机检：桌面态 .ext-ext-row 必须 nowrap 且禁省略号；
         2) 渲染层几何探针脚本：必须能测子元素 top 极差与计算样式。 */
      const css = readText('style.css');
      if (css === null) return { ok: false, detail: 'style.css 不存在' };

      const rowMatch = css.match(/#app\.app-container \.ext-ext-row\{([^}]*)\}/);
      if (!rowMatch) return { ok: false, detail: '未找到桌面态 .ext-ext-row 规则' };
      const rowBody = rowMatch[1];
      const problems = [];
      if (!/flex-wrap\s*:\s*nowrap/.test(rowBody)) {
        problems.push('行容器缺 flex-wrap:nowrap（标签会被散开成大段空白）');
      }
      if (/text-overflow\s*:\s*ellipsis/.test(rowBody)) {
        problems.push('行容器出现 text-overflow:ellipsis（用户明令禁省略号）');
      }

      if (readText('test/ui-ext-row-layout-contract.test.js') === null) {
        problems.push('缺 test/ui-ext-row-layout-contract.test.js（声明层机检）');
      }

      const probe = readText('scripts/audit-ext-row-geometry.mjs');
      if (probe === null) {
        problems.push('缺 scripts/audit-ext-row-geometry.mjs（渲染层几何探针）');
      } else {
        if (!/childTopSpread/.test(probe)) problems.push('几何探针未测量子元素 top 极差');
        if (!/getComputedStyle/.test(probe)) problems.push('几何探针未读取计算样式');
      }

      return {
        ok: problems.length === 0,
        detail: problems.length === 0
          ? '布局契约双层齐备：声明层断言 + 渲染层几何探针，桌面态 nowrap 且零省略号'
          : `布局契约缺项：${problems.join('；')}`,
      };
    },
  },

  {
    id: 'no-dates-in-rules',
    rule: 'R-36',
    title: '规则正文不带日期',
    severity: 'MUST',
    run() {
      const targets = [IRON_FILE, RULES_FILE, DETAILS_FILE, TRIGGERS_FILE, '.trellis/spec/guides/scroll-containers.md'];
      const items = [];
      for (const rel of targets) {
        if (readText(rel) === null) continue;
        for (const h of grepLines(rel, /\b20\d{2}-\d{2}-\d{2}\b/)) items.push(h);
      }
      return {
        ok: items.length === 0,
        detail: items.length === 0 ? `${targets.length} 个规则文件均无日期` : `${items.length} 处日期残留`,
        items,
      };
    },
  },

  {
    id: 'tests-tracked',
    rule: 'R-07',
    title: '所有测试必须入库跟踪',
    severity: 'MUST',
    run() {
      if (!existsSync(path.join(ROOT, 'test'))) return { ok: true, detail: '无 test 目录' };
      const ignored = gitSafe(['check-ignore', 'test']).trim();
      if (ignored) return { ok: false, detail: `test/ 被忽略：${ignored}` };
      const tracked = gitSafe(['ls-files', 'test']).split('\n').filter(Boolean).length;
      const untracked = gitSafe(['ls-files', '--others', '--exclude-standard', 'test']).split('\n').filter(Boolean);
      return {
        ok: untracked.length === 0,
        detail: `已跟踪 ${tracked} 个；未跟踪 ${untracked.length} 个`,
        items: untracked.slice(0, 20).map((f) => ({ file: f, line: 0, text: '未入库' })),
      };
    },
  },

  {
    id: 'spec-tracked',
    rule: 'R-07',
    title: 'spec 必须入库，research/workspace 必须不入库',
    severity: 'MUST',
    run() {
      const items = [];
      const specIgnored = gitSafe(['check-ignore', '.trellis/spec']).trim();
      if (specIgnored) items.push({ file: '.trellis/spec', line: 0, text: `被忽略：${specIgnored}` });
      const specTracked = gitSafe(['ls-files', '.trellis/spec']).split('\n').filter(Boolean).length;
      if (specTracked === 0) items.push({ file: '.trellis/spec', line: 0, text: '零文件入库' });
      const specUntracked = gitSafe(['ls-files', '--others', '--exclude-standard', '.trellis/spec']).split('\n').filter(Boolean);
      for (const f of specUntracked.slice(0, 20)) items.push({ file: f, line: 0, text: 'spec 文件未入库' });
      const leaked = gitSafe(['ls-files', '.trellis/research', '.trellis/workspace', '.trellis/tasks']).split('\n').filter(Boolean);
      for (const f of leaked.slice(0, 20)) items.push({ file: f, line: 0, text: '不该入库的 trellis 目录被跟踪' });
      return {
        ok: items.length === 0,
        detail: `spec 已跟踪 ${specTracked} 个；越界 ${leaked.length} 个；未跟踪 ${specUntracked.length} 个`,
        items,
      };
    },
  },

  {
    id: 'login-state-copy',
    rule: 'R-39',
    title: '顶部徽标禁止登录态缺失（酒馆运行时一定有用户）',
    severity: 'MUST',
    run() {
      /* 铁律 39：顶部身份徽标必须显示用户名，不存在「未登录 / 游客 / 匿名态」；
         把「未登录」改写成近义词属于同一违规。范围只限徽标——Git/云盘凭据措辞另算，
         不得扩大化（用户裁定）。判据由 tooling/login-state-guard.mjs 承担。 */
      const script = path.join(ROOT, 'tooling', 'login-state-guard.mjs');
      if (!existsSync(script)) {
        return { ok: false, detail: '守卫脚本缺失：tooling/login-state-guard.mjs' };
      }
      let out = '';
      let code = 0;
      try {
        out = execFileSync(process.execPath, [script, '--json'], {
          cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        code = err.status === undefined ? 1 : err.status;
        out = (err.stdout || '') + (err.stderr || '');
      }
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* 输出不是 JSON，按失败处理 */ }
      if (!parsed) {
        return { ok: false, detail: `守卫无法解析输出（退出码 ${code}）`, items: [{ file: 'tooling/login-state-guard.mjs', line: 0, text: out.trim().slice(0, 300) }] };
      }
      const hits = Array.isArray(parsed.hits) ? parsed.hits : [];
      return {
        ok: hits.length === 0,
        detail: hits.length === 0 ? '无登录态语义绕过' : `${hits.length} 处违反铁律 39`,
        items: hits.slice(0, 20).map((h) => ({ file: h.file, line: h.line, text: `[${h.label}] ${h.text}` })),
      };
    },
  },

  {
    id: 'frontend-first',
    rule: 'R-20',
    title: '纯前端绝对优先：后端引用必有降级保护，不得进首屏 await 链，不得为唯一实现',
    severity: 'MUST',
    run() {
      /* 铁律 41 / R-20 / D-95：主路径必须纯前端闭环，后端（Authority SDK 及未来其它后端）
         只能是可选增强。四条判据：
           1) 扫描 src/** 与 index.js 的 window.STAuthority / authority-store 引用点；
           2) 每个引用点所在函数/文件须有降级保护（return null/false/undefined、catch、?.、
              或 isAuthorityAvailable 守卫）；
           3) index.js 顶层（模块根）await 链不得出现 authority 调用；
           4) 导出函数体不得「只有 authority 调用、无本地回退分支」。 */

      const files = [
        ...walk('src', (n) => /\.(js|mjs|cjs)$/.test(n)),
        'index.js',
      ].filter((rel) => {
        const text = readText(rel);
        return text !== null && !isBinary(text);
      });

      // 真正的后端引用：访问 SDK 全局，或在 import / import() 的模块说明符里指向 authority-store。
      // 日志标签（console.warn('[authority-store] …')）只是字符串，不算引用。
      const sdkUseRe = /window\s*\.\s*STAuthority/;
      const moduleSpecRe = /(?:from\s*|import\s*\()\s*['"][^'"]*authority-store[^'"]*['"]/;
      const isRef = (line) => sdkUseRe.test(line) || moduleSpecRe.test(line);

      // 降级保护标记：出现在引用所在函数体 / 整个文件即视为受保护。
      const protectionRes = [
        /\breturn\s+(?:null|false|undefined)\b/,
        /\bcatch\b/,
        /\?\./,
        /\bisAuthorityAvailable\b/,
      ];
      const hasProtection = (text) => protectionRes.some((re) => re.test(text));

      const stripLine = (raw) => raw
        .replace(/`(?:[^`\\]|\\.)*`/g, '``')
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/\/\/.*$/, '');

      // 每行记录「进入该行前」仍处于打开状态的 { 的起始行号栈。
      function snapshots(lines) {
        const stack = [];
        const snap = [];
        lines.forEach((raw, i) => {
          snap[i] = stack.slice();
          const code = stripLine(raw);
          for (const ch of code) {
            if (ch === '{') stack.push(i);
            else if (ch === '}') stack.pop();
          }
        });
        return snap;
      }

      const CONTROL = /^\s*(?:if|for|while|switch|catch|try|else|with)\b/;
      const isFuncLine = (txt) => (txt.includes('=>') || /\bfunction\b/.test(txt)) && !CONTROL.test(txt);

      function matchingClose(lines, startIdx) {
        let depth = 0;
        for (let i = startIdx; i < lines.length; i++) {
          const code = stripLine(lines[i]);
          for (const ch of code) {
            if (ch === '{') depth += 1;
            else if (ch === '}') {
              depth -= 1;
              if (depth === 0) return i;
            }
          }
        }
        return lines.length - 1;
      }

      /** 引用所在函数体文本；找不到函数边界时回退到整个文件（两种范围都被判据 2 允许）。 */
      function scopeText(lines, snap, idx) {
        const opens = snap[idx] || [];
        for (let j = opens.length - 1; j >= 0; j -= 1) {
          if (isFuncLine(lines[opens[j]])) {
            const end = matchingClose(lines, opens[j]);
            return lines.slice(opens[j], end + 1).join('\n');
          }
        }
        return lines.join('\n');
      }

      const items = [];
      let refCount = 0;
      let protectedCount = 0;

      // 判据 1 + 2：引用点计数与降级保护。
      for (const rel of files) {
        const lines = readText(rel).split(/\r?\n/);
        const snap = snapshots(lines);
        lines.forEach((raw, i) => {
          if (!isRef(raw)) return;
          refCount += 1;
          if (hasProtection(scopeText(lines, snap, i))) {
            protectedCount += 1;
          } else {
            items.push({ file: rel, line: i + 1, text: `后端引用缺少降级保护：${raw.trim().slice(0, 120)}` });
          }
        });
      }

      // 判据 3：index.js 顶层 await 链不得出现 authority 调用。
      if (existsSync(path.join(ROOT, 'index.js'))) {
        const lines = readText('index.js').split(/\r?\n/);
        const snap = snapshots(lines);
        lines.forEach((raw, i) => {
          if (!isRef(raw) || !/\bawait\b/.test(raw)) return;
          if ((snap[i] || []).length <= 1) {
            items.push({ file: 'index.js', line: i + 1, text: `首屏顶层 await 链出现后端调用：${raw.trim().slice(0, 120)}` });
          }
        });
      }

      // 判据 4：导出函数不得「只有 authority 调用、无本地回退分支」。
      const exportedFuncRe = /export\s+(?:async\s+)?function\s+[A-Za-z_$][\w$]*/;
      const authorityCallRe = /getAuthorityClient\s*\(|client\s*\.\s*storage\s*\./;
      const localFallbackRe = /\breturn\s+(?:null|false|undefined)\b|memoryAdapter|saveFile|createObjectURL|\bopfs\b|indexedDB|\bcatch\b|\bgetFile\b/;
      for (const rel of files) {
        const lines = readText(rel).split(/\r?\n/);
        const snap = snapshots(lines);
        lines.forEach((raw, i) => {
          if (!exportedFuncRe.test(raw)) return;
          const body = scopeText(lines, snap, i);
          if (authorityCallRe.test(body) && !localFallbackRe.test(body)) {
            items.push({ file: rel, line: i + 1, text: '导出函数只有 authority 调用、无本地回退分支' });
          }
        });
      }

      const missing = refCount - protectedCount;
      return {
        ok: items.length === 0,
        detail: `扫描 ${refCount} 个引用点，${protectedCount} 个有降级保护，${missing} 个缺失；首屏顶层 await / 唯一实现违规已并入 items`,
        items,
      };
    },
  },
  {
    id: 'feature-tutorial-doc-sync',
    rule: 'R-11',
    title: '功能面板、交互式教程与中英文档同源校验',
    run() {
      const items = [];
      const tpl = readText('src/ui/workbench-template.js');
      const view = readText('src/ui/workbench-view.js');
      const featuresJson = JSON.parse(readText('src/shared/kb/features.json'));
      const byId = new Map((featuresJson.features || []).map((f) => [f.id, f]));
      const panelIds = [...tpl.matchAll(/data-feature-id="([^"]+)"/g)].map((m) => m[1]);
      for (const fid of panelIds) {
        const feat = byId.get(fid);
        if (!feat) {
          items.push({ file: 'src/ui/workbench-template.js', line: 1, text: `data-feature-id="${fid}" 未在 src/shared/kb/features.json 登记` });
          continue;
        }
        if (feat.uiAnchor) {
          const anchorId = String(feat.uiAnchor).replace(/^#/, '');
          if (!tpl.includes(`id="${anchorId}"`)) {
            items.push({ file: 'src/shared/kb/features.json', line: 1, text: `${fid} 的 uiAnchor=${feat.uiAnchor} 在 workbench-template.js 中不存在` });
          }
        }
        if (feat.tutorialStepSel && !view.includes(feat.tutorialStepSel)) {
          items.push({ file: 'src/ui/workbench-view.js', line: 1, text: `${fid} 缺少对应交互教程步骤 ${feat.tutorialStepSel}` });
        }
        if (feat.docSlug) {
          for (const docRel of [`docs/public/${feat.docSlug}.md`, `docs/public/${feat.docSlug}.en.md`]) {
            if (!existsSync(path.join(ROOT, docRel))) {
              items.push({ file: docRel, line: 1, text: `${fid} 关联文档缺失: ${docRel}` });
            }
          }
        }
      }
      return {
        ok: items.length === 0,
        detail: `已校验 ${panelIds.length} 个带 data-feature-id 的功能面板与教程/中英文档同步`,
        items,
      };
    },
  },
  {
    id: 'upstream-taxonomy-sync',
    rule: 'R-11',
    title: '上游资产分类声明式真源同步与反错配门禁',
    run() {
      const items = [];
      const tax = JSON.parse(readText('src/shared/upstream-taxonomy.json'));
      const catSrc = readText('src/core/categories.js');
      const chartSrc = readText('src/core/chart-model.js');
      const chk = execFileSync('node', ['tooling/sync-upstream-taxonomy.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (!chk.includes('in sync')) {
        items.push({ file: 'src/core/categories.js', line: 1, text: 'UPSTREAM_TAXONOMY 与 upstream-taxonomy.json 不同步' });
      }
      if (/base\s*===\s*'secrets\.json'/.test(chartSrc)) {
        items.push({ file: 'src/core/chart-model.js', line: 1, text: '严禁在 isPrivateConfigPath 中将 secrets.json 归入宿主私有配置' });
      }
      if (/settings\s*:\s*'presets'/.test(chartSrc)) {
        items.push({ file: 'src/core/chart-model.js', line: 1, text: '严禁将 settings 与 presets 合并为同一分组' });
      }
      if (/secrets\s*:\s*'private'/.test(chartSrc)) {
        items.push({ file: 'src/core/chart-model.js', line: 1, text: '严禁将 secrets 归入 private 分组' });
      }
      if (!catSrc.includes('UPSTREAM_TAXONOMY')) {
        items.push({ file: 'src/core/categories.js', line: 1, text: 'categories.js 未消费 UPSTREAM_TAXONOMY' });
      }
      const dirCount = Object.keys(tax.upstreamDirectories || {}).length;
      return {
        ok: items.length === 0,
        detail: `声明式上游目录 ${dirCount} 项同步一致，secrets/settings/presets 独立分组反错配门禁通过`,
        items,
      };
    },
  },
];
