import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeOf } from '../src/i18n/index.js';

/**
 * 防回归静态断言（2026-12-08 主人明令：同构复用、降低维护难度）。
 *
 * 为什么用静态断言而不是只靠人工复查：本轮清掉的重复实现（`sha256Hex` /
 * `formatBytes` / `safeJson` / `withTimeout` / 宿主名表）此前是**逐步长出来的**，
 * 每加一个面板就顺手复制一份。没有机器门禁，下一次仍会复制。
 * 这里对 `src/core/**` 与 `src/app/**` 做**定义处计数**：同一能力的定义点
 * 只允许出现在唯一真源模块里，其它文件只能 import / 重导出。
 *
 * 断言粒度说明：只统计「函数/常量**定义**」，不统计调用与重导出，
 * 因此 `export { formatBytes } from './format-model.js'` 不会被误判。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 递归收集指定目录下的 .js 文件（跳过 node_modules 与生成产物）。 */
function collectSources(relDir) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'vendor') continue;
      const full = path.join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (name.endsWith('.js')) out.push(full);
    }
  };
  const base = path.join(ROOT, relDir);
  if (statSync(base).isDirectory()) walk(base);
  return out;
}

const CORE_AND_APP = [...collectSources('src/core'), ...collectSources('src/app')]
  .map((full) => ({ full, rel: path.relative(ROOT, full).replace(/\\/g, '/') }));

/**
 * 判断某函数体是否**真的实现了该能力**（而不是委托给共享实现）。
 *
 * 判据改用「能力指纹」而不是语法复杂度推断：
 * 每种能力都有一个只有**真实实现**才会出现的指纹（例如体积格式化必然做除法取单位、
 * 摘要必然调用 digest、JSON 解析必然调用 JSON.parse）。委托别名只有一个调用、
 * 没有这些指纹，因此不会被误判；反之任何重新长出来的第二份实现都必然带指纹。
 */
const CAPABILITY_FINGERPRINTS = Object.freeze({
  sha256Hex: /digest\s*\(|sha256Fallback|0x428a2f98/i,
  toHex: /toString\s*\(\s*16\s*\)|padStart/i,
  formatBytes: /1024|Math\.log|UNITS|toFixed/i,
  formatSize: /1024|Math\.log|UNITS|toFixed/i,
  formatSizeOrUnknown: /1024|Math\.log|UNITS|toFixed/i,
  fmtMB: /1024|toFixed/i,
  toMb: /1024|toFixed/i,
  formatDuration: /Math\.floor|%\s*60|toFixed/i,
  formatRate: /toFixed|Math\.log|1024|formatBytes/i,
  parseJsonSafe: /JSON\.parse/i,
  safeJson: /JSON\.parse/i,
  parseJson: /JSON\.parse/i,
  withTimeout: /setTimeout|AbortController|Promise\.race/i,
  withTimeoutValue: /setTimeout|AbortController|Promise\.race/i,
  fetchWithTimeout: /setTimeout|AbortController|Promise\.race/i,
  formatTimestamp: /padStart|getFullYear/i,
  HOST_LABELS: /SillyTavern|Luker|TauriTavern|PureTavern/i,
  HOST_LABEL: /SillyTavern|Luker|TauriTavern|PureTavern/i,
});

/** 提取所有函数体（花括号配平），含常量箭头函数的赋值右侧。 */
function functionBodiesOf(source, name) {
  const bodies = [];
  const headRe = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`, 'g');
  let m;
  while ((m = headRe.exec(source)) !== null) {
    const open = source.indexOf('{', m.index);
    if (open < 0) continue;
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end > open) bodies.push(source.slice(open + 1, end));
  }
  // 常量箭头函数 / 函数表达式：取到分号为止（单语句）。
  const constRe = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([^;]*);`, 'g');
  while ((m = constRe.exec(source)) !== null) bodies.push(m[1]);
  return bodies;
}

/** 真正持有实现的定义（带能力指纹的才算）。 */
function definitionsOf(source, name) {
  const fingerprint = CAPABILITY_FINGERPRINTS[name];
  return functionBodiesOf(source, name)
    .filter((body) => (fingerprint ? fingerprint.test(body) : true));
}

