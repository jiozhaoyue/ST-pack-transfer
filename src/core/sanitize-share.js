/**
 * 个人酒馆数据包脱敏分发与本地上传门禁 (Sanitized Share & Pre-upload Guard)
 *
 * 依据用户裁定与规范设计：
 * 1. 绝对不分发角色卡（物理排除 characters/*，防侵权），但允许分发聊天记录（chats/*.jsonl）；
 * 2. 针对酒馆原生配置文件（settings.json），采用 AST 树形白名单清洗，清空所有 api_key / token / password / proxy / endpoint；
 * 3. 全量保留文本过 core/logger.js 的 redact() 管道；
 * 4. 允许压缩包嵌入 _watermark.json 轻量水印；
 * 5. 上传服务器前强制执行本地脱敏检查（preUploadGuard），检测不通过直接硬阻断。
 */

import { redact } from './logger.js';
import { containsPemPrivateKey } from './credential-patterns.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER_LOOSE = new TextDecoder('utf-8', { fatal: false });

/** settings.json 允许保留的白名单根键（仅限通用 UI/排版/无密钥常规采样预设） */
export const SETTINGS_SAFE_WHITE_LIST = Object.freeze(new Set([
  'theme',
  'theme_color',
  'font_size',
  'waifuMode',
  'compact_mode',
  'sort_by',
  'sort_order',
  'chat_display',
  'custom_css',
  'preset',
  'context_template',
  'instruct_template',
  'streaming',
  'auto_scroll',
  'enable_markdown',
  'show_tokens',
  'fast_ui',
  'main_text_color',
  'italics_text_color',
  'quote_text_color',
]));

/** 敏感键名正则：命中一律置空或删除（添加词边界防止误伤 author 等正常字段） */
const SENSITIVE_KEY_REGEX = /(api[_-]?key|secret|token|password|passwd|\bauth\b|authorization|credential|cookie|session|private[_-]?key|endpoint|reverse_proxy|custom_url|webhook|user_name|your_name)/i;

/**
 * 递归清洗 JSON 对象中的敏感信息
 * @param {any} obj
 * @returns {any}
 */
function sanitizeObjectTree(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'string') {
      return redact(obj);
    }
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObjectTree(item));
  }

  const cleaned = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      // 敏感键一律置为空字符串，不留任何真实密钥残骸
      cleaned[key] = '';
    } else {
      cleaned[key] = sanitizeObjectTree(value);
    }
  }
  return cleaned;
}

/**
 * 对酒馆原生 settings.json 文本进行 AST 树形白名单与深度脱敏
 * @param {string} jsonText 原始 settings.json 文本
 * @returns {string} 脱敏后的 JSON 文本
 */
export function sanitizeSettingsJson(jsonText) {
  if (!jsonText || typeof jsonText !== 'string') return '{}';
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    // 无法解析时降级返回空对象，绝不放行未脱敏原始文本
    return '{}';
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '{}';
  }

  const safeRoot = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (SETTINGS_SAFE_WHITE_LIST.has(key)) {
      safeRoot[key] = sanitizeObjectTree(value);
    }
  }

  return JSON.stringify(safeRoot, null, 2);
}

/** 脱敏排除原因码（唯一真源，判定与门禁共用，避免两份文案漂移） */
export const SHARE_DROP_REASON = Object.freeze({
  CHARACTER: 'character-excluded-for-share',
  CREDENTIAL: 'credential-file-excluded',
});

/**
 * 脱敏分发时**允许就地重写内容**的文本扩展名。
 *
 * 只收「确定是 UTF-8 文本」的形态：脱敏要复用 `redact()` 的凭据模式，而它只能
 * 处理字符串。二进制条目（PNG / WebP / 音频 / SQLite）必须继续走 `addLazy` 流式
 * 直通 —— 把它们整条读进内存再判断是不是文本，等于自己制造 OOM（大包里最常见的
 * 就是几百 MB 的图片与数据库）。
 *
 * `.jsonl` 必须列入：聊天记录是本工具明确允许分发的形态，若漏掉，用户粘贴在
 * 聊天里的 API key 会原样分发出去。
 */
