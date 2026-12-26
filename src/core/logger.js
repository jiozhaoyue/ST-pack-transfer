/**
 * 实时日志与审计系统 (Logger)
 * 支持结构化记录、级别过滤、环形内存缓冲、事件订阅与一键文本导出。
 */

import { APP_VERSION, APP_COMMIT } from './app-version.js';
import { PEM_PRIVATE_KEY_GLOBAL } from './credential-patterns.js';

const MAX_LOG_ENTRIES = 1000;

export const LOG_LEVELS = Object.freeze({
  DEBUG: 'DEBUG',
  INFO: 'INFO',
  WARN: 'WARN',
  ERROR: 'ERROR',
  SUCCESS: 'SUCCESS',
});

/**
 * 级别顺序：只决定**控制台镜像**的阈值，不决定是否入账。
 * 用户 2026-11-17 裁定：所有东西都要进日志（含 debug），默认只开到 warn。
 */
const LEVEL_ORDER = Object.freeze({
  DEBUG: 10,
  INFO: 20,
  SUCCESS: 20,
  WARN: 30,
  ERROR: 40,
});

/** 默认只显示/镜像 WARN 及以上；UI 可切到 debug 查看全部。 */
let currentLevel = 'WARN';

let logCounter = 0;
const logBuffer = [];
const subscribers = new Set();

/**
 * 统一时间戳格式化：`YYYY-MM-DD HH:mm:ss.SSS`。
 *
 * 为什么导出（2026-12-08 去重归一）：`workbench-view.js` 里有一份同形的 `nowTime()`，
 * 两处格式一旦漂移，日志面板与服务端/导出文本的时间就对不上（排序与对账都失效）。
 * 现以本函数为**唯一实现**，视图层改为导入复用。
 *
 * @param {Date} [date]
 * @returns {string}
 */
export function formatTimestamp(date = new Date()) {
  return formatTime(date);
}

function formatTime(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const y = date.getFullYear();
  const mo = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const m = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const ms = pad(date.getMilliseconds(), 3);
  return `${y}-${mo}-${d} ${h}:${m}:${s}.${ms}`;
}

/**
 * 统一脱敏层：日志导出与未来问题报告共用。
 * 只打码真正的秘密载体（URL 凭据、各类 token、Authorization、查询参数令牌、用户目录），
 * 保留包体积数字、条目数量、错误类型名、HTTP 状态码、宿主平台名、插件版本——这些是定位问题必需的。
 * @param {any} text
 * @returns {string}
 */
