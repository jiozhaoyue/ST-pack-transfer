import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
