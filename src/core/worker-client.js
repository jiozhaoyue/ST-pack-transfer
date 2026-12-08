import * as zip from '../vendor/zip.js';
import { convert } from './transform.js';
import { generatePlan } from './plan-preview.js';
import { zipIo, readZipEntryManifest } from './zip-io.js';
import { logger } from './logger.js';
import { createConverterWorker } from './worker-factory.js';
import {
  deserializeWorkerError, isErrorCode, codeForStage,
} from './error-codec.js';

/**
 * 协作式暂停的**有界等待**上限（`L1-MR-7`）。
 *
 * 暂停不再立即 `terminate()`，而是先请 worker 把已写部分收尾成合法半成品再回报。
 * 但它**必须有界**：worker 卡住/收尾过慢时，超时即回落为「硬终止 + 无半成品」——
 * 调用方据此把续传降级成「完整重做」（正确），而不是无限等下去。
 * 兜底不是防御性编程，它是**正确性的一部分**：少了它就会出现「既等不到半成品、又不终止」的挂死。
 */
const PAUSE_FINALIZE_TIMEOUT_MS = 30000;

/**
 * 规划 / 转换的**默认真实进度超时**（毫秒）。
 *
 * `runConversionTask` 早就用 `PAUSE_FINALIZE_TIMEOUT_MS` 给暂停收尾设了界，但
 * 「任务在跑却永远不回报」这条路一直没有界（2026-12-05 审计）：worker 内部死循环、
 * 卡在不可中断的 IO、或线程被浏览器回收而 `error` 事件又没触发时，
 * Promise 永不 settle ⇒ UI 永久「转换中」，用户只能刷新页面。
 *
 * 判据用**滚动静默**（每收到一条消息就重置），不是总时长 —— GB 级包正常转换
 * 可以跑十几分钟，用总时长为界等于误杀正常任务。
 */
const DEFAULT_SILENCE_TIMEOUT_MS = 120000;

let workerInstance = null;
let messageIdCounter = 0;

/**
 * 从底层异常文本推断错误类别（只在 Worker 没有回报结构化字段时兜底）。
 *
 * 为什么需要推断：`converter-worker.js` 目前只回报 `error` 字符串（它不在本次加固的
 * 独占文件内），而真正的失败原因常常藏在文本里（zip 写入失败、EOCD 缺失、CRC 不符、
 * 配额不足）。不推断就只能让上层看到一句没有类别的文本，队列无法分类展示。
 * @param {string} text
 * @returns {string} 稳定错误码
 */
function inferErrorCode(text) {
  const message = String(text || '');
  if (/zip 写入失败/.test(message)) return 'IO_WRITE_FAILED';
  if (/quota|QuotaExceeded|no space|空间不足|配额/i.test(message)) return 'STORAGE_QUOTA';
  if (/(out of memory|allocation failed|内存)/i.test(message)) return 'STORAGE_QUOTA';
  if (/(End of central directory|EOCD|central directory|invalid signature|bad format)/i.test(message)) return 'CORRUPT_ARCHIVE';
  if (/(CRC|invalid compressed|invalid distance|invalid literal|unexpected end|truncated|截断)/i.test(message)) return 'CORRUPT_ARCHIVE';
  return 'UNKNOWN';
}

/**
 * 从 `zip 写入失败（N 个条目）：\n<条目名>: <原因>` 这类汇总消息里取出**第一个**出错条目名。
 * 大包在 45% 中断时，这条信息就是「停在哪个文件」的唯一线索。
 * @param {string} text
 * @returns {string|null}
 */
function inferEntryName(text) {
  const message = String(text || '');
  const matched = message.match(/zip 写入失败（\d+ 个条目）：\r?\n([^\r\n:]+?):\s/);
  if (matched) return matched[1].trim();
  const lazy = message.match(/addLazy\(([^)]+)\)/);
  return lazy ? lazy[1].trim() : null;
}

/**
 * 把 Worker 回报的 `ERROR` 负载还原成带上下文的 Error（向后兼容既有 `error` 字符串）。
 *
 * 字段优先级：Worker 显式回报的 `code`/`stage`/`entryName`/`correlationId`/`context`/`causeChain`
 * > 文本推断 > `fallback` 兜底。
 * 这样即使 `converter-worker.js` 尚未升级，主线程也能拿到类别与条目名；
 * 升级后自动使用更精确的值，无需再改本文件。
 * @param {object} data Worker 消息负载
 * @param {{correlationId?: string}} [fallback] 负载缺字段时的兜底（如本次任务的关联 id）
 * @returns {Error}
 */