export function redact(text) {
  let out = text === null || text === undefined ? '' : String(text);
  // 1. URL userinfo：保留协议，替换 user:pass
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]{0,32}:\/\/)[^/@\s]{1,256}@/g, '$1[REDACTED]@');
  // 2. GitHub PAT（含 github_pat_ 细粒度令牌）
  out = out.replace(/\b(?:ghp|github_pat|gho|ghu|ghs)_[A-Za-z0-9_]+/g, '[REDACTED]');
  // 3. GitLab PAT
  out = out.replace(/\bglpat-[A-Za-z0-9_-]+/g, '[REDACTED]');
  // 4. 通用长 token：sk-* / xox[baprs]-* / AKIA<16位>
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]+/g, '[REDACTED]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  // 5. Authorization / Bearer / Basic
  out = out.replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [REDACTED]');
  // 6. 查询参数令牌：保留 ? / & 分隔符与参数名
  out = out.replace(/([?&])(access_token|token|api_key|apikey|password|secret)=[^&\s]+/gi, '$1$2=[REDACTED]');
  // 6b. 查询参数令牌扩展白名单（P1 加固）：refresh_token/id_token/client_secret/sig/signature/accesskey。
  //     独立追加，规则 6 原正则与其 6 个参数名的行为完全不变（只做追加）。
  out = out.replace(/([?&])(refresh_token|id_token|client_secret|sig|signature|accesskey)=[^&\s]+/gi, '$1$2=[REDACTED]');
  // 6c. AWS SigV4 查询串参数（P1 加固 2026-12-08）：参数名带 `X-Amz-` 前缀，
  //     规则 6/6b 的裸 `signature` / `accesskey` 匹配不上（前缀把词界吃掉了）。
  //     预签名 URL 是完整凭据：Signature 可直接复用、Security-Token 是临时会话凭据，
  //     两者都必须打码；Credential 里含 AccessKeyId，同样打码。参数名原样保留便于排障。
  out = out.replace(
    /([?&])(x-amz-signature|x-amz-security-token|x-amz-credential|awsaccesskeyid|aws_secret_access_key|secretaccesskey)=[^&\s]+/gi,
    '$1$2=[REDACTED]',
  );
  // 6d. AWS 长期密钥与 SigV4 键名的**非查询串**形态（P1 加固 2026-12-08）：
  //     JSON（`"xAmzSignature": "dead"` / `"aws_secret_access_key":"wJal"`）、
  //     冒号式（`X-Amz-Signature: dead`）与等号式（`secretAccessKey=wJal`）都覆盖。
  //     键名（含 camelCase / snake_case / 短横线）、引号形态与分隔符间距**原样保留**，
  //     只折叠值 —— 否则日志里的 JSON 会被改写成不可解析的形状。
  //     两轮：先带引号的值（保留成对引号），再裸值。`(?![[])` 避免二次改写已折叠的值。
  const AWS_SECRET_KEY = 'x-?amz-?(?:signature|security-?token|credential)|aws[_-]?secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id|secret[_-]?access[_-]?key';
  out = out.replace(
    new RegExp(`(["']?)\\b(${AWS_SECRET_KEY})\\b\\1(\\s*[:=]\\s*)(["'])([^\\s&"',;}\\]]+)\\4`, 'gi'),
    '$1$2$1$3$4[REDACTED]$4',
  );
  out = out.replace(
    new RegExp(`(["']?)\\b(${AWS_SECRET_KEY})\\b\\1(\\s*[:=]\\s*)(?![[])([^\\s&"',;}\\]]+)`, 'gi'),
    '$1$2$1$3[REDACTED]',
  );
  // 7. Windows 用户目录：保留盘符，替换用户名
  //    VULN-01/02 加固：分隔符兼容单反斜杠 \ 与 JSON 序列化后的双反斜杠 \\（含 / 形态）；
  //    用户名字符集排除路径分隔、引号与换行，使含空格的用户名整体掩掉而非在空格处断开。
  out = out.replace(/\b([A-Za-z]:[\\/]{1,2}Users[\\/]{1,2})[^\\/"\n\r]+/g, '$1[USER]');
  // 8. POSIX 用户目录（VULN-02 加固：用户名段允许空格，止于 / 或行尾/引号）
  out = out.replace(/\/(?:home|Users)\/[^/"\n\r]+/g, '/[USER]');
  // 9. OAuth client_secret=<值>（保留参数名，替换值）
  out = out.replace(/\bclient_secret\s*=\s*[^\s&"']+/gi, 'client_secret=[REDACTED]');
  // 10. password / passwd / secret / pwd 赋值：
  //     - 空格冒号式 `password: Sup3rSecret`（含中文冒号 `password：xxx`）
  //     - JSON 形态 `"password": "Sup3rSecret"`（冒号后带引号与空白）
  //     - 等号式 `password=xxx`（非 URL 查询参数式，查询式已由规则 6 覆盖）
  out = out.replace(/\b(password|passwd|pwd|secret)"?\s*[:：]\s*"?[^\s"'},;]+"?/gi, '$1: [REDACTED]');
  out = out.replace(/\b(password|passwd|pwd)\s*=\s*[^\s&"']+/gi, '$1=[REDACTED]');
  // 10b. 单引号赋值密码（P1 加固）：规则 10 的 [^\s"'},;]+ 排除单引号，
  //      遇到 password: 'xxx' 时字符类在起始 ' 处即停止，整段不匹配而漏网。
  //      独立追加一条兼容单引号闭合的规则，不改变规则 10 原正则。
  out = out.replace(/\b(password|passwd|pwd|secret)\s*[:：]\s*'([^'\n]*)'/gi, '$1: [REDACTED]');
  out = out.replace(/\b(password|passwd|pwd)\s*=\s*'([^'\n]*)'/gi, '$1=[REDACTED]');
  // 11. POSIX /root/ 与 /var/ 下的用户路径：保留前缀，替换其后第一段用户目录名
  out = out.replace(/\/(root|var)\/(?:[^/\s]+)/g, '/$1/[USER]');
  // 12. 常见邮箱地址
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]');
  // 13. Google API Key（P1 加固）：AIza 前缀 + 35 位字母数字/下划线/连字符
  out = out.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]');
  // 14. HuggingFace token（P1 加固）：hf_ 前缀 + ≥30 位字母数字
  out = out.replace(/\bhf_[A-Za-z0-9]{30,}\b/g, '[REDACTED]');
  // 15. JWT 三段式（P1 加固）：eyJ 开头的 base64url 头 . 载荷 . 签名，三段各 ≥8 字符且限 base64url 字符集；
  //     要求 eyJ 前缀 + 三段结构，普通句子中的句点缩写（如 section 3.1415 ends.）不会误伤。
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  // 16. PEM 私钥（P0-1 加固）：正则唯一真源在 credential-patterns.js，
  //     与 sanitize-share.containsCredential 共用同一份模式（消除历史漂移）。
  //     前缀覆盖任意厂商扩展头（含 ENCRYPTED/RSA/EC/DSA/OPENSSH/PGP、PRIVATE KEY BLOCK）；
  //     存在配对 END 行时惰性量词把 BEGIN→END 整块（含 Base64 主体）一并掩蔽；
  //     无 END 的单行场景退化为只掩头行至行尾。
  out = out.replace(PEM_PRIVATE_KEY_GLOBAL, '[REDACTED]');
  return out;
}

/**
 * detail 键名黑名单脱敏（P1 双保险）。
 * 递归遍历对象/数组，把命中秘密键名的值折叠为 '[REDACTED]'。
 * 与 redact() 的分工：redact() 只处理字符串（值形态匹配），本函数只处理对象键值（键名匹配），
 * 两者叠加覆盖「JSON.stringify 后原样进入报告」的 detail 对象。
 *
 * 匹配策略：先把 camelCase / snake_case 键名拆成小写词，再用**精确词集合**匹配，
 * 避免误伤 keyboard / monkey 这类仅含 `key` 子串的正常单词（`key` 必须独立成词才命中）。
 * 循环引用用 WeakSet 检测，嵌套超过 MAX_DEPTH 返回 '[DEEP]' 防爆栈。
 */
const SCRUB_CORE_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd',
  'credential', 'credentials', 'authorization', 'cookie', 'apikey',
  /* AWS SigV4（P1 加固 2026-12-08）：键名拆分后的独立词。
     `xAmzSignature` → x/amz/signature，`X-Amz-Security-Token` → x/amz/security/token（已被 token 覆盖），
     `aws_secret_access_key` → aws/secret/access/key（已被 secret + key 覆盖），
     `SigV4Signature` 之类仍靠 signature。补齐后**不依赖**其它词偶然命中。 */
  'signature', 'sig', 'amz',
]);

/* ── 结构化诊断上下文（correlationId / stage / errorCode / context / causeChain） ──
 *
 * 为什么需要这一层（2026-12-07 审计 §3.1）：
 * 用户可见的 i18n 小白摘要只回答「发生了什么、下一步做什么」，它**必须**与
 * 真正能定位问题的结构化现场并存。旧实现只有 `detail` 一个自由字段，
 * 于是「同一次失败在日志面板与任务队列行里对不上」「跨队列行与日志无法一键关联过滤」
 * 全靠人肉比对 message 文本。
 *
 * 契约（字段名冻结，消费方按名读取）：
 * - `correlationId`：按任务 / 请求生成，日志面板与队列行据此跨面板过滤；
 * - `stage`：TASK_STAGES 之一或调用方自定义阶段名（原样保留，不猜）；
 * - `errorCode`：DIAG_CODES 稳定码（未知值原样保留，由诊断层归一）；
 * - `context`：结构化现场（HTTP status、entryName、partIndex/partTotal、target、durationMs…）；
 * - `causeChain`：err.cause 链的 `{ name, message, code }` 数组，逐层保留到根因；
 * - `stack`：原始堆栈（脱敏导出时仍走 redact，绝不外泄凭据）。
 */
const CONTEXT_MAX_DEPTH = 4;
const CAUSE_CHAIN_MAX = 8;

/** 合并诊断字段的唯一入口：只搬运**本层声明**的字段，不认识的一律不猜。 */
function normalizeDiagFields(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const out = {};
  if (opts.correlationId !== undefined && opts.correlationId !== null && opts.correlationId !== '') {
    out.correlationId = String(opts.correlationId);
  }
  if (typeof opts.stage === 'string' && opts.stage) out.stage = opts.stage;
  if (typeof opts.errorCode === 'string' && opts.errorCode) out.errorCode = opts.errorCode;
  if (opts.context !== undefined && opts.context !== null) out.context = opts.context;
  if (typeof opts.stack === 'string' && opts.stack) out.stack = opts.stack;
  const causeChain = normalizeCauseChain(opts.causeChain !== undefined ? opts.causeChain : opts.cause);
  if (causeChain.length) out.causeChain = causeChain;
  return out;
}

/**
 * 把 `err.cause` 链摊平成数组：逐层保留 `{ name, message, code }`。
 * 为什么不用嵌套对象：嵌套深度不可控（自引用 / 深链），数组天然有界且可直接渲染。
 * 循环引用用 WeakSet 截断，最多 CAUSE_CHAIN_MAX 层，超出不再追加（不编造）。
 */
export function normalizeCauseChain(cause) {
  const chain = [];
  if (cause === undefined || cause === null) return chain;
  const seen = new WeakSet();
  let current = cause;
  while (current !== undefined && current !== null && chain.length < CAUSE_CHAIN_MAX) {
    if (typeof current === 'object') {
      if (seen.has(current)) {
        chain.push({ name: 'Circular', message: '[Circular]', code: '' });
        break;
      }
      seen.add(current);
    }
    if (current instanceof Error || (typeof current === 'object' && typeof current.message === 'string')) {
      chain.push({
        name: String(current.name || 'Error'),
        message: String(current.message || ''),
        code: current.code === undefined || current.code === null ? '' : String(current.code),
      });
      current = current.cause;
      continue;
    }
    // 非 Error 的 cause（字符串 / 数字）：是真实原因就保留，不静默丢弃。
    chain.push({ name: 'Cause', message: String(current), code: '' });
    break;
  }
  return chain;
}

/**
 * 从异常本身抽取可用的诊断字段（调用方没显式给时兜底）。
 * 只读已知字段，`stack` 取自 `err.stack`；不认识的字段不透传（避免把业务对象灌进日志）。
 */
export function diagFieldsFromError(err) {
  if (!err || typeof err !== 'object') return {};
  const out = {};
  if (typeof err.code === 'string' && err.code) out.errorCode = err.code;
  if (typeof err.stage === 'string' && err.stage) out.stage = err.stage;
  if (typeof err.stack === 'string' && err.stack) out.stack = err.stack;
  if (typeof err.correlationId === 'string' && err.correlationId) out.correlationId = err.correlationId;
  // entryName 是排查关键（「卡在哪个文件」），逐字节保留；partIndex/partTotal 同理。
  const context = {};
  for (const key of ['entryName', 'entry', 'path', 'fileName', 'partIndex', 'partTotal', 'target', 'status', 'httpStatus', 'method']) {
    const value = err[key];
    if (value !== undefined && value !== null && value !== '') context[key] = value;
  }
  if (Object.keys(context).length) out.context = context;
  const causeChain = normalizeCauseChain(err.cause);
  if (causeChain.length) out.causeChain = causeChain;
  return out;
}

/**
 * context 归一：保证可 JSON 序列化且深度有界。
 * 超过 CONTEXT_MAX_DEPTH 返回 '[DEEP]' —— 宁可有界截断，也不让一条日志撑爆导出文本。
 */
function normalizeContext(context, depth = 0, seen = new WeakSet()) {
  if (context === undefined || context === null) return null;
  const t = typeof context;
  if (t !== 'object') return context;
  if (depth > CONTEXT_MAX_DEPTH) return '[DEEP]';
  if (seen.has(context)) return '[Circular]';
  seen.add(context);
  try {
    if (Array.isArray(context)) {
      return context.map((item) => normalizeContext(item, depth + 1, seen));
    }
    const out = {};
    for (const key of Object.keys(context)) {
      out[key] = normalizeContext(context[key], depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(context);
  }
}


/** 明确非秘密的组合词：整体命中时不因含 key 子串而误伤。 */
const SCRUB_SAFE_KEYS = new Set(['keyboard', 'monkey', 'keycode', 'keystroke', 'keyname', 'keypath']);

const SCRUB_MAX_DEPTH = 8;

export function scrubDetailKeys(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > SCRUB_MAX_DEPTH) return '[DEEP]';

  const t = typeof value;
  // 原始值不在本函数职责内（redact() 负责字符串）；直接透传。
  if (t !== 'object') return value;

  // 循环引用检测：复用调用方传入的 seen，递归时同一对象再次出现即折叠。
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubDetailKeys(item, seen, depth + 1));
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (isSecretKey(key)) {
        // 只对对象键值折叠：数组/子对象也折叠成标量占位符，避免秘密藏在嵌套结构里。
        out[key] = '[REDACTED]';
      } else {
        out[key] = scrubDetailKeys(child, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** 键名是否为秘密载体：拆 camelCase/snake_case 后按精确核心词命中，避免模糊子串误伤。 */
function isSecretKey(key) {
  const normalized = String(key);
  if (SCRUB_SAFE_KEYS.has(normalized.toLowerCase())) return false;
  // 先在原始大小写上拆 camelCase 边界，再统一小写并按非字母数字切分（_ - 空格）。
  const words = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => SCRUB_CORE_WORDS.has(w))) return true;
  // 'key' 独立成词即命中（api_key / google_api_key / secretAccessKey 等）。
  // keyboard / monkey / keyName / keyPath 因拆不出独立 key 词或被白名单放行，天然不命中。
  return words.includes('key');
}

/**
 * 把任意 detail 规范成可安全 JSON 序列化的结构。
 * - Error 必须带 stack（可选 cause）
 * - Blob/File / ArrayBuffer/TypedArray 提取元信息，避免输出 {}
 * - 循环引用替换为 '[Circular]'
 * - 序列化失败替换为 { unserializable }
 */
function safeDetail(detail, seen = new WeakSet()) {
  if (detail === undefined || detail === null) return null;

  if (detail instanceof Error) {
    // P1-1：Error 也可能被 cause 自引用（e.cause = e），递归前必须先做循环检测，
    // 否则 RangeError 爆栈后被外层 catch 降级为 [unserializable]，message/stack 全丢。
    if (seen.has(detail)) return '[Circular]';
    seen.add(detail);
    try {
      const out = { name: detail.name, message: detail.message, stack: detail.stack };
      if ('cause' in detail && detail.cause !== undefined) {
        out.cause = safeDetail(detail.cause, seen);
      }
      return out;
    } finally {
      seen.delete(detail);
    }
  }

  if (typeof Blob !== 'undefined' && detail instanceof Blob) {
    const out = { kind: 'blob', size: detail.size, type: detail.type };
    if (typeof File !== 'undefined' && detail instanceof File && detail.name) out.name = detail.name;
    return out;
  }

  if (typeof ArrayBuffer !== 'undefined'
    && (detail instanceof ArrayBuffer || ArrayBuffer.isView(detail))) {
    return { kind: 'bytes', byteLength: detail.byteLength };
  }

  const t = typeof detail;
  if (t === 'string' || t === 'number' || t === 'boolean') return detail;
  if (t === 'bigint') return String(detail) + 'n';
  if (t === 'symbol') return String(detail);
  if (t === 'function') return `[Function ${detail.name || 'anonymous'}]`;

  if (seen.has(detail)) return '[Circular]';
  seen.add(detail);
  try {
    if (Array.isArray(detail)) {
      return detail.map((item) => safeDetail(item, seen));
    }
    const out = {};
    for (const key of Object.keys(detail)) {
      out[key] = safeDetail(detail[key], seen);
    }
    return out;
  } catch (err) {
    return { unserializable: String(err) };
  } finally {
    seen.delete(detail);
  }
}

/** 导出文本顶部环境头；所有外部读取都做防御，便于在 Node 测试环境运行。 */
function environmentHeader() {
  let href = '';
  try { href = typeof location !== 'undefined' ? (location.href || '') : ''; } catch { href = ''; }
  const cleanUrl = href.split('?')[0].split('#')[0] || '(unknown)';

  let ua = '';
  try { ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : ''; } catch { ua = ''; }

  let host = '';
  try {
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset) {
      host = document.documentElement.dataset.host || '';
    }
  } catch { host = ''; }
  if (!host && typeof globalThis !== 'undefined') {
    host = globalThis.__STPT_HOST__ || '';
  }

  let db = 'unavailable';
  try { db = (typeof indexedDB !== 'undefined' && indexedDB) ? 'available' : 'unavailable'; } catch { db = 'unavailable'; }

  return [
    '=== ST-pack-transfer log export ===',
    `AppVersion: ${APP_VERSION} (${APP_COMMIT})`,
    `ExportedAt: ${formatTime()}`,
    `Host: ${host || '(unknown)'}`,
    `PageUrl: ${cleanUrl}`,
    `UA: ${ua || '(unknown)'}`,
    `IndexedDB: ${db}`,
    `LogCount: ${logBuffer.length}`,
    '---',
  ].join('\n');
}

/** 构建导出文本；applyRedact=true 时走统一脱敏层。 */
function buildExportText(applyRedact) {
  const lines = [environmentHeader()];
  for (const e of logBuffer) {
    let line = `[${e.timestamp}] [${String(e.level).padEnd(7)}] #${e.id} ${e.message} (t=${e.timeMs})`;
    // 结构化诊断头：跨队列行与日志面板一键关联过滤靠这三个字段，缺一不可。
    const tags = [];
    if (e.correlationId) tags.push(`cid=${e.correlationId}`);
    if (e.stage) tags.push(`stage=${e.stage}`);
    if (e.errorCode) tags.push(`code=${e.errorCode}`);
    if (tags.length) line += ` {${tags.join(' ')}}`;
    if (e.detail !== null && e.detail !== undefined) {
      const normalized = safeDetail(e.detail);
      // P1 双保险：JSON.stringify 之前按键名黑名单递归折叠秘密值，
      // 避免 detail 对象里的 token / password / api_key 等原样进入报告文本。
      const scrubbed = scrubDetailKeys(normalized);
      let detailStr;
      try {
        detailStr = JSON.stringify(scrubbed, null, 2);
      } catch (err) {
        detailStr = JSON.stringify({ unserializable: String(err) });
      }
      if (detailStr === undefined) detailStr = 'null';
      line += `\n  Detail: ${detailStr.replace(/\n/g, '\n  ')}`;
    }
    if (e.context !== null && e.context !== undefined) {
      const scrubbed = scrubDetailKeys(safeDetail(e.context));
      let contextStr;
      try {
        contextStr = JSON.stringify(scrubbed, null, 2);
      } catch (err) {
        contextStr = JSON.stringify({ unserializable: String(err) });
      }
      if (contextStr === undefined) contextStr = 'null';
      line += `\n  Context: ${contextStr.replace(/\n/g, '\n  ')}`;
    }
    if (Array.isArray(e.causeChain) && e.causeChain.length) {
      const chain = e.causeChain
        .map((c) => `${c.name}${c.code ? `(${c.code})` : ''}: ${c.message}`)
        .join(' ⇐ ');
      line += `\n  CauseChain: ${chain}`;
    }
    if (e.stack) {
      line += `\n  Stack: ${String(e.stack).replace(/\n/g, '\n    ')}`;
    }
    lines.push(line);
  }
  const text = lines.join('\n');
  return applyRedact ? redact(text) : text;
}

/**
 * 核心日志单例
 */
function normalizeLevel(value) {
  const upper = String(value || '').toUpperCase();
  return Object.values(LOG_LEVELS).includes(upper) ? upper : 'WARN';
}

function shouldMirror(level) {
  return (LEVEL_ORDER[level] || 0) >= (LEVEL_ORDER[currentLevel] || LEVEL_ORDER.WARN);
}

export const logger = {
  /** 统一脱敏层（与具名导出 redact 同一实现）。 */
  redact,

  /** 设置控制台镜像阈值（DEBUG / INFO / WARN / ERROR）；不影响入账。 */
  setLevel(level) {
    currentLevel = normalizeLevel(level);
    return currentLevel;
  },

  getLevel() {
    return currentLevel;
  },

  /**
   * 记录一条日志
   *
   * 第 4 个参数 `options` 是结构化诊断上下文（字段名冻结，见 normalizeDiagFields）：
   * `{ correlationId, stage, errorCode, context, causeChain | cause, stack }`。
   * 省略时行为与旧实现逐字兼容（只写 detail），既有消费方零改动。
   *
   * @param {'DEBUG'|'INFO'|'WARN'|'ERROR'|'SUCCESS'} level
   * @param {string} message
   * @param {any} [detail]
   * @param {object} [options]
   * @returns {object}
   */
  log(level, message, detail = null, options = null) {
    const normalizedLevel = normalizeLevel(level);
    const diag = normalizeDiagFields(options);
    const entry = {
      id: ++logCounter,
      level: normalizedLevel,
      message: String(message),
      detail: detail ?? null,
      timestamp: formatTime(),
      timeMs: Date.now(),
    };
    // 结构化诊断字段只在**真的存在**时出现：不给既有条目凭空添键（保持快照稳定）。
    if (diag.correlationId) entry.correlationId = diag.correlationId;
    if (diag.stage) entry.stage = diag.stage;
    if (diag.errorCode) entry.errorCode = diag.errorCode;
    if (diag.context !== undefined) entry.context = normalizeContext(diag.context);
    if (diag.causeChain) entry.causeChain = diag.causeChain;
    if (diag.stack) entry.stack = diag.stack;

    // **全部入账**：内存环形缓冲不做级别过滤，切到 debug 后能回看历史。
    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_ENTRIES) {
      logBuffer.shift();
    }

    // 控制台镜像只按阈值输出（默认 WARN；设置可切 DEBUG 看全部）。
    const prefix = `[ST-pack-transfer][${entry.timestamp}][${normalizedLevel}]`;
    if (shouldMirror(normalizedLevel)) {
      const mirrorDetail = entry.context !== undefined
        ? { detail: entry.detail, context: entry.context, causeChain: entry.causeChain, stack: entry.stack }
        : (entry.detail ?? '');
      if (normalizedLevel === LOG_LEVELS.ERROR) {
        console.error(prefix, message, mirrorDetail);
      } else if (normalizedLevel === LOG_LEVELS.WARN) {
        console.warn(prefix, message, mirrorDetail);
      } else if (normalizedLevel === LOG_LEVELS.DEBUG) {
        console.debug(prefix, message, mirrorDetail);
      } else {
        console.log(prefix, message, mirrorDetail);
      }
    }

    // 广播给所有订阅者
    for (const sub of subscribers) {
      try {
        sub(entry);
      } catch (err) {
        console.error('Logger subscriber error:', err);
      }
    }

    return entry;
  },

  debug(message, detail, options) {
    return this.log(LOG_LEVELS.DEBUG, message, detail, options);
  },

  info(message, detail, options) {
    return this.log(LOG_LEVELS.INFO, message, detail, options);
  },

  warn(message, detail, options) {
    return this.log(LOG_LEVELS.WARN, message, detail, options);
  },

  error(message, detail, options) {
    return this.log(LOG_LEVELS.ERROR, message, detail, options);
  },

  success(message, detail, options) {
    return this.log(LOG_LEVELS.SUCCESS, message, detail, options);
  },

  /**
   * 记录一条**异常**，自动携带结构化诊断（errorCode / stage / context / causeChain / stack）。
   *
   * 为什么单独一个方法：全边界捕获点（worker / 网络 / 存储 / 宿主 API）都拿到的是
   * 一个 err 对象，若让每个调用点手写五个字段，必然有遗漏 ⇒ 「什么问题都能抓得到」
   * 就退化成了口号。这里统一从 err 抽取，调用方只补它知道的上下文。
   *
   * @param {unknown} err 任意异常
   * @param {string} message 面向排障的标题（不是用户可见文案）
   * @param {object} [options] 额外诊断字段；`context` 会与从 err 抽出的现场合并
   * @returns {object} 日志条目
   */
  exception(err, message, options = null) {
    const opts = options && typeof options === 'object' ? options : {};
    const fromErr = diagFieldsFromError(err);
    const merged = {
      ...fromErr,
      ...opts,
      context: { ...(fromErr.context || {}), ...(opts.context || {}) },
    };
    return this.log(LOG_LEVELS.ERROR, message, err ?? opts.detail ?? null, merged);
  },

  /**
   * 订阅日志流
   * @param {(entry: object) => void} fn
   * @returns {() => void} 退订函数
   */
  subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  },

  /**
   * 获取所有日志列表（可选级别过滤）
   * @param {string} [filterLevel] 'ALL' | 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS'
   * @returns {Array<object>}
   */
  getEntries(filterLevel = 'ALL') {
    if (!filterLevel || filterLevel === 'ALL') {
      return [...logBuffer];
    }
    return logBuffer.filter((e) => e.level === filterLevel);
  },

  /**
   * 获取日志级别统计
   */
  getStats() {
    let debug = 0;
    let info = 0;
    let warn = 0;
    let error = 0;
    let success = 0;
    for (const e of logBuffer) {
      if (e.level === LOG_LEVELS.DEBUG) debug++;
      else if (e.level === LOG_LEVELS.INFO) info++;
      else if (e.level === LOG_LEVELS.WARN) warn++;
      else if (e.level === LOG_LEVELS.ERROR) error++;
      else if (e.level === LOG_LEVELS.SUCCESS) success++;
    }
    return {
      total: logBuffer.length,
      debug,
      info,
      warn,
      error,
      success,
    };
  },

  /**
   * 清空日志
   */
  clear() {
    logBuffer.length = 0;
    for (const sub of subscribers) {
      try {
        sub({ type: 'CLEAR' });
      } catch {}
    }
  },

  /**
   * 导出全部日志为可读文本（默认脱敏）。
   * 每条保留完整字段：日期时间戳、级别、message、id、timeMs、detail（安全序列化后）。
   * @returns {string}
   */
  exportText() {
    return buildExportText(true);
  },

  /** 同 exportText，显式命名为脱敏导出。 */
  exportRedacted() {
    return buildExportText(true);
  },

  /** 导出未脱敏原文，供开发者本地自查（默认导出仍走 exportText 脱敏）。 */
  exportRaw() {
    return buildExportText(false);
  },

  /**
   * 订阅者数量（生命周期自检用；卸载后必须回到安装前的值）。
   * @returns {number}
   */
  subscriberCount() {
    return subscribers.size;
  },
};

