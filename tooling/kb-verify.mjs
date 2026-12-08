#!/usr/bin/env node
/**
 * kb-verify —— KB 真源与代码 / 产物 / 消费方的一致性门禁。
 *
 * 为什么需要它：`src/shared/kb/*.json` 是**唯一真源**，但真源只有被证明
 * 「与代码常量逐项相等」「与生成产物字节一致」「每个 help 主题都有入口」
 * 才配叫真源，否则就是第二套手写事实（G-25 反例）。
 *
 * 检查项（任一失败 exit 1）：
 *   A 形状：四份 JSON 满足 src/shared/kb/schema.json 的必填字段与类型；id 唯一。
 *   B 宿主矩阵：hosts.json 与 src/core/host-capabilities.js 的 HOST_MATRIX 逐字段相等。
 *   C 阈值：limits.json 与代码常量逐项相等（分卷 / 内联 / 校验 / 演示读数）。
 *   D 错误码：errors.json 码集合与 DIAG_CODES 完全一致（不多不少）。
 *   E 产物：locale 的 KB 区块、generated.js、i18n/*.json 与真源一致（只读比对）。
 *   F 双语：每个条目的 zh / en 都非空，且两份 locale 的 kb.* key 集合相同。
 *   G 可达性：帮助面板的每个 topic 至少有 1 个 `data-help` 入口（消灭死主题）。
 *   H 隔离：visibility=public 的条目必须有 docSlug 且不含内部规则编号（docs 站公开）。
 *
 * 用法：node tooling/kb-verify.mjs
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildArtifacts } from './kb-codegen.mjs';
import { HOST_MATRIX, RESTORE_GRANULARITY, BACKUP_SELECTION } from '../src/core/host-capabilities.js';
import { DIAG_CODES, ERROR_GUIDANCE } from '../src/core/task-diagnostics.js';
import { SPLIT_MIN, SPLIT_MAX } from '../src/core/chart-model.js';
import { INLINE_BYTES_MAX } from '../src/app/transfer-runner.js';
import { DIGEST_MAX_BYTES } from '../src/core/lan-transfer.js';
import zhCN from '../src/i18n/locales/zh-CN.js';
import enUS from '../src/i18n/locales/en-US.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KB_DIR = path.join(ROOT, 'src/shared/kb');
const TEMPLATE = path.join(ROOT, 'src/ui/workbench-template.js');
const VIEW = path.join(ROOT, 'src/ui/workbench-view.js');

/** @type {string[]} */
const failures = [];
/** @type {string[]} */
const notes = [];

/** @param {string} message */
function fail(message) {
  failures.push(message);
}

/** @param {string} name */
function readJson(name) {
  const file = path.join(KB_DIR, name);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`A 形状：${name} 读取 / 解析失败 —— ${err.message}`);
    return null;
  }
}

/* ── A 形状 ── */

const REQUIRED_LOCALIZED = ['zh', 'en'];
const REQUIRED_FEATURE = ['id', 'topic', 'visibility', 'docSlug', 'title', 'summary', 'points'];
const REQUIRED_POINT = ['id', 'zh', 'en'];
const REQUIRED_HOST = [
  'id', 'platform', 'label', 'bulkRestore', 'itemRestore', 'granularity',
  'backupSelection', 'accountWindow', 'storagePage', 'serverTransfer',
  'userFiles', 'storageEngines', 'nativeExportTrigger', 'nativeBusyProbe',
  'excludedCategories', 'notes',
];

/** @param {unknown} value @param {string} where */
function checkLocalized(value, where) {
  if (!value || typeof value !== 'object') {
    fail(`A 形状：${where} 必须是 {zh,en} 对象`);
    return;
  }
  for (const lang of REQUIRED_LOCALIZED) {
    const text = value[lang];
    if (typeof text !== 'string' || !text.trim()) {
      fail(`A 形状：${where}.${lang} 必须是非空字符串`);
    }
  }
}

const features = readJson('features.json');
const hosts = readJson('hosts.json');
const errors = readJson('errors.json');
const limits = readJson('limits.json');
const channels = readJson('channels.json');
const schema = readJson('schema.json');

if (schema) {
  // schema 自身必须是可解析 JSON，且声明了五份文档名（防止 schema 与实现脱节）。
  for (const key of ['hosts', 'features', 'errors', 'limits', 'channels']) {
    if (!schema[key]) fail(`A 形状：schema.json 缺少 "${key}" 段落`);
  }
}