function createWorkerError(data, fallback = {}) {
  const text = String(data?.error ?? '');
  // 字段优先级：Worker 显式回报的 code/stage/entryName > 文本推断。
  // 解码器在 `error-codec.js`（与 Worker 侧同一契约），此处只补「推断」这一层，
  // 因为旧版 Worker 可能还没升级、只发字符串。
  return deserializeWorkerError(data, {
    code: data?.code || inferErrorCode(text),
    stage: data?.stage || 'worker-convert',
    entryName: data?.entryName || inferEntryName(text),
    correlationId: fallback?.correlationId || data?.correlationId || '',
  });
}

/**
 * 把 Worker `error` / `messageerror` 事件（脚本 404 / CSP 拦截 / 模块解析失败 / 崩溃）
 * 还原成带上下文的 Error。事件里通常没有 message，故保留可得的脚本位置与原因。
 * @param {string} phase 规划或转换
 * @param {any} [event] 原始事件（可能为空）
 * @returns {Error}
 */
function createWorkerCrashError(phase, event) {
  const detail = [];
  if (event?.message) detail.push(String(event.message));
  if (event?.filename) {
    const at = [event.filename, event.lineno, event.colno].filter((v) => v != null && v !== '').join(':');
    detail.push(`脚本 ${at}`);
  }
  const suffix = detail.length ? `：${detail.join(' · ')}` : '';
  const err = new Error(`[worker-client] Worker 加载失败（脚本 404 / CSP 拦截 / 模块解析错误）${suffix}`);
  err.code = 'WORKER_CRASH';
  err.stage = `${phase}-worker-load`;
  if (event?.message) err.workerStack = String(event.message).slice(0, 2000);
  return err;
}

/**
 * file:// 单文件离线产物标记（`scripts/build-offline.mjs` 注入）。
 *
 * 离线产物里 Worker **必须**走主线程降级，且必须是**确定**的而不是"碰运气等它失败"：
 * ① `file://` 下 module worker 被 CORS 拒；
 * ② IIFE 单文件产物里 `new URL('./converter-worker.js', import.meta.url)` 无 `import.meta` 可解析。
 * 两条都让 Worker 路径不可用，所以这里**显式**关掉，避免依赖运行期异常。
 */
function isOfflineBuild() {
  return typeof globalThis !== 'undefined' && globalThis.__ST_ZIP_OFFLINE__ === true;
}

function supportsWebWorker() {
  if (isOfflineBuild()) return false;
  return typeof window !== 'undefined' && typeof Worker !== 'undefined';
}

function getWorker() {
  if (!workerInstance && supportsWebWorker()) {
    workerInstance = createConverterWorker();
  }
  return workerInstance;
}

/**
 * 启动异步完全扫描规划任务（支持 Web Worker）
 *
 * @param {object} params
 * @param {Blob|File|string} params.source
 * @param {string} params.target
 * @param {object} [params.options]
 * @param {AbortSignal} [params.signal] 中止信号（**顶层参数**：`options` 里的 signal
 *   不可 `postMessage`，故既不能随 options 传进 worker，也不该被静默忽略）
 * @param {number} [params.timeoutMs] 滚动静默超时（毫秒）；<=0 表示不设界
 * @returns {Promise<object>}
 */
