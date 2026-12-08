import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 核心层静态循环依赖守卫。
 *
 * 背景（2026-12-05 首次发现、2026-12-06 复核）：`src/core/` 曾同时存在三条环，
 * 全部经过 `inspect.js → plan-preview.js` 这一条边：
 *
 *   inspect → plan-preview
 *   transform → inspect → plan-preview
 *   inspect → plan-preview → entry-planner → inspect
 *
 * 环在 ESM 下的表现极其隐蔽：模块初始化阶段拿到的绑定是 `undefined`，
 * 只有在**真正读取**时才炸（实测 `TypeError: Cannot read properties of
 * undefined (reading 'LOREBOOKS')`），而且是否触发取决于入口加载顺序——
 * 「本地绿、宿主红」「重载一次就好了」这类不可复现故障都由此而来。
 *
 * 本测试用 DFS 静态扫描 `src/core/**` 的**静态** import / export-from 边，
 * 一旦出现任何环即失败，并打印完整环路径。约束与配套设计：
 * - 只扫描静态边：`await import()` 属运行时懒加载，不在守卫范围内（本仓也不用）；
 * - `src/core/categories.js` 必须是**零依赖安全区**（环外抽出的纯数据 / 纯函数），
 *   单独断言，防止有人再往里加 import 把环带回来；
 * - `inspect.js` 不得再静态导入 `plan-preview.js`（本次切断的关键边），
 *   单独断言，让回归原因一眼可见而非淹没在通用环报告里。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CORE_DIR = path.join(REPO_ROOT, 'src', 'core');

/** 递归收集 `src/core` 下全部 .js 文件（绝对路径）。 */
function collectCoreFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectCoreFiles(full));
    } else if (name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 抽取一个模块的**静态**依赖（同目录相对路径，且必须存在于 src/core 内）。
 *
 * 覆盖三种写法：
 * - `import ... from '...'`
 * - `export ... from '...'`
 * - `import '...'`（纯副作用导入）
 *
 * 刻意**不**覆盖 `await import(...)`：那是运行时懒加载，不构成初始化期环。
 */
function staticDepsOf(filePath, coreFileSet) {
  const source = readFileSync(filePath, 'utf8');
  const deps = new Set();

  // 多行 import/export ... from '...'（`[^;]*?` 足以跨行，且不会跨过语句末分号）
  const fromRe = /(?:^|[\r\n])\s*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/g;
  // 纯副作用导入：`import './x.js'`
  const bareRe = /(?:^|[\r\n])\s*import\s*['"]([^'"]+)['"]/g;

  for (const re of [fromRe, bareRe]) {
    let match;
    // eslint-disable-next-line no-cond-assign
    while ((match = re.exec(source)) !== null) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue; // 只关心项目内相对路径
      const resolved = path.resolve(path.dirname(filePath), spec);
      if (coreFileSet.has(resolved)) deps.add(resolved);
    }
  }
  return deps;
}

/** 建图：绝对路径 → 依赖绝对路径集合。 */
function buildGraph(files) {
  const coreFileSet = new Set(files);
  const graph = new Map();
  for (const file of files) graph.set(file, staticDepsOf(file, coreFileSet));
  return graph;
}

/** 相对仓库根的短名，便于阅读。 */
const shortName = (abs) => path.relative(REPO_ROOT, abs).replace(/\\/g, '/');

/** DFS 找全部环（每个环以自身起点闭合，便于断言与阅读）。 */
function findCycles(graph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  const cycles = [];

  function visit(node) {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const state = color.get(next) ?? WHITE;
      if (state === WHITE) {
        visit(next);
      } else if (state === GRAY) {
        const start = stack.indexOf(next);
        cycles.push(stack.slice(start).concat(next));
      }
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) visit(node);
  }
  return cycles;
}