if (features) {
  const seen = new Set();
  for (const feature of features.features || []) {
    const missing = REQUIRED_FEATURE.filter((key) => feature[key] === undefined);
    if (missing.length) {
      fail(`A 形状：feature "${feature.id || '?'}" 缺少字段 ${missing.join(',')}`);
    }
    if (seen.has(feature.id)) fail(`A 形状：feature id 重复 —— ${feature.id}`);
    seen.add(feature.id);
    if (!['public', 'ui-only'].includes(feature.visibility)) {
      fail(`A 形状：feature "${feature.id}" visibility 必须是 public / ui-only`);
    }
    checkLocalized(feature.title, `feature.${feature.id}.title`);
    checkLocalized(feature.summary, `feature.${feature.id}.summary`);
    const pointIds = new Set();
    for (const point of feature.points || []) {
      const lack = REQUIRED_POINT.filter((key) => point[key] === undefined);
      if (lack.length) fail(`A 形状：${feature.id} 的 point "${point.id || '?'}" 缺少 ${lack.join(',')}`);
      if (pointIds.has(point.id)) fail(`A 形状：${feature.id} 的 point id 重复 —— ${point.id}`);
      pointIds.add(point.id);
      for (const lang of REQUIRED_LOCALIZED) {
        if (typeof point[lang] !== 'string' || !point[lang].trim()) {
          fail(`A 形状：${feature.id}.${point.id}.${lang} 必须是非空字符串`);
        }
      }
    }
    if (!(feature.points || []).length) fail(`A 形状：${feature.id} 至少要有 1 条 point`);
  }
  if (!(features.features || []).length) fail('A 形状：features.json 为空');
}

if (hosts) {
  const seen = new Set();
  for (const host of hosts.hosts || []) {
    const missing = REQUIRED_HOST.filter((key) => host[key] === undefined);
    if (missing.length) fail(`A 形状：host "${host.id || '?'}" 缺少 ${missing.join(',')}`);
    if (seen.has(host.id)) fail(`A 形状：host id 重复 —— ${host.id}`);
    seen.add(host.id);
    checkLocalized(host.label, `host.${host.id}.label`);
    checkLocalized(host.notes, `host.${host.id}.notes`);
  }
  for (const id of ['st', 'luker', 'tt', 'pt']) {
    if (!seen.has(id)) fail(`A 形状：hosts.json 缺少宿主 "${id}"`);
  }
}

if (errors) {
  for (const [code, entry] of Object.entries(errors.errors || {})) {
    if (!/^[A-Z][A-Z0-9_]+$/.test(code)) fail(`A 形状：错误码 "${code}" 必须大写蛇形`);
    checkLocalized(entry.reason, `err.${code}.reason`);
    checkLocalized(entry.hint, `err.${code}.hint`);
  }
}

if (channels) {
  const seen = new Set();
  for (const channel of channels.channels || []) {
    if (!channel || typeof channel !== 'object') {
      fail('A 形状：channels.channels 的每一项必须是对象');
      continue;
    }
    if (!channel.id || typeof channel.id !== 'string') fail('A 形状：channel 缺少 id');
    if (seen.has(channel.id)) fail(`A 形状：channel id 重复 —— ${channel.id}`);
    seen.add(channel.id);
    if (!channel.kind || typeof channel.kind !== 'string') fail(`A 形状：channel "${channel.id}" 缺少 kind`);
    if (!Number.isInteger(channel.priority)) fail(`A 形状：channel "${channel.id}" priority 必须是整数`);
    if (typeof channel.recommended !== 'boolean') fail(`A 形状：channel "${channel.id}" recommended 必须是布尔`);
    if (!['derived', 'config'].includes(channel.origin)) {
      fail(`A 形状：channel "${channel.id}" origin 必须是 derived / config`);
    }
    if (channel.origin === 'config' && (typeof channel.url !== 'string' || !channel.url.trim())) {
      fail(`A 形状：channel "${channel.id}" origin=config 必须显式给出 url`);
    }
    if (channel.origin === 'derived' && channel.url !== undefined) {
      // derived 渠道的地址必须由 GitHub 坐标现算；在这里写死就绕过了动态溯源（零硬编码铁律）。
      fail(`A 形状：channel "${channel.id}" origin=derived 不得自带 url`);
    }
    checkLocalized(channel.label, `channel.${channel.id}.label`);
    checkLocalized(channel.summary, `channel.${channel.id}.summary`);
  }
  if (!(channels.channels || []).length) fail('A 形状：channels.json 为空');
  if (!(channels.channels || []).some((c) => c && c.kind === 'github-issue' && c.recommended === true)) {
    fail('A 形状：channels.json 必须有一个 recommended=true 的 github-issue 渠道');
  }
}

/* ── B 宿主矩阵逐字段 ── */