export const SHARE_TEXT_EXTENSIONS = Object.freeze(new Set([
  '.json', '.jsonl', '.txt', '.md', '.yaml', '.yml', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.css', '.html', '.xml', '.ini', '.log',
]));

/**
 * 该包内条目是否属于「脱敏时可安全就地重写的文本」。
 * @param {unknown} hubPath 包内路径
 * @returns {boolean}
 */
export function isShareRedactableEntry(hubPath) {
  if (typeof hubPath !== 'string' || !hubPath) return false;
  const base = hubPath.slice(hubPath.lastIndexOf('/') + 1).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false;
  return SHARE_TEXT_EXTENSIONS.has(base.slice(dot));
}

/**
 * 对保留文本条目做 `redact()` 重写。
 *
 * 纪律：
 * - **先解码再改文本再编码**，绝不在字节层面替换：否则会切坏多字节字符；
 * - `redact()` 无变更时返回**原始字节引用**，省掉一次整条复制（大 JSON 世界书常见）；
 * - 输入不是字节/字符串时返回空字节，由调用方按自己的契约处理（不在这里猜）。
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} content
 * @returns {Uint8Array} 清洗后的 UTF-8 字节
 */
export function redactShareTextBytes(content) {
  if (typeof content === 'string') return TEXT_ENCODER.encode(redact(content));
  let view = null;
  if (content instanceof Uint8Array) view = content;
  else if (content instanceof ArrayBuffer) view = new Uint8Array(content);
  else if (ArrayBuffer.isView(content)) {
    view = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  }
  if (!view) return TEXT_ENCODER.encode('');

  let text;
  try {
    // `fatal: false`：坏字节不抛。宁可原样写回（条目仍在、内容可见），也不静默丢条目
    text = TEXT_DECODER_LOOSE.decode(view);
  } catch {
    return view;
  }
  const cleaned = redact(text);
  return cleaned === text ? view : TEXT_ENCODER.encode(cleaned);
}

/** 凭据类文件名（basename 精确匹配） */
const CREDENTIAL_BASENAMES = Object.freeze(new Set([
  'credentials.json',
  'api_keys.json',
  'secrets.json',
]));

/** 凭据类目录名（任意层级整段精确匹配，根级与嵌套一并覆盖） */
const CREDENTIAL_DIR_SEGMENTS = Object.freeze(new Set(['secrets', '.secrets']));

/**
 * 内容级凭据检测：复用 logger.js 的 redact()（凭据打码模式的唯一真源）。
 * redact() 命中任何凭据/秘密载体都会改写文本；输出与输入不同即证明含敏感信息。
 * 这样门禁与日志脱敏共用同一套模式，不再在门禁里另抄一份正则（避免漂移）。
 * PEM 私钥载体检测同样走共享模块 credential-patterns.js 的 containsPemPrivateKey，
 * 与 logger.redact 的 PEM 正则严格同源（消除历史上两处正则不一致的漂移）。
 */