export async function runPlanTask({ source, target, options = {}, signal, timeoutMs } = {}) {
  // 如果在 Node/Vitest 或没有 Worker 环境，执行主线程降级
  if (!supportsWebWorker() || typeof source === 'string') {
    const excludedSet = Array.isArray(options.excludedPaths)
      ? new Set(options.excludedPaths)
      : (options.excludedPaths || new Set());

    return generatePlan(source, target, {
      ...options,
      excludedPaths: excludedSet,
      io: zipIo,
    });
  }

  const silenceLimit = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_SILENCE_TIMEOUT_MS;
  const worker = getWorker();
  const id = ++messageIdCounter;

  // 确保 options.excludedPaths 可通过 postMessage 序列化
  const serializedOptions = {
    ...options,
    excludedPaths: options.excludedPaths instanceof Set
      ? Array.from(options.excludedPaths)
      : options.excludedPaths,
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let silenceTimer = null;
    /* 关联 id：由调用方按任务/请求生成（`options.correlationId`）。
       它必须**随消息传进 Worker**，Worker 内部抛错时才能带上同一个 id 回传——
       否则 Worker 内抛的错在界面上无法与触发它的任务对应（跨面板过滤失效）。 */
    const correlationId = typeof options.correlationId === 'string' ? options.correlationId : '';

    /** 唯一清理出口：监听、超时、signal 三样一起摘，避免悬空回调。 */
    const cleanup = () => {
      if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
      worker.removeEventListener('message', handler);
      worker.removeEventListener('error', onWorkerError);
      worker.removeEventListener('messageerror', onWorkerError);
      signal?.removeEventListener?.('abort', onAbort);
    };

    /** settle 守卫：规划任务同样只能有唯一结论（旧实现 error 路径没有 settled 判断）。 */
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      // 规划失败同样回收线程：死实例留在池子里会让后续所有任务挂死
      try { worker.terminate(); } catch { /* 已终止 */ }
      if (workerInstance === worker) workerInstance = null;
      reject(err);
    };

    /** 滚动静默计时：每收到一条该任务的消息就重置（GB 级包正常规划也可能很久）。 */
    const bumpSilence = () => {
      if (!(silenceLimit > 0)) return;
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        silenceTimer = null;
        const err = new Error(`[worker-client] 规划任务 ${silenceLimit} ms 内无任何进度回报（判断为卡死）`);
        err.code = 'WORKER_CRASH';
        err.stage = 'plan-worker-timeout';
        fail(err);
      }, silenceLimit);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { worker.terminate(); } catch { /* 已终止 */ }
      if (workerInstance === worker) workerInstance = null;
      reject(new DOMException('规划任务已被中止', 'AbortError'));
    };

    const handler = (e) => {
      const data = e.data;
      if (!data || data.id !== id) return;
      bumpSilence();

      if (data.type === 'PLAN_DONE') {
        settle(resolve, data.plan);
      } else if (data.type === 'ERROR') {
        // 规划失败同样带 code / stage / entryName（规划阶段没有条目写出，但可能读坏条目）
        settle(reject, createWorkerError(data, { correlationId }));
      }
    };

    /* 2026-11-18：worker 脚本加载/解析失败（404、CSP 拦截、模块错误）只触发
       error/messageerror 事件、不发 message ⇒ 没有监听时本 Promise 永不 settle，
       UI 永久「规划中」且死实例留在池子里（后续任务全部向死 worker postMessage）。
       对照：暂停路径有 30s 有界兜底（L1-MR-7），这条「worker 从未回话」的路此前零兜底。 */
    const onWorkerError = (event) => {
      // 不再丢掉事件的 message / 脚本位置：崩溃原因本身就是定位信息
      fail(createWorkerCrashError('plan', event));
    };

    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });

    worker.addEventListener('message', handler);
    worker.addEventListener('error', onWorkerError);
    worker.addEventListener('messageerror', onWorkerError);
    bumpSilence();

    /* `postMessage` 可能同步抛（DataCloneError：options 里混进不可克隆对象，
       或 worker 已终止）。旧实现没有 try/catch ⇒ Promise 永不 settle，
       且监听器留在 worker 上、实例也不回收（2026-12-05 审计）。 */
    try {
      worker.postMessage({
        type: 'PLAN',
        id,
        sourceBlob: source,
        target,
        options: serializedOptions,
        /* 关联 id 必须随消息进 Worker：Worker 侧写进错误负载，主线程再原样取回。 */
        correlationId: correlationId || null,
      });
    } catch (err) {
      fail(createWorkerCrashError('plan', { message: `postMessage 失败：${err?.message ?? err}` }));
    }
  });
}

/**
 * 把中止时的半成品交给调用方（**持久化由调用方负责**：Browser 写 OPFS、Node 侧本就在磁盘上）。
 *
 * 失败**绝不上抛**：没有半成品只是「续传会重做整包」（正确的降级），绝不能因此改变暂停语义。
 * @param {object} p
 * @param {function} [p.onPaused]
 * @param {boolean} p.isBlob 产物是否在内存（BlobWriter）还是已写到 p.destination 路径
 * @param {any} p.destination
 */
