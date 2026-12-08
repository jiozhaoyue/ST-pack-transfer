/**
 * 合并模式：把多个数据包合成一棵图表 / 一个产物。
 *
 * 用户裁定（2026-10-27）：默认仍是「每包一组图表」；只有打开**合并模式**时，
 * 选中的包才合并成一棵树、共用一套勾选 / 分卷 / 压缩 / 目标宿主，并产出一个合并包。
 * 同名路径**遇同名即停**并给出冲突清单，绝不静默覆盖、也不静默多留一份。
 *
 * 本模块属 `src/core/`：禁止 DOM；zip 读写走 `zip-io.js`（vendor zip.js 封装）。
 */
import * as zip from '../vendor/zip.js';
import { zipIo } from './zip-io.js';
import { buildGroupNodeFromItems, leavesOf } from './chart-model.js';

/**
 * 把多个包的图表树合并成一棵。
 *
 * 叶子 id 带来源包前缀（`leaf:<pkgId>|<path>`），这样两份包出现同名路径时
 * 仍能在树里各占一行（导出阶段再按「同名即停」拦下），勾选状态也不会互相覆盖。
 *
 * @param {Array<{pkgId:string, nodes:Array<object>}>} sources
 * @returns {Array<object>} 合并后的一级节点
 */
export function mergeChartTrees(sources = []) {
  const buckets = new Map();
  for (const source of sources) {
    const pkgId = source?.pkgId;
    if (!pkgId) continue;
    for (const group of source.nodes || []) {
      if (!buckets.has(group.id)) buckets.set(group.id, { def: group, items: [] });
      const bucket = buckets.get(group.id);
      for (const leaf of leavesOf([group])) {
        bucket.items.push({
          path: leaf.path,
          mb: leaf.mb,
          action: leaf.action || '',
          suggest: leaf.suggest,
          pkgId,
        });
      }
    }
  }

  const merged = [];
  for (const { def, items } of buckets.values()) {
    /* 组节点只带 id（`group:<key>`），建树函数还要 key 做目录 id 与建议色查找。 */
    const key = String(def.id || '').startsWith('group:') ? String(def.id).slice(6) : String(def.id || '');
    merged.push(buildGroupNodeFromItems({ ...def, key }, items, {
      pathOf: (item) => item.path,
      mbOf: (item) => Number(item.mb) || 0,
      idOf: (item, path) => `leaf:${item.pkgId}|${path}`,
      extraOf: (item) => ({
        srcPkgId: item.pkgId,
        ...(item.suggest ? { suggest: item.suggest } : {}),
      }),
    }));
  }
  return merged;
}

/**
 * 检出跨来源的同名条目。
 * @param {Array<Array<string>>} namesBySource 每个来源的条目路径列表
 * @returns {Array<{path:string, sources:number[]}>} 冲突清单（按路径排序）
 */
export function findEntryConflicts(namesBySource = []) {
  const owners = new Map();
  namesBySource.forEach((names, index) => {
    for (const name of names || []) {
      if (!owners.has(name)) owners.set(name, []);
      owners.get(name).push(index);
    }
  });
  return [...owners.entries()]
    .filter(([, sources]) => sources.length > 1)
    .map(([path, sources]) => ({ path, sources }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 合并若干已转换好的包。
 *
 * **两趟 + 流式直通**（2026-12-05 审计：旧实现是「多包全解压 OOM」的直接成因）：
 *
 * 旧实现第一趟就把**每个包的每一条** `entry.read()` 进数组再统一写：
 * 合并 3 个 600MB 包 = 峰值 1.8GB 常驻 + 产物 600MB，手机上必然 OOM，
 * 且失败时已经把所有包解压过一遍（纯浪费）。
 *
 * 新实现：
 * - 第 1 趟只读**中央目录**取条目名做冲突预检（零解压），冲突即失败、不浪费一个字节；
 * - 第 2 趟逐包重新打开、逐条 `addLazy` 流式直通（`openStream` 泵到才解压），
 *   峰值 ≈ 单条目 + 压缩器窗口；每批 `waitForRoom()` 施加背压。
 *
 * 语义与旧实现严格一致：同名冲突**遇同名即停**并返回冲突清单，绝不静默覆盖。
 *
 * @param {Array<Blob>} blobs 各包的转换产物
 * @param {{compressionLevel?:number, onProgress?:Function, signal?:AbortSignal}} [opts]
 * @returns {Promise<{ok:true, blob:Blob, fileCount:number} | {ok:false, conflicts:Array<{path:string,sources:number[]}>}>}
 */
export async function mergeConvertedBlobs(blobs = [], { compressionLevel = 5, onProgress, signal } = {}) {
  /** 条目读取失败 / 中止一律抛，由调用方按失败处理（不产出可疑合并包）。 */
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('合并任务已被中止/暂停', 'AbortError');
  };

  // ---- 第 1 趟：只读中央目录，做冲突预检（零解压）----
  const namesBySource = [];
  let totalEntries = 0;
  for (const blob of blobs) {
    checkAbort();
    const names = [];
    const reader = await zipIo.openReader(blob);
    try {
      for await (const entry of reader.entries()) {
        names.push(entry.fileName);
      }
    } finally {
      try { await reader.close(); } catch { /* 关闭失败不得掩盖原始错误 */ }
    }
    namesBySource.push(names);
    totalEntries += names.length;
  }

  const conflicts = findEntryConflicts(namesBySource);
  if (conflicts.length) return { ok: false, conflicts };

  // ---- 第 2 趟：逐包重开、逐条流式直通（峰值 ≈ 单条目）----
  const target = new zip.BlobWriter('application/zip');
  const writer = await zipIo.createWriter(target, { level: compressionLevel });
  const written = new Set();
  let done = 0;
  let completed = false;
  try {
    for (const blob of blobs) {
      checkAbort();
      const reader = await zipIo.openReader(blob);
      try {
        for await (const entry of reader.entries()) {
          checkAbort();
          if (written.has(entry.fileName)) continue;
          written.add(entry.fileName);
          /* 流式直通：`addLazy` 只在泵到该条目时才打开源流并解压，
             绝不把整条读进内存 —— 这是把峰值从「所有包之和」压到「单条目」的关键。 */
          writer.addLazy(entry.fileName, (cb) => {
            entry.openStream().then((stream) => cb(null, stream), (err) => cb(err));
          }, entry.uncompressedSize || 0);
          done += 1;
          if (typeof onProgress === 'function') onProgress(done, totalEntries, entry.fileName);
          /* 背压：等「已受理未完成」回落到窗口量级。
             少了这一步，紧凑循环会把全部条目一次性投递给 writer ⇒
             排队者虽不持有数据，但底层流与压缩器状态会被同时拉起。 */
          await writer.waitForRoom();
        }
      } finally {
        try { await reader.close(); } catch { /* 关闭失败不得掩盖原始错误 */ }
      }
    }
    await writer.close();
    completed = true;
    return { ok: true, blob: await target.getData(), fileCount: written.size };
  } finally {
    if (!completed) {
      /* 失败 / 中止必须 abort()：`close()` 会把「少了条目」的包收成看着完整的样子，
         用户拿它去恢复会丢数据。 */
      try { await writer.abort(); } catch { /* 中止失败不得掩盖原始错误 */ }
    }
  }
}
