import * as zip from '../vendor/zip.js';
import { convert } from './transform.js';
import { generatePlan } from './plan-preview.js';
import { zipIo, readZipEntryManifest } from './zip-io.js';
import { serializeWorkerError, annotateEntryError } from './error-codec.js';

/**
 * 协作式暂停：主线程收到 `PAUSE` 消息后转成本线程的 `controller.abort()`。
 *
 * 为什么必须由 worker 自持信号：`AbortSignal` **不可 `postMessage`**
 * （`worker-client.js` 侧同样注释过这一点），主线程送不进来，只能送「请求暂停」这条消息。
 * 于是暂停从「主线程 `terminate()` 直接丢弃半成品」变成「worker 自己收尾成合法 zip 再回报」。
 *
 * ⚠️ 必须是 **Map** 而不是单个 `activeId` / `activeController`（2026-12-05 审计）：
 * 一个 Dedicated Worker 会串行处理多条消息，但**消息排队与执行并不互斥** ——
 * 主线程连续发起两个任务时，两个 `CONVERT` 的 `onmessage` 会先后进入。
 * 单一变量会让第二个任务覆盖第一个的 id 与 controller：此时针对第一个任务的
 * `PAUSE` 会被判成「不是当前任务」而**完全失效**（用户点了暂停，任务继续跑到底），
 * 而第一个任务 `finally` 里又把第二个任务的登记清掉 ⇒ 之后任何暂停都失效。
 */
const activeControllers = new Map();

/**
 * Worker 侧统一错误回报：**完整透传结构化字段**。
 *
 * 为什么不能只发 `err.message`（2026-12-05 手机大包实测）：45% 中断时 Worker 抛的
 * 是 `zip 写入失败（N 个条目）：…`，条目名与阶段全在字段里；压成字符串后主线程
 * 只剩一句散文，队列只能显示「转换失败，详见日志」。`serializeWorkerError`
 * 把 `code / stage / entryName / correlationId / context / causeChain / stack`
 * 一并搬过去（可结构化克隆）。
 *
 * @param {unknown} err 原始异常
 * @param {number|string} id 任务 id
 * @param {object} [context] 额外上下文（stage / entryName / code / correlationId / context）
 */
function postError(err, id, context = {}) {
  self.postMessage({
    type: 'ERROR',
    id,
    ...serializeWorkerError(err, context),
  });
}

/**
 * 从消息里取关联 id：主线程按任务生成，Worker 只搬运不自造。
 * 缺失时返回空串（不编造一个假的 id —— 假 id 会让界面上的过滤结果指向别的任务）。
 * @param {unknown} value
 * @returns {string}
 */
function correlationOf(value) {
  return typeof value === 'string' ? value : '';
}

// Dedicated Worker 转换引擎线程
self.onmessage = async (e) => {
  const { type, id, sourceBlob, target, options = {}, correlationId = null } = e.data || {};
  const cid = correlationOf(correlationId);

  if (type === 'PLAN') {
    try {
      const excludedSet = Array.isArray(options.excludedPaths)
        ? new Set(options.excludedPaths)
        : (options.excludedPaths || new Set());

      const plan = await generatePlan(sourceBlob, target, {
        ...options,
        excludedPaths: excludedSet,
        io: zipIo,
      });

      self.postMessage({
        type: 'PLAN_DONE',
        id,
        plan,
      });
    } catch (err) {
      // 规划阶段也会读坏条目：保留 entryName / code / correlationId，
      // 否则「规划失败」永远查不到原因、也无法与触发它的任务对应。
      postError(err, id, { stage: 'worker-plan', correlationId: cid });
    }
  } else if (type === 'PAUSE') {
    // 协作式暂停请求：只中止**这个 id** 对应的任务，别的任务一律不碰。
    // 用 Map 查，故并发多任务时各自独立（旧单一变量会互相覆盖 ⇒ 暂停失效）。
    const controller = activeControllers.get(id);
    if (controller) controller.abort();
  } else if (type === 'CONVERT') {
    const controller = new AbortController();
    activeControllers.set(id, controller);
    const finalizeOnAbort = options.finalizeOnAbort === true;
    // ⚠️ **必须在 try 外声明**：`catch` 里要用它取半成品，而 `const` 是块级作用域 ——
    // 写在 try 内会让 catch 里变成 `ReferenceError: targetWriter is not defined`，
    // 且因为收尾段吞错而**静默退化成「没有半成品」**（2026-09-28 实测：暂停后「跳过 0 项」，
    // 产物完整但增量失效）。同形教训本仓已有：`index.js` 的 `opfsName` 亦为此在 try 外声明。
    let targetWriter = null;
    try {
      targetWriter = new zip.BlobWriter('application/zip');
      const excludedSet = Array.isArray(options.excludedPaths)
        ? new Set(options.excludedPaths)
        : (options.excludedPaths || new Set());

      const report = await convert(sourceBlob, targetWriter, {
        ...options,
        excludedPaths: excludedSet,
        target,
        io: zipIo,
        // `signal` 必须由本线程提供：主线程送不进来（AbortSignal 不可 postMessage）
        signal: controller.signal,
        onProgress: (current, total, filename, crc32) => {
          self.postMessage({
            type: 'PROGRESS',
            id,
            current,
            total,
            filename,
            crc32: crc32 ?? null,
          });
        },
      });

      const resultBlob = await targetWriter.getData();
      self.postMessage({
        type: 'DONE',
        id,
        report: report.toJSON(),
        resultBlob,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        // 中止（暂停）：`finalizeOnAbort` 下 `convert()` 已把已写部分 **close() 成合法 zip**，
        // 这里把半成品与它的条目清单回报主线程（由主线程落盘持久化）。
        //
        // ⚠️ 三条纪律：
        //  ① **不吞错**：拿不到半成品时必须回报原因（`partialError`）——否则主线程只知道
        //     「没有半成品」，排查者无从下手（本仓首轮就踩了：`catch {}` 让原因不可见）。
        //  ② **清单读失败不得连累半成品**：清单只是读数；为一个读数丢掉已经收好的 zip 是本末倒置。
        //  ③ 空包一律视同没有半成品（`size === 0` 没有任何可搬运的字节，留着只会误导）。
        let partialBlob = null;
        let manifest = null;
        let partialError = null;
        if (finalizeOnAbort) {
          try {
            partialBlob = await targetWriter.getData();
          } catch (dataErr) {
            partialError = `getData: ${dataErr?.message ?? dataErr}`;
            partialBlob = null;
          }
          if (partialBlob && !partialBlob.size) {
            partialError = 'empty-partial';
            partialBlob = null;
          }
          if (partialBlob) {
            try {
              manifest = await readZipEntryManifest(partialBlob);
            } catch (manifestErr) {
              manifest = null;
              partialError = `manifest: ${manifestErr?.message ?? manifestErr}`;
            }
          }
        }
        self.postMessage({ type: 'PAUSED', id, partialBlob, manifest, partialError });
      } else {
        // 非中止失败：结构化字段完整透传（含 stage / entryName / code / correlationId / stack）。
        // `annotateEntryError` 只补仍缺的字段，绝不覆盖 `transform.js` 已标注的更精确值。
        postError(annotateEntryError(err, null, 'worker-convert'), id, { correlationId: cid });
      }
    } finally {
      // 只清**本任务**的登记：并发任务的 Map 条目互不干扰。
      // 旧实现 `if (activeId === id)` 在覆盖场景下会把别人的登记清掉。
      activeControllers.delete(id);
    }
  }
};
