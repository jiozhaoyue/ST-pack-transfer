/**
 * 任务失败诊断与分卷完整性预检（纯逻辑，零 DOM 依赖）。
 *
 * 存在原因：手机导入 `part1` 大包在转换约 45% 时失败，界面只给「转换失败，详见日志」——
 * 用户拿不到阶段、原因与下一步。本模块把底层异常收敛成**结构化诊断**
 * （stage / code / reason / hint / detail），并提供**转换前的分卷齐套预检**与
 * **队列紧凑文案**，让失败在队列条目里直接可读，而不是要求用户去翻日志。
 *
 * 设计约束：
 * - **纯逻辑**：无 DOM、无存储、无导入；Node / Vitest 与 Worker 两侧可直接运行（同源）。
 * - **不猜**：只有拿到 `partTotal > 1`，或自身卷号 > 1（必然存在更小的卷）时才判定缺卷；
 *   仅有 `part1` 且卷总数未知时**不拦截**，只给 `suspected` 标记——否则本工具自身默认文件名
 *   （`{target}_{user}_part1_{datetime}.zip`，单包导出同样带 `part1`）会被误判成缺卷。
 * - **文案短**：reason / hint 是队列单行/双行文案，不用括号堆砌，不把原始堆栈塞给用户。
 */

/** 诊断错误码：下游队列按此映射 i18n key 与处理策略。 */
export const DIAG_CODES = Object.freeze({
  /** 分卷单包缺其它卷（part1 单独导入等）。 */
  SPLIT_MISSING_PART: 'SPLIT_MISSING_PART',
  /** ZIP / zstd 解压、CRC、校验和、条目截断等包体损坏。 */
  CORRUPT_ARCHIVE: 'CORRUPT_ARCHIVE',
  /** IndexedDB / OPFS / 内存等存储配额不足。 */
  STORAGE_QUOTA: 'STORAGE_QUOTA',
  /** Worker 脚本加载失败、崩溃、中止、消息克隆失败。 */
  WORKER_CRASH: 'WORKER_CRASH',
  /** 目标平台 / 目标选项 / 分卷阈值等参数异常。 */
  TARGET_INVALID: 'TARGET_INVALID',
  /** 包体或条目读取失败（文件丢失、不可读、IO 适配器缺失）。 */
  IO_READ_FAILED: 'IO_READ_FAILED',
  /**
   * 包体或条目**写入**失败（创建 writer、写条目、关闭 writer）。
   *
   * 为什么必须与 `IO_READ_FAILED` 分开（2026-12-05 审计）：手机大包 45% 中断的
   * 真实原因绝大多数是**写入侧**（配额耗尽 / OPFS 写失败 / 中央目录损坏），
   * 旧码表把它们一并归成「读写失败」，处理建议给的是「重新导入后再试」——
   * 而重新导入只会把同样的包再写坏一次。分开后 hint 才指向真正该做的事。
   */
  IO_WRITE_FAILED: 'IO_WRITE_FAILED',
  /** 单条目处理失败（解析 / 脱敏 / 路由），已知具体条目名。 */
  ENTRY_FAILED: 'ENTRY_FAILED',
  /** 合成条目（目标 manifest / 扩展清单 / 水印）失败。 */
  SYNTHESIZE_FAILED: 'SYNTHESIZE_FAILED',
  /**
   * 进程级未捕获同步异常（`window.onerror`）。
   *
   * 与 `WORKER_CRASH` 分开：前者是**执行线程崩了**，后者是**本任务的 Worker 崩了**。
   * 合并会让用户被告知「转换进程中断」，而真正的问题是页面里别处抛了异常。
   */
  UNHANDLED_RUNTIME: 'UNHANDLED_RUNTIME',
  /** 进程级未处理的 Promise 拒绝（`window.onunhandledrejection`）。 */
  UNHANDLED_REJECTION: 'UNHANDLED_REJECTION',
  /** 信息不足，无法归入以上分类。 */
  UNKNOWN: 'UNKNOWN',
});

/** 兼容别名（早期接线稿用 ERROR_CODES）；与 DIAG_CODES 同一冻结对象。 */
export const ERROR_CODES = DIAG_CODES;

/** 诊断阶段：调用方传入的 stage 会归一到这里；未知名原样保留，不丢信息。 */
export const TASK_STAGES = Object.freeze({
  PREFLIGHT: 'preflight',
  DETECT: 'detect',
  PLAN: 'plan',
  READ: 'read',
  CONVERT: 'convert',
  WRITE: 'write',
  SPLIT: 'split',
  STORE: 'store',
  WORKER: 'worker',
  UNKNOWN: 'unknown',
});

const KNOWN_CODES = new Set(Object.values(ERROR_CODES));

/** @param {unknown} value */
const isKnownCode = (value) => typeof value === 'string' && KNOWN_CODES.has(value);

/** 进程级未捕获异常的两个码（分类顺序特殊：必须先于文本特征判定，见 classifyTaskError）。 */
const GLOBAL_RUNTIME_CODES = new Set([ERROR_CODES.UNHANDLED_RUNTIME, ERROR_CODES.UNHANDLED_REJECTION]);

/** @param {unknown} value */
const isGlobalRuntimeCode = (value) => typeof value === 'string' && GLOBAL_RUNTIME_CODES.has(value);

