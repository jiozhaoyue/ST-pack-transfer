/**
 * 全宿主统一纯前端同步合成流水线（PULL → MERGE → PUSH）
 *
 * 设计目标（零后端插件、全宿主统一、禁止分别维护）：
 * 1. 所有宿主（Luker / SillyTavern / TauriTavern / PureTavern）共用同一套前端合并引擎：
 *    - 自动识别 `_delta_manifest.json`（增量差量模式）或普通局部包（覆写合并模式）；
 *    - 合并产物自动剔除 `_delta_manifest.json`，避免完整合成包被误判为残缺补丁；
 *    - 增量模式下按 `changes.deleted` 删除已移除条目；
 *    - `settings.json` 自动深合并，避免整文件覆盖清空本机配置；
 *    - 未变更基底条目走 `addLazy` 流式直通 + `waitForRoom()` 背压，防止大包 OOM；
 *    - 支持 `AbortSignal` 随时中止，异常路径一律 `writer.abort()` 绝不留残包。
 * 2. 任意阶段组合 + 可暂停 + 可续跑：
 *    - 支持 `['pull','merge']`（拉完合并出完整包停在导出区，供手动覆盖或一键继续）、
 *      `['merge','push']`、`['pull','merge','push']` 或单阶段执行；
 *    - 每个阶段边界产出可序列化 `checkpoint`（含产物引用与 ST 分项已完成路径集合），
 *      暂停或刷新后可从断点无损续跑，绝不重复已完成阶段或重传已成功条目。
 * 3. 交付策略严格从 `HOST_MATRIX`（`getHostCapabilities`）派生：
 *    - `bulk`（Luker）：整包/分片上传；
 *    - `item`（SillyTavern）：前端分项回灌（支持 `completedPaths` 断点续跑），或停在导出区手动解压覆盖；
 *    - `manual`（TauriTavern / PureTavern）：生成完整包后自动转入 `awaiting-manual` 交接态，提示走宿主原生导入。
 *
 * 本模块属 `src/core/`：零 DOM、零 fetch，副作用全部经 adapters 注入。
 */

import * as zip from '../vendor/zip.js';
import { zipIo } from './zip-io.js';
import { decodeUtf8, encodeJson, parseJsonSafe } from './codec-utils.js';
import { getHostCapabilities } from './host-capabilities.js';
import { DELTA_MANIFEST_ENTRY } from './backup-set.js';
import { logger } from './logger.js';

export const PIPELINE_STAGES = Object.freeze({
  PULL: 'pull',
  MERGE: 'merge',
  PUSH: 'push',
});

export const PIPELINE_STAGE_ORDER = Object.freeze([
  PIPELINE_STAGES.PULL,
  PIPELINE_STAGES.MERGE,
  PIPELINE_STAGES.PUSH,
]);

export const PIPELINE_STATUS = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  AWAITING_MANUAL: 'awaiting-manual',
  DONE: 'done',
  FAILED: 'failed',
});

export const PUSH_STRATEGIES = Object.freeze({
  BULK: 'bulk',
  ITEM: 'item',
  MANUAL: 'manual',
});

