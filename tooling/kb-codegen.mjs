#!/usr/bin/env node
/**
 * kb-codegen —— 把 `src/shared/kb/*.json` 编译成三份**零打包器**产物。
 *
 * 为什么是「编译」而不是运行时读 JSON：
 * 本插件必须能在 `file://` 与无打包器环境下直接跑（D-07 / G-13），
 * 而浏览器对 `import ... with { type: 'json' }` 的支持面仍不足以当基础设施用。
 * 故 JSON 只是**编辑期真源**，运行期一律消费生成的纯 ESM / 纯 JS 对象。
 *
 * 产出（全部可重复生成，字节级稳定）：
 *   1. `src/i18n/locales/{zh-CN,en-US}.js` 内 `// AUTO-GENERATED:KB:START` ..
 *      `// AUTO-GENERATED:KB:END` 区块（扁平 key，随 `t()` 一起工作）；
 *   2. `src/shared/kb/generated.js`（帮助面板 / Core 消费的结构化索引）；
 *   3. `src/shared/kb/i18n/{zh-CN,en-US}.json`（派生映射索引，供 Docs 与审查用）。
 *
 * 幂等：同一份 JSON 重复执行产出完全相同；`--check` 只比对不写入，供
 * `tooling/kb-verify.mjs` 与 CI 用。
 *
 * 用法：
 *   node tooling/kb-codegen.mjs           写入
 *   node tooling/kb-codegen.mjs --check   只校验（不一致即 exit 1）
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KB_DIR = path.join(ROOT, 'src/shared/kb');
const LOCALES_DIR = path.join(ROOT, 'src/i18n/locales');

const LANGS = Object.freeze([
  { code: 'zh-CN', lang: 'zh', file: 'zh-CN.js' },
  { code: 'en-US', lang: 'en', file: 'en-US.js' },
]);

const START_MARK = '// AUTO-GENERATED:KB:START';
const END_MARK = '// AUTO-GENERATED:KB:END';

/* ── 读取真源 ── */

/** @param {string} name */
function readKb(name) {
  const file = path.join(KB_DIR, name);
  if (!existsSync(file)) throw new Error(`kb-codegen: 缺少真源 ${path.relative(ROOT, file)}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`kb-codegen: ${name} 不是合法 JSON —— ${err.message}`);
  }
}

/** 检测既有文件的换行风格，生成产物与目标文件保持一致（本仓 locale 为 CRLF）。 */
function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** 单引号 JS 字符串字面量。文本只来自受控 JSON，仍完整转义，避免任何注入面。 */
function q(value) {
  return `'${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`;
}

/* ── 阈值派生：数字只从 limits.json 来，文案里的占位符在这里被真实值填充 ── */

/** @param {any} limits `limits.json` 全文；真正数值在 `.limits` 下。 */
function limitParams(limits) {
  const L = limits.limits;
  if (!L) throw new Error('kb-codegen: limits.json 缺少 limits 对象');
  return {
    split: `${L.splitMinMb}–${L.splitMaxMb}`,
    inline: String(L.inlineBytesMaxMiB),
    digest: String(L.lanDigestMaxMiB),
    demo: String(L.demoCount),
    demoRange: `${L.demoMinSize}–${L.demoMaxSize}`,
  };
}

/** `{split}` 这类占位符在生成期就替换成常量值：Docs 与 UI 词元同源，改常量即改文案。 */
function fillParams(text, params) {
  return String(text).replace(/\{(\w+)\}/g, (raw, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? params[name] : raw
  ));
}

/**
 * 取某语言字段并**立即校验**：缺字段 / 非字符串 / 空串一律抛错。
 *
 * 这一条是踩出来的：`flatten()` 曾把 locale 码（`zh-CN`）当成语言键（`zh`）传，
 * 于是每一条文案都变成字符串 `'undefined'` 并安静写进 locale —— 运行期只会
 * 显示 "undefined"，构建却全绿。宁可 codegen 当场炸，也不要静默产出坏文案。
 */
function pick(value, lang, where) {
  if (!value || typeof value !== 'object') {
    throw new Error(`kb-codegen: ${where} 必须是 {zh,en} 对象，实际 ${JSON.stringify(value)}`);
  }
  const text = value[lang];
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error(`kb-codegen: ${where}.${lang} 缺失或为空（得到 ${JSON.stringify(text)}）`);
  }
  if (text.includes('undefined')) {
    throw new Error(`kb-codegen: ${where}.${lang} 含字面量 "undefined" —— ${text}`);
  }
  return text;
}