if (hosts) {
  for (const host of hosts.hosts || []) {
    const code = HOST_MATRIX[host.id];
    if (!code) {
      fail(`B 宿主矩阵：代码 HOST_MATRIX 没有 "${host.id}"，KB 多声明了一家`);
      continue;
    }
    for (const key of ['bulkRestore', 'itemRestore', 'accountWindow', 'storagePage',
      'serverTransfer', 'nativeExportTrigger', 'nativeBusyProbe']) {
      if (host[key] !== code[key]) {
        fail(`B 宿主矩阵：${host.id}.${key} —— KB=${host[key]} 代码=${code[key]}`);
      }
    }
    for (const key of ['granularity', 'backupSelection']) {
      if (host[key] !== code[key]) {
        fail(`B 宿主矩阵：${host.id}.${key} —— KB=${host[key]} 代码=${code[key]}`);
      }
    }
    for (const key of ['userFiles', 'storageEngines', 'excludedCategories']) {
      const a = JSON.stringify(host[key]);
      const codeKey = key === 'excludedCategories' ? 'excluded' : key;
      const b = JSON.stringify(code[codeKey]);
      if (a !== b) fail(`B 宿主矩阵：${host.id}.${key} 与代码 ${codeKey} 不一致\n    KB=${a}\n    代码=${b}`);
    }
  }
  const codeIds = Object.keys(HOST_MATRIX).sort();
  const kbIds = (hosts.hosts || []).map((h) => h.id).sort();
  if (JSON.stringify(codeIds) !== JSON.stringify(kbIds)) {
    fail(`B 宿主矩阵：宿主集合不一致 —— 代码=[${codeIds}] KB=[${kbIds}]`);
  }
  // 枚举值必须落在代码导出的枚举里，避免 KB 自造状态。
  const granularities = new Set(Object.values(RESTORE_GRANULARITY));
  const selections = new Set(Object.values(BACKUP_SELECTION));
  for (const host of hosts.hosts || []) {
    if (!granularities.has(host.granularity)) {
      fail(`B 宿主矩阵：${host.id}.granularity="${host.granularity}" 不在 RESTORE_GRANULARITY`);
    }
    if (!selections.has(host.backupSelection)) {
      fail(`B 宿主矩阵：${host.id}.backupSelection="${host.backupSelection}" 不在 BACKUP_SELECTION`);
    }
  }
}

/* ── C 阈值逐项 ── */

if (limits) {
  const L = limits.limits || {};
  const pairs = [
    ['splitMinMb', SPLIT_MIN],
    ['splitMaxMb', SPLIT_MAX],
    ['inlineBytesMaxMiB', INLINE_BYTES_MAX / (1024 * 1024)],
    ['lanDigestMaxMiB', DIGEST_MAX_BYTES / (1024 * 1024)],
  ];
  for (const [key, expected] of pairs) {
    if (L[key] !== expected) fail(`C 阈值：${key} —— KB=${L[key]} 代码=${expected}`);
  }
  if (!(L.splitMinMb < L.splitMaxMb)) fail('C 阈值：splitMinMb 必须小于 splitMaxMb');

  // 演示读数：直接跑真实演示包的构造规则，避免 KB 与 DEMO_PACKAGE_SPECS 漂移。
  try {
    const demo = demoStatsFromSource();
    if (L.demoCount !== demo.count) fail(`C 阈值：demoCount —— KB=${L.demoCount} 代码=${demo.count}`);
    if (L.demoMinSize !== demo.min) fail(`C 阈值：demoMinSize —— KB=${L.demoMinSize} 代码=${demo.min}`);
    if (L.demoMaxSize !== demo.max) fail(`C 阈值：demoMaxSize —— KB=${L.demoMaxSize} 代码=${demo.max}`);
  } catch (err) {
    fail(`C 阈值：演示读数提取失败 —— ${err.message}`);
  }
}

/**
 * 从 workbench-view.js 解析 `DEMO_PACKAGE_SPECS`（导入区）的包数与体积区间。
 * 只读同一条字面量真源，不重新手写一份数字。
 */