/** 每类错误的默认文案：reason 说明发生了什么，hint 说明下一步怎么做。 */
const DEFAULT_TEXT = Object.freeze({
  [DIAG_CODES.SPLIT_MISSING_PART]: Object.freeze({
    reason: '源包缺少分卷',
    hint: '补齐后重新导入',
  }),
  [ERROR_CODES.CORRUPT_ARCHIVE]: Object.freeze({
    reason: '压缩包损坏或解压失败',
    hint: '重新导出源包后重试',
  }),
  [ERROR_CODES.STORAGE_QUOTA]: Object.freeze({
    reason: '存储空间不足',
    hint: '清理工作区后重试',
  }),
  [ERROR_CODES.WORKER_CRASH]: Object.freeze({
    reason: '转换进程中断',
    hint: '重试一次或导出日志',
  }),
  [ERROR_CODES.TARGET_INVALID]: Object.freeze({
    reason: '目标平台或参数不合法',
    hint: '检查目标平台与分卷大小',
  }),
  [ERROR_CODES.IO_READ_FAILED]: Object.freeze({
    reason: '数据包读取失败',
    hint: '重新导入后再试',
  }),
  [ERROR_CODES.IO_WRITE_FAILED]: Object.freeze({
    reason: '产物写入失败',
    hint: '清理空间后重试',
  }),
  [ERROR_CODES.ENTRY_FAILED]: Object.freeze({
    reason: '条目处理失败',
    hint: '重试或导出日志',
  }),
  [ERROR_CODES.SYNTHESIZE_FAILED]: Object.freeze({
    reason: '元数据生成失败',
    hint: '重试或导出日志',
  }),
  [ERROR_CODES.UNHANDLED_RUNTIME]: Object.freeze({
    reason: '页面运行时异常',
    hint: '导出日志后重试',
  }),
  [ERROR_CODES.UNHANDLED_REJECTION]: Object.freeze({
    reason: '后台操作未完成',
    hint: '导出日志后重试',
  }),
  [ERROR_CODES.UNKNOWN]: Object.freeze({
    reason: '未识别的错误',
    hint: '导出日志查看详情',
  }),
});

/* ── 异常文本与分类特征 ───────────────────────────────────────────── */

/**
 * 失败三联引导（`?` 帮助 / 文档站 / 看日志）的**唯一映射真源**。
 *
 * 为什么放在诊断层而不是 UI：同一份失败在不同出口（Toast、任务队列行
 * `.lq-row` / `.lq-error-box`、日志面板）都要给出同一组入口，若各写一份，
 * 一旦增删错误码就会出现「某个出口少了文档链接」这种沉默不一致。
 *
 * 字段语义（冻结）：
 * - `helpTopic`：帮助面板主题，必须能在 `src/shared/kb/features.json` 的
 *   `topic` 里找到（`tooling/kb-verify.mjs` 的 G 可达性检查据此断言）；
 * - `docSlug`：Docs 站页面 slug（不含语言后缀与 `.md`），由
 *   `src/core/upstream-resolver.js` 的 `resolveDocsUrl` 拼成真实 URL，
 *   **本文件绝不出现任何主机名或站点地址**（零硬编码）；
 * - `suggestLog: true` 表示「这个问题必须看日志才定位得了」，UI 据此
 *   在提示里给出「看日志」入口；`false` 表示日志不是必需（但仍可打开）。
 */
export const ERROR_GUIDANCE = Object.freeze({
  [DIAG_CODES.SPLIT_MISSING_PART]: Object.freeze({ helpTopic: 'zone', docSlug: 'restore', suggestLog: false }),
  [DIAG_CODES.CORRUPT_ARCHIVE]: Object.freeze({ helpTopic: 'zone', docSlug: 'formats', suggestLog: true }),
  [DIAG_CODES.STORAGE_QUOTA]: Object.freeze({ helpTopic: 'zone', docSlug: 'storage', suggestLog: false }),
  [DIAG_CODES.WORKER_CRASH]: Object.freeze({ helpTopic: 'log', docSlug: 'queue-and-logs', suggestLog: true }),
  [DIAG_CODES.TARGET_INVALID]: Object.freeze({ helpTopic: 'chart', docSlug: 'convert', suggestLog: false }),
  [DIAG_CODES.IO_READ_FAILED]: Object.freeze({ helpTopic: 'zone', docSlug: 'install', suggestLog: true }),
  [DIAG_CODES.IO_WRITE_FAILED]: Object.freeze({ helpTopic: 'zone', docSlug: 'storage', suggestLog: true }),
  [DIAG_CODES.ENTRY_FAILED]: Object.freeze({ helpTopic: 'zone', docSlug: 'formats', suggestLog: true }),
  [DIAG_CODES.SYNTHESIZE_FAILED]: Object.freeze({ helpTopic: 'log', docSlug: 'queue-and-logs', suggestLog: true }),
  [DIAG_CODES.UNHANDLED_RUNTIME]: Object.freeze({ helpTopic: 'report', docSlug: 'issue-report', suggestLog: true }),
  [DIAG_CODES.UNHANDLED_REJECTION]: Object.freeze({ helpTopic: 'report', docSlug: 'issue-report', suggestLog: true }),
  [DIAG_CODES.UNKNOWN]: Object.freeze({ helpTopic: 'report', docSlug: 'issue-report', suggestLog: true }),
});