/* ── 扁平 key 表 ── */

/**
 * 把整份 KB 摊平成 `{ 'kb.xxx': '文案' }`。
 * key 规则（Docs / UI / 守卫三方共用，禁止手写第二套）：
 *   kb.<featureId>.title
 *   kb.<featureId>.summary
 *   kb.<featureId>.point.<pointId>
 *   kb.host.<hostId>.label
 *   kb.host.<hostId>.notes
 *   kb.err.<CODE>.reason
 *   kb.err.<CODE>.hint
 *   kb.channel.<channelId>.label
 *   kb.channel.<channelId>.summary
 *   kb.limit.<name>
 * @returns {Record<string,string>}
 */
function flatten(features, hosts, errors, limits, channels, lang) {
  const out = {};
  const params = limitParams(limits);

  for (const feature of features.features) {
    out[`kb.${feature.id}.title`] = pick(feature.title, lang, `feature.${feature.id}.title`);
    out[`kb.${feature.id}.summary`] = pick(feature.summary, lang, `feature.${feature.id}.summary`);
    for (const point of feature.points) {
      out[`kb.${feature.id}.point.${point.id}`] = fillParams(
        pick(point, lang, `feature.${feature.id}.${point.id}`), params,
      );
    }
  }

  for (const host of hosts.hosts) {
    out[`kb.host.${host.id}.label`] = pick(host.label, lang, `host.${host.id}.label`);
    out[`kb.host.${host.id}.notes`] = pick(host.notes, lang, `host.${host.id}.notes`);
  }

  for (const [code, entry] of Object.entries(errors.errors)) {
    out[`kb.err.${code}.reason`] = pick(entry.reason, lang, `err.${code}.reason`);
    out[`kb.err.${code}.hint`] = pick(entry.hint, lang, `err.${code}.hint`);
  }

  for (const channel of channels.channels || []) {
    out[`kb.channel.${channel.id}.label`] = pick(channel.label, lang, `channel.${channel.id}.label`);
    out[`kb.channel.${channel.id}.summary`] = pick(channel.summary, lang, `channel.${channel.id}.summary`);
  }

  out['kb.limit.split'] = lang === 'zh-CN'
    ? `${params.split} MB`
    : `${params.split} MB`;
  out['kb.limit.inline'] = `${params.inline} MiB`;
  out['kb.limit.digest'] = `${params.digest} MiB`;
  out['kb.limit.demoCount'] = params.demo;
  out['kb.limit.demoRange'] = lang === 'zh-CN'
    ? `${params.demoRange} MB`
    : `${params.demoRange} MB`;

  // 排序：稳定的字节级输出，diff 才可读。
  return Object.fromEntries(Object.keys(out).sort().map((key) => [key, out[key]]));
}

/* ── locale 区块 ── */

/**
 * 生成 locale 文件里的 KB 区块正文（不含标记行）。
 * @param {Record<string,string>} dict
 * @param {string} eol
 */
function localeBlock(dict, eol) {
  const lines = [
    '  // ↓ 由 tooling/kb-codegen.mjs 从 src/shared/kb/*.json 生成，请勿手改。',
    '  //   改真源后执行 `node tooling/kb-codegen.mjs`；`npm run check:kb` 会拦截手改与漂移。',
  ];
  for (const [key, value] of Object.entries(dict)) {
    lines.push(`  ${q(key)}: ${q(value)},`);
  }
  return `${lines.join(eol)}${eol}`;
}

/**
 * 把区块写入既有 locale 源码：保留文件其余部分与换行风格。
 * @param {string} source
 * @param {string} block
 * @param {string} eol
 */