/* ── 全局致命错误捕获（全边界：什么问题都能抓得到） ───────────────────── */

/**
 * 全局错误码：不是任务诊断码，而是「进程级未捕获异常」这一层的稳定标识。
 * 与 DIAG_CODES 分开命名，避免把「运行时崩溃」误当成某个数据包处理失败。
 */
export const GLOBAL_ERROR_CODES = Object.freeze({
  /** `window.onerror`：同步未捕获异常。 */
  UNHANDLED_RUNTIME: 'UNHANDLED_RUNTIME',
  /** `window.onunhandledrejection`：未处理的 Promise 拒绝。 */
  UNHANDLED_REJECTION: 'UNHANDLED_REJECTION',
});

/** 浏览器扩展/油猴注入脚本协议前缀：绝不属于本插件运行时错误。 */
const BROWSER_EXTENSION_PROTOCOLS = [
  'chrome-extension://',
  'moz-extension://',
  'safari-extension://',
  'safari-web-extension://',
  'edge://',
  'extension://',
  'userscript://',
];

/** 宿主模式下归属本插件的 DOM 容器选择器（用于判定资源加载失败是否属于本插件）。 */
export const OWN_DOM_ROOT_SELECTOR = [
  '#st-converter-modal-overlay',
  '#st-pt-tutorial-overlay',
  '#st-pack-transfer-container',
  '#st-pack-transfer-container-2',
  '[data-st-pack-transfer-injected]',
].join(', ');

