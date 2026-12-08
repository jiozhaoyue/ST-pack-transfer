/**
 * 错误码与 Worker 错误序列化契约（纯逻辑，零 DOM / 零 Node API）。
 *
 * 存在原因（2026-12-05 手机大包实测）：Worker 内抛出的结构化字段
 * （`code` / `stage` / `entryName` / `stack`）在 `converter-worker.js` 里被压成一句
 * `err.message` 后 `postMessage` 出去，主线程拿到的只剩文本 ⇒
 * 队列只能显示「转换失败，详见日志」，45% 中断停在哪一个文件无人可知。
 *
 * 本模块把「错误码集合」与「跨线程编解码」收成唯一真源：
 * - Worker 侧：`serializeWorkerError(err)` → 可结构化克隆的纯对象；
 * - 主线程侧：`deserializeWorkerError(payload)` → 带 `code/stage/entryName` 的 Error；
 * - 两侧共用同一份 `ERROR_CODES`，不再各写一份字符串。
 *
 * 纪律：
 * 1. **只附加字段，绝不改** `name` / `message` —— 既有 `err.message` 消费方零改动；
 * 2. **不猜**：序列化不认识的值就退化成字符串，反序列化缺字段就不编造；
 * 3. 序列化结果必须**可 `postMessage` 结构化克隆**（只含 string / number / boolean / null）。
 */

/**
 * 稳定错误码集合（唯一真源）。
 *
 * 与 `task-diagnostics.js` 的 `DIAG_CODES` 保持同一套字面量：诊断层负责把任意异常
 * 归类到这些码上，本层负责把它跨线程搬运过去。新增码必须两处同时出现，
 * `test/core-contracts.test.js` 会断言两边集合一致，防止再次漂移。
 */
export const ERROR_CODES = Object.freeze({
  /** 分卷单包缺其它卷。 */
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
  /** 包体或条目写入失败（创建 writer、写条目、关闭 writer）。 */
  IO_WRITE_FAILED: 'IO_WRITE_FAILED',
  /** 单条目处理失败（解析 / 脱敏 / 路由），已知具体条目名。 */
  ENTRY_FAILED: 'ENTRY_FAILED',
  /** 合成条目（manifest / 扩展清单 / 水印）失败。 */
  SYNTHESIZE_FAILED: 'SYNTHESIZE_FAILED',
  /** 进程级未捕获同步异常（`window.onerror`）。 */
  UNHANDLED_RUNTIME: 'UNHANDLED_RUNTIME',
  /** 进程级未处理的 Promise 拒绝（`window.onunhandledrejection`）。 */
  UNHANDLED_REJECTION: 'UNHANDLED_REJECTION',
  /** 信息不足，无法归入以上分类。 */
  UNKNOWN: 'UNKNOWN',
});

const KNOWN_CODES = new Set(Object.values(ERROR_CODES));

/**
 * 判断是否为本模块认识的稳定错误码。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isErrorCode(value) {
  return typeof value === 'string' && KNOWN_CODES.has(value);
}

/**
 * 已知错误码 → 归一后的码；未知值原样返回 `UNKNOWN`（不编造）。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeErrorCode(value) {
  return isErrorCode(value) ? value : ERROR_CODES.UNKNOWN;
}

/**
 * 阶段 → 稳定错误码映射（唯一映射点）。
 *
 * 为什么集中在契约层：`transform.js` 与 Worker / Runner 过去各自写了一份
 * 阶段到码的映射，`writer-close` 在一处是 `IO_WRITE_FAILED`、另一处缺失即
 * 变成 `UNKNOWN`，于是同一次失败在诊断层和队列层显示成两类问题。
 */
export const STAGE_ERROR_CODES = Object.freeze({
  'open-reader': ERROR_CODES.IO_READ_FAILED,
  detect: ERROR_CODES.CORRUPT_ARCHIVE,
  'scan-extensions': ERROR_CODES.IO_READ_FAILED,
  'engine-plan': ERROR_CODES.IO_READ_FAILED,
  'engine-emit': ERROR_CODES.SYNTHESIZE_FAILED,
  'create-writer': ERROR_CODES.IO_WRITE_FAILED,
  'entry-read': ERROR_CODES.IO_READ_FAILED,
  'entry-open': ERROR_CODES.IO_READ_FAILED,
  'entry-process': ERROR_CODES.ENTRY_FAILED,
  'entry-write': ERROR_CODES.IO_WRITE_FAILED,
  'writer-close': ERROR_CODES.IO_WRITE_FAILED,
  synthesize: ERROR_CODES.SYNTHESIZE_FAILED,
  'worker-load': ERROR_CODES.WORKER_CRASH,
  'worker-convert': ERROR_CODES.WORKER_CRASH,
  'worker-plan': ERROR_CODES.WORKER_CRASH,
});

/**
 * 阶段 → 码；未知阶段返回 `null`（交给调用方的文本推断，不硬塞 UNKNOWN）。
 * @param {unknown} stage
 * @returns {string|null}
 */