const CORE_FILES = collectCoreFiles(CORE_DIR);
const GRAPH = buildGraph(CORE_FILES);
const CYCLES = findCycles(GRAPH);

describe('src/core 静态循环依赖守卫', () => {
  it('扫描器本身有效：至少发现 core 文件且图为非空', () => {
    // 防止「扫描器写错导致零文件、零边、永远绿」这种假守卫。
    expect(CORE_FILES.length).toBeGreaterThan(50);
    expect(GRAPH.size).toBe(CORE_FILES.length);
    const edgeCount = [...GRAPH.values()].reduce((sum, set) => sum + set.size, 0);
    expect(edgeCount).toBeGreaterThan(50);
  });

  it('不存在任何静态循环依赖', () => {
    const report = CYCLES
      .map((cycle) => cycle.map(shortName).join(' -> '))
      .sort();
    expect(report).toEqual([]);
  });
});

describe('环外安全区 categories.js', () => {
  const categoriesFile = path.join(CORE_DIR, 'categories.js');

  it('文件存在且被 core 收录', () => {
    expect(CORE_FILES).toContain(categoriesFile);
  });

  it('零项目内依赖（这是它能作为环外安全区的唯一前提）', () => {
    // 它一旦 import 任何项目内模块，"纯数据 / 纯函数安全区" 的定位即失效，
    // 环会以它为跳板重新长回去。
    expect([...GRAPH.get(categoriesFile)]).toEqual([]);
  });

  it('源码里不含任何相对路径 import / export-from', () => {
    const source = readFileSync(categoriesFile, 'utf8');
    expect(/(?:^|[\r\n])\s*(?:import|export)\b[^;]*?\bfrom\s*['"]\./m.test(source)).toBe(false);
    expect(/(?:^|[\r\n])\s*import\s*['"]\./m.test(source)).toBe(false);
  });
});

describe('inspect.js 不得再依赖 plan-preview.js（本次切断的关键边）', () => {
  const inspectFile = path.join(CORE_DIR, 'inspect.js');
  const planPreviewFile = path.join(CORE_DIR, 'plan-preview.js');

  it('inspect 的静态依赖里没有 plan-preview', () => {
    expect([...GRAPH.get(inspectFile)].map(shortName)).not.toContain('src/core/plan-preview.js');
  });

  it('源码中不存在指向 plan-preview 的静态 import / export-from', () => {
    const source = readFileSync(inspectFile, 'utf8');
    const staticEdge = /(?:^|[\r\n])\s*(?:import|export)\b[^;]*?\bfrom\s*['"][^'"]*plan-preview[^'"]*['"]/m;
    expect(staticEdge.test(source)).toBe(false);
  });

  it('plan-preview 与 entry-planner 之间的既有依赖仍在（不是靠删功能断环）', () => {
    // 断环的正确姿势是「把纯数据/纯函数下沉到 categories.js + 调用方注入规划器」，
    // 不是把 plan-preview ← entry-planner 的业务依赖删掉。
    const planPreview = path.join(CORE_DIR, 'plan-preview.js');
    const planDeps = [...GRAPH.get(planPreview)].map(shortName);
    expect(planDeps).toContain('src/core/entry-planner.js');
    // plan-preview 仍在向 inspect 取类目判据（inspect 再把 categories.js 再导出），
    // 这条边本身无害：环已经被 categories.js + 注入式 E 层切断。
    expect(planDeps).toContain('src/core/inspect.js');
  });

  it('entry-planner 只依赖 categories.js，不再依赖 inspect.js', () => {
    // 这是环的另一半：只要 entry-planner 还静态导入 inspect，配合
    // plan-preview → entry-planner 就会重新成环。
    const entryPlanner = path.join(CORE_DIR, 'entry-planner.js');
    const deps = [...GRAPH.get(entryPlanner)].map(shortName);
    expect(deps).toContain('src/core/categories.js');
    expect(deps).not.toContain('src/core/inspect.js');
  });
});