/**
 * 取某错误码的三联引导；未知码退回 UNKNOWN 的引导（不返回 null，UI 不必判空）。
 * @param {unknown} code
 * @returns {{helpTopic: string, docSlug: string, suggestLog: boolean}}
 */
export function guidanceForCode(code) {
  const key = isKnownCode(code) ? code : DIAG_CODES.UNKNOWN;
  return ERROR_GUIDANCE[key];
}

/** 认这些字段承载可读错误文本（顺序即拼接顺序）。 */
const TEXT_KEYS = Object.freeze(['message', 'reason', 'error', 'detail', 'statusText']);

/**
 * 把任意 err 形态（Error / DOMException / 字符串 / 普通对象 / 带 cause）
 * 收集成一段可分类的文本。不读 DOM、不做 JSON.stringify（避免循环引用）。
 * @param {unknown} err
 * @param {number} [depth]
 * @returns {string}
 */
function collectErrorText(err, depth = 0) {
  if (err === null || err === undefined || depth > 3) return '';
  if (typeof err === 'string') return err;
  if (typeof err === 'number' || typeof err === 'boolean') return String(err);
  if (typeof err !== 'object') return '';
  const parts = [];
  // name 只在非泛型 'Error' 时计入：'TypeError' / 'QuotaExceededError' 是真特征。
  if (typeof err.name === 'string' && err.name && err.name !== 'Error') parts.push(err.name);
  if (typeof err.code === 'string' || typeof err.code === 'number') {
    const code = String(err.code);
    if (!isKnownCode(code)) parts.push(code);
  }
  for (const key of TEXT_KEYS) {
    const value = err[key];
    if (typeof value === 'string' && value.trim()) parts.push(value);
  }
  if (err.cause && typeof err.cause === 'object') parts.push(collectErrorText(err.cause, depth + 1));
  if (err.error && typeof err.error === 'object') parts.push(collectErrorText(err.error, depth + 1));
  return parts.filter(Boolean).join(' | ');
}

/** 缺卷：分卷清单缺失、分卷不齐。 */
const SPLIT_PATTERNS = Object.freeze([
  /缺少分卷|分卷缺失|缺卷|分卷不齐/,
  /missing\s+(?:split\s+)?part/,
  /split\s*part[^\n]*(?:missing|absent)/,
  /split-manifest[^\n]*(?:missing|缺失)/,
]);

/** 存储配额：IDB / OPFS / 内存不足。 */
const QUOTA_PATTERNS = Object.freeze([
  /quotaexceeded|quota exceeded|ns_error_dom_quota_reached|storage quota/,
  /配额不足|存储空间不足|空间不足|磁盘空间不足|磁盘已满/,
  /enospc|no space left|disk full/,
  /out of memory|allocation failed|array buffer allocation|内存不足/,
]);

/** 包体损坏：解压 / CRC / 校验和 / 截断。 */
const CORRUPT_PATTERNS = Object.freeze([
  /crc|checksum/,
  /invalid signature|not a zip|corrupt|bad archive|end of central directory/,
  /inflate|deflate|zlib|zstd|invalid distance|invalid code|invalid header/,
  /解压失败|压缩包损坏|归档损坏|数据损坏|文件损坏/,
  /unexpected end|unexpected eof|truncat/,
]);

/** 目标异常：平台代码 / 选项 / 分卷阈值 / PT 归档版本。 */
const TARGET_PATTERNS = Object.freeze([
  /convert:\s*target|target\s*必须是/,
  /(?:非法|无效|不支持)\s*(?:目标平台|目标格式|的目标|target)/,
  /unknown\s+target|invalid\s+target|unsupported\s+target/,
  /splitarchiveentries\s*:|thresholdmb|分卷阈值/,
  /不支持的\s*pt\s*归档版本/,
]);

/** Worker 异常：脚本加载、崩溃、克隆失败。 */
const WORKER_PATTERNS = Object.freeze([
  /\[worker-client\]|脚本 404|csp 拦截|模块解析错误/,
  /worker[^\n]*(?:加载失败|崩溃|已终止|无响应|crash|failed|error|terminate)/,
  /messageerror|datacloneerror/,
]);

/** IO 异常：文件缺失 / 不可读 / 适配器缺失。 */
const IO_PATTERNS = Object.freeze([
  /notfound|notreadable|nofile|文件不存在|找不到文件/,
  /读取失败|打开失败|读不到|无法读取|could not be read|unable to read/,
  /openreader|filereader|blob.*null|data source/,
  /enoe|eacces|eperm|io error|read error/,
  /io 适配器/,
]);

/**
 * 写入异常：创建 writer / 写条目 / 关闭 writer 失败。
 *
 * 必须排在 `IO_PATTERNS` **之前**判定：`zip 写入失败（N 个条目）` 与
 * `createWriter` 都同时含「失败」这类通用词，若先过读侧模式会被错归成读取失败，
 * 把用户推向「重新导入」（无效建议），而真正要做的是清理空间 / 换落点。
 */
const WRITE_PATTERNS = Object.freeze([
  /zip 写入失败/,
  // 只认「创建写入器**失败**」的语义，不认 `createWriter` 字面量本身：
  // 「必须提供有效的 io 适配器 (openReader/createWriter)」是**读侧**参数缺失，
  // 匹配字面量会把它错归成写失败（首轮实测踩中）。
  /创建(?:写入器|writer)[^\n]*失败|create\s*writer[^\n]*fail/i,
  /writer\.close[^\n]*fail|writer\s*close[^\n]*fail/i,
  // 只认**明确指向写入对象**的中文措辞：`读取失败` / `打开失败` 属读侧，
  // 泛化的 `保存失败` 会误伤「读取后缓存保存」这类读路径错误。
  /写入失败|写盘失败|落盘失败|写出失败|写入器/,
  /writable stream|writable aborted|stream is locked|stream closed/,
  /failed to write|write failed|write error/,
]);