function demoStatsFromSource() {
  const source = readFileSync(path.join(ROOT, 'src/ui/workbench-view.js'), 'utf8');
  const start = source.indexOf('const DEMO_PACKAGE_SPECS = Object.freeze([');
  if (start < 0) throw new Error('未找到 DEMO_PACKAGE_SPECS');
  const end = source.indexOf(']);', start);
  if (end < 0) throw new Error('DEMO_PACKAGE_SPECS 未闭合');
  const body = source.slice(start, end);

  const rows = [];
  const rowRe = /\[\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*'([^']*)'\s*,\s*'([^']*)'/g;
  let match;
  while ((match = rowRe.exec(body)) !== null) {
    rows.push({ id: match[1], zipMb: Number(match[4]), zone: match[7] });
  }
  const imported = rows.filter((row) => row.zone === 'import');
  if (!imported.length) throw new Error('DEMO_PACKAGE_SPECS 没有 import 行');
  const sizes = imported.map((row) => row.zipMb).filter((mb) => mb > 0);
  return { count: imported.length, min: Math.min(...sizes), max: Math.max(...sizes) };
}

/* ── D 错误码集合 ── */

if (errors) {
  const codeSet = Object.keys(DIAG_CODES).sort();
  const kbSet = Object.keys(errors.errors || {}).sort();
  if (JSON.stringify(codeSet) !== JSON.stringify(kbSet)) {
    const missing = codeSet.filter((code) => !kbSet.includes(code));
    const extra = kbSet.filter((code) => !codeSet.includes(code));
    fail(`D 错误码：与 DIAG_CODES 不一致 —— 缺 [${missing}] 多 [${extra}]`);
  }
}

/* ── D2 失败三联引导：每个错误码都有帮助主题 + 文档页 + 看日志标记 ── */

{
  const guidance = ERROR_GUIDANCE || {};
  const topicSet = new Set((features?.features || []).map((f) => f.topic));
  const docSlugs = new Set(
    (features?.features || []).map((f) => f.docSlug).filter(Boolean),
  );
  for (const code of Object.keys(DIAG_CODES)) {
    const g = guidance[code];
    if (!g) {
      fail(`D2 引导：错误码 ${code} 缺少 ERROR_GUIDANCE 条目`);
      continue;
    }
    if (typeof g.helpTopic !== 'string' || !topicSet.has(g.helpTopic)) {
      fail(`D2 引导：${code}.helpTopic="${g.helpTopic}" 不在 KB 主题集合内（帮助入口会指向死主题）`);
    }
    if (typeof g.docSlug !== 'string' || !g.docSlug) {
      fail(`D2 引导：${code}.docSlug 必须是非空 slug`);
    }
    if (typeof g.suggestLog !== 'boolean') {
      fail(`D2 引导：${code}.suggestLog 必须是布尔（UI 据此决定是否提示看日志）`);
    }
  }
  /* 文档 slug 真实性：Docs 站实际页面是 `docs/public/<slug>.md`（英文为 `<slug>.en.md`）。
     依据真实文件判定，而不是依据 features.json——功能条目只是功能清单，
     不等于文档页全集（如 `storage` / `install` / `queue-and-logs` 都是独立页面）。 */
  const docsDir = path.join(ROOT, 'docs/public');
  const docFiles = existsSync(docsDir)
    ? readdirSync(docsDir).filter((name) => name.endsWith('.md'))
    : [];
  const docSet = new Set(docFiles.map((name) => name.replace(/\.en\.md$/, '').replace(/\.md$/, '')));
  if (docFiles.length) {
    const missingDoc = Object.entries(guidance)
      .filter(([, g]) => g && g.docSlug && !docSet.has(g.docSlug))
      .map(([code, g]) => `${code}→${g.docSlug}`);
    if (missingDoc.length) {
      fail(`D2 引导：docSlug 在 docs/public 找不到对应页面 —— ${missingDoc.join(', ')}`);
    }
  } else {
    fail('D2 引导：docs/public 下没有 .md 页面，无法校验 docSlug 真实性');
  }
}

/* ── E 产物一致 ── */

let artifactReport = null;
try {
  const built = buildArtifacts();
  const stale = [];
  for (const artifact of built.artifacts) {
    const current = existsSync(artifact.file) ? readFileSync(artifact.file, 'utf8') : null;
    if (current !== artifact.content) stale.push(path.relative(ROOT, artifact.file));
  }
  if (stale.length) {
    fail(`E 产物：与真源不一致，请执行 node tooling/kb-codegen.mjs → ${stale.join(', ')}`);
  }
  artifactReport = { files: built.artifacts.length, keys: Object.keys(built.dicts['zh-CN']).length };
} catch (err) {
  fail(`E 产物：生成失败 —— ${err.message}`);
}

/* ── F 双语键对称 ── */

const kbKeysZh = Object.keys(zhCN).filter((key) => key.startsWith('kb.')).sort();
const kbKeysEn = Object.keys(enUS).filter((key) => key.startsWith('kb.')).sort();
if (!kbKeysZh.length) fail('F 双语：locale 中没有生成任何 kb.* key');
if (JSON.stringify(kbKeysZh) !== JSON.stringify(kbKeysEn)) {
  const missing = kbKeysZh.filter((key) => !kbKeysEn.includes(key));
  const extra = kbKeysEn.filter((key) => !kbKeysZh.includes(key));
  fail(`F 双语：zh / en 的 kb.* key 不对称 —— en 缺 [${missing}] 多 [${extra}]`);
}
for (const key of kbKeysZh) {
  if (typeof zhCN[key] !== 'string' || !zhCN[key].trim()) fail(`F 双语：zh-CN ${key} 为空`);
  if (typeof enUS[key] !== 'string' || !enUS[key].trim()) fail(`F 双语：en-US ${key} 为空`);
}

/* ── G 帮助主题可达性 ── */

if (features) {
  const template = readFileSync(TEMPLATE, 'utf8');
  const viewSource = readFileSync(VIEW, 'utf8');
  const entries = new Set();
  const re = /data-help="([^"]+)"/g;
  let m;
  while ((m = re.exec(template)) !== null) entries.add(m[1]);
  /* 动态渲染的入口（如扩展管理折叠区里的 `?`）不写在模板里，而在视图字符串中；
     只统计静态模板会误判成「死主题」，故一并扫描视图里的 data-help="…" 字面量。 */
  const dyn = /data-help="([a-zA-Z0-9_-]+)"/g;
  while ((m = dyn.exec(viewSource)) !== null) entries.add(m[1]);

  const topics = new Set((features.features || []).map((feature) => feature.topic));
  for (const topic of topics) {
    if (!entries.has(topic)) {
      fail(`G 可达性：帮助主题 "${topic}" 在 workbench-template.js 与 workbench-view.js 都没有 data-help 入口`);
    }
  }
  for (const entry of entries) {
    if (!topics.has(entry)) {
      fail(`G 可达性：入口 data-help="${entry}" 没有对应的 KB 主题`);
    }
  }
  notes.push(`帮助入口 ${entries.size} 个，覆盖主题 ${topics.size} 个`);
}

