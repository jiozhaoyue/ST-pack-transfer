/**
 * 转换任务运行器（续传 / 暂停 / 中止）
 *
 * 2026-11-05 恢复接线：2026-10-27 的工作台重写把 `TaskManager` 与 `task-runtime` 留在
 * core/app 层却没有任何调用点，暂停与真增量续传因此只剩能力、没有入口。
 * 本模块是**唯一接线点**：控制器只把依赖注入进来，不重复实现状态机语义。
 *
 * 设计约束（与 core 的契约，改动前先读）：
 * - 断点必须挂 `onProgress`（`onEntryDone` 只在主线程降级分支触发，浏览器里永不触发）；
 * - 暂停走 `TaskManager.pause()` → abort → Worker 协作式收尾 → `onPaused` → `persistPartial`；
 * - 续传的跳过门是「半成品里真有这条字节」，台账只做 crc 冗余校验；
 * - 跨页面重载：OPFS 半成品仍在，断点清单可用 `readZipEntryManifest()` 从中重建，
 *   故只需在 localStorage 记一条「上次暂停的任务」（见 `readPausedMarker`）。
 */

import {
  TASK_KINDS, TASK_PREFIX, partialNameFor, persistPartial,
  createCheckpointThrottle, attachConversionProgress, convertExitForAbort,
} from './task-runtime.js';
import { readZipEntryManifest } from '../core/zip-io.js';

export const PAUSED_MARKER_KEY = 'st-pack-transfer:pausedTask';

function safeStorage(storage) {
  if (storage) return storage;
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

/** 读取「上次暂停的转换」标记；坏数据一律当没有（不抛错、不阻塞启动）。 */
export function readPausedMarker(storage = null) {
  const store = safeStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(PAUSED_MARKER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.taskId !== 'string' || typeof parsed.pkgId !== 'string') return null;
    return parsed;
  } catch { return null; }
}

export function writePausedMarker(marker, storage = null) {
  const store = safeStorage(storage);
  if (!store) return false;
  try { store.setItem(PAUSED_MARKER_KEY, JSON.stringify(marker)); return true; } catch { return false; }
}

export function clearPausedMarker(storage = null) {
  const store = safeStorage(storage);
  if (!store) return false;
  try { store.removeItem(PAUSED_MARKER_KEY); return true; } catch { return false; }
}

/**
 * 断点 / 半成品 → 续传台账。
 *
 * @param {object|null} checkpoint `TaskManager` 落盘的清单（可能只有旧格式的 `doneEntries`）
 * @param {Array<{name:string,crc32:number|null}>|null} partialEntries 从半成品 zip 实际读出的条目
 * @returns {Map<string, number|null>}
 */
export function buildResumeEntries(checkpoint, partialEntries) {
  const source = Array.isArray(partialEntries) && partialEntries.length
    ? partialEntries
    : (Array.isArray(checkpoint?.partialEntries) ? checkpoint.partialEntries : null);
  if (source) {
    return new Map(
      source
        .filter((entry) => entry && typeof entry.name === 'string')
        .map((entry) => [entry.name, entry.crc32 ?? null]),
    );
  }
  if (checkpoint?.doneEntries && typeof checkpoint.doneEntries === 'object') {
    return new Map(Object.entries(checkpoint.doneEntries));
  }
  return new Map();
}

/**
 * @param {object} deps
 * @param {function(): Promise<import('../core/task-manager.js').TaskManager>} deps.getTaskManager 惰性取状态机
 * @param {function(object): Promise<object>} deps.runConversionTask 即 `worker-client.runConversionTask`
 * @param {{setProgress:function, setTask:function, toast:function}} deps.view
 * @param {object} deps.logger
 * @param {function(string, object=): string} deps.t i18n
 * @param {object} [deps.opfs] `{ tmpHandle, handleToFile, cleanup }`
 * @param {function(): number} [deps.now]
 * @param {function(): number} [deps.random]
 */