/** 合成异常：目标 manifest / 扩展清单 / 水印等元数据生成失败。 */
const SYNTHESIZE_PATTERNS = Object.freeze([
  /synthesize|synthesized/,
  /合成(?:条目|失败|清单|元数据|水印)/,
  /manifest[^\n]*(?:生成|合成)[^\n]*失败/,
]);

/** 源包布局无法识别：没有专用错误码，但原因要如实说清，不能冒充「损坏」。 */
const LAYOUT_PATTERNS = Object.freeze([
  /无法识别源包布局/,
  /unknown layout|layout[^\n]*unrecogni/,
]);

/** @param {readonly RegExp[]} patterns @param {string} haystack */
const matchesAny = (patterns, haystack) => patterns.some((re) => re.test(haystack));

/** 阶段别名 → 标准阶段。 */
const STAGE_ALIASES = Object.freeze({
  precheck: TASK_STAGES.PREFLIGHT,
  validate: TASK_STAGES.PREFLIGHT,
  scan: TASK_STAGES.DETECT,
  detecting: TASK_STAGES.DETECT,
  analyze: TASK_STAGES.PLAN,
  planning: TASK_STAGES.PLAN,
  open: TASK_STAGES.READ,
  loading: TASK_STAGES.READ,
  reading: TASK_STAGES.READ,
  transform: TASK_STAGES.CONVERT,
  converting: TASK_STAGES.CONVERT,
  generating: TASK_STAGES.CONVERT,
  writing: TASK_STAGES.WRITE,
  /* 转换管线真实阶段名（`transform.js` / Worker 回报的原值）。
     不补齐它们，`normalizeStage()` 会把每个条目级失败原样保留成自定义阶段，
     阶段兜底分类（STAGE_FALLBACK）就永远不命中 —— 这是「诊断恒为 UNKNOWN」的直接原因。 */
  'open-reader': TASK_STAGES.READ,
  'create-writer': TASK_STAGES.WRITE,
  'entry-read': TASK_STAGES.READ,
  'entry-open': TASK_STAGES.READ,
  'entry-write': TASK_STAGES.WRITE,
  'entry-process': TASK_STAGES.CONVERT,
  'writer-close': TASK_STAGES.WRITE,
  'scan-extensions': TASK_STAGES.PLAN,
  'engine-plan': TASK_STAGES.PLAN,
  'engine-emit': TASK_STAGES.CONVERT,
  synthesize: TASK_STAGES.CONVERT,
  'worker-convert': TASK_STAGES.WORKER,
  'worker-plan': TASK_STAGES.WORKER,
  'worker-load': TASK_STAGES.WORKER,
  'main-thread-convert': TASK_STAGES.CONVERT,
  splitting: TASK_STAGES.SPLIT,
  saving: TASK_STAGES.STORE,
  storing: TASK_STAGES.STORE,
  persisting: TASK_STAGES.STORE,
});

/**
 * 归一阶段名；未知自定义阶段原样返回（lowercase），不丢调用方信息。
 * @param {unknown} stage
 * @returns {string}
 */
function normalizeStage(stage) {
  const raw = typeof stage === 'string' ? stage.trim().toLowerCase() : '';
  if (!raw) return TASK_STAGES.UNKNOWN;
  return STAGE_ALIASES[raw] || raw;
}

/**
 * 阶段兜底分类：只在文本没有任何可识别特征时使用。
 * 仅在语义等价处兜底（read/write→IO、worker→Worker 崩溃），其余一律 UNKNOWN，不猜。
 */
const STAGE_FALLBACK = Object.freeze({
  [TASK_STAGES.READ]: ERROR_CODES.IO_READ_FAILED,
  // 写入阶段的兜底必须是 IO_WRITE_FAILED：旧实现写回 IO_READ_FAILED，
  // 导致「磁盘满 / 配额耗尽」在队列里被显示成「重新导入后再试」。
  [TASK_STAGES.WRITE]: ERROR_CODES.IO_WRITE_FAILED,
  [TASK_STAGES.WORKER]: ERROR_CODES.WORKER_CRASH,
  [TASK_STAGES.PREFLIGHT]: ERROR_CODES.TARGET_INVALID,
});

/** 单行化：折叠所有空白（含换行），避免队列条目里被撑开。 */
function cleanLine(value) {
  return String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim();
}