export function codeForStage(stage) {
  if (typeof stage !== 'string') return null;
  return stage ? (STAGE_ERROR_CODES[stage] || null) : null;
}

/** 从异常里可安全读取字段（getter 可能抛，只是读数不该炸掉收尾流程）。 */
function readField(obj, key) {
  try {
    return obj?.[key];
  } catch {
    return undefined;
  }
}

/** 任意值 → 有界字符串；空值返回 null（不写空串，避免下游把 '' 当有效值）。 */
function boundedString(value, maxLength) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : String(value);
  if (!text) return null;
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

/**
 * 把任意异常序列化成**可 `postMessage` 的结构化负载**。
 *
 * 输出的每个字段都可结构化克隆（纯 string / number / null）：
 * - `error`：消息文本（保留 `err.getMessage` 的观感，既有消费方零改动）；
 * - `errorName`：`err.name`（`TypeError` / `QuotaExceededError` 本身就是分类特征）；
 * - `code` / `stage` / `entryName`：结构化定位字段，缺失即**不写**（不编造）；
 * - `correlationId`：跨线程关联 id（日志面板与队列行据此过滤，Worker 内也必须带上，
 *   否则 Worker 内抛的错在界面上无法与触发它的那次任务对应）；
 * - `context`：边界现场（HTTP status、分片索引、目标平台、阶段耗时…），
 *   **只搬运可克隆的原始值**，深度有界；
 * - `causeChain`：`cause` 链的 `{name,message,code}[]`，逐层保留到根因；
 * - `stack`：截断到 2000 字符 —— 跨线程搬运完整堆栈既无必要也占内存。
 *
 * @param {unknown} err 任意异常（Error / DOMException / 字符串 / 普通对象）
 * @param {object} [context] 调用方已知的上下文（优先级高于 err 自带字段）
 * @param {string} [context.stage] 出错阶段
 * @param {string} [context.entryName] 出错条目名
 * @param {string} [context.code] 显式错误码
 * @param {string} [context.correlationId] 关联 id
 * @param {object} [context.context] 结构化现场
 * @returns {{error: string, errorName?: string, code?: string, stage?: string,
 *   entryName?: string, correlationId?: string, context?: object,
 *   causeChain?: Array<object>, stack?: string}}
 */
export function serializeWorkerError(err, context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};

  // 字符串异常：既要保住原文，也要能挂上下文
  if (typeof err === 'string') {
    const payload = { error: err };
    const code = boundedString(ctx.code, 64);
    const stage = boundedString(ctx.stage, 64);
    const entryName = boundedString(ctx.entryName, 512);
    const correlationId = boundedString(ctx.correlationId, 128);
    if (code) payload.code = code;
    if (stage) payload.stage = stage;
    if (entryName) payload.entryName = entryName;
    if (correlationId) payload.correlationId = correlationId;
    return payload;
  }

  const message = boundedString(readField(err, 'message'), 4000)
    || boundedString(ctx.message, 4000)
    || (err === null || err === undefined ? 'Worker 转换失败' : boundedString(err, 4000))
    || 'Worker 转换失败';

  const payload = { error: message };

  const errorName = boundedString(readField(err, 'name'), 128);
  if (errorName) payload.errorName = errorName;

  // code 优先级：调用方显式给出 > 异常自带（只收已知码，未知值不当成码搬运）
  const explicitCode = boundedString(ctx.code, 64);
  const ownCode = boundedString(readField(err, 'code'), 64);
  const code = explicitCode || (isErrorCode(ownCode) ? ownCode : null);
  if (code) payload.code = code;

  // stage：只接受本模块认识的阶段名或调用方自定义非空串
  const stage = boundedString(ctx.stage, 64) || boundedString(readField(err, 'stage'), 64);
  if (stage) payload.stage = stage;

  const entryName = boundedString(ctx.entryName, 512)
    || boundedString(readField(err, 'entryName'), 512);
  if (entryName) payload.entryName = entryName;

  // 关联 id：调用方显式给出 > 异常自带。两端必须同源，Worker 内不能自行生成新的。
  const correlationId = boundedString(ctx.correlationId, 128)
    || boundedString(readField(err, 'correlationId'), 128);
  if (correlationId) payload.correlationId = correlationId;

  const scene = serializeScene(ctx.context || readField(err, 'context'));
  if (scene) payload.context = scene;

  const causeChain = serializeCauseChain(ctx.cause || readField(err, 'cause'));
  if (causeChain.length) payload.causeChain = causeChain;

  const stack = boundedString(readField(err, 'stack'), 2000);
  if (stack) payload.stack = stack;

  return payload;
}

/** 现场字段深度上限：跨线程负载必须有界，否则一条错误消息可能卡住通道。 */
const SCENE_MAX_DEPTH = 3;

/**
 * 把现场对象序列化成可克隆的纯结构。
 * 只接受 string / number / boolean / null / 数组 / 普通对象；
 * 函数、DOM、Blob 等一律转成描述性字符串（**不静默丢弃**，保住「这里有个东西」的事实）。
 */