function spliceLocale(source, block, eol) {
  const start = source.indexOf(START_MARK);
  const end = source.indexOf(END_MARK);

  if (start >= 0 && end > start) {
    const head = source.slice(0, start + START_MARK.length) + eol;
    const tail = source.slice(end);
    return head + block + tail;
  }

  // 首次接入：插到 `export default {` 对象的收尾 `};` 之前。
  const close = source.lastIndexOf('};');
  if (close < 0) throw new Error('kb-codegen: locale 文件缺少 export default 收尾 `};`');
  const head = source.slice(0, close);
  const tail = source.slice(close);
  return `${head}${START_MARK}${eol}${block}${END_MARK}${eol}${tail}`;
}

/* ── 结构化索引（运行期消费方） ── */

/**
 * `src/shared/kb/generated.js` 正文。
 *
 * 只导出**结构与 id**，不导出任何自然语言文案：文案一律经 locale 的
 * `kb.*` key 取值，否则同一句话会在两处维护（G-25 单一真源）。
 */
function generatedModule(features, hosts, errors, limits, channels) {
  const featureList = features.features.map((f) => ({
    id: f.id,
    topic: f.topic,
    visibility: f.visibility,
    docSlug: f.docSlug,
    points: f.points.map((p) => p.id),
  }));

  const topics = {};
  for (const f of features.features) {
    if (!topics[f.topic]) topics[f.topic] = [];
    topics[f.topic].push(f.id);
  }

  const hostsIndex = {};
  for (const h of hosts.hosts) {
    hostsIndex[h.id] = {
      platform: h.platform,
      bulkRestore: h.bulkRestore,
      itemRestore: h.itemRestore,
      granularity: h.granularity,
      backupSelection: h.backupSelection,
      accountWindow: h.accountWindow,
      storagePage: h.storagePage,
      serverTransfer: h.serverTransfer,
      nativeExportTrigger: h.nativeExportTrigger,
      nativeBusyProbe: h.nativeBusyProbe,
      userFiles: h.userFiles,
      storageEngines: h.storageEngines,
      excludedCategories: h.excludedCategories,
    };
  }

  /* 反馈渠道索引：只导出**结构与 id**，文案经 locale 的 `kb.channel.<id>.label/summary` 取值。
     `url` 只对 `origin:"config"` 的渠道存在；`origin:"derived"` 的地址必须由 upstream-resolver
     从 GitHub 坐标现算（零硬编码，见 resolveFeedbackChannels）。 */
  const channelsIndex = (channels.channels || []).map((c) => ({
    id: c.id,
    kind: c.kind,
    priority: c.priority,
    recommended: c.recommended === true,
    origin: c.origin,
    ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}),
  }));

  const json = (value) => JSON.stringify(value, null, 2).replace(/\n/g, '\n  ');

  return `/**
 * AUTO-GENERATED by tooling/kb-codegen.mjs —— 请勿手改。
 *
 * 真源：src/shared/kb/{features,hosts,errors,limits,channels}.json
 * 重新生成：node tooling/kb-codegen.mjs
 * 一致性校验：npm run check:kb（tooling/kb-verify.mjs）
 *
 * 本文件只含**结构与 id**，不含任何自然语言文案；文案经 locale 的
 * \`kb.*\` 扁平 key 取值，避免同一句话两处维护。
 */

export const KB_VERSION = ${features.version};

/** 帮助 / Docs 共用的功能条目（顺序即渲染顺序）。 */
export const KB_FEATURES = Object.freeze(${json(featureList)});

/** topic → feature id 列表，供帮助面板按主题聚合。 */
export const KB_TOPICS = Object.freeze(${json(topics)});

/** 四宿主能力矩阵（与 src/core/host-capabilities.js 的 HOST_MATRIX 逐字段一致）。 */
export const KB_HOSTS = Object.freeze(${json(hostsIndex)});

/** 配额 / 分卷 / 分片阈值（与代码常量逐项一致）。 */
export const KB_LIMITS = Object.freeze(${json(limits.limits)});

/** 错误码清单（与 src/core/task-diagnostics.js 的 DIAG_CODES 逐码一致）。 */
export const KB_ERROR_CODES = Object.freeze(${json(Object.keys(errors.errors).sort())});

/** 反馈渠道（与 src/shared/kb/channels.json 逐字段一致；地址零硬编码在业务代码）。 */
export const KB_CHANNELS = Object.freeze(${json(channelsIndex)});

/** 取某主题下的功能条目；未知主题返回空数组（不抛错，帮助面板自行降级）。 */
export function kbFeaturesOf(topic) {
  const ids = KB_TOPICS[topic] || [];
  return ids.map((id) => KB_FEATURES.find((f) => f.id === id)).filter(Boolean);
}

/** 取某功能条目的 i18n key 前缀（\`kb.<id>\`）。 */
export function kbKeysOf(featureId) {
  return {
    title: \`kb.\${featureId}.title\`,
    summary: \`kb.\${featureId}.summary\`,
    point: (pointId) => \`kb.\${featureId}.point.\${pointId}\`,
  };
}
`;
}