/** 截断并补省略号；保证返回值长度不超过 max。 */
function truncate(text, max) {
  const value = String(text === null || text === undefined ? '' : text);
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

/** 路径中段省略：保留开头目录与结尾文件名，便于定位又不变成长串。 */
function shortEntryName(name, max = 48) {
  const value = cleanLine(name);
  if (!value) return '';
  if (value.length <= max) return value;
  const head = Math.max(1, Math.ceil((max - 1) / 3));
  const tail = Math.max(1, max - 1 - head);
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/**
 * 组装诊断对象（唯一出口，保证字段齐全且长度可控）。
 * `entryName` 供队列直接展示「卡在哪个文件」，无条目时为 ''（不假造）。
 * `helpTopic` / `docSlug` / `suggestLog` 来自 `ERROR_GUIDANCE`，是失败三联引导的
 * 唯一来源——UI 一律读这三个字段，禁止在界面层另写一张码→链接的表。
 * `correlationId` 由调用方给出（按任务 / 请求生成），跨队列行与日志面板关联过滤用；
 * 未提供时为空串，**不伪造**。
 * @returns {{stage: string, code: string, reason: string, hint: string, detail: string,
 *   entryName: string, correlationId: string, helpTopic: string, docSlug: string, suggestLog: boolean}}
 */
function buildDiagnosis({ stage, code, reason, hint, detail, entryName, correlationId }) {
  const finalCode = isKnownCode(code) ? code : DIAG_CODES.UNKNOWN;
  const fallback = DEFAULT_TEXT[finalCode];
  const guidance = guidanceForCode(finalCode);
  return {
    stage: normalizeStage(stage),
    code: finalCode,
    reason: truncate(cleanLine(reason) || fallback.reason, 96),
    hint: truncate(cleanLine(hint) || fallback.hint, 72),
    detail: truncate(cleanLine(detail), 500),
    entryName: truncate(cleanLine(entryName), 120),
    correlationId: correlationId ? String(correlationId) : '',
    helpTopic: guidance.helpTopic,
    docSlug: guidance.docSlug,
    suggestLog: guidance.suggestLog,
  };
}

/** 取条目名：context 优先（调用方知道的更准），其次 err 上挂的字段。 */
function pickEntryName(err, context) {
  const candidates = [
    context && context.entryName,
    context && context.entry,
    context && context.path,
    err && err.entryName,
    err && err.fileName,
    err && err.path,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 取调用方已经算好的分卷预检结果（inspectSplitCompleteness 的返回值）。 */
function pickSplitInspection(err, context) {
  const candidates = [
    context && context.splitInspection,
    context && context.split,
    err && err.splitInspection,
    err && err.split,
  ];
  for (const value of candidates) {
    if (value && typeof value === 'object' && 'complete' in value) return value;
  }
  return null;
}

/**
 * 中止/暂停判定。**调用方应先过滤**：中止不是失败，不应进失败诊断与队列失败态。
 * 若漏网进入 classifyTaskError，会得到 UNKNOWN + 明确的中止原因，不会冒充数据损坏。
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError') return true;
  if (err.code === 'ABORT_ERR' || err.code === 20) return true;
  return false;
}

/**
 * 把底层异常归类为结构化诊断。
 *
 * @param {unknown} err 原始异常（Error / DOMException / 字符串 / 普通对象均可）
 * @param {string} [stage] 出错阶段，见 TASK_STAGES；缺省取 context.stage 或 'unknown'
 * @param {object} [context] 可选上下文：
 *   - `entryName` 当前条目名
 *   - `splitInspection` inspectSplitCompleteness 的结果（用于直接产出缺卷诊断）
 *   - `stage` 阶段兜底
 * @returns {{stage: string, code: string, reason: string, hint: string, detail: string, entryName: string}}
 */
export function classifyTaskError(err, stage, context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const stageName = normalizeStage(
    (typeof stage === 'string' && stage.trim() ? stage : null)
    || ctx.stage
    || (err && typeof err === 'object' ? err.stage : null),
  );
  const entryName = pickEntryName(err, ctx);
  const raw = cleanLine(collectErrorText(err) || String(err === undefined || err === null ? '' : err));
  const haystack = raw.toLowerCase();
  const baseDetail = entryName ? `entry=${entryName} | ${raw}` : raw;
  const shortEntry = shortEntryName(entryName);
  // 关联 id 来源：调用方显式给出 > 异常自带（跨面板过滤必须两端同源，不许各自造）。
  const correlationId = cleanLine(ctx.correlationId || (err && typeof err === 'object' ? err.correlationId : ''));

  /** 本阶段的诊断出口：统一带上 stage / entryName / 原始明细，避免各分支漏字段。 */
  const mk = (code, reason, hint) => buildDiagnosis({
    stage: stageName, code, reason, hint, detail: baseDetail, entryName, correlationId,
  });
  const defaults = (code) => DEFAULT_TEXT[code];

  // 已诊断过的对象：原样透传，避免二次分类把明确原因洗成 UNKNOWN。
  if (err && typeof err === 'object' && isKnownCode(err.code) && !isGlobalRuntimeCode(err.code)) {
    const fallback = defaults(err.code);
    return buildDiagnosis({
      stage: normalizeStage(err.stage || stageName),
      code: err.code,
      reason: err.reason || fallback.reason,
      hint: err.hint || fallback.hint,
      detail: err.detail || baseDetail,
      entryName,
      correlationId,
    });
  }

  // 0) 进程级未捕获异常：**先于一切文本特征判定**。
  //    这些异常的 message 里常夹带「读取失败」之类字样，若让后面的模式先命中，
  //    用户会被告知「数据包读取失败」，而真相是页面某处代码崩了（G-34 不谎报根因）。
  if (err && typeof err === 'object' && isGlobalRuntimeCode(err.code)) {
    const text = defaults(err.code);
    return buildDiagnosis({
      stage: stageName,
      code: err.code,
      reason: text.reason,
      hint: text.hint,
      detail: baseDetail,
      entryName,
      correlationId,
    });
  }

  if (isAbortError(err)) {
    return mk(DIAG_CODES.UNKNOWN, '任务已暂停或中止', '重新开始任务即可续传');
  }

  // 1) 缺卷：调用方已预检出的结论最可信；其次是异常文本。
  const splitInspection = pickSplitInspection(err, ctx);
  if (splitInspection && splitInspection.complete === false) {
    const missing = Array.isArray(splitInspection.missingParts) ? splitInspection.missingParts : [];
    const missingText = formatPartList(missing);
    const text = defaults(DIAG_CODES.SPLIT_MISSING_PART);
    // 卷号已进 reason 时 hint 只给动作，避免「缺少 part2 补齐 part2」重复。
    const hint = missingText
      ? text.hint
      : (cleanLine(splitInspection.hint) || text.hint);
    return mk(
      DIAG_CODES.SPLIT_MISSING_PART,
      missingText ? `${text.reason} ${missingText}` : text.reason,
      hint,
    );
  }
  if (matchesAny(SPLIT_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.SPLIT_MISSING_PART);
    return mk(DIAG_CODES.SPLIT_MISSING_PART, text.reason, text.hint);
  }

  // 2) 存储配额
  if (matchesAny(QUOTA_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.STORAGE_QUOTA);
    return mk(DIAG_CODES.STORAGE_QUOTA, text.reason, text.hint);
  }

  // 3) 包体损坏（放在 Worker 之前：Worker 内解压失败的真实根因是包坏，不是进程崩）
  if (matchesAny(CORRUPT_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.CORRUPT_ARCHIVE);
    return mk(
      DIAG_CODES.CORRUPT_ARCHIVE,
      shortEntry ? `${text.reason}：${shortEntry}` : text.reason,
      text.hint,
    );
  }

  // 4) 目标 / 选项异常
  if (matchesAny(TARGET_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.TARGET_INVALID);
    return mk(DIAG_CODES.TARGET_INVALID, text.reason, text.hint);
  }

  // 5) Worker 异常
  if (matchesAny(WORKER_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.WORKER_CRASH);
    return mk(DIAG_CODES.WORKER_CRASH, text.reason, text.hint);
  }

  // 6) 写入失败（必须早于 IO 读取判定：两条模式的通用词会互相吞）
  if (matchesAny(WRITE_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.IO_WRITE_FAILED);
    return mk(
      DIAG_CODES.IO_WRITE_FAILED,
      shortEntry ? `${text.reason}：${shortEntry}` : text.reason,
      text.hint,
    );
  }

  // 7) 合成失败
  if (matchesAny(SYNTHESIZE_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.SYNTHESIZE_FAILED);
    return mk(DIAG_CODES.SYNTHESIZE_FAILED, text.reason, text.hint);
  }

  // 8) IO 读取失败
  if (matchesAny(IO_PATTERNS, haystack)) {
    const text = defaults(DIAG_CODES.IO_READ_FAILED);
    return mk(
      DIAG_CODES.IO_READ_FAILED,
      shortEntry ? `${text.reason}：${shortEntry}` : text.reason,
      text.hint,
    );
  }

  // 9) 布局无法识别：有专用原因，不冒充损坏
  if (matchesAny(LAYOUT_PATTERNS, haystack)) {
    return mk(DIAG_CODES.UNKNOWN, '源包布局无法识别', '确认源包完整后重新导入');
  }

  // 10) 阶段兜底，最后才是 UNKNOWN
  const fallbackCode = STAGE_FALLBACK[stageName] || DIAG_CODES.UNKNOWN;
  const fallbackText = defaults(fallbackCode);
  return mk(fallbackCode, fallbackText.reason, fallbackText.hint);
}

/* ── 分卷完整性预检 ───────────────────────────────────────────────── */

/** 文件名里的卷号：分隔符 + part + 可选分隔 + 1~3 位数字（`_part1_` / `-part02.zip`）。 */
const PART_TOKEN_RE = /(?:^|[_\-. ])part[-_ ]?(\d{1,3})(?=[_\-. ]|$)/i;
const PART_TOKEN_RE_G = /(?:^|[_\-. ])part[-_ ]?\d{1,3}(?=[_\-. ]|$)/gi;

/** 正整数字段归一：'3' / 3.7 → 3；非法 / 0 / 负数 → null。 */
function toPositiveInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const int = Math.trunc(num);
  return int > 0 ? int : null;
}

/** 从文件名取卷号。 */
function partIndexFromName(name) {
  const match = String(name || '').match(PART_TOKEN_RE);
  return match ? toPositiveInt(match[1]) : null;
}

/**
 * 分卷组基名：去掉扩展名、卷号 token 与时间戳片段，分隔符统一后比较。
 * 同一分卷批次的 part1 / part2 必须得到同一个 key——而 splitter 的每卷文件名
 * 用的是**各自封卷时刻**（`date: new Date()`），秒级差异不能让同组分家，
 * 故日期与时刻数字一并剥掉。带 splitId 的包以 splitId 为准，不受此影响。
 */
function splitBaseNameOf(name) {
  let value = String(name || '').trim().toLowerCase();
  if (!value) return '';
  value = value.replace(/\.(?:zip|7z|tar|gz|tgz|json)$/i, '');
  value = value.replace(PART_TOKEN_RE_G, '_');
  value = value.replace(/\d{4}[-_.]?\d{2}[-_.]?\d{2}/g, '_');
  value = value.replace(/(?:^|[_\-. ])\d{1,2}(?:[-_.:]?\d{2}){1,2}(?=[_\-. ]|$)/g, '_');
  value = value.replace(/[_\-. ]+/g, '_').replace(/^_+|_+$/g, '');
  return value;
}

/**
 * 描述一个包的分卷属性。metadata > 顶层字段 > 包内清单 > 文件名（后者最弱）。
 * 支持形状：`{ metadata: { isSplitPart, splitId, partIndex, partTotal, splitManifest } }`、
 * 顶层 `{ splitId, partIndex, partTotal }`。
 */
function describeSplitPart(pkg) {
  const safePkg = pkg && typeof pkg === 'object' ? pkg : {};
  const meta = safePkg.metadata && typeof safePkg.metadata === 'object' ? safePkg.metadata : {};
  const manifest = (meta.splitManifest && typeof meta.splitManifest === 'object' && meta.splitManifest)
    || (safePkg.splitManifest && typeof safePkg.splitManifest === 'object' && safePkg.splitManifest)
    || null;
  const name = String(safePkg.name || safePkg.fileName || '');
  const metaIndex = toPositiveInt(meta.partIndex != null ? meta.partIndex : safePkg.partIndex);
  const manifestIndex = manifest ? toPositiveInt(manifest.partIndex) : null;
  const nameIndex = partIndexFromName(name);
  const index = metaIndex !== null ? metaIndex : (manifestIndex !== null ? manifestIndex : nameIndex);
  const total = toPositiveInt(meta.partTotal != null ? meta.partTotal : safePkg.partTotal)
    ?? (manifest ? toPositiveInt(manifest.partTotal) : null);
  const splitId = [
    typeof meta.splitId === 'string' ? meta.splitId : '',
    typeof safePkg.splitId === 'string' ? safePkg.splitId : '',
    manifest && typeof manifest.splitId === 'string' ? manifest.splitId : '',
  ].find((value) => value) || null;
  const flagged = Boolean(meta.isSplitPart)
    || Boolean(splitId)
    || total !== null
    || metaIndex !== null
    || manifestIndex !== null;
  return {
    index,
    total,
    splitId,
    baseName: splitBaseNameOf(name),
    splitCandidate: flagged || nameIndex !== null,
  };
}

/**
 * 两个包是否属于同一分卷组：双方都有 splitId 时**只认 splitId**（最权威）；
 * 任一方缺 splitId 时按去掉卷号与时间戳的基名比对（导入区包通常没有 splitId）。
 * 两者都拿不到时宁可判为不同组——不多算在场卷，避免把缺卷误判成齐套。
 */
function sameSplitGroup(a, b) {
  if (a.splitId && b.splitId) return a.splitId === b.splitId;
  if (a.baseName && b.baseName) return a.baseName === b.baseName;
  return false;
}

/** 卷号列表 → 紧凑中文：`part2`、`part2、part3`、`part1 至 part5`、`part1、part2、part3 等 7 卷`。 */
function formatPartList(parts) {
  const list = Array.isArray(parts)
    ? [...new Set(parts.map(toPositiveInt).filter((n) => n !== null))].sort((a, b) => a - b)
    : [];
  if (!list.length) return '';
  if (list.length === 1) return `part${list[0]}`;
  if (list.length <= 4) return list.map((n) => `part${n}`).join('、');
  const contiguous = list.every((n, i) => i === 0 || n === list[i - 1] + 1);
  if (contiguous) return `part${list[0]} 至 part${list[list.length - 1]}`;
  return `${list.slice(0, 3).map((n) => `part${n}`).join('、')} 等 ${list.length} 卷`;
}

/**
 * 分卷完整性预检：在转换前判断「这是不是一个缺卷的分卷单包」。
 *
 * 判定规则（只在有证据时拦截）：
 * 1. 已知 `partTotal > 1`：1..partTotal 必须全部在场，缺一卷即 `complete:false`；
 * 2. 卷总数未知但自身卷号 > 1：必然缺 1..(卷号-1)，`complete:false`；
 * 3. 卷总数未知且仅见 `part1`：**不拦截**，返回 `complete:true` + `suspected:true`
 *    （本工具单包导出默认文件名也带 part1，硬拦会误伤正常包）。
 *
 * @param {object} pkg 待检包（`{ name, metadata }`；metadata 可含 splitId/partIndex/partTotal/splitManifest）
 * @param {Array<object>} [allPackages] 工作区导入列表；用于找同组卷
 * @returns {{
 *   complete: boolean,
 *   isSplitPart: boolean,
 *   presentParts: number[],
 *   missingParts: number[],
 *   partTotal: number|null,
 *   splitId: string|null,
 *   hint: string,
 *   suspected: boolean,
 * }}
 */
export function inspectSplitCompleteness(pkg, allPackages = []) {
  const self = describeSplitPart(pkg);
  /** 统一出口：保证八个字段齐全，下游不必做存在性判断。 */
  const mk = (fields) => ({
    complete: true,
    isSplitPart: self.splitCandidate,
    presentParts: [],
    missingParts: [],
    partTotal: self.total,
    splitId: self.splitId,
    hint: '',
    suspected: false,
    ...fields,
  });

  if (!self.splitCandidate) return mk({});

  const list = Array.isArray(allPackages) ? allPackages : [];
  const present = new Set();
  if (self.index !== null) present.add(self.index);
  let partTotal = self.total;

  for (const other of list) {
    if (!other || other === pkg) continue;
    const described = describeSplitPart(other);
    if (!described.splitCandidate) continue;
    if (!sameSplitGroup(described, self)) continue;
    if (described.index !== null) present.add(described.index);
    if (partTotal === null && described.total !== null) partTotal = described.total;
  }

  const presentParts = [...present].sort((a, b) => a - b);

  if (partTotal !== null) {
    const missingParts = [];
    for (let i = 1; i <= partTotal; i += 1) {
      if (!present.has(i)) missingParts.push(i);
    }
    if (missingParts.length) {
      return mk({
        complete: false,
        presentParts,
        missingParts,
        partTotal,
        hint: `补齐 ${formatPartList(missingParts)} 后重新导入`,
      });
    }
    return mk({ presentParts, partTotal });
  }

  // 卷总数未知：只有「自身卷号 > 1」能证明前面还有卷，才拦。
  const maxPresent = presentParts.length ? presentParts[presentParts.length - 1] : 0;
  if (maxPresent > 1) {
    const missingParts = [];
    for (let i = 1; i < maxPresent; i += 1) {
      if (!present.has(i)) missingParts.push(i);
    }
    if (missingParts.length) {
      return mk({
        complete: false,
        presentParts,
        missingParts,
        partTotal: null,
        hint: `补齐 ${formatPartList(missingParts)} 后重新导入`,
      });
    }
  }

  // 仅见 part1、卷总数未知：软标记，不拦截（本工具单包导出默认文件名也带 part1）。
  return mk({
    presentParts,
    partTotal: null,
    suspected: self.index === 1 && presentParts.length === 1,
  });
}

/* ── 队列文案 ─────────────────────────────────────────────────────── */

/**
 * 把异常归类并**把诊断字段写回 job**（供 UI 直接渲染）。
 *
 * 为什么这个函数必须在本模块（2026-12-05 审计）：`index.js` 里有一份同名同形的
 * 实现，但它是**应用层私有闭包** —— Worker / Runner / 离线单文件产物都拿不到，
 * 于是「诊断只在主控路径可用」，其它执行路径仍只能显示「转换失败，详见日志」。
 * 本模块是纯逻辑、无 DOM、Worker 侧可直接导入的唯一真源。
 *
 * 签名保持兼容（err, stage, context）：`context.job` 存在时把结果写回 job，
 * 否则仅在返回值里给出诊断对象。
 *
 * 写回的字段名与 UI 侧既有约定逐字一致：
 * `errorStage` / `errorCode` / `errorReason` / `errorHint` / `errorEntry`。
 * 另外写 `errorCorrelationId` / `errorHelpTopic` / `errorDocSlug` / `errorSuggestLog`：
 * 失败三联引导（`?` / 文档站 / 看日志）的数据源，UI 只读不另建表。
 *
 * @param {unknown} err 原始异常
 * @param {string} [stage] 出错阶段
 * @param {object} [context] 诊断上下文，可含 `job` / `entryName` / `splitInspection` / `correlationId`
 * @returns {{stage: string, code: string, reason: string, hint: string, detail: string,
 *   entryName: string, correlationId: string, helpTopic: string, docSlug: string, suggestLog: boolean}}
 */
export function diagnoseJobError(err, stage = TASK_STAGES.UNKNOWN, context = {}) {
  const diag = classifyTaskError(err, stage, context);
  const job = context && typeof context === 'object' ? context.job : null;
  if (job && typeof job === 'object') {
    job.errorStage = diag.stage;
    job.errorCode = diag.code;
    job.errorReason = diag.reason;
    job.errorHint = diag.hint;
    job.errorEntry = diag.entryName;
    job.errorCorrelationId = diag.correlationId;
    job.errorHelpTopic = diag.helpTopic;
    job.errorDocSlug = diag.docSlug;
    job.errorSuggestLog = diag.suggestLog;
  }
  return diag;
}

/** 文案里禁止出现的连接符：单行紧凑断句用「，」或空格，不用括号与分号。 */
const FORBIDDEN_PUNCT = /[（）()；;]/g;

/**
 * 生成任务队列 `.lq-detail` 的紧凑诊断文案：**单行**，形如
 * `源包缺少分卷 part2、part3，补齐后重新导入`。
 * 禁括号与分号，窄屏单行展示不换行；原因在前，建议在后，顺序与排查阅读一致。
 *
 * @param {object|string|null} diag classifyTaskError 的返回值，或直接给一段文本
 * @returns {string}
 */
export function formatQueueErrorText(diag) {
  const fallback = DEFAULT_TEXT[DIAG_CODES.UNKNOWN].reason;
  if (diag === null || diag === undefined) return fallback;
  const single = (value) => cleanLine(value).replace(FORBIDDEN_PUNCT, '，').replace(/，{2,}/g, '，');
  if (typeof diag === 'string') return truncate(single(diag), 120) || fallback;
  if (typeof diag !== 'object') return fallback;

  const code = isKnownCode(diag.code) ? diag.code : DIAG_CODES.UNKNOWN;
  const text = DEFAULT_TEXT[code];
  const reason = truncate(single(diag.reason) || text.reason, 96);
  const hint = truncate(single(diag.hint), 64);
  if (!hint) return reason;
  return truncate(`${reason}，${hint}`, 160);
}