function containsCredential(content) {
  if (content === null || content === undefined) return false;

  /**
   * 二进制载体必须先**显式解码**再扫描（2026-12-05 审计发现的实际漏洞）。
   *
   * 旧实现走 `JSON.stringify(content)`：
   * - `JSON.stringify(new Uint8Array([...]))` 得到 `{"0":107,"1":101,...}` —— 数字下标对象，
   *   里面**不可能**出现 `sk-...` 这样的文本，于是「任何二进制里藏的凭据都检测不到」；
   * - `JSON.stringify(new ArrayBuffer(0))` 得到 `{}` —— 同理放行。
   *
   * 而 `preUploadGuard` 的调用方完全可能传字节（导入读文件的天然产物）。
   * 这是 fail-open，与门禁「无法证明安全就不得外发」的立场直接冲突。
   */
  if (typeof content === 'string') {
    return scanCredentialText(content);
  }
  if (content instanceof Uint8Array || content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
    let view;
    if (content instanceof Uint8Array) view = content;
    else if (content instanceof ArrayBuffer) view = new Uint8Array(content);
    else view = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    // UTF-8 解码后按文本扫描；`fatal: false` 让二进制也能跑完（不必猜内容类型）
    return scanCredentialText(TEXT_DECODER_LOOSE.decode(view));
  }

  /**
   * `Blob` / `File` 无法在**同步**门禁里读取内容（`blob.text()` 是异步的）。
   *
   * 这里必须 **fail-closed**：无法校验就不能放行。旧实现落到 `JSON.stringify(blob)`，
   * 得到 `{}` ⇒ 返回 false ⇒ 一个装着明文凭据的 Blob 被判定为「干净」并放行。
   * 宁可阻断并让调用方先 `.text()`/`.arrayBuffer()` 再送进来，也不能默认放行。
   */
  if (typeof Blob !== 'undefined' && content instanceof Blob) {
    throw new Error(
      'PreUploadGuardError: 条目内容为 Blob，无法同步校验；请先读取为文本或字节再送入门禁（禁止放行未校验内容）',
    );
  }

  // 对象/数组等结构化内容：先序列化再扫描，避免凭据藏在对象里被直接放行。
  // 无法序列化（如循环引用）时抛错由门禁冒泡为硬阻断，保持 fail-closed。
  let text;
  try {
    text = JSON.stringify(content);
  } catch {
    throw new Error('PreUploadGuardError: 条目内容无法序列化校验，禁止放行未校验内容');
  }
  if (typeof text !== 'string') {
    // BigInt / Symbol 等无法 JSON 化的标量：同样无法证明安全 ⇒ 交给门禁硬阻断
    throw new Error('PreUploadGuardError: 条目内容无法序列化校验，禁止放行未校验内容');
  }
  return scanCredentialText(text);
}

/**
 * 文本级凭据扫描（`containsCredential` 的唯一判定出口）。
 * 复用 `logger.redact()` 的凭据模式 + 共享 PEM 正则，两处严格同源。
 * @param {string} text
 * @returns {boolean}
 */
function scanCredentialText(text) {
  if (!text) return false;
  return redact(text) !== text || containsPemPrivateKey(text);
}

/**
 * .env 族文件名判据：`.env` 后要么结束、要么接 `.` + 任意后缀。
 * 覆盖 .env / .env.local / x.env.local / app.env.production（构建工具真实会加载的形态），
 * 同时不命中 .environment.md / .env-example 这类仅前缀相似的普通文档/模板。
 * 负向前瞻排除 .env.example / .env.example.local 这类公开样例（不含真实密钥，误杀会阻断正常分发）。
 */
const ENV_FAMILY_BASENAME_REGEX = /^.*\.env(?!\.example(?:$|\.))(\..+)?$|^.*\.envrc$/;

/**
 * 归一化包内路径：反斜杠转 POSIX、小写、去除首尾斜杠与冗余 `./` / 重复斜杠。
 * 非字符串与空值一律归为空串，交由调用方决定策略（门禁侧必须 fail-closed）。
 * @param {unknown} hubPath
 * @returns {string}
 */
export function normalizeSharePath(hubPath) {
  if (typeof hubPath !== 'string') return '';

  /**
   * **循环解码**到不动点（2026-12-05 审计发现的绕过）。
   *
   * 旧实现只 `decodeURIComponent` **一次**：`%2563haracters/alice.png`
   * 第一次解码得到 `%63haracters/alice.png`，以 `%63` 开头的段既不是 `characters`
   * 也不是任何凭据目录 ⇒ 判定 `drop:false` ⇒ 放行。而目标平台解压后若再解码一次，
   * 得到的正是 `characters/alice.png` —— 角色卡就这样随包分发出去。
   *
   * 解码到不动点（并对百分号编码的段继续解）让判据看到的是**最终形态**。
   * 上限 5 轮：真实路径不会更深的编码，且必须有界以防构造性输入把 CPU 拖住。
   */
  let source = hubPath;
  for (let round = 0; round < 5; round += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(source);
    } catch {
      // 非法转义（如孤立的 `%`）：保留当前值继续判据，避免因异常而 fail-open
      break;
    }
    if (decoded === source) break;
    source = decoded;
  }

  let p = source.replace(/\\/g, '/').trim().toLowerCase();
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '').replace(/\/+$/, '');
  return p.replace(/\/{2,}/g, '/');
}