export function serializeScene(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return `${String(value)}n`;
  if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (t !== 'object') return String(value);
  if (depth > SCENE_MAX_DEPTH) return '[DEEP]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => serializeScene(item, depth + 1, seen));
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      return { kind: 'blob', size: value.size, type: value.type };
    }
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = serializeScene(value[key], depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** `cause` 链 → 有界的 `{name,message,code}[]`（跨线程只需这三项就够定位）。 */
export function serializeCauseChain(cause, max = 8) {
  const chain = [];
  if (cause === null || cause === undefined) return chain;
  const seen = new WeakSet();
  let current = cause;
  while (current !== null && current !== undefined && chain.length < max) {
    if (typeof current === 'object') {
      if (seen.has(current)) {
        chain.push({ name: 'Circular', message: '[Circular]', code: '' });
        break;
      }
      seen.add(current);
    }
    if (typeof current === 'object' && typeof current.message === 'string') {
      chain.push({
        name: String(current.name || 'Error'),
        message: String(current.message || ''),
        code: current.code === undefined || current.code === null ? '' : String(current.code),
      });
      current = current.cause;
      continue;
    }
    chain.push({ name: 'Cause', message: String(current), code: '' });
    break;
  }
  return chain;
}

/**
 * 把 Worker 回报的 `ERROR` 负载还原成带上下文的 Error。
 *
 * 行为约定（与旧 `worker-client.js` 的 `createWorkerError` 兼容）：
 * - `err.message` = 负载的 `error` 文本（既有消费方零改动）；
 * - `err.code` / `err.stage` / `err.entryName` 只在负载真的带了才写；
 * - `name` 保持 `Error`（不改成 `TypeError` 之类，避免 `err.name === 'AbortError'`
 *   这类既有判断被跨线程形态污染）；
 * - `workerStack` / `workerErrorName` 前缀保留，便于诊断层分辨「Worker 内堆栈」。
 *
 * @param {object} payload Worker 消息负载
 * @param {object} [fallback] 负载缺字段时的兜底（如主线程按文本推断的结果）
 * @param {string} [fallback.code]
 * @param {string} [fallback.stage]
 * @param {string} [fallback.entryName]
 * @returns {Error}
 */
export function deserializeWorkerError(payload, fallback = {}) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const message = boundedString(data.error, 4000) || 'Worker 转换失败';
  const err = new Error(message);

  const code = boundedString(data.code, 64)
    || (isErrorCode(fallback?.code) ? fallback.code : null);
  if (code) err.code = code;

  const stage = boundedString(data.stage, 64) || boundedString(fallback?.stage, 64);
  if (stage) err.stage = stage;

  const entryName = boundedString(data.entryName, 512) || boundedString(fallback?.entryName, 512);
  if (entryName) err.entryName = entryName;

  // 关联 id：Worker 回报优先，其次调用方兜底值。缺一不可——主线程要据它把
  // 「Worker 内抛的错」与「触发它的那次任务」在日志面板里对起来。
  const correlationId = boundedString(data.correlationId, 128)
    || boundedString(fallback?.correlationId, 128);
  if (correlationId) err.correlationId = correlationId;

  // 边界现场：原样还原（已是纯结构，无需再转换），供 logger.exception / 队列详情消费。
  if (data.context && typeof data.context === 'object') err.context = data.context;

  if (Array.isArray(data.causeChain) && data.causeChain.length) {
    err.causeChain = data.causeChain
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        name: String(item.name || 'Error'),
        message: String(item.message || ''),
        code: String(item.code || ''),
      }));
  }

  const workerStack = boundedString(data.stack, 2000);
  if (workerStack) err.workerStack = workerStack;

  const workerErrorName = boundedString(data.errorName, 128);
  if (workerErrorName) err.workerErrorName = workerErrorName;

  return err;
}

/**
 * 给异常补上「出错条目 + 出错阶段 + 稳定错误码」，**只附加、不覆盖、不改消息**。
 *
 * 与旧 `transform.js:annotateEntryError` 行为等价，但码表来自本契约模块，
 * 使 `transform.js` 与 Worker 不再各持一份映射。
 *
 * @param {any} err 原始异常（可能不是 Error 实例）
 * @param {{fileName?: string}|null} entry 当前条目 API
 * @param {string} stage 阶段标识
 * @returns {any} 同一个 err（便于 `throw annotateEntryError(...)`）
 */
export function annotateEntryError(err, entry, stage) {
  if (!err || typeof err !== 'object') return err;
  if (readField(err, 'name') === 'AbortError') return err;
  try {
    const fileName = entry?.fileName;
    if (!err.entryName && typeof fileName === 'string' && fileName) err.entryName = fileName;
    if (!err.stage && stage) err.stage = stage;
    // code 放最后：DOMException 的 code 是只读访问器，赋值会抛（下方 catch 兜住），
    // 不能让它挡住前面更有价值的 entryName / stage 标注。
    if (!err.code && stage) {
      const mapped = codeForStage(stage);
      if (mapped) err.code = mapped;
    }
  } catch { /* 冻结/只读异常对象：上下文补不上也绝不能掩盖原始失败 */ }
  return err;
}