/* ── 派生映射索引 ── */

function derivedIndex(dict) {
  const body = JSON.stringify(dict, null, 2);
  return `${body}\n`;
}

/* ── 主流程 ── */

/** 生成全部产物（不写盘），供写入与校验两条路径复用。 */
export function buildArtifacts() {
  const features = readKb('features.json');
  const hosts = readKb('hosts.json');
  const errors = readKb('errors.json');
  const limits = readKb('limits.json');
  const channels = readKb('channels.json');

  const artifacts = [];
  const dicts = {};

  for (const lang of LANGS) {
    const dict = flatten(features, hosts, errors, limits, channels, lang.lang);
    dicts[lang.code] = dict;

    const localePath = path.join(LOCALES_DIR, lang.file);
    const source = readFileSync(localePath, 'utf8');
    const eol = eolOf(source);
    const next = spliceLocale(source, localeBlock(dict, eol), eol);
    artifacts.push({ file: localePath, content: next });

    artifacts.push({
      file: path.join(KB_DIR, 'i18n', `${lang.code}.json`),
      content: derivedIndex(dict),
    });
  }

  artifacts.push({
    file: path.join(KB_DIR, 'generated.js'),
    content: generatedModule(features, hosts, errors, limits, channels),
  });

  return { artifacts, dicts, features, hosts, errors, limits, channels };
}

function main() {
  const check = process.argv.includes('--check');
  const { artifacts, dicts } = buildArtifacts();
  const stale = [];

  for (const artifact of artifacts) {
    // 最后一关：任何产物正文都不允许出现字面量 "undefined"（占位符未填 / 字段缺失的漏网）。
    if (/undefined/.test(artifact.content)) {
      throw new Error(`kb-codegen: ${path.relative(ROOT, artifact.file)} 含字面量 "undefined" —— 检查真源字段与 limitParams`);
    }
    const current = existsSync(artifact.file) ? readFileSync(artifact.file, 'utf8') : null;
    if (current === artifact.content) continue;
    stale.push(path.relative(ROOT, artifact.file));
    if (!check) {
      mkdirSync(path.dirname(artifact.file), { recursive: true });
      writeFileSync(artifact.file, artifact.content, 'utf8');
    }
  }

  const keyCount = Object.keys(dicts['zh-CN']).length;
  if (check) {
    if (stale.length) {
      console.error('kb-codegen: 产物与真源不一致，请执行 `node tooling/kb-codegen.mjs`：');
      for (const file of stale) console.error(`  - ${file}`);
      process.exitCode = 1;
      return;
    }
    console.log(`kb-codegen 校验通过：${artifacts.length} 份产物与真源一致（${keyCount} 个 key）`);
    return;
  }

  if (!stale.length) {
    console.log(`kb-codegen 无变更：${artifacts.length} 份产物均最新（${keyCount} 个 key）`);
    return;
  }
  console.log(`kb-codegen 已更新 ${stale.length} 份产物（${keyCount} 个 key）：`);
  for (const file of stale) console.log(`  - ${file}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