function inferDefaultBaseUrl() {
  try {
    return new URL('../../', import.meta.url).href;
  } catch {
    return '';
  }
}

function isBrowserExtensionUrl(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return false;
  return BROWSER_EXTENSION_PROTOCOLS.some((proto) => s.includes(proto));
}

function matchesOwnSource(text, baseUrl) {
  const s = String(text || '');
  if (!s) return false;
  if (baseUrl && s.includes(baseUrl)) return true;
  return /(?:^|[/\\])ST-pack-transfer(?:[/\\]|$)/i.test(s);
}

function hasOwnErrorMarker(err) {
  if (!err || typeof err !== 'object') return false;
  const code = String(err.errorCode || err.code || '');
  if (!code) return false;
  return /^(ZIP_|PACK_|PLAN_|RESTORE_|BACKUP_|LAN_|RTC_|STPT_|EXPORT_|IMPORT_|CONVERT_|STORAGE_|HOST_|UNHANDLED_)/.test(code);
}

function isCrossOriginMaskedScriptError(event, isResource) {
  if (isResource) return false;
  const source = String(event?.filename || '').trim();
  const lineno = Number(event?.lineno) || 0;
  const colno = Number(event?.colno) || 0;
  const stack = String(event?.error?.stack || '').trim();
  const message = String(event?.message || event?.error?.message || '').trim();
  return !source && lineno === 0 && colno === 0 && !stack && !event?.error && /^script error\.?$/i.test(message);
}