/* ── H 公开区隔离 ── */

if (features) {
  // 内部工程编号（G-xx / D-xx / R-xx / 铁律N）绝不进公开 Docs 文案。
  const internalId = /\b(?:G|D|R)-\d{1,3}\b|铁律\s*\d+/;
  for (const feature of features.features || []) {
    if (feature.visibility !== 'public') continue;
    if (!feature.docSlug) fail(`H 隔离：public 条目 "${feature.id}" 缺少 docSlug`);
    const texts = [
      feature.title.en, feature.summary.en, feature.summary.zh,
      ...(feature.points || []).flatMap((point) => [point.zh, point.en]),
    ];
    for (const text of texts) {
      if (internalId.test(String(text))) {
        fail(`H 隔离：public 条目 "${feature.id}" 含内部编号 —— ${text}`);
      }
    }
  }
}

/* ── 汇报 ── */

/* ── I 零硬编码：渠道地址只能来自 channels.json / GitHub 坐标派生 ── */

{
  const SCAN = [
    'src/core/task-diagnostics.js',
    'src/core/upstream-resolver.js',
    'src/core/logger.js',
    'src/core/task-manager.js',
  ];
  // 业务代码里出现任何非 GitHub 的绝对地址即视为硬编码渠道（GitHub 地址由坐标派生，允许出现在解析器）。
  const hardcoded = /https?:\/\/(?!github\.com|api\.github\.com|github\.io)[a-z0-9.-]+/i;
  for (const rel of SCAN) {
    const file = path.join(ROOT, rel);
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    source.split('\n').forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) return; // 注释不参与判定
      if (hardcoded.test(line)) {
        fail(`I 零硬编码：${rel}:${idx + 1} 出现站点地址，渠道必须经 channels.json + resolveFeedbackChannels`);
      }
    });
  }
}

if (failures.length) {
  console.error(`kb-verify 失败：${failures.length} 项`);
  for (const message of failures) console.error(`  ✗ ${message}`);
  process.exitCode = 1;
} else {
  const hostCount = hosts ? hosts.hosts.length : 0;
  const featureCount = features ? features.features.length : 0;
  const errorCount = errors ? Object.keys(errors.errors).length : 0;
  console.log('kb-verify 通过：KB 真源与代码 / 产物 / 消费方一致');
  console.log(`  宿主 ${hostCount} · 功能 ${featureCount} · 错误码 ${errorCount} · i18n ${kbKeysZh.length} 键 · 产物 ${artifactReport ? artifactReport.files : 0} 份`);
  for (const note of notes) console.log(`  · ${note}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 直接执行时上面的逻辑已跑完；import 时（测试）只暴露失败清单。
}
export { failures };