/**
 * 脱敏分发路径判据（唯一真源）：`shouldDropForSanitizedShare` 与 `preUploadGuard` 共用。
 * 采用「整段精确匹配」而非子串匹配，根级 `secrets/*`、根级 `.env.*` 与任意深度的同名项
 * 都会被拦截，同时不会把 `secretsX/` 之类的近似名误判为凭据目录。
 * @param {string} hubPath 包内路径
 * @returns {{ drop: boolean, reason?: string }}
 */
export function classifySanitizedSharePath(hubPath) {
  const p = normalizeSharePath(hubPath);
  if (!p) return { drop: false };

  const segments = p.split('/').filter(Boolean);
  const base = segments.length ? segments[segments.length - 1] : '';

  // 1. 绝对剔除角色卡（PNG tEXt/JSON 均不放行，防侵权二传）：任意层级的 characters 整段
  if (segments.includes('characters')) {
    return { drop: true, reason: SHARE_DROP_REASON.CHARACTER };
  }

  // 1b. 根目录散落的角色卡：无目录层级且文件名含 char/card 关键词时保守判定。
  //     仅限根目录（segments.length === 1），避免误杀 chats/preset 等目录下的普通配图。
  //     扩展名必须覆盖角色卡的全部真实载体（2026-12-05 审计）：
  //     SillyTavern 导出的角色卡可以是 `.png`（tEXt 块）、**`.json`**（纯 JSON 卡）、
  //     以及部分工具链产出的 `.webp` / `.jpg`（WebP/JPEG 元数据里同样能藏卡）。
  //     旧实现只看 `.png` ⇒ 根目录的 `alice-card.json` 被当成普通文本原样分发。
  if (segments.length === 1 && /\.(?:png|jpe?g|webp|json)$/i.test(base) && /(char|card)/i.test(base)) {
    return { drop: true, reason: SHARE_DROP_REASON.CHARACTER };
  }

  // 2. 凭据目录：任意层级的 secrets / .secrets 整段（含 `secrets` 目录条目本身）
  if (segments.some((seg) => CREDENTIAL_DIR_SEGMENTS.has(seg))) {
    return { drop: true, reason: SHARE_DROP_REASON.CREDENTIAL };
  }

  // 3. 凭据文件名：.env 族（.env / .env.local / x.env.local / app.env.production / .envrc）、*.env、固定名单
  if (ENV_FAMILY_BASENAME_REGEX.test(base) || CREDENTIAL_BASENAMES.has(base)) {
    return { drop: true, reason: SHARE_DROP_REASON.CREDENTIAL };
  }

  // 4. 聊天记录 chats/*.jsonl 明确允许分发（用户裁定）
  if (segments.includes('chats')) {
    return { drop: false };
  }

  return { drop: false };
}

/**
 * 检查该 hub 路径在脱敏分发模式下是否应该被物理剔除
 * @param {string} hubPath 标准化的 hub 路径
 * @returns {{ drop: boolean, reason?: string }}
 */
export function shouldDropForSanitizedShare(hubPath) {
  if (typeof hubPath !== 'string') return { drop: false };
  return classifySanitizedSharePath(hubPath);
}

/**
 * 结构化排除清单（铁律 42：脱敏绝不静默丢弃）
 * 把「哪些条目被剔除、为什么、哪些条目元数据无法判定」全部落成结构化数据，
 * 供报告 / 水印 / 完成通知逐项明示。
 * @param {Array<{path?: string}>} fileEntries 待扫描条目
 * @returns {{ total: number, byReason: Record<string, number>, items: Array<{path: string, reason: string}>, invalidEntries: Array<{index: number, value: unknown}> }}
 */