export function createConversionRunner({
  getTaskManager,
  runConversionTask,
  view,
  logger,
  t,
  opfs = {},
  storage = null,
  now = Date.now,
  random = Math.random,
} = {}) {
  /** @type {{taskId:string,pkgId:string,target:string,name:string}|null} */
  let paused = null;
  /** @type {{taskId:string,taskManager:object,state:'running'|'paused'}|null} */
  let current = null;
  /**
   * 最近一次进度回调节点（条目名 / 第几条 / 总条数 / 百分比）。
   *
   * 为什么要记：Worker 崩溃（OOM、脚本异常、`messageerror`）时异常里**没有**条目信息，
   * 若不在主线程留一份「最后处理到哪」，用户只能看到「转换失败，详见日志」。
   * @type {{file:string,current:number,total:number,pct:number,at:number}|null}
   */
  let lastActive = null;
  /**
   * 每个任务一条**收尾串行链**。
   *
   * 竞态现场（2026-12-06）：暂停后 Worker 进入 30 秒协作式收尾窗口，`onPaused` 正在写
   * OPFS 半成品；此时用户再点「中止」，`abort()` 会立刻删除同名半成品。
   * 两条路径都写同一个文件 ⇒ 删除可能先完成、写入后完成 ⇒ **中止后残留半成品**，
   * 下次续传会拿它拼出一个「用户已放弃」的包。
   * 故：暂停收尾与中止清理对同一 taskId 必须互斥且**按入口顺序**执行（后到者等前者）。
   * @type {Map<string, Promise<void>>}
   */
  const settleChains = new Map();

  /** 把收尾动作排进该任务的串行链；前序失败不阻断后续（错误各自在调用点处理）。 */
  function enqueueSettle(taskId, action) {
    const prev = settleChains.get(taskId) || Promise.resolve();
    const run = prev.then(action, action);
    const tail = run.catch(() => {});
    settleChains.set(taskId, tail);
    // 链尾完成后清理登记，避免长会话里按 taskId 累积（历史任务 id 不会复用）。
    tail.then(() => {
      if (settleChains.get(taskId) === tail) settleChains.delete(taskId);
    });
    return run;
  }

  const opfsTmpHandle = opfs.tmpHandle;
  const opfsHandleToFile = opfs.handleToFile;
  const opfsCleanup = opfs.cleanup;

  async function readPartial(checkpoint, taskId) {
    const name = checkpoint?.partialOpfsName || partialNameFor(taskId);
    if (!name || typeof opfsTmpHandle !== 'function') return { name, blob: null, entries: null };
    try {
      /* quiet:true —— 读侧对「半成品不存在」是正常探测（无断点=完整重做），不是故障，
         不该在日志里留下 WARN 噪音（2026-11-18）。 */
      const handle = await opfsTmpHandle(name, false, 'fetch-tmp', { quiet: true });
      const blob = handle && typeof opfsHandleToFile === 'function' ? await opfsHandleToFile(handle) : null;
      if (!blob) return { name, blob: null, entries: null };
      let entries = null;
      try { entries = await readZipEntryManifest(blob); } catch { entries = null; }
      return { name, blob, entries };
    } catch (err) {
      logger?.warn?.(`[转换] 半成品读取失败（将完整重做整包）: ${err?.message ?? err}`);
      return { name, blob: null, entries: null };
    }
  }

  function cleanupPartial(name) {
    if (name && typeof opfsCleanup === 'function') {
      try { opfsCleanup(name); } catch { /* 清理失败不影响主流程 */ }
    }
  }

  function emitTask(state, info) {
    paused = state === 'paused' ? { ...info } : (state === null ? null : paused);
    current = state === 'running' ? { ...info, state } : (state === 'paused' ? current : null);
    view?.setTask?.(state === null ? null : { state, label: info?.name || '' });
  }

  /**
   * 跑一次转换。
   *
   * @param {object} p
   * @param {{id:string,name:string}} p.pkg
   * @param {Blob} p.blob
   * @param {string} p.target 布局码 `st|l|tt|pt`
   * @param {object} p.options 传给 `convert()` 的选项（不含续传三项）
   * @param {number} [p.pctBase=3]
   * @param {number} [p.pctSpan=92]
   * @param {{taskId:string}|null} [p.resume] 续传：复用暂停任务的 id
   * @returns {Promise<{report?:object,resultBlob?:Blob,paused?:true,aborted?:true}>}
   */
  async function convert({ pkg, blob, target, options = {}, pctBase = 3, pctSpan = 92, resume = null }) {
    const taskManager = await getTaskManager();
    const suffix = String(random()).slice(2, 6);
    const taskId = resume?.taskId || `${TASK_PREFIX[TASK_KINDS.CONVERT]}${now()}${suffix}`;
    const totalBytes = blob?.size || 0;
    const label = pkg?.name || pkg?.id || '';

    const { signal, onCheckpoint, setPauseCheckpoint } = taskManager.start(taskId, label, {
      resumable: true,
      totalBytes,
    });

    const checkpoint = resume?.taskId ? await readCheckpoint(taskManager, taskId) : null;
    const partial = await readPartial(checkpoint, taskId);
    const entries = buildResumeEntries(checkpoint, partial.entries);
    const maybeCheckpoint = createCheckpointThrottle(onCheckpoint, entries);
    const trackProgress = attachConversionProgress({ doneEntries: entries, maybeCheckpoint });
    if (partial.blob) {
      logger?.info?.(`[转换] 续传 ${taskId}：半成品 ${partial.name} 可用（${entries.size} 条，命中即跳过）`);
    } else if (checkpoint) {
      logger?.warn?.('[转换] 断点存在但半成品不可用 ⇒ 本次完整重做整包（产物仍完整）');
    }

    current = { taskId, pkgId: pkg?.id || '', target, name: label, state: 'running' };
    lastActive = null;
    view?.setTask?.({ state: 'running', label });

    try {
      const outcome = await runConversionTask({
        source: blob,
        target,
        options: {
          ...options,
          signal,
          resumeCrcMap: entries,
          appendFrom: partial.blob,
          finalizeOnAbort: true,
        },
        onProgress: (currentCount, total, filename, crc32) => {
          trackProgress(currentCount, total, filename, crc32);
          // 主线程留一份「最后处理到哪」：Worker 崩溃/超时时异常里没有条目信息，
          // 只能靠这里还原现场（2026-12-06 接线，此前 lastActive 声明后从未赋值）。
          lastActive = {
            file: filename || '',
            current: Number(currentCount) || 0,
            total: Number(total) || 0,
            pct: total > 0 ? pctBase + Math.round((currentCount / total) * pctSpan) : pctBase,
            at: now(),
          };
          view?.setProgress?.(lastActive.pct, t('progress.convertingN', {
            current: currentCount,
            total,
            file: filename ? ` · ${filename}` : '',
          }));
        },
        onPaused: async ({ partialBlob, manifest, partialError }) => enqueueSettle(taskId, () => persistPartial({
          partialBlob,
          manifest,
          partialError,
          taskId,
          target,
          totalBytes,
          setPauseCheckpoint,
          buildCheckpoint: ({ name, partialEntries }) => ({
            partialOpfsName: name,
            target,
            partialEntries,
            // totalEntries 与 task-runtime 同源：是条目数（doneEntries.size / manifest 条数），不是字节数。
            // 曾误填 totalBytes（字节），续传的「数目不符」失效检测据此误判，故改用真实条目数。
            totalEntries: Array.isArray(partialEntries) ? partialEntries.length : 0,
            sourcePkgId: pkg?.id || '',
            sourceName: label,
          }),
        })),
      });

      await taskManager.complete(taskId);
      cleanupPartial(partial.name);
      clearPausedMarker(storage);
      paused = null;
      current = null;
      view?.setTask?.(null);
      return outcome || {};
    } catch (err) {
      const record = readRecord(taskManager, taskId);
      const exit = convertExitForAbort({ err, record });
      if (exit.action === 'paused') {
        // ⚠️ 必须等收尾链落地再返回：调用方拿到 `{paused:true}` 后会立刻写暂停标记并允许用户点续传，
        // 若半成品还在写（大包 OPFS 写入可达数秒），续传会读到**不完整的 zip** ⇒ 台账判空 ⇒ 整包重做
        // （功能不坏但白写），极端情况下以损坏半成品作 appendFrom。
        await enqueueSettle(taskId, async () => {});
        const marker = { taskId, pkgId: pkg?.id || '', target, name: label, at: now() };
        paused = marker;
        writePausedMarker(marker, storage);
        current = { taskId, pkgId: pkg?.id || '', target, name: label, state: 'paused' };
        view?.setTask?.({ state: 'paused', label });
        view?.setProgress?.(0, t('progress.paused'));
        logger?.info?.(t('log.taskPaused'));
        return { paused: true };
      }
      if (exit.action === 'aborted') {
        // 先等暂停收尾落地，再删半成品：反过来的话「删除」可能先完成、写入后完成 ⇒ 中止后残留半成品。
        await enqueueSettle(taskId, async () => {
          await taskManager.abort(taskId).catch?.(() => {});
          cleanupPartial(partial.name);
        });
        clearPausedMarker(storage);
        paused = null;
        current = null;
        view?.setTask?.(null);
        view?.setProgress?.(0, t('progress.aborted'));
        logger?.info?.(t('log.taskAborted'));
        return { aborted: true };
      }
      // Worker 崩溃（OOM / 脚本异常 / messageerror）：异常本身不带条目信息，
      // 用最后一次 onProgress 补齐 entryName 与阶段，让队列诊断能指出「崩在哪个条目」。
      if (err && typeof err === 'object' && err.code === 'WORKER_CRASH' && lastActive?.file) {
        err.entryName = err.entryName || lastActive.file;
        err.lastProgress = { ...lastActive };
        logger?.warn?.(`[转换] Worker 崩溃时最后处理条目：${lastActive.file}`
          + `（${lastActive.current}/${lastActive.total}，约 ${lastActive.pct}%）`);
      }
      current = null;
      paused = null;
      clearPausedMarker(storage);
      view?.setTask?.(null);
      if (typeof taskManager.fail === 'function') {
        try { await taskManager.fail(taskId); } catch { /* 状态机失败不改写原始错误 */ }
      }
      throw err;
    } finally {
      lastActive = null;
    }
  }

  async function readCheckpoint(taskManager, taskId) {
    try {
      if (typeof taskManager.adapter?.load === 'function') {
        return await taskManager.adapter.load(taskId);
      }
    } catch { /* 断点读取失败 = 没有断点 */ }
    return null;
  }

  function readRecord(taskManager, taskId) {
    try {
      if (typeof taskManager.get === 'function') return taskManager.get(taskId);
      return taskManager.tasks?.get?.(taskId) || null;
    } catch { return null; }
  }

  return {
    convert,
    getPaused: () => paused,
    getCurrent: () => current,
    /** 最近一次进度节点（崩溃诊断/排障用，只读快照）。 */
    getLastActive: () => (lastActive ? { ...lastActive } : null),
    /** 暂停当前任务；返回是否真的触发了暂停。 */
    async pause() {
      if (!current || current.state !== 'running') return false;
      const taskManager = await getTaskManager();
      return taskManager.pause(current.taskId);
    },
    /** 中止：暂停态走 abort + 清理；运行态只 abort（收尾由 onPaused/abort 分支处理）。 */
    async abort() {
      if (!current) {
        clearPausedMarker(storage);
        paused = null;
        view?.setTask?.(null);
        return false;
      }
      const taskManager = await getTaskManager();
      const taskId = current.taskId;
      const wasPaused = current.state === 'paused';
      const ok = await taskManager.abort(taskId);
      if (wasPaused) {
        // 已暂停的任务没有在途收尾（暂停时已把 persistPartial 排进串行链并完成），
        // 这里仍走同一条链，保证「写半成品」与「删半成品」永远不交叉。
        await enqueueSettle(taskId, async () => {
          cleanupPartial(partialNameFor(taskId));
        });
        clearPausedMarker(storage);
        paused = null;
        current = null;
        view?.setTask?.(null);
        view?.setProgress?.(0, t('progress.aborted'));
      }
      return ok;
    },
  };
}