/**
 * 判定一条全局 `window` `error` 事件是否应该由本插件捕获。
 *
 * 宿主（SillyTavern / Luker 等）页面里同时驻留几十个第三方插件、宿主核心脚本与
 * 浏览器扩展，绝不能把其他插件或跨域扩展抛出的 `Script error.` 截胡成
 * `[ST-pack-transfer][ERROR]` 并弹出本插件异常大弹窗。
 *
 * @param {ErrorEvent|Event|object} event
 * @param {object} [options]
 * @param {boolean} [options.isPlugin=false] 是否运行在宿主插件模式
 * @param {string} [options.baseUrl] 本插件根 URL 前缀（默认按 import.meta.url 推导）
 * @param {string} [options.ownRootSelector] 归属本插件的 DOM 选择器
 * @returns {boolean}
 */
export function shouldCaptureGlobalError(event, options = {}) {
  const isPlugin = Boolean(options.isPlugin);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : inferDefaultBaseUrl();
  const ownRootSelector = typeof options.ownRootSelector === 'string'
    ? options.ownRootSelector
    : OWN_DOM_ROOT_SELECTOR;

  const target = event?.target;
  const isResource = Boolean(!event?.error && target && target !== (typeof window !== 'undefined' ? window : null) && (target.src || target.href));

  // 1) 任何模式下都忽略跨域盲错（`Script error.` 无 source/line/col/stack/error）
  if (isCrossOriginMaskedScriptError(event, isResource)) return false;

  const source = String(event?.filename || event?.error?.fileName || '').trim();
  const stack = String(event?.error?.stack || '').trim();
  const resourceUrl = isResource ? String(target?.src || target?.href || '').trim() : '';

  // 2) 任何模式下都忽略明确来自浏览器扩展协议（且未经过本插件）的错误
  if (!matchesOwnSource(source, baseUrl) && !matchesOwnSource(stack, baseUrl)) {
    if (isBrowserExtensionUrl(source) || isBrowserExtensionUrl(stack) || isBrowserExtensionUrl(resourceUrl)) {
      return false;
    }
  }

  // 3) 独立页 / 离线模式：其余本页同源异常全部捕获
  if (!isPlugin) return true;

  // 4) 宿主插件模式：严格要求归属本插件
  if (isResource) {
    if (matchesOwnSource(resourceUrl, baseUrl)) return true;
    try {
      if (typeof target?.closest === 'function' && target.closest(ownRootSelector)) return true;
    } catch { /* 忽略非法选择器或非 Element 目标 */ }
    return false;
  }

  if (matchesOwnSource(source, baseUrl)) return true;
  if (matchesOwnSource(stack, baseUrl)) return true;
  if (hasOwnErrorMarker(event?.error)) return true;
  return false;
}