export function buildSanitizeExclusionList(fileEntries) {
  const items = [];
  const invalidEntries = [];
  const byReason = {};

  const list = Array.isArray(fileEntries) ? fileEntries : [];
  list.forEach((entry, index) => {
    const rawPath = entry && typeof entry === 'object' ? entry.path : undefined;
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      // 不可判定条目单独成列，不混入排除项，也不静默吞掉
      invalidEntries.push({ index, value: rawPath });
      return;
    }
    const verdict = classifySanitizedSharePath(rawPath);
    if (!verdict.drop) return;
    items.push({ path: rawPath, reason: verdict.reason });
    byReason[verdict.reason] = (byReason[verdict.reason] || 0) + 1;
  });

  return { total: items.length, byReason, items, invalidEntries };
}

/**
 * 生成轻量压缩包水印元数据
 * @param {string} sourceLayout 源宿主布局代码
 * @returns {object}
 */
export function generateWatermarkData(sourceLayout = 'unknown') {
  return {
    schema_version: 1,
    kind: 'sanitized_share_watermark',
    generator: 'ST-pack-transfer',
    timestamp: new Date().toISOString(),
    sanitized: true,
    rules: {
      characters_excluded: true,
      chats_included: true,
      settings_ast_whitelisted: true,
    },
    source_layout: sourceLayout,
  };
}

/**
 * 本地上传脱敏检测门禁 (Pre-upload Gatekeeper)
 * 纯内容级判定：不读取任何外挂水印文件，只看实际条目路径与文本内容（铁律 43）。
 * 与 `shouldDropForSanitizedShare` 共用 `classifySanitizedSharePath`，同一输入结论严格一致。
 * 不可判定条目（null / 非对象 / path 缺失或非字符串）一律 fail-closed 硬阻断：
 * 无法证明其安全，就不得向外网发送一个字节。
 * @param {Array<{path?: string, content?: string}>} fileEntries 待上传包中的条目列表
 * @returns {{ ok: boolean, reason?: string }}
 */
export function preUploadGuard(fileEntries) {
  if (!Array.isArray(fileEntries)) {
    throw new Error('PreUploadGuardError: 待检测条目列表无效');
  }

  for (let index = 0; index < fileEntries.length; index += 1) {
    const entry = fileEntries[index];

    // 空 / 非对象条目：无法判定 → 硬阻断（绝不 fail-open 放行）
    if (entry === null || entry === undefined || typeof entry !== 'object') {
      throw new Error(`PreUploadGuardError: 本地脱敏检测未通过！第 ${index} 个条目无法判定（非对象），禁止上传至服务器`);
    }

    const rawPath = entry.path;
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      throw new Error(`PreUploadGuardError: 本地脱敏检测未通过！第 ${index} 个条目缺少有效路径，禁止上传至服务器`);
    }

    const p = rawPath.replace(/\\/g, '/');
    const verdict = classifySanitizedSharePath(rawPath);

    // 1. 绝不允许包含角色卡
    if (verdict.drop && verdict.reason === SHARE_DROP_REASON.CHARACTER) {
      throw new Error(`PreUploadGuardError: 本地脱敏检测未通过！发现角色卡条目 [${p}]，禁止上传至服务器`);
    }

    // 2. 绝不允许包含凭据文件（根级 secrets/* 与根级 .env.* 一并覆盖）
    if (verdict.drop && verdict.reason === SHARE_DROP_REASON.CREDENTIAL) {
      throw new Error(`PreUploadGuardError: 本地脱敏检测未通过！发现凭据文件 [${p}]，禁止上传至服务器`);
    }

    // 3. 文本内容深度扫描：复用 logger.redact 的统一凭据模式（含 AWS/Slack/GitLab/
    //    GitHub/Bearer/数据库连接串等），并补齐 PEM 私钥头检测。
    if (containsCredential(entry.content)) {
      throw new Error(`PreUploadGuardError: 本地脱敏检测未通过！在 [${p}] 中发现明文 API 密钥/凭据（Token/私钥/连接串等），已硬阻断上传`);
    }
  }

  return { ok: true, reason: 'passed-sanitized-gate' };
}