/**
 * 函数体是否只是「转发给共享实现」。
 *
 * 判据刻意保守（宁可漏判也不误伤别人的真实实现）：
 * 去掉注释与空行后，函数体必须是**单一表达式转发**——
 * 允许 `return`、`await`、函数调用、属性/可选链、三元以外的解构都不允许；
 * 一旦出现分支、循环、比较、算术或 fallback（`||` / `??`）就视为真实实现。
 */
function isPureDelegate(body) {
  const code = String(body || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*'))
    .join(' ');
  if (!code) return true;
  // 去掉纯语法噪声后再判定，避免 `?.` / `=>` 被当成运算符。
  const normalized = code
    .replace(/\?\./g, '.')
    .replace(/=>/g, ' ')
    .replace(/===/g, '=')
    .replace(/!==/g, '=')
    .replace(/==/g, '=')
    .replace(/>=/g, '=')
    .replace(/<=/g, '=')
    .replace(/[{};]/g, ' ')
    .trim();
  const forbidden = /[+\-*/%!<>]|\bif\b|\bfor\b|\bwhile\b|\bswitch\b|\breturn\s+\S+\s*\?|\|\||&&/;
  if (forbidden.test(normalized)) return false;
  return /\w+\s*\(/.test(normalized);
}

/** 某能力允许出现的定义文件（唯一真源）。 */
function assertSingleDefinition(name, allowedRel, { allow = [] } = {}) {
  const offenders = [];
  for (const { full, rel } of CORE_AND_APP) {
    const source = readFileSync(full, 'utf8');
    const hits = definitionsOf(source, name);
    if (!hits.length) continue;
    if (!allowedRel.includes(rel) && !allow.includes(rel)) {
      offenders.push(`${rel}（${hits.length} 处）`);
    }
  }
  expect(offenders, `${name} 只允许定义在 ${allowedRel.join(' / ') || '（禁止任何定义）'}，以下文件存在真实重复实现`).toEqual([]);
}

describe('去重防回归 · core/app 层唯一真源', () => {
  it('sha256Hex / toHex 只在 codec-utils.js 定义', () => {
    /* 例外（不是重复实现，是不同的能力边界）：
       - `s3-client`：SigV4 必须使用**调用方注入的 WebCrypto**（单测桩/宿主注入），
         注入不可用时才回落共享实现；
       - `transfer-runner`：保留 `crypto` 注入参数供既有单测，未注入时走共享实现。
       两者都是「适配层 + 共享实现兜底」，不含第二份摘要算法。 */
    assertSingleDefinition('sha256Hex', ['src/core/codec-utils.js'], {
      allow: ['src/core/s3-client.js', 'src/app/transfer-runner.js'],
    });
    assertSingleDefinition('toHex', ['src/core/codec-utils.js']);
  });

  it('体积格式化只在 format-model.js 定义（formatBytes/formatSize/fmtMB/toMb/formatDuration/formatRate）', () => {
    const allowed = ['src/core/format-model.js'];
    for (const name of ['formatBytes', 'formatSize', 'formatSizeOrUnknown', 'fmtMB', 'toMb', 'formatRate']) {
      assertSingleDefinition(name, allowed);
    }
    /* `stage-timings.formatDuration` 刻意不同：分段计时读数需要 `812ms` / `1.23s`
       这种可对比精度，与用户时长文案 `1分23秒` 语义不同，已在源文件标注差异。 */
    assertSingleDefinition('formatDuration', allowed, { allow: ['src/core/stage-timings.js'] });
  });

  it('JSON 容错解析只在 codec-utils.js 定义（parseJsonSafe）', () => {
    assertSingleDefinition('parseJsonSafe', ['src/core/codec-utils.js']);
    // 旧别名不得再各自实现
    assertSingleDefinition('safeJson', []);
    assertSingleDefinition('parseJson', []);
  });

  it('withTimeout 只在 async-utils.js 定义', () => {
    assertSingleDefinition('withTimeout', ['src/core/async-utils.js']);
    assertSingleDefinition('withTimeoutValue', ['src/core/async-utils.js']);
    assertSingleDefinition('fetchWithTimeout', ['src/core/async-utils.js']);
  });

  it('宿主显示名表只在 host-capabilities.js 定义', () => {
    assertSingleDefinition('HOST_LABELS', ['src/core/host-capabilities.js']);
    assertSingleDefinition('HOST_LABEL', []);
  });

  it('时间戳格式化只在 logger.js 定义', () => {
    assertSingleDefinition('formatTimestamp', ['src/core/logger.js']);
  });

  it('体积测量模型与格式化模型职责分离（size-model 不定义 formatBytes）', () => {
    const source = readFileSync(path.join(ROOT, 'src/core/size-model.js'), 'utf8');
    expect(definitionsOf(source, 'formatBytes')).toEqual([]);
    expect(definitionsOf(source, 'formatSize')).toEqual([]);
    // 但必须保留测量职责
    expect(source).toContain('export function estimateSize');
  });
});

describe('去重防回归 · 调用方不得再写裸体积换算常量', () => {
  it('core/app 层体积格式化不再出现 1073741824 这类裸常量', () => {
    const offenders = [];
    for (const { full, rel } of CORE_AND_APP) {
      const source = readFileSync(full, 'utf8');
      source.split('\n').forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
        if (/1073741824/.test(line)) offenders.push(`${rel}:${idx + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

/* ================================================================== *
 * 同职责控件唯一性（2026-12-08 主人明令 + matrix-testing-protocol.md）
 * ================================================================== *
 *
 * 为什么会重复长出控件：每轮改面板都顺手再摆一个按钮，谁也没删旧的。
 * 结果是同一功能两个入口、两套事件绑定、两处 i18n 键，改一处必然漏另一处
 * （本轮实测：日志页脚与工具栏各有一个「导出脱敏日志」，模板里 2 个 log-export*）。
 * 这里做**定义处计数**，不靠人工复查。
 */

const UI_SOURCES = [...collectSources('src/ui'), path.join(ROOT, 'index.js')]
  .map((full) => ({ full, rel: path.relative(ROOT, full).replace(/\\/g, '/') }));

describe('同职责控件唯一性 · 日志导出与文档目录', () => {
  it('#view-log 内只允许一个 log-export* 按钮', () => {
    const template = readFileSync(path.join(ROOT, 'src/ui/workbench-template.js'), 'utf8');
    /* 先切出 #view-log 这一段：日志面板之外若还有同名按钮属于另一种缺陷，另行断言。 */
    const start = template.indexOf('id="view-log"');
    expect(start, '模板必须保留 #view-log 日志面板').toBeGreaterThan(-1);
    const nextSection = template.indexOf('<section class="panel view-card"', start + 10);
    const slice = nextSection > start ? template.slice(start, nextSection) : template.slice(start);

    const exportBtnIds = [...slice.matchAll(/\bid="(log-export[\w-]*)"/g)].map((m) => m[1]);
    expect(exportBtnIds, '#view-log 内出现了第二个 log-export* 按钮：同一功能两个入口必然漏改一处').toEqual(['log-export']);

    /* 全模板范围同样只允许一个，防止有人把第二个按钮摆到面板外再过守卫。 */
    const allExportIds = [...template.matchAll(/\bid="(log-export[\w-]*)"/g)].map((m) => m[1]);
    expect(allExportIds).toEqual(['log-export']);
  });

  it('日志导出按钮的点击绑定也只允许一处', () => {
    const offenders = [];
    for (const { full, rel } of UI_SOURCES) {
      const source = readFileSync(full, 'utf8');
      const hits = [...source.matchAll(/getElementById\(\s*['"]log-export[\w-]*['"]\s*\)/g)].length;
      if (hits > 1) offenders.push(`${rel}（${hits} 处）`);
    }
    expect(offenders, '同一个 log-export 按钮被多个模块重复绑定').toEqual([]);
  });

  it('docs 布局里禁止第二套 #doc-toc 生成逻辑', () => {
    const layout = readFileSync(path.join(ROOT, 'docs/public/_layouts/default.html'), 'utf8');
    /* 布局只允许保留空容器 <nav id="doc-toc">；目录生成必须唯一收归 docs/public/docs.js。
       判据：布局内不得出现读取该容器再追加/替换子节点的代码。 */
    const readsToc = /getElementById\(\s*['"]doc-toc['"]\s*\)|querySelector\(\s*['"]#doc-toc['"]\s*\)/.test(layout);
    const mutatesToc = /toc\s*\.\s*(?:appendChild|append|replaceChildren|innerHTML\s*=)/.test(layout);
    expect(
      { readsToc, mutatesToc },
      'docs/public/_layouts/default.html 内又长出了第二套 #doc-toc 生成逻辑（目录会整份重复一遍）',
    ).toEqual({ readsToc: false, mutatesToc: false });
  });
});

/* ================================================================== *
 * 教程动作名称 100% 映射（2026-12-08 主人明令）
 * ================================================================== *
 *
 * 历史缺陷：24/27 个动作没有专属名称，全部回退成 `tutorial.modeBannerShort`
 * （「教程演示模式」），于是同一条提示里同一个词出现 2~3 次，用户读不出「演练了什么」。
 * 判据：每个策略动作 → 独立 labelKey → 双语词典都有值，且不得等于通用横幅短名。
 */
describe('教程动作名称 100% 映射 · 零通用横幅兜底', () => {
  it('TUTORIAL_GUARD_POLICY 每个动作都有专属双语标签', async () => {
    const { TUTORIAL_GUARD_POLICY, tutorialPolicyFor } = await import('../src/ui/tutorial-guard.js');
    const zh = localeOf('zh-CN');
    const en = localeOf('en-US');
    const bannerKeys = new Set(['tutorial.modeBannerShort', 'tutorial.modeBanner']);
    const actions = Object.keys(TUTORIAL_GUARD_POLICY);
    expect(actions.length).toBeGreaterThan(20);

    const missingZh = [];
    const missingEn = [];
    const generic = [];
    const duplicateLabels = new Map();
    for (const action of actions) {
      const { labelKey } = tutorialPolicyFor(action);
      expect(typeof labelKey, `${action} 必须给出 labelKey`).toBe('string');
      if (bannerKeys.has(labelKey)) generic.push(`${action} -> ${labelKey}`);
      if (typeof zh[labelKey] !== 'string') missingZh.push(`${action} -> ${labelKey}`);
      if (typeof en[labelKey] !== 'string') missingEn.push(`${action} -> ${labelKey}`);
      const seen = duplicateLabels.get(labelKey) || [];
      seen.push(action);
      duplicateLabels.set(labelKey, seen);
    }
    expect(missingZh, 'zh-CN 缺少动作专属标签').toEqual([]);
    expect(missingEn, 'en-US 缺少动作专属标签').toEqual([]);
    expect(generic, '动作标签回退到了通用横幅短名').toEqual([]);

    /* 一个 labelKey 被多个动作共享 ≈ 又一个「说不清演练了什么」的来源。 */
    const shared = [...duplicateLabels.entries()].filter(([, list]) => list.length > 1);
    expect(shared, '多个动作共用同一标签键').toEqual([]);
  });

  it('教程提示级别不含 error（禁止套用故障红框）', async () => {
    const { tutorialGuardNotice } = await import('../src/ui/tutorial-guard.js');
    const notice = tutorialGuardNotice({ action: 'fetch', t: (k) => k });
    expect(notice.level).not.toBe('error');
    expect(notice.msg).toBeTruthy();
    expect(notice.hint).toBeTruthy();
  });
});

/* ================================================================== *
 * 教程浮层显隐判据唯一（2026-12-08 红队实测 · 同一错误写法的第二份副本）
 * ================================================================== *
 *
 * `#st-pt-tutorial-overlay` 只有 class + id，**从来没有 hidden 属性**。
 * `HTMLElement.hidden` 是反射布尔属性：属性缺失时读取得到 `false`，
 * 于是 `!overlay.hidden` 恒等于 `true`。写成那样会让外层守卫永远认为
 * 「还有上层开着」：插件全屏模态的 Esc 分支永远提前 return，模态再也关不掉。
 * 该错误在 `workbench-view.js` 与 `index.js` 各出现一次（后者是漏扫的副本），
 * 因此这里做全仓静态断言，禁止第三次长出来。
 */
describe('教程浮层显隐判据唯一 · 禁止依赖 hidden 属性', () => {
  const JUDGED_FILES = [...UI_SOURCES.map((s) => s.rel)];

  it('生产源码不得用 `!<var>.hidden` 判断教程浮层是否打开', () => {
    const offenders = [];
    for (const rel of JUDGED_FILES) {
      const source = readFileSync(path.join(ROOT, rel), 'utf8');
      /* 先按块注释/行注释切行：注释里必须能写清这条教训（`!tutorial.hidden` 恒为 true），
         但那不是在判断显隐，不能被自己误判。 */
      let inBlock = false;
      source.split('\n').forEach((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (inBlock) {
          if (trimmed.includes('*/')) inBlock = false;
          return;
        }
        if (trimmed.startsWith('/*')) {
          if (!trimmed.includes('*/')) inBlock = true;
          return;
        }
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
        const code = trimmed.includes('//') ? trimmed.slice(0, trimmed.indexOf('//')) : trimmed;
        if (/!\s*(?:tutorial|overlay|overlayEl)\w*\.hidden\b/.test(code)
          || /(?:tutorial|overlay\w*)\s*&&\s*!\s*\w*[Tt]utorial\w*\.hidden\b/.test(code)) {
          offenders.push(`${rel}:${idx + 1}  ${code.slice(0, 110)}`);
        }
      });
    }
    expect(offenders, '教程浮层显隐必须用 classList.contains("open")，不能依赖 hidden 属性').toEqual([]);
  });

  it('模板里教程浮层与 toast 都是 .open / .show 类驱动，不带 hidden 初始属性', () => {
    const template = readFileSync(path.join(ROOT, 'src/ui/workbench-template.js'), 'utf8');
    const overlayTag = template.slice(template.indexOf('id="st-pt-tutorial-overlay"') - 80, template.indexOf('id="st-pt-tutorial-overlay"') + 80);
    expect(overlayTag).not.toContain('hidden');
    expect(template).toContain('id="st-pt-tutorial-overlay"');
  });
});

/* ================================================================== *
 * 占用条唯一真源（2026-12-08 主人明令）
 * ================================================================== *
 *
 * 三处占用条（#quota-head / #si-bar / .vol-chart）此前各写一套渲染，
 * 最小宽度兜底、剩余空间段、告警配色各自漂移。模型唯一真源是
 * `src/core/chart-model.js` 的 `buildUsageBarModel()`；UI 侧必须消费它。
 */
describe('占用条唯一真源 · buildUsageBarModel', () => {
  it('core 只允许 chart-model.js 定义 buildUsageBarModel', () => {
    const offenders = [];
    const allSources = [...collectSources('src/core'), ...collectSources('src/ui'), path.join(ROOT, 'src', 'core', 'chart-model.js')];
    for (const full of new Set(allSources)) {
      const source = readFileSync(full, 'utf8');
      const defs = [...source.matchAll(/\b(?:export\s+)?function\s+buildUsageBarModel\s*\(/g)].length
        + [...source.matchAll(/\b(?:export\s+)?const\s+buildUsageBarModel\s*=/g)].length;
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (defs > 0 && rel !== 'src/core/chart-model.js') offenders.push(`${rel}（${defs} 处）`);
    }
    expect(offenders, 'buildUsageBarModel 出现了第二份实现').toEqual([]);
  });

  it('UI 侧至少有一个模块真实消费 buildUsageBarModel', () => {
    const consumers = UI_SOURCES
      .filter(({ full }) => /buildUsageBarModel/.test(readFileSync(full, 'utf8')))
      .map(({ rel }) => rel);
    expect(
      consumers.length,
      'src/ui/** 与 index.js 没有任何模块消费 buildUsageBarModel()：三处占用条又各自手写渲染了',
    ).toBeGreaterThan(0);
  });
});