export const MERGE_MODES = Object.freeze({
  DELTA: 'delta',
  OVERLAY: 'overlay',
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BACKPRESSURE_EVERY = 64;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 深合并普通对象（用于 settings.json）：
 * - 普通对象递归合并，保留基底独有键；
 * - 数组整体替换（列表语义不可按下标拼合）；
 * - 过滤原型污染键。
 */
export function deepMergePlainObject(current, incoming) {
  const base = isPlainObject(current) ? current : {};
  const patch = isPlainObject(incoming) ? incoming : {};
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key) || value === undefined) continue;
    const prev = out[key];
    if (isPlainObject(value) && isPlainObject(prev)) {
      out[key] = deepMergePlainObject(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isSettingsEntryPath(fileName) {
  const lower = String(fileName || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  return lower === 'settings.json'
    || lower === 'data/settings.json'
    || lower === 'data/default-user/settings.json';
}

function normalizeEntryPath(fileName) {
  return String(fileName || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function checkAbort(signal, message = '同步合并任务已暂停/取消') {
  if (signal?.aborted) {
    throw new DOMException(message, 'AbortError');
  }
}

/**
 * 按唯一真源 `HOST_MATRIX` 解析目标宿主的推送策略（禁止按平台名硬编码分叉）。
 * @param {string} platform
 * @returns {'bulk'|'item'|'manual'}
 */
export function resolveHostPushStrategy(platform) {
  const cap = getHostCapabilities(platform);
  if (cap.bulkRestore === true) return PUSH_STRATEGIES.BULK;
  if (cap.itemRestore === true) return PUSH_STRATEGIES.ITEM;
  return PUSH_STRATEGIES.MANUAL;
}

/**
 * 归一用户勾选的阶段组合，保持 `pull → merge → push` 拓扑顺序。
 * @param {string[]} stages
 * @returns {string[]}
 */
export function normalizePipelineStages(stages) {
  const wanted = new Set(Array.isArray(stages) ? stages : PIPELINE_STAGE_ORDER);
  return PIPELINE_STAGE_ORDER.filter((s) => wanted.has(s));
}

/**
 * 全宿主统一前端合并引擎（支持增量补丁 `.delta.zip` 与普通局部覆写包）。
 *
 * 相比旧版仅限 Luker 的合并实现，统一补齐四项关键语义：
 * 1. 自动剥离 `_delta_manifest.json`，合并后的完整包不再携带补丁标记；
 * 2. 自动应用 `_delta_manifest.json` 里的 `changes.deleted`（可由 `applyDeletes:false` 关闭）；
 * 3. `settings.json` 自动深合并，避免整文件覆写清空基底设置；
 * 4. 基底未变条目走 `addLazy` 流式直通 + 背压 + `AbortSignal`，防止大包 OOM 与半成品泄漏。
 *
 * @param {Blob|File|string} baseArchive 宿主基准包（完整包）
 * @param {Blob|File|string} incomingArchive 导出区选中的目标格式包（增量补丁或局部包）
 * @param {object} [options]
 * @param {number} [options.compressionLevel=5]
 * @param {boolean} [options.applyDeletes=true] 是否按增量清单删除 `changes.deleted` 条目
 * @param {boolean} [options.deepMergeSettings=true] 是否对 `settings.json` 做深合并
 * @param {string} [options.baseSha256=''] 已知基底 sha256（可选，用于核对补丁 `baseSha256`）
 * @param {(current:number, total:number, fileName:string)=>void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{
 *   resultBlob: Blob,
 *   updatedCount: number,
 *   preservedCount: number,
 *   deletedCount: number,
 *   totalCount: number,
 *   mode: 'delta'|'overlay',
 *   settingsMerged: boolean,
 *   manifest: object|null,
 *   baseFingerprintMatch: boolean|null
 * }>}
 */
export async function mergeArchivesUnified(baseArchive, incomingArchive, {
  compressionLevel = 5,
  applyDeletes = true,
  deepMergeSettings = true,
  baseSha256 = '',
  onProgress = null,
  signal = null,
} = {}) {
  checkAbort(signal);
  logger.info('启动全宿主统一前端合并 (Unified Frontend Archive Merge)...');

  let baseReader = null;
  let incomingReader = null;
  let writer = null;
  let completed = false;

  try {
    incomingReader = await zipIo.openReader(incomingArchive);
    baseReader = await zipIo.openReader(baseArchive);

    // 1. 扫描 incoming 中央目录，并提取可选的 `_delta_manifest.json`
    const incomingMap = new Map();
    let manifest = null;
    for await (const entry of incomingReader.entries()) {
      checkAbort(signal);
      const norm = normalizeEntryPath(entry.fileName);
      if (norm === DELTA_MANIFEST_ENTRY) {
        const raw = await entry.read();
        manifest = parseJsonSafe(decodeUtf8(raw instanceof Uint8Array ? raw : new Uint8Array(raw)));
        continue;
      }
      incomingMap.set(entry.fileName, entry);
    }

    const mode = manifest ? MERGE_MODES.DELTA : MERGE_MODES.OVERLAY;
    const deletedSet = new Set();
    if (mode === MERGE_MODES.DELTA && applyDeletes !== false && Array.isArray(manifest?.changes?.deleted)) {
      for (const p of manifest.changes.deleted) {
        const norm = normalizeEntryPath(p);
        if (norm) deletedSet.add(norm);
      }
    }

    let baseFingerprintMatch = null;
    if (manifest?.baseSha256 && baseSha256) {
      baseFingerprintMatch = String(manifest.baseSha256).toLowerCase() === String(baseSha256).toLowerCase();
    }

    const writerTarget = new zip.BlobWriter('application/zip');
    writer = await zipIo.createWriter(writerTarget, { level: compressionLevel });

    let updatedCount = 0;
    let preservedCount = 0;
    let deletedCount = 0;
    let settingsMerged = false;
    let processed = 0;
    const processedIncoming = new Set();
    const totalEstimate = Math.max(1, (baseReader.totalEntries ?? 0) + incomingMap.size);

    // 2. 遍历基底包：按 deletedSet 删除、按 incomingMap 覆写/深合并、其余流式直通保留
    for await (const baseEntry of baseReader.entries()) {
      checkAbort(signal);
      const filename = baseEntry.fileName;
      const normName = normalizeEntryPath(filename);

      if (normName === DELTA_MANIFEST_ENTRY) {
        baseEntry.skip?.();
        continue;
      }

      if (deletedSet.has(normName) && !incomingMap.has(filename)) {
        baseEntry.skip?.();
        deletedCount += 1;
        processed += 1;
        onProgress?.(processed, totalEstimate, filename);
        continue;
      }

      if (incomingMap.has(filename)) {
        const incEntry = incomingMap.get(filename);
        processedIncoming.add(filename);
        if (deepMergeSettings !== false && isSettingsEntryPath(filename)) {
          const [baseBytes, incBytes] = await Promise.all([baseEntry.read(), incEntry.read()]);
          const baseObj = parseJsonSafe(decodeUtf8(baseBytes instanceof Uint8Array ? baseBytes : new Uint8Array(baseBytes)));
          const incObj = parseJsonSafe(decodeUtf8(incBytes instanceof Uint8Array ? incBytes : new Uint8Array(incBytes)));
          if (isPlainObject(baseObj) && isPlainObject(incObj)) {
            const merged = deepMergePlainObject(baseObj, incObj);
            await writer.add(filename, encodeJson(merged, 2));
            settingsMerged = true;
          } else {
            await writer.add(filename, incBytes);
          }
        } else {
          const incData = await incEntry.read();
          await writer.add(filename, incData);
        }
        updatedCount += 1;
      } else {
        // 基底未变条目：流式直通，不整条读入内存
        if (typeof writer.addLazy === 'function' && typeof baseEntry.openStream === 'function') {
          writer.addLazy(filename, (cb) => {
            baseEntry.openStream().then((stream) => cb(null, stream), (err) => cb(err));
          }, baseEntry.uncompressedSize || 0);
        } else {
          const baseData = await baseEntry.read();
          await writer.add(filename, baseData);
        }
        preservedCount += 1;
      }

      processed += 1;
      onProgress?.(processed, totalEstimate, filename);
      if (processed % BACKPRESSURE_EVERY === 0 && typeof writer.waitForRoom === 'function') {
        await writer.waitForRoom();
      }
    }

    // 3. 写入 incoming 中独有的新增条目
    for (const [filename, incEntry] of incomingMap.entries()) {
      checkAbort(signal);
      if (processedIncoming.has(filename)) continue;
      if (typeof writer.addLazy === 'function' && typeof incEntry.openStream === 'function') {
        writer.addLazy(filename, (cb) => {
          incEntry.openStream().then((stream) => cb(null, stream), (err) => cb(err));
        }, incEntry.uncompressedSize || 0);
      } else {
        const incData = await incEntry.read();
        await writer.add(filename, incData);
      }
      updatedCount += 1;
      processed += 1;
      onProgress?.(processed, totalEstimate, filename);
      if (processed % BACKPRESSURE_EVERY === 0 && typeof writer.waitForRoom === 'function') {
        await writer.waitForRoom();
      }
    }

    await writer.close();
    const resultBlob = await writerTarget.getData();
    completed = true;

    const totalCount = updatedCount + preservedCount;
    logger.success(
      `前端统一合并完成 (${mode}): 共 ${totalCount} 项（保留 ${preservedCount}，新增/更新 ${updatedCount}，删除 ${deletedCount}）`,
    );

    return {
      resultBlob,
      updatedCount,
      preservedCount,
      deletedCount,
      totalCount,
      mode,
      settingsMerged,
      manifest,
      baseFingerprintMatch,
    };
  } finally {
    if (!completed && writer) {
      try { await writer.abort?.(); } catch { /* 忽略中止收尾异常 */ }
    }
    if (baseReader) { try { await baseReader.close(); } catch { /* 忽略 */ } }
    if (incomingReader) { try { await incomingReader.close(); } catch { /* 忽略 */ } }
  }
}

/**
 * 创建可组合、可暂停、可续跑的三段式纯前端同步流水线（`PULL → MERGE → PUSH`）。
 *
 * @param {object} config
 * @param {string} config.hostPlatform 宿主平台码（'st' | 'luker' | 'tt' | 'pt'）
 * @param {string[]} [config.stages=['pull','merge','push']] 本次要运行的阶段子集（任意组合）
 * @param {string|null} [config.pauseAfterStage=null] 在指定阶段完成后自动暂停（例如 `'merge'`：生成导出包后停下供手动覆盖或一键继续）
 * @param {object} config.adapters 阶段执行适配器：
 *   - `pull(ctx) => Promise<{ blob, name?, sha256?, ref? }>`
 *   - `merge(baseBlob, incomingBlob, ctx) => Promise<mergeResult>`（默认使用 `mergeArchivesUnified`）
 *   - `onMergedReady?(mergedBlob, stats, ctx) => Promise<void>`（合并完成后入导出区/落盘 OPFS）
 *   - `pushBulk?(mergedBlob, ctx) => Promise<object>`（Luker）
 *   - `pushItems?(mergedBlob, ctx) => Promise<object>`（ST，接收 `{ completedPaths, onItemDone, signal }`）
 *   - `onManualHandoff?(mergedBlob, ctx) => Promise<void>`（TT / PT）
 *   - `saveCheckpoint?(cp) => Promise<void>`
 * @param {object|null} [config.checkpoint=null] 既有断点（传入即可续跑）
 * @param {Blob|null} [config.baseBlob=null] 预先提供的基底包（跳过 pull 时用）
 * @param {Blob|null} [config.incomingBlob=null] 导出区选中的目标格式包
 * @param {Blob|null} [config.mergedBlob=null] 预先合并好的包（直接续跑 push 时用）
 * @param {(snapshot:object)=>void} [config.onUpdate]
 */
export function createSyncPipeline({
  hostPlatform,
  stages = PIPELINE_STAGE_ORDER,
  pauseAfterStage = null,
  adapters = {},
  checkpoint = null,
  baseBlob = null,
  incomingBlob = null,
  mergedBlob = null,
  onUpdate = () => {},
} = {}) {
  const orderedStages = normalizePipelineStages(checkpoint?.stages || stages);
  const pushStrategy = resolveHostPushStrategy(hostPlatform);

  const state = {
    hostPlatform: String(hostPlatform || ''),
    pushStrategy,
    stages: orderedStages,
    completedStages: Array.isArray(checkpoint?.completedStages) ? [...checkpoint.completedStages] : [],
    currentStage: checkpoint?.currentStage || null,
    status: checkpoint?.status || PIPELINE_STATUS.IDLE,
    pauseReason: checkpoint?.pauseReason || '',
    pushCompletedPaths: Array.isArray(checkpoint?.pushCompletedPaths) ? [...checkpoint.pushCompletedPaths] : [],
    stats: checkpoint?.stats ? { ...checkpoint.stats } : {},
    manualHandoff: Boolean(checkpoint?.manualHandoff),
    error: checkpoint?.error || '',
    artifacts: {
      baseRef: checkpoint?.artifacts?.baseRef || null,
      mergedRef: checkpoint?.artifacts?.mergedRef || null,
    },
  };

  let curBaseBlob = baseBlob;
  let curIncomingBlob = incomingBlob;
  let curMergedBlob = mergedBlob;
  let running = false;
  let pauseRequested = false;
  let controller = null;

  function getCheckpoint() {
    return {
      hostPlatform: state.hostPlatform,
      pushStrategy: state.pushStrategy,
      stages: [...state.stages],
      completedStages: [...state.completedStages],
      currentStage: state.currentStage,
      status: state.status,
      pauseReason: state.pauseReason,
      pushCompletedPaths: [...state.pushCompletedPaths],
      stats: { ...state.stats },
      manualHandoff: state.manualHandoff,
      error: state.error,
      artifacts: { ...state.artifacts },
      canResume: !running
        && (state.status === PIPELINE_STATUS.PAUSED || state.status === PIPELINE_STATUS.FAILED)
        && state.stages.some((s) => !state.completedStages.includes(s)),
    };
  }

  async function emit() {
    const snap = getCheckpoint();
    onUpdate(snap);
    if (typeof adapters.saveCheckpoint === 'function') {
      await adapters.saveCheckpoint(snap);
    }
    return snap;
  }

  function pause(reason = 'user-paused') {
    pauseRequested = true;
    state.pauseReason = reason;
    if (controller) controller.abort();
    return getCheckpoint();
  }

  async function runStage(stage, signal) {
    state.currentStage = stage;
    await emit();

    if (stage === PIPELINE_STAGES.PULL) {
      if (typeof adapters.pull !== 'function') {
        throw new Error('缺少 pull 适配器，无法拉取宿主基准包');
      }
      const res = await adapters.pull({ signal, hostPlatform: state.hostPlatform, checkpoint: getCheckpoint() });
      curBaseBlob = res?.blob || res;
      if (!curBaseBlob) throw new Error('拉取宿主基准包未返回有效数据');
      if (res?.ref) state.artifacts.baseRef = res.ref;
      state.stats.pull = { name: res?.name || '', size: curBaseBlob.size || 0 };
      return;
    }

    if (stage === PIPELINE_STAGES.MERGE) {
      if (!curBaseBlob) throw new Error('缺少宿主基准包，无法执行合并');
      if (!curIncomingBlob) throw new Error('缺少导出区选中的目标包，无法执行合并');
      const mergeFn = typeof adapters.merge === 'function' ? adapters.merge : mergeArchivesUnified;
      const merged = await mergeFn(curBaseBlob, curIncomingBlob, {
        signal,
        hostPlatform: state.hostPlatform,
        checkpoint: getCheckpoint(),
      });
      curMergedBlob = merged.resultBlob;
      state.stats.merge = {
        mode: merged.mode || MERGE_MODES.OVERLAY,
        updatedCount: merged.updatedCount ?? 0,
        preservedCount: merged.preservedCount ?? 0,
        deletedCount: merged.deletedCount ?? 0,
        totalCount: merged.totalCount ?? 0,
        settingsMerged: Boolean(merged.settingsMerged),
        baseFingerprintMatch: merged.baseFingerprintMatch ?? null,
      };
      if (typeof adapters.onMergedReady === 'function') {
        const ref = await adapters.onMergedReady(curMergedBlob, state.stats.merge, {
          signal,
          hostPlatform: state.hostPlatform,
        });
        if (ref) state.artifacts.mergedRef = ref;
      }
      return;
    }

    if (stage === PIPELINE_STAGES.PUSH) {
      const payload = curMergedBlob || curIncomingBlob;
      if (!payload) throw new Error('缺少待写入的合成包');

      if (state.pushStrategy === PUSH_STRATEGIES.MANUAL) {
        state.manualHandoff = true;
        if (typeof adapters.onManualHandoff === 'function') {
          await adapters.onManualHandoff(payload, {
            hostPlatform: state.hostPlatform,
            stats: state.stats,
          });
        }
        return;
      }

      if (state.pushStrategy === PUSH_STRATEGIES.BULK) {
        if (typeof adapters.pushBulk !== 'function') {
          throw new Error('缺少 pushBulk 适配器');
        }
        state.stats.push = await adapters.pushBulk(payload, {
          signal,
          hostPlatform: state.hostPlatform,
          checkpoint: getCheckpoint(),
        });
        return;
      }

      if (state.pushStrategy === PUSH_STRATEGIES.ITEM) {
        if (typeof adapters.pushItems !== 'function') {
          throw new Error('缺少 pushItems 适配器');
        }
        const doneSet = new Set(state.pushCompletedPaths);
        state.stats.push = await adapters.pushItems(payload, {
          signal,
          hostPlatform: state.hostPlatform,
          completedPaths: doneSet,
          onItemDone: async (itemPath) => {
            if (!itemPath || doneSet.has(itemPath)) return;
            doneSet.add(itemPath);
            state.pushCompletedPaths = [...doneSet];
            await emit();
          },
        });
      }
    }
  }

  async function start({ overridePauseAfter = undefined } = {}) {
    if (running) return getCheckpoint();
    running = true;
    pauseRequested = false;
    state.error = '';
    state.pauseReason = '';
    state.status = PIPELINE_STATUS.RUNNING;
    controller = new AbortController();
    const effectivePauseAfter = overridePauseAfter !== undefined ? overridePauseAfter : pauseAfterStage;

    try {
      await emit();
      for (const stage of state.stages) {
        if (state.completedStages.includes(stage)) continue;
        if (pauseRequested || controller.signal.aborted) {
          state.status = PIPELINE_STATUS.PAUSED;
          state.pauseReason = state.pauseReason || 'user-paused';
          return await emit();
        }

        await runStage(stage, controller.signal);
        state.completedStages.push(stage);

        if (stage === PIPELINE_STAGES.PUSH && state.manualHandoff) {
          state.status = PIPELINE_STATUS.AWAITING_MANUAL;
          state.currentStage = null;
          return await emit();
        }

        const hasRemaining = state.stages.some((s) => !state.completedStages.includes(s));
        if (effectivePauseAfter === stage && hasRemaining) {
          state.status = PIPELINE_STATUS.PAUSED;
          state.pauseReason = `paused-after-${stage}`;
          state.currentStage = null;
          return await emit();
        }
      }

      state.status = PIPELINE_STATUS.DONE;
      state.currentStage = null;
      return await emit();
    } catch (err) {
      if (err?.name === 'AbortError' || pauseRequested) {
        state.status = PIPELINE_STATUS.PAUSED;
        state.pauseReason = state.pauseReason || 'user-paused';
      } else {
        state.status = PIPELINE_STATUS.FAILED;
        state.error = String(err?.message || err);
      }
      return await emit();
    } finally {
      running = false;
      controller = null;
    }
  }

  /** 一键继续：清除阶段暂停点并从断点续跑剩余阶段。 */
  async function resume() {
    return start({ overridePauseAfter: null });
  }

  return {
    start,
    resume,
    pause,
    getCheckpoint,
    getMergedBlob: () => curMergedBlob,
    getBaseBlob: () => curBaseBlob,
  };
}