/**
 * 判定一条全局 `unhandledrejection` 事件是否应该由本插件捕获。
 *
 * @param {PromiseRejectionEvent|object} event
 * @param {object} [options]
 * @param {boolean} [options.isPlugin=false] 是否运行在宿主插件模式
 * @param {string} [options.baseUrl] 本插件根 URL 前缀
 * @returns {boolean}
 */
export function shouldCaptureGlobalRejection(event, options = {}) {
  const isPlugin = Boolean(options.isPlugin);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : inferDefaultBaseUrl();
  const reason = event?.reason;
  const stack = reason && typeof reason === 'object' ? String(reason.stack || '').trim() : '';

  if (!matchesOwnSource(stack, baseUrl) && isBrowserExtensionUrl(stack)) {
    return false;
  }

  if (!isPlugin) return true;

  if (matchesOwnSource(stack, baseUrl)) return true;
  if (hasOwnErrorMarker(reason)) return true;
  const msg = reason && typeof reason === 'object' ? String(reason.message || '') : String(reason || '');
  if (/ST-pack-transfer/i.test(msg)) return true;
  return false;
}

/** 已安装的全局处理器（重复调用必须幂等；卸载时精确恢复，不误删别人的监听）。 */
let installedGlobalCapture = null;

/**
 * 安装全局 `error` / `unhandledrejection` 捕获，把两个通道接进 `logger.error`。
 *
 * 为什么放在核心 logger 而不是 `index.js`：本仓有三条执行形态（独立 Web /
 * 宿主插件 / 离线单文件），根控制器只覆盖其中一部分入口；把捕获器放在核心层，
 * 任何入口调用一次 `installGlobalErrorCapture()` 即可，不用各自复制一份。
 * **本函数只安装，不自动执行** —— 由根控制器在启动时显式调用一次（签名见下），
 * 这样 Node / Vitest 环境不会凭空多出全局监听（避免污染测试）。
 *
 * 幂等：重复调用返回同一个卸载函数；`target` 不可用时返回 no-op 卸载函数（不抛）。
 *
 * @param {object} [options]
 * @param {object} [options.target] 默认 `globalThis`（浏览器里即 window）
 * @param {string} [options.correlationId] 可选：会话级关联 id，便于把崩溃归到一次导入
 * @param {string} [options.stage] 可选：默认阶段名
 * @returns {() => void} 卸载函数
 */