async function deliverPartial({ onPaused, isBlob, destination }) {
  if (typeof onPaused !== 'function') return;
  try {
    const partialBlob = isBlob ? await destination.getData() : null;
    const manifest = partialBlob ? await readZipEntryManifest(partialBlob) : null;
    await onPaused({ partialBlob, manifest });
  } catch (err) {
    logger.warn('[worker-client] 半成品交付失败（续传将重做整包）:', err);
  }
}

/**
 * 启动异步转换任务（优先 Web Worker 多线程，单测或受限环境自动主线程降级）
 * @param {object} params
 * @param {Blob|File|string} params.source
 * @param {string} params.target
 * @param {object} [params.options]
 * @param {AbortSignal} [params.options.signal] 中止信号（Worker 路径转成协作式暂停消息，主线程路径透传 convert）
 * @param {boolean} [params.options.finalizeOnAbort] 中止时把已写部分收成一个**合法半成品**并交给 `onPaused`
 * @param {Map<string,number>|Object<string,number>} [params.options.resumeCrcMap] 断点续传**台账**
 *   （不再是跳过的充分条件：跳过还要求条目**来自半成品**，见 `transform.js` 的跳过分支）
 * @param {function} [params.onProgress] (current, total, filename, crc32)
 * @param {function} [params.onEntryDone] (源条目名, crc32)——主线程路径直通；Worker 路径由 onProgress 累积
 * @param {function} [params.onPaused] 中止且拿到半成品时回调 `({partialBlob, manifest})`；
 *   **在 reject 之前 await** ⇒ 用户刚暂停就立刻点继续时，半成品已落盘
 * @returns {Promise<{ report: object, resultBlob?: Blob, targetPath?: string }>}
 */