export function installGlobalErrorCapture(options = {}) {
  if (installedGlobalCapture) return installedGlobalCapture.uninstall;

  const target = options.target
    || (typeof globalThis !== 'undefined' ? globalThis : null);
  if (!target || typeof target.addEventListener !== 'function') {
    return () => {};
  }

  const baseStage = typeof options.stage === 'string' ? options.stage : 'global';
  const baseCid = typeof options.correlationId === 'string' ? options.correlationId : '';
  const filterOpts = {
    isPlugin: Boolean(options.isPlugin),
    baseUrl: typeof options.baseUrl === 'string' ? options.baseUrl : inferDefaultBaseUrl(),
    ownRootSelector: typeof options.ownRootSelector === 'string' ? options.ownRootSelector : OWN_DOM_ROOT_SELECTOR,
  };

  /** `window.onerror` 的五参数形态：message / source / lineno / colno / error。 */
  const onError = (event) => {
    if (!shouldCaptureGlobalError(event, filterOpts)) return;
    const err = event?.error || null;
    const message = event?.message || err?.message || 'Uncaught error';
    const source = event?.filename || err?.fileName || '';
    const line = event?.lineno ?? err?.lineNumber ?? 0;
    const column = event?.colno ?? err?.columnNumber ?? 0;
    logger.error(`[global] 未捕获运行时异常: ${message}`, err || { message, source, line, column }, {
      ...diagFieldsFromError(err),
      errorCode: GLOBAL_ERROR_CODES.UNHANDLED_RUNTIME,
      stage: baseStage,
      correlationId: baseCid || undefined,
      context: {
        ...(diagFieldsFromError(err).context || {}),
        source,
        line,
        column,
        kind: 'window.error',
      },
      stack: typeof err?.stack === 'string' ? err.stack : undefined,
    });
  };

  /** `unhandledrejection`：reason 可能不是 Error（字符串 / 任意值），形态必须兼容。 */
  const onRejection = (event) => {
    if (!shouldCaptureGlobalRejection(event, filterOpts)) return;
    const reason = event?.reason;
    const isErrorLike = reason && typeof reason === 'object';
    const message = (isErrorLike ? (reason.message || reason.name) : String(reason)) || 'Unhandled rejection';
    logger.error(`[global] 未处理的 Promise 拒绝: ${message}`, reason ?? null, {
      ...diagFieldsFromError(isErrorLike ? reason : null),
      errorCode: GLOBAL_ERROR_CODES.UNHANDLED_REJECTION,
      stage: baseStage,
      correlationId: baseCid || undefined,
      context: {
        ...(isErrorLike ? (diagFieldsFromError(reason).context || {}) : {}),
        kind: 'unhandledrejection',
      },
      stack: isErrorLike && typeof reason.stack === 'string' ? reason.stack : undefined,
    });
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);

  const uninstall = () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
    if (installedGlobalCapture && installedGlobalCapture.uninstall === uninstall) {
      installedGlobalCapture = null;
    }
  };

  installedGlobalCapture = { uninstall };
  return uninstall;
}

/**
 * 当前是否已安装全局捕获（供测试与自检断言「不重复安装」）。
 * @returns {boolean}
 */
export function isGlobalErrorCaptureInstalled() {
  return Boolean(installedGlobalCapture);
}