export async function runConversionTask({ source, target, options = {}, onProgress, onEntryDone, onPaused }) {
  // 如果在 Node/Vitest 或没有 Worker 环境，或者传入的是路径字符串，执行同构主线程降级
  if (!supportsWebWorker() || typeof source === 'string') {
    const isBlob = typeof source !== 'string';
    const destination = isBlob ? new zip.BlobWriter('application/zip') : options.targetPath;
    const excludedSet = Array.isArray(options.excludedPaths)
      ? new Set(options.excludedPaths)
      : (options.excludedPaths || new Set());

    /* 主线程降级的断点清单（2026-12-05 审计）。
       旧实现直接返回 `{report, resultBlob, targetPath}`，**没有 doneEntries**；
       而 Worker 路径返回的是 Map。调用方（`conversion-runner` / TaskManager）统一按
       `result.doneEntries` 更新台账 ⇒ 降级路径（Node / Vitest / 离线单文件产物 /
       file:// 打开）永远拿不到断点清单，暂停后无法续传，表现为「每次暂停都重做整包」。
       本实现与 Worker 路径同源：`onEntryDone` 回调逐条累积，返回值形态逐字段一致。 */
    const doneEntries = new Map();
    const trackEntryDone = (name, crc32) => {
      if (typeof name === 'string' && name && crc32 != null) doneEntries.set(name, crc32);
      if (typeof onEntryDone === 'function') onEntryDone(name, crc32);
    };

    try {
      const reportInstance = await convert(source, destination, {
        ...options,
        excludedPaths: excludedSet,
        target,
        io: zipIo,
        onProgress,
        onEntryDone: trackEntryDone,
      });
      const resultBlob = isBlob ? await destination.getData() : null;
      return {
        report: typeof reportInstance.toJSON === 'function' ? reportInstance.toJSON() : reportInstance,
        resultBlob,
        targetPath: isBlob ? null : destination,
        // 形态与 Worker 路径严格一致：调用方无需按环境分支
        doneEntries,
      };
    } catch (err) {
      // 与 Worker 路径**逐字节同构**：中止且开了 finalizeOnAbort ⇒ 交出半成品再上抛 AbortError
      if (err?.name === 'AbortError' && options.finalizeOnAbort) {
        await deliverPartial({ onPaused, isBlob, destination });
      }
      // 主线程降级路径同样保留 code / stage / entryName（transform.js 已带条目名与阶段，
      // 这里只补齐仍缺 code 的异常，绝不覆盖已有值，也不改 name / message）。
      if (err && typeof err === 'object' && err.name !== 'AbortError') {
        try {
          // code 优先用阶段映射（`transform.js` 已按阶段标注 stage），
          // 阶段不认识时才回退文本推断 —— 比旧实现的「只看文本」精确一档。
          if (!err.code) {
            const byStage = codeForStage(err.stage);
            err.code = byStage || inferErrorCode(err.message);
          } else if (!isErrorCode(err.code)) {
            // DOMException 的数字 code / 自定义字符串：保留原值不动，另存稳定码
            if (!err.diagCode) err.diagCode = inferErrorCode(err.message);
          }
          if (!err.stage) err.stage = 'main-thread-convert';
          if (!err.entryName) {
            const inferred = inferEntryName(err.message);
            if (inferred) err.entryName = inferred;
          }
        } catch { /* 冻结/只读异常：补不上也不能掩盖原始失败 */ }
      }
      throw err;
    }
  }

  // 浏览器多线程环境：中止走**协作式收尾**（见 PAUSE_FINALIZE_TIMEOUT_MS 的说明），
  // 不再一上来就 terminate() 丢掉半成品。
  const worker = getWorker();
  const id = ++messageIdCounter;
  const finalizeOnAbort = options.finalizeOnAbort === true;
  /* 关联 id：随 CONVERT 一起送进 Worker，Worker 抛错/回报时原样带回（跨线程同源）。 */
  const correlationId = typeof options.correlationId === 'string' ? options.correlationId : '';

  const serializedOptions = {
    ...options,
    excludedPaths: options.excludedPaths instanceof Set
      ? Array.from(options.excludedPaths)
      : options.excludedPaths,
    resumeCrcMap: options.resumeCrcMap instanceof Map
      ? Object.fromEntries(options.resumeCrcMap)
      : (options.resumeCrcMap ?? undefined),
  };
  delete serializedOptions.signal; // AbortSignal 不可 postMessage ⇒ 改送 PAUSE 消息，由 worker 自持信号

  // 主线程累积断点清单（PROGRESS 消息带 crc32；节流落盘由调用方 onCheckpoint 完成）
  const doneEntries = new Map();

  return new Promise((resolve, reject) => {
    let settled = false;
    let pauseTimer = null;
    let silenceTimer = null;
    /** 收到 worker 的 PAUSED 时用它交付半成品；超时兜底会把它清掉 */
    let pauseResolver = null;

    const cleanup = () => {
      if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = null; }
      if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
      // 三类监听都要摘：只摘 message 会留下 error/messageerror 的悬空回调，
      // 后续 worker 加载失败时误触已 settle 任务的那份闭包。
      worker.removeEventListener('message', handler);
      worker.removeEventListener('error', onWorkerError);
      worker.removeEventListener('messageerror', onWorkerError);
      options.signal?.removeEventListener?.('abort', onAbort);
    };

    /**
     * 中止收尾的唯一出口。`partial` 为 null 表示「没有半成品」⇒ 调用方把续传降级为完整重做。
     * terminate 一律执行（有半成品也执行）：绝不把死 worker 留在池子里（`L1-MR-8`）。
     */
    const finishAborted = async (partial) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { worker.terminate(); } catch { /* 已终止 */ }
      // terminate 后该实例不可再用；置空让下一次任务重建，
      // 否则暂停过一次后所有后续任务都向死 worker postMessage 而永久挂起。
      // 仅当实例仍是本任务的那一个才置空：若已被别的任务替换（onWorkerError 先回收并新建），
      // 绝不能把新实例误清掉。
      if (workerInstance === worker) workerInstance = null;
      if (partial && typeof onPaused === 'function') {
        try {
          await onPaused(partial);
        } catch (err) {
          logger.warn('[worker-client] 半成品交付失败（续传将重做整包）:', err);
        }
      }
      reject(new DOMException('转换任务已被中止/暂停', 'AbortError'));
    };

    const onAbort = () => {
      if (settled) return;
      if (!finalizeOnAbort) {
        // 不需要半成品（旧语义）⇒ 直接收尾，行为与改动前一致
        void finishAborted(null);
        return;
      }
      // 有界等待：worker 收尾过慢/卡住 ⇒ 回落为「硬终止 + 无半成品」
      pauseTimer = setTimeout(() => { pauseTimer = null; void finishAborted(null); }, PAUSE_FINALIZE_TIMEOUT_MS);
      pauseResolver = finishAborted;
      try {
        worker.postMessage({ type: 'PAUSE', id });
      } catch {
        void finishAborted(null);
      }
    };
    options.signal?.addEventListener?.('abort', onAbort);

    /**
     * 滚动静默看门狗（2026-12-05 审计）。
     *
     * `error` / `messageerror` 覆盖「线程崩了」，但覆盖不了「线程活着却永不回话」
     * （内部死循环、卡在不可中断 IO、线程被浏览器静默回收而事件未触发）。
     * 那条路上 Promise 永不 settle ⇒ UI 永久「转换中」，只能刷新页面。
     *
     * 用**滚动静默**而不是总时长：GB 级包正常转换可跑十几分钟；总时长为界等于误杀。
     * 只在真的「一条消息都没有」时才判定卡死，并明确标注阶段，便于诊断分类。
     */
    const bumpSilence = () => {
      /* 超时上限来自调用方（`options.timeoutMs`）；缺省用滚动静默默认值。
         注意：`silenceLimit` 是 `runPlanTask` 的局部变量，在此作用域不可见 ——
         首轮实现误用导致 `postMessage` 立刻抛 ReferenceError，整个 Worker 路径
         被误报成「Worker 加载失败」（Node 桩测试当场抓出）。 */
      const rawLimit = options.timeoutMs;
      const limit = Number.isFinite(rawLimit) ? rawLimit : DEFAULT_SILENCE_TIMEOUT_MS;
      if (!(limit > 0) || settled) return;
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        silenceTimer = null;
        if (settled) return;
        settled = true;
        cleanup();
        try { worker.terminate(); } catch { /* 已终止 */ }
        if (workerInstance === worker) workerInstance = null;
        const err = new Error(`[worker-client] 转换任务 ${limit} ms 内无任何进度回报（判断为卡死，已回收线程）`);
        err.code = 'WORKER_CRASH';
        err.stage = 'convert-worker-timeout';
        reject(err);
      }, limit);
    };

    const handler = (e) => {
      const data = e.data;
      if (!data || data.id !== id) return;
      bumpSilence();

      if (data.type === 'PROGRESS') {
        if (data.crc32 != null) doneEntries.set(data.filename, data.crc32);
        if (typeof onProgress === 'function') {
          onProgress(data.current, data.total, data.filename, data.crc32);
        }
      } else if (data.type === 'PAUSED') {
        const resolvePause = pauseResolver;
        pauseResolver = null;
        if (resolvePause) {
          void resolvePause({
            partialBlob: data.partialBlob ?? null,
            manifest: data.manifest ?? null,
            // 半成品不可用时 worker 回报的原因（不吞错：主线程据此可诊断，而不是只看到「没有」）
            partialError: data.partialError ?? null,
          });
        }
      } else if (data.type === 'DONE') {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          report: data.report,
          resultBlob: data.resultBlob,
          doneEntries,
        });
      } else if (data.type === 'ERROR') {
        if (settled) return;
        settled = true;
        cleanup();
        // Worker 内抛错：保留 code / stage / entryName（Worker 显式回报优先，缺失时按文本推断），
        // 同时保留 error 字符串语义 ⇒ 既有 `err.message` 消费方零改动。
        reject(createWorkerError(data, { correlationId }));
      }
    };

    /* 2026-11-18：与 runPlanTask 同源的「worker 从未回话」兜底——脚本加载失败只发
       error/messageerror；不监听则 Promise 永不 settle（UI 永久挂死）、死实例不回收。 */
    const onWorkerError = (event) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { worker.terminate(); } catch { /* 已终止 */ }
      if (workerInstance === worker) workerInstance = null;
      reject(createWorkerCrashError('convert', event));
    };
    worker.addEventListener('error', onWorkerError);
    worker.addEventListener('messageerror', onWorkerError);

    worker.addEventListener('message', handler);

    /* `postMessage` 可能同步抛 `DataCloneError`（`options` 里混进函数 / DOM 节点 /
       不可克隆对象，或 worker 已终止）。旧实现没有 try/catch：
       ① Promise 永不 settle（UI 永久转换中）；② 监听器留在 worker 上；
       ③ 实例不回收，后续任务继续往同一个坏实例投递（2026-12-05 审计）。 */
    try {
      worker.postMessage({
        type: 'CONVERT',
        id,
        sourceBlob: source,
        target,
        options: serializedOptions,
        correlationId: correlationId || null,
      });
      bumpSilence();
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        try { worker.terminate(); } catch { /* 已终止 */ }
        if (workerInstance === worker) workerInstance = null;
        reject(createWorkerCrashError('convert', { message: `postMessage 失败：${err?.message ?? err}` }));
      }
    }
  });
}
